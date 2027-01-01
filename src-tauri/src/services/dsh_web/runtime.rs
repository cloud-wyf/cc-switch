//! Own one DSH Web process tree. Browser credentials remain in this module.

use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use process_wrap::tokio::{ChildWrapper, CommandWrap, KillOnDrop};
use serde::Serialize;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;
use tokio::sync::oneshot;
use url::Url;

pub(super) type Notify = Arc<dyn Fn() + Send + Sync>;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum DshWebPhase {
    #[default]
    Stopped,
    Starting,
    Running,
    Stopping,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DshWebStatus {
    pub phase: DshWebPhase,
    pub error: Option<String>,
}

#[derive(Default)]
struct Session {
    generation: u64,
    status: DshWebStatus,
    /// Includes DSH's browser-login capability; never serialize or log it.
    url: Option<String>,
    stop: Option<oneshot::Sender<()>>,
}

#[derive(Default)]
pub(super) struct DshWebRuntime {
    session: Mutex<Session>,
    closing: AtomicBool,
}

impl DshWebRuntime {
    fn session(&self) -> MutexGuard<'_, Session> {
        self.session
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    pub(super) fn status(&self) -> DshWebStatus {
        self.session().status.clone()
    }

    pub(super) fn browser_url(&self) -> Result<String, String> {
        let session = self.session();
        if session.status.phase != DshWebPhase::Running {
            return Err("dsh 网页服务尚未启动".to_owned());
        }
        session
            .url
            .clone()
            .ok_or_else(|| "未获取到 dsh 网页地址".to_owned())
    }

    pub(super) fn close(&self) {
        self.closing.store(true, Ordering::SeqCst);
    }

    pub(super) async fn start(
        self: &Arc<Self>,
        command: Command,
        notify: Notify,
        timeout: Duration,
    ) -> Result<DshWebStatus, String> {
        let (generation, receiver) = {
            let mut session = self.session();
            if self.closing.load(Ordering::SeqCst) {
                return Err("CC Switch 正在退出".to_owned());
            }
            match session.status.phase {
                DshWebPhase::Running => return Ok(session.status.clone()),
                DshWebPhase::Stopping => return Err("dsh 正在停止，请稍后重试".to_owned()),
                DshWebPhase::Starting => (session.generation, None),
                DshWebPhase::Stopped => {
                    let (sender, receiver) = oneshot::channel();
                    session.generation += 1;
                    session.status = DshWebStatus {
                        phase: DshWebPhase::Starting,
                        error: None,
                    };
                    session.url = None;
                    session.stop = Some(sender);
                    (session.generation, Some(receiver))
                }
            }
        };

        if let Some(receiver) = receiver {
            notify();
            let runtime = Arc::clone(self);
            let changed = Arc::clone(&notify);
            tokio::spawn(async move {
                runtime
                    .run(generation, command, receiver, changed, timeout)
                    .await;
            });
        }

        let ready = async {
            loop {
                {
                    let session = self.session();
                    if session.generation != generation {
                        return Err("dsh 启动已取消".to_owned());
                    }
                    match session.status.phase {
                        DshWebPhase::Running => return Ok(session.status.clone()),
                        DshWebPhase::Stopped => {
                            return Err(session
                                .status
                                .error
                                .clone()
                                .unwrap_or_else(|| "dsh 启动已取消".to_owned()));
                        }
                        DshWebPhase::Stopping => return Err("dsh 启动已取消".to_owned()),
                        DshWebPhase::Starting => {}
                    }
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        };
        // The runner owns its startup deadline. Destroying the renderer or
        // cancelling this IPC waiter must neither stop DSH nor remove the deadline.
        ready.await
    }

    pub(super) async fn stop(&self, notify: Notify) -> Result<DshWebStatus, String> {
        let generation = self.session().generation;
        self.cancel(generation, &notify);
        self.wait_stopped(generation).await?;
        Ok(self.status())
    }

    fn cancel(&self, generation: u64, notify: &Notify) {
        let sender = {
            let mut session = self.session();
            if session.generation != generation
                || matches!(
                    session.status.phase,
                    DshWebPhase::Stopped | DshWebPhase::Stopping
                )
            {
                return;
            }
            session.status.phase = DshWebPhase::Stopping;
            session.url = None;
            session.stop.take()
        };
        notify();
        if let Some(sender) = sender {
            if sender.send(()).is_err() {
                self.finish(generation, None, notify);
            }
        }
    }

    async fn wait_stopped(&self, generation: u64) -> Result<(), String> {
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                {
                    let session = self.session();
                    if session.generation != generation
                        || session.status.phase == DshWebPhase::Stopped
                    {
                        return;
                    }
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        })
        .await
        .map_err(|_| "停止 dsh 超时，请稍后重试".to_owned())
    }

    fn ready(&self, generation: u64, url: String, notify: &Notify) {
        {
            let mut session = self.session();
            if session.generation != generation || session.status.phase != DshWebPhase::Starting {
                return;
            }
            session.url = Some(url);
            session.status.phase = DshWebPhase::Running;
        }
        if !self.closing.load(Ordering::SeqCst) {
            notify();
        }
    }

    fn finish(&self, generation: u64, error: Option<String>, notify: &Notify) {
        {
            let mut session = self.session();
            if session.generation != generation {
                return;
            }
            let cancelled = session.status.phase == DshWebPhase::Stopping;
            session.status = DshWebStatus {
                phase: DshWebPhase::Stopped,
                error: if cancelled { None } else { error },
            };
            session.url = None;
            session.stop = None;
        }
        // System-exit cleanup can block the main thread; rebuilding a menu
        // there would wait for that same thread. No renderer needs updates now.
        if !self.closing.load(Ordering::SeqCst) {
            notify();
        }
    }

    async fn run(
        self: Arc<Self>,
        generation: u64,
        mut command: Command,
        mut stop: oneshot::Receiver<()>,
        notify: Notify,
        timeout: Duration,
    ) {
        command
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut wrapped = CommandWrap::from(command);
        wrapped.wrap(KillOnDrop);
        #[cfg(unix)]
        wrapped.wrap(process_wrap::tokio::ProcessGroup::leader());
        #[cfg(windows)]
        {
            let mut flags = process_wrap::tokio::CreationFlags(Default::default());
            flags.0 .0 = 0x0800_0000; // CREATE_NO_WINDOW
            wrapped.wrap(flags).wrap(process_wrap::tokio::JobObject);
        }
        let mut child = match wrapped.spawn() {
            Ok(child) => ChildTreeGuard(Some(child)),
            Err(error) => {
                self.finish(
                    generation,
                    Some(format!("无法启动 dsh，请确认已安装且命令可用：{error}")),
                    &notify,
                );
                return;
            }
        };

        let stdout = child.0.as_mut().unwrap().stdout().take().unwrap();
        let stderr = child.0.as_mut().unwrap().stderr().take().unwrap();
        let runtime = Arc::clone(&self);
        let changed = Arc::clone(&notify);
        let output = tokio::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                if let Some(url) = entry_url(&line) {
                    runtime.ready(generation, url, &changed);
                }
            }
        });
        // Drain diagnostics without copying configuration or login URLs into
        // CC Switch's logs or IPC. DSH writes its own private startup reports.
        let errors = tokio::spawn(async move {
            let mut stderr = stderr;
            let mut sink = tokio::io::sink();
            let _ = tokio::io::copy(&mut stderr, &mut sink).await;
        });

        let startup_deadline = async {
            tokio::time::sleep(timeout).await;
            if self.status().phase != DshWebPhase::Starting {
                std::future::pending::<()>().await;
            }
        };
        let (exit, timed_out) = tokio::select! {
            _ = &mut stop => (None, false),
            exit = child.wait_for_parent() => (Some(exit), false),
            _ = startup_deadline => (None, true),
        };
        let error = if timed_out {
            Some("dsh 启动超时，请检查安装及 Web profile 的启动日志".to_owned())
        } else {
            match exit {
                Some(Ok(exit)) if !exit.success() => Some(format!(
                    "dsh 启动或运行失败（退出码 {}），请检查安装及 dsh 启动日志",
                    exit.code()
                        .map_or_else(|| "?".to_owned(), |code| code.to_string())
                )),
                Some(Ok(_)) if self.status().phase == DshWebPhase::Starting => {
                    Some("dsh 已退出，未启动网页服务，请检查 dsh 启动日志".to_owned())
                }
                Some(Err(error)) => Some(format!("读取 dsh 进程状态失败：{error}")),
                _ => None,
            }
        };
        child.kill_and_wait().await;
        output.abort();
        errors.abort();
        self.finish(generation, error, &notify);
    }
}

