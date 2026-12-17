#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod gateway;
mod sidecars;

use gateway::Gateway;
use sidecars::{Role, Sidecars};
use std::error::Error;
use std::fs;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::thread::sleep;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use tauri::menu::{MenuBuilder, MenuItemBuilder};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Manager, RunEvent, Url, WebviewWindow, WindowEvent};

type AppResult<T> = Result<T, Box<dyn Error>>;

fn load_or_create_reply_token(data_root: &Path) -> AppResult<String> {
    if let Some(token) = std::env::var("AIMONITOR_REPLY_TOKEN")
        .ok()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
    {
        return Ok(token);
    }
    let token_path = data_root.join("reply-token");
    if let Ok(value) = fs::read_to_string(&token_path) {
        let token = value.trim();
        if token.len() >= 32 {
            return Ok(token.to_owned());
        }
    }
    let token = gateway::random_token()?;
    fs::create_dir_all(data_root)?;
    fs::write(&token_path, format!("{token}\n"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&token_path, fs::Permissions::from_mode(0o600))?;
    }
    Ok(token)
}

const MAIN_WINDOW_LABEL: &str = "main";
const SHOW_MAIN_MENU_ID: &str = "show-main";
const QUIT_MENU_ID: &str = "quit";

#[derive(Debug, PartialEq, Eq)]
enum TrayMenuAction {
    ShowMain,
    Quit,
    Ignore,
}

fn tray_menu_action(id: &str) -> TrayMenuAction {
    match id {
        SHOW_MAIN_MENU_ID => TrayMenuAction::ShowMain,
        QUIT_MENU_ID => TrayMenuAction::Quit,
        _ => TrayMenuAction::Ignore,
    }
}

fn restore_main_window<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) else {
        return;
    };
    let _ = window.show();
    let _ = window.unminimize();
    let _ = window.set_focus();
}

fn create_tray(app: &tauri::AppHandle) -> AppResult<()> {
    let show_main = MenuItemBuilder::with_id(SHOW_MAIN_MENU_ID, "显示 AI Monitor").build(app)?;
    let quit = MenuItemBuilder::with_id(QUIT_MENU_ID, "退出 AI Monitor").build(app)?;
    let menu = MenuBuilder::new(app)
        .item(&show_main)
        .separator()
        .item(&quit)
        .build()?;

    let mut builder = TrayIconBuilder::with_id("main-tray")
        .menu(&menu)
        .tooltip("AI Monitor")
        .icon_as_template(cfg!(target_os = "macos"))
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match tray_menu_action(event.id().as_ref()) {
            TrayMenuAction::ShowMain => restore_main_window(app),
            TrayMenuAction::Quit => app.exit(0),
            TrayMenuAction::Ignore => {}
        })
        .on_tray_icon_event(|tray, event| match event {
            TrayIconEvent::DoubleClick {
                button: MouseButton::Left,
                ..
            }
            | TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } => restore_main_window(tray.app_handle()),
            _ => {}
        });
    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    }
    builder.build(app)?;
    Ok(())
}

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../..")
        .to_path_buf()
}

fn writable_data_root(app: &tauri::AppHandle) -> AppResult<PathBuf> {
    if cfg!(debug_assertions) {
        if let Some(configured) = std::env::var_os("AIMONITOR_DATA_ROOT") {
            let path = PathBuf::from(configured);
            fs::create_dir_all(&path)?;
            return Ok(path);
        }
        return Ok(repo_root().join("data"));
    }
    let path = app.path().app_data_dir()?;
    fs::create_dir_all(&path)?;
    Ok(path)
}

fn resource_root(app: &tauri::AppHandle) -> AppResult<PathBuf> {
    if cfg!(debug_assertions) {
        return Ok(repo_root());
    }
    Ok(app.path().resource_dir()?)
}

fn node_command(resource_root: &Path) -> (String, PathBuf) {
    if cfg!(debug_assertions) {
        let configured = std::env::var_os("AIMONITOR_NODE_PATH").map(PathBuf::from);
        return (
            configured
                .as_deref()
                .and_then(Path::to_str)
                .unwrap_or("node")
                .to_owned(),
            resource_root.join("apps/server/dist/main.js"),
        );
    }

    let executable = if cfg!(target_os = "windows") {
        resource_root.join("runtime/node.exe")
    } else {
        resource_root.join("runtime/node")
    };
    (
        executable.to_string_lossy().into_owned(),
        resource_root.join("apps/server/dist/main.js"),
    )
}

