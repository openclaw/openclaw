//! Same-user session-bus integration for a desktop panel. Gateway credentials stay
//! with GatewayClient; every operation is fenced by its selected route generation.
use crate::gateway_ws::{DesktopMethod, GatewayClient};
use crate::{quickchat, tray, DesktopState, GatewayOperationQueue};
use serde_json::json;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};
use zbus::{fdo, message::Header};

const LEASE: Duration = Duration::from_secs(10);

struct Presenter {
    sender: String,
    generation: u64,
    renewed: Instant,
}

impl Presenter {
    fn is_current(&self, generation: u64, now: Instant) -> bool {
        self.generation == generation && now.duration_since(self.renewed) < LEASE
    }
}

struct Bridge {
    app: AppHandle,
    instance: String,
    presenter: Arc<Mutex<Option<Presenter>>>,
    last_read: Arc<Mutex<Option<Instant>>>,
}

impl Bridge {
    fn route_id(&self, generation: u64) -> String {
        format!("{}:{generation}", self.instance)
    }

    fn generation(&self, route_id: &str) -> fdo::Result<u64> {
        let (generation, _) = self.app.state::<GatewayClient>().desktop_state();
        if route_id != self.route_id(generation) {
            return Err(fdo::Error::Failed(
                "Desktop Gateway changed; refresh before trying again.".into(),
            ));
        }
        Ok(generation)
    }
}

#[zbus::interface(name = "ai.openclaw.Desktop1")]
impl Bridge {
    fn get_state(&self) -> String {
        *self
            .last_read
            .lock()
            .expect("desktop demand mutex poisoned") = Some(Instant::now());
        let gateway = self.app.state::<GatewayClient>();
        gateway.set_desktop_demand(true);
        gateway.activate(self.app.clone());
        let (generation, ready) = gateway.desktop_state();
        json!({"version": 1, "routeId": self.route_id(generation), "ready": ready}).to_string()
    }

    async fn snapshot(&self, route_id: &str) -> fdo::Result<String> {
        let generation = self.generation(route_id)?;
        let gateway = self.app.state::<GatewayClient>();
        let params = json!({"limit":40,"includeDerivedTitles":true,"includeLastMessage":true,"includeGlobal":true});
        let mut active_params = params.clone();
        active_params["activeOnly"] = json!(true);
        let mut snapshot = json!({});
        for (key, method, params) in [
            ("agents", DesktopMethod::Agents, json!({})),
            ("recent", DesktopMethod::Sessions, params),
            ("active", DesktopMethod::Sessions, active_params),
        ] {
            snapshot[key] = gateway
                .desktop_request(generation, method, params)
                .await
                .map_err(fdo::Error::Failed)?;
        }
        self.generation(route_id)?;
        Ok(snapshot.to_string())
    }

    async fn send_prompt(
        &self,
        route_id: &str,
        agent_id: &str,
        session_key: &str,
        message: &str,
        idempotency_key: &str,
    ) -> fdo::Result<String> {
        let generation = self.generation(route_id)?;
        if message.trim().is_empty()
            || message.len() > 32_000
            || agent_id.is_empty()
            || agent_id.len() > 256
            || session_key.len() > 2048
            || idempotency_key.is_empty()
            || idempotency_key.len() > 256
        {
            return Err(fdo::Error::InvalidArgs(
                "Choose an agent and enter a prompt (up to 32,000 bytes).".into(),
            ));
        }
        let mut params = json!({"message":message,"idempotencyKey":idempotency_key});
        // Canonical agent keys carry ownership; creation and the raw global key
        // need their separate agent owner.
        if session_key.is_empty() || session_key == "global" {
            params["agentId"] = json!(agent_id);
        }
        let method = if session_key.is_empty() {
            DesktopMethod::Create
        } else {
            params["sessionKey"] = json!(session_key);
            params["deliver"] = json!(false);
            DesktopMethod::Send
        };
        let result = self
            .app
            .state::<GatewayClient>()
            .desktop_request(generation, method, params)
            .await
            .map_err(fdo::Error::Failed)?;
        Ok(result.to_string())
    }

