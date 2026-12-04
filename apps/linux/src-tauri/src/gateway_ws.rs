use crate::gateway_control_auth::{Challenge, NativeControlSession};
use crate::gateway_device_identity::{
    GatewayAuth, GatewayDeviceIdentity, GatewayDeviceIdentityStore, CLIENT_DEVICE_FAMILY,
    CLIENT_ID, CLIENT_MODE, CLIENT_PLATFORM, CLIENT_ROLE, CLIENT_SCOPES,
};
#[cfg(target_os = "linux")]
use crate::gateway_sleep::GatewaySleepRoute;
#[cfg(any(target_os = "linux", test))]
use crate::gateway_sleep::SleepPrepareOutcome;
use crate::quickchat::QUICKCHAT_LABEL;
#[cfg(test)]
use futures_util::{SinkExt, StreamExt};
use openclaw_gateway_client::protocol::{MIN_CLIENT_PROTOCOL_VERSION, PROTOCOL_VERSION};
#[cfg(test)]
use openclaw_gateway_client::AUTH_DEVICE_TOKEN_MISMATCH_DETAIL_CODE;
use openclaw_gateway_client::{
    reconnect_backoff as shared_reconnect_backoff, tls_trust, ClientError as SharedClientError,
    ConnectErrorDetails, DispatchContext as SharedDispatchContext, DispatchRejection,
    Event as GatewayEvent, GatewayClient as SharedGatewayClient,
    GatewayClientConfig as SharedGatewayClientConfig, GatewaySession as SharedGatewaySession,
    TlsTrust,
};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::future::Future;
#[cfg(any(target_os = "linux", test))]
use std::net::IpAddr;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::Url;
use tauri::{AppHandle, Emitter, Manager, Webview};
use tokio::sync::{mpsc, oneshot};
#[cfg(test)]
use tokio_tungstenite::tungstenite::Message;
#[cfg(test)]
use uuid::Uuid;

const AGENT_KIND_CLIENT_CAPABILITY: &str = "agent-kind";
const GATEWAY_STATE_EVENT: &str = "quickchat:gateway-state";
const CHAT_EVENT: &str = "quickchat:chat-event";
const SEND_PREPARED_EVENT: &str = "quickchat:send-prepared";
const GATEWAY_DEVICE_IDENTITY_FILE: &str = "quickchat-gateway-device.json";
const AGENTS_CACHE_TTL: Duration = Duration::from_secs(60);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(5);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
const COMMAND_TIMEOUT: Duration = Duration::from_secs(35);
#[cfg(any(target_os = "linux", test))]
const SUSPEND_REQUEST_TIMEOUT: Duration = Duration::from_secs(3);
const DRIVER_TICK: Duration = Duration::from_secs(1);
const MAX_RECONNECT_DELAY: Duration = Duration::from_secs(30);
const MIN_RETRY_AFTER_DELAY: Duration = Duration::from_secs(1);
const MAX_RETRY_AFTER_DELAY: Duration = Duration::from_secs(60);
const PAIRING_REQUIRED_DETAIL_CODE: &str = "PAIRING_REQUIRED";
const AUTH_TOKEN_MISSING_DETAIL_CODE: &str = "AUTH_TOKEN_MISSING";
const AUTH_PASSWORD_MISSING_DETAIL_CODE: &str = "AUTH_PASSWORD_MISSING";
const MAX_MESSAGE_BYTES: usize = 64 * 1024 * 1024;
const MAX_FRAME_BYTES: usize = 16 * 1024 * 1024;

const INLINE_WIDGETS_CLIENT_CAPABILITY: &str = "inline-widgets";

#[derive(Clone, Copy, Eq, PartialEq)]
pub enum GatewayOwnership {
    Local,
    Remote,
}

#[derive(Clone)]
pub struct GatewayWsConfig {
    pub(crate) ws_url: String,
    pub(crate) token: Option<String>,
    pub(crate) password: Option<String>,
    pub(crate) tls_fingerprint: Option<String>,
    pub(crate) node_identity_scope: String,
    ownership: GatewayOwnership,
}

impl GatewayWsConfig {
    pub fn new(
        ws_url: String,
        token: Option<String>,
        password: Option<String>,
        tls_fingerprint: Option<String>,
        ownership: GatewayOwnership,
    ) -> Self {
        Self {
            node_identity_scope: ws_url.clone(),
            ws_url,
            token,
            password,
            tls_fingerprint,
            ownership,
        }
    }