fn monitor_port() -> u16 {
    std::env::var("AIMONITOR_DESKTOP_PORT")
        .ok()
        .and_then(|value| value.parse::<u16>().ok())
        .filter(|port| *port > 0)
        .unwrap_or(8787)
}

fn gateway_port() -> u16 {
    std::env::var("AIMONITOR_OPENCLAW_GATEWAY_PORT")
        .or_else(|_| std::env::var("OPENCLAW_GATEWAY_PORT"))
        .ok()
        .and_then(|value| value.parse::<u16>().ok())
        .filter(|port| *port > 0)
        .unwrap_or(18789)
}

fn openclaw_cli_module(resource_root: &Path) -> Option<PathBuf> {
    let configured = std::env::var_os("AIMONITOR_OPENCLAW_CLI_PATH").map(PathBuf::from);
    let candidates = [
        configured,
        Some(resource_root.join("node_modules/openclaw/openclaw.mjs")),
        Some(resource_root.join("runtime/node_modules/openclaw/openclaw.mjs")),
        Some(
            repo_root().join("apps/desktop/src-tauri/resources/node_modules/openclaw/openclaw.mjs"),
        ),
    ];
    candidates
        .into_iter()
        .flatten()
        .find(|candidate| candidate.exists())
}

fn require_free_gateway_port(port: u16) -> AppResult<()> {
    if TcpStream::connect_timeout(
        &std::net::SocketAddr::from(([127, 0, 0, 1], port)),
        Duration::from_millis(250),
    )
    .is_ok()
    {
        return Err(format!(
            "端口 {port} 已被占用，无法安全复用外部 Gateway。请停止占用程序，或配置其他 Gateway 端口。"
        ).into());
    }
    Ok(())
}

// Report child lifecycle only. Authenticated RPC readiness belongs to the
// server's shared channel probe. A listening socket is not a readiness signal.
fn watch_gateway(app: tauri::AppHandle) {
    std::thread::spawn(move || {
        while let Ok(status) = app.state::<Sidecars>().try_wait(Role::Gateway) {
            if status.is_some() {
                append_startup_log(&app, "managed gateway exited");
                break;
            }
            sleep(Duration::from_secs(2));
        }
    });
}

fn run_openclaw_bootstrap(
    sidecars: &Sidecars,
    resources: &Path,
    data_root: &Path,
    reply_token: &str,
    gateway: &Gateway,
) -> AppResult<()> {
    let (node, _) = node_command(resources);
    let mut command = Command::new(node);
    gateway.configure_paths(&mut command);
    let script = resources.join("scripts/desktop-openclaw-bootstrap.mjs");
    if !script.exists() {
        return Err(format!("桌面版 OpenClaw 初始化脚本不存在: {}", script.display()).into());
    }
    command
        .arg(script)
        .current_dir(resources)
        .env("AIMONITOR_RESOURCE_ROOT", resources)
        .env("AIMONITOR_PROJECT_ROOT", resources)
        .env("AIMONITOR_DATA_ROOT", data_root)
        .env("AIMONITOR_REPLY_TOKEN", reply_token)
        .env(
            "AIMONITOR_REPLY_URL",
            format!("http://127.0.0.1:{}/api/replies/inbound", monitor_port()),
        )
        .stdout(if cfg!(debug_assertions) {
            Stdio::inherit()
        } else {
            Stdio::null()
        })
        .stderr(if cfg!(debug_assertions) {
            Stdio::inherit()
        } else {
            Stdio::null()
        });
    sidecars.spawn(Role::Bootstrap, &mut command)?;
    sidecars.wait_for_bootstrap(Duration::from_secs(180))?;
    Ok(())
}

