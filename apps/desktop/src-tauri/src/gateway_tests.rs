use super::*;
use std::net::{TcpListener, TcpStream};
use std::process::{Child, Stdio};
use std::time::{Duration, Instant};

struct Sandbox(PathBuf, Option<Child>);

impl Sandbox {
    fn new() -> Self {
        let path = env::temp_dir().join(format!("ai-monitor-rpc-{}", random_token().unwrap()));
        fs::create_dir(&path).unwrap();
        Self(path, None)
    }

    fn gateway(&self) -> Gateway {
        let mut gateway = Gateway::new(self.0.clone(), "openclaw.mjs".into(), 29108).unwrap();
        gateway.config = self.0.join("openclaw.json");
        gateway
    }

    fn node(&self) -> Command {
        let mut command = Command::new("node");
        command
            .env_clear()
            .current_dir(&self.0)
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .env("PATH", env::var_os("PATH").unwrap())
            .env("OPENCLAW_DISABLE_BONJOUR", "1")
            .env("OPENCLAW_SKIP_BROWSER_CONTROL_SERVER", "1")
            .env("OPENCLAW_SKIP_CHANNELS", "1");
        for key in [
            "HOME",
            "USERPROFILE",
            "AIMONITOR_DATA_ROOT",
            "TMPDIR",
            "TEMP",
            "TMP",
        ] {
            command.env(key, &self.0);
        }
        command
    }
}

impl Drop for Sandbox {
    fn drop(&mut self) {
        if let Some(mut child) = self.1.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn credential<'a>(command: &'a Command, name: &str) -> Option<&'a str> {
    command
        .get_envs()
        .find(|(key, _)| *key == name)?
        .1?
        .to_str()
}

#[test]
fn paths_are_independent_of_the_child_working_directory() {
    let gateway = Gateway::new("state".into(), "openclaw.mjs".into(), 29108).unwrap();
    assert!(
        gateway.state.is_absolute() && gateway.config.is_absolute() && gateway.cli.is_absolute()
    );
}

#[test]
fn credentials_are_per_launch_and_never_passed_as_arguments() {
    let root = Sandbox::new();
    let mut gateway = root.gateway();
    gateway.resolve_auth(None, None, "reply").unwrap();
    let key = gateway.secret.clone().unwrap();
    assert!(key.len() == 64 && key.chars().all(|c| c.is_ascii_hexdigit()));
    let mut server = root.node();
    let mut monitor = root.node();
    let mut health = root.node();
    gateway.configure_server(&mut server);
    gateway.configure_client(&mut monitor);
    gateway.configure_health(&mut health);
    assert_eq!(credential(&server, "OPENCLAW_NO_RESPAWN"), Some("1"));
    for command in [server, monitor, health] {
        assert!(credential(&command, "OPENCLAW_GATEWAY_TOKEN") == Some(key.as_str()));
        assert_eq!(
            credential(&command, "OPENCLAW_GATEWAY_URL"),
            Some("ws://127.0.0.1:29108")
        );
        assert!(command
            .get_args()
            .all(|arg| !arg.to_string_lossy().contains(&key)
                && arg != "--token"
                && arg != "--password"
                && arg != "--url"
                && arg != "none"));
    }
    gateway.resolve_auth(None, None, "reply").unwrap();
    assert!(gateway.secret.as_ref() != Some(&key));
    assert!(!gateway.config.exists());
}

#[test]
fn explicit_password_or_token_is_respected_and_reply_reuse_rejected() {
    let root = Sandbox::new();
    let mut gateway = root.gateway();
    assert!(gateway
        .resolve_auth(Some("reply".into()), None, "reply")
        .is_err());
    gateway
        .resolve_auth(Some("custom".into()), None, "reply")
        .unwrap();
    assert!(gateway.secret.as_deref() == Some("custom"));
    gateway
        .resolve_auth(None, Some("password-value".into()), "reply")
        .unwrap();
    let mut server = root.node();
    gateway.configure_server(&mut server);
    assert!(credential(&server, "OPENCLAW_GATEWAY_PASSWORD") == Some("password-value"));
    assert!(credential(&server, "OPENCLAW_GATEWAY_TOKEN").is_none());
    fs::write(
        &gateway.config,
        r#"{"gateway":{"auth":{"mode":"token","token":"configured"}}}"#,
    )
    .unwrap();
    gateway
        .resolve_auth(Some("lower-priority".into()), None, "reply")
        .unwrap();
    assert!(gateway.secret.as_deref() == Some("configured"));
    assert!(gateway.resolve_auth(None, None, "configured").is_err());
}

#[test]
#[ignore = "requires AIMONITOR_TEST_OPENCLAW_CLI pointing to an installed OpenClaw CLI"]
fn isolated_gateway_read_only_rpc() {
    let mut root = Sandbox::new();
    let mut gateway = root.gateway();
    gateway.cli = fs::canonicalize(env::var_os("AIMONITOR_TEST_OPENCLAW_CLI").unwrap()).unwrap();
    gateway.port = TcpListener::bind(("127.0.0.1", 0))
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    fs::write(&gateway.config, r#"{"gateway":{"mode":"local"},"update":{"checkOnStart":false},"discovery":{"mdns":{"mode":"off"}},"plugins":{"enabled":false}}"#).unwrap();
    gateway.resolve_auth(None, None, "reply").unwrap();
    let mut server = root.node();
    gateway.configure_server(&mut server);
    root.1 = Some(server.stdout(Stdio::null()).spawn().unwrap());
    let start = Instant::now();
    while TcpStream::connect(("127.0.0.1", gateway.port)).is_err() {
        assert!(
            root.1.as_mut().unwrap().try_wait().unwrap().is_none(),
            "server exited early"
        );
        assert!(
            start.elapsed() < Duration::from_secs(60),
            "server startup timeout"
        );
        std::thread::sleep(Duration::from_millis(200));
    }
    let mut health = root.node();
    gateway.configure_health(&mut health);
    let health = health.output().unwrap();
    assert!(Gateway::healthy(&health), "gateway health RPC failed");
    let query = |args: &[&str], authorized: bool| {
        let mut cli = root.node();
        gateway.configure_client(&mut cli);
        if !authorized {
            cli.env_remove("OPENCLAW_GATEWAY_TOKEN");
        }
        let output = cli.arg(&gateway.cli).args(args).output().unwrap();
        assert!(output.status.success(), "CLI query failed: {args:?}");
        serde_json::from_slice::<serde_json::Value>(&output.stdout).expect("invalid RPC response")
    };
    let args = ["channels", "status", "--json"];
    let live = query(&args, true);
    assert!(live["gatewayReachable"] != false && live["configOnly"] != true);
    assert!(live["channelAccounts"].is_object() && live["channels"].is_object());
    assert!(query(&["cron", "list", "--json"], true)["jobs"]
        .as_array()
        .is_some_and(Vec::is_empty));
    let fallback = query(&args, false);
    assert!(fallback["gatewayReachable"] == false && fallback["configOnly"] == true);
}