    pub(crate) fn with_node_identity_scope(mut self, scope: String) -> Self {
        self.node_identity_scope = scope;
        self
    }
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GatewayAgentIdentity {
    pub name: Option<String>,
    pub emoji: Option<String>,
    pub avatar_url: Option<String>,
}

#[derive(Clone, Deserialize)]
pub(crate) struct GatewayAgentSummary {
    pub id: String,
    pub kind: Option<String>,
    pub name: Option<String>,
    pub identity: Option<GatewayAgentIdentity>,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AgentsListResult {
    pub default_id: String,
    #[serde(default)]
    pub selection_required: bool,
    pub main_key: String,
    pub scope: String,
    pub agents: Vec<GatewayAgentSummary>,
}

#[derive(Clone)]
struct CachedAgents {
    generation: GatewayGeneration,
    fetched_at: Instant,
    result: AgentsListResult,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ChatSendParams {
    session_key: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    agent_id: Option<String>,
    message: String,
    idempotency_key: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct ChatSendAck {
    run_id: String,
    status: String,
    #[serde(default, skip_serializing)]
    error: Option<Value>,
    #[serde(default, skip_serializing)]
    message: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(untagged)]
enum QuickChatAck {
    Run(ChatSendAck),
    Stop {
        #[serde(skip_serializing)]
        ok: bool,
        aborted: bool,
        #[serde(rename = "runIds", skip_serializing)]
        _run_ids: Vec<String>,
    },
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ChatRoutingTarget {
    pub(crate) session_key: String,
    pub(crate) agent_id: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ChatSendResult {
    #[serde(flatten)]
    pub(crate) target: ChatRoutingTarget,
    #[serde(flatten)]
    ack: QuickChatAck,
    pub(crate) gateway_generation: GatewayGeneration,
}

impl ChatSendResult {
    pub(crate) fn completed_run(&self) -> bool {
        matches!(&self.ack, QuickChatAck::Run(run) if run.status == "ok")
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(transparent)]
pub(crate) struct GatewayGeneration(u64);

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ChatHistoryPage {
    pub(crate) session_key: String,
    pub(crate) session_id: String,
    pub(crate) messages: Vec<Value>,
    pub(crate) has_more: Option<bool>,
    pub(crate) offset: Option<u64>,
    pub(crate) next_offset: Option<u64>,
    pub(crate) total_messages: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PluginSurfaceRefreshResponse {
    plugin_surface_urls: Option<HashMap<String, String>>,
}

#[cfg(any(target_os = "linux", test))]
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SuspendPrepareResponse {
    status: Option<String>,
    suspension_id: Option<String>,
}

#[cfg(any(target_os = "linux", test))]
impl SuspendPrepareResponse {
    fn into_outcome(self) -> SleepPrepareOutcome {
        match (self.status.as_deref(), self.suspension_id) {
            (Some("ready"), Some(suspension_id)) if !suspension_id.trim().is_empty() => {
                SleepPrepareOutcome::Ready { suspension_id }
            }
            _ => SleepPrepareOutcome::Busy,
        }
    }
}

#[cfg(any(target_os = "linux", test))]
#[derive(Deserialize)]
struct SuspendResumeResponse {
    resumed: bool,
}

enum GatewayRequest {
    AgentsList,
    #[cfg(target_os = "linux")]
    Desktop {
        generation: u64,
        method: DesktopMethod,
        params: Value,
    },
    ChatSend {
        params: ChatSendParams,
        generation: GatewayGeneration,
    },
    ChatAbort {
        target: ChatRoutingTarget,
        run_id: String,
        generation: GatewayGeneration,
    },
    AgentWait {
        run_id: String,
        generation: GatewayGeneration,
    },
    RefreshCanvasSurface {
        observed_url: String,
        generation: GatewayGeneration,
    },
    ChatHistory {
        target: ChatRoutingTarget,
        generation: GatewayGeneration,
        offset: Option<u64>,
        deadline: Instant,
    },
    #[cfg(target_os = "linux")]
    SuspendPrepare {
        request_id: String,
        route: GatewaySleepRoute,
    },
    #[cfg(target_os = "linux")]
    SuspendResume {
        suspension_id: String,
        route: GatewaySleepRoute,
    },
}

impl GatewayRequest {
    fn method(&self) -> &'static str {
        match self {
            Self::AgentsList => "agents.list",
            Self::ChatSend { .. } => "chat.send",
            Self::ChatAbort { .. } => "chat.abort",
            Self::AgentWait { .. } => "agent.wait",
            Self::RefreshCanvasSurface { .. } => "plugin.surface.refresh",
            Self::ChatHistory { .. } => "chat.history",
            #[cfg(target_os = "linux")]
            Self::Desktop { method, .. } => method.name(),
            #[cfg(target_os = "linux")]
            Self::SuspendPrepare { .. } => "gateway.suspend.prepare",
            #[cfg(target_os = "linux")]
            Self::SuspendResume { .. } => "gateway.suspend.resume",
        }
    }
}

#[cfg(target_os = "linux")]
pub(crate) enum DesktopMethod {
    Agents,
    Sessions,
    Send,
    Create,
}

#[cfg(target_os = "linux")]
impl DesktopMethod {
    fn name(&self) -> &'static str {
        match self {
            Self::Agents => "agents.list",
            Self::Sessions => "sessions.list",
            Self::Send => "chat.send",
            Self::Create => "sessions.create",
        }
    }
}

type RequestCompletion =
    Box<dyn FnOnce(Result<Value, RequestFailure>) -> Option<RequestFailure> + Send>;

enum DriverCommand {
    Request {
        request: GatewayRequest,
        budget: Option<Duration>,
        complete: RequestCompletion,
    },
    Reconfigure,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum GatewayConnectionState {
    Down = 0,
    Up = 1,
    PairingRequired = 2,
    CredentialRequired = 3,
    TlsFailure = 4,
}

impl GatewayConnectionState {
    fn from_u64(value: u64) -> Self {
        match value {
            1 => Self::Up,
            2 => Self::PairingRequired,
            3 => Self::CredentialRequired,
            4 => Self::TlsFailure,
            _ => Self::Down,
        }
    }

    fn event_name(self) -> &'static str {
        match self {
            Self::Down => "down",
            Self::Up => "up",
            Self::PairingRequired => "pairing-required",
            Self::CredentialRequired => "credential-required",
            Self::TlsFailure => "tls-failure",
        }
    }
}

struct RequestFailure {
    message: String,
    disconnect: bool,
    connect_details: ConnectErrorDetails,
    connect_state: Option<GatewayConnectionState>,
    retry_after: Option<Duration>,
}

impl RequestFailure {
    fn transport(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            disconnect: true,
            connect_details: ConnectErrorDetails::default(),
            connect_state: None,
            retry_after: None,
        }
    }

    fn tls(message: impl Into<String>) -> Self {
        Self {
            connect_state: Some(GatewayConnectionState::TlsFailure),
            ..Self::transport(message)
        }
    }

    fn method_with_details(message: impl Into<String>, details: Option<&Value>) -> Self {
        Self {
            message: message.into(),
            disconnect: false,
            connect_details: ConnectErrorDetails::from_value(details),
            connect_state: None,
            retry_after: None,
        }
    }

    fn classify_connect(mut self, auth: &GatewayAuth) -> Self {
        self.connect_state = classify_connect_failure(self.connect_details.code(), !auth.is_none())
            .or(self.connect_state);
        self
    }

    fn from_shared(error: SharedClientError) -> Self {
        match error {
            SharedClientError::Gateway {
                message,
                details,
                retryable,
                retry_after_ms,
                ..
            } => {
                let mut failure = Self::method_with_details(message, details.as_ref());
                failure.retry_after = retry_after_ms
                    .filter(|ms| *ms > 0 && retryable == Some(true))
                    .map(|ms| {
                        Duration::from_millis(ms)
                            .clamp(MIN_RETRY_AFTER_DELAY, MAX_RETRY_AFTER_DELAY)
                    });
                failure
            }
            SharedClientError::DispatchRejected(message) => {
                Self::method_with_details(message, None)
            }
            SharedClientError::RequestTimeout(method) => {
                Self::transport(format!("{method} request timed out."))
            }
            SharedClientError::Tls(message) => Self::tls(message),
            error => Self::transport(error.to_string()),
        }
    }
}

fn reconnect_delay(attempt: u32, failure: Option<&RequestFailure>) -> Duration {
    if let Some(delay) = failure.and_then(|failure| failure.retry_after) {
        return delay;
    }
    shared_reconnect_backoff(attempt, MAX_RECONNECT_DELAY)
}

fn decode_response<T: DeserializeOwned>(method: &str, payload: Value) -> Result<T, RequestFailure> {
    serde_json::from_value(payload).map_err(|error| {
        if method == "chat.history" {
            // An optional recovery response cannot turn a completed send into another send.
            RequestFailure::method_with_details(
                "Gateway history does not support bounded Quick Chat recovery.",
                None,
            )
        } else {
            RequestFailure::transport(format!("Invalid {method} response: {error}"))
        }
    })
}

fn complete_request<T: DeserializeOwned + Send + 'static>(
    method: &'static str,
    reply: oneshot::Sender<Result<T, String>>,
) -> RequestCompletion {
    Box::new(move |result| {
        let result = result.and_then(|payload| decode_response(method, payload));
        let disconnect = result
            .as_ref()
            .err()
            .filter(|failure| failure.disconnect)
            .map(|failure| RequestFailure::transport(failure.message.clone()));
        let _ = reply.send(result.map_err(|failure| failure.message));
        disconnect
    })
}

#[derive(Clone, Serialize)]
pub(crate) struct CanvasSurfaceState {
    #[serde(rename = "gatewayGeneration")]
    generation: u64,
    #[serde(rename = "canvasSurfaceUrl")]
    url: Option<String>,
}

#[derive(Default)]
struct GatewayConfigState {
    config: Option<GatewayWsConfig>,
    native_control_session: Option<NativeControlSession>,
    canvas_surface: Option<String>,
    user_accent: Option<String>,
}

#[derive(Default)]
struct GatewayClientInner {
    route_publication: Mutex<()>,
    config: Mutex<GatewayConfigState>,
    config_generation: AtomicU64,
    commands: Mutex<Option<mpsc::Sender<DriverCommand>>>,
    agents_cache: Mutex<Option<CachedAgents>>,
    identity: Mutex<Option<GatewayDeviceIdentityStore>>,
    connection_changed: tokio::sync::Notify,
    connection_notice: Mutex<Option<String>>,
    connection_state: AtomicU64,
    reconnect_paused: AtomicBool,
    sleep_cycle_depth: AtomicU64,
    running: AtomicBool,
    desktop_demand: AtomicBool,
}

#[derive(Clone)]
pub struct GatewayClient {
    inner: Arc<GatewayClientInner>,
}

impl GatewayClient {
    pub fn new() -> Self {
        Self {
            inner: Arc::default(),
        }
    }

    pub(crate) fn generation(&self) -> GatewayGeneration {
        GatewayGeneration(self.inner.config_generation.load(Ordering::SeqCst))
    }

    pub(crate) fn with_generation<T>(
        &self,
        generation: GatewayGeneration,
        action: impl FnOnce() -> Result<T, String>,
    ) -> Result<T, String> {
        self.with_config_state(generation, |_| action())
    }

    fn with_config_state<T>(
        &self,
        generation: GatewayGeneration,
        action: impl FnOnce(&mut GatewayConfigState) -> Result<T, String>,
    ) -> Result<T, String> {
        let mut config = self
            .inner
            .config
            .lock()
            .map_err(|_| "Gateway configuration is unavailable.".to_string())?;
        if self.generation() != generation {
            return Err("Gateway changed during the Quick Chat request.".to_string());
        }
        action(&mut config)
    }

    #[cfg(target_os = "linux")]
    pub(crate) fn desktop_state(&self) -> (u64, bool) {
        let _config = self
            .inner
            .config
            .lock()
            .expect("gateway config mutex poisoned");
        (
            self.inner.config_generation.load(Ordering::SeqCst),
            self.is_connected(),
        )
    }

    #[cfg(target_os = "linux")]
    pub(crate) fn set_desktop_demand(&self, active: bool) {
        self.inner.desktop_demand.store(active, Ordering::SeqCst);
    }

    #[cfg(any(target_os = "linux", test))]
    pub(crate) fn with_desktop_route<T>(
        &self,
        generation: u64,
        action: impl FnOnce(Option<&str>) -> Result<T, String>,
    ) -> Result<T, String> {
        // Keep route replacement fenced without holding the config read across
        // UI navigation: its callbacks read the live native bootstrap again.
        let _publication = self
            .inner
            .route_publication
            .lock()
            .map_err(|_| "Gateway route unavailable")?;
        let url = {
            let config = self
                .inner
                .config
                .lock()
                .map_err(|_| "Gateway route unavailable")?;
            if self.inner.config_generation.load(Ordering::SeqCst) != generation {
                return Err("Desktop Gateway changed; refresh before trying again.".into());
            }
            config.config.as_ref().map(|config| config.ws_url.clone())
        };
        action(url.as_deref())
    }

    #[cfg(target_os = "linux")]
    pub(crate) async fn desktop_request(
        &self,
        generation: u64,
        method: DesktopMethod,
        params: Value,
    ) -> Result<Value, String> {
        self.with_desktop_route(generation, |url| {
            url.map(|_| ())
                .ok_or_else(|| "Select a Gateway in the desktop app first.".into())
        })?;
        let is_send = matches!(method, DesktopMethod::Send);
        let value: Value = self
            .request(GatewayRequest::Desktop {
                generation,
                method,
                params,
            })
            .await?;
        self.with_desktop_route(generation, |_| Ok(()))?;
        if is_send {
            let ack: ChatSendAck = serde_json::from_value(value.clone())
                .map_err(|error| format!("Invalid chat.send response: {error}"))?;
            classify_chat_ack(&ack)?;
        }
        Ok(value)
    }

    // Call this on the native UI thread, never around work that waits for that thread.
    pub(crate) fn with_canvas_surface<T>(
        &self,
        generation: GatewayGeneration,
        surface_url: &str,
        action: impl FnOnce() -> Result<T, String>,
    ) -> Result<T, String> {
        self.with_config_state(generation, |state| {
            if !self.is_connected() || state.canvas_surface.as_deref() != Some(surface_url) {
                return Err("Gateway Canvas owner or capability changed.".to_string());
            }
            action()
        })
    }

    pub fn configure(&self, app: &AppHandle, config: GatewayWsConfig) {
        self.set_configuration(app, Some(config));
    }

    pub fn clear_configuration(&self, app: &AppHandle) {
        self.set_configuration(app, None);
    }

    fn set_configuration(&self, app: &AppHandle, config: Option<GatewayWsConfig>) {
        let generation = GatewayGeneration(self.replace_configuration(config.clone()));
        if let Some(node) = app.try_state::<crate::desktop_node::DesktopNode>() {
            let _ = self.with_generation(generation, || {
                node.configure(generation, config);
                Ok(())
            });
        }
        self.inner.reconnect_paused.store(false, Ordering::SeqCst);
        self.set_connection_state(app, GatewayConnectionState::Down, None);
        self.emit_connection_state(app);
        self.resume_reconnect();
    }

    fn replace_configuration(&self, config: Option<GatewayWsConfig>) -> u64 {
        let _publication = self
            .inner
            .route_publication
            .lock()
            .expect("gateway route publication mutex poisoned");
        // Publish the route and its generation together, including same-URL mode changes.
        let mut current = self
            .inner
            .config
            .lock()
            .expect("gateway config mutex poisoned");
        current.config = config;
        current.native_control_session = None;
        self.inner.connection_changed.notify_waiters();
        let generation = self.inner.config_generation.fetch_add(1, Ordering::SeqCst) + 1;
        *self
            .inner
            .agents_cache
            .lock()
            .expect("gateway agents cache mutex poisoned") = None;
        current.canvas_surface = None;
        self.inner
            .connection_state
            .store(GatewayConnectionState::Down as u64, Ordering::SeqCst);
        generation
    }

    pub(crate) async fn wait_for_native_control_auth(
        &self,
        generation: GatewayGeneration,
    ) -> Result<(), String> {
        tokio::time::timeout(REQUEST_TIMEOUT, async {
            loop {
                let changed = self.inner.connection_changed.notified();
                tokio::pin!(changed);
                changed.as_mut().enable();
                self.with_generation(generation, || Ok(()))?;
                if self.is_connected() {
                    return Ok(());
                }
                if self.inner.reconnect_paused.load(Ordering::SeqCst) {
                    return Err(self
                        .inner
                        .connection_notice
                        .lock()
                        .ok()
                        .and_then(|notice| notice.clone())
                        .unwrap_or_else(|| {
                            "Connect the app to this Gateway before opening it.".into()
                        }));
                }
                changed.await;
            }
        })
        .await
        .map_err(|_| {
            "The native Gateway connection is not ready. Retry after the app connects.".to_string()
        })?
    }

    // Keep the live native binding held while the routing owner samples or
    // publishes its startup projection. Never await in action.
    pub(crate) fn with_native_control_bootstrap<T>(
        &self,
        generation: GatewayGeneration,
        action: impl FnOnce(Url, String) -> Result<T, String>,
    ) -> Result<T, String> {
        let state = self
            .inner
            .config
            .lock()
            .map_err(|_| "Gateway configuration unavailable.")?;
        let config = state
            .config
            .as_ref()
            .ok_or("Gateway configuration unavailable.")?;
        if self.generation() != generation || config.ownership != GatewayOwnership::Remote {
            return Err("Native Gateway connection changed.".into());
        }
        // A retired/not-ready session still owns a secret-free native marker.
        // Publishing that projection retires installed shared credentials too.
        let legacy_auth = state
            .native_control_session
            .as_ref()
            .filter(|_| self.is_connected())
            .map(NativeControlSession::legacy_auth)
            .unwrap_or_else(|| json!({}));
        let gateway = Url::parse(&config.ws_url).map_err(|_| "Invalid native Gateway address.")?;
        let dashboard = crate::remote_gateway::dashboard_url(&gateway)?;
        let script = crate::gateway_control_auth::initialization_script_with_legacy_auth(
            &dashboard,
            &gateway,
            legacy_auth,
        )?;
        action(dashboard, script)
    }

    pub(crate) fn native_control_auth(
        &self,
        generation: GatewayGeneration,
        dashboard: &Url,
        challenge: &Challenge,
    ) -> Result<Value, String> {
        challenge.validate()?;
        let state = self
            .inner
            .config
            .lock()
            .map_err(|_| "Gateway configuration unavailable.")?;
        let config = state
            .config
            .as_ref()
            .ok_or("Connect the native app to this Gateway first.")?;
        let expected = crate::remote_gateway::dashboard_url(
            &Url::parse(&config.ws_url).map_err(|_| "Invalid native Gateway address.")?,
        )?;
        if self.generation() != generation
            || !self.is_connected()
            || config.ownership != GatewayOwnership::Remote
            || !crate::gateway_windows::matches_route(dashboard, &expected)
        {
            return Err("The Gateway connection changed. Reload this window.".into());
        }
        let session = state
            .native_control_session
            .as_ref()
            .ok_or("The Gateway has not accepted this window's sign-in. Reconnect the app.")?;
        let store = self
            .inner
            .identity
            .lock()
            .map_err(|_| "Native identity unavailable.")?;
        let store = store.as_ref().ok_or("Native identity unavailable.")?;
        let auth = session.current_auth(store, &config.ws_url)?;
        crate::gateway_control_auth::connect_auth(
            &store.identity(),
            &auth,
            &session.scopes,
            challenge,
        )
    }

    pub fn activate(&self, app: AppHandle) {
        if self.inner.running.swap(true, Ordering::SeqCst) {
            return;
        }
        let (commands, receiver) = mpsc::channel(16);
        *self
            .inner
            .commands
            .lock()
            .expect("gateway command mutex poisoned") = Some(commands);
        let client = self.clone();
        tauri::async_runtime::spawn(async move {
            client.run_driver(app, receiver).await;
        });
    }

    pub fn emit_current_state(&self, webview: &Webview) -> Result<(), String> {
        webview
            .emit(GATEWAY_STATE_EVENT, self.state_event())
            .map_err(|error| format!("Could not report Gateway connectivity: {error}"))
    }

    pub async fn agents_list(&self, refresh: bool) -> Result<AgentsListResult, String> {
        let generation = self.generation();
        if !self.is_connected() {
            return Err("Gateway unreachable — retrying".to_string());
        }
        if !refresh {
            let cached = self
                .inner
                .agents_cache
                .lock()
                .map_err(|_| "Gateway agent cache is unavailable.".to_string())?
                .as_ref()
                .filter(|cached| {
                    cached.generation == generation
                        && cached.fetched_at.elapsed() < AGENTS_CACHE_TTL
                })
                .map(|cached| cached.result.clone());
            if let Some(result) = cached {
                return self.with_generation(generation, || Ok(result));
            }
        }
        let result: AgentsListResult = self.request(GatewayRequest::AgentsList).await?;
        self.cache_agents(generation, result.clone())?;
        Ok(result)
    }

    pub async fn chat_send(
        &self,
        message: String,
        target: ChatRoutingTarget,
        idempotency_key: &str,
        retry_run_id: Option<String>,
        generation: GatewayGeneration,
    ) -> Result<ChatSendResult, String> {
        self.with_generation(generation, || Ok(()))?;
        let request = if let Some(run_id) = retry_run_id {
            GatewayRequest::ChatAbort {
                target: target.clone(),
                run_id,
                generation,
            }
        } else {
            GatewayRequest::ChatSend {
                params: ChatSendParams {
                    session_key: target.session_key.clone(),
                    agent_id: target.agent_id.clone(),
                    message,
                    idempotency_key: idempotency_key.to_string(),
                },
                generation,
            }
        };
        let ack: QuickChatAck = self.request(request).await?;
        match &ack {
            QuickChatAck::Run(run) => {
                classify_chat_ack(run)?;
                if run.run_id != idempotency_key {
                    return Err("Gateway acknowledged a different Quick Chat run.".to_string());
                }
            }
            QuickChatAck::Stop { ok: false, .. } => {
                return Err("Gateway did not accept the stop request.".to_string());
            }
            QuickChatAck::Stop { ok: true, .. } => {}
        }
        self.with_generation(generation, || Ok(()))?;
        Ok(ChatSendResult {
            target,
            ack,
            gateway_generation: generation,
        })
    }

    pub(crate) async fn confirm_silent_reply(
        &self,
        run_id: String,
        generation: GatewayGeneration,
    ) -> Result<bool, String> {
        let receipt: Value = self
            .request(GatewayRequest::AgentWait {
                run_id: run_id.clone(),
                generation,
            })
            .await?;
        Ok(receipt["runId"] == run_id
            && receipt["status"] == "ok"
            && receipt["terminalReply"]["disposition"] == "silent")
    }

    pub(crate) async fn chat_history(
        &self,
        target: &ChatRoutingTarget,
        generation: GatewayGeneration,
        offset: Option<u64>,
        deadline: Instant,
    ) -> Result<ChatHistoryPage, String> {
        let remaining = deadline.saturating_duration_since(Instant::now());
        let page = tokio::time::timeout(
            remaining,
            self.request_with_budget(
                GatewayRequest::ChatHistory {
                    target: target.clone(),
                    generation,
                    offset,
                    deadline,
                },
                Some(remaining),
            ),
        )
        .await
        .map_err(|_| "Reply recovery timed out waiting for Gateway history.".to_string())??;
        self.with_generation(generation, || Ok(()))?;
        Ok(page)
    }

    pub(crate) async fn refresh_canvas_surface(
        &self,
        generation: GatewayGeneration,
        observed_url: String,
    ) -> Result<CanvasSurfaceState, String> {
        let observed = self.canvas_surface_state();
        if observed.generation != generation.0 || observed.url.as_deref() != Some(&observed_url) {
            return Err("Gateway Canvas surface generation changed before refresh.".to_string());
        }
        let response: PluginSurfaceRefreshResponse = self
            .request(GatewayRequest::RefreshCanvasSurface {
                observed_url,
                generation,
            })
            .await?;
        let refreshed = response
            .plugin_surface_urls
            .and_then(|urls| urls.get("canvas").cloned())
            .map(|url| url.trim().to_string())
            .filter(|url| !url.is_empty());
        let Some(refreshed) = refreshed else {
            return Err("Gateway did not return a refreshed Canvas surface.".to_string());
        };
        self.with_config_state(generation, |state| {
            if state.canvas_surface != observed.url {
                return Err("Gateway Canvas surface changed during refresh.".to_string());
            }
            state.canvas_surface = Some(refreshed);
            Ok(CanvasSurfaceState {
                generation: generation.0,
                url: state.canvas_surface.clone(),
            })
        })
    }

    #[cfg(target_os = "linux")]
    pub async fn suspend_prepare(
        &self,
        request_id: String,
        route: GatewaySleepRoute,
    ) -> Result<SleepPrepareOutcome, String> {
        let response: SuspendPrepareResponse =
            tokio::time::timeout(SUSPEND_REQUEST_TIMEOUT, async {
                self.wait_for_sleep_connection(&route).await?;
                self.request_with_budget(
                    GatewayRequest::SuspendPrepare { request_id, route },
                    Some(SUSPEND_REQUEST_TIMEOUT),
                )
                .await
            })
            .await
            .map_err(|_| "Gateway sleep preparation timed out.".to_string())??;
        Ok(response.into_outcome())
    }

    #[cfg(target_os = "linux")]
    pub async fn suspend_resume(
        &self,
        suspension_id: String,
        route: GatewaySleepRoute,
    ) -> Result<bool, String> {
        let response: SuspendResumeResponse =
            tokio::time::timeout(SUSPEND_REQUEST_TIMEOUT, async {
                self.wait_for_sleep_connection(&route).await?;
                self.request_with_budget(
                    GatewayRequest::SuspendResume {
                        suspension_id,
                        route,
                    },
                    Some(SUSPEND_REQUEST_TIMEOUT),
                )
                .await
            })
            .await
            .map_err(|_| "Gateway sleep resume timed out.".to_string())??;
        Ok(response.resumed)
    }

    #[cfg(target_os = "linux")]
    pub fn sleep_route(&self) -> Option<GatewaySleepRoute> {
        let current = self
            .inner
            .config
            .lock()
            .expect("gateway config mutex poisoned");
        current
            .config
            .as_ref()
            .filter(|config| {
                config.ownership == GatewayOwnership::Local && is_loopback_ws_url(&config.ws_url)
            })
            .map(|config| GatewaySleepRoute {
                ws_url: config.ws_url.clone(),
                generation: self.inner.config_generation.load(Ordering::SeqCst),
            })
    }

    pub fn resume_reconnect(&self) {
        if let Some(commands) = self
            .inner
            .commands
            .lock()
            .expect("gateway command mutex poisoned")
            .as_ref()
        {
            let _ = commands.try_send(DriverCommand::Reconfigure);
        }
    }

    pub fn resume_paused_reconnect(&self) {
        if self.inner.reconnect_paused.load(Ordering::SeqCst) {
            self.resume_reconnect();
        }
    }

    #[cfg(any(target_os = "linux", test))]
    pub(crate) fn begin_sleep_cycle(&self) {
        self.inner.sleep_cycle_depth.fetch_add(1, Ordering::SeqCst);
    }

    #[cfg(any(target_os = "linux", test))]
    pub(crate) fn end_sleep_cycle(&self) {
        // Depth, not a boolean: an older wake task ending late must not park the
        // driver while a newer sleep cycle is still active. Saturate at zero so
        // an unbalanced end can never wrap into a permanently active driver.
        let _ =
            self.inner
                .sleep_cycle_depth
                .try_update(Ordering::SeqCst, Ordering::SeqCst, |depth| {
                    depth.checked_sub(1)
                });
    }

    #[cfg(target_os = "linux")]
    async fn wait_for_sleep_connection(&self, route: &GatewaySleepRoute) -> Result<(), String> {
        loop {
            if self.sleep_route().as_ref() != Some(route) {
                return Err("Gateway sleep route changed; lease will self-expire.".to_string());
            }
            if self.is_connected() {
                return Ok(());
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    }

    async fn request<T: DeserializeOwned + Send + 'static>(
        &self,
        request: GatewayRequest,
    ) -> Result<T, String> {
        self.request_with_budget(request, None).await
    }

    async fn request_with_budget<T: DeserializeOwned + Send + 'static>(
        &self,
        request: GatewayRequest,
        budget: Option<Duration>,
    ) -> Result<T, String> {
        if !self.is_connected() {
            return Err("Gateway unreachable — retrying".to_string());
        }
        let commands = self
            .inner
            .commands
            .lock()
            .map_err(|_| "Gateway command queue is unavailable.".to_string())?
            .clone()
            .ok_or_else(|| "Gateway unreachable — retrying".to_string())?;
        let (reply, response) = oneshot::channel();
        let complete = complete_request(request.method(), reply);
        commands
            .send(DriverCommand::Request {
                request,
                budget,
                complete,
            })
            .await
            .map_err(|_| "Gateway unreachable — retrying".to_string())?;
        tokio::time::timeout(COMMAND_TIMEOUT, response)
            .await
            .map_err(|_| "Gateway request timed out.".to_string())?
            .map_err(|_| "Gateway connection closed before the request completed.".to_string())?
    }

    async fn run_driver(&self, app: AppHandle, mut receiver: mpsc::Receiver<DriverCommand>) {
        let mut reconnect_attempt = 0_u32;
        loop {
            if !self.driver_has_demand(&app) {
                self.inner.reconnect_paused.store(false, Ordering::SeqCst);
                self.set_connection_state(&app, GatewayConnectionState::Down, None);
                tokio::time::sleep(DRIVER_TICK).await;
                reconnect_attempt = 0;
                continue;
            }
            let (config, generation) = {
                let current = self
                    .inner
                    .config
                    .lock()
                    .expect("gateway config mutex poisoned");
                (
                    current.config.clone(),
                    self.inner.config_generation.load(Ordering::SeqCst),
                )
            };
            let Some(config) = config else {
                self.inner.reconnect_paused.store(false, Ordering::SeqCst);
                self.set_connection_state(&app, GatewayConnectionState::Down, None);
                tokio::time::sleep(DRIVER_TICK).await;
                continue;
            };
            while let Ok(command) = receiver.try_recv() {
                reject_disconnected_command(command);
            }
            let connection_result = self
                .connect_and_serve(&app, &config, generation, &mut receiver)
                .await;
            let reached_hello = self.is_connected();
            let failure = connection_result.as_ref().err();
            let disconnected_state = failure
                .and_then(|failure| failure.connect_state)
                .unwrap_or(GatewayConnectionState::Down);
            let pause_reconnect =
                failure.is_some_and(|failure| failure.connect_details.should_pause_reconnect());
            let notice = failure.and_then(|failure| {
                connection_notice(
                    disconnected_state,
                    &failure.connect_details,
                    pause_reconnect,
                )
            });
            self.inner
                .reconnect_paused
                .store(pause_reconnect, Ordering::SeqCst);
            self.set_connection_state(&app, disconnected_state, notice);
            if pause_reconnect {
                // Server retry policy is authoritative: explicit pauseReconnect or retryable=false
                // waits for a fresh user summon instead of burning the capped backoff loop.
                loop {
                    let Some(command) = receiver.recv().await else {
                        return;
                    };
                    match command {
                        DriverCommand::Reconfigure => break,
                        command => reject_disconnected_command(command),
                    }
                }
                self.inner.reconnect_paused.store(false, Ordering::SeqCst);
                reconnect_attempt = 0;
                continue;
            }
            reconnect_attempt = if reached_hello || connection_result.is_ok() {
                1
            } else {
                reconnect_attempt.saturating_add(1)
            };
            if !self.driver_has_demand(&app) {
                continue;
            }
            let delay = reconnect_delay(reconnect_attempt, failure);
            tokio::select! {
                _ = tokio::time::sleep(delay) => {}
                command = receiver.recv() => {
                    if let Some(command) = command {
                        reject_disconnected_command(command);
                    }
                }
            }
        }
    }

    fn driver_has_demand(&self, app: &AppHandle) -> bool {
        driver_should_run(
            app.get_window(QUICKCHAT_LABEL).is_some()
                || self.inner.desktop_demand.load(Ordering::SeqCst)
                || self
                    .inner
                    .config
                    .lock()
                    .expect("gateway config mutex poisoned")
                    .config
                    .as_ref()
                    .is_some_and(|config| config.ownership == GatewayOwnership::Remote),
            self.inner.sleep_cycle_depth.load(Ordering::SeqCst) > 0,
        )
    }

    async fn connect_and_serve(
        &self,
        app: &AppHandle,
        config: &GatewayWsConfig,
        generation: u64,
        receiver: &mut mpsc::Receiver<DriverCommand>,
    ) -> Result<(), RequestFailure> {
        let (identity, auth) = self.identity_and_auth(app, config)?;
        let trust = tls_trust(config.tls_fingerprint.as_deref()).map_err(RequestFailure::tls)?;
        if matches!(trust, TlsTrust::Pinned(_)) && !config.ws_url.starts_with("wss://") {
            return Err(RequestFailure::tls(
                "Gateway TLS fingerprint requires a wss:// URL.",
            ));
        }
        let shared_config = SharedGatewayClientConfig::new(&config.ws_url)
            .map_err(RequestFailure::from_shared)?
            .tls_trust(trust)
            .connect_timeout(CONNECT_TIMEOUT)
            .challenge_timeout(HANDSHAKE_TIMEOUT)
            .request_timeout(REQUEST_TIMEOUT)
            .write_timeout(REQUEST_TIMEOUT)
            .max_message_bytes(MAX_MESSAGE_BYTES)
            .max_frame_bytes(MAX_FRAME_BYTES)
            .max_in_flight(16);
        // Native child WebViews use platform HTTP trust and cannot bind the optional
        // WebSocket leaf pin, so pinned Gateway connections remain capability-free.
        let inline_widgets_available = config
            .tls_fingerprint
            .as_deref()
            .is_none_or(|value| value.trim().is_empty());
        let connect_identity = identity.clone();
        let connect_auth = auth.clone();
        let session =
            match SharedGatewayClient::connect(shared_config, move |challenge| async move {
                connect_params(
                    &connect_identity,
                    &connect_auth,
                    &challenge.nonce,
                    challenge.issued_at_ms,
                    inline_widgets_available,
                )
            })
            .await
            {
                Ok(session) => session,
                Err(error) => {
                    let failure = RequestFailure::from_shared(error).classify_connect(&auth);
                    if should_clear_stored_device_token(&failure, &auth) {
                        self.update_identity(|store| store.clear_device_token(&config.ws_url))?;
                    }
                    return Err(failure);
                }
            };
        let hello = validate_hello(session.hello().clone()).map_err(RequestFailure::transport)?;
        if let Some(device_token) = hello.device_token.as_deref() {
            self.update_identity(|store| store.persist_device_token(&config.ws_url, device_token))?;
        }
        self.set_canvas_surface_url(
            generation,
            gated_canvas_surface_url(hello.canvas_surface_url, inline_widgets_available),
        );

        let config_changed = AtomicBool::new(false);
        let dispatch = |event: &GatewayEvent| {
            dispatch_gateway_event(app, event, GatewayGeneration(generation), &config_changed);
        };
        let agents = await_session_result_while_dispatching(
            &session,
            request_agents_list_session(&session, Instant::now() + REQUEST_TIMEOUT),
            &dispatch,
        )
        .await?;
        let accent = await_session_result_while_dispatching(
            &session,
            request_gateway_accent_session(&session, Instant::now() + REQUEST_TIMEOUT),
            &dispatch,
        )
        .await?;
        if self.inner.config_generation.load(Ordering::SeqCst) != generation {
            return Ok(());
        }
        self.cache_agents(GatewayGeneration(generation), agents)
            .map_err(|message| RequestFailure::method_with_details(message, None))?;
        self.set_user_accent(generation, accent);
        self.with_config_state(GatewayGeneration(generation), |state| {
            state.native_control_session = NativeControlSession::from_hello(
                auth,
                hello.auth_method.as_deref(),
                hello.operator_scopes,
                hello.device_token.as_deref(),
            );
            Ok(())
        })
        .map_err(RequestFailure::transport)?;
        self.set_connection_state_for_generation(
            app,
            GatewayConnectionState::Up,
            None,
            GatewayGeneration(generation),
        );
        let mut transport_activity = session.subscribe_transport_activity();
        let mut last_gateway_activity = Instant::now();

        loop {
            if self.inner.config_generation.load(Ordering::SeqCst) != generation
                || !self.driver_has_demand(app)
            {
                return Ok(());
            }
            if config_changed.swap(false, Ordering::SeqCst) {
                let accent = await_session_result_while_dispatching(
                    &session,
                    request_gateway_accent_session(&session, Instant::now() + REQUEST_TIMEOUT),
                    &dispatch,
                )
                .await?;
                if self.inner.config_generation.load(Ordering::SeqCst) != generation {
                    return Ok(());
                }
                if self.set_user_accent(generation, accent) {
                    self.emit_connection_state(app);
                }
                last_gateway_activity = Instant::now();
            }
            tokio::select! {
                command = receiver.recv() => {
                    let Some(command) = command else {
                        return Ok(());
                    };
                    match command {
                        DriverCommand::Reconfigure => return Ok(()),
                        DriverCommand::Request { request, budget, complete } => {
                            let deadline = Instant::now() + budget.unwrap_or(REQUEST_TIMEOUT);
                            let result = perform_request_while_dispatching(
                                app,
                                self,
                                generation,
                                &session,
                                request,
                                deadline,
                                &dispatch,
                            ).await;
                            last_gateway_activity = Instant::now();
                            if let Some(failure) = complete(result) {
                                return Err(failure);
                            }
                        }
                    }
                }
                event = session.next_event() => {
                    let event = event.map_err(RequestFailure::from_shared)?;
                    dispatch(&event);
                    last_gateway_activity = Instant::now();
                }
                activity = transport_activity.changed() => {
                    activity.map_err(|_| {
                        RequestFailure::transport("Gateway transport activity ended.")
                    })?;
                    last_gateway_activity = Instant::now();
                }
                _ = tokio::time::sleep(DRIVER_TICK) => {
                    // hello-ok owns the heartbeat cadence. Reconnect after two missed ticks so a
                    // half-open transport cannot leave Quick Chat showing a false connected state.
                    if last_gateway_activity.elapsed() > hello.tick_watch_timeout {
                        return Err(RequestFailure::transport("Gateway tick timeout."));
                    }
                }
            }
        }
    }

    fn identity_and_auth(
        &self,
        app: &AppHandle,
        config: &GatewayWsConfig,
    ) -> Result<(GatewayDeviceIdentity, GatewayAuth), RequestFailure> {
        let mut store =
            self.inner.identity.lock().map_err(|_| {
                RequestFailure::transport("Gateway device identity is unavailable.")
            })?;
        if store.is_none() {
            let path = app
                .path()
                .app_config_dir()
                .map_err(|error| {
                    RequestFailure::transport(format!(
                        "Could not resolve Gateway device identity path: {error}"
                    ))
                })?
                .join(GATEWAY_DEVICE_IDENTITY_FILE);
            *store = Some(
                GatewayDeviceIdentityStore::load_or_create(path)
                    .map_err(RequestFailure::transport)?,
            );
        }
        let store = store.as_ref().expect("gateway identity initialized");
        Ok((
            store.identity(),
            store.select_auth(
                &config.ws_url,
                config.token.as_deref(),
                config.password.as_deref(),
            ),
        ))
    }

    fn update_identity(
        &self,
        update: impl FnOnce(&mut GatewayDeviceIdentityStore) -> Result<(), String>,
    ) -> Result<(), RequestFailure> {
        let mut store =
            self.inner.identity.lock().map_err(|_| {
                RequestFailure::transport("Gateway device identity is unavailable.")
            })?;
        let store = store
            .as_mut()
            .ok_or_else(|| RequestFailure::transport("Gateway device identity is unavailable."))?;
        update(store).map_err(RequestFailure::transport)
    }

    fn cache_agents(
        &self,
        generation: GatewayGeneration,
        result: AgentsListResult,
    ) -> Result<(), String> {
        self.with_generation(generation, || {
            *self
                .inner
                .agents_cache
                .lock()
                .map_err(|_| "Gateway agent cache is unavailable.".to_string())? =
                Some(CachedAgents {
                    generation,
                    fetched_at: Instant::now(),
                    result,
                });
            Ok(())
        })
    }

    fn set_canvas_surface_url(&self, generation: u64, url: Option<String>) {
        let _ = self.with_config_state(GatewayGeneration(generation), |state| {
            state.canvas_surface = url;
            Ok(())
        });
    }

    fn canvas_surface_state(&self) -> CanvasSurfaceState {
        let state = self
            .inner
            .config
            .lock()
            .expect("gateway config mutex poisoned");
        CanvasSurfaceState {
            generation: self.generation().0,
            url: state.canvas_surface.clone(),
        }
    }

    fn set_user_accent(&self, generation: u64, accent: Option<String>) -> bool {
        self.with_config_state(GatewayGeneration(generation), |state| {
            if state.user_accent == accent {
                return Ok(false);
            }
            state.user_accent = accent;
            Ok(true)
        })
        .unwrap_or(false)
    }

    fn is_connected(&self) -> bool {
        self.connection_state() == GatewayConnectionState::Up
    }

    fn connection_state(&self) -> GatewayConnectionState {
        GatewayConnectionState::from_u64(self.inner.connection_state.load(Ordering::SeqCst))
    }

    fn set_connection_state(
        &self,
        app: &AppHandle,
        state: GatewayConnectionState,
        notice: Option<String>,
    ) {
        self.set_connection_state_for_generation(app, state, notice, self.generation());
    }

    fn set_connection_state_for_generation(
        &self,
        app: &AppHandle,
        state: GatewayConnectionState,
        notice: Option<String>,
        generation: GatewayGeneration,
    ) {
        let event = self.with_config_state(generation, |config| {
            if state != GatewayConnectionState::Up {
                config.native_control_session = None;
                *self
                    .inner
                    .agents_cache
                    .lock()
                    .expect("gateway agents cache mutex poisoned") = None;
                config.canvas_surface = None;
                config.user_accent = None;
            }
            let notice_changed = {
                let mut current = self
                    .inner
                    .connection_notice
                    .lock()
                    .expect("gateway connection notice mutex poisoned");
                if *current == notice {
                    false
                } else {
                    *current = notice.clone();
                    true
                }
            };
            let state_changed = self
                .inner
                .connection_state
                .swap(state as u64, Ordering::SeqCst)
                != state as u64;
            if !state_changed && !notice_changed {
                return Ok(None);
            }
            Ok(Some(GatewayStateEvent::new(
                state,
                notice,
                config.canvas_surface.clone(),
                config.user_accent.clone(),
                generation,
            )))
        });
        self.inner.connection_changed.notify_waiters();
        if let Ok(event) = event {
            if let Some(event) = event {
                let _ = app.emit_to(QUICKCHAT_LABEL, GATEWAY_STATE_EVENT, event);
            }
            // Configuration replacement can already have stored Down. Refresh
            // even without a state event: every retired native owner must also
            // retire its cached and installed startup credential projection.
            let client = self.clone();
            let current_app = app.clone();
            let _ = app.run_on_main_thread(move || {
                if let Some(owner) =
                    current_app.try_state::<crate::gateway_windows::GatewayWindows>()
                {
                    let _ = owner.refresh_primary_native_auth(&current_app, &client, generation);
                }
            });
        }
    }

    fn state_event(&self) -> GatewayStateEvent {
        let config = self
            .inner
            .config
            .lock()
            .expect("gateway config mutex poisoned");
        let notice = self
            .inner
            .connection_notice
            .lock()
            .expect("gateway notice mutex poisoned")
            .clone();
        GatewayStateEvent::new(
            self.connection_state(),
            notice,
            config.canvas_surface.clone(),
            config.user_accent.clone(),
            self.generation(),
        )
    }

    fn emit_connection_state(&self, app: &AppHandle) {
        let _ = app.emit_to(QUICKCHAT_LABEL, GATEWAY_STATE_EVENT, self.state_event());
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct GatewayStateEvent {
    state: &'static str,
    gateway_generation: GatewayGeneration,
    #[serde(skip_serializing_if = "Option::is_none")]
    notice: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    canvas_surface_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    accent: Option<String>,
}

impl GatewayStateEvent {
    fn new(
        state: GatewayConnectionState,
        notice: Option<String>,
        canvas_surface_url: Option<String>,
        accent: Option<String>,
        gateway_generation: GatewayGeneration,
    ) -> Self {
        Self {
            state: state.event_name(),
            gateway_generation,
            notice,
            canvas_surface_url,
            accent,
        }
    }
}

fn reject_disconnected_command(command: DriverCommand) {
    if let DriverCommand::Request { complete, .. } = command {
        let _ = complete(Err(RequestFailure::transport(
            "Gateway unreachable — retrying",
        )));
    }
}

fn driver_should_run(window_exists: bool, sleep_active: bool) -> bool {
    // Quick Chat and the desktop panel provide window demand; sleep cycles
    // temporarily keep the same connection owner alive without either surface.
    window_exists || sleep_active
}

pub(crate) fn routing_target(
    scope: &str,
    selected_agent_id: &str,
    main_key: &str,
) -> ChatRoutingTarget {
    if scope.trim().eq_ignore_ascii_case("global") {
        ChatRoutingTarget {
            session_key: "global".to_string(),
            agent_id: Some(selected_agent_id.to_string()),
        }
    } else {
        ChatRoutingTarget {
            session_key: format!("agent:{selected_agent_id}:{main_key}"),
            // Canonical agent keys already encode ownership; a redundant agentId is rejected.
            agent_id: None,
        }
    }
}

fn classify_connect_failure(
    detail_code: Option<&str>,
    has_local_credential: bool,
) -> Option<GatewayConnectionState> {
    if detail_code == Some(PAIRING_REQUIRED_DETAIL_CODE) {
        return Some(GatewayConnectionState::PairingRequired);
    }
    // A retained device token can fail because the Gateway now requires shared credentials.
    // Mismatch errors remain credential-aware so configured auth keeps its existing recovery path.
    let credential_required = detail_code.is_some_and(|code| {
        code == AUTH_TOKEN_MISSING_DETAIL_CODE
            || code == AUTH_PASSWORD_MISSING_DETAIL_CODE
            || (!has_local_credential && code.starts_with("AUTH_") && code.ends_with("_MISMATCH"))
    });
    credential_required.then_some(GatewayConnectionState::CredentialRequired)
}

fn short_device_id(device_id: &str) -> Option<String> {
    let short = device_id
        .chars()
        .filter(|character| character.is_ascii_alphanumeric())
        .take(8)
        .collect::<String>();
    (!short.is_empty()).then_some(short)
}

fn connection_notice(
    state: GatewayConnectionState,
    details: &ConnectErrorDetails,
    reconnect_paused: bool,
) -> Option<String> {
    let fallback = match state {
        GatewayConnectionState::PairingRequired => "Approve this device in OpenClaw (Nodes)",
        GatewayConnectionState::CredentialRequired => {
            "Gateway requires a credential — open OpenClaw on the gateway host"
        }
        _ if reconnect_paused => "Gateway connection paused — reopen Quick Chat to retry",
        _ => return None,
    };
    // The Gateway owns recovery semantics and can give more precise operator guidance than this
    // client. Keep only its bounded plain-text hint, then add the safe pairing identifier.
    let mut notice = details
        .remediation_hint()
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| fallback.to_string());
    if state == GatewayConnectionState::PairingRequired {
        if let Some(device_id) = details.device_id().and_then(short_device_id) {
            notice.push_str(" · Device ");
            notice.push_str(&device_id);
        }
    }
    Some(notice)
}

fn should_clear_stored_device_token(failure: &RequestFailure, auth: &GatewayAuth) -> bool {
    matches!(auth, GatewayAuth::DeviceToken(_))
        && failure.connect_details.invalidates_device_token()
}

fn connect_params(
    identity: &GatewayDeviceIdentity,
    auth: &GatewayAuth,
    nonce: &str,
    signed_at_ms: u64,
    inline_widgets_available: bool,
) -> Result<Value, String> {
    let mut client_caps = vec![AGENT_KIND_CLIENT_CAPABILITY, "health-summary"];
    if inline_widgets_available {
        client_caps.push(INLINE_WIDGETS_CLIENT_CAPABILITY);
    }
    let mut params = json!({
        "minProtocol": MIN_CLIENT_PROTOCOL_VERSION,
        "maxProtocol": PROTOCOL_VERSION,
        "client": {
            "id": CLIENT_ID,
            "version": env!("CARGO_PKG_VERSION"),
            "platform": CLIENT_PLATFORM,
            "mode": CLIENT_MODE,
            "deviceFamily": CLIENT_DEVICE_FAMILY
        },
        "caps": client_caps,
        "commands": [],
        "permissions": {},
        "role": CLIENT_ROLE,
        "scopes": CLIENT_SCOPES
    });
    if let Some(auth) = auth.json() {
        params["auth"] = auth;
    }
    params["device"] = identity.signed_device(auth, nonce, signed_at_ms)?;
    Ok(params)
}

struct RequestDispatch {
    generation: GatewayGeneration,
    connection_generation: u64,
    deadline: Instant,
    #[cfg(target_os = "linux")]
    sleep_route: Option<GatewaySleepRoute>,
}

fn validate_request_dispatch(
    client: &GatewayClient,
    authority: &RequestDispatch,
    dispatch: &mut SharedDispatchContext<'_>,
) -> Result<(), DispatchRejection> {
    let current = client
        .inner
        .config
        .lock()
        .map_err(|_| DispatchRejection::new("Gateway route is unavailable."))?;
    if current.config.is_none() {
        return Err(DispatchRejection::new(
            "Gateway route changed before dispatch; refresh before trying again.",
        ));
    }
    let owner_changed = client.generation() != authority.generation
        || authority.connection_generation != authority.generation.0;
    #[cfg(target_os = "linux")]
    if let Some(route) = authority.sleep_route.as_ref() {
        let owned = current.config.as_ref().is_some_and(|config| {
            config.ownership == GatewayOwnership::Local
                && config.ws_url == route.ws_url
                && is_loopback_ws_url(&config.ws_url)
        });
        if owner_changed || !owned {
            return Err(DispatchRejection::new(
                "Gateway sleep route changed; lease will self-expire.",
            ));
        }
    }
    if owner_changed || Instant::now() >= authority.deadline {
        return Err(DispatchRejection::new(
            "Gateway request owner changed or recovery deadline expired.",
        ));
    }
    dispatch.enqueue();
    Ok(())
}

async fn request_on_session(
    client: &GatewayClient,
    session: &SharedGatewaySession,
    method: &str,
    params: Value,
    authority: RequestDispatch,
) -> Result<Value, RequestFailure> {
    let guard_client = client.clone();
    session
        .request_with_dispatch_deadline(
            method,
            params,
            tokio::time::Instant::from_std(authority.deadline),
            move |dispatch| validate_request_dispatch(&guard_client, &authority, dispatch),
        )
        .await
        .map_err(RequestFailure::from_shared)
}

async fn perform_request_while_dispatching(
    app: &AppHandle,
    client: &GatewayClient,
    connection_generation: u64,
    session: &SharedGatewaySession,
    request: GatewayRequest,
    deadline: Instant,
    dispatch: impl FnMut(&GatewayEvent),
) -> Result<Value, RequestFailure> {
    if let GatewayRequest::ChatSend { params, generation } = &request {
        // Queue this WebView event before polling the request that can produce chat events.
        client
            .with_generation(*generation, || {
                app.emit_to(
                    QUICKCHAT_LABEL,
                    SEND_PREPARED_EVENT,
                    json!({
                        "sessionKey": params.session_key,
                        "agentId": params.agent_id,
                        "runId": params.idempotency_key,
                        "gatewayGeneration": generation,
                    }),
                )
                .map_err(|error| format!("Could not prepare the Quick Chat reply: {error}"))
            })
            .map_err(|error| RequestFailure::method_with_details(error, None))?;
    }
    await_session_result_while_dispatching(
        session,
        perform_session_request(client, connection_generation, session, request, deadline),
        dispatch,
    )
    .await
}

async fn await_session_result_while_dispatching<T, F, D>(
    session: &SharedGatewaySession,
    request: F,
    mut dispatch: D,
) -> Result<T, RequestFailure>
where
    F: Future<Output = Result<T, RequestFailure>>,
    D: FnMut(&GatewayEvent),
{
    tokio::pin!(request);
    loop {
        tokio::select! {
            result = &mut request => return result,
            event = session.next_event() => {
                let event = event.map_err(RequestFailure::from_shared)?;
                dispatch(&event);
            }
        }
    }
}

async fn perform_session_request(
    client: &GatewayClient,
    connection_generation: u64,
    session: &SharedGatewaySession,
    request: GatewayRequest,
    deadline: Instant,
) -> Result<Value, RequestFailure> {
    let method = request.method();
    let generation = match &request {
        GatewayRequest::AgentsList => GatewayGeneration(connection_generation),
        GatewayRequest::ChatSend { generation, .. }
        | GatewayRequest::ChatAbort { generation, .. }
        | GatewayRequest::AgentWait { generation, .. }
        | GatewayRequest::ChatHistory { generation, .. }
        | GatewayRequest::RefreshCanvasSurface { generation, .. } => *generation,
        #[cfg(target_os = "linux")]
        GatewayRequest::Desktop { generation, .. } => GatewayGeneration(*generation),
        #[cfg(target_os = "linux")]
        GatewayRequest::SuspendPrepare { route, .. }
        | GatewayRequest::SuspendResume { route, .. } => GatewayGeneration(route.generation),
    };
    let authority = RequestDispatch {
        generation,
        connection_generation,
        deadline: match &request {
            GatewayRequest::ChatHistory { deadline, .. } => *deadline,
            _ => deadline,
        },
        #[cfg(target_os = "linux")]
        sleep_route: None,
    };
    #[cfg(target_os = "linux")]
    let mut authority = authority;
    let params = match request {
        #[cfg(target_os = "linux")]
        GatewayRequest::Desktop { params, .. } => params,
        GatewayRequest::AgentsList => {
            return request_snapshot_session(session, method, deadline).await
        }
        GatewayRequest::ChatSend { params, .. } => {
            serde_json::to_value(params).map_err(|error| {
                RequestFailure::transport(format!("Could not encode chat.send: {error}"))
            })?
        }
        GatewayRequest::ChatAbort { target, run_id, .. } => {
            let mut params =
                json!({ "sessionKey": target.session_key, "runId": run_id, "userInitiated": true });
            if let Some(agent_id) = target.agent_id {
                params["agentId"] = Value::String(agent_id);
            }
            params
        }
        // The final can precede the chat settlement receipt. Wait briefly, within the RPC deadline.
        GatewayRequest::AgentWait { run_id, .. } => json!({ "runId": run_id, "timeoutMs": 5000 }),
        GatewayRequest::ChatHistory { target, offset, .. } => {
            let mut params = json!({
                "sessionKey": target.session_key,
                "limit": 200,
                "maxBytes": 262144,
                "maxChars": 65536,
            });
            if let Some(agent_id) = target.agent_id {
                params["agentId"] = Value::String(agent_id);
            }
            if let Some(offset) = offset {
                params["offset"] = json!(offset);
            }
            params
        }
        GatewayRequest::RefreshCanvasSurface { observed_url, .. } => {
            json!({ "surface": "canvas", "observedUrl": observed_url })
        }
        #[cfg(target_os = "linux")]
        GatewayRequest::SuspendPrepare { request_id, route } => {
            authority.sleep_route = Some(route);
            json!({ "requestId": request_id })
        }
        #[cfg(target_os = "linux")]
        GatewayRequest::SuspendResume {
            suspension_id,
            route,
        } => {
            authority.sleep_route = Some(route);
            json!({ "suspensionId": suspension_id })
        }
    };
    request_on_session(client, session, method, params, authority).await
}

#[cfg(any(target_os = "linux", test))]
fn is_loopback_ws_url(raw: &str) -> bool {
    let Ok(url) = Url::parse(raw) else {
        return false;
    };
    if !matches!(url.scheme(), "ws" | "wss") {
        return false;
    }
    url.host_str().is_some_and(|host| {
        host.eq_ignore_ascii_case("localhost")
            || host
                .trim_matches(['[', ']'])
                .parse::<IpAddr>()
                .is_ok_and(|address| address.is_loopback())
    })
}

async fn request_agents_list_session(
    session: &SharedGatewaySession,
    deadline: Instant,
) -> Result<AgentsListResult, RequestFailure> {
    let payload = request_snapshot_session(session, "agents.list", deadline).await?;
    decode_response("agents.list", payload)
}

async fn request_snapshot_session(
    session: &SharedGatewaySession,
    method: &str,
    deadline: Instant,
) -> Result<Value, RequestFailure> {
    session
        .request_with_deadline(
            method,
            json!({}),
            tokio::time::Instant::from_std(deadline),
            || Ok(()),
        )
        .await
        .map_err(RequestFailure::from_shared)
}

async fn request_gateway_accent_session(
    session: &SharedGatewaySession,
    deadline: Instant,
) -> Result<Option<String>, RequestFailure> {
    let config = request_snapshot_session(session, "config.get", deadline).await?;
    Ok(gateway_user_accent(&config))
}

fn gateway_user_accent(config: &Value) -> Option<String> {
    [
        config.pointer("/config/ui/prefs/accent"),
        config.pointer("/config/ui/seamColor"),
    ]
    .into_iter()
    .flatten()
    .filter_map(Value::as_str)
    .find(|value| {
        value.len() == 7
            && value.starts_with('#')
            && value.as_bytes()[1..].iter().all(u8::is_ascii_hexdigit)
    })
    .map(str::to_ascii_lowercase)
}

struct ValidatedHello {
    device_token: Option<String>,
    auth_method: Option<String>,
    operator_scopes: Option<Vec<String>>,
    tick_watch_timeout: Duration,
    canvas_surface_url: Option<String>,
}

fn gated_canvas_surface_url(
    canvas_surface_url: Option<String>,
    inline_widgets_available: bool,
) -> Option<String> {
    inline_widgets_available
        .then_some(canvas_surface_url)
        .flatten()
}

fn validate_hello(payload: Value) -> Result<ValidatedHello, String> {
    #[derive(Deserialize)]
    struct HelloFeatures {
        methods: Vec<String>,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct HelloOk {
        #[serde(rename = "type")]
        kind: String,
        protocol: u32,
        features: HelloFeatures,
        auth: HelloAuth,
        policy: Option<HelloPolicy>,
        plugin_surface_urls: Option<HashMap<String, String>>,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct HelloAuth {
        device_token: Option<String>,
        method: Option<String>,
        role: Option<String>,
        scopes: Option<Vec<String>>,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct HelloPolicy {
        tick_interval_ms: Option<u64>,
    }
    let hello: HelloOk = serde_json::from_value(payload)
        .map_err(|error| format!("Invalid Gateway hello response: {error}"))?;
    if hello.kind != "hello-ok" || hello.protocol != PROTOCOL_VERSION {
        return Err("Gateway negotiated an unsupported protocol.".to_string());
    }
    for required in ["agents.list", "chat.send"] {
        if !hello
            .features
            .methods
            .iter()
            .any(|method| method == required)
        {
            return Err(format!(
                "Gateway does not advertise required method {required}."
            ));
        }
    }
    let tick_interval_ms = hello
        .policy
        .and_then(|policy| policy.tick_interval_ms)
        .unwrap_or(30_000)
        .max(1);
    let canvas_surface_url = hello
        .plugin_surface_urls
        .and_then(|surface_urls| surface_urls.get("canvas").cloned())
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    Ok(ValidatedHello {
        device_token: hello.auth.device_token,
        auth_method: hello.auth.method,
        operator_scopes: (hello.auth.role.as_deref() == Some(CLIENT_ROLE))
            .then_some(hello.auth.scopes)
            .flatten(),
        tick_watch_timeout: Duration::from_millis(tick_interval_ms).saturating_mul(2),
        canvas_surface_url,
    })
}

fn classify_chat_ack(ack: &ChatSendAck) -> Result<(), String> {
    match ack.status.trim().to_ascii_lowercase().as_str() {
        "ok" | "started" | "in_flight" => Ok(()),
        "error" | "timeout" => Err(ack_error_message(ack)),
        status => Err(format!(
            "Gateway returned unexpected chat.send status \"{status}\"."
        )),
    }
}

fn ack_error_message(ack: &ChatSendAck) -> String {
    ack.message
        .as_deref()
        .or_else(|| ack.error.as_ref().and_then(Value::as_str))
        .or_else(|| {
            ack.error
                .as_ref()
                .and_then(|error| error.get("message"))
                .and_then(Value::as_str)
        })
        .map(str::to_string)
        .unwrap_or_else(|| format!("Gateway chat.send {}.", ack.status))
}

fn dispatch_gateway_event<R: tauri::Runtime>(
    app: &AppHandle<R>,
    event: &GatewayEvent,
    generation: GatewayGeneration,
    config_changed: &AtomicBool,
) {
    if event.event == "config.changed" {
        config_changed.store(true, Ordering::SeqCst);
    }
    if event.event != "chat" {
        return;
    }
    if let Some(payload) = event.payload.as_object() {
        let mut payload = payload.clone();
        // Stamp the socket that delivered this event, not whichever route is active now.
        payload.insert("gatewayGeneration".to_string(), json!(generation));
        let _ = app.emit_to(QUICKCHAT_LABEL, CHAT_EVENT, payload);
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::convert::Infallible;

    async fn accept_test_session(
        stream: tokio::net::TcpStream,
    ) -> tokio_tungstenite::WebSocketStream<tokio::net::TcpStream> {
        let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
        socket
            .send(Message::Text(
                json!({
                    "type": "event",
                    "event": "connect.challenge",
                    "payload": {
                        "nonce": "fixture-nonce",
                        "ts": 1_700_000_000_123_u64,
                    },
                })
                .to_string()
                .into(),
            ))
            .await
            .unwrap();
        let connect: Value = serde_json::from_str(
            socket
                .next()
                .await
                .expect("connect frame")
                .expect("valid connect frame")
                .to_text()
                .expect("text connect frame"),
        )
        .unwrap();
        assert_eq!(connect["method"], "connect");
        socket
            .send(Message::Text(
                json!({
                    "type": "res",
                    "id": connect["id"],
                    "ok": true,
                    "payload": {
                        "type": "hello-ok",
                        "protocol": PROTOCOL_VERSION,
                    },
                })
                .to_string()
                .into(),
            ))
            .await
            .unwrap();
        socket
    }

    async fn connect_test_session(url: &str) -> SharedGatewaySession {
        SharedGatewayClient::connect(SharedGatewayClientConfig::new(url).unwrap(), |_| async {
            Ok::<_, Infallible>(json!({"role": "test"}))
        })
        .await
        .unwrap()
    }

    #[tokio::test]
    async fn session_request_drains_events_while_waiting_for_response() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}", listener.local_addr().unwrap());
        let (close_tx, close_rx) = oneshot::channel();
        let (dispatched_tx, mut dispatched_rx) = mpsc::unbounded_channel();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = accept_test_session(stream).await;
            let request = socket.next().await.unwrap().unwrap();
            let Message::Text(text) = request else {
                panic!("expected request frame");
            };
            let request: Value = serde_json::from_str(&text).unwrap();
            for sequence in [1, 2] {
                socket
                    .send(Message::Text(
                        json!({
                            "type": "event",
                            "event": "config.changed",
                            "payload": { "sequence": sequence },
                        })
                        .to_string()
                        .into(),
                    ))
                    .await
                    .unwrap();
                assert_eq!(
                    dispatched_rx.recv().await,
                    Some(sequence),
                    "event must dispatch before the request response"
                );
            }
            socket
                .send(Message::Text(
                    json!({
                        "type": "res",
                        "id": request["id"],
                        "ok": true,
                        "payload": {
                            "defaultId": "main",
                            "mainKey": "main",
                            "scope": "per-sender",
                            "agents": [{ "id": "main" }],
                        },
                    })
                    .to_string()
                    .into(),
                ))
                .await
                .unwrap();
            let _ = close_rx.await;
            socket.close(None).await.unwrap();
        });
        let session = SharedGatewayClient::connect(
            SharedGatewayClientConfig::new(&url)
                .unwrap()
                .event_capacity(1),
            |_| async { Ok::<_, Infallible>(json!({"role": "test"})) },
        )
        .await
        .unwrap();
        let mut sequences = Vec::new();
        let result = await_session_result_while_dispatching(
            &session,
            request_agents_list_session(&session, Instant::now() + Duration::from_secs(1)),
            |event| {
                let sequence = event.payload["sequence"].as_u64().unwrap();
                sequences.push(sequence);
                dispatched_tx.send(sequence).unwrap();
            },
        )
        .await
        .unwrap_or_else(|failure| panic!("request failed: {}", failure.message));

        assert_eq!(result.default_id, "main");
        assert_eq!(sequences, [1, 2]);
        close_tx.send(()).unwrap();
        server.await.unwrap();
    }

    async fn perform_request(
        client: &GatewayClient,
        generation: u64,
        socket: &SharedGatewaySession,
        request: GatewayRequest,
        budget: Option<Duration>,
    ) -> Result<Value, RequestFailure> {
        perform_session_request(
            client,
            generation,
            socket,
            request,
            Instant::now() + budget.unwrap_or(REQUEST_TIMEOUT),
        )
        .await
    }

    pub(crate) struct RpcFixture {
        pub(crate) client: GatewayClient,
        requests: mpsc::Receiver<(Value, oneshot::Sender<Result<Value, String>>)>,
        frames: Arc<Mutex<Vec<Value>>>,
        driver: tokio::task::JoinHandle<()>,
        server: tokio::task::JoinHandle<()>,
    }

    impl RpcFixture {
        pub(crate) async fn new() -> Self {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let url = format!("ws://{}", listener.local_addr().unwrap());
            let (requests_tx, requests) = mpsc::channel(16);
            let frames = Arc::new(Mutex::new(Vec::new()));
            let received = frames.clone();
            let server = tokio::spawn(async move {
                loop {
                    let Ok((stream, _)) = listener.accept().await else {
                        break;
                    };
                    let mut socket = accept_test_session(stream).await;
                    while let Some(Ok(message)) = socket.next().await {
                        if !message.is_text() {
                            continue;
                        }
                        let frame: Value =
                            serde_json::from_str(message.to_text().unwrap()).unwrap();
                        received.lock().unwrap().push(frame.clone());
                        let (reply, response) = oneshot::channel();
                        if requests_tx.send((frame.clone(), reply)).await.is_err() {
                            return;
                        }
                        let Ok(payload) = response.await else {
                            break;
                        };
                        let response = match payload {
                            Ok(payload) => {
                                json!({"type": "res", "id": frame["id"], "ok": true, "payload": payload})
                            }
                            Err(message) => {
                                json!({"type": "res", "id": frame["id"], "ok": false, "error": {"message": message}})
                            }
                        };
                        if socket
                            .send(Message::Text(response.to_string().into()))
                            .await
                            .is_err()
                        {
                            break;
                        }
                    }
                }
            });
            let socket = connect_test_session(&url).await;
            let client = GatewayClient::new();
            let generation = client.replace_configuration(Some(GatewayWsConfig::new(
                url,
                None,
                None,
                None,
                GatewayOwnership::Remote,
            )));
            let driver = Self::start_driver(&client, generation, socket);
            Self {
                client,
                requests,
                frames,
                driver,
                server,
            }
        }

        fn start_driver(
            client: &GatewayClient,
            generation: u64,
            socket: SharedGatewaySession,
        ) -> tokio::task::JoinHandle<()> {
            let (commands, mut receiver) = mpsc::channel(16);
            *client.inner.commands.lock().unwrap() = Some(commands);
            client
                .inner
                .connection_state
                .store(GatewayConnectionState::Up as u64, Ordering::SeqCst);
            let driver_client = client.clone();
            tokio::spawn(async move {
                while let Some(command) = receiver.recv().await {
                    if let DriverCommand::Request {
                        request,
                        budget,
                        complete,
                    } = command
                    {
                        let result =
                            perform_request(&driver_client, generation, &socket, request, budget)
                                .await;
                        let _ = complete(result);
                    }
                }
            })
        }

        pub(crate) async fn reconnect(&mut self) {
            self.driver.abort();
            let _ = (&mut self.driver).await;
            *self.client.inner.agents_cache.lock().unwrap() = None;
            let url = self
                .client
                .inner
                .config
                .lock()
                .unwrap()
                .config
                .as_ref()
                .unwrap()
                .ws_url
                .clone();
            let generation = self.client.generation();
            let socket = connect_test_session(&url).await;
            self.driver = Self::start_driver(&self.client, generation.0, socket);
        }

        pub(crate) async fn request(
            &mut self,
            method: &str,
        ) -> (Value, oneshot::Sender<Result<Value, String>>) {
            let request = tokio::time::timeout(Duration::from_secs(2), self.requests.recv())
                .await
                .expect("RPC fixture deadline")
                .expect("RPC fixture closed");
            assert_eq!(request.0["method"], method);
            request
        }

        pub(crate) async fn no_request(&mut self) {
            let (reply, response) = oneshot::channel();
            let commands = self.client.inner.commands.lock().unwrap().clone().unwrap();
            commands
                .send(DriverCommand::Request {
                    request: GatewayRequest::AgentsList,
                    budget: Some(Duration::from_secs(1)),
                    complete: complete_request::<AgentsListResult>("agents.list", reply),
                })
                .await
                .unwrap();
            self.request("agents.list").await.1.send(Ok(json!({
                "defaultId": "work", "mainKey": "main", "scope": "global", "agents": [{"id": "work"}],
            }))).unwrap();
            assert!(
                response.await.unwrap().is_ok(),
                "accepted marker delimits prior socket frames"
            );
        }

        pub(crate) fn chat_frames(&self) -> Vec<Value> {
            self.frames
                .lock()
                .unwrap()
                .iter()
                .filter(|frame| frame["method"] == "chat.send")
                .cloned()
                .collect()
        }

        pub(crate) async fn wait_until_queued(&self) {
            let commands = self.client.inner.commands.lock().unwrap().clone().unwrap();
            tokio::time::timeout(Duration::from_secs(1), async {
                while commands.capacity() == 16 {
                    tokio::task::yield_now().await;
                }
            })
            .await
            .expect("request queued behind held response");
        }

        pub(crate) fn replace_route(&self) {
            let config = self.client.inner.config.lock().unwrap().config.clone();
            self.client.replace_configuration(config);
        }

        pub(crate) fn set_surface(&self, url: &str) {
            self.client
                .set_canvas_surface_url(self.client.generation().0, Some(url.to_string()));
            self.client
                .inner
                .connection_state
                .store(GatewayConnectionState::Up as u64, Ordering::SeqCst);
        }
    }

    impl Drop for RpcFixture {
        fn drop(&mut self) {
            self.driver.abort();
            self.server.abort();
        }
    }

    #[tokio::test]
    async fn chat_send_never_recaptures_a_replaced_callers_generation() {
        let mut fixture = RpcFixture::new().await;
        let caller = fixture.client.generation();
        fixture.replace_route();
        fixture.reconnect().await;
        let current = fixture.client.generation();
        assert_ne!(caller, current);
        assert!(fixture
            .client
            .chat_send(
                "old draft".into(),
                routing_target("global", "work", "main"),
                "old-key",
                None,
                caller,
            )
            .await
            .is_err());
        let client = fixture.client.clone();
        let send = tokio::spawn(async move {
            client
                .chat_send(
                    "new draft".into(),
                    routing_target("global", "work", "main"),
                    "new-key",
                    None,
                    current,
                )
                .await
        });
        let (frame, reply) = fixture.request("chat.send").await;
        assert_eq!(frame["params"]["message"], "new draft");
        reply
            .send(Ok(json!({"runId": "new-key", "status": "started"})))
            .unwrap();
        assert!(send.await.unwrap().is_ok());
        fixture.no_request().await;
        assert_eq!(fixture.chat_frames().len(), 1);
    }

    #[tokio::test]
    async fn chat_dispatch_requires_both_caller_and_connection_generation() {
        for case in ["current", "stale-caller", "stale-connection"] {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let url = format!("ws://{}", listener.local_addr().unwrap());
            let client = GatewayClient::new();
            let config =
                GatewayWsConfig::new(url.clone(), None, None, None, GatewayOwnership::Remote);
            client.replace_configuration(Some(config.clone()));
            let original = client.generation();
            if case == "stale-caller" {
                client.replace_configuration(Some(config.clone()));
            }
            let connection = client.generation();
            let server = tokio::spawn(async move {
                let (stream, _) = listener.accept().await.unwrap();
                let mut socket = accept_test_session(stream).await;
                let mut frames = vec![];
                while let Some(Ok(message)) = socket.next().await {
                    if !message.is_text() {
                        continue;
                    }
                    let frame: Value = serde_json::from_str(message.to_text().unwrap()).unwrap();
                    let payload = if frame["method"] == "chat.send" {
                        json!({"runId": frame["params"]["idempotencyKey"], "status": "started"})
                    } else {
                        json!({"defaultId": "work", "mainKey": "main", "scope": "global", "agents": []})
                    };
                    socket
                        .send(Message::Text(
                            json!({
                                "type": "res", "id": frame["id"], "ok": true, "payload": payload,
                            })
                            .to_string()
                            .into(),
                        ))
                        .await
                        .unwrap();
                    frames.push(frame);
                }
                frames
            });
            let socket = connect_test_session(&url).await;
            if case == "stale-connection" {
                client.replace_configuration(Some(config));
            }
            let caller = if case == "stale-caller" {
                original
            } else {
                client.generation()
            };
            let result = perform_request(
                &client,
                connection.0,
                &socket,
                GatewayRequest::ChatSend {
                    generation: caller,
                    params: ChatSendParams {
                        session_key: "global".into(),
                        agent_id: Some("work".into()),
                        message: "bound draft".into(),
                        idempotency_key: "same-key".into(),
                    },
                },
                None,
            )
            .await;
            assert_eq!(result.is_ok(), case == "current", "{case}");
            if let Err(failure) = result {
                assert!(
                    !failure.disconnect,
                    "authority rejection is not a transport failure"
                );
            }
            request_agents_list_session(&socket, Instant::now() + Duration::from_secs(1))
                .await
                .unwrap_or_else(|failure| panic!("marker failed: {}", failure.message));
            socket.close().await;
            let frames = tokio::time::timeout(Duration::from_secs(1), server)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(frames.last().unwrap()["method"], "agents.list");
            let chat = frames
                .iter()
                .filter(|frame| frame["method"] == "chat.send")
                .collect::<Vec<_>>();
            assert_eq!(chat.len(), usize::from(case == "current"), "{case}");
            if let Some(frame) = chat.first() {
                assert_eq!(frame["params"]["idempotencyKey"], "same-key");
                assert!(frame["params"].get("generation").is_none());
            }
        }
    }

    #[tokio::test]
    async fn history_dispatch_revalidates_owner_and_queue_deadline() {
        for replace in [false, true] {
            let mut fixture = RpcFixture::new().await;
            let client = fixture.client.clone();
            let blocking = tokio::spawn(async move { client.agents_list(false).await });
            let (_, release) = fixture.request("agents.list").await;
            let client = fixture.client.clone();
            let generation = client.generation();
            let history = tokio::spawn(async move {
                client
                    .chat_history(
                        &routing_target("global", "work", "main"),
                        generation,
                        None,
                        Instant::now() + Duration::from_millis(50),
                    )
                    .await
            });
            fixture.wait_until_queued().await;
            if replace {
                fixture.replace_route();
            } else {
                assert!(history.await.unwrap().unwrap_err().contains("timed out"));
                release
                    .send(Ok(json!({
                        "defaultId": "work", "mainKey": "main", "scope": "global",
                        "agents": [{"id": "work"}],
                    })))
                    .unwrap();
                assert!(blocking.await.unwrap().is_ok());
                fixture.no_request().await;
                continue;
            }
            release
                .send(Ok(json!({
                    "defaultId": "work", "mainKey": "main", "scope": "global",
                    "agents": [{"id": "work"}],
                })))
                .unwrap();
            assert!(
                blocking.await.unwrap().is_err(),
                "stale catalog cannot write the cache"
            );
            assert!(history.await.unwrap().is_err());
            assert!(fixture.client.inner.agents_cache.lock().unwrap().is_none());
            fixture.no_request().await;
        }
    }

    #[tokio::test]
    async fn canvas_refresh_keeps_same_owner_and_rejects_replacement_response() {
        for replace in [false, true] {
            let mut fixture = RpcFixture::new().await;
            let original = "https://gateway.example/__openclaw__/cap/original";
            let refreshed = "https://gateway.example/__openclaw__/cap/refreshed";
            fixture.set_surface(original);
            let client = fixture.client.clone();
            let generation = client.generation();
            let refresh = tokio::spawn(async move {
                client
                    .refresh_canvas_surface(generation, original.to_string())
                    .await
            });
            let (request, reply) = fixture.request("plugin.surface.refresh").await;
            assert_eq!(request["params"]["observedUrl"], original);
            if replace {
                fixture.replace_route();
                fixture.set_surface(original);
            }
            reply
                .send(Ok(json!({"pluginSurfaceUrls": {"canvas": refreshed}})))
                .unwrap();
            let result = refresh.await.unwrap();
            if replace {
                assert!(result.is_err());
                assert_eq!(
                    fixture.client.canvas_surface_state().url.as_deref(),
                    Some(original)
                );
                assert!(fixture
                    .client
                    .with_canvas_surface(generation, original, || Ok(()))
                    .is_err());
            } else {
                assert!(result.is_ok());
                assert!(fixture
                    .client
                    .with_canvas_surface(generation, refreshed, || Ok(()))
                    .is_ok());
                assert!(fixture
                    .client
                    .with_canvas_surface(generation, original, || Ok(()))
                    .is_err());
            }
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "requires an isolated native X11 display and session bus"]
    fn quickchat_dispatch_rejects_route_change_after_driver_wait() {
        use futures_util::FutureExt;
        use std::future::Future;
        use std::task::Poll;

        struct IdentityDirectory(std::path::PathBuf);

        impl Drop for IdentityDirectory {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }

        struct SocketTask(tokio::task::JoinHandle<Vec<Value>>);

        impl Drop for SocketTask {
            fn drop(&mut self) {
                self.0.abort();
            }
        }

        async fn run_case(app: &AppHandle, case: &str) -> Value {
            let directory = IdentityDirectory(
                std::env::temp_dir().join(format!("openclaw-chat-dispatch-{}", Uuid::new_v4())),
            );
            std::fs::create_dir(&directory.0).expect("create isolated identity directory");
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
                .await
                .expect("bind original Gateway fixture");
            let replacement_listener = tokio::net::TcpListener::bind("127.0.0.1:0")
                .await
                .expect("reserve replacement Gateway address");
            let url = format!("ws://{}", listener.local_addr().unwrap());
            let replacement_url = format!("ws://{}", replacement_listener.local_addr().unwrap());
            let config = GatewayWsConfig::new(url, None, None, None, GatewayOwnership::Remote);
            let client = GatewayClient::new();
            // Use a real identity store without reading or writing the operator's app config.
            *client.inner.identity.lock().unwrap() = Some(
                GatewayDeviceIdentityStore::load_or_create(directory.0.join("identity.json"))
                    .expect("create isolated Gateway identity"),
            );
            client.configure(app, config.clone());
            let generation = client.inner.config_generation.load(Ordering::SeqCst);
            let (commands, mut receiver) = mpsc::channel(16);
            *client.inner.commands.lock().unwrap() = Some(commands.clone());
            let mut server = SocketTask(tokio::spawn(async move {
                let (stream, _) = listener.accept().await.expect("accept native client");
                let mut socket = tokio_tungstenite::accept_async(stream)
                    .await
                    .expect("accept WebSocket handshake");
                socket
                    .send(Message::Text(
                        json!({
                            "type": "event",
                            "event": "connect.challenge",
                            "payload": { "nonce": "fixture-nonce", "ts": 1_800_000_000_000_u64 },
                        })
                        .to_string()
                        .into(),
                    ))
                    .await
                    .expect("send connect challenge");
                let mut frames = Vec::new();
                while let Some(Ok(Message::Text(text))) = socket.next().await {
                    let frame: Value = serde_json::from_str(&text).expect("request frame");
                    let payload = match frame["method"].as_str().expect("request method") {
                        "connect" => json!({
                            "type": "hello-ok",
                            "protocol": PROTOCOL_VERSION,
                            "features": { "methods": ["agents.list", "chat.send"] },
                            "auth": {},
                            "policy": { "tickIntervalMs": 30_000 },
                        }),
                        "agents.list" => json!({
                            "defaultId": "main",
                            "mainKey": "main",
                            "scope": "per-sender",
                            "agents": [{ "id": "main" }],
                        }),
                        "config.get" => json!({ "config": {} }),
                        "chat.send" => json!({
                            "runId": frame["params"]["idempotencyKey"],
                            "status": "started",
                        }),
                        method => panic!("unexpected fixture method: {method}"),
                    };
                    socket
                        .send(Message::Text(
                            json!({
                                "type": "res", "id": frame["id"], "ok": true, "payload": payload,
                            })
                            .to_string()
                            .into(),
                        ))
                        .await
                        .expect("send fixture response");
                    frames.push(frame);
                }
                frames
            }));
            let mut driver =
                Box::pin(client.connect_and_serve(app, &config, generation, &mut receiver));

            // Poll the production future through its handshake into the suspended select.
            // It is deliberately not spawned, so enqueue/reconfigure cannot repoll it early.
            futures_util::future::poll_fn(|cx| {
                match driver.as_mut().poll(cx) {
                    Poll::Ready(Ok(())) => panic!("driver exited before its command wait"),
                    Poll::Ready(Err(failure)) => {
                        panic!("driver handshake failed: {}", failure.message)
                    }
                    Poll::Pending => {}
                }
                if client.is_connected() {
                    Poll::Ready(())
                } else {
                    Poll::Pending
                }
            })
            .await;
            let mut send = Box::pin(client.chat_send(
                "route-bound fixture message".into(),
                routing_target("per-sender", "main", "main"),
                "fixture-chat-request",
                None,
                GatewayGeneration(generation),
            ));
            assert!(futures_util::poll!(send.as_mut()).is_pending());
            assert_eq!(
                commands.capacity(),
                15,
                "chat must be queued before replacement"
            );
            match case {
                "unchanged" => {}
                "replacement" | "roundtrip" => {
                    client.configure(
                        app,
                        GatewayWsConfig::new(
                            replacement_url,
                            None,
                            None,
                            None,
                            GatewayOwnership::Remote,
                        ),
                    );
                    if case == "roundtrip" {
                        client.configure(app, config.clone());
                    }
                }
                _ => unreachable!(),
            }
            let current_generation = client.inner.config_generation.load(Ordering::SeqCst);
            if case == "unchanged" {
                assert_eq!(current_generation, generation);
            } else {
                assert!(current_generation > generation);
            }

            let mut response = None;
            tokio::select! {
                result = driver.as_mut() => {
                    result.unwrap_or_else(|failure| panic!("driver failed: {}", failure.message));
                }
                result = send.as_mut() => {
                    response = Some(result);
                    client.resume_reconnect();
                    driver.as_mut().await.unwrap_or_else(|failure| {
                        panic!("driver failed during cleanup: {}", failure.message)
                    });
                }
            }
            drop(driver);
            // A stopped driver may leave an undispatched request for its owner's cleanup.
            while let Ok(command) = receiver.try_recv() {
                reject_disconnected_command(command);
            }
            let response = match response {
                Some(response) => response,
                None => send.await,
            };
            let frames = (&mut server.0).await.expect("fixture server completed");
            let methods = frames
                .iter()
                .map(|frame| frame["method"].clone())
                .collect::<Vec<_>>();
            assert_eq!(&methods[..3], &["connect", "agents.list", "config.get"]);
            let chat_frames = frames
                .into_iter()
                .filter(|frame| frame["method"] == "chat.send")
                .collect::<Vec<_>>();
            json!({
                "case": case,
                "driverWaitObserved": true,
                "initialGeneration": generation,
                "currentGeneration": current_generation,
                "methods": methods,
                "chatFrames": chat_frames,
                "sendSucceeded": response.is_ok(),
                "sendError": response.err(),
            })
        }

        let (completed, result) = std::sync::mpsc::channel();
        let app = tauri::Builder::default()
            .any_thread()
            .setup(move |app| {
                tauri::WindowBuilder::new(app, QUICKCHAT_LABEL)
                    .visible(false)
                    .build()?;
                let handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    let outcome = std::panic::AssertUnwindSafe(async {
                        tokio::time::timeout(Duration::from_secs(20), async {
                            let mut cases = Vec::new();
                            for case in ["unchanged", "replacement", "roundtrip"] {
                                cases.push(run_case(&handle, case).await);
                            }
                            cases
                        })
                        .await
                        .expect("bounded native driver fixture")
                    })
                    .catch_unwind()
                    .await;
                    let _ = completed.send(outcome);
                    handle.exit(0);
                });
                Ok(())
            })
            .build(tauri::generate_context!())
            .expect("build native driver fixture");
        assert_eq!(app.run_return(|_, _| {}), 0);
        let cases = result
            .recv_timeout(Duration::from_secs(1))
            .expect("native driver fixture result")
            .unwrap_or_else(|panic| std::panic::resume_unwind(panic));
        for case in &cases {
            println!("C01 {}", serde_json::to_string(case).unwrap());
        }
        assert_eq!(cases[0]["chatFrames"].as_array().unwrap().len(), 1);
        assert_eq!(cases[0]["sendSucceeded"], true, "unchanged route control");
        for case in &cases[1..] {
            assert!(
                case["chatFrames"].as_array().unwrap().is_empty(),
                "chat.send crossed route replacement after the driver wait: {case}"
            );
            assert_eq!(case["sendSucceeded"], false);
        }
    }

    #[cfg(unix)]
    mod dashboard_handoff {
        use super::*;
        use crate::{cli::OpenClawCli, gateway, NavigationState};
        use std::ffi::OsString;
        use std::fs;
        use std::os::unix::fs::PermissionsExt;
        use std::path::PathBuf;
        use std::sync::MutexGuard;

        static CLI_ENV: Mutex<()> = Mutex::new(());

        struct CliFixture {
            directory: PathBuf,
            previous_cli: Option<OsString>,
            _environment: MutexGuard<'static, ()>,
        }

        impl CliFixture {
            fn new() -> Self {
                let environment = CLI_ENV.lock().unwrap_or_else(|error| error.into_inner());
                let directory = std::env::temp_dir()
                    .join(format!("openclaw-dashboard-handoff-{}", Uuid::new_v4()));
                fs::create_dir(&directory).expect("create CLI fixture");
                let executable = directory.join("openclaw");
                fs::write(
                    &executable,
                    r#"#!/bin/sh
case "$*" in
  --version) echo '0.0.0-test' ;;
  'gateway status --json')
    if test -f "$(dirname "$0")/stopped"; then
      echo '{"service":{"loaded":true,"runtime":{"status":"stopped"}},"rpc":{"ok":false}}'
    else
      echo '{"service":{"loaded":true,"runtime":{"status":"running"}},"rpc":{"ok":true}}'
    fi ;;
  'gateway stop --json --force') touch "$(dirname "$0")/stopped"; echo '{"ok":true}' ;;
  'gateway start --json'|'gateway restart --json') rm -f "$(dirname "$0")/stopped"; echo '{"ok":true}' ;;
  'dashboard --json --no-open') cat "$(dirname "$0")/dashboard.json" ;;
  *) echo 'Unexpected CLI invocation' >&2; exit 1 ;;
esac
"#,
                )
                .expect("write CLI fixture");
                fs::set_permissions(&executable, fs::Permissions::from_mode(0o700))
                    .expect("make CLI fixture executable");
                let previous_cli = std::env::var_os("OPENCLAW_DESKTOP_CLI");
                std::env::set_var("OPENCLAW_DESKTOP_CLI", executable);
                Self {
                    directory,
                    previous_cli,
                    _environment: environment,
                }
            }