fn launch_gateway(
    app: &tauri::AppHandle,
    resources: &Path,
    data_root: &Path,
    reply_token: &str,
) -> AppResult<Option<Gateway>> {
    let port = gateway_port();
    let Some(cli_module) = openclaw_cli_module(resources) else {
        if cfg!(debug_assertions) {
            return Ok(None);
        }
        return Err("桌面包缺少 OpenClaw CLI，无法启动 QQ/微信 Gateway".into());
    };
    let (node, _) = node_command(resources);
    let state_root = std::env::var_os("AIMONITOR_OPENCLAW_STATE_DIR")
        .filter(|path| !path.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| data_root.join("openclaw-state"));
    // Never send credentials to an unknown listener, even for a health check.
    require_free_gateway_port(port)?;
    let mut gateway = Gateway::new(state_root, cli_module, port)?;
    fs::create_dir_all(&gateway.state)?;
    let sidecars = app.state::<Sidecars>();
    startup_progress(app, "正在检查 QQ 和微信插件", false);
    append_startup_log(app, "plugin bootstrap begin");
    run_openclaw_bootstrap(&sidecars, resources, data_root, reply_token, &gateway)?;
    append_startup_log(app, "plugin bootstrap complete");
    // Another process can acquire the port during a cold bootstrap.
    require_free_gateway_port(port)?;
    gateway.authenticate(reply_token)?;
    let mut command = Command::new(node);
    gateway.configure_server(&mut command);
    command
        .current_dir(resources)
        .env("AIMONITOR_RESOURCE_ROOT", resources)
        .env("AIMONITOR_PROJECT_ROOT", resources)
        .env("AIMONITOR_DATA_ROOT", data_root)
        .env("AIMONITOR_REPLY_TOKEN", reply_token)
        .env(
            "AIMONITOR_REPLY_URL",
            format!("http://127.0.0.1:{}/api/replies/inbound", monitor_port()),
        )
        .stdout(if cfg!(debug_assertions) {
            Stdio::inherit()
        } else {
            Stdio::null()
        })
        .stderr(if cfg!(debug_assertions) {
            Stdio::inherit()
        } else {
            Stdio::null()
        });
    sidecars.spawn(Role::Gateway, &mut command)?;
    append_startup_log(app, "managed gateway spawned");
    Ok(Some(gateway))
}

fn launch_server(
    app: &tauri::AppHandle,
    gateway: Option<&Gateway>,
    reply_token: &str,
    started_at_ms: u128,
) -> AppResult<()> {
    let resources = resource_root(app)?;
    let data_root = writable_data_root(app)?;
    let (node, entry) = node_command(&resources);
    let port = monitor_port();
    if TcpListener::bind(("127.0.0.1", port)).is_err() {
        return Err(format!(
            "端口 {port} 已被其它程序占用。AI 客户端 hooks 默认连接该端口，请先停止占用程序后再启动 AI Monitor。"
        )
        .into());
    }
    if !cfg!(debug_assertions) && !entry.exists() {
        return Err(format!("桌面版服务文件不存在: {}", entry.display()).into());
    }
    let mut command = Command::new(node);
    command
        .arg(entry)
        .arg(format!("--desktop-started-at-ms={started_at_ms}"))
        .current_dir(&resources)
        .env("AIMONITOR_HOST", "127.0.0.1")
        .env("AIMONITOR_DESKTOP_PICKER", "1")
        .env("AIMONITOR_PORT", port.to_string())
        .env("AIMONITOR_RESOURCE_ROOT", &resources)
        .env("AIMONITOR_PROJECT_ROOT", &resources)
        .env("AIMONITOR_DATA_ROOT", &data_root)
        .env("AIMONITOR_REPLY_TOKEN", reply_token)
        .env("AIMONITOR_WEB_DIST_PATH", resources.join("apps/web/dist"))
        .stdin(Stdio::null())
        .stdout(if cfg!(debug_assertions) {
            Stdio::inherit()
        } else {
            Stdio::null()
        })
        .stderr(if cfg!(debug_assertions) {
            Stdio::inherit()
        } else {
            Stdio::null()
        });
    if let Some(gateway) = gateway {
        gateway.configure_client(&mut command);
    }
    app.state::<Sidecars>().spawn(Role::Monitor, &mut command)?;
    Ok(())
}

fn health_check(port: u16) -> bool {
    let Ok(mut stream) = TcpStream::connect_timeout(
        &std::net::SocketAddr::from(([127, 0, 0, 1], port)),
        Duration::from_millis(250),
    ) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
    let request =
        format!("GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n");
    if stream.write_all(request.as_bytes()).is_err() {
        return false;
    }
    let mut response = String::new();
    if stream
        .take(64 * 1024)
        .read_to_string(&mut response)
        .is_err()
    {
        return false;
    }
    let Some((headers, body)) = response.split_once("\r\n\r\n") else {
        return false;
    };
    if !(headers.starts_with("HTTP/1.1 200") || headers.starts_with("HTTP/1.0 200")) {
        return false;
    }
    let Ok(payload) = serde_json::from_str::<serde_json::Value>(body) else {
        return false;
    };
    payload.get("ok") == Some(&serde_json::Value::Bool(true)) && payload.get("stats").is_some()
}