    fn claim_presenter(
        &self,
        route_id: &str,
        #[zbus(header)] header: Header<'_>,
    ) -> fdo::Result<()> {
        let generation = self.generation(route_id)?;
        let sender = header
            .sender()
            .ok_or_else(|| fdo::Error::AccessDenied("A session-bus sender is required.".into()))?
            .to_string();
        let mut presenter = self
            .presenter
            .lock()
            .expect("desktop presenter mutex poisoned");
        if presenter.as_ref().is_some_and(|current| {
            current.sender != sender && current.is_current(generation, Instant::now())
        }) {
            return Err(fdo::Error::Failed(
                "Another panel is presenting OpenClaw.".into(),
            ));
        }
        *presenter = Some(Presenter {
            sender,
            generation,
            renewed: Instant::now(),
        });
        Ok(())
    }

    async fn activate(
        &self,
        route_id: &str,
        action: &str,
        session_key: &str,
        agent_id: &str,
    ) -> fdo::Result<()> {
        let generation = self.generation(route_id)?;
        if !matches!(
            action,
            "dashboard" | "quickchat" | "session" | "updates" | "quit"
        ) || session_key.len() > 2048
            || agent_id.len() > 256
            || (action == "session"
                && (session_key.is_empty()
                    || (session_key == "global" && agent_id.trim().is_empty())))
        {
            return Err(fdo::Error::InvalidArgs(
                "Unknown desktop action or invalid session.".into(),
            ));
        }
        let app = self.app.clone();
        let action = action.to_string();
        let session_key = session_key.to_string();
        let agent_id = agent_id.to_string();
        let (reply, result) = tokio::sync::oneshot::channel();
        self.app
            .run_on_main_thread(move || {
                let gateway = app.state::<GatewayClient>();
                let state = app.state::<DesktopState>();
                let outcome = match action.as_str() {
                    "dashboard" => state.present_dashboard(&app, Some(generation)),
                    "session" => {
                        state.show_desktop_session(&app, generation, &session_key, &agent_id)
                    }
                    "quit" => {
                        let claimed =
                            gateway.with_desktop_route(generation, |_| Ok(state.claim_quit()));
                        claimed.map(|won| {
                            // Claim under live route authority; teardown takes NAV and
                            // waits for SSH only after releasing Gateway config.
                            if won {
                                state.finish_quit(&app, 0);
                            }
                        })
                    }
                    _ => gateway.with_desktop_route(generation, |_| {
                        match action.as_str() {
                            "quickchat" => quickchat::toggle_quickchat(&app),
                            "updates" => {
                                tray::show_window(&app);
                                crate::updater::spawn_check(app.clone());
                            }
                            _ => unreachable!(),
                        }
                        Ok(())
                    }),
                };
                let _ = reply.send(outcome);
            })
            .map_err(|e| fdo::Error::Failed(e.to_string()))?;
        result
            .await
            .map_err(|_| fdo::Error::Failed("Desktop action interrupted.".into()))?
            .map_err(fdo::Error::Failed)
    }
}

pub(crate) fn present_dashboard(
    gateway: &GatewayClient,
    operations: &GatewayOperationQueue,
    panel_generation: Option<u64>,
    present: impl FnOnce(bool) -> Result<bool, String>,
    focus: impl FnOnce(),
) -> Result<(), String> {
    let generation = panel_generation.unwrap_or_else(|| gateway.desktop_state().0);
    operations.present_or_connect(|editing| {
        gateway.with_desktop_route(generation, |_| {
            let outcome = if editing {
                Ok(true)
            } else {
                present(gateway.desktop_state().1)
            };
            if panel_generation.is_some() {
                focus();
                return outcome.map(|_| true);
            }
            outcome
        })
    })
}