            fn ready(&self, response: Value) -> Result<gateway::ReadyGateway, String> {
                fs::write(self.directory.join("dashboard.json"), response.to_string())
                    .expect("write dashboard response");
                let cli = OpenClawCli::discover().expect("discover fixture CLI");
                gateway::dashboard(&cli, gateway::status(&cli)?)
            }
        }

        impl Drop for CliFixture {
            fn drop(&mut self) {
                match self.previous_cli.as_ref() {
                    Some(value) => std::env::set_var("OPENCLAW_DESKTOP_CLI", value),
                    None => std::env::remove_var("OPENCLAW_DESKTOP_CLI"),
                }
                let _ = fs::remove_dir_all(&self.directory);
            }
        }

        #[cfg(target_os = "linux")]
        pub(super) fn local_ws_config(ws_url: &str) -> GatewayWsConfig {
            CliFixture::new()
                .ready(json!({
                    "ok": true,
                    "url": "http://127.0.0.1:18789/#token=fixture-token",
                    "browserUrl": "http://127.0.0.1:18789/#bootstrapToken=fixture-grant",
                    "wsUrl": ws_url,
                }))
                .expect("local Gateway handoff")
                .gateway_ws
        }

        #[test]
        fn gateway_actions_supply_stop_consent_without_forcing_restart() {
            let _fixture = CliFixture::new();
            let cli = OpenClawCli::discover().expect("discover fixture CLI");
            for action in [
                gateway::GatewayAction::Stop,
                gateway::GatewayAction::Start,
                gateway::GatewayAction::Restart,
                gateway::GatewayAction::Stop,
            ] {
                let snapshot = gateway::act(&cli, action).expect("CLI accepts desktop action");
                let running = !matches!(action, gateway::GatewayAction::Stop);
                assert_eq!(snapshot.running, running);
                assert_eq!(snapshot.reachable, running);
            }
        }

        #[test]
        fn browser_pairing_is_separate_from_native_auth_and_survives_first_run_routing() {
            let fixture = CliFixture::new();
            let browser_url = "https://127.0.0.1:18789/control/?keep=yes#bootstrapToken=fixture%2Bbrowser%2Fgrant%3D&bootstrapProfile=owner";
            let ws_url = "wss://127.0.0.1:18789/control";
            for (mode, fragment, token, password) in [
                ("password", "", None, Some("fixture-password")),
                (
                    "token",
                    "#token=fixture%2Bshared%2Ftoken%3D",
                    Some("fixture+shared/token="),
                    None,
                ),
                // The CLI withholds SecretRef-backed shared credentials from JSON.
                ("SecretRef", "", None, None),
            ] {
                let ready = fixture
                    .ready(json!({
                        "ok": true,
                        "url": format!("https://127.0.0.1:18789/control/{fragment}"),
                        "browserUrl": browser_url,
                        "wsUrl": ws_url,
                        "gatewayPassword": password,
                        "tlsFingerprint": "ab".repeat(32),
                    }))
                    .unwrap_or_else(|error| panic!("{mode}: {error}"));

                assert!(ready.snapshot.reachable, "{mode}");
                assert_eq!(ready.gateway_ws.ws_url, ws_url, "{mode}");
                assert_eq!(ready.gateway_ws.token.as_deref(), token, "{mode}");
                assert_eq!(ready.gateway_ws.password.as_deref(), password, "{mode}");
                assert_eq!(
                    ready.gateway_ws.tls_fingerprint,
                    Some("ab".repeat(32)),
                    "{mode}"
                );
                assert_eq!(
                    ready.dashboard_url, browser_url,
                    "{mode}: browser pairing URL"
                );

                let mut navigation = NavigationState::default();
                navigation.mark_onboarding_pending();
                let first_run = navigation
                    .prepare_dashboard_url(&ready.dashboard_url)
                    .expect("first-run dashboard");
                assert_eq!(first_run.path(), "/control/settings/model-setup", "{mode}");
                assert_eq!(
                    first_run.query(),
                    Some("keep=yes&firstRun=explicit"),
                    "{mode}"
                );
                assert_eq!(
                    first_run.fragment(),
                    Some("bootstrapToken=fixture%2Bbrowser%2Fgrant%3D&bootstrapProfile=owner"),
                    "{mode}"
                );
            }
        }

        #[test]
        fn missing_browser_handoff_requires_an_integration_upgrade() {
            let fixture = CliFixture::new();
            let result = fixture.ready(json!({
                "ok": true,
                "url": "http://127.0.0.1:18789/#token=fixture-shared-token",
                "wsUrl": "ws://127.0.0.1:18789",
            }));
            let error = result
                .err()
                .expect("legacy shared URL cannot pair the browser");
            assert!(error.contains("desktop dashboard integration"), "{error}");
            assert!(error.contains("Beta or Development"), "{error}");
        }
    }

    #[test]
    fn sleep_cycle_runs_driver_without_quick_chat() {
        let client = GatewayClient::new();
        let sleep_active =
            |client: &GatewayClient| client.inner.sleep_cycle_depth.load(Ordering::SeqCst) > 0;
        assert!(!driver_should_run(false, false));
        assert!(driver_should_run(true, false));
        client.begin_sleep_cycle();
        assert!(driver_should_run(false, sleep_active(&client)));
        client.end_sleep_cycle();
        assert!(!driver_should_run(false, sleep_active(&client)));
    }

    #[test]
    fn late_wake_end_does_not_park_a_newer_sleep_cycle() {
        let client = GatewayClient::new();
        let sleep_active =
            |client: &GatewayClient| client.inner.sleep_cycle_depth.load(Ordering::SeqCst) > 0;
        client.begin_sleep_cycle(); // cycle 1 sleeps
        client.begin_sleep_cycle(); // cycle 2 sleeps before cycle 1's wake task ends
        client.end_sleep_cycle(); // cycle 1's wake ends late
        assert!(driver_should_run(false, sleep_active(&client)));
        client.end_sleep_cycle();
        assert!(!driver_should_run(false, sleep_active(&client)));
        // An unbalanced extra end saturates at zero instead of wrapping.
        client.end_sleep_cycle();
        assert!(!driver_should_run(false, sleep_active(&client)));
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn desktop_requests_never_retarget_across_gateway_generations() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = accept_test_session(stream).await;
            // Only the final request may cross the transport. A stale queued prompt
            // would become this first frame and fail the independent wire assertion.
            let frame: Value =
                serde_json::from_str(socket.next().await.unwrap().unwrap().to_text().unwrap())
                    .unwrap();
            assert_eq!(frame["method"], "chat.send");
            assert_eq!(frame["params"]["message"], "current route");
            assert_eq!(frame["params"]["deliver"], false);
            socket.send(Message::Text(json!({"type":"res","id":frame["id"],"ok":true,"payload":{"status":"started","runId":"fixture-run"}}).to_string().into())).await.unwrap();
        });
        let socket = connect_test_session(&format!("ws://{address}")).await;
        let client = GatewayClient::new();
        let config = |ownership| {
            GatewayWsConfig::new(format!("ws://{address}"), None, None, None, ownership)
        };
        let old = client.replace_configuration(Some(config(GatewayOwnership::Local)));
        let current = client.replace_configuration(Some(config(GatewayOwnership::Remote)));
        for (token, connection) in [(old, current), (current, old)] {
            let result = perform_request(
                &client,
                connection,
                &socket,
                GatewayRequest::Desktop {
                    generation: token,
                    method: DesktopMethod::Send,
                    params: json!({"message":"stale route"}),
                },
                None,
            )
            .await;
            let error = result.err().expect("stale route must fail before enqueue");
            assert!(!error.disconnect);
            assert!(error.message.contains("owner changed"));
        }
        let cleared = client.replace_configuration(None);
        assert!(perform_request(
            &client,
            cleared,
            &socket,
            GatewayRequest::Desktop {
                generation: cleared,
                method: DesktopMethod::Send,
                params: json!({"message":"cleared route"}),
            },
            None,
        )
        .await
        .is_err());
        let current = client.replace_configuration(Some(config(GatewayOwnership::Remote)));
        let value = perform_request(
            &client,
            current,
            &socket,
            GatewayRequest::Desktop {
                generation: current,
                method: DesktopMethod::Send,
                params: json!({"message":"current route","deliver":false}),
            },
            None,
        )
        .await
        .unwrap_or_else(|error| panic!("{}", error.message));
        assert_eq!(value["runId"], "fixture-run");
        server.await.unwrap();
    }

    #[tokio::test]
    async fn malformed_success_payloads_require_reconnection() {
        fn completion<T: DeserializeOwned + Send + 'static>(
            method: &'static str,
        ) -> RequestCompletion {
            let (reply, _) = oneshot::channel();
            complete_request::<T>(method, reply)
        }

        let client = GatewayClient::new();
        client.replace_configuration(Some(GatewayWsConfig::new(
            "ws://127.0.0.1:18789".into(),
            None,
            None,
            None,
            GatewayOwnership::Local,
        )));
        #[cfg(target_os = "linux")]
        let route = client.sleep_route().expect("local sleep route");
        let generation = client.inner.config_generation.load(Ordering::SeqCst);
        let requests = [
            (
                "agents.list",
                GatewayRequest::AgentsList,
                completion::<AgentsListResult>("agents.list"),
            ),
            (
                "chat.send",
                GatewayRequest::ChatSend {
                    params: ChatSendParams {
                        session_key: "agent:main:main".into(),
                        agent_id: None,
                        message: "hello".into(),
                        idempotency_key: "fixture-request".into(),
                    },
                    generation: GatewayGeneration(generation),
                },
                completion::<QuickChatAck>("chat.send"),
            ),
            (
                "plugin.surface.refresh",
                GatewayRequest::RefreshCanvasSurface {
                    observed_url: "http://127.0.0.1:18789/__openclaw__/canvas/fixture".into(),
                    generation: GatewayGeneration(generation),
                },
                completion::<PluginSurfaceRefreshResponse>("plugin.surface.refresh"),
            ),
            #[cfg(target_os = "linux")]
            (
                "gateway.suspend.prepare",
                GatewayRequest::SuspendPrepare {
                    request_id: "fixture-sleep".into(),
                    route: route.clone(),
                },
                completion::<SuspendPrepareResponse>("gateway.suspend.prepare"),
            ),
            #[cfg(target_os = "linux")]
            (
                "gateway.suspend.resume",
                GatewayRequest::SuspendResume {
                    suspension_id: "fixture-sleep".into(),
                    route: route.clone(),
                },
                completion::<SuspendResumeResponse>("gateway.suspend.resume"),
            ),
        ];
        for (method, request, complete) in requests {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
                .await
                .expect("bind websocket fixture");
            let address = listener.local_addr().expect("fixture address");
            let server = tokio::spawn(async move {
                let (stream, _) = listener.accept().await.expect("accept fixture");
                let mut socket = accept_test_session(stream).await;
                let message = socket.next().await.unwrap().unwrap();
                let frame: Value = serde_json::from_str(message.to_text().unwrap()).unwrap();
                assert_eq!(frame["method"], method);
                socket
                    .send(Message::Text(
                        json!({
                            "type": "res", "id": frame["id"], "ok": true, "payload": 7,
                        })
                        .to_string()
                        .into(),
                    ))
                    .await
                    .expect("send malformed payload");
            });
            let socket = connect_test_session(&format!("ws://{address}")).await;
            let result = perform_request(&client, generation, &socket, request, None).await;
            let failure = complete(result).expect("typed response must reject a number");
            assert!(failure.disconnect, "{method} must recycle the socket");
            assert!(failure
                .message
                .starts_with(&format!("Invalid {method} response:")));
            server.await.expect("fixture task");
        }
    }

    #[tokio::test]
    async fn budgeted_driver_request_releases_the_serial_queue() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind websocket fixture");
        let address = listener.local_addr().expect("fixture address");
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.expect("accept websocket fixture");
            let mut socket = accept_test_session(stream).await;
            let _request = socket.next().await.expect("request frame");
            std::future::pending::<()>().await;
        });
        let socket = connect_test_session(&format!("ws://{address}")).await;
        let (commands, mut receiver) = mpsc::channel(2);
        let (reply, response) = oneshot::channel();
        commands
            .send(DriverCommand::Request {
                request: GatewayRequest::AgentsList,
                budget: Some(SUSPEND_REQUEST_TIMEOUT),
                complete: complete_request::<AgentsListResult>("agents.list", reply),
            })
            .await
            .expect("queue budgeted request");
        commands
            .send(DriverCommand::Reconfigure)
            .await
            .expect("queue reconnect");

        let started = Instant::now();
        let command = receiver.recv().await.expect("budgeted request");
        let DriverCommand::Request {
            request,
            budget,
            complete,
        } = command
        else {
            panic!("expected request command");
        };
        let failure =
            match perform_request(&GatewayClient::new(), 0, &socket, request, budget).await {
                Ok(_) => panic!("hung request should time out"),
                Err(failure) => failure,
            };
        let elapsed = started.elapsed();
        assert!(failure.disconnect, "timeout must recycle the socket");
        let _ = complete(Err(failure));

        assert!(matches!(
            tokio::time::timeout(Duration::from_millis(250), receiver.recv())
                .await
                .expect("serial queue remained blocked"),
            Some(DriverCommand::Reconfigure)
        ));
        assert!(
            elapsed >= Duration::from_millis(2_750),
            "elapsed: {elapsed:?}"
        );
        assert!(elapsed < Duration::from_secs(4), "elapsed: {elapsed:?}");
        let reply = response.await.expect("driver reply");
        match reply {
            Ok(_) => panic!("expected timeout reply"),
            Err(error) => assert!(error.contains("agents.list request timed out")),
        }
        server.abort();
    }

    #[cfg(target_os = "linux")]
    mod sleep_route_ownership {
        use super::*;
        use crate::gateway_sleep::GatewaySleepCycleController;

        fn remote_config(transport: &str, url: &str) -> GatewayWsConfig {
            let request = crate::remote_gateway::RemoteGatewayRequest {
                transport: transport.into(),
                url: Some(url.into()),
                ssh_target: (transport == "ssh").then(|| "operator@gateway.example".into()),
                token: None,
                password: None,
                remote_port: None,
                tls_fingerprint: None,
            };
            crate::remote_ws_config(&request, &Url::parse(url).expect("Gateway URL"))
                .expect("remote config")
        }

        struct SleepSocketFixture {
            client: GatewayClient,
            generation: u64,
            socket: SharedGatewaySession,
            receiver: mpsc::Receiver<DriverCommand>,
            server: tokio::task::JoinHandle<Vec<Value>>,
            fail_resume: Arc<AtomicBool>,
        }

        impl SleepSocketFixture {
            async fn new(config: impl FnOnce(&str) -> GatewayWsConfig) -> Self {
                let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
                    .await
                    .expect("bind sleep socket");
                let url = format!("ws://{}", listener.local_addr().unwrap());
                let client = GatewayClient::new();
                let generation = client.replace_configuration(Some(config(&url)));
                let (commands, receiver) = mpsc::channel(16);
                *client.inner.commands.lock().unwrap() = Some(commands);
                client
                    .inner
                    .connection_state
                    .store(GatewayConnectionState::Up as u64, Ordering::SeqCst);
                let fail_resume = Arc::new(AtomicBool::new(false));
                let server_fail_resume = fail_resume.clone();
                let server = tokio::spawn(async move {
                    let (stream, _) = listener.accept().await.unwrap();
                    let mut socket = accept_test_session(stream).await;
                    let mut frames = Vec::new();
                    while let Some(Ok(Message::Text(text))) = socket.next().await {
                        let frame: Value = serde_json::from_str(&text).unwrap();
                        let payload = match frame["method"].as_str().unwrap() {
                            "gateway.suspend.prepare" => json!({
                                "status": "ready", "suspensionId": "fixture-suspension",
                            }),
                            "gateway.suspend.resume" => json!({ "resumed": true }),
                            method => panic!("unexpected sleep RPC: {method}"),
                        };
                        let response = if frame["method"] == "gateway.suspend.resume"
                            && server_fail_resume.swap(false, Ordering::SeqCst)
                        {
                            json!({
                                "type": "res", "id": frame["id"], "ok": false,
                                "error": { "message": "fixture resume failure" },
                            })
                        } else {
                            json!({
                                "type": "res", "id": frame["id"], "ok": true, "payload": payload,
                            })
                        };
                        socket
                            .send(Message::Text(response.to_string().into()))
                            .await
                            .unwrap();
                        frames.push(frame);
                    }
                    frames
                });
                let socket = connect_test_session(&url).await;
                Self {
                    client,
                    generation,
                    socket,
                    receiver,
                    server,
                    fail_resume,
                }
            }

            async fn dispatch(&mut self, command: DriverCommand) {
                let DriverCommand::Request {
                    request,
                    budget,
                    complete,
                } = command
                else {
                    panic!("expected sleep request");
                };
                let result =
                    perform_request(&self.client, self.generation, &self.socket, request, budget)
                        .await;
                let _ = complete(result);
            }

            async fn next_request(&mut self) -> DriverCommand {
                tokio::time::timeout(Duration::from_secs(1), self.receiver.recv())
                    .await
                    .expect("queued sleep request")
                    .expect("open driver queue")
            }

            async fn drive<T>(&mut self, future: impl std::future::Future<Output = T>) -> T {
                tokio::pin!(future);
                loop {
                    tokio::select! {
                        result = &mut future => return result,
                        command = self.receiver.recv() => {
                            self.dispatch(command.expect("driver command")).await;
                        }
                    }
                }
            }

            fn switch_route(client: &GatewayClient, replacement: &str) {
                let url = client
                    .inner
                    .config
                    .lock()
                    .unwrap()
                    .config
                    .as_ref()
                    .unwrap()
                    .ws_url
                    .clone();
                match replacement {
                    "remote" => {
                        client.replace_configuration(Some(remote_config("ssh", &url)));
                    }
                    "local" => {
                        client.replace_configuration(Some(dashboard_handoff::local_ws_config(
                            &format!("{url}/replacement"),
                        )));
                    }
                    "roundtrip" => {
                        client.replace_configuration(Some(remote_config("direct", &url)));
                        client
                            .replace_configuration(Some(dashboard_handoff::local_ws_config(&url)));
                    }
                    _ => panic!("unknown replacement"),
                }
            }

            async fn finish(self) -> Vec<Value> {
                drop(self.socket);
                tokio::time::timeout(Duration::from_secs(1), self.server)
                    .await
                    .expect("socket fixture stopped")
                    .expect("socket fixture")
            }
        }

        fn controller(
            client: &GatewayClient,
            retry_delay: impl Fn(Duration) -> std::future::Ready<()> + Send + Sync + 'static,
        ) -> GatewaySleepCycleController {
            let current = client.clone();
            let prepare = client.clone();
            let resume = client.clone();
            GatewaySleepCycleController::new(
                "fixture-sleep".into(),
                move || current.sleep_route(),
                move |id, route| {
                    let client = prepare.clone();
                    async move { client.suspend_prepare(id, route).await }
                },
                move |id, route| {
                    let client = resume.clone();
                    async move { client.suspend_resume(id, route).await.map(|_| ()) }
                },
                || async {},
                retry_delay,
                |_| {},
            )
        }

        async fn sleep_request(
            client: &GatewayClient,
            route: GatewaySleepRoute,
            resume: bool,
        ) -> Result<(), String> {
            if resume {
                client
                    .suspend_resume("fixture-suspension".into(), route)
                    .await
                    .map(|_| ())
            } else {
                client
                    .suspend_prepare("fixture-sleep".into(), route)
                    .await
                    .map(|_| ())
            }
        }

        #[tokio::test]
        async fn producer_ownership_controls_observable_sleep_rpcs() {
            for mode in [
                "local",
                "direct-remote",
                "direct-loopback",
                "ssh-loopback",
                "local-nonloopback",
            ] {
                let mut fixture = SleepSocketFixture::new(|url| match mode {
                    "local" => dashboard_handoff::local_ws_config(url),
                    "direct-remote" => remote_config("direct", "wss://gateway.example"),
                    "direct-loopback" => remote_config("direct", url),
                    "ssh-loopback" => remote_config("ssh", url),
                    "local-nonloopback" => {
                        dashboard_handoff::local_ws_config("wss://gateway.example")
                    }
                    _ => unreachable!(),
                })
                .await;
                let controller = controller(&fixture.client, |_| std::future::ready(()));
                let cycle = async {
                    controller.will_sleep().await;
                    controller.did_wake().await;
                };
                fixture.drive(cycle).await;
                let frames = fixture.finish().await;
                let methods: Vec<_> = frames
                    .iter()
                    .map(|frame| frame["method"].as_str().unwrap())
                    .collect();
                if mode == "local" {
                    assert_eq!(
                        methods,
                        ["gateway.suspend.prepare", "gateway.suspend.resume"]
                    );
                    assert_eq!(frames[0]["params"], json!({ "requestId": "fixture-sleep" }));
                    assert_eq!(
                        frames[1]["params"],
                        json!({ "suspensionId": "fixture-suspension" })
                    );
                } else {
                    assert!(frames.is_empty(), "{mode} sent {frames:?}");
                }
            }
        }

        #[tokio::test]
        async fn route_switch_while_waiting_never_sends_sleep_rpcs() {
            for resume in [false, true] {
                for replacement in ["remote", "local", "roundtrip"] {
                    let mut fixture =
                        SleepSocketFixture::new(dashboard_handoff::local_ws_config).await;
                    let client = fixture.client.clone();
                    let route = client.sleep_route().unwrap();
                    client
                        .inner
                        .connection_state
                        .store(GatewayConnectionState::Down as u64, Ordering::SeqCst);
                    let mut request = Box::pin(sleep_request(&client, route, resume));
                    assert!(futures_util::poll!(&mut request).is_pending());
                    SleepSocketFixture::switch_route(&client, replacement);
                    client
                        .inner
                        .connection_state
                        .store(GatewayConnectionState::Up as u64, Ordering::SeqCst);
                    let result = fixture.drive(request).await;
                    let frames = fixture.finish().await;
                    assert!(
                        frames.is_empty(),
                        "{replacement}, resume={resume}: {frames:?}"
                    );
                    assert!(result.unwrap_err().contains("route changed"));
                }
            }
        }

        #[tokio::test]
        async fn queued_sleep_commands_revalidate_current_route() {
            for resume in [false, true] {
                for replacement in ["remote", "local", "roundtrip"] {
                    let mut fixture =
                        SleepSocketFixture::new(dashboard_handoff::local_ws_config).await;
                    let client = fixture.client.clone();
                    let route = client.sleep_route().unwrap();
                    let mut request = Box::pin(sleep_request(&client, route, resume));
                    assert!(futures_util::poll!(&mut request).is_pending());
                    let command = fixture.next_request().await;
                    SleepSocketFixture::switch_route(&client, replacement);
                    fixture.dispatch(command).await;
                    assert!(request.await.unwrap_err().contains("route changed"));
                    assert!(
                        fixture.finish().await.is_empty(),
                        "{replacement}, resume={resume}"
                    );
                }
            }
        }

        #[tokio::test]
        async fn sleep_commands_cannot_use_previous_route_socket() {
            for resume in [false, true] {
                let mut fixture = SleepSocketFixture::new(dashboard_handoff::local_ws_config).await;
                SleepSocketFixture::switch_route(&fixture.client, "roundtrip");
                let client = fixture.client.clone();
                let route = client.sleep_route().unwrap();
                assert_eq!(client.connection_state(), GatewayConnectionState::Down);
                assert_ne!(route.generation, fixture.generation);
                // Model the current route Up while dispatch retains the previous socket.
                client
                    .inner
                    .connection_state
                    .store(GatewayConnectionState::Up as u64, Ordering::SeqCst);
                let mut request = Box::pin(sleep_request(&client, route, resume));
                assert!(futures_util::poll!(&mut request).is_pending());
                let command = fixture.next_request().await;
                fixture.dispatch(command).await;
                assert!(request.await.unwrap_err().contains("route changed"));
                assert!(fixture.finish().await.is_empty());
            }
        }

        #[tokio::test]
        async fn prepared_lease_never_resumes_on_a_replacement_route() {
            for replacement in ["remote", "local", "roundtrip"] {
                for late in [false, true] {
                    let mut fixture =
                        SleepSocketFixture::new(dashboard_handoff::local_ws_config).await;
                    let controller = controller(&fixture.client, |_| std::future::ready(()));
                    let mut sleeping = Box::pin(controller.will_sleep());
                    assert!(futures_util::poll!(&mut sleeping).is_pending());
                    let command = fixture.next_request().await;
                    fixture.dispatch(command).await;
                    if late {
                        controller.did_wake().await;
                        SleepSocketFixture::switch_route(&fixture.client, replacement);
                        fixture.drive(sleeping).await;
                    } else {
                        sleeping.await;
                        SleepSocketFixture::switch_route(&fixture.client, replacement);
                    }
                    fixture.drive(controller.did_wake()).await;
                    let frames = fixture.finish().await;
                    assert_eq!(frames.len(), 1, "{replacement}, late={late}: {frames:?}");
                    assert_eq!(frames[0]["method"], "gateway.suspend.prepare");
                }
            }
        }

        #[tokio::test]
        async fn resume_retry_never_crosses_route_ownership() {
            for replacement in ["unchanged", "remote", "local", "roundtrip"] {
                let mut fixture = SleepSocketFixture::new(dashboard_handoff::local_ws_config).await;
                let client = fixture.client.clone();
                let controller = controller(&fixture.client, move |_| {
                    if replacement != "unchanged" {
                        SleepSocketFixture::switch_route(&client, replacement);
                    }
                    std::future::ready(())
                });
                fixture.drive(controller.will_sleep()).await;
                fixture.fail_resume.store(true, Ordering::SeqCst);
                fixture.drive(controller.did_wake()).await;
                let frames = fixture.finish().await;
                let expected = if replacement == "unchanged" { 3 } else { 2 };
                assert_eq!(frames.len(), expected, "{replacement}: {frames:?}");
                assert_eq!(frames[0]["method"], "gateway.suspend.prepare");
                for frame in &frames[1..] {
                    assert_eq!(frame["method"], "gateway.suspend.resume");
                    assert_eq!(
                        frame["params"],
                        json!({ "suspensionId": "fixture-suspension" })
                    );
                }
            }
        }
    }

    #[test]
    fn routing_matches_macos_quick_chat_contract() {
        assert_eq!(
            routing_target("global", "work", "main"),
            ChatRoutingTarget {
                session_key: "global".to_string(),
                agent_id: Some("work".to_string()),
            }
        );
        assert_eq!(
            routing_target("per-sender", "work", "main"),
            ChatRoutingTarget {
                session_key: "agent:work:main".to_string(),
                agent_id: None,
            }
        );
        assert_eq!(
            serde_json::to_value(routing_target("global", "work", "main"))
                .expect("serialized routing target"),
            json!({ "sessionKey": "global", "agentId": "work" })
        );
    }

    #[test]
    fn agents_list_result_uses_gateway_routing_and_render_fields() {
        let result = serde_json::from_value::<AgentsListResult>(json!({
            "defaultId": "main",
            "mainKey": "main",
            "scope": "per-sender",
            "agents": [{
                "id": "main",
                "name": "Main",
                "identity": {
                    "name": "Molty",
                    "emoji": "🦞",
                    "avatarUrl": "data:image/png;base64,AA=="
                }
            }]
        }))
        .expect("agents.list result");

        assert_eq!(result.default_id, "main");
        assert_eq!(result.main_key, "main");
        assert_eq!(result.scope, "per-sender");
        assert_eq!(
            result.agents[0]
                .identity
                .as_ref()
                .and_then(|identity| identity.avatar_url.as_deref()),
            Some("data:image/png;base64,AA==")
        );
    }

    #[test]
    fn chat_ack_acceptance_is_explicit() {
        for status in ["ok", "started", "in_flight"] {
            assert!(classify_chat_ack(&ChatSendAck {
                run_id: "run-1".to_string(),
                status: status.to_string(),
                error: None,
                message: None,
            })
            .is_ok());
        }
        for status in ["error", "timeout", "queued"] {
            assert!(classify_chat_ack(&ChatSendAck {
                run_id: "run-1".to_string(),
                status: status.to_string(),
                error: Some(json!({ "message": "not accepted" })),
                message: None,
            })
            .is_err());
        }
    }

    #[test]
    fn tls_failures_have_a_distinct_connectivity_state() {
        let failure =
            RequestFailure::from_shared(SharedClientError::Tls("fixture TLS failure".to_string()))
                .classify_connect(&GatewayAuth::None);
        assert_eq!(
            failure.connect_state,
            Some(GatewayConnectionState::TlsFailure)
        );
        assert_eq!(
            GatewayConnectionState::TlsFailure.event_name(),
            "tls-failure"
        );
    }

    #[test]
    fn connect_params_match_gateway_schema() {
        let directory = std::env::temp_dir().join(format!(
            "openclaw-linux-connect-frame-test-{}",
            Uuid::new_v4()
        ));
        let store = GatewayDeviceIdentityStore::load_or_create(directory.join("identity.json"))
            .expect("device identity");
        let params = connect_params(
            &store.identity(),
            &GatewayAuth::SharedToken("secret".to_string()),
            "fixture-nonce",
            1_800_000_000_000,
            true,
        )
        .expect("connect params");
        assert_eq!(params["minProtocol"], MIN_CLIENT_PROTOCOL_VERSION);
        assert_eq!(params["maxProtocol"], PROTOCOL_VERSION);
        assert_eq!(
            params["caps"],
            json!([
                AGENT_KIND_CLIENT_CAPABILITY,
                "health-summary",
                INLINE_WIDGETS_CLIENT_CAPABILITY
            ])
        );
        assert_eq!(params["client"]["id"], CLIENT_ID);
        assert_eq!(params["client"]["deviceFamily"], CLIENT_DEVICE_FAMILY);
        assert_eq!(params["auth"], json!({ "token": "secret" }));
        assert_eq!(params["device"]["nonce"], "fixture-nonce");
        assert_eq!(params["device"]["signedAt"], 1_800_000_000_000_u64);
        assert_eq!(
            params["device"]["id"].as_str().expect("device id").len(),
            64
        );
        assert!(params["device"]["publicKey"]
            .as_str()
            .is_some_and(|value| !value.contains('=')));
        assert!(params["device"]["signature"]
            .as_str()
            .is_some_and(|value| !value.contains('=')));

        let pinned_params = connect_params(
            &store.identity(),
            &GatewayAuth::SharedToken("secret".to_string()),
            "fixture-nonce",
            1_800_000_000_000,
            false,
        )
        .expect("pinned connect params");
        // Pinning only withdraws inline widgets; other capabilities are unconditional.
        assert_eq!(
            pinned_params["caps"],
            json!([AGENT_KIND_CLIENT_CAPABILITY, "health-summary"])
        );
        std::fs::remove_dir_all(directory).expect("remove connect fixture");
    }

    #[test]
    fn operator_hello_rejects_the_previous_node_only_protocol() {
        let hello = validate_hello(json!({
            "type": "hello-ok",
            "protocol": PROTOCOL_VERSION - 1,
            "features": { "methods": ["agents.list", "chat.send"] },
            "auth": {}
        }));
        assert!(
            matches!(hello, Err(message) if message == "Gateway negotiated an unsupported protocol.")
        );
    }

    #[test]
    fn hello_tick_policy_sets_two_interval_watchdog() {
        let hello = validate_hello(json!({
            "type": "hello-ok",
            "protocol": PROTOCOL_VERSION,
            "features": { "methods": ["agents.list", "chat.send"] },
            "auth": { "deviceToken": "test-device-token" },
            "policy": { "tickIntervalMs": 1_250 },
            "pluginSurfaceUrls": {
                "canvas": "https://gateway.example/__openclaw__/cap/fixture-capability"
            }
        }))
        .expect("valid hello");

        assert_eq!(hello.device_token.as_deref(), Some("test-device-token"));
        assert_eq!(hello.tick_watch_timeout, Duration::from_millis(2_500));
        assert_eq!(
            hello.canvas_surface_url.as_deref(),
            Some("https://gateway.example/__openclaw__/cap/fixture-capability")
        );
        assert_eq!(
            gated_canvas_surface_url(hello.canvas_surface_url.clone(), true),
            hello.canvas_surface_url
        );
        assert_eq!(
            gated_canvas_surface_url(hello.canvas_surface_url, false),
            None
        );
    }

    #[test]
    fn gateway_user_accent_prefers_valid_user_preferences() {
        for (config, expected) in [
            (
                json!({ "config": { "ui": { "prefs": { "accent": "#ABC123" }, "seamColor": "#654321" } } }),
                Some("#abc123"),
            ),
            (
                json!({ "config": { "ui": { "prefs": { "accent": "invalid" }, "seamColor": "#654321" } } }),
                Some("#654321"),
            ),
            (
                json!({ "config": { "ui": { "prefs": { "accent": "abc123" }, "seamColor": "#12345" } } }),
                None,
            ),
            (
                json!({ "config": { "ui": { "prefs": { "accent": "#12345g" }, "seamColor": " #654321" } } }),
                None,
            ),
            (json!({ "config": {} }), None),
        ] {
            assert_eq!(gateway_user_accent(&config).as_deref(), expected);
        }
    }

    #[test]
    fn sleep_gateway_routes_are_loopback_only() {
        for route in [
            "ws://localhost:18789",
            "ws://127.0.0.1:18789",
            "wss://[::1]:18789",
        ] {
            assert!(
                is_loopback_ws_url(route),
                "expected loopback route: {route}"
            );
        }
        for route in [
            "ws://192.168.1.10:18789",
            "wss://gateway.example:18789",
            "https://127.0.0.1:18789",
            "not a URL",
        ] {
            assert!(!is_loopback_ws_url(route), "expected remote route: {route}");
        }
    }

    #[test]
    fn suspend_wire_results_decode_leniently() {
        let ready: SuspendPrepareResponse = serde_json::from_value(json!({
            "status": "ready",
            "suspensionId": "suspension-1",
            "expiresAtMs": 1_800_000_000_000_u64,
            "activeCount": 0,
            "blockers": []
        }))
        .expect("ready suspension response");
        assert_eq!(
            ready.into_outcome(),
            SleepPrepareOutcome::Ready {
                suspension_id: "suspension-1".into()
            }
        );

        let busy: SuspendPrepareResponse = serde_json::from_value(json!({
            "status": "busy",
            "reason": "active-work",
            "retryAfterMs": 1000,
            "activeCount": 1,
            "blockers": []
        }))
        .expect("busy suspension response");
        assert_eq!(busy.into_outcome(), SleepPrepareOutcome::Busy);

        let resumed: SuspendResumeResponse = serde_json::from_value(json!({
            "ok": true,
            "status": "running",
            "resumed": false
        }))
        .expect("resume response");
        assert!(!resumed.resumed);
    }

    #[test]
    fn gateway_state_event_carries_canvas_surface_in_camel_case() {
        let event = serde_json::to_value(GatewayStateEvent::new(
            GatewayConnectionState::Up,
            None,
            Some("https://gateway.example/__openclaw__/cap/fixture-capability".to_string()),
            Some("#abc123".to_string()),
            GatewayGeneration(7),
        ))
        .expect("serialize gateway state");

        assert_eq!(
            event["canvasSurfaceUrl"],
            "https://gateway.example/__openclaw__/cap/fixture-capability"
        );
        assert_eq!(event["accent"], "#abc123");
        assert_eq!(event["gatewayGeneration"], 7);
        assert!(event.get("canvas_surface_url").is_none());
    }

    #[test]
    fn connect_classification_separates_pairing_and_missing_credentials() {
        assert_eq!(
            classify_connect_failure(Some(PAIRING_REQUIRED_DETAIL_CODE), true),
            Some(GatewayConnectionState::PairingRequired)
        );
        assert_eq!(
            classify_connect_failure(Some(AUTH_TOKEN_MISSING_DETAIL_CODE), false),
            Some(GatewayConnectionState::CredentialRequired)
        );
        assert_eq!(
            classify_connect_failure(Some("AUTH_TOKEN_MISMATCH"), false),
            Some(GatewayConnectionState::CredentialRequired)
        );
        assert_eq!(
            classify_connect_failure(Some("AUTH_TOKEN_MISMATCH"), true),
            None
        );
        assert_eq!(
            GatewayConnectionState::CredentialRequired.event_name(),
            "credential-required"
        );

        let pairing_details = json!({ "code": PAIRING_REQUIRED_DETAIL_CODE });
        let pending =
            RequestFailure::method_with_details("pairing required", Some(&pairing_details))
                .classify_connect(&GatewayAuth::SharedToken("bootstrap".to_string()));
        assert_eq!(
            pending.connect_state,
            Some(GatewayConnectionState::PairingRequired)
        );

        let missing_details = json!({ "code": AUTH_TOKEN_MISSING_DETAIL_CODE });
        let missing_auth_failure =
            RequestFailure::method_with_details("token missing", Some(&missing_details))
                .classify_connect(&GatewayAuth::None);
        assert_eq!(
            missing_auth_failure.connect_state,
            Some(GatewayConnectionState::CredentialRequired)
        );

        let mismatch_details = json!({ "code": "AUTH_TOKEN_MISMATCH" });
        let mismatch_without_auth =
            RequestFailure::method_with_details("token mismatch", Some(&mismatch_details))
                .classify_connect(&GatewayAuth::None);
        assert_eq!(
            mismatch_without_auth.connect_state,
            Some(GatewayConnectionState::CredentialRequired)
        );
        let mismatch_with_auth =
            RequestFailure::method_with_details("token mismatch", Some(&mismatch_details))
                .classify_connect(&GatewayAuth::SharedToken("configured".to_string()));
        assert_eq!(mismatch_with_auth.connect_state, None);

        let stale_device_details = json!({ "code": AUTH_DEVICE_TOKEN_MISMATCH_DETAIL_CODE });
        let stale_device_auth = RequestFailure::method_with_details(
            "device token mismatch",
            Some(&stale_device_details),
        )
        .classify_connect(&GatewayAuth::DeviceToken("stale".to_string()));
        assert_eq!(stale_device_auth.connect_state, None);
        assert!(should_clear_stored_device_token(
            &stale_device_auth,
            &GatewayAuth::DeviceToken("stale".to_string())
        ));
    }

    #[test]
    fn missing_gateway_credentials_override_retained_device_auth() {
        for detail_code in [
            AUTH_TOKEN_MISSING_DETAIL_CODE,
            AUTH_PASSWORD_MISSING_DETAIL_CODE,
        ] {
            let details = json!({
                "code": detail_code,
                "retryable": false,
                "pauseReconnect": true
            });
            let auth = GatewayAuth::DeviceToken("retained-device-token".to_string());
            let failure = RequestFailure::method_with_details("credential missing", Some(&details))
                .classify_connect(&auth);

            assert_eq!(
                failure.connect_state,
                Some(GatewayConnectionState::CredentialRequired)
            );
            assert!(failure.connect_details.should_pause_reconnect());
            assert!(!should_clear_stored_device_token(&failure, &auth));
            let state = failure.connect_state.expect("classified state");
            let notice = connection_notice(state, &failure.connect_details, true);
            assert_eq!(
                notice.as_deref(),
                Some("Gateway requires a credential — open OpenClaw on the gateway host")
            );
            assert_eq!(
                serde_json::to_value(GatewayStateEvent::new(
                    state,
                    notice,
                    None,
                    None,
                    GatewayGeneration(1)
                ))
                .expect("serialize credential-required state"),
                json!({
                    "state": "credential-required",
                    "gatewayGeneration": 1,
                    "notice": "Gateway requires a credential — open OpenClaw on the gateway host"
                })
            );
        }
    }

    #[tokio::test]
    async fn reopening_quick_chat_resumes_only_a_paused_reconnect() {
        let client = GatewayClient::new();
        let (commands, mut receiver) = mpsc::channel(2);
        *client
            .inner
            .commands
            .lock()
            .expect("gateway command mutex poisoned") = Some(commands);

        client.resume_paused_reconnect();
        assert!(matches!(
            receiver.try_recv(),
            Err(mpsc::error::TryRecvError::Empty)
        ));

        client.inner.reconnect_paused.store(true, Ordering::SeqCst);
        client.resume_paused_reconnect();
        assert!(matches!(
            receiver.recv().await,
            Some(DriverCommand::Reconfigure)
        ));
    }

    #[test]
    fn reconnect_pause_requires_explicit_server_policy() {
        let pause_details = json!({ "pauseReconnect": true });
        let paused = RequestFailure::method_with_details("pause", Some(&pause_details));
        assert!(paused.connect_details.should_pause_reconnect());

        let terminal_details = json!({ "retryable": false });
        let terminal = RequestFailure::method_with_details("terminal", Some(&terminal_details));
        assert!(terminal.connect_details.should_pause_reconnect());

        let retry_details = json!({ "retryable": true, "pauseReconnect": false });
        let retry = RequestFailure::method_with_details("retry", Some(&retry_details));
        assert!(!retry.connect_details.should_pause_reconnect());
        assert!(!RequestFailure::transport("transport")
            .connect_details
            .should_pause_reconnect());
    }

    #[test]
    fn connection_notices_prefer_server_guidance_and_shorten_device_ids() {
        let details = ConnectErrorDetails::from_value(Some(&json!({
            "remediationHint": "Use the Nodes approval queue.",
            "deviceId": "abcdef1234567890"
        })));
        assert_eq!(
            connection_notice(GatewayConnectionState::PairingRequired, &details, true).as_deref(),
            Some("Use the Nodes approval queue. · Device abcdef12")
        );
        assert_eq!(
            connection_notice(
                GatewayConnectionState::CredentialRequired,
                &ConnectErrorDetails::default(),
                true,
            )
            .as_deref(),
            Some("Gateway requires a credential — open OpenClaw on the gateway host")
        );
        assert_eq!(
            connection_notice(
                GatewayConnectionState::Down,
                &ConnectErrorDetails::from_value(Some(&json!({
                    "remediationHint": "Replace the configured credential."
                }))),
                true,
            )
            .as_deref(),
            Some("Replace the configured credential.")
        );
    }

    #[test]
    fn chat_send_params_match_gateway_schema() {
        let params = ChatSendParams {
            session_key: "agent:work:main".to_string(),
            agent_id: None,
            message: "hello".to_string(),
            idempotency_key: "idempotency-1".to_string(),
        };
        assert_eq!(
            serde_json::to_value(params).expect("chat params"),
            json!({
                "sessionKey": "agent:work:main",
                "message": "hello",
                "idempotencyKey": "idempotency-1"
            })
        );
    }

    #[test]
    fn chat_send_result_flattens_route_and_ack_run_id() {
        let result = ChatSendResult {
            target: routing_target("global", "work", "main"),
            ack: QuickChatAck::Run(ChatSendAck {
                run_id: "run-1".to_string(),
                status: "started".to_string(),
                error: None,
                message: None,
            }),
            gateway_generation: GatewayGeneration(1),
        };
        assert_eq!(
            serde_json::to_value(result).expect("serialized chat send result"),
            json!({ "sessionKey": "global", "agentId": "work", "runId": "run-1", "status": "started", "gatewayGeneration": 1 })
        );
    }

    #[test]
    fn reconnect_delay_honors_bounded_retry_after_hints() {
        let sleeping = RequestFailure::from_shared(SharedClientError::Gateway {
            method: "connect".to_string(),
            code: "UNAVAILABLE".to_string(),
            message: "sleeping".to_string(),
            details: None,
            retryable: Some(true),
            retry_after_ms: Some(25_000),
        });
        assert_eq!(reconnect_delay(1, Some(&sleeping)), Duration::from_secs(25));

        let waking = RequestFailure::from_shared(SharedClientError::Gateway {
            method: "connect".to_string(),
            code: "UNAVAILABLE".to_string(),
            message: "starting".to_string(),
            details: None,
            retryable: Some(true),
            retry_after_ms: Some(3_000),
        });
        assert_eq!(reconnect_delay(6, Some(&waking)), Duration::from_secs(3));

        let too_long = RequestFailure::from_shared(SharedClientError::Gateway {
            method: "connect".to_string(),
            code: "UNAVAILABLE".to_string(),
            message: "capped".to_string(),
            details: None,
            retryable: Some(true),
            retry_after_ms: Some(300_000),
        });
        assert_eq!(reconnect_delay(1, Some(&too_long)), Duration::from_secs(60));

        let too_short = RequestFailure::from_shared(SharedClientError::Gateway {
            method: "connect".to_string(),
            code: "UNAVAILABLE".to_string(),
            message: "minimum".to_string(),
            details: None,
            retryable: Some(true),
            retry_after_ms: Some(50),
        });
        assert_eq!(reconnect_delay(1, Some(&too_short)), Duration::from_secs(1));

        let zero_hint = RequestFailure::from_shared(SharedClientError::Gateway {
            method: "connect".to_string(),
            code: "UNAVAILABLE".to_string(),
            message: "no delay".to_string(),
            details: None,
            retryable: Some(true),
            retry_after_ms: Some(0),
        });
        assert_eq!(reconnect_delay(3, Some(&zero_hint)), Duration::from_secs(4));

        let non_retryable = RequestFailure::from_shared(SharedClientError::Gateway {
            method: "connect".to_string(),
            code: "INVALID_REQUEST".to_string(),
            message: "not retryable".to_string(),
            details: None,
            retryable: Some(false),
            retry_after_ms: Some(25_000),
        });
        assert_eq!(
            reconnect_delay(1, Some(&non_retryable)),
            Duration::from_secs(1)
        );

        let unmarked = RequestFailure::from_shared(SharedClientError::Gateway {
            method: "connect".to_string(),
            code: "UNAVAILABLE".to_string(),
            message: "retryable omitted".to_string(),
            details: None,
            retryable: None,
            retry_after_ms: Some(25_000),
        });
        assert_eq!(reconnect_delay(1, Some(&unmarked)), Duration::from_secs(1));

        let plain = RequestFailure::transport("socket closed");
        assert_eq!(reconnect_delay(1, Some(&plain)), Duration::from_secs(1));
        assert_eq!(reconnect_delay(3, Some(&plain)), Duration::from_secs(4));
    }

    #[tokio::test]
    async fn connect_refusal_retry_after_wire_hint_paces_reconnect_delay() {
        let directory = std::env::temp_dir().join(format!(
            "openclaw-linux-retry-after-wire-{}",
            Uuid::new_v4()
        ));
        std::fs::create_dir(&directory).expect("create identity dir");
        let store = GatewayDeviceIdentityStore::load_or_create(directory.join("identity.json"))
            .expect("create identity");
        let identity = store.identity();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind gateway fixture");
        let url = format!("ws://{}", listener.local_addr().unwrap());

        let server = tokio::spawn(async move {
            // Attempt 1: send connect.challenge, then refuse connect with retryable retryAfterMs.
            let (stream1, _) = listener.accept().await.expect("accept attempt 1");
            let mut socket1 = tokio_tungstenite::accept_async(stream1)
                .await
                .expect("accept ws 1");
            socket1
                .send(Message::Text(
                    json!({
                        "type": "event",
                        "event": "connect.challenge",
                        "payload": { "nonce": "retry-after-nonce-1", "ts": 1_800_000_000_000_u64 },
                    })
                    .to_string()
                    .into(),
                ))
                .await
                .expect("send challenge 1");
            let Some(Ok(Message::Text(text1))) = socket1.next().await else {
                panic!("expected connect request frame 1");
            };
            let frame1: Value = serde_json::from_str(&text1).expect("parse connect frame 1");
            assert_eq!(frame1["method"], "connect");
            let refused_at = Instant::now();
            socket1
                .send(Message::Text(
                    json!({
                        "type": "res",
                        "id": frame1["id"],
                        "ok": false,
                        "error": {
                            "code": "UNAVAILABLE",
                            "message": "gateway starting; retry shortly",
                            "retryable": true,
                            "retryAfterMs": 3000,
                        },
                    })
                    .to_string()
                    .into(),
                ))
                .await
                .expect("send connect refusal");
            drop(socket1);

            // Attempt 2: accept reconnect, measure real elapsed interval, and complete hello-ok.
            let (stream2, _) = listener.accept().await.expect("accept attempt 2");
            let elapsed = refused_at.elapsed();
            let mut socket2 = tokio_tungstenite::accept_async(stream2)
                .await
                .expect("accept ws 2");
            socket2
                .send(Message::Text(
                    json!({
                        "type": "event",
                        "event": "connect.challenge",
                        "payload": { "nonce": "retry-after-nonce-2", "ts": 1_800_000_003_000_u64 },
                    })
                    .to_string()
                    .into(),
                ))
                .await
                .expect("send challenge 2");
            let Some(Ok(Message::Text(text2))) = socket2.next().await else {
                panic!("expected connect request frame 2");
            };
            let frame2: Value = serde_json::from_str(&text2).expect("parse connect frame 2");
            assert_eq!(frame2["method"], "connect");
            socket2
                .send(Message::Text(
                    json!({
                        "type": "res",
                        "id": frame2["id"],
                        "ok": true,
                        "payload": {
                            "type": "hello-ok",
                            "protocol": PROTOCOL_VERSION,
                            "features": { "methods": ["agents.list"] },
                            "auth": {},
                            "policy": { "tickIntervalMs": 30_000 },
                        },
                    })
                    .to_string()
                    .into(),
                ))
                .await
                .expect("send hello-ok");
            elapsed
        });

        let make_config = || {
            SharedGatewayClientConfig::new(&url)
                .expect("shared config")
                .connect_timeout(CONNECT_TIMEOUT)
                .challenge_timeout(HANDSHAKE_TIMEOUT)
                .request_timeout(REQUEST_TIMEOUT)
                .write_timeout(REQUEST_TIMEOUT)
        };
        let auth = GatewayAuth::None;
        let error = match SharedGatewayClient::connect(make_config(), {
            let identity = identity.clone();
            let auth = auth.clone();
            move |challenge| {
                let identity = identity.clone();
                let auth = auth.clone();
                async move {
                    connect_params(
                        &identity,
                        &auth,
                        &challenge.nonce,
                        challenge.issued_at_ms,
                        true,
                    )
                }
            }
        })
        .await
        {
            Ok(_) => panic!("expected retryable connect refusal"),
            Err(error) => error,
        };

        let failure = RequestFailure::from_shared(error);
        let delay = reconnect_delay(1, Some(&failure));
        assert_eq!(delay, Duration::from_secs(3));
        tokio::time::sleep(delay).await;

        let session = SharedGatewayClient::connect(make_config(), move |challenge| {
            let identity = identity.clone();
            let auth = auth.clone();
            async move {
                connect_params(
                    &identity,
                    &auth,
                    &challenge.nonce,
                    challenge.issued_at_ms,
                    true,
                )
            }
        })
        .await
        .expect("reconnect succeeded after retryAfterMs wait");
        let elapsed = server.await.expect("server completed");
        let _ = std::fs::remove_dir_all(&directory);

        assert_eq!(session.hello()["type"], "hello-ok");
        assert!(
            elapsed >= Duration::from_millis(2_900),
            "expected >=2900ms wait before attempt 2, observed {}ms",
            elapsed.as_millis()
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "requires an isolated native display and session bus"]
    fn run_driver_honors_retry_after_ms_and_reconnects_to_up() {
        use futures_util::FutureExt;

        struct IdentityDirectory(std::path::PathBuf);

        impl Drop for IdentityDirectory {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }

        struct SocketTask(tokio::task::JoinHandle<(Duration, Vec<String>)>);

        impl Drop for SocketTask {
            fn drop(&mut self) {
                self.0.abort();
            }
        }

        let (completed, result) = std::sync::mpsc::channel();
        let app = tauri::Builder::default()
            .any_thread()
            .setup(move |app| {
                let handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    let outcome = std::panic::AssertUnwindSafe(async {
                        tokio::time::timeout(Duration::from_secs(15), async {
                            let directory = IdentityDirectory(std::env::temp_dir().join(format!(
                                "openclaw-retry-after-driver-{}",
                                Uuid::new_v4()
                            )));
                            std::fs::create_dir(&directory.0)
                                .expect("create isolated identity directory");
                            let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
                                .await
                                .expect("bind retryAfterMs driver fixture");
                            let url = format!("ws://{}", listener.local_addr().unwrap());
                            let config = GatewayWsConfig::new(
                                url,
                                None,
                                None,
                                None,
                                GatewayOwnership::Remote,
                            );
                            let client = GatewayClient::new();
                            *client.inner.identity.lock().unwrap() = Some(
                                GatewayDeviceIdentityStore::load_or_create(
                                    directory.0.join("identity.json"),
                                )
                                .expect("create isolated Gateway identity"),
                            );
                            let (done_tx, done_rx) = oneshot::channel::<()>();
                            let mut server = SocketTask(tokio::spawn(async move {
                                // Attempt 1: send connect.challenge, refuse connect with retryable retryAfterMs.
                                let (stream1, _) =
                                    listener.accept().await.expect("accept attempt 1");
                                let mut socket1 = tokio_tungstenite::accept_async(stream1)
                                    .await
                                    .expect("accept ws 1");
                                socket1
                                    .send(Message::Text(
                                        json!({
                                            "type": "event",
                                            "event": "connect.challenge",
                                            "payload": { "nonce": "driver-nonce-1", "ts": 1_800_000_000_000_u64 },
                                        })
                                        .to_string()
                                        .into(),
                                    ))
                                    .await
                                    .expect("send challenge 1");
                                let Some(Ok(Message::Text(text1))) = socket1.next().await else {
                                    panic!("expected connect request frame 1");
                                };
                                let frame1: Value =
                                    serde_json::from_str(&text1).expect("parse connect frame 1");
                                assert_eq!(frame1["method"], "connect");
                                let refused_at = Instant::now();
                                socket1
                                    .send(Message::Text(
                                        json!({
                                            "type": "res",
                                            "id": frame1["id"],
                                            "ok": false,
                                            "error": {
                                                "code": "UNAVAILABLE",
                                                "message": "gateway starting; retry shortly",
                                                "retryable": true,
                                                "retryAfterMs": 3000,
                                            },
                                        })
                                        .to_string()
                                        .into(),
                                    ))
                                    .await
                                    .expect("send connect refusal");
                                drop(socket1);

                                // Attempt 2: initiated automatically by GatewayClient::run_driver.
                                let (stream2, _) =
                                    listener.accept().await.expect("accept attempt 2");
                                let elapsed = refused_at.elapsed();
                                let mut socket2 = tokio_tungstenite::accept_async(stream2)
                                    .await
                                    .expect("accept ws 2");
                                socket2
                                    .send(Message::Text(
                                        json!({
                                            "type": "event",
                                            "event": "connect.challenge",
                                            "payload": { "nonce": "driver-nonce-2", "ts": 1_800_000_003_000_u64 },
                                        })
                                        .to_string()
                                        .into(),
                                    ))
                                    .await
                                    .expect("send challenge 2");
                                let mut methods = Vec::new();
                                while let Some(Ok(Message::Text(text))) = socket2.next().await {
                                    let frame: Value =
                                        serde_json::from_str(&text).expect("parse request frame");
                                    let method = frame["method"]
                                        .as_str()
                                        .expect("request method")
                                        .to_string();
                                    let payload = match method.as_str() {
                                        "connect" => json!({
                                            "type": "hello-ok",
                                            "protocol": PROTOCOL_VERSION,
                                            "features": { "methods": ["agents.list", "chat.send"] },
                                            "auth": {},
                                            "policy": { "tickIntervalMs": 30_000 },
                                        }),
                                        "agents.list" => json!({
                                            "defaultId": "main",
                                            "mainKey": "main",
                                            "scope": "per-sender",
                                            "agents": [{ "id": "main" }],
                                        }),
                                        "config.get" => json!({ "config": {} }),
                                        other => panic!("unexpected fixture method: {other}"),
                                    };
                                    socket2
                                        .send(Message::Text(
                                            json!({
                                                "type": "res",
                                                "id": frame["id"],
                                                "ok": true,
                                                "payload": payload,
                                            })
                                            .to_string()
                                            .into(),
                                        ))
                                        .await
                                        .expect("send fixture response");
                                    methods.push(method);
                                    if methods.len() == 3 {
                                        break;
                                    }
                                }
                                let _ = done_rx.await;
                                (elapsed, methods)
                            }));

                            client.configure(&handle, config);
                            client.activate(handle.clone());
                            loop {
                                let changed = client.inner.connection_changed.notified();
                                tokio::pin!(changed);
                                changed.as_mut().enable();
                                if client.is_connected() {
                                    break;
                                }
                                changed.await;
                            }
                            let connected = client.is_connected();
                            let state = client.state_event().state;
                            let reconnect_paused =
                                client.inner.reconnect_paused.load(Ordering::SeqCst);
                            client.clear_configuration(&handle);
                            let _ = done_tx.send(());
                            let (elapsed, methods) =
                                (&mut server.0).await.expect("fixture server completed");
                            json!({
                                "elapsedMs": elapsed.as_millis() as u64,
                                "connected": connected,
                                "state": state,
                                "reconnectPaused": reconnect_paused,
                                "attempt2Methods": methods,
                            })
                        })
                        .await
                        .expect("bounded retryAfterMs driver fixture")
                    })
                    .catch_unwind()
                    .await;
                    let _ = completed.send(outcome);
                    handle.exit(0);
                });
                Ok(())
            })
            .build(tauri::generate_context!())
            .expect("build retryAfterMs driver fixture");
        assert_eq!(app.run_return(|_, _| {}), 0);
        let summary = result
            .recv_timeout(Duration::from_secs(1))
            .expect("retryAfterMs driver fixture result")
            .unwrap_or_else(|panic| std::panic::resume_unwind(panic));
        println!(
            "RETRY_AFTER_DRIVER {}",
            serde_json::to_string(&summary).unwrap()
        );
        assert_eq!(summary["connected"], true);
        assert_eq!(summary["state"], "up");
        assert_eq!(summary["reconnectPaused"], false);
        assert_eq!(
            summary["attempt2Methods"],
            json!(["connect", "agents.list", "config.get"])
        );
        let elapsed_ms = summary["elapsedMs"].as_u64().expect("elapsedMs");
        assert!(
            elapsed_ms >= 2_900,
            "expected run_driver to wait >=2900ms before attempt 2, observed {elapsed_ms}ms"
        );
    }
}

#[cfg(test)]
#[path = "gateway_control_auth_owner_tests.rs"]
mod native_control_auth_tests;
