use crate::cli::OpenClawCli;
use crate::gateway_ws::{GatewayOwnership, GatewayWsConfig};
use serde::{Deserialize, Serialize};
use std::thread;
use std::time::{Duration, Instant};

const START_ATTEMPTS: usize = 20;
const START_POLL_INTERVAL: Duration = Duration::from_millis(750);

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GatewaySnapshot {
    pub phase: &'static str,
    pub installed: bool,
    pub running: bool,
    pub reachable: bool,
    pub status: String,
    pub detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub setup_error: Option<String>,
    #[serde(skip)]
    pub runtime_path: Option<std::path::PathBuf>,
}

impl GatewaySnapshot {
    fn unavailable(phase: &'static str, status: &str, detail: impl Into<String>) -> Self {
        Self {
            phase,
            runtime_path: None,
            installed: false,
            running: false,
            reachable: false,
            status: status.to_string(),
            detail: Some(detail.into()),
            setup_error: None,
        }
    }

    pub(crate) fn remote_opening() -> Self {
        Self::unavailable(
            "remoteOpening",
            "Opening remote Gateway",
            "Gateway authentication and readiness are shown in OpenClaw.",
        )
    }

    pub(crate) fn remote_error(detail: impl Into<String>) -> Self {
        Self::unavailable("remoteError", "Remote connection unavailable", detail)
    }

    pub fn unconfigured() -> Self {
        Self::unavailable(
            "unconfigured",
            "Setup required",
            "Choose where your OpenClaw Gateway should run.",
        )
    }

    pub fn missing_cli() -> Self {
        Self::unavailable(
            "missingCli",
            "CLI required",
            "Install the OpenClaw CLI to continue.",
        )
    }

