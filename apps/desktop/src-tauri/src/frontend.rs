//! Keeps the window usable when the webview hangs or its process dies.
//!
//! The page intercepts window close requests to save the workspace, and Tauri cancels the native
//! close while that listener exists. Without this module, a page that cannot run JavaScript would
//! leave a window that ignores its close button.

#[cfg(target_os = "linux")]
use std::time::Instant;
use std::{
    sync::{Mutex, MutexGuard, PoisonError},
    time::Duration,
};

use strata_app::AppService;
use tauri::{Manager, State, Webview, Window, WindowEvent, webview::PageLoadEvent};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tokio_util::sync::CancellationToken;

/// How long the page may take to acknowledge a close request before Strata offers to force it.
const CLOSE_ACK_TIMEOUT: Duration = Duration::from_secs(3);
/// A second crash within this window means that reloading does not help.
#[cfg(target_os = "linux")]
const CRASH_LOOP_WINDOW: Duration = Duration::from_secs(30);

#[derive(Default)]
pub struct Frontend(Mutex<FrontendState>);

#[derive(Default)]
struct FrontendState {
    /// Cancelled when the page that opened the current database sessions goes away.
    lifetime: CancellationToken,
    close: CloseState,
    attempts: u64,
    ended: bool,
    #[cfg(target_os = "linux")]
    last_crash: Option<Instant>,
}

#[derive(Default, PartialEq)]
enum CloseState {
    #[default]
    Idle,
    AwaitingPage(u64),
    Prompting,
}

#[derive(Debug, PartialEq)]
enum CloseRequest {
    /// No page is left to ask.
    Destroy,
    AwaitPage(u64),
    AlreadyPending,
}

impl Frontend {
    fn state(&self) -> MutexGuard<'_, FrontendState> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn lifetime(&self) -> CancellationToken {
        self.state().lifetime.clone()
    }

    fn page_started(&self) {
        let mut state = self.state();
        state.ended = false;
        std::mem::take(&mut state.lifetime).cancel();
    }

    fn request_close(&self) -> CloseRequest {
        let mut state = self.state();
        if state.ended {
            return CloseRequest::Destroy;
        }
        if state.close != CloseState::Idle {
            return CloseRequest::AlreadyPending;
        }
        state.attempts += 1;
        state.close = CloseState::AwaitingPage(state.attempts);
        CloseRequest::AwaitPage(state.attempts)
    }

    fn acknowledge_close(&self) {
        let mut state = self.state();
        if matches!(state.close, CloseState::AwaitingPage(_)) {
            state.close = CloseState::Idle;
        }
    }

    /// Returns whether to prompt because the page never answered this attempt.
    fn close_unanswered(&self, attempt: u64) -> bool {
        let mut state = self.state();
        let unanswered = state.close == CloseState::AwaitingPage(attempt);
        if unanswered {
            state.close = CloseState::Prompting;
        }
        unanswered
    }

    fn prompt_dismissed(&self) {
        self.state().close = CloseState::Idle;
    }

    /// Records a crash and returns whether to reload the page.
    #[cfg(target_os = "linux")]
    fn web_process_ended(&self, now: Instant) -> bool {
        let mut state = self.state();
        state.ended = true;
        state
            .last_crash
            .replace(now)
            .is_none_or(|last| now.duration_since(last) > CRASH_LOOP_WINDOW)
    }
}

#[tauri::command]
pub fn acknowledge_close(frontend: State<'_, Frontend>) {
    frontend.acknowledge_close();
}

/// Closes the sessions of a page that was reloaded, because nothing can reach them anymore.
pub fn on_page_load(webview: &Webview, event: PageLoadEvent) {
    if event != PageLoadEvent::Started {
        return;
    }
    webview.state::<Frontend>().page_started();
    let app = webview.app_handle().clone();
    tauri::async_runtime::spawn(async move {
        app.state::<AppService>()
            .close_disconnected_sessions()
            .await;
    });
}

pub fn on_window_event(window: &Window, event: &WindowEvent) {
    if !matches!(event, WindowEvent::CloseRequested { .. }) {
        return;
    }
    match window.state::<Frontend>().request_close() {
        CloseRequest::Destroy => destroy(window),
        CloseRequest::AlreadyPending => {}
        CloseRequest::AwaitPage(attempt) => {
            let window = window.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(CLOSE_ACK_TIMEOUT).await;
                if window.state::<Frontend>().close_unanswered(attempt) {
                    prompt_to_force_close(window);
                }
            });
        }
    }
}