pub(crate) fn session_url(
    ws_url: &str,
    session_key: &str,
    agent_id: &str,
) -> Result<tauri::Url, String> {
    let mut url = crate::remote_gateway::dashboard_url(
        &tauri::Url::parse(ws_url).map_err(|error| error.to_string())?,
    )?;
    url.set_query(None);
    url.set_fragment(None);
    {
        let mut path = url
            .path_segments_mut()
            .map_err(|_| "Gateway URL has no path")?;
        path.pop_if_empty().push("chat");
        if session_key == "global" {
            if agent_id.trim().is_empty() || matches!(agent_id, "." | "..") {
                return Err("Choose the global session's agent.".into());
            }
            // The shared URL contract maps raw global to the selected agent's
            // home route; agent:<id>:global is a distinct literal session.
            path.push(agent_id);
        }
    }
    if session_key != "global" {
        // Control UI bootstrap normalizes this shipped query contract.
        url.query_pairs_mut().append_pair("session", session_key);
    }
    Ok(url)
}

pub(crate) fn start(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        if let Err(error) = run(app.clone()).await {
            eprintln!("Desktop panel bridge unavailable: {error}");
        }
        app.state::<GatewayClient>().set_desktop_demand(false);
        app.state::<DesktopState>()
            .with_tray(|tray| tray.set_visible(true));
    });
}