/// Only the installed DSH Web application's login entry is accepted.
fn entry_url(line: &str) -> Option<String> {
    let raw = line.trim().strip_prefix("dsh web: ")?.trim();
    let url = Url::parse(raw).ok()?;
    if url.scheme() != "http"
        || !matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"))
        || url.port().is_none_or(|port| port == 0)
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return None;
    }
    Some(url.to_string())
}

struct ChildTreeGuard(Option<Box<dyn ChildWrapper>>);

impl ChildTreeGuard {
    async fn wait_for_parent(&mut self) -> std::io::Result<std::process::ExitStatus> {
        self.0.as_mut().unwrap().inner_mut().wait().await
    }

    async fn kill_and_wait(&mut self) {
        if let Some(child) = self.0.as_mut() {
            let _ = child.start_kill();
            let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
        }
        self.0 = None;
    }
}

impl Drop for ChildTreeGuard {
    fn drop(&mut self) {
        if let Some(mut child) = self.0.take() {
            let _ = child.start_kill();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    fn node(script: &str) -> Command {
        let mut command = Command::new("node");
        command.args(["-e", script]);
        command
    }

    fn notify() -> Notify {
        Arc::new(|| {})
    }

    const SERVER: &str = r#"
        require('node:http').createServer((_, res) => res.end('ok')).listen(0, '127.0.0.1', function () {
            console.log('dsh web: http://127.0.0.1:' + this.address().port + '/?token=private-login');
        });
    "#;

    #[tokio::test]
    async fn starts_once_keeps_login_private_and_stops_the_server() {
        let runtime = Arc::new(DshWebRuntime::default());
        let launches = Arc::new(AtomicUsize::new(0));
        let count = Arc::clone(&launches);
        let changed: Notify = Arc::new(move || {
            count.fetch_add(1, Ordering::SeqCst);
        });
        let (first, second) = tokio::join!(
            runtime.start(node(SERVER), Arc::clone(&changed), Duration::from_secs(10)),
            runtime.start(
                node("process.exit(1)"),
                Arc::clone(&changed),
                Duration::from_secs(10)
            )
        );
        assert_eq!(first.unwrap().phase, DshWebPhase::Running);
        assert_eq!(second.unwrap().phase, DshWebPhase::Running);
        assert_eq!(launches.load(Ordering::SeqCst), 2);
        let url = Url::parse(&runtime.browser_url().unwrap()).unwrap();
        assert_eq!(url.query(), Some("token=private-login"));
        assert!(!serde_json::to_string(&runtime.status())
            .unwrap()
            .contains("private-login"));
        let address = format!("127.0.0.1:{}", url.port().unwrap());
        assert!(tokio::net::TcpStream::connect(&address).await.is_ok());
        runtime.stop(notify()).await.unwrap();
        assert_eq!(runtime.status().phase, DshWebPhase::Stopped);
        assert!(runtime.browser_url().is_err());
        assert!(tokio::net::TcpStream::connect(&address).await.is_err());
    }

    #[tokio::test]
    async fn reports_a_failed_start_and_allows_retry() {
        let runtime = Arc::new(DshWebRuntime::default());
        assert!(runtime
            .start(node("process.exit(1)"), notify(), Duration::from_secs(5))
            .await
            .is_err());
        assert!(runtime.status().error.is_some());
        runtime
            .start(node(SERVER), notify(), Duration::from_secs(10))
            .await
            .unwrap();
        assert!(runtime.status().error.is_none());
        runtime.stop(notify()).await.unwrap();
    }

    #[tokio::test]
    async fn shutdown_stops_the_owned_service_without_refreshing_the_tray() {
        let runtime = Arc::new(DshWebRuntime::default());
        let notifications = Arc::new(AtomicUsize::new(0));
        let count = Arc::clone(&notifications);
        let changed: Notify = Arc::new(move || {
            count.fetch_add(1, Ordering::SeqCst);
        });
        runtime
            .start(node(SERVER), changed, Duration::from_secs(10))
            .await
            .unwrap();
        let url = Url::parse(&runtime.browser_url().unwrap()).unwrap();
        let address = format!("127.0.0.1:{}", url.port().unwrap());
        let before_exit = notifications.load(Ordering::SeqCst);
        runtime.close();
        runtime.stop(notify()).await.unwrap();
        assert_eq!(runtime.status().phase, DshWebPhase::Stopped);
        assert_eq!(notifications.load(Ordering::SeqCst), before_exit);
        assert!(tokio::net::TcpStream::connect(address).await.is_err());
        assert!(runtime
            .start(node(SERVER), notify(), Duration::from_secs(5))
            .await
            .is_err());
    }

    #[tokio::test]
    async fn a_startup_timeout_cleans_up_and_shutdown_prevents_restart() {
        let runtime = Arc::new(DshWebRuntime::default());
        let result = runtime
            .start(
                node("setInterval(() => {}, 1000)"),
                notify(),
                Duration::from_millis(200),
            )
            .await;
        assert!(result.unwrap_err().contains("超时"));
        assert_eq!(runtime.status().phase, DshWebPhase::Stopped);
        assert!(runtime.status().error.as_deref().unwrap().contains("超时"));
        runtime.close();
        assert!(runtime
            .start(node(SERVER), notify(), Duration::from_secs(5))
            .await
            .is_err());
    }

    #[tokio::test]
    async fn stopping_kills_descendants_that_own_the_listener() {
        let runtime = Arc::new(DshWebRuntime::default());
        let script = format!(
            "require('node:child_process').spawn(process.execPath, ['-e', {}], {{stdio: 'inherit'}}); setInterval(() => {{}}, 1000);",
            serde_json::to_string(SERVER).unwrap()
        );
        runtime
            .start(node(&script), notify(), Duration::from_secs(10))
            .await
            .unwrap();
        let url = Url::parse(&runtime.browser_url().unwrap()).unwrap();
        let address = format!("127.0.0.1:{}", url.port().unwrap());
        runtime.stop(notify()).await.unwrap();
        assert!(tokio::net::TcpStream::connect(address).await.is_err());
    }

    #[test]
    fn rejects_nonlocal_entries_and_keeps_the_authentication_fragment() {
        assert_eq!(
            entry_url("dsh web: http://127.0.0.1:12345/#token=secret"),
            Some("http://127.0.0.1:12345/#token=secret".to_owned())
        );
        assert_eq!(
            entry_url("dsh web: http://127.0.0.1:12345/?token=secret"),
            Some("http://127.0.0.1:12345/?token=secret".to_owned())
        );
        for line in [
            "dsh web: https://example.com:12345/",
            "dsh web: http://0.0.0.0:12345/",
            "dsh web: http://127.0.0.1@evil.example:12345/",
            "dsh web: http://localhost/",
            "other plugin: http://127.0.0.1:12345/",
        ] {
            assert!(entry_url(line).is_none());
        }
    }

    #[tokio::test]
    async fn stopping_only_affects_the_owned_process_tree() {
        let mut command = node(SERVER);
        command
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        let mut outside = command.spawn().unwrap();
        let mut lines = BufReader::new(outside.stdout.take().unwrap()).lines();
        let line = tokio::time::timeout(Duration::from_secs(10), lines.next_line())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let url = Url::parse(&entry_url(&line).unwrap()).unwrap();
        let address = format!("127.0.0.1:{}", url.port().unwrap());
        let runtime = Arc::new(DshWebRuntime::default());
        runtime
            .start(node(SERVER), notify(), Duration::from_secs(10))
            .await
            .unwrap();
        runtime.stop(notify()).await.unwrap();
        assert!(outside.try_wait().unwrap().is_none());
        assert!(tokio::net::TcpStream::connect(address).await.is_ok());
        outside.kill().await.unwrap();
    }

    #[tokio::test]
    async fn abandoning_the_ipc_waiter_does_not_stop_a_healthy_service() {
        let runtime = Arc::new(DshWebRuntime::default());
        let starter = Arc::clone(&runtime);
        let waiter = tokio::spawn(async move {
            starter
                .start(node(SERVER), notify(), Duration::from_secs(10))
                .await
        });
        while runtime.status().phase == DshWebPhase::Stopped {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        waiter.abort();
        tokio::time::timeout(Duration::from_secs(10), async {
            while runtime.status().phase != DshWebPhase::Running {
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        })
        .await
        .unwrap();
        assert!(runtime.browser_url().is_ok());
        runtime.stop(notify()).await.unwrap();
    }

    #[tokio::test]
    async fn abandoning_the_ipc_waiter_preserves_startup_timeout_cleanup() {
        let runtime = Arc::new(DshWebRuntime::default());
        let starter = Arc::clone(&runtime);
        let waiter = tokio::spawn(async move {
            starter
                .start(
                    node("setInterval(() => {}, 1000)"),
                    notify(),
                    Duration::from_millis(250),
                )
                .await
        });
        while runtime.status().phase == DshWebPhase::Stopped {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        waiter.abort();
        let generation = runtime.session().generation;
        runtime.wait_stopped(generation).await.unwrap();
        assert!(runtime.status().error.as_deref().unwrap().contains("超时"));
    }
}