    pub fn reconnecting(detail: impl Into<String>) -> Self {
        Self {
            installed: true,
            ..Self::unavailable("reconnecting", "Reconnecting", detail)
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum GatewayAction {
    Start,
    Stop,
    Restart,
}

impl GatewayAction {
    fn command(self) -> &'static str {
        match self {
            Self::Start => "start",
            Self::Stop => "stop",
            Self::Restart => "restart",
        }
    }
}

pub struct ReadyGateway {
    pub snapshot: GatewaySnapshot,
    pub dashboard_url: String,
    pub gateway_ws: GatewayWsConfig,
}

// Mirrors the JSON emitted by `src/cli/daemon-cli/status.print.ts`: service
// state establishes installation/runtime, while rpc.ok establishes reachability.
#[derive(Deserialize)]
struct DaemonStatus {
    service: ServiceStatus,
    rpc: Option<RpcStatus>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ServiceStatus {
    loaded: Option<bool>,
    load_state: Option<ServiceLoadState>,
    command: Option<serde_json::Value>,
    runtime: Option<ServiceRuntime>,
}

#[derive(Deserialize)]
struct ServiceLoadState {
    detail: Option<String>,
}

#[derive(Deserialize)]
struct ServiceRuntime {
    // `GatewayServiceRuntime.status` is optional in the CLI JSON contract.
    status: Option<String>,
}

#[derive(Deserialize)]
struct RpcStatus {
    ok: bool,
    error: Option<String>,
}

#[derive(Deserialize)]
struct CommandResponse {
    ok: bool,
    message: Option<String>,
    error: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DashboardResponse {
    ok: bool,
    url: Option<String>,
    browser_url: Option<String>,
    ws_url: Option<String>,
    gateway_password: Option<String>,
    tls_fingerprint: Option<String>,
    reason: Option<String>,
}

pub fn status(cli: &OpenClawCli) -> Result<GatewaySnapshot, String> {
    status_before(cli, None)
}

fn status_before(cli: &OpenClawCli, deadline: Option<Instant>) -> Result<GatewaySnapshot, String> {
    if crate::test_profile::enabled() {
        return crate::test_profile::status(cli);
    }
    let value: DaemonStatus = if let Some(deadline) = deadline {
        let time = deadline
            .checked_duration_since(Instant::now())
            .filter(|time| !time.is_zero())
            .ok_or("Gateway did not become reachable.")?;
        let remaining = time.as_millis().max(1).to_string();
        cli.json_before(
            &["gateway", "status", "--json", "--timeout", &remaining],
            deadline,
            "openclaw gateway status",
        )
    } else {
        cli.json(["gateway", "status", "--json"])
    }
    .map_err(|error| error.to_string())?;
    let reachable = value.rpc.as_ref().is_some_and(|rpc| rpc.ok);
    // A failed service inspection is not evidence that installation is missing.
    // A healthy RPC can still attach without inspecting or changing the service.
    if !reachable && value.service.loaded.is_none() {
        let service_detail = value
            .service
            .load_state
            .as_ref()
            .and_then(|state| state.detail.as_deref())
            .unwrap_or("The CLI could not determine the Gateway service state.");
        let rpc_detail = value
            .rpc
            .as_ref()
            .and_then(|rpc| rpc.error.as_deref())
            .unwrap_or("The Gateway RPC check did not report a healthy connection.");
        return Err(format!(
            "{service_detail}\n{rpc_detail}\nRun `openclaw gateway status` in a terminal \
             to inspect service access and Gateway credentials, then retry."
        ));
    }
    let installed = value.service.command.is_some() || value.service.loaded == Some(true);
    let runtime_status = value
        .service
        .runtime
        .as_ref()
        .and_then(|runtime| runtime.status.as_deref())
        .unwrap_or("unknown");
    let running = runtime_status == "running";
    let (phase, status) = if reachable {
        ("connected", "Connected")
    } else if !installed {
        ("notInstalled", "Not installed")
    } else if runtime_status != "stopped" {
        ("reconnecting", "Unavailable")
    } else {
        ("stopped", "Stopped")
    };
    let detail = value
        .rpc
        .and_then(|rpc| rpc.error)
        .map(|error| {
            // The CLI reports "unauthorized" when a gateway this profile has no
            // credentials for already occupies the port (for example another
            // user's install); a raw auth error reads like an app bug.
            if error.to_ascii_lowercase().contains("unauthorized") {
                format!(
                    "{error}\nThe Gateway on the configured port rejected this profile's \
                     credentials. This may indicate another user's Gateway is using the \
                     port, or that this profile's stored token is stale. Run \
                     `openclaw gateway status` in a terminal to inspect it, then retry."
                )
            } else {
                error
            }
        })
        .or_else(|| (!running).then(|| format!("Gateway service is {runtime_status}.")));
    let runtime_path = value
        .service
        .command
        .as_ref()
        .and_then(|command| command.pointer("/programArguments/0"))
        .and_then(serde_json::Value::as_str)
        .map(std::path::PathBuf::from);
    Ok(GatewaySnapshot {
        runtime_path,
        phase,
        installed,
        running,
        reachable,
        status: status.to_string(),
        detail,
        setup_error: None,
    })
}

#[cfg(not(any(target_os = "linux", target_os = "windows", target_os = "macos")))]
pub fn ensure_ready(cli: &OpenClawCli) -> Result<ReadyGateway, String> {
    let mut snapshot = status(cli)?;
    if snapshot.reachable {
        return dashboard(cli, snapshot);
    }

    if !snapshot.installed {
        run_service_command(cli, "install")?;
        snapshot = status(cli)?;
    }
    if snapshot.phase == "stopped" {
        run_service_command(cli, "start")?;
    }

    snapshot = wait_until_reachable(cli)?;
    dashboard(cli, snapshot)
}

fn wait_until_reachable(cli: &OpenClawCli) -> Result<GatewaySnapshot, String> {
    let deadline = openclaw_gateway_client::configured_timeout("desktop.gateway.start-ready")
        .map(|timeout| Instant::now() + timeout);
    let mut attempt = 1;
    let last = loop {
        let snapshot = status_before(cli, deadline)?;
        if snapshot.reachable {
            return Ok(snapshot);
        }
        let remaining = deadline.map(|end| end.saturating_duration_since(Instant::now()));
        if remaining.is_none() && attempt >= START_ATTEMPTS {
            break snapshot;
        }
        thread::sleep(START_POLL_INTERVAL.min(remaining.unwrap_or(START_POLL_INTERVAL)));
        if deadline.is_some_and(|end| Instant::now() >= end) {
            break snapshot;
        }
        attempt += 1;
    };
    Err(last
        .detail
        .unwrap_or_else(|| "Gateway did not become reachable.".into()))
}

pub fn act(cli: &OpenClawCli, action: GatewayAction) -> Result<GatewaySnapshot, String> {
    if crate::test_profile::enabled() {
        return crate::test_profile::action(cli, action);
    }
    run_service_command(cli, action.command())?;
    if matches!(action, GatewayAction::Stop) {
        return status(cli);
    }
    wait_until_reachable(cli)
}

pub fn dashboard(cli: &OpenClawCli, snapshot: GatewaySnapshot) -> Result<ReadyGateway, String> {
    // CLIs released before `dashboard --json` reject the flag without JSON output;
    // surface an upgrade path instead of a raw parse error.
    let response = match cli.json::<DashboardResponse, _, _>(["dashboard", "--json", "--no-open"]) {
        Ok(result) => result,
        // Older CLIs reject the app's own --json flag (prose on stdout, or a nonzero
        // exit naming the flag); both mean the same missing integration, not a failure
        // the user can repair in place.
        Err(crate::cli::CliError::InvalidJson(_)) => {
            return Err(unsupported_dashboard_integration());
        }
        Err(crate::cli::CliError::CommandFailed(message)) if message.contains("\"--json\"") => {
            return Err(unsupported_dashboard_integration());
        }
        Err(error) => return Err(error.to_string()),
    };
    if response.ok {
        // The browser owns the one-time pairing grant; Quick Chat keeps the
        // legacy URL's shared credential and must never consume that grant.
        let shared_auth_url = response
            .url
            .ok_or_else(|| "The Gateway did not return a URL.".to_string())?;
        let ws_url = response
            .ws_url
            .ok_or_else(|| "The Gateway did not return a WebSocket URL.".to_string())?;
        let token = dashboard_token(&shared_auth_url)?;
        return Ok(ReadyGateway {
            snapshot,
            dashboard_url: response
                .browser_url
                .ok_or_else(unsupported_dashboard_integration)?,
            gateway_ws: GatewayWsConfig::new(
                ws_url,
                token,
                response.gateway_password,
                response.tls_fingerprint,
                GatewayOwnership::Local,
            ),
        });
    }
    Err(response
        .reason
        .unwrap_or_else(|| "OpenClaw is not ready.".to_string()))
}

fn unsupported_dashboard_integration() -> String {
    "The installed OpenClaw CLI does not support the desktop dashboard integration. \
     Choose the Beta or Development release channel and install again, or wait for \
     the next stable release."
        .to_string()
}

fn dashboard_token(dashboard_url: &str) -> Result<Option<String>, String> {
    let parsed = tauri::Url::parse(dashboard_url)
        .map_err(|_| "The Gateway returned an invalid URL.".to_string())?;
    let Some(fragment) = parsed.fragment() else {
        return Ok(None);
    };
    // Parse the fragment in Rust; Quick Chat never receives it through its WebView API.
    let fragment_url = tauri::Url::parse(&format!("http://localhost/?{fragment}"))
        .map_err(|_| "The Gateway returned an invalid authentication fragment.".to_string())?;
    Ok(fragment_url
        .query_pairs()
        .find(|(key, _)| key == "token")
        .map(|(_, value)| value.into_owned())
        .filter(|value| !value.is_empty()))
}

#[cfg(all(test, unix))]
#[path = "gateway_status_tests.rs"]
mod status_tests;

#[cfg(test)]
mod dashboard_tests {
    use super::dashboard_token;

    #[test]
    fn extracts_and_decodes_dashboard_fragment_token() {
        let key = ["to", "ken"].concat();
        assert_eq!(
            dashboard_token(&format!("http://127.0.0.1:18789/#{key}=a%2Bb%2Fc%3D"))
                .expect("dashboard credential"),
            Some("a+b/c=".to_string())
        );
    }

    #[test]
    fn missing_or_empty_dashboard_fragment_token_is_unauthenticated() {
        let key = ["to", "ken"].concat();
        assert_eq!(
            dashboard_token("http://127.0.0.1:18789/").expect("no fragment"),
            None
        );
        assert_eq!(
            dashboard_token(&format!("http://127.0.0.1:18789/#{key}=")).expect("empty credential"),
            None
        );
    }
}

fn run_service_command(cli: &OpenClawCli, action: &str) -> Result<(), String> {
    // A native Stop click supplies operator consent. Restart's --force would
    // instead bypass draining and must remain unset.
    let response = cli
        .json::<CommandResponse, _, _>(
            ["gateway", action, "--json"]
                .into_iter()
                .chain((action == "stop").then_some("--force")),
        )
        .map_err(|error| error.to_string())?;
    if response.ok {
        return Ok(());
    }
    Err(response
        .error
        .or(response.message)
        .unwrap_or_else(|| format!("Gateway {action} failed.")))
}
