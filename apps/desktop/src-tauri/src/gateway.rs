//! Connection shared by the managed Gateway, its CLI and the monitor sidecar.
//! Do not derive Debug: the credential is intentionally process-local.
use std::path::PathBuf;
use std::process::Command;
use std::{env, fs};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

pub fn random_token() -> Result<String> {
    let mut bytes = [0_u8; 32];
    getrandom::fill(&mut bytes).map_err(|_| std::io::Error::other("系统无法生成安全的随机凭据"))?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

pub struct Gateway {
    pub state: PathBuf,
    pub config: PathBuf,
    pub cli: PathBuf,
    pub port: u16,
    mode: &'static str,
    secret: Option<String>,
}

fn nonempty(value: Option<String>) -> Option<String> {
    value.map(|s| s.trim().to_owned()).filter(|s| !s.is_empty())
}

impl Gateway {
    pub fn new(state: PathBuf, cli: PathBuf, port: u16) -> Result<Self> {
        // The bootstrap and CLI run with a different working directory.
        let cwd = env::current_dir()?;
        let state = cwd.join(state);
        let config = env::var_os("OPENCLAW_CONFIG_PATH")
            .filter(|path| !path.is_empty())
            .map(|path| cwd.join(path))
            .unwrap_or_else(|| state.join("openclaw.json"));
        Ok(Self {
            state,
            config,
            cli: cwd.join(cli),
            port,
            mode: "token",
            secret: None,
        })
    }

    pub fn configure_paths(&self, command: &mut Command) {
        command
            .env("OPENCLAW_STATE_DIR", &self.state)
            .env("OPENCLAW_CONFIG_PATH", &self.config)
            .env("AIMONITOR_OPENCLAW_CLI_PATH", &self.cli);
    }

    pub fn authenticate(&mut self, reply_token: &str) -> Result<()> {
        self.resolve_auth(
            env::var("OPENCLAW_GATEWAY_TOKEN").ok(),
            env::var("OPENCLAW_GATEWAY_PASSWORD").ok(),
            reply_token,
        )
    }

    fn resolve_auth(
        &mut self,
        token: Option<String>,
        password: Option<String>,
        reply_token: &str,
    ) -> Result<()> {
        let token = nonempty(token);
        let password = nonempty(password);
        // OpenClaw prioritizes configured secrets on the server. Match that
        // precedence for literal values. Let OpenClaw resolve SecretRefs.
        let config = match fs::read(&self.config) {
            Ok(bytes) => serde_json::from_slice::<serde_json::Value>(&bytes).unwrap_or_default(),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => serde_json::Value::Null,
            Err(err) => return Err(err.into()),
        };
        if config["gateway"]["mode"] == "remote" {
            return Err("桌面自管 Gateway 需要本地模式，请检查 OpenClaw 配置".into());
        }
        let auth = &config["gateway"]["auth"];
        let configured = |key: &str| {
            auth[key].is_object() || auth[key].as_str().is_some_and(|s| !s.trim().is_empty())
        };
        self.mode = match auth["mode"].as_str() {
            Some("password") => "password",
            Some("token") => "token",
            _ if token.is_none() && (password.is_some() || configured("password")) => "password",
            _ => "token",
        };
        let provided = if self.mode == "password" {
            password
        } else {
            token
        };
        let configured_value = auth[self.mode]
            .as_str()
            .map(str::trim)
            .filter(|v| !v.is_empty());
        if provided.as_deref() == Some(reply_token) || configured_value == Some(reply_token) {
            return Err("Gateway 和回复接口必须使用不同的凭据".into());
        }
        self.secret = if configured(self.mode) {
            configured_value
                .filter(|s| !s.contains("${"))
                .map(str::to_owned)
        } else if let Some(secret) = provided {
            Some(secret)
        } else if self.mode == "password" {
            return Err("OpenClaw 配置了密码认证但缺少密码".into());
        } else {
            Some(random_token()?)
        };
        Ok(())
    }

    pub fn configure_client(&self, command: &mut Command) {
        self.configure_paths(command);
        command.env("OPENCLAW_GATEWAY_PORT", self.port.to_string());
        command.env_remove("OPENCLAW_GATEWAY_URL");
        command.env("AIMONITOR_MANAGED_GATEWAY", "1");
        if let Some(secret) = &self.secret {
            // Environment overrides accept paired credentials. The --url CLI
            // flag would require putting a credential on the command line.
            command.env(
                "OPENCLAW_GATEWAY_URL",
                format!("ws://127.0.0.1:{}", self.port),
            );
            command.env_remove("OPENCLAW_GATEWAY_PASSWORD");
            command.env_remove("OPENCLAW_GATEWAY_TOKEN");
            let key = if self.mode == "password" {
                "OPENCLAW_GATEWAY_PASSWORD"
            } else {
                "OPENCLAW_GATEWAY_TOKEN"
            };
            command.env(key, secret);
        }
    }

    pub fn configure_server(&self, command: &mut Command) {
        self.configure_client(command);
        // Keep ownership of the Gateway across plugin reloads. Mirror the
        // bundled launcher's Windows stack size when bypassing its respawn.
        command
            .env("OPENCLAW_NO_RESPAWN", "1")
            .env_remove("NODE_COMPILE_CACHE");
        if cfg!(windows) {
            command.arg("--stack-size=8192");
        }
        command.arg(&self.cli).args([
            "gateway",
            "run",
            "--allow-unconfigured",
            "--bind",
            "loopback",
            "--port",
            &self.port.to_string(),
            "--auth",
            self.mode,
        ]);
    }

    #[cfg(test)]
    pub fn configure_health(&self, command: &mut Command) {
        self.configure_client(command);
        command
            .env_remove("AIMONITOR_REPLY_TOKEN")
            .env_remove("AIMONITOR_INGEST_TOKEN")
            .arg(&self.cli)
            .args(["gateway", "health", "--json", "--timeout", "5000"]);
    }

    #[cfg(test)]
    pub fn healthy(output: &std::process::Output) -> bool {
        output.status.success()
            && serde_json::from_slice::<serde_json::Value>(&output.stdout)
                .is_ok_and(|response| response["ok"] == true)
    }
}

#[cfg(test)]
#[path = "gateway_tests.rs"]
mod tests;
