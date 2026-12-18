use std::collections::VecDeque;
use std::time::{Duration, Instant};

#[cfg(target_os = "linux")]
use gtk::prelude::*;
#[cfg(target_os = "linux")]
use std::{cell::RefCell, rc::Rc};
#[cfg(target_os = "linux")]
use tauri::{Manager, Webview};
#[cfg(target_os = "linux")]
use webkit2gtk::{LoadEvent, WebProcessTerminationReason, WebViewExt};

const MAX_RECOVERIES_IN_WINDOW: usize = 3;
const RECOVERY_WINDOW: Duration = Duration::from_secs(60);
const RECOVERY_BACKOFFS: [Duration; MAX_RECOVERIES_IN_WINDOW] = [
    Duration::from_millis(250),
    Duration::from_secs(1),
    Duration::from_secs(3),
];

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum TerminationKind {
    Unexpected,
    ByApi,
}

#[derive(Debug, Eq, PartialEq)]
enum RecoveryDecision {
    Ignore,
    Reload {
        delay: Duration,
        fallback_uri: Option<String>,
        attempt: usize,
    },
    Exhausted,
}

#[derive(Debug, Eq, PartialEq)]
enum ReloadTarget {
    ReloadCurrent,
    LoadUri(String),
    None,
}

#[derive(Default)]
struct WebProcessRecoveryPolicy {
    recent_crashes: VecDeque<Instant>,
    recovery_pending: bool,
    destroyed: bool,
    last_uri: Option<String>,
}

impl WebProcessRecoveryPolicy {
    fn new() -> Self {
        Self::default()
    }

    fn record_uri(&mut self, uri: Option<&str>) {
        if let Some(uri) = recoverable_uri(uri) {
            self.last_uri = Some(uri.to_string());
        }
    }

    fn on_terminated(
        &mut self,
        now: Instant,
        kind: TerminationKind,
        current_uri: Option<&str>,
    ) -> RecoveryDecision {
        if self.destroyed || kind != TerminationKind::Unexpected || self.recovery_pending {
            return RecoveryDecision::Ignore;
        }
        self.record_uri(current_uri);
        while let Some(&oldest) = self.recent_crashes.front() {
            if now.saturating_duration_since(oldest) >= RECOVERY_WINDOW {
                self.recent_crashes.pop_front();
            } else {
                break;
            }
        }
        if self.recent_crashes.len() >= MAX_RECOVERIES_IN_WINDOW {
            return RecoveryDecision::Exhausted;
        }
        let attempt = self.recent_crashes.len();
        let delay = RECOVERY_BACKOFFS[attempt];
        self.recent_crashes.push_back(now);
        self.recovery_pending = true;
        RecoveryDecision::Reload {
            delay,
            fallback_uri: self.last_uri.clone(),
            attempt: attempt + 1,
        }
    }

    fn finish_scheduled_reload(&mut self) -> bool {
        let was_pending = self.recovery_pending;
        self.recovery_pending = false;
        was_pending && !self.destroyed
    }

    fn on_load_finished(&mut self) {
        self.recovery_pending = false;
    }

    fn mark_destroyed(&mut self) {
        self.destroyed = true;
        self.recovery_pending = false;
    }
}

fn recoverable_uri(uri: Option<&str>) -> Option<&str> {
    uri.map(str::trim)
        .filter(|uri| !uri.is_empty() && *uri != "about:blank")
}

fn reload_target(current_uri: Option<&str>, fallback_uri: Option<&str>) -> ReloadTarget {
    if recoverable_uri(current_uri).is_some() {
        ReloadTarget::ReloadCurrent
    } else if let Some(uri) = recoverable_uri(fallback_uri) {
        ReloadTarget::LoadUri(uri.to_string())
    } else {
        ReloadTarget::None
    }
}

#[cfg(any(target_os = "linux", test))]
fn should_restore_window_chrome(label: &str) -> bool {
    label == "main" || label.starts_with("gateway-")
}

#[cfg(target_os = "linux")]
fn termination_kind(reason: WebProcessTerminationReason) -> TerminationKind {
    match reason {
        WebProcessTerminationReason::TerminatedByApi => TerminationKind::ByApi,
        _ => TerminationKind::Unexpected,
    }
}

#[cfg(target_os = "linux")]
fn app_is_quitting(webview: &Webview) -> bool {
    webview
        .app_handle()
        .try_state::<crate::DesktopState>()
        .is_some_and(|state| state.is_quitting())
}

#[cfg(target_os = "linux")]
pub fn install_webview(webview: &Webview) {
    let target = webview.clone();
    if let Err(error) = webview.with_webview(move |platform| {
        install(&platform.inner(), target);
    }) {
        eprintln!(
            "Could not install WebKit crash recovery for '{}': {error}",
            webview.label()
        );
    }
}

