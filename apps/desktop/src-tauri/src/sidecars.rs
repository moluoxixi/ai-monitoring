//! Every spawn and registration shares the exit lock. Quitting while the
//! startup page is visible must never leave a bootstrap or a late child alive.
use std::collections::HashMap;
use std::io::{Error, Result};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::Mutex;
use std::thread::sleep;
use std::time::{Duration, Instant};

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub enum Role {
    Bootstrap,
    Gateway,
    Monitor,
}

#[derive(Default)]
struct Processes {
    started: bool,
    quitting: bool,
    children: HashMap<Role, Child>,
}

#[derive(Default)]
pub struct Sidecars(Mutex<Processes>);

impl Sidecars {
    pub fn begin(&self) -> bool {
        let Ok(mut state) = self.0.lock() else {
            return false;
        };
        if state.started || state.quitting {
            return false;
        }
        state.started = true;
        true
    }

    pub fn spawn(&self, role: Role, command: &mut Command) -> Result<()> {
        let mut state = self
            .0
            .lock()
            .map_err(|_| Error::other("无法访问桌面服务状态"))?;
        if state.quitting || !state.started || state.children.contains_key(&role) {
            return Err(Error::other("桌面服务已启动或正在退出"));
        }
        // Isolate the bootstrap's nested CLI processes from the GUI. Do not
        // send a signal to the GUI's group or to any pre-existing service.
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            command.process_group(0);
        }
        let child = command.stdin(Stdio::null()).spawn()?;
        state.children.insert(role, child);
        Ok(())
    }

    pub fn try_wait(&self, role: Role) -> Result<Option<ExitStatus>> {
        let mut state = self
            .0
            .lock()
            .map_err(|_| Error::other("无法访问桌面服务状态"))?;
        let child = state
            .children
            .get_mut(&role)
            .ok_or_else(|| Error::other("桌面服务已停止"))?;
        let status = child.try_wait()?;
        if status.is_some() {
            state.children.remove(&role);
        }
        Ok(status)
    }

    pub fn wait_for_bootstrap(&self, timeout: Duration) -> Result<()> {
        let deadline = Instant::now() + timeout;
        loop {
            if let Some(status) = self.try_wait(Role::Bootstrap)? {
                return if status.success() {
                    Ok(())
                } else {
                    Err(Error::other(
                        "OpenClaw 插件初始化失败，请检查用户数据目录权限和插件完整性后重试",
                    ))
                };
            }
            if Instant::now() >= deadline {
                return Err(Error::other(
                    "OpenClaw 插件初始化超时，请检查磁盘空间和目录权限后重试",
                ));
            }
            sleep(Duration::from_millis(80));
        }
    }

    pub fn stop(&self, quitting: bool) {
        if let Ok(mut state) = self.0.lock() {
            state.quitting |= quitting;
            // Stop the producer before taking down its delivery transport.
            for role in [Role::Monitor, Role::Gateway, Role::Bootstrap] {
                let Some(mut child) = state.children.remove(&role) else {
                    continue;
                };
                if matches!(child.try_wait(), Ok(None)) {
                    let pid = child.id();
                    #[cfg(windows)]
                    let mut kill = Command::new("taskkill");
                    #[cfg(windows)]
                    kill.args(["/PID", &pid.to_string(), "/T", "/F"]);
                    #[cfg(unix)]
                    let mut kill = Command::new("/bin/kill");
                    #[cfg(unix)]
                    kill.args(["-KILL", "--", &format!("-{pid}")]);
                    let _ = kill.stdout(Stdio::null()).stderr(Stdio::null()).status();
                    let _ = child.kill();
                }
                let _ = child.wait();
            }
            state.started = false;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bootstrap(script: &str) -> Command {
        let mut command = Command::new("node");
        command.args(["-e", script]).env_clear();
        for key in ["PATH", "SystemRoot"] {
            if let Some(value) = std::env::var_os(key) {
                command.env(key, value);
            }
        }
        command
    }

    #[test]
    fn quitting_stops_nested_bootstrap_commands() {
        use std::io::Read;
        let sidecars = Sidecars::default();
        assert!(sidecars.begin());
        let mut command = bootstrap(
            r#"
            const script = "process.stdout.write('1'); setTimeout(() => process.stdout.write('orphan'), 3000)";
            require('node:child_process').spawn(process.execPath, ['-e', script], {stdio: 'inherit'});
        "#,
        );
        sidecars
            .spawn(Role::Bootstrap, command.stdout(Stdio::piped()))
            .unwrap();
        let mut output = sidecars
            .0
            .lock()
            .unwrap()
            .children
            .get_mut(&Role::Bootstrap)
            .unwrap()
            .stdout
            .take()
            .unwrap();
        let mut ready = [0_u8; 1];
        output.read_exact(&mut ready).unwrap();
        assert_eq!(ready, [b'1']);
        sidecars.stop(true);
        assert_eq!(output.read(&mut ready).unwrap(), 0);
    }

    #[test]
    fn timeout_allows_retry_but_quitting_blocks_late_spawns() {
        let sidecars = Sidecars::default();
        assert!(sidecars.begin());
        assert!(!sidecars.begin());
        sidecars
            .spawn(
                Role::Bootstrap,
                &mut bootstrap("setTimeout(() => {}, 30000)"),
            )
            .unwrap();
        assert!(sidecars
            .wait_for_bootstrap(Duration::ZERO)
            .unwrap_err()
            .to_string()
            .contains("超时"));
        sidecars.stop(false);
        assert!(sidecars.begin());
        sidecars
            .spawn(Role::Bootstrap, &mut bootstrap("process.exit(0)"))
            .unwrap();
        sidecars
            .wait_for_bootstrap(Duration::from_secs(10))
            .unwrap();
        sidecars.stop(true);
        assert!(!sidecars.begin());
        assert!(sidecars
            .spawn(Role::Gateway, &mut bootstrap("process.exit(0)"))
            .is_err());
        assert!(sidecars
            .spawn(Role::Monitor, &mut bootstrap("process.exit(0)"))
            .is_err());
    }

    #[test]
    fn a_failed_bootstrap_is_reaped_and_reported() {
        let sidecars = Sidecars::default();
        assert!(sidecars.begin());
        sidecars
            .spawn(Role::Bootstrap, &mut bootstrap("process.exit(1)"))
            .unwrap();
        assert!(sidecars
            .wait_for_bootstrap(Duration::from_secs(10))
            .unwrap_err()
            .to_string()
            .contains("初始化失败"));
        assert!(sidecars.0.lock().unwrap().children.is_empty());
    }
}
