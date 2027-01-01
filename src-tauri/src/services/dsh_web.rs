//! DSH Web is owned by CC Switch, independently of renderer windows.

use std::sync::{Arc, LazyLock};
use std::time::Duration;

use tauri::AppHandle;
use tokio::process::Command;

mod runtime;
pub use runtime::{DshWebPhase, DshWebStatus};
use runtime::{DshWebRuntime, Notify};

static RUNTIME: LazyLock<Arc<DshWebRuntime>> = LazyLock::new(|| Arc::new(DshWebRuntime::default()));
const STARTUP_TIMEOUT: Duration = Duration::from_secs(30);

pub fn status() -> DshWebStatus {
    RUNTIME.status()
}

fn notify(app: &AppHandle) -> Notify {
    let app = app.clone();
    Arc::new(move || crate::tray::refresh_tray_menu(&app))
}

fn web_command() -> Command {
    #[cfg(windows)]
    let mut command = {
        // Resolve npm/pnpm/bun launchers through PATHEXT without a visible
        // terminal. Arguments are fixed; no user data enters the shell text.
        let mut command = Command::new("cmd.exe");
        command.args([
            "/D",
            "/S",
            "/C",
            "dsh web --no-open --host 127.0.0.1 --port 0",
        ]);
        command.env("PATH", crate::commands::misc::effective_path_string());
        command
    };
    #[cfg(not(windows))]
    let mut command = {
        let mut command = Command::new("dsh");
        command.args(["web", "--no-open", "--host", "127.0.0.1", "--port", "0"]);
        command
    };
    command.current_dir(crate::config::get_home_dir());
    command
}

pub async fn start(app: &AppHandle) -> Result<DshWebStatus, String> {
    RUNTIME
        .start(web_command(), notify(app), STARTUP_TIMEOUT)
        .await
}

pub async fn stop(app: &AppHandle) -> Result<DshWebStatus, String> {
    RUNTIME.stop(notify(app)).await
}

pub async fn open(app: &AppHandle) -> Result<DshWebStatus, String> {
    start(app).await?;
    // DSH's complete login URL stays in backend memory and goes directly to the
    // browser. Opening a bare origin would discard the browser grant.
    let url = RUNTIME.browser_url()?;
    crate::host_open::open_url(app, &url)
        .map_err(|_| "打开 dsh 网页失败，请检查默认浏览器设置".to_owned())?;
    Ok(status())
}

pub async fn shutdown() {
    RUNTIME.close();
    if let Err(error) = RUNTIME.stop(Arc::new(|| {})).await {
        log::warn!("退出时停止 dsh 失败：{error}");
    }
}