#[cfg(target_os = "linux")]
fn install(view: &webkit2gtk::WebView, webview: Webview) {
    let policy = Rc::new(RefCell::new(WebProcessRecoveryPolicy::new()));
    policy.borrow_mut().record_uri(view.uri().as_deref());

    let load_policy = Rc::clone(&policy);
    view.connect_load_changed(move |view, event| {
        let mut policy = load_policy.borrow_mut();
        match event {
            LoadEvent::Started | LoadEvent::Committed => {
                policy.record_uri(view.uri().as_deref());
            }
            LoadEvent::Finished => {
                policy.record_uri(view.uri().as_deref());
                policy.on_load_finished();
            }
            _ => {}
        }
    });

    let term_policy = Rc::clone(&policy);
    let term_webview = webview.clone();
    view.connect_web_process_terminated(move |view, reason| {
        if app_is_quitting(&term_webview) {
            return;
        }
        let kind = termination_kind(reason);
        if kind == TerminationKind::Unexpected && should_restore_window_chrome(term_webview.label())
        {
            crate::window_chrome::loading(&term_webview);
        }
        let decision =
            term_policy
                .borrow_mut()
                .on_terminated(Instant::now(), kind, view.uri().as_deref());
        match decision {
            RecoveryDecision::Ignore => {}
            RecoveryDecision::Exhausted => {
                eprintln!(
                    "WebKitWebProcess for '{}' terminated repeatedly ({reason:?}); skipping automatic reload.",
                    term_webview.label()
                );
            }
            RecoveryDecision::Reload {
                delay,
                fallback_uri,
                attempt,
            } => {
                eprintln!(
                    "WebKitWebProcess for '{}' terminated ({reason:?}); reloading (attempt {attempt}/{MAX_RECOVERIES_IN_WINDOW}).",
                    term_webview.label()
                );
                let weak_view = view.downgrade();
                let timer_policy = Rc::clone(&term_policy);
                let timer_webview = term_webview.clone();
                gtk::glib::timeout_add_local_once(delay, move || {
                    if !timer_policy.borrow_mut().finish_scheduled_reload() {
                        return;
                    }
                    if app_is_quitting(&timer_webview) {
                        return;
                    }
                    let Some(view) = weak_view.upgrade() else {
                        return;
                    };
                    match reload_target(view.uri().as_deref(), fallback_uri.as_deref()) {
                        ReloadTarget::ReloadCurrent => view.reload(),
                        ReloadTarget::LoadUri(uri) => view.load_uri(&uri),
                        ReloadTarget::None => {}
                    }
                });
            }
        }
    });

    view.connect_destroy(move |_| {
        policy.borrow_mut().mark_destroyed();
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backs_off_and_stops_after_window_cap_then_recovers_after_window_expires() {
        let mut policy = WebProcessRecoveryPolicy::new();
        let start = Instant::now();
        policy.record_uri(Some("http://127.0.0.1:18789/"));

        for (index, expected_delay) in RECOVERY_BACKOFFS.into_iter().enumerate() {
            let now = start + Duration::from_secs((index as u64) * 5);
            assert_eq!(
                policy.on_terminated(now, TerminationKind::Unexpected, None),
                RecoveryDecision::Reload {
                    delay: expected_delay,
                    fallback_uri: Some("http://127.0.0.1:18789/".to_string()),
                    attempt: index + 1,
                }
            );
            assert_eq!(
                policy.on_terminated(now, TerminationKind::Unexpected, None),
                RecoveryDecision::Ignore
            );
            assert!(policy.finish_scheduled_reload());
            policy.on_load_finished();
        }

        assert_eq!(
            policy.on_terminated(
                start + Duration::from_secs(20),
                TerminationKind::Unexpected,
                None,
            ),
            RecoveryDecision::Exhausted
        );

        assert_eq!(
            policy.on_terminated(
                start + RECOVERY_WINDOW + Duration::from_secs(1),
                TerminationKind::Unexpected,
                None,
            ),
            RecoveryDecision::Reload {
                delay: RECOVERY_BACKOFFS[2],
                fallback_uri: Some("http://127.0.0.1:18789/".to_string()),
                attempt: 3,
            }
        );
    }

    #[test]
    fn ignores_api_termination_and_destroyed_views() {
        let mut policy = WebProcessRecoveryPolicy::new();
        let now = Instant::now();

        assert_eq!(
            policy.on_terminated(now, TerminationKind::ByApi, Some("http://127.0.0.1:18789/")),
            RecoveryDecision::Ignore
        );

        assert!(matches!(
            policy.on_terminated(
                now,
                TerminationKind::Unexpected,
                Some("http://127.0.0.1:18789/"),
            ),
            RecoveryDecision::Reload { .. }
        ));
        policy.mark_destroyed();
        assert!(!policy.finish_scheduled_reload());
        assert_eq!(
            policy.on_terminated(
                now + Duration::from_secs(1),
                TerminationKind::Unexpected,
                None
            ),
            RecoveryDecision::Ignore
        );
    }

    #[test]
    fn prefers_live_uri_and_falls_back_to_last_known_non_blank_uri() {
        let mut policy = WebProcessRecoveryPolicy::new();
        policy.record_uri(Some("http://127.0.0.1:18789/chat"));
        policy.record_uri(Some("about:blank"));
        policy.record_uri(Some(""));
        policy.record_uri(None);

        assert_eq!(
            reload_target(
                Some("http://127.0.0.1:18789/chat"),
                policy.last_uri.as_deref()
            ),
            ReloadTarget::ReloadCurrent
        );
        assert_eq!(
            reload_target(None, policy.last_uri.as_deref()),
            ReloadTarget::LoadUri("http://127.0.0.1:18789/chat".to_string())
        );
        assert_eq!(
            reload_target(Some("about:blank"), policy.last_uri.as_deref()),
            ReloadTarget::LoadUri("http://127.0.0.1:18789/chat".to_string())
        );
        assert_eq!(reload_target(None, Some("about:blank")), ReloadTarget::None);
    }

    #[test]
    fn restores_window_chrome_only_for_dashboard_windows() {
        assert!(should_restore_window_chrome("main"));
        assert!(should_restore_window_chrome("gateway-1"));
        assert!(!should_restore_window_chrome("quickchat"));
    }
}