async fn run(app: AppHandle) -> zbus::Result<()> {
    let presenter = Arc::new(Mutex::new(None::<Presenter>));
    let last_read = Arc::new(Mutex::new(None::<Instant>));
    let bridge = Bridge {
        app: app.clone(),
        instance: uuid::Uuid::new_v4().to_string(),
        presenter: presenter.clone(),
        last_read: last_read.clone(),
    };
    let connection = zbus::connection::Builder::session()?
        .name("ai.openclaw.Desktop")?
        .serve_at("/ai/openclaw/Desktop", bridge)?
        .build()
        .await?;
    let bus = fdo::DBusProxy::new(&connection).await?;
    loop {
        tokio::time::sleep(Duration::from_secs(1)).await;
        let sender = presenter
            .lock()
            .expect("desktop presenter mutex poisoned")
            .as_ref()
            .map(|claim| claim.sender.clone());
        let owner_alive = match sender.as_deref() {
            Some(sender) => bus.name_has_owner(sender.try_into()?).await?,
            None => true,
        };
        let active = last_read
            .lock()
            .expect("desktop demand mutex poisoned")
            .is_some_and(|read| read.elapsed() < LEASE);
        app.state::<GatewayClient>().set_desktop_demand(active);
        let current_app = app.clone();
        let presenter = presenter.clone();
        app.run_on_main_thread(move || {
            let gateway = current_app.state::<GatewayClient>();
            let (generation, _) = gateway.desktop_state();
            // The bus lookup can overlap a new claim; do not apply an old sender's
            // liveness result to its replacement. The next tick checks the new owner.
            let mut claim = presenter.lock().expect("desktop presenter mutex poisoned");
            if claim.as_ref().map(|claim| claim.sender.as_str()) != sender.as_deref() {
                return;
            }
            let _ = gateway.with_desktop_route(generation, |_| {
                let hide = claim.as_ref().is_some_and(|claim| {
                    owner_alive && claim.is_current(generation, Instant::now())
                });
                if !hide {
                    *claim = None;
                }
                current_app
                    .state::<DesktopState>()
                    .with_tray(|tray| tray.set_visible(!hide));
                Ok(())
            });
        })
        .map_err(|error| zbus::Error::Failure(error.to_string()))?;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn open_preserves_the_editor_until_its_latest_connection_attempt_settles() {
        use crate::GatewayOperation::{ConnectRemote, RetryRemote};
        let fixture = crate::gateway_ws::tests::RpcFixture::new().await;
        let (generation, ready) = fixture.client.desktop_state();
        assert!(ready);
        let (finish, wait) = std::sync::mpsc::channel();
        let wait = Mutex::new(wait);
        let operations = GatewayOperationQueue::new(
            move |_, _| {
                wait.lock()
                    .unwrap()
                    .recv_timeout(Duration::from_secs(5))
                    .unwrap();
                Err("fixture connection failed".into())
            },
            |_| unreachable!(),
        );
        let preserve = || {
            for panel in [None, Some(generation)] {
                let mut focused = false;
                present_dashboard(
                    &fixture.client,
                    &operations,
                    panel,
                    |_| panic!("the submitting editor must stay open"),
                    || focused = true,
                )
                .unwrap();
                assert_eq!(focused, panel.is_some());
            }
        };
        let request =
            serde_json::from_value(json!({"transport":"ssh","sshTarget":"fixture"})).unwrap();
        let save = operations.execute(ConnectRemote(request));
        preserve();
        let retry = operations.execute(RetryRemote);
        let restart = operations.execute(crate::GatewayOperation::Action(
            crate::gateway::GatewayAction::Restart,
        ));
        preserve();
        finish.send(()).unwrap();
        assert_eq!(
            save.await.err().as_deref(),
            Some("fixture connection failed")
        );
        preserve();
        finish.send(()).unwrap();
        assert_eq!(
            retry.await.err().as_deref(),
            Some("fixture connection failed")
        );
        let mut presented = false;
        present_dashboard(
            &fixture.client,
            &operations,
            None,
            |ready| {
                presented = ready;
                Ok(true)
            },
            || unreachable!(),
        )
        .unwrap();
        assert!(presented);
        finish.send(()).unwrap();
        assert_eq!(
            restart.await.err().as_deref(),
            Some("fixture connection failed")
        );
    }

    #[tokio::test]
    async fn panel_open_reveals_recovery_before_returning_the_restoration_error() {
        let fixture = crate::gateway_ws::tests::RpcFixture::new().await;
        let operations = GatewayOperationQueue::new(|_, _| unreachable!(), |_| {});
        let (generation, ready) = fixture.client.desktop_state();
        assert!(ready);
        let hidden = std::cell::Cell::new(true);
        let error = present_dashboard(
            &fixture.client,
            &operations,
            Some(generation),
            |ready| {
                assert!(ready && hidden.get());
                Err("failed to replace dashboard".into())
            },
            || hidden.set(false),
        )
        .unwrap_err();
        assert_eq!(error, "failed to replace dashboard");
        assert!(!hidden.get());
        assert_eq!(operations.current_selection(), 0);
    }

    #[tokio::test]
    async fn panel_open_never_restores_or_focuses_a_replacement_gateway() {
        let mut fixture = crate::gateway_ws::tests::RpcFixture::new().await;
        let operations = GatewayOperationQueue::new(|_, _| unreachable!(), |_| {});
        let (old, _) = fixture.client.desktop_state();
        fixture.restart().await;
        let (current, _) = fixture.client.desktop_state();
        assert!(present_dashboard(
            &fixture.client,
            &operations,
            Some(old),
            |_| unreachable!(),
            || unreachable!()
        )
        .is_err());

        let mut focused = false;
        present_dashboard(
            &fixture.client,
            &operations,
            Some(current),
            |_| Ok(false),
            || focused = true,
        )
        .unwrap();
        assert!(focused);
        assert_eq!(operations.current_selection(), 0);
    }

    #[test]
    fn session_navigation_preserves_global_owner_and_qualified_literal_keys() {
        for (key, agent, expected) in [
            (
                "global",
                "builder",
                "https://gateway.example/control/chat/builder",
            ),
            (
                "agent:builder:global",
                "builder",
                "https://gateway.example/control/chat?session=agent%3Abuilder%3Aglobal",
            ),
            (
                "global",
                "builder/other",
                "https://gateway.example/control/chat/builder%2Fother",
            ),
        ] {
            assert_eq!(
                session_url("wss://gateway.example/control/", key, agent)
                    .unwrap()
                    .as_str(),
                expected
            );
        }
        assert!(session_url("ws://127.0.0.1/", "global", "").is_err());
    }

    #[test]
    fn presenter_lease_cannot_hide_a_replaced_route_or_outlive_its_deadline() {
        let now = Instant::now();
        let presenter = Presenter {
            sender: ":1.23".into(),
            generation: 4,
            renewed: now,
        };
        assert!(presenter.is_current(4, now + Duration::from_secs(9)));
        assert!(!presenter.is_current(5, now));
        assert!(!presenter.is_current(4, now + LEASE));
    }
}