fn prompt_to_force_close(window: Window) {
    eprintln!("Strata: the interface did not answer a close request");
    window
        .dialog()
        .message(
            "You can wait for it to finish, or close it now. Closing now can lose SQL edits from \
             the last few seconds and rolls back open transactions.",
        )
        .title("Strata is not responding")
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(
            "Close now".into(),
            "Wait".into(),
        ))
        .parent(&window)
        .show(move |close| {
            window.state::<Frontend>().prompt_dismissed();
            if close {
                #[cfg(target_os = "linux")]
                terminate_web_process(&window);
                destroy(&window);
            }
        });
}

fn destroy(window: &Window) {
    if let Err(error) = window.destroy() {
        eprintln!("Strata: could not close the window: {error}");
    }
}

/// A stuck web process outlives the app by ten seconds and then reports a crash.
#[cfg(target_os = "linux")]
fn terminate_web_process(window: &Window) {
    use webkit2gtk::WebViewExt;

    if let Some(webview) = window.get_webview_window(window.label()) {
        let _ = webview.with_webview(|webview| webview.inner().terminate_web_process());
    }
}

/// Reloads the page when WebKit's process dies. Wry already does this on macOS.
#[cfg(target_os = "linux")]
pub fn watch_web_process(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    use webkit2gtk::{WebProcessTerminationReason, WebViewExt};

    let handle = window.clone();
    window.with_webview(move |webview| {
        webview
            .inner()
            .connect_web_process_terminated(move |view, reason| {
                if reason == WebProcessTerminationReason::TerminatedByApi {
                    return;
                }
                eprintln!("Strata: the web process ended unexpectedly ({reason:?})");
                let reload = handle.state::<Frontend>().web_process_ended(Instant::now());
                let (title, message) = if reload {
                    view.reload();
                    (
                        "Strata restarted its interface",
                        "The interface stopped working and was restarted. Your SQL tabs were \
                         restored, but edits from the last few seconds may be missing. Database \
                         sessions were closed and open transactions were rolled back.",
                    )
                } else {
                    (
                        "Strata needs to close",
                        "The interface stopped working again right after restarting. Your SQL tabs \
                         are saved, but edits from the last few seconds may be missing.",
                    )
                };
                let window = handle.clone();
                handle
                    .dialog()
                    .message(message)
                    .title(title)
                    .kind(MessageDialogKind::Warning)
                    .parent(&handle)
                    .show(move |_| {
                        if !reload && let Err(error) = window.destroy() {
                            eprintln!("Strata: could not close the window: {error}");
                        }
                    });
            });
    })
}

#[cfg(test)]
mod tests {
    use super::{CloseRequest, Frontend};

    #[test]
    fn prompts_only_when_the_page_leaves_a_close_request_unanswered() {
        let frontend = Frontend::default();
        assert_eq!(frontend.request_close(), CloseRequest::AwaitPage(1));
        assert_eq!(frontend.request_close(), CloseRequest::AlreadyPending);
        assert!(frontend.close_unanswered(1));
        assert_eq!(frontend.request_close(), CloseRequest::AlreadyPending);
        frontend.prompt_dismissed();
        assert_eq!(frontend.request_close(), CloseRequest::AwaitPage(2));
        frontend.acknowledge_close();
        assert!(!frontend.close_unanswered(2));
    }

    #[test]
    fn an_expired_attempt_does_not_prompt_for_a_newer_one() {
        let frontend = Frontend::default();
        assert_eq!(frontend.request_close(), CloseRequest::AwaitPage(1));
        frontend.acknowledge_close();
        assert_eq!(frontend.request_close(), CloseRequest::AwaitPage(2));
        assert!(!frontend.close_unanswered(1));
        assert!(frontend.close_unanswered(2));
    }

    #[test]
    fn a_new_page_cancels_the_sessions_of_the_previous_one() {
        let frontend = Frontend::default();
        let previous = frontend.lifetime();
        frontend.page_started();
        assert!(previous.is_cancelled());
        assert!(!frontend.lifetime().is_cancelled());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn reloads_after_a_crash_unless_it_repeats_and_closes_directly_meanwhile() {
        use std::time::{Duration, Instant};

        let frontend = Frontend::default();
        let start = Instant::now();
        assert!(frontend.web_process_ended(start));
        assert_eq!(frontend.request_close(), CloseRequest::Destroy);
        frontend.page_started();
        assert_eq!(frontend.request_close(), CloseRequest::AwaitPage(1));

        assert!(!frontend.web_process_ended(start + Duration::from_secs(5)));
        assert_eq!(frontend.request_close(), CloseRequest::Destroy);
        assert!(frontend.web_process_ended(start + Duration::from_secs(120)));
    }
}