fn wait_for_health(sidecars: &Sidecars, port: u16, timeout: Duration) -> AppResult<()> {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if sidecars.try_wait(Role::Monitor)?.is_some() {
            return Err("AI Monitor 本地服务已提前退出，请检查数据目录和端口占用".into());
        }
        if health_check(port) {
            return Ok(());
        }
        sleep(Duration::from_millis(150));
    }
    Err(format!("AI Monitor 服务启动超时，端口 {port} 未通过健康检查").into())
}

fn navigate_to_server(window: &WebviewWindow, port: u16) -> AppResult<()> {
    let url = Url::parse(&format!("http://127.0.0.1:{port}/"))?;
    window.navigate(url)?;
    Ok(())
}

fn append_startup_log(app: &tauri::AppHandle, message: &str) {
    let Ok(data_root) = app.path().app_data_dir() else {
        return;
    };
    if fs::create_dir_all(&data_root).is_err() {
        return;
    }
    let timestamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_secs())
        .unwrap_or_default();
    if let Ok(mut file) = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(data_root.join("desktop-startup.log"))
    {
        let _ = writeln!(file, "{timestamp} {message}");
    }
}

fn startup_progress(app: &tauri::AppHandle, message: &str, failed: bool) {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        let text = serde_json::json!(message);
        let _ = window.eval(format!("window.updateStartup?.({text}, {failed})"));
    }
}

fn start_monitor(app: &tauri::AppHandle) -> AppResult<()> {
    // Bootstrap can take seconds. The launch instant belongs to this attempt
    // only, never to a persisted setting or a restarted monitor.
    let started_at_ms = SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis();
    let port = monitor_port();
    let window = app
        .get_webview_window(MAIN_WINDOW_LABEL)
        .ok_or("主窗口不可用")?;
    append_startup_log(
        app,
        &format!(
            "startup begin monitor_port={port} gateway_port={}",
            gateway_port()
        ),
    );
    if health_check(port) {
        append_startup_log(app, "reusing healthy monitor");
        return navigate_to_server(&window, port);
    }
    let resources = resource_root(app)?;
    let data_root = writable_data_root(app)?;
    let reply_token = load_or_create_reply_token(&data_root)?;
    let gateway = launch_gateway(app, &resources, &data_root, &reply_token)?;
    startup_progress(app, "正在启动本地监控服务", false);
    launch_server(app, gateway.as_ref(), &reply_token, started_at_ms)?;
    append_startup_log(app, "monitor spawned");
    wait_for_health(&app.state::<Sidecars>(), port, Duration::from_secs(20))?;
    navigate_to_server(&window, port)?;
    append_startup_log(app, "monitor ready");
    if gateway.is_some() {
        watch_gateway(app.clone());
    }
    Ok(())
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            restore_main_window(app);
        }))
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        .manage(Sidecars::default())
        .on_window_event(|window, event| {
            if window.label() != MAIN_WINDOW_LABEL {
                return;
            }
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .setup(|app| create_tray(app.handle()))
        .on_page_load(|webview, page| {
            if webview.label() != MAIN_WINDOW_LABEL
                || page.url().path() != "/desktop-startup.html"
                || !matches!(page.event(), tauri::webview::PageLoadEvent::Finished)
            {
                return;
            }
            let app = webview.app_handle().clone();
            if !app.state::<Sidecars>().begin() {
                return;
            }
            std::thread::spawn(move || {
                if let Err(error) = start_monitor(&app) {
                    app.state::<Sidecars>().stop(false);
                    append_startup_log(&app, &format!("startup failed: {error}"));
                    startup_progress(&app, &error.to_string(), true);
                }
            });
        })
        .build(tauri::generate_context!())
        .expect("error while building AI Monitor desktop application")
        .run(|app, event| {
            if matches!(event, RunEvent::Exit) {
                app.state::<Sidecars>().stop(true);
            }
        });
}

#[cfg(test)]
mod tests {
    use super::{tray_menu_action, TrayMenuAction, QUIT_MENU_ID, SHOW_MAIN_MENU_ID};

    #[test]
    fn tray_menu_ids_map_to_explicit_actions() {
        assert_eq!(
            tray_menu_action(SHOW_MAIN_MENU_ID),
            TrayMenuAction::ShowMain
        );
        assert_eq!(tray_menu_action(QUIT_MENU_ID), TrayMenuAction::Quit);
        assert_eq!(tray_menu_action("unknown"), TrayMenuAction::Ignore);
    }
}
