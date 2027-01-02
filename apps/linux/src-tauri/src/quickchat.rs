use crate::gateway_ws::{
    routing_target, side_reply, AgentsListResult, ChatHistoryPage, ChatRoutingTarget,
    ChatSendResult, ConfirmedTerminalReply, GatewayClient, GatewayGeneration, GatewayIdentity,
    GatewayWsConfig,
};
use crate::quickchat_widgets::QuickChatWidgetState;
use crate::DesktopState;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{
    AppHandle, Emitter, LogicalSize, Manager, PhysicalPosition, State, Webview, WebviewUrl,
    WebviewWindowBuilder, Window,
};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut};
use uuid::Uuid;

pub const QUICKCHAT_LABEL: &str = "quickchat";
// Alt+Space is GNOME's window-menu grab; a second X11 grab for it always fails.
pub const QUICKCHAT_SHORTCUT: &str = "CmdOrCtrl+Shift+Space";
// Global Quick Chat must leave both desktop and browser New Session chords available.
const NEW_SESSION_SHORTCUT: &str = "CmdOrCtrl+N";
const WEB_NEW_SESSION_SHORTCUT: &str = "CmdOrCtrl+Shift+O";
const QUICKCHAT_SHORTCUT_FILE: &str = "quickchat-shortcut";
const QUICKCHAT_SHORTCUT_DISABLED_MARKER: &str = "quickchat-shortcut-disabled";
pub(crate) const QUICKCHAT_WIDTH: f64 = 640.0;
pub(crate) const QUICKCHAT_COMPACT_WINDOW_HEIGHT: f64 = 152.0;
pub(crate) const QUICKCHAT_TEXT_WINDOW_HEIGHT: f64 = 520.0;
pub(crate) const QUICKCHAT_WIDGET_WINDOW_HEIGHT: f64 = 560.0;
const RECOVERY_TIMEOUT: Duration = Duration::from_secs(15);
const RECOVERY_MAX_BYTES: usize = 256 * 1024;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickChatAgent {
    id: String,
    name: String,
    emoji: Option<String>,
    avatar_url: Option<String>,
    is_default: bool,
}

#[derive(Clone, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickChatRecipient {
    agent_id: String,
    gateway: GatewayIdentity,
}

#[derive(Serialize)]
pub struct QuickChatIdentity {
    #[serde(flatten)]
    agent: QuickChatAgent,
    recipient: QuickChatRecipient,
}

impl QuickChatIdentity {
    fn new(agent: QuickChatAgent, gateway: GatewayIdentity) -> Self {
        let recipient = QuickChatRecipient {
            agent_id: agent.id.clone(),
            gateway,
        };
        Self { agent, recipient }
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickChatShortcutStatus {
    supported: bool,
    enabled: bool,
    accelerator: String,
}

#[derive(Clone)]
struct ActiveShortcut {
    accelerator: String,
    shortcut: Shortcut,
    registered: bool,
}

#[derive(Clone)]
struct QuickChatRetryIdentity {
    message: String,
    agent: QuickChatAgent,
    scope: String,
    main_key: String,
    idempotency_key: String,
    gateway_config: GatewayWsConfig,
    attempt: Uuid,
    terminal: Option<ChatSendResult>,
    session_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ExpectedReply {
    #[serde(flatten)]
    target: ChatRoutingTarget,
    gateway_generation: GatewayGeneration,
    retry_run_id: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct QuickChatReply {
    #[serde(flatten)]
    send: ChatSendResult,
    agent_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    recovered_messages: Option<Vec<Value>>,
}

pub(crate) struct QuickChatShortcutPreference {
    pub accelerator: String,
    pub shortcut: Shortcut,
}

#[derive(Clone)]
pub struct QuickChatState {
    selected_agent: Arc<Mutex<Option<QuickChatRecipient>>>,
    active_shortcut: Arc<Mutex<ActiveShortcut>>,
    shortcuts_supported: bool,
    hide_requested: Arc<AtomicBool>,
    retry_identity: Arc<Mutex<Option<QuickChatRetryIdentity>>>,
    acknowledged_reply: Arc<Mutex<Option<ChatSendResult>>>,
    widget_state: QuickChatWidgetState,
}

impl QuickChatState {
    pub fn new(shortcuts_supported: bool) -> Self {
        let shortcut = parse_shortcut(QUICKCHAT_SHORTCUT)
            .expect("the built-in Quick Chat shortcut must be valid");
        Self {
            selected_agent: Arc::new(Mutex::new(None)),
            active_shortcut: Arc::new(Mutex::new(ActiveShortcut {
                accelerator: QUICKCHAT_SHORTCUT.to_string(),
                shortcut,
                registered: false,
            })),
            shortcuts_supported,
            hide_requested: Arc::new(AtomicBool::new(true)),
            retry_identity: Arc::new(Mutex::new(None)),
            acknowledged_reply: Arc::new(Mutex::new(None)),
            widget_state: QuickChatWidgetState::default(),
        }
    }

    pub(crate) fn widget_state(&self) -> &QuickChatWidgetState {
        &self.widget_state
    }

    fn begin_send(
        &self,
        message: &str,
        agent: QuickChatAgent,
        scope: &str,
        main_key: &str,
        gateway_config: &GatewayWsConfig,
    ) -> Result<(QuickChatRetryIdentity, bool), String> {
        let mut retry = self
            .retry_identity
            .lock()
            .map_err(|_| "Quick Chat retry state is unavailable.".to_string())?;
        if let Some(current) = retry.as_mut().filter(|current| {
            current.message == message && &current.gateway_config == gateway_config
        }) {
            if current.agent.id != agent.id {
                return Err(format!(
                    "Draft not sent. Choose {} to retry, or choose another agent to send it there.",
                    current.agent.name
                ));
            }
            if current.scope == scope && current.main_key == main_key {
                current.attempt = Uuid::new_v4();
                return Ok((current.clone(), true));
            }
        }
        let identity = QuickChatRetryIdentity {
            message: message.to_string(),
            agent,
            scope: scope.to_string(),
            main_key: main_key.to_string(),
            idempotency_key: Uuid::new_v4().to_string(),
            gateway_config: gateway_config.clone(),
            attempt: Uuid::new_v4(),
            terminal: None,
            session_id: None,
        };
        *retry = Some(identity.clone());
        Ok((identity, false))
    }

    fn clear_send_retry(&self, identity: &QuickChatRetryIdentity) {
        if let Ok(mut retry) = self.retry_identity.lock() {
            if retry
                .as_ref()
                .is_some_and(|current| current.attempt == identity.attempt)
            {
                *retry = None;
            }
        }
    }

    fn update_retry<T>(
        &self,
        identity: &QuickChatRetryIdentity,
        update: impl FnOnce(&mut QuickChatRetryIdentity) -> Result<T, String>,
    ) -> Result<T, String> {
        let mut retry = self
            .retry_identity
            .lock()
            .map_err(|_| "Quick Chat retry state is unavailable.".to_string())?;
        let current = retry
            .as_mut()
            .filter(|current| current.attempt == identity.attempt)
            .ok_or_else(|| "A newer Quick Chat request replaced this retry.".to_string())?;
        update(current)
    }

    async fn send(
        &self,
        gateway: &GatewayClient,
        message: String,
        displayed_recipient: Option<&QuickChatRecipient>,
        expected_reply: Option<ExpectedReply>,
    ) -> Result<QuickChatReply, Value> {
        let message = message.trim().to_string();
        if message.is_empty() {
            return Err("Message cannot be empty.".into());
        }
        let generation = gateway.generation();
        let gateway_config = gateway.configuration(generation)?;
        // Once the server confirms completion, retries only recover the reply, even if
        // its dedupe entry expires or the agent catalog changes during recovery.
        let terminal_retry = {
            let mut retry = self
                .retry_identity
                .lock()
                .map_err(|_| "Quick Chat retry state is unavailable.".to_string())?;
            retry
                .as_mut()
                .filter(|current| {
                    current.gateway_config == gateway_config
                        && current.message == message
                        && current.terminal.is_some()
                })
                .map(|current| {
                    current.attempt = Uuid::new_v4();
                    current.clone()
                })
        };
        let (identity, result) = if let Some(identity) = terminal_retry {
            let mut result = identity.terminal.clone().expect("terminal retry");
            result.gateway_generation = generation;
            (identity, result)
        } else {
            let (agent, catalog) = self
                .selected_agent(gateway, MissingSelection::Fail, expected_reply.is_some())
                .await?;
            let identity = agent.ok_or("Choose an agent before sending.")?;
            let target = routing_target(&catalog.scope, &identity.agent.id, &catalog.main_key);
            if expected_reply.as_ref().is_some_and(|reply| {
                reply.gateway_generation != generation || reply.target != target
            }) {
                return Err(
                    "Stop not sent. The conversation changed. Open the original chat in OpenClaw to stop the reply.".into(),
                );
            }
            if displayed_recipient != Some(&identity.recipient) {
                return Err(serde_json::json!(identity));
            }
            let agent = identity.agent;
            let (mut identity, replay) = gateway.with_generation(generation, || {
                self.begin_send(
                    &message,
                    agent,
                    &catalog.scope,
                    &catalog.main_key,
                    &gateway_config,
                )
            })?;
            let retry_run_id = expected_reply.and_then(|reply| reply.retry_run_id);
            let retry_cancelled = replay && !message.eq_ignore_ascii_case("/stop");
            let send = async |key: &str| {
                gateway
                    .chat_send(
                        message.clone(),
                        target.clone(),
                        key,
                        retry_run_id.clone(),
                        generation,
                    )
                    .await
            };
            let result = match send(&identity.idempotency_key).await {
                Err(error) if retry_cancelled && error.cancelled_chat_input => {
                    // If the next ACK is lost, later retries must use the replacement key.
                    identity.idempotency_key = gateway.with_generation(generation, || {
                        self.update_retry(&identity, |current| {
                            current.idempotency_key = Uuid::new_v4().to_string();
                            Ok(current.idempotency_key.clone())
                        })
                    })?;
                    send(&identity.idempotency_key).await
                }
                result => result,
            }
            .inspect_err(|error| {
                if error.failed_chat_input {
                    self.clear_send_retry(&identity);
                }
            })
            .map_err(String::from)?;
            gateway.with_generation(generation, || {
                if result.completed_run() {
                    self.update_retry(&identity, |current| {
                        current.terminal = Some(result.clone());
                        Ok(())
                    })?;
                }
                Ok(())
            })?;
            (identity, result)
        };
        let recovered_messages = if result.completed_run() {
            let deadline = Instant::now() + RECOVERY_TIMEOUT;
            let recovered = tokio::time::timeout(
                RECOVERY_TIMEOUT, self.recover_reply(gateway, &result, Some(&identity), deadline),
            ).await.map_err(|_| "Reply recovery timed out.".to_string())
                .and_then(|result| result)
                .map_err(|error| format!(
                    "The message completed, but its reply could not be recovered. Retry to load the reply without sending again. {error}"
                ))?;
            Some(recovered)
        } else {
            None
        };
        gateway
            .with_generation(generation, || {
                self.update_retry(&identity, |_| Ok(()))?;
                if result.run_id().is_some() {
                    *self
                        .acknowledged_reply
                        .lock()
                        .map_err(|_| "Quick Chat reply is unavailable.")? = Some(result.clone());
                }
                self.clear_send_retry(&identity);
                Ok(QuickChatReply {
                    send: result,
                    agent_name: identity.agent.name,
                    recovered_messages,
                })
            })
            .map_err(Value::String)
    }

    async fn recover_reply(
        &self,
        gateway: &GatewayClient,
        result: &ChatSendResult,
        retry: Option<&QuickChatRetryIdentity>,
        deadline: Instant,
    ) -> Result<Vec<Value>, String> {
        let run_id = result.run_id().ok_or("No acknowledged Quick Chat run.")?;
        if let Some(message) = result.side_reply() {
            return Ok(vec![message]);
        }
        let stopped_reply = || {
            vec![serde_json::json!({
                "role": "assistant",
                "content": [],
                "openclawAbort": {"aborted": true, "runId": run_id},
            })]
        };
        let source_reply_with_outcome = |mut recovered: Vec<Value>, receipt: Option<&Value>| {
            if let Some(receipt) = receipt.filter(|receipt| receipt["status"] == "error") {
                if ConfirmedTerminalReply::from_receipt(receipt)
                    == Some(ConfirmedTerminalReply::Stopped)
                {
                    if let Some(last) = recovered.last_mut() {
                        last["openclawAbort"] =
                            serde_json::json!({"aborted": true, "runId": run_id});
                    }
                    return recovered;
                }
                recovered.push(serde_json::json!({
                    "role": "assistant",
                    "content": [],
                    "openclawRunError": {
                        "runId": run_id,
                        "summary": receipt["error"].as_str().unwrap_or("The task failed."),
                    },
                }));
            }
            recovered
        };
        let mut run_receipt = None;
        if result.side_question || !result.completed_run() {
            if let Ok(receipt) = tokio::time::timeout_at(
                deadline.into(),
                gateway.chat_run_result(run_id.to_owned(), result.gateway_generation, 0),
            )
            .await
            .map_err(|_| "Reply recovery timed out.")?
            {
                if receipt["status"] == "ok" {
                    if let Some(message) = side_reply(&receipt["payloads"]) {
                        return Ok(vec![message]);
                    }
                }
                if result.side_question
                    && ConfirmedTerminalReply::from_receipt(&receipt)
                        == Some(ConfirmedTerminalReply::Stopped)
                {
                    return Ok(stopped_reply());
                }
                run_receipt = Some(receipt);
            }
        }
        let mut offset = None;
        let mut messages = Vec::new();
        let mut accepted_bytes = 0;
        let mut snapshot = None;
        for _ in 0..2 {
            let page = gateway
                .chat_history(&result.target, result.gateway_generation, offset, deadline)
                .await?;
            if page.session_key != result.target.session_key || page.session_id.is_empty() {
                return Err("Gateway history returned a different routing target.".to_string());
            }
            if let Some(identity) = retry {
                gateway.with_generation(result.gateway_generation, || {
                    self.update_retry(identity, |current| {
                        if current
                            .session_id
                            .as_ref()
                            .is_some_and(|id| id != &page.session_id)
                        {
                            return Err(
                                "The physical session changed during reply recovery.".into()
                            );
                        }
                        current.session_id = Some(page.session_id.clone());
                        Ok(())
                    })
                })?;
            }
            let bytes = serde_json::to_vec(&page.messages)
                .map_err(|_| "Gateway history could not be read.".to_string())?
                .len();
            accepted_bytes += bytes;
            if page.messages.len() > 200 || accepted_bytes > RECOVERY_MAX_BYTES {
                return Err("Gateway history exceeded the Quick Chat recovery limit.".to_string());
            }
            let bounds = recovery_page_bounds(&page, offset)?;
            let current_snapshot = (page.session_id.clone(), bounds.source, bounds.total);
            if snapshot
                .as_ref()
                .is_some_and(|previous| previous != &current_snapshot)
            {
                return Err("Gateway history changed during reply recovery.".to_string());
            }
            snapshot = Some(current_snapshot);
            let next_offset = page.next_offset;
            let has_more = page.has_more == Some(true);
            let mut older = page.messages;
            older.append(&mut messages);
            messages = older;
            let run_active = || {
                !result.completed_run()
                    && page
                        .session_info
                        .as_ref()
                        .and_then(|row| row.active_run_ids.as_ref())
                        .is_some_and(|ids| ids.iter().any(|id| id == run_id))
            };
            match reply_recovery_candidate(&messages, run_id)? {
                Some(HistoryRecovery::Complete(recovered)) => return Ok(recovered),
                Some(HistoryRecovery::SourceReply(recovered)) => {
                    let history_confirms_delivery = recovered.last().is_some_and(|message| {
                        message["openclawDeliveryMirror"]["final"] == true
                            && message["openclawDeliveryMirror"]["sourceTurnId"] == run_id
                    });
                    let receipt = match run_receipt.take() {
                        Some(receipt)
                            if matches!(receipt["status"].as_str(), Some("ok" | "error")) =>
                        {
                            receipt
                        }
                        _ if history_confirms_delivery
                            && result.completed_run()
                            && !result.aborted_run() =>
                        {
                            return Ok(recovered);
                        }
                        _ => {
                            if run_active() {
                                break;
                            }
                            tokio::time::timeout_at(
                                deadline.into(),
                                gateway.chat_run_result(
                                    run_id.to_owned(),
                                    result.gateway_generation,
                                    0,
                                ),
                            )
                            .await
                            .map_err(|_| "Reply recovery timed out.")??
                        }
                    };
                    let terminal = &receipt["terminalReceipt"];
                    if !matches!(receipt["status"].as_str(), Some("ok" | "error"))
                        || (result.aborted_run() && receipt["status"] != "error")
                        || (!history_confirms_delivery
                            && (terminal["runId"] != run_id
                                || terminal["sessionId"] != page.session_id
                                || terminal["sourceReplyDelivered"] != true))
                    {
                        break;
                    }
                    return Ok(source_reply_with_outcome(recovered, Some(&receipt)));
                }
                Some(HistoryRecovery::CheckTerminalReceipt) => {
                    // Other runs can be active in the same session. Only this run's
                    // presence in the history snapshot should defer its receipt check.
                    if run_active() {
                        break;
                    }
                    match tokio::time::timeout_at(
                        deadline.into(),
                        gateway
                            .confirm_terminal_reply(run_id.to_owned(), result.gateway_generation),
                    )
                    .await
                    .map_err(|_| "Reply recovery timed out.")??
                    {
                        Some(ConfirmedTerminalReply::Silent) => return Ok(Vec::new()),
                        Some(ConfirmedTerminalReply::Stopped) => return Ok(stopped_reply()),
                        None => break,
                    }
                }
                None => {}
            }
            if !has_more {
                break;
            }
            // A replay cursor means the oldest raw record lost projected siblings.
            // Do not join two partial views and infer that all commentary was recovered.
            if !bounds.oldest_complete {
                return Err(
                    "Gateway history split a reply record at the page boundary.".to_string()
                );
            }
            offset = next_offset;
        }
        Err("The exact user turn and completed reply were not found within the bounded history window.".to_string())
    }

    async fn agent_catalog(
        &self,
        gateway: &GatewayClient,
        refresh: bool,
    ) -> Result<(AgentsListResult, Vec<QuickChatAgent>), String> {
        let generation = gateway.generation();
        let identity = gateway.configuration(generation)?.identity();
        let catalog = gateway.agents_list(refresh).await?;
        let agents = build_agents(&catalog)?;
        gateway.with_generation(generation, || {
            let mut selection = self.agent_selection()?;
            if selection.as_ref().is_some_and(|selected| {
                selected.gateway != identity
                    || !agents.iter().any(|agent| agent.id == selected.agent_id)
            }) {
                *selection = None;
            }
            Ok(())
        })?;
        Ok((catalog, agents))
    }

    fn agent_selection(
        &self,
    ) -> Result<std::sync::MutexGuard<'_, Option<QuickChatRecipient>>, String> {
        self.selected_agent
            .lock()
            .map_err(|_| "Quick Chat agent selection is unavailable.".to_string())
    }

    async fn selected_agent(
        &self,
        gateway: &GatewayClient,
        on_missing: MissingSelection,
        refresh: bool,
    ) -> Result<(Option<QuickChatIdentity>, AgentsListResult), String> {
        // Snapshot the pin before refreshing the catalog: a refresh clears a
        // stale pin, and the send path must see that the pin existed so it can fail
        // instead of silently rerouting the message to the default agent.
        let generation = gateway.generation();
        let identity = gateway.configuration(generation)?.identity();
        let pinned = self
            .agent_selection()?
            .as_ref()
            .filter(|selected| selected.gateway == identity)
            .map(|selected| selected.agent_id.clone());
        let (catalog, agents) = self.agent_catalog(gateway, refresh).await?;
        gateway.with_generation(generation, || {
            resolve_selected_agent(pinned.as_deref(), &agents, on_missing).map(|agent| {
                (
                    agent.map(|agent| QuickChatIdentity::new(agent, identity)),
                    catalog,
                )
            })
        })
    }

    async fn select_agent(
        &self,
        gateway: &GatewayClient,
        agent_id: &str,
    ) -> Result<QuickChatIdentity, String> {
        let agent_id = agent_id.trim();
        let generation = gateway.generation();
        let identity = gateway.configuration(generation)?.identity();
        let (_, agents) = self.agent_catalog(gateway, false).await?;
        let selected = agents
            .iter()
            .find(|agent| agent.id == agent_id)
            .cloned()
            .ok_or_else(|| format!("Unknown Quick Chat agent \"{agent_id}\"."))?;
        gateway.with_generation(generation, || {
            let mut selection = self.agent_selection()?;
            let mut retry = self
                .retry_identity
                .lock()
                .map_err(|_| "Quick Chat retry state is unavailable.".to_string())?;
            // Explicitly changing agents also invalidates a pending ACK's retry identity.
            // Passive catalog changes and selecting the same resolved agent retain it.
            if retry
                .as_ref()
                .is_some_and(|current| current.agent.id != selected.id)
            {
                *retry = None;
            }
            *selection = (!selected.is_default).then(|| QuickChatRecipient {
                gateway: identity.clone(),
                agent_id: selected.id.clone(),
            });
            Ok(())
        })?;
        Ok(QuickChatIdentity::new(selected, identity))
    }

    fn shortcut_status(&self) -> Result<QuickChatShortcutStatus, String> {
        let active = self.active_shortcut()?;
        Ok(QuickChatShortcutStatus {
            supported: self.shortcuts_supported,
            enabled: active.registered,
            accelerator: active.accelerator,
        })
    }

    fn active_shortcut(&self) -> Result<ActiveShortcut, String> {
        self.active_shortcut
            .lock()
            .map_err(|_| "Quick Chat shortcut state is unavailable.".to_string())
            .map(|active| active.clone())
    }

    pub(crate) fn set_active_shortcut(
        &self,
        accelerator: String,
        shortcut: Shortcut,
        registered: bool,
    ) {
        if let Ok(mut active) = self.active_shortcut.lock() {
            *active = ActiveShortcut {
                accelerator,
                shortcut,
                registered,
            };
        }
    }

    pub(crate) fn set_shortcut_registered(&self, registered: bool) {
        if let Ok(mut active) = self.active_shortcut.lock() {
            active.registered = registered;
        }
    }

    pub(crate) fn shortcut(&self) -> Option<Shortcut> {
        self.active_shortcut
            .lock()
            .ok()
            .map(|active| active.shortcut)
    }

    pub fn matches_shortcut(&self, shortcut: &Shortcut) -> bool {
        self.active_shortcut
            .lock()
            .is_ok_and(|active| active.registered && active.shortcut == *shortcut)
    }
}

#[derive(Clone, Copy, PartialEq)]
enum MissingSelection {
    FallBackToDefault,
    Fail,
}

struct RecoveryPosition<'a> {
    id: &'a str,
    source: &'a str,
    seq: u64,
    raw_seq: u64,
}

fn recovery_position(message: &Value) -> Result<RecoveryPosition<'_>, String> {
    let metadata = &message["__openclaw"];
    let position = &metadata["transcriptPosition"];
    let id = metadata["id"].as_str().filter(|id| !id.is_empty());
    let source = position["source"]
        .as_str()
        .filter(|source| !source.is_empty() && source.len() <= 128);
    let seq = metadata["seq"].as_u64().filter(|seq| *seq > 0);
    match (id, source, seq, position["rawSeq"].as_u64()) {
        (Some(id), Some(source), Some(seq), Some(raw_seq)) => Ok(RecoveryPosition {
            id,
            source,
            seq,
            raw_seq,
        }),
        _ => Err("Gateway history lacks stable transcript identity and order.".to_string()),
    }
}

struct RecoveryPageBounds {
    source: String,
    total: u64,
    oldest_complete: bool,
}

fn recovery_page_bounds(
    page: &ChatHistoryPage,
    offset: Option<u64>,
) -> Result<RecoveryPageBounds, String> {
    if page.offset != offset && !(offset.is_none() && page.offset == Some(0)) {
        return Err("Gateway history returned a different page offset.".to_string());
    }
    let total = page
        .total_messages
        .filter(|total| *total > 0)
        .ok_or_else(|| "Gateway history lacks bounded pagination metadata.".to_string())?;
    let newest = total
        .checked_sub(offset.unwrap_or(0))
        .ok_or_else(|| "Gateway history returned an invalid page offset.".to_string())?;
    let mut positions = page
        .messages
        .iter()
        .map(recovery_position)
        .collect::<Result<Vec<_>, _>>()?;
    positions.sort_by_key(|position| position.seq);
    let first = positions
        .first()
        .ok_or_else(|| "Gateway history contains no recoverable transcript records.".to_string())?;
    let source = first.source.to_string();
    for position in &positions {
        if position.source != source || position.seq > newest {
            return Err(
                "Gateway history changed its transcript source or page window.".to_string(),
            );
        }
    }
    for pair in positions.windows(2) {
        let (left, right) = (&pair[0], &pair[1]);
        if (left.seq == right.seq && (left.id != right.id || left.raw_seq != right.raw_seq))
            || (left.seq < right.seq && (left.raw_seq >= right.raw_seq || left.id == right.id))
        {
            return Err("Gateway history returned conflicting transcript order.".to_string());
        }
    }
    let record_offset = total - first.seq + 1;
    let oldest_complete = match (page.has_more, page.next_offset) {
        (Some(false), None) => true,
        (Some(true), Some(next)) if next > offset.unwrap_or(0) && next < total => {
            if next != record_offset && next != record_offset - 1 {
                return Err(
                    "Gateway history returned an inconsistent continuation offset.".to_string(),
                );
            }
            next == record_offset
        }
        _ => return Err("Gateway history pagination did not advance.".to_string()),
    };
    Ok(RecoveryPageBounds {
        source,
        total,
        oldest_complete,
    })
}

fn recovery_identity_matches(fields: &[Option<&Value>], expected: &str) -> Result<bool, String> {
    let claims_identity = fields
        .iter()
        .flatten()
        .any(|value| value.as_str() == Some(expected));
    if claims_identity
        && fields
            .iter()
            .flatten()
            .any(|value| value.as_str() != Some(expected))
    {
        return Err("Gateway history returned conflicting reply identities.".to_string());
    }
    Ok(claims_identity)
}

fn reject_incomplete_history_message(message: &Value) -> Result<(), String> {
    let placeholder = |text: &str| {
        text == "[chat.history omitted: message too large]"
            || text.starts_with("[chat.history unavailable:")
    };
    if message["__openclaw"]["truncated"].as_bool() == Some(true)
        || message["content"].as_str().is_some_and(placeholder)
        || message["text"].as_str().is_some_and(placeholder)
        || message["content"].as_array().is_some_and(|blocks| {
            blocks
                .iter()
                .any(|block| block["text"].as_str().is_some_and(placeholder))
        })
    {
        return Err("The completed reply was truncated in Gateway history.".to_string());
    }
    Ok(())
}

#[derive(PartialEq)]
enum HistoryReplyContent {
    None,
    EmptyText,
    Displayable,
}

fn history_reply_content(message: &Value) -> HistoryReplyContent {
    let nonempty_text = |value: &Value| value.as_str().is_some_and(|text| !text.is_empty());
    let content = &message["content"];
    if nonempty_text(content) || nonempty_text(&message["text"]) {
        return HistoryReplyContent::Displayable;
    }
    let mut result = HistoryReplyContent::None;
    if let Some(blocks) = content.as_array() {
        for block in blocks {
            match block["type"].as_str() {
                Some("canvas") => return HistoryReplyContent::Displayable,
                Some("text") if nonempty_text(&block["text"]) => {
                    return HistoryReplyContent::Displayable
                }
                Some("text") => result = HistoryReplyContent::EmptyText,
                _ => {}
            }
        }
    }
    result
}

fn is_completed_history_reply(message: &Value) -> bool {
    let transcript_only = (message["provider"] == "openclaw"
        && message["model"] == "delivery-mirror")
        || matches!(
            message["openclawDeliveryMirror"]["kind"].as_str(),
            Some(
                "channel-final"
                    | "channel-final-suppressed"
                    | "message-tool-source-reply"
                    | "cron-direct-delivery-context"
            )
        );
    let stop_reason = message["stopReason"].as_str();
    let terminal = match message.get("openclawAbort") {
        Some(abort) => {
            message["provider"] == "openclaw"
                && message["model"] == "gateway-injected"
                && abort["aborted"] == true
                && abort["runId"].is_string()
                && matches!(stop_reason, Some("stop" | "aborted"))
        }
        None => matches!(stop_reason, Some("stop" | "length")),
    };
    terminal
        && !transcript_only
        && (message["__openclaw"].get("mirrorOrigin").is_none()
            || message["__openclaw"]["runTerminal"] == true)
        && message.get("openclawStreamFallback").is_none()
        && !message["content"].as_array().is_some_and(|blocks| {
            blocks.iter().any(|block| {
                matches!(
                    block["type"].as_str(),
                    Some("toolCall" | "toolUse" | "functionCall")
                )
            })
        })
}

fn history_reply_keys(message: &Value) -> [Option<&Value>; 3] {
    let metadata = &message["__openclaw"];
    [
        metadata.get("runId"),
        metadata.get("idempotencyKey"),
        message.get("idempotencyKey"),
    ]
}

fn is_source_reply_history_message(message: &Value, key: &str) -> bool {
    message["provider"] == "openclaw"
        && message["api"] == "openclaw-transcript"
        && message["model"] == "delivery-mirror"
        && message["__openclaw"]["runId"] == key
        && message.get("openclawDeliveryMirror").is_none_or(|mirror| {
            mirror["kind"] == "message-tool-source-reply"
                && mirror
                    .get("sourceTurnId")
                    .is_none_or(|source| source == key)
        })
}

fn is_assistant_history_output(message: &Value) -> bool {
    if message["role"] != "assistant" {
        return false;
    }
    // Gateway history presents forwarded user inputs as assistant rows.
    let provenance = &message["provenance"];
    let field = |name: &str| {
        provenance[name]
            .as_str()
            .map(str::trim)
            .filter(|value| !value.is_empty())
    };
    match (provenance["kind"].as_str(), field("sourceTool")) {
        (Some("inter_session"), Some("sessions_send")) => false,
        (Some("internal_system"), Some("cron")) => {
            !(field("jobId").is_some()
                && field("runId").is_some()
                && field("sourceSessionKey").is_some())
        }
        _ => true,
    }
}

fn is_history_failure_notice(message: &Value) -> bool {
    message["role"] == "custom"
        && message["customType"] == "run-failed-before-reply"
        && message["openclawRunError"]["runId"].is_string()
        && message["openclawRunError"]["summary"]
            .as_str()
            .is_some_and(|summary| !summary.trim().is_empty())
}

fn allows_terminal_receipt_check(message: &Value, key: &str) -> bool {
    let intact = reject_incomplete_history_message(message).is_ok();
    if intact && history_reply_content(message) != HistoryReplyContent::Displayable {
        return true;
    }

    // A run ID identifies the source turn. An idempotency key identifies a write.
    // Only the two copies of the write key have to agree.
    let [run, metadata_key, message_key] = history_reply_keys(message);
    let mirror = &message["openclawDeliveryMirror"];
    let source = mirror.get("sourceMessageId");
    if metadata_key.zip(message_key).is_some_and(|(a, b)| a != b)
        || [
            run,
            metadata_key,
            message_key,
            source,
            mirror.get("runId"),
            mirror.get("sourceTurnId"),
            message["openclawAbort"].get("runId"),
            message["openclawAutomation"].get("runId"),
        ]
        .into_iter()
        .flatten()
        .any(|field| {
            field.as_str().is_none_or(|id| {
                // Quick Chat's UUID can be a run key, a component of a delivery key,
                // or the message ID in a JSON-encoded scoped command identity.
                id.is_empty() || id.trim() != id || id.split([':', '"']).any(|part| part == key)
            })
        })
    {
        return false;
    }
    let operation = metadata_key.or(message_key).and_then(Value::as_str);
    if run.is_some() {
        return true;
    }

    let meta = &message["__openclaw"];
    let display_capped = meta["truncated"] == true && meta["reason"] == "display-cap";
    if message["provider"] != "openclaw" || !(intact || display_capped) {
        return false;
    }
    if message["model"] == "gateway-injected" {
        return is_completed_history_reply(message)
            || message["openclawAbort"].get("runId").is_some();
    }
    let Some(operation) = operation else {
        return false;
    };
    let transcript = message["api"] == "openclaw-transcript";
    let delivery = message["model"] == "delivery-mirror";
    if !(transcript || delivery) || message.get("openclawAbort").is_some() {
        return false;
    }
    // A command reply encodes its input's command ID. A handoff failure's random
    // write key carries no information about its source turn.
    let command = transcript
        && (message["model"] == "command" || delivery)
        && operation
            .strip_prefix("command-reply:")
            .and_then(|value| value.rsplit_once(':'))
            .is_some_and(|(command, reply)| !command.is_empty() && !reply.is_empty());
    let notice = mirror["kind"] == "plugin-notice"
        && ["pluginId", "type"].iter().all(|field| {
            mirror[*field]
                .as_str()
                .is_some_and(|value| !value.trim().is_empty())
        });
    let sourced = source.is_some()
        || mirror.get("sourceTurnId").is_some()
        || mirror.get("runId").is_some()
        || message["openclawAutomation"].get("runId").is_some();
    command || notice || sourced
}

#[derive(Debug)]
enum HistoryRecovery {
    Complete(Vec<Value>),
    SourceReply(Vec<Value>),
    CheckTerminalReceipt,
}

fn reply_recovery_candidate(
    messages: &[Value],
    key: &str,
) -> Result<Option<HistoryRecovery>, String> {
    let mut ordered = messages
        .iter()
        .map(|message| recovery_position(message).map(|position| (position, message)))
        .collect::<Result<Vec<_>, _>>()?;
    ordered.sort_by_key(|(position, _)| position.raw_seq);
    let mut anchor: Option<(&RecoveryPosition<'_>, &Value)> = None;
    let user_key = format!("{key}:user");
    let assistant_key = format!("{key}:assistant");
    for (position, message) in &ordered {
        if message["role"] == "user"
            && recovery_identity_matches(
                &[
                    message.get("idempotencyKey"),
                    message["__openclaw"].get("idempotencyKey"),
                ],
                &user_key,
            )?
        {
            if anchor.is_some_and(|(previous, value)| {
                previous.id != position.id
                    || previous.raw_seq != position.raw_seq
                    || value != *message
            }) {
                return Err("Gateway history returned conflicting user turn anchors.".to_string());
            }
            anchor = Some((position, message));
        }
    }
    let mut recovered = Vec::new();
    let mut has_displayable = false;
    let mut identities = HashMap::new();
    for (position, message) in &ordered {
        let failed = is_history_failure_notice(message);
        if !failed
            && (!is_assistant_history_output(message)
                || message["openclawDeliveryMirror"]["kind"] == "model-fallback")
        {
            continue;
        }
        let keys = history_reply_keys(message);
        let same_write = recovery_identity_matches(&keys[1..], &assistant_key)?;
        if failed {
            if !recovery_identity_matches(
                &[message["openclawRunError"].get("runId"), keys[0]],
                key,
            )? {
                continue;
            }
        } else if same_write || message.get("openclawAbort").is_some() {
            // The saved partial names the stopped run and has a separate transcript write key.
            let abort = &message["openclawAbort"];
            let same_run = recovery_identity_matches(&[abort.get("runId"), keys[0]], key)?;
            if !same_run && !same_write && !recovery_identity_matches(&keys, key)? {
                continue;
            }
            if abort["runId"] != key || !same_write || !is_completed_history_reply(message) {
                return Err("Gateway history could not confirm the stopped reply.".into());
            }
        } else if is_source_reply_history_message(message, key)
            || message["__openclaw"].get("mirrorOrigin").is_some()
            || keys[1]
                .or(keys[2])
                .and_then(Value::as_str)
                .is_some_and(|key| key.starts_with("cli-assistant:"))
        {
            let [run, metadata_key, write_key] = keys;
            if run.and_then(Value::as_str) != Some(key) {
                continue;
            }
            if metadata_key.zip(write_key).is_some_and(|(a, b)| a != b) {
                return Err("Gateway history returned conflicting reply identities.".into());
            }
        } else if !recovery_identity_matches(&keys, key)? {
            continue;
        }
        reject_incomplete_history_message(message)?;
        let Some((anchor, _)) = anchor else { continue };
        if position.source != anchor.source {
            return Err("Gateway history changed during reply recovery.".to_string());
        }
        if position.raw_seq <= anchor.raw_seq {
            continue;
        }
        if message.get("stopReason").and_then(Value::as_str) == Some("error") {
            return Err("Gateway history contains a failed reply.".to_string());
        }
        // A projected commentary item and the final row can share the transcript ID.
        let identity = (
            position.id,
            message["openclawStreamFallback"]["itemId"].as_str(),
        );
        if let Some(previous) = identities.insert(identity, message) {
            if previous != message {
                return Err("Gateway history returned conflicting reply records.".to_string());
            }
            continue;
        }
        let content = history_reply_content(message);
        if failed || content != HistoryReplyContent::None {
            has_displayable |= content == HistoryReplyContent::Displayable;
            let mut recovered_message = (*message).clone();
            if is_source_reply_history_message(message, key) {
                recovered_message["quickChatSourceReply"] = Value::Bool(true);
            } else if let Some(row) = recovered_message.as_object_mut() {
                row.remove("quickChatSourceReply");
            }
            recovered.push(recovered_message);
        }
    }
    if recovered.last().is_some_and(|message| {
        is_completed_history_reply(message) || is_history_failure_notice(message)
    }) {
        return Ok(Some(HistoryRecovery::Complete(recovered)));
    }
    if recovered.last().is_some_and(|message| {
        is_source_reply_history_message(message, key)
            && message["openclawDeliveryMirror"]["final"] != false
            && message["stopReason"] == "stop"
            && message.get("openclawStreamFallback").is_none()
            && history_reply_content(message) == HistoryReplyContent::Displayable
    }) {
        return Ok(Some(HistoryRecovery::SourceReply(recovered)));
    }
    if has_displayable {
        return Ok(None);
    }
    // Steering can add a user input to the same run. Examine later assistant rows
    // even when another user message follows the anchor.
    let unambiguous = anchor.is_some_and(|(anchor, _)| {
        ordered
            .iter()
            .skip_while(|(position, _)| position.raw_seq <= anchor.raw_seq)
            .filter(|(_, message)| is_assistant_history_output(message))
            .all(|(_, message)| {
                let mirror = &message["openclawDeliveryMirror"];
                let references_turn = [
                    "sourceAssistantMessageId",
                    "sourceMessageId",
                    "sourceTurnId",
                ]
                .iter()
                .filter_map(|field| mirror[*field].as_str())
                .any(|id| id == anchor.id || identities.contains_key(&(id, None)));
                !references_turn && allows_terminal_receipt_check(message, key)
            })
    });
    Ok(unambiguous.then_some(HistoryRecovery::CheckTerminalReceipt))
}

fn resolve_selected_agent(
    pinned: Option<&str>,
    agents: &[QuickChatAgent],
    on_missing: MissingSelection,
) -> Result<Option<QuickChatAgent>, String> {
    if let Some(id) = pinned {
        if let Some(agent) = agents.iter().find(|agent| agent.id == id) {
            return Ok(Some(agent.clone()));
        }
        if on_missing == MissingSelection::Fail {
            return Err("The selected agent is no longer available.".to_string());
        }
    }
    Ok(agents.iter().find(|agent| agent.is_default).cloned())
}

fn non_empty(value: Option<String>) -> Option<String> {
    value
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

fn build_agents(catalog: &AgentsListResult) -> Result<Vec<QuickChatAgent>, String> {
    let agents = catalog
        .agents
        .iter()
        .filter(|summary| summary.kind.as_deref() != Some("system"))
        .map(|summary| {
            let id = summary.id.clone();
            let identity = summary.identity.as_ref();
            let name = non_empty(identity.and_then(|identity| identity.name.clone()))
                .or_else(|| non_empty(summary.name.clone()))
                .unwrap_or_else(|| id.clone());
            QuickChatAgent {
                id,
                name,
                emoji: non_empty(identity.and_then(|identity| identity.emoji.clone())),
                avatar_url: non_empty(identity.and_then(|identity| identity.avatar_url.clone())),
                is_default: !catalog.selection_required && summary.id == catalog.default_id,
            }
        })
        .collect::<Vec<_>>();
    if agents.is_empty() {
        Err("OpenClaw did not report any selectable agents.".to_string())
    } else if catalog.selection_required || agents.iter().any(|agent| agent.is_default) {
        Ok(agents)
    } else {
        Err("OpenClaw did not report a default agent.".to_string())
    }
}

fn parse_shortcut(accelerator: &str) -> Result<Shortcut, String> {
    accelerator
        .parse::<Shortcut>()
        .map_err(|error| format!("Invalid shortcut \"{accelerator}\": {error}"))
}

fn validate_quickchat_shortcut(
    accelerator: &str,
    existing_shortcut: Option<Shortcut>,
) -> Result<Shortcut, String> {
    let shortcut = parse_shortcut(accelerator)?;
    if Some(shortcut) == existing_shortcut {
        return Ok(shortcut);
    }
    for reserved in [NEW_SESSION_SHORTCUT, WEB_NEW_SESSION_SHORTCUT] {
        let reserved =
            parse_shortcut(reserved).expect("the built-in New Session shortcuts must be valid");
        if shortcut == reserved {
            return Err(format!(
                "Shortcut \"{accelerator}\" is reserved for New Session in the main window."
            ));
        }
    }
    Ok(shortcut)
}

fn shortcut_preference_from_path(path: &Path) -> QuickChatShortcutPreference {
    let configured = fs::read_to_string(path)
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    if let Some(accelerator) = configured {
        // v2026.10.4 allowed a saved Cmd/Ctrl+N binding. Keep that explicit choice
        // until the user changes it; new assignments cannot claim either session chord.
        let previously_allowed = parse_shortcut(NEW_SESSION_SHORTCUT)
            .expect("the built-in New Session shortcut must be valid");
        if let Ok(shortcut) = validate_quickchat_shortcut(&accelerator, Some(previously_allowed)) {
            return QuickChatShortcutPreference {
                accelerator,
                shortcut,
            };
        }
    }
    default_shortcut_preference()
}

fn default_shortcut_preference() -> QuickChatShortcutPreference {
    QuickChatShortcutPreference {
        accelerator: QUICKCHAT_SHORTCUT.to_string(),
        shortcut: parse_shortcut(QUICKCHAT_SHORTCUT)
            .expect("the built-in Quick Chat shortcut must be valid"),
    }
}

fn persist_shortcut_preference(path: &Path, accelerator: Option<&str>) -> std::io::Result<()> {
    match accelerator {
        Some(accelerator) => {
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent)?;
            }
            fs::write(path, accelerator.as_bytes())
        }
        None => match fs::remove_file(path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(error),
        },
    }
}

fn quickchat_config_file(
    app: &impl Manager<tauri::Wry>,
    filename: &str,
) -> Result<PathBuf, String> {
    app.path()
        .app_config_dir()
        .map(|path| path.join(filename))
        .map_err(|error| format!("Could not resolve Quick Chat preference path: {error}"))
}

pub(crate) fn load_shortcut_preference(
    app: &impl Manager<tauri::Wry>,
) -> QuickChatShortcutPreference {
    match quickchat_config_file(app, QUICKCHAT_SHORTCUT_FILE) {
        Ok(path) => shortcut_preference_from_path(&path),
        Err(error) => {
            eprintln!("{error}");
            default_shortcut_preference()
        }
    }
}

fn quickchat_shortcut_disabled_marker(app: &impl Manager<tauri::Wry>) -> Option<PathBuf> {
    match app.path().app_config_dir() {
        Ok(path) => Some(path.join(QUICKCHAT_SHORTCUT_DISABLED_MARKER)),
        Err(error) => {
            eprintln!("Could not resolve Quick Chat shortcut preference path: {error}");
            None
        }
    }
}

pub(crate) fn quickchat_shortcut_marker_exists(path: &Path) -> bool {
    match path.try_exists() {
        Ok(exists) => exists,
        Err(error) => {
            eprintln!("Could not read Quick Chat shortcut preference: {error}");
            false
        }
    }
}

pub(crate) fn quickchat_shortcut_enabled(app: &impl Manager<tauri::Wry>) -> bool {
    !quickchat_shortcut_disabled_marker(app)
        .as_deref()
        .is_some_and(quickchat_shortcut_marker_exists)
}

pub(crate) fn persist_quickchat_shortcut_state(app: &AppHandle, registered: bool) {
    let Some(marker) = quickchat_shortcut_disabled_marker(app) else {
        return;
    };
    let result = persist_shortcut_preference(&marker, (!registered).then_some(""));
    if let Err(error) = result {
        eprintln!("Could not persist Quick Chat shortcut preference: {error}");
    }
}

pub fn quickchat_position(
    monitor_pos: (f64, f64),
    monitor_size: (f64, f64),
    window_size: (f64, f64),
) -> (f64, f64) {
    let max_x = monitor_pos.0 + (monitor_size.0 - window_size.0).max(0.0);
    let max_y = monitor_pos.1 + (monitor_size.1 - window_size.1).max(0.0);
    let x = monitor_pos.0 + (monitor_size.0 - window_size.0).max(0.0) / 2.0;
    let y = monitor_pos.1 + monitor_size.1 * 0.22;
    (x.clamp(monitor_pos.0, max_x), y.clamp(monitor_pos.1, max_y))
}

fn ensure_quickchat_window(app: &AppHandle) -> Result<Window, String> {
    // Widget children make Quick Chat multi-WebView; the native window remains its stable owner.
    if let Some(window) = app.get_window(QUICKCHAT_LABEL) {
        app.state::<GatewayClient>().activate(app.clone());
        return Ok(window);
    }
    let window = WebviewWindowBuilder::new(
        app,
        QUICKCHAT_LABEL,
        WebviewUrl::App("quickchat.html".into()),
    )
    .title("Quick Chat")
    .inner_size(QUICKCHAT_WIDTH, QUICKCHAT_COMPACT_WINDOW_HEIGHT)
    .decorations(false)
    .transparent(true)
    .always_on_top(true)
    .skip_taskbar(true)
    .resizable(cfg!(target_os = "linux"))
    .visible(false)
    .build()
    .map_err(|error| format!("Could not create Quick Chat window: {error}"))?;
    #[cfg(target_os = "linux")]
    crate::quickchat_widgets::install_widget_escape_handler(&window)?;
    app.state::<GatewayClient>().activate(app.clone());
    Ok(window.as_ref().window())
}

pub(crate) fn set_quickchat_size(window: &Window, height: f64) -> tauri::Result<()> {
    // Tao applies GTK's non-resizable flag after the compositor's first configure.
    // Pin both bounds before showing and on each resize so it can't freeze a tile size.
    #[cfg(target_os = "linux")]
    {
        let width = Some(tauri::LogicalUnit::new(QUICKCHAT_WIDTH).into());
        let height = Some(tauri::LogicalUnit::new(height).into());
        window.set_size_constraints(tauri::WindowSizeConstraints {
            min_width: width,
            max_width: width,
            min_height: height,
            max_height: height,
        })?;
    }
    window.set_size(LogicalSize::new(QUICKCHAT_WIDTH, height))
}

/// Re-express a window's physical size in a target monitor's physical pixels.
///
/// `inner_size()` reports physical pixels at the scale of the monitor the
/// window is on *now*, while `work_area()` is physical pixels of the monitor we
/// are about to move to. Comparing them directly misplaces Quick Chat across a
/// mixed-DPI boundary: a 640pt window on a 2x display reports 1280px, so
/// centring it on a 1x display uses double its real width. Scales that are
/// equal (the single-monitor case) give a ratio of 1 and change nothing.
pub(crate) fn quickchat_target_size(
    window_physical: (f64, f64),
    window_scale: f64,
    monitor_scale: f64,
) -> (f64, f64) {
    let usable = |scale: f64| scale.is_finite() && scale > 0.0;
    if !usable(window_scale) || !usable(monitor_scale) {
        return window_physical;
    }
    let ratio = monitor_scale / window_scale;
    (window_physical.0 * ratio, window_physical.1 * ratio)
}

pub(crate) fn position_quickchat(app: &AppHandle, window: &Window) -> Result<(), String> {
    let monitor = app
        .cursor_position()
        .ok()
        .and_then(|cursor| app.monitor_from_point(cursor.x, cursor.y).ok().flatten())
        .or_else(|| app.primary_monitor().ok().flatten())
        .or_else(|| window.current_monitor().ok().flatten())
        .ok_or_else(|| "Could not determine a monitor for Quick Chat.".to_string())?;
    let work_area = monitor.work_area();
    let window_size = window
        .inner_size()
        .map_err(|error| format!("Could not read Quick Chat size: {error}"))?;
    let window_scale = window
        .scale_factor()
        .map_err(|error| format!("Could not read Quick Chat scale: {error}"))?;
    let target_size = quickchat_target_size(
        (window_size.width as f64, window_size.height as f64),
        window_scale,
        monitor.scale_factor(),
    );
    let (x, y) = quickchat_position(
        (work_area.position.x as f64, work_area.position.y as f64),
        (work_area.size.width as f64, work_area.size.height as f64),
        target_size,
    );
    window
        .set_position(PhysicalPosition::new(x.round() as i32, y.round() as i32))
        .map_err(|error| format!("Could not position Quick Chat: {error}"))
}

pub fn request_hide(app: &AppHandle) {
    app.state::<QuickChatState>()
        .hide_requested
        .store(true, Ordering::SeqCst);
    let _ = app.emit_to(QUICKCHAT_LABEL, "quickchat:hide-requested", ());
}

pub fn toggle_quickchat(app: &AppHandle) {
    if let Some(window) = app.get_window(QUICKCHAT_LABEL) {
        if window.is_visible().unwrap_or(false) {
            request_hide(app);
            return;
        }
    }
    if let Err(error) = show_quickchat(app) {
        eprintln!("Quick Chat unavailable: {error}");
    }
}

fn show_quickchat(app: &AppHandle) -> Result<(), String> {
    let window = ensure_quickchat_window(app)?;
    app.state::<GatewayClient>().resume_paused_reconnect();
    set_quickchat_size(&window, QUICKCHAT_COMPACT_WINDOW_HEIGHT)
        .map_err(|error| format!("Could not reset Quick Chat size: {error}"))?;
    position_quickchat(app, &window)?;
    app.state::<QuickChatState>()
        .hide_requested
        .store(false, Ordering::SeqCst);
    window
        .show()
        .map_err(|error| format!("Could not show Quick Chat: {error}"))?;
    if let Err(error) = window.set_focus() {
        // X11 focus-stealing prevention can reject the focus grab; retract the bar
        // instead of leaving an unfocusable always-on-top window on screen. If even
        // hide fails, destroy the window rather than strand it; the next toggle rebuilds.
        app.state::<QuickChatState>()
            .hide_requested
            .store(true, Ordering::SeqCst);
        if window.hide().is_err() {
            let _ = window.destroy();
        }
        return Err(format!("Could not focus Quick Chat: {error}"));
    }
    window
        .emit("quickchat:shown", ())
        .map_err(|error| format!("Could not activate Quick Chat: {error}"))
}

// Commands take the calling WebView, not WebviewWindow: once widgets are attached the
// host becomes multi-WebView and Tauri intentionally rejects WebviewWindow command args.
pub(crate) fn require_quickchat_webview(webview: &Webview) -> Result<(), String> {
    if webview.label() == QUICKCHAT_LABEL && webview.window().label() == QUICKCHAT_LABEL {
        Ok(())
    } else {
        Err("Quick Chat command is available only to the Quick Chat webview.".to_string())
    }
}

#[tauri::command]
pub async fn quickchat_agents(
    webview: Webview,
    gateway: State<'_, GatewayClient>,
    state: State<'_, QuickChatState>,
) -> Result<Vec<QuickChatAgent>, String> {
    require_quickchat_webview(&webview)?;
    state
        .agent_catalog(gateway.inner(), false)
        .await
        .map(|(_, agents)| agents)
}

#[tauri::command]
pub async fn quickchat_identity(
    webview: Webview,
    gateway: State<'_, GatewayClient>,
    state: State<'_, QuickChatState>,
) -> Result<Option<QuickChatIdentity>, String> {
    require_quickchat_webview(&webview)?;
    state
        .selected_agent(gateway.inner(), MissingSelection::FallBackToDefault, false)
        .await
        .map(|(agent, _)| agent)
}

#[tauri::command]
pub async fn quickchat_select_agent(
    webview: Webview,
    gateway: State<'_, GatewayClient>,
    state: State<'_, QuickChatState>,
    agent_id: String,
) -> Result<QuickChatIdentity, String> {
    require_quickchat_webview(&webview)?;
    state.select_agent(gateway.inner(), &agent_id).await
}

#[tauri::command]
pub async fn quickchat_send(
    webview: Webview,
    gateway: State<'_, GatewayClient>,
    state: State<'_, QuickChatState>,
    message: String,
    displayed_recipient: Option<QuickChatRecipient>,
    expected_reply: Option<ExpectedReply>,
) -> Result<QuickChatReply, Value> {
    require_quickchat_webview(&webview)?;
    state
        .send(
            gateway.inner(),
            message,
            displayed_recipient.as_ref(),
            expected_reply,
        )
        .await
}

#[tauri::command]
pub async fn quickchat_recover_reply(
    webview: Webview,
    gateway: State<'_, GatewayClient>,
    state: State<'_, QuickChatState>,
    run_id: String,
) -> Result<Vec<Value>, String> {
    require_quickchat_webview(&webview)?;
    let reply = state
        .acknowledged_reply
        .lock()
        .map_err(|_| "Quick Chat reply is unavailable.")?
        .as_ref()
        .filter(|reply| reply.run_id() == Some(run_id.as_str()))
        .cloned()
        .ok_or("No matching Quick Chat reply.")?;
    state
        .recover_reply(&gateway, &reply, None, Instant::now() + RECOVERY_TIMEOUT)
        .await
}

#[tauri::command]
pub async fn quickchat_confirm_silent_reply(
    webview: Webview,
    gateway: State<'_, GatewayClient>,
    run_id: String,
    gateway_generation: GatewayGeneration,
) -> Result<bool, String> {
    require_quickchat_webview(&webview)?;
    Ok(gateway
        .confirm_terminal_reply(run_id, gateway_generation)
        .await?
        == Some(ConfirmedTerminalReply::Silent))
}

#[tauri::command]
pub fn quickchat_shortcut(
    webview: Webview,
    state: State<'_, QuickChatState>,
) -> Result<QuickChatShortcutStatus, String> {
    require_quickchat_webview(&webview)?;
    state.shortcut_status()
}

#[tauri::command]
pub fn quickchat_set_shortcut(
    webview: Webview,
    app: AppHandle,
    desktop: State<'_, DesktopState>,
    state: State<'_, QuickChatState>,
    accelerator: Option<String>,
) -> Result<QuickChatShortcutStatus, String> {
    require_quickchat_webview(&webview)?;
    if !state.shortcuts_supported {
        return state.shortcut_status();
    }

    let configured = non_empty(accelerator);
    let candidate_accelerator = configured
        .clone()
        .unwrap_or_else(|| QUICKCHAT_SHORTCUT.to_string());
    let current = state.active_shortcut()?;
    let candidate = validate_quickchat_shortcut(&candidate_accelerator, Some(current.shortcut))?;
    let preference_path = quickchat_config_file(&app, QUICKCHAT_SHORTCUT_FILE)?;
    let manager = app.global_shortcut();
    let current_registered = manager.is_registered(current.shortcut);
    let should_register = quickchat_shortcut_enabled(&app);
    let candidate_already_registered = current.shortcut == candidate && current_registered;

    if !candidate_already_registered {
        manager.register(candidate).map_err(|error| {
            format!("Could not register shortcut \"{candidate_accelerator}\": {error}")
        })?;
    }
    if current.shortcut != candidate && current_registered {
        if let Err(error) = manager.unregister(current.shortcut) {
            let _ = manager.unregister(candidate);
            return Err(format!(
                "Could not replace shortcut \"{}\": {error}",
                current.accelerator
            ));
        }
    }
    if !should_register {
        if let Err(error) = manager.unregister(candidate) {
            if current.shortcut != candidate && current_registered {
                let _ = manager.register(current.shortcut);
            }
            return Err(format!(
                "Could not finish validating shortcut \"{candidate_accelerator}\": {error}"
            ));
        }
    }

    if let Err(error) = persist_shortcut_preference(&preference_path, configured.as_deref()) {
        if manager.is_registered(candidate) {
            let _ = manager.unregister(candidate);
        }
        if current_registered && !manager.is_registered(current.shortcut) {
            let _ = manager.register(current.shortcut);
        }
        return Err(format!("Could not save the Quick Chat shortcut: {error}"));
    }

    let registered = should_register && manager.is_registered(candidate);
    state.set_active_shortcut(candidate_accelerator, candidate, registered);
    desktop.set_quickchat_shortcut_checked(registered);
    state.shortcut_status()
}

#[tauri::command]
pub fn quickchat_set_expanded(webview: Webview, expanded: bool) -> Result<(), String> {
    require_quickchat_webview(&webview)?;
    let window = webview.window();
    let height = if expanded {
        QUICKCHAT_TEXT_WINDOW_HEIGHT
    } else {
        QUICKCHAT_COMPACT_WINDOW_HEIGHT
    };
    set_quickchat_size(&window, height)
        .map_err(|error| format!("Could not resize Quick Chat: {error}"))?;
    position_quickchat(window.app_handle(), &window)
}

#[tauri::command]
pub async fn quickchat_activate(
    webview: Webview,
    state: State<'_, QuickChatState>,
    session_id: String,
    renderer_epoch: u64,
    generation: u64,
) -> Result<bool, String> {
    require_quickchat_webview(&webview)?;
    state
        .widget_state()
        .set_visible(
            &webview.window(),
            true,
            &session_id,
            renderer_epoch,
            generation,
            &state.hide_requested,
        )
        .await
}

#[tauri::command]
pub async fn quickchat_hide(
    webview: Webview,
    session_id: String,
    renderer_epoch: u64,
    generation: u64,
) -> Result<bool, String> {
    require_quickchat_webview(&webview)?;
    let window = webview.window();
    let app = window.app_handle();
    let state = app.state::<QuickChatState>();
    state
        .widget_state()
        .set_visible(
            &window,
            false,
            &session_id,
            renderer_epoch,
            generation,
            &state.hide_requested,
        )
        .await
}

#[tauri::command]
pub async fn quickchat_ready(
    webview: Webview,
    gateway: State<'_, GatewayClient>,
    state: State<'_, QuickChatState>,
    session_id: String,
    renderer_epoch: u64,
) -> Result<bool, String> {
    require_quickchat_webview(&webview)?;
    if !state
        .widget_state()
        .start_session(&webview, &session_id, renderer_epoch)
        .await?
    {
        return Ok(false);
    }
    gateway.emit_current_state(&webview)?;
    Ok(!state.hide_requested.load(Ordering::SeqCst))
}

#[tauri::command]
pub async fn quickchat_show_dashboard(
    webview: Webview,
    app: AppHandle,
    state: State<'_, QuickChatState>,
    run_id: Option<String>,
) -> Result<(), String> {
    require_quickchat_webview(&webview)?;
    let keep_reply = cfg!(target_os = "linux")
        && run_id.is_some()
        && state
            .acknowledged_reply
            .lock()
            .map_err(|_| "Quick Chat reply is unavailable.")?
            .as_ref()
            .is_some_and(|run| run.side_question && run.run_id() == run_id.as_deref());
    let handle = app.clone();
    let (reply, result) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let _ = reply.send(crate::gateway_windows::show_primary(&handle, !keep_reply));
    })
    .map_err(|error| error.to_string())?;
    result
        .await
        .map_err(|_| "The Primary Gateway window closed.".to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gateway_ws::tests::RpcFixture;
    use serde_json::json;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn start_send(
        state: &QuickChatState,
        fixture: &RpcFixture,
        message: &str,
    ) -> tokio::task::JoinHandle<Result<QuickChatReply, Value>> {
        start_send_to(state, fixture, message, "work")
    }

    fn start_send_to(
        state: &QuickChatState,
        fixture: &RpcFixture,
        message: &str,
        displayed_agent_id: &'static str,
    ) -> tokio::task::JoinHandle<Result<QuickChatReply, Value>> {
        let state = state.clone();
        let gateway = fixture.client.clone();
        let message = message.to_string();
        tokio::spawn(async move {
            state
                .send(
                    &gateway,
                    message,
                    Some(&recipient(&gateway, displayed_agent_id)),
                    None,
                )
                .await
        })
    }

    fn recipient(gateway: &GatewayClient, agent_id: &str) -> QuickChatRecipient {
        QuickChatRecipient {
            agent_id: agent_id.into(),
            gateway: gateway
                .configuration(gateway.generation())
                .unwrap()
                .identity(),
        }
    }

    async fn answer_catalog(fixture: &mut RpcFixture) {
        fixture
            .request("agents.list")
            .await
            .1
            .send(Ok(json!({
                "defaultId": "work", "mainKey": "main", "scope": "global",
                "agents": [{"id": "work", "name": "Work"}],
            })))
            .unwrap();
    }

    #[tokio::test]
    async fn refreshed_default_cannot_redirect_a_draft_from_the_displayed_agent() {
        let mut fixture = RpcFixture::new().await;
        let state = QuickChatState::new(true);
        let sending = start_send(&state, &fixture, "draft for Work");
        fixture
            .request("agents.list")
            .await
            .1
            .send(Ok(json!({
                "defaultId": "personal", "mainKey": "main", "scope": "per-sender",
                "agents": [{"id": "personal"}],
            })))
            .unwrap();
        tokio::select! {
            result = sending => {
                let identity = result.unwrap().unwrap_err();
                assert_eq!(identity["recipient"]["agentId"], "personal");
            },
            (request, _) = fixture.request("chat.send") => {
                panic!("redirected draft to {}", request["params"]["sessionKey"]);
            }
        }
        fixture.no_request().await;
    }

    #[tokio::test]
    async fn refreshed_catalog_cannot_redirect_a_stop_from_the_streaming_reply() {
        for (displayed, scope, changed_gateway) in [
            ("writer", "global", false),
            ("work", "per-sender", false),
            ("work", "global", true),
        ] {
            let mut fixture = RpcFixture::new().await;
            let state = QuickChatState::new(true);
            let gateway = fixture.client.clone();
            let warming = tokio::spawn(async move { gateway.agents_list(false).await });
            answer_catalog(&mut fixture).await;
            warming.await.unwrap().unwrap();

            let gateway = fixture.client.clone();
            let expected = ExpectedReply {
                target: routing_target("global", "work", "main"),
                gateway_generation: gateway.generation(),
                retry_run_id: Some("original-run".into()),
            };
            let displayed_recipient = recipient(&gateway, displayed);
            if changed_gateway {
                fixture.reconfigure("/other", None).await;
            }
            let sending = tokio::spawn(async move {
                state
                    .send(
                        &gateway,
                        "/stop".into(),
                        Some(&displayed_recipient),
                        Some(expected),
                    )
                    .await
            });
            fixture
                .request("agents.list")
                .await
                .1
                .send(Ok(json!({
                    "defaultId": displayed, "mainKey": "main", "scope": scope,
                    "agents": [{"id": displayed}],
                })))
                .unwrap();
            tokio::select! {
                result = sending => {
                    let error = result.unwrap().unwrap_err();
                    assert!(error.as_str().unwrap().contains("Open the original chat"), "{error}");
                },
                _ = fixture.request("chat.send") => panic!("redirected /stop"),
            }
        }
    }

    #[tokio::test]
    async fn catalog_completion_cannot_relabel_a_draft_after_route_replacement() {
        for replacements in [1, 2] {
            let mut fixture = RpcFixture::new().await;
            let state = QuickChatState::new(true);
            let sending = start_send(&state, &fixture, "original draft");
            let (_, reply) = fixture.request("agents.list").await;
            for _ in 0..replacements {
                fixture.replace_route();
            }
            reply
                .send(Ok(json!({
                    "defaultId": "work", "mainKey": "main", "scope": "global",
                    "agents": [{"id": "work"}],
                })))
                .unwrap();
            assert!(sending.await.unwrap().is_err());
            fixture.no_request().await;
            assert!(fixture.chat_frames().is_empty());
        }
    }

    #[tokio::test]
    async fn retry_after_reconnect_replaces_only_the_confirmed_cancelled_send() {
        let mut fixture = RpcFixture::new().await;
        let state = QuickChatState::new(true);
        let owner = fixture.client.generation();
        let first = start_send(&state, &fixture, "same draft");
        answer_catalog(&mut fixture).await;
        let (request, reply) = fixture.request("chat.send").await;
        let original = request["params"].clone();
        drop(reply); // Close the real fixture transport without acknowledging this send.
        assert!(first.await.unwrap().is_err());
        fixture.reconnect().await;
        assert_eq!(fixture.client.generation(), owner);
        let redirected = start_send_to(&state, &fixture, "same draft", "writer");
        fixture
            .request("agents.list")
            .await
            .1
            .send(Ok(json!({
                "defaultId": "writer", "mainKey": "main", "scope": "global",
                "agents": [{"id": "work", "name": "Work"}, {"id": "writer"}],
            })))
            .unwrap();
        tokio::select! {
            result = redirected => assert!(result.unwrap().is_err()),
            _ = fixture.request("chat.send") => panic!("unchanged retry sent to Writer"),
        }
        state.select_agent(&fixture.client, "work").await.unwrap();
        let retry = start_send(&state, &fixture, "same draft");
        let (request, reply) = fixture.request("chat.send").await;
        assert_eq!(request["params"], original);
        reply
            .send(Err(json!({
                "code": "INVALID_REQUEST", "message": "Rejected",
                "details": {"reason": "chat-input-cancelled"},
            })))
            .unwrap();
        let (request, reply) = fixture.request("chat.send").await;
        let replacement = request["params"].clone();
        let key = &replacement["idempotencyKey"];
        assert_ne!(key, &original["idempotencyKey"]);
        let mut expected = original;
        expected["idempotencyKey"] = key.clone();
        assert_eq!(replacement, expected);
        drop(reply); // Losing this ACK must not create a third identity.
        assert!(retry.await.unwrap().is_err());
        fixture.reconnect().await;
        let retry = start_send(&state, &fixture, "same draft");
        answer_catalog(&mut fixture).await;
        let (request, reply) = fixture.request("chat.send").await;
        assert_eq!(request["params"], replacement);
        reply
            .send(Ok(json!({"runId": key, "status": "in_flight"})))
            .unwrap();
        assert!(retry.await.unwrap().is_ok());
        fixture.no_request().await;
        assert_eq!(fixture.chat_frames().len(), 4);
    }

    #[tokio::test]
    async fn confirmed_failed_retry_replaces_identity_only_on_the_next_explicit_send() {
        let mut fixture = RpcFixture::new().await;
        let state = QuickChatState::new(true);
        let first = start_send(&state, &fixture, "same draft");
        answer_catalog(&mut fixture).await;
        let (request, reply) = fixture.request("chat.send").await;
        let original = request["params"].clone();
        drop(reply);
        assert!(first.await.unwrap().is_err());
        fixture.reconnect().await;

        for (index, error) in [
            json!({"code": "UNAVAILABLE", "message": "Failed"}),
            json!({"code": "UNAVAILABLE", "message": "Failed", "details": {"reason": "other"}}),
            json!({"code": "INVALID_REQUEST", "message": "Failed", "details": {"reason": "chat-input-failed"}}),
            json!({"code": "UNAVAILABLE", "message": "Failed", "details": {"reason": "chat-input-failed"}}),
        ]
        .into_iter()
        .enumerate()
        {
            let retry = start_send(&state, &fixture, "same draft");
            if index == 0 {
                answer_catalog(&mut fixture).await;
            }
            let (request, reply) = fixture.request("chat.send").await;
            assert_eq!(request["params"], original, "uncertain send lost its identity");
            reply.send(Err(error)).unwrap();
            tokio::select! {
                result = retry => assert_eq!(result.unwrap().unwrap_err(), "Failed"),
                _ = fixture.request("chat.send") => panic!("failed send was automatically resent"),
            }
        }

        let send = start_send(&state, &fixture, "same draft");
        let (request, reply) = fixture.request("chat.send").await;
        let replacement = request["params"].clone();
        let key = &replacement["idempotencyKey"];
        assert_ne!(
            key, &original["idempotencyKey"],
            "confirmed terminal failure must retire the key for the next explicit send"
        );
        reply
            .send(Ok(json!({"runId": key, "status": "started"})))
            .unwrap();
        assert!(send.await.unwrap().is_ok());
    }

    #[tokio::test]
    async fn acknowledged_reconnect_recovers_retained_side_answers_without_resending() {
        for (status, is_error) in [
            ("ok", false),
            ("ok", true),
            ("timeout", false),
            ("error", false),
        ] {
            let mut fixture = RpcFixture::new().await;
            let state = QuickChatState::new(true);
            let send = start_send(&state, &fixture, "/btw What is 17 times 19?");
            answer_catalog(&mut fixture).await;
            let (request, reply) = fixture.request("chat.send").await;
            let run = request["params"]["idempotencyKey"].as_str().unwrap();
            reply
                .send(Ok(json!({"runId": run, "status": "started"})))
                .unwrap();
            send.await.unwrap().unwrap();
            let ack = state.acknowledged_reply.lock().unwrap().clone().unwrap();
            fixture.reconnect().await;
            let gateway = fixture.client.clone();
            let mut recovery = Box::pin(state.recover_reply(
                &gateway,
                &ack,
                None,
                Instant::now() + RECOVERY_TIMEOUT,
            ));
            let recovered = loop {
                tokio::select! {
                    result = &mut recovery => break result,
                    (request, reply) = fixture.next_request() => {
                        let response = match request["method"].as_str().unwrap() {
                            "agent.wait" => {
                                assert_eq!(request["params"]["runId"], run);
                                if status == "ok" {
                                    json!({"runId": run, "status": status, "payloads": [{
                                        "text": "323", "btw": {"question": "What is 17 times 19?"},
                                        "isError": is_error,
                                    }]})
                                } else {
                                    json!({"runId": run, "status": status, "stopReason": "rpc"})
                                }
                            }
                            "chat.history" => history_page(json!([]), "physical", false, None),
                            method => panic!("Recovery must not send another message: {method}"),
                        };
                        reply.send(Ok(response)).unwrap();
                    }
                }
            };
            if status == "ok" {
                let expected = if is_error {
                    json!({"role": "assistant", "content": [], "openclawRunError": {"summary": "323"}})
                } else {
                    json!({"role": "assistant", "content": [{"type": "text", "text": "323"}]})
                };
                assert_eq!(recovered.unwrap(), vec![expected]);
            } else if status == "error" {
                assert_eq!(
                    recovered.unwrap(),
                    vec![json!({
                        "role": "assistant",
                        "content": [],
                        "openclawAbort": {"aborted": true, "runId": run},
                    })]
                );
            } else {
                assert!(recovered.is_err());
            }
            fixture.no_request().await;
            assert_eq!(fixture.chat_frames().len(), 1);
        }
    }

    #[tokio::test]
    async fn retry_after_reconnect_recovers_side_answers_without_history() {
        for (command, is_error) in [("/btw question", false), ("/side question", true)] {
            let mut fixture = RpcFixture::new().await;
            let state = QuickChatState::new(true);
            let first = start_send(&state, &fixture, command);
            answer_catalog(&mut fixture).await;
            let (request, reply) = fixture.request("chat.send").await;
            let original = request["params"].clone();
            let run = original["idempotencyKey"].as_str().unwrap();
            drop(reply);
            assert!(first.await.unwrap().is_err());
            fixture.reconnect().await;

            let retry = start_send(&state, &fixture, command);
            answer_catalog(&mut fixture).await;
            let (request, reply) = fixture.request("chat.send").await;
            assert_eq!(request["params"], original);
            reply.send(Ok(json!({
                "runId": run, "status": "ok",
                "result": {"payloads": [{
                    "text": "Original side result", "btw": {"question": "question"}, "isError": is_error,
                }]},
            }))).unwrap();
            let recovered = tokio::select! {
                result = retry => result.unwrap().unwrap().recovered_messages.unwrap(),
                _ = fixture.request("chat.history") => panic!("Side answers cannot be recovered from history"),
            };
            let expected = if is_error {
                json!({"role": "assistant", "content": [], "openclawRunError": {"summary": "Original side result"}})
            } else {
                json!({"role": "assistant", "content": [{"type": "text", "text": "Original side result"}]})
            };
            assert_eq!(recovered, vec![expected]);
            assert!(state.retry_identity.lock().unwrap().is_none());
            fixture.no_request().await;
            assert_eq!(fixture.chat_frames().len(), 2);
        }
    }

    #[tokio::test]
    async fn retry_after_reconnect_recovers_a_stopped_send_without_resending() {
        assert_stopped_retry("same draft", true).await;
        assert_stopped_retry("/btw question", false).await;
        assert_stopped_retry("/SIDE: question", false).await;
    }

    async fn assert_stopped_retry(draft: &str, expect_history: bool) {
        let mut fixture = RpcFixture::new().await;
        let state = QuickChatState::new(true);
        let first = start_send(&state, &fixture, draft);
        answer_catalog(&mut fixture).await;
        let (request, reply) = fixture.request("chat.send").await;
        let original = request["params"].clone();
        let run = original["idempotencyKey"].as_str().unwrap();
        drop(reply);
        assert!(first.await.unwrap().is_err());
        fixture.reconnect().await;

        let retry = start_send(&state, &fixture, draft);
        answer_catalog(&mut fixture).await;
        let (request, reply) = fixture.request("chat.send").await;
        assert_eq!(request["params"], original);
        reply
            .send(Ok(json!({
                "runId": run, "status": "timeout", "summary": "aborted",
            })))
            .unwrap();
        if expect_history {
            let page = history_page(json!([history_anchor(run, 1)]), "physical", false, None);
            fixture
                .request("chat.history")
                .await
                .1
                .send(Ok(page))
                .unwrap();
        }
        let (request, reply) = fixture.request("agent.wait").await;
        assert_eq!(request["params"]["runId"], run);
        reply
            .send(Ok(json!({
                "runId": run, "status": "error", "stopReason": "rpc",
            })))
            .unwrap();
        let recovered = retry.await.unwrap().unwrap().recovered_messages.unwrap();
        assert_eq!(
            recovered[0]["openclawAbort"],
            json!({"aborted": true, "runId": run})
        );
        assert!(state.retry_identity.lock().unwrap().is_none());
        fixture.no_request().await;
        assert_eq!(fixture.chat_frames().len(), 2);
    }

    #[tokio::test]
    async fn first_sends_other_rejections_and_stop_retries_do_not_send_again() {
        let mut fixture = RpcFixture::new().await;
        let state = QuickChatState::new(true);
        for (index, (draft, code, reason)) in [
            ("draft", "INVALID_REQUEST", "chat-input-cancelled"),
            ("draft", "UNAVAILABLE", "chat-input-cancelled"),
            ("draft", "INVALID_REQUEST", "other"),
            ("/STOP", "INVALID_REQUEST", "chat-input-cancelled"),
            ("/STOP", "INVALID_REQUEST", "chat-input-cancelled"),
        ]
        .into_iter()
        .enumerate()
        {
            let send = start_send(&state, &fixture, draft);
            if index == 0 {
                answer_catalog(&mut fixture).await;
            }
            let (_, reply) = fixture.request("chat.send").await;
            reply
                .send(Err(
                    json!({"code": code, "message": "Cancelled", "details": {"reason": reason}}),
                ))
                .unwrap();
            tokio::select! {
                result = send => assert_eq!(result.unwrap().unwrap_err(), "Cancelled"),
                _ = fixture.request("chat.send") => panic!("unexpected resend for {draft}: {code} / {reason}"),
            }
        }
    }

    #[tokio::test]
    async fn cached_silent_run_completes_without_a_displayable_reply() {
        for history in ["empty", "tool", "independent posts"] {
            let mut fixture = RpcFixture::new().await;
            let state = QuickChatState::new(true);
            let send = start_send(&state, &fixture, "finish silently");
            answer_catalog(&mut fixture).await;
            let (request, reply) = fixture.request("chat.send").await;
            let key = request["params"]["idempotencyKey"].as_str().unwrap();
            reply
                .send(Ok(json!({"runId": key, "status": "ok"})))
                .unwrap();

            let mut messages = vec![history_anchor(key, 1)];
            if history == "tool" {
                messages.push(history_record(
                    json!({
                        "role": "assistant", "stopReason": "toolUse", "__openclaw": {"runId": key},
                        "content": [{"type": "text", "text": ""}, {"type": "toolCall", "name": "read", "id": "call"}],
                    }),
                    2,
                ));
                messages.push(history_record(json!({
                    "role": "toolResult", "toolCallId": "call", "content": [{"type":"text", "text":"fixture"}],
                }), 3));
            }
            if history == "independent posts" {
                let mut post = json!({
                    "role": "assistant", "provider": "openclaw", "model": "gateway-injected",
                    "stopReason": "stop", "content": [{"type": "text", "text": "Separate post"}],
                });
                messages.push(history_record(post.clone(), 2));
                post["__openclaw"] = json!({"truncated": true, "reason": "display-cap"});
                messages.push(history_record(post, 3));
                messages.push(history_reply("other-run", 4, "Another run's reply"));
                messages.push(history_record(json!({
                    "role":"assistant","provider":"openclaw","api":"openclaw-transcript","model":"delivery-mirror",
                    "idempotencyKey":"independent-notice","openclawDeliveryMirror":{"kind":"plugin-notice","pluginId":"fixture","type":"update","data":{}},
                    "stopReason":"stop","content":"A background notice",
                }), 5));
                messages.push(history_record(
                    json!({
                        "role":"assistant","content":"Independent forwarded input",
                        "provenance":{"kind":"inter_session","sourceTool":"sessions_send"},
                    }),
                    6,
                ));
                for (seq, model, delivery_key, source_run) in [
                    (
                        8,
                        "command",
                        r#"command-reply:["slack","work","C1","peer"]:single"#,
                        None,
                    ),
                    (
                        9,
                        "delivery-mirror",
                        "telegram-final:agent:main:main:chat:message:0",
                        None,
                    ),
                    (
                        10,
                        "delivery-mirror",
                        "telegram-final:agent:main:main:chat:message:1",
                        Some("telegram-run"),
                    ),
                ] {
                    let mut row = json!({
                        "role": "assistant", "provider":"openclaw", "model":model, "stopReason":"stop",
                        "content":"Independent channel reply", "idempotencyKey":delivery_key,
                    });
                    if model == "command" {
                        row["api"] = json!("openclaw-transcript");
                    } else {
                        row["openclawDeliveryMirror"] =
                            json!({"kind":"channel-final","sourceMessageId":delivery_key});
                    }
                    if let Some(run) = source_run {
                        row["__openclaw"] = json!({"runId":run});
                    }
                    messages.push(history_record(row, seq));
                }
            }
            fixture
                .request("chat.history")
                .await
                .1
                .send(Ok(history_page(json!(messages), "physical", false, None)))
                .unwrap();
            let (wait, reply) = fixture.request("agent.wait").await;
            assert_eq!(wait["params"]["runId"], key);
            reply.send(Ok(json!({"runId": key, "status": "ok", "terminalReply": {"disposition": "silent"}}))).unwrap();
            assert!(send
                .await
                .unwrap()
                .unwrap()
                .recovered_messages
                .unwrap()
                .is_empty());
        }
    }

    #[tokio::test]
    async fn reconnect_recovers_only_confirmed_empty_replies() {
        for (expected, mut receipt) in [
            (
                "silent",
                json!({"status":"ok","terminalReply":{"disposition":"silent"}}),
            ),
            ("stopped", json!({"status":"error","stopReason":"rpc"})),
            ("stopped", json!({"status":"error","stopReason":"stop"})),
            ("interrupted", json!({"status":"ok","stopReason":"rpc"})),
            ("interrupted", json!({"status":"ok","stopReason":"stop"})),
            (
                "interrupted",
                json!({"status":"timeout","stopReason":"rpc"}),
            ),
            (
                "interrupted",
                json!({"status":"error","stopReason":"timeout"}),
            ),
            (
                "interrupted",
                json!({"status":"error","stopReason":"restart"}),
            ),
            (
                "interrupted",
                json!({"status":"error","stopReason":"auth-revoked"}),
            ),
            (
                "interrupted",
                json!({"status":"error","stopReason":"superseded"}),
            ),
            ("interrupted", json!({"status":"error"})),
            (
                "interrupted",
                json!({"runId":"other-run","status":"error","stopReason":"rpc"}),
            ),
            (
                "interrupted",
                json!({"runId":"other-run","status":"error","stopReason":"stop"}),
            ),
        ] {
            let mut fixture = RpcFixture::new().await;
            let state = QuickChatState::new(true);
            let send = start_send(&state, &fixture, "reply without text");
            answer_catalog(&mut fixture).await;
            let (request, reply) = fixture.request("chat.send").await;
            let run = request["params"]["idempotencyKey"].as_str().unwrap();
            reply
                .send(Ok(json!({"runId": run, "status": "started"})))
                .unwrap();
            let ack = send.await.unwrap().unwrap().send;
            fixture.reconnect().await;
            let gateway = fixture.client.clone();
            let recover =
                state.recover_reply(&gateway, &ack, None, Instant::now() + RECOVERY_TIMEOUT);
            if receipt.get("runId").is_none() {
                receipt["runId"] = json!(run);
            }
            let serve = async {
                fixture
                    .request("agent.wait")
                    .await
                    .1
                    .send(Ok(json!({"runId": run, "status": "timeout"})))
                    .unwrap();
                let mut page =
                    history_page(json!([history_anchor(run, 1)]), "physical", false, None);
                page["sessionInfo"] =
                    json!({"hasActiveRun": true, "activeRunIds": ["another-run"]});
                fixture
                    .request("chat.history")
                    .await
                    .1
                    .send(Ok(page))
                    .unwrap();
                let (wait, reply) = fixture.request("agent.wait").await;
                assert_eq!(wait["params"]["runId"], run);
                reply.send(Ok(receipt)).unwrap();
            };
            let (messages, ()) = tokio::join!(recover, serve);
            match expected {
                "silent" => assert!(messages.unwrap().is_empty()),
                "stopped" => {
                    let messages = messages.unwrap();
                    assert_eq!(messages.len(), 1);
                    assert_eq!(
                        messages[0]["openclawAbort"],
                        json!({"aborted":true,"runId":run})
                    );
                    assert_eq!(messages[0]["content"], json!([]));
                }
                _ => assert!(messages.is_err()),
            }
        }
    }

    #[tokio::test]
    async fn an_unattributed_tool_handoff_failure_blocks_silent_recovery() {
        let mut fixture = RpcFixture::new().await;
        let state = QuickChatState::new(true);
        let send = start_send(&state, &fixture, "finish silently");
        answer_catalog(&mut fixture).await;
        let (request, ack) = fixture.request("chat.send").await;
        let key = request["params"]["idempotencyKey"].as_str().unwrap();
        ack.send(Ok(json!({"runId":key, "status":"ok"}))).unwrap();
        let handoff = history_record(
            json!({
                "role":"assistant", "api":"openclaw-transcript", "provider":"openclaw", "model":"delivery-mirror",
                "stopReason":"stop", "idempotencyKey":"tool-handoff:6bc210e0-f2cc-40dd-90f9-5ba97bd60350:undelivered",
                "content":[{"type":"text","text":"The tool could not continue this conversation automatically."}],
            }),
            2,
        );
        fixture
            .request("chat.history")
            .await
            .1
            .send(Ok(history_page(
                json!([history_anchor(key, 1), handoff]),
                "physical",
                false,
                None,
            )))
            .unwrap();
        tokio::select! {
            result = send => assert!(result.unwrap().unwrap_err().as_str().unwrap().contains("without sending again")),
            _ = fixture.request("agent.wait") => panic!("a handoff write key is not a source run identity"),
        }
        assert_eq!(fixture.chat_frames().len(), 1);
    }

    #[tokio::test]
    async fn stop_receipt_finishes_the_send_without_starting_a_reply() {
        for (aborted, run_ids) in [(true, vec!["another-run"]), (false, vec![])] {
            let mut fixture = RpcFixture::new().await;
            let state = QuickChatState::new(true);
            let sending = start_send(&state, &fixture, "/stop");
            answer_catalog(&mut fixture).await;
            let (_, reply) = fixture.request("chat.send").await;
            reply
                .send(Ok(
                    json!({ "ok": true, "aborted": aborted, "runIds": run_ids }),
                ))
                .unwrap();
            let receipt = serde_json::to_value(sending.await.unwrap().unwrap()).unwrap();
            assert_eq!(receipt["aborted"], aborted);
            assert!(receipt.get("runId").is_none());
            fixture.no_request().await;
        }
    }

    #[tokio::test]
    async fn stop_retry_for_a_finished_run_never_resends_the_session_stop() {
        let mut fixture = RpcFixture::new().await;
        let gateway = fixture.client.clone();
        let expected = ExpectedReply {
            target: routing_target("global", "work", "main"),
            gateway_generation: gateway.generation(),
            retry_run_id: Some("run-a".into()),
        };
        let sending = tokio::spawn(async move {
            QuickChatState::new(true)
                .send(
                    &gateway,
                    "/stop".into(),
                    Some(&recipient(&gateway, "work")),
                    Some(expected),
                )
                .await
        });
        answer_catalog(&mut fixture).await;
        let (request, reply) = fixture.request("chat.abort").await;
        assert_eq!(
            request["params"],
            json!({
                "sessionKey": "global", "agentId": "work", "runId": "run-a", "userInitiated": true,
            })
        );
        reply
            .send(Ok(json!({ "ok": true, "aborted": false, "runIds": [] })))
            .unwrap();
        let receipt = serde_json::to_value(sending.await.unwrap().unwrap()).unwrap();
        assert_eq!(receipt["aborted"], false);
        fixture.no_request().await;
    }

    #[tokio::test]
    async fn old_history_completion_cannot_clear_a_newer_failed_draft() {
        let mut fixture = RpcFixture::new().await;
        let state = QuickChatState::new(true);
        let first = start_send(&state, &fixture, "first draft");
        answer_catalog(&mut fixture).await;
        let (request, reply) = fixture.request("chat.send").await;
        let first_key = request["params"]["idempotencyKey"].clone();
        reply
            .send(Ok(json!({"runId": first_key, "status": "ok"})))
            .unwrap();
        let (_, history) = fixture.request("chat.history").await;
        let newer = start_send(&state, &fixture, "newer draft");
        fixture.wait_until_queued().await;
        history
            .send(Ok(history_page(
                json!([{
                    "role": "assistant", "content": "old answer", "idempotencyKey": first_key,
                }]),
                "physical",
                false,
                None,
            )))
            .unwrap();
        assert!(first
            .await
            .unwrap()
            .unwrap_err()
            .as_str()
            .unwrap()
            .contains("newer Quick Chat request"));
        let (request, reply) = fixture.request("chat.send").await;
        let newer_key = request["params"]["idempotencyKey"].clone();
        reply
            .send(Err(json!({"message": "second ACK unavailable"})))
            .unwrap();
        assert!(newer.await.unwrap().is_err());
        let retry = start_send(&state, &fixture, "newer draft");
        let (request, reply) = fixture.request("chat.send").await;
        assert_eq!(request["params"]["idempotencyKey"], newer_key);
        reply
            .send(Ok(json!({"runId": newer_key, "status": "started"})))
            .unwrap();
        assert!(retry.await.unwrap().is_ok());
        fixture.no_request().await;
    }

    fn history_page(messages: Value, session: &str, more: bool, next: Option<u64>) -> Value {
        json!({
            "sessionKey": "global", "sessionId": session, "messages": messages,
            "hasMore": more, "nextOffset": next, "totalMessages": 1000,
        })
    }

    fn history_record(mut message: Value, seq: u64) -> Value {
        if message["__openclaw"]["id"].is_null() {
            message["__openclaw"]["id"] = json!(format!("row-{seq}"));
        }
        message["__openclaw"]["seq"] = json!(seq);
        message["__openclaw"]["transcriptPosition"] =
            json!({"source": "transcript-generation-1", "rawSeq": seq * 2});
        message
    }

    fn history_anchor(key: &str, seq: u64) -> Value {
        history_record(
            json!({
                "role": "user", "content": "hello", "idempotencyKey": format!("{key}:user"),
                "__openclaw": {"idempotencyKey": format!("{key}:user")},
            }),
            seq,
        )
    }

    fn history_reply(key: &str, seq: u64, text: &str) -> Value {
        history_record(
            json!({
                "role": "assistant", "content": text, "stopReason": "stop",
                "__openclaw": {"runId": key},
            }),
            seq,
        )
    }

    #[tokio::test]
    async fn terminal_retries_recover_exact_history_without_resending() {
        let mut fixture = RpcFixture::new().await;
        let state = QuickChatState::new(true);
        let first = start_send(&state, &fixture, "hello");
        answer_catalog(&mut fixture).await;
        let (request, reply) = fixture.request("chat.send").await;
        let key = request["params"]["idempotencyKey"]
            .as_str()
            .unwrap()
            .to_string();
        reply
            .send(Err(json!({"message": "ACK unavailable"})))
            .unwrap();
        assert!(first.await.unwrap().is_err());
        fixture.restart().await;

        let retry = start_send(&state, &fixture, "hello");
        answer_catalog(&mut fixture).await;
        let (request, reply) = fixture.request("chat.send").await;
        assert_eq!(request["params"]["idempotencyKey"], key);
        reply
            .send(Ok(json!({"runId": key, "status": "ok"})))
            .unwrap();
        let (request, reply) = fixture.request("chat.history").await;
        assert_eq!(
            request["params"],
            json!({
                "sessionKey": "global", "agentId": "work",
                "limit": 200, "maxBytes": 262144, "maxChars": 65536,
            })
        );
        reply
            .send(Ok(history_page(
                json!([history_record(
                    json!({
                        "role": "assistant", "content": "partial",
                        "__openclaw": {"runId": key, "truncated": true, "reason": "display-cap"},
                    }),
                    999
                )]),
                "physical-a",
                false,
                None,
            )))
            .unwrap();
        assert!(retry
            .await
            .unwrap()
            .unwrap_err()
            .as_str()
            .unwrap()
            .contains("truncated"));

        let retry = start_send(&state, &fixture, "hello");
        let (_, reply) = fixture.request("chat.history").await;
        reply
            .send(Ok(history_page(
                json!([{
                    "role": "assistant", "content": "wrong physical session",
                    "idempotencyKey": key,
                }]),
                "physical-b",
                false,
                None,
            )))
            .unwrap();
        assert!(retry
            .await
            .unwrap()
            .unwrap_err()
            .as_str()
            .unwrap()
            .contains("physical session changed"));

        let retry = start_send(&state, &fixture, "hello");
        let (_, reply) = fixture.request("chat.history").await;
        reply
            .send(Err(json!({"message": "unknown method chat.history"})))
            .unwrap();
        assert!(retry
            .await
            .unwrap()
            .unwrap_err()
            .as_str()
            .unwrap()
            .contains("without sending again"));
        // A method-level recovery failure must not mark the connection broken.
        assert!(fixture.client.agents_list(false).await.is_ok());
        fixture.restart().await;

        let retry = start_send(&state, &fixture, "hello");
        let (_, reply) = fixture.request("chat.history").await;
        let final_message = history_record(
            json!({
                "role": "assistant", "content": [{"type": "text", "text": "Final answer"}],
                "stopReason": "stop",
                "__openclaw": {"id": "row-final", "idempotencyKey": key},
            }),
            984,
        );
        reply
            .send(Ok(history_page(
                json!([final_message]),
                "physical-a",
                true,
                Some(17),
            )))
            .unwrap();
        let (request, reply) = fixture.request("chat.history").await;
        assert_eq!(request["params"]["offset"], 17);
        assert!(request["params"].get("sessionId").is_none());
        assert!(request["params"].get("cursor").is_none());
        let mut older = history_page(
            json!([
                history_reply("other", 980, "Not this run"),
                history_anchor(&key, 981),
                history_record(
                    json!({
                        "role": "assistant", "content": "Commentary", "__openclaw": {"runId": key},
                        "openclawStreamFallback": {"source": "segment", "itemId": "commentary-1"},
                    }),
                    983
                ),
            ]),
            "physical-a",
            true,
            Some(21),
        );
        older["offset"] = json!(17);
        reply.send(Ok(older)).unwrap();
        let recovered = retry.await.unwrap().unwrap().recovered_messages.unwrap();
        assert_eq!(recovered.len(), 2);
        assert_eq!(recovered[0]["content"], "Commentary");
        assert_eq!(recovered[1]["content"][0]["text"], "Final answer");
        fixture.no_request().await;
        // Completion clears only this attempt; an intentional new turn gets a fresh key.
        let next = start_send(&state, &fixture, "hello");
        answer_catalog(&mut fixture).await;
        let (request, reply) = fixture.request("chat.send").await;
        let next_key = request["params"]["idempotencyKey"].as_str().unwrap();
        assert_ne!(next_key, key);
        reply
            .send(Ok(json!({"runId": next_key, "status": "started"})))
            .unwrap();
        assert!(next.await.unwrap().is_ok());
    }

    #[tokio::test]
    async fn agent_choice_stays_with_the_gateway_it_was_made_on() {
        let catalog = json!({
            "defaultId": "ops", "selectionRequired": true, "mainKey": "main",
            "scope": "per-sender", "agents": [{"id": "ops"}, {"id": "research"}],
        });
        let mut fixture = RpcFixture::new().await;
        let state = QuickChatState::new(true);
        let selecting = {
            let state = state.clone();
            let gateway = fixture.client.clone();
            tokio::spawn(async move { state.select_agent(&gateway, "research").await })
        };
        let (_, reply) = fixture.request("agents.list").await;
        reply.send(Ok(catalog.clone())).unwrap();
        assert_eq!(selecting.await.unwrap().unwrap().agent.id, "research");

        fixture.restart().await;
        let sending = start_send_to(&state, &fixture, "same Gateway", "research");
        let (_, reply) = fixture.request("agents.list").await;
        reply.send(Ok(catalog.clone())).unwrap();
        let (request, reply) = fixture.request("chat.send").await;
        assert_eq!(request["params"]["sessionKey"], "agent:research:main");
        let key = request["params"]["idempotencyKey"].clone();
        reply
            .send(Ok(json!({"runId": key, "status": "started"})))
            .unwrap();
        sending.await.unwrap().unwrap();

        fixture.reconfigure("", Some("renewed-token")).await;
        let sending = start_send_to(&state, &fixture, "renewed token", "research");
        let (_, reply) = fixture.request("agents.list").await;
        reply.send(Ok(catalog.clone())).unwrap();
        let (request, reply) = fixture.request("chat.send").await;
        assert_eq!(request["params"]["sessionKey"], "agent:research:main");
        let key = request["params"]["idempotencyKey"].clone();
        reply
            .send(Ok(json!({"runId": key, "status": "started"})))
            .unwrap();
        sending.await.unwrap().unwrap();

        fixture.reconfigure("/other", None).await;
        let identity = {
            let state = state.clone();
            let gateway = fixture.client.clone();
            tokio::spawn(async move {
                state
                    .selected_agent(&gateway, MissingSelection::FallBackToDefault, false)
                    .await
                    .map(|(agent, _)| agent.map(|agent| agent.agent.id))
            })
        };
        let (_, reply) = fixture.request("agents.list").await;
        reply.send(Ok(catalog)).unwrap();
        assert_eq!(identity.await.unwrap().unwrap(), None);
        let sending = start_send_to(&state, &fixture, "draft from the old Gateway", "research");
        assert_eq!(
            sending
                .await
                .unwrap()
                .err()
                .as_ref()
                .and_then(Value::as_str),
            Some("Choose an agent before sending.")
        );
        fixture.no_request().await;
    }

    #[tokio::test]
    async fn explicit_agent_selection_owns_retry_invalidation() {
        #[derive(Clone, Copy, Debug)]
        enum Selection {
            SameAgent,
            UnknownAgent,
            PassiveCatalog,
            SameAgentBecomesDefault,
            DifferentAgent,
            PendingAck,
            PendingHistory,
        }
        for selection in [
            Selection::SameAgent,
            Selection::UnknownAgent,
            Selection::PassiveCatalog,
            Selection::SameAgentBecomesDefault,
            Selection::DifferentAgent,
            Selection::PendingAck,
            Selection::PendingHistory,
        ] {
            let mut fixture = RpcFixture::new().await;
            let state = QuickChatState::new(true);
            let selecting = {
                let state = state.clone();
                let gateway = fixture.client.clone();
                tokio::spawn(async move { state.select_agent(&gateway, "work").await })
            };
            fixture
                .request("agents.list")
                .await
                .1
                .send(Ok(json!({
                    "defaultId": "personal", "mainKey": "main", "scope": "global",
                    "agents": [{"id": "work", "name": "Research"}, {"id": "personal"}],
                })))
                .unwrap();
            assert_eq!(selecting.await.unwrap().unwrap().agent.id, "work");

            let mut first = Some(start_send(&state, &fixture, "hello"));
            let (request, reply) = fixture.request("chat.send").await;
            assert_eq!(request["params"]["agentId"], "work");
            let key = request["params"]["idempotencyKey"]
                .as_str()
                .unwrap()
                .to_string();
            let mut pending = if matches!(selection, Selection::PendingAck) {
                Some(reply)
            } else {
                reply
                    .send(Ok(json!({"runId": key, "status": "ok"})))
                    .unwrap();
                let (_, reply) = fixture.request("chat.history").await;
                if matches!(selection, Selection::PendingHistory) {
                    Some(reply)
                } else {
                    let mut truncated = history_reply(&key, 3, "partial");
                    truncated["__openclaw"]["truncated"] = json!(true);
                    reply
                        .send(Ok(history_page(
                            json!([truncated]),
                            "physical-work",
                            false,
                            None,
                        )))
                        .unwrap();
                    assert!(first
                        .take()
                        .unwrap()
                        .await
                        .unwrap()
                        .unwrap_err()
                        .as_str()
                        .unwrap()
                        .contains("truncated"));
                    None
                }
            };

            match selection {
                Selection::SameAgent => {
                    assert_eq!(
                        state
                            .select_agent(&fixture.client, "work")
                            .await
                            .unwrap()
                            .agent
                            .id,
                        "work"
                    );
                }
                Selection::UnknownAgent => {
                    assert!(state
                        .select_agent(&fixture.client, "missing")
                        .await
                        .err()
                        .unwrap()
                        .contains("Unknown Quick Chat agent"));
                }
                Selection::PassiveCatalog | Selection::SameAgentBecomesDefault => {
                    // A reconnect clears the real catalog cache without changing its owner.
                    let generation = fixture.client.generation();
                    fixture.reconnect().await;
                    assert_eq!(fixture.client.generation(), generation);
                    let refreshing = {
                        let state = state.clone();
                        let gateway = fixture.client.clone();
                        tokio::spawn(async move { state.agent_catalog(&gateway, false).await })
                    };
                    fixture
                        .request("agents.list")
                        .await
                        .1
                        .send(Ok(json!({
                            "defaultId": "work", "mainKey": "changed", "scope": "per-sender",
                            "agents": [{"id": "work"}, {"id": "personal"}],
                        })))
                        .unwrap();
                    assert!(refreshing.await.unwrap().is_ok());
                    if matches!(selection, Selection::SameAgentBecomesDefault) {
                        let selected = state.select_agent(&fixture.client, "work").await.unwrap();
                        assert!(selected.agent.is_default);
                    }
                }
                _ => {
                    assert_eq!(
                        state
                            .select_agent(&fixture.client, "personal")
                            .await
                            .unwrap()
                            .agent
                            .id,
                        "personal"
                    );
                }
            }
            if matches!(selection, Selection::PendingAck) {
                pending
                    .take()
                    .unwrap()
                    .send(Ok(json!({"runId": key, "status": "ok"})))
                    .unwrap();
                let mut first = first.take().unwrap();
                // B must not replace A's retry before the selection invalidation is tested.
                let result = tokio::select! {
                    result = &mut first => result.unwrap(),
                    _ = fixture.request("chat.history") => {
                        panic!("an invalidated A ACK must not request history");
                    }
                };
                assert!(result
                    .unwrap_err()
                    .as_str()
                    .unwrap()
                    .contains("newer Quick Chat request"));
                fixture.no_request().await;
            }
            let switched = matches!(
                selection,
                Selection::DifferentAgent | Selection::PendingAck | Selection::PendingHistory
            );
            let displayed = if switched { "personal" } else { "work" };
            let retry = start_send_to(&state, &fixture, "hello", displayed);
            if let Some(reply) = pending {
                fixture.wait_until_queued().await;
                reply
                    .send(Ok(history_page(
                        json!([history_anchor(&key, 1), history_reply(&key, 3, "A reply")]),
                        "physical-work",
                        false,
                        None,
                    )))
                    .unwrap();
                assert!(first
                    .take()
                    .unwrap()
                    .await
                    .unwrap()
                    .unwrap_err()
                    .as_str()
                    .unwrap()
                    .contains("newer Quick Chat request"));
            }
            if switched {
                let (request, reply) = fixture.request("chat.send").await;
                assert_eq!(request["params"]["agentId"], "personal");
                let new_key = request["params"]["idempotencyKey"]
                    .as_str()
                    .unwrap()
                    .to_string();
                assert_ne!(new_key, key);
                reply
                    .send(Err(json!({"message": "B ACK unavailable"})))
                    .unwrap();
                assert!(retry.await.unwrap().is_err());
                let retry = start_send_to(&state, &fixture, "hello", displayed);
                let (request, reply) = fixture.request("chat.send").await;
                assert_eq!(request["params"]["agentId"], "personal");
                assert_eq!(request["params"]["idempotencyKey"], new_key);
                reply
                    .send(Ok(json!({"runId": new_key, "status": "started"})))
                    .unwrap();
                assert!(retry.await.unwrap().is_ok());
                fixture.no_request().await;
                assert_eq!(fixture.chat_frames().len(), 3);
            } else {
                let (request, reply) = fixture.request("chat.history").await;
                assert_eq!(request["params"]["agentId"], "work");
                assert_eq!(request["params"]["sessionKey"], "global");
                reply
                    .send(Ok(history_page(
                        json!([history_anchor(&key, 1), history_reply(&key, 3, "A reply")]),
                        "physical-work",
                        false,
                        None,
                    )))
                    .unwrap();
                let recovered = retry.await.unwrap().unwrap();
                assert_eq!(serde_json::to_value(&recovered).unwrap()["runId"], key);
                assert_eq!(recovered.agent_name, "Research");
                assert_eq!(recovered.send.target.agent_id.as_deref(), Some("work"));
                assert_eq!(
                    recovered.recovered_messages.unwrap()[0]["content"],
                    "A reply"
                );
                fixture.no_request().await;
                assert_eq!(fixture.chat_frames().len(), 1);
            }
            eprintln!("explicit selection control passed: {selection:?}");
        }
    }

    #[tokio::test]
    async fn blank_history_final_recovers_with_or_without_commentary() {
        for with_commentary in [false, true] {
            let mut fixture = RpcFixture::new().await;
            let state = QuickChatState::new(true);
            let mut send = start_send(&state, &fixture, "Check the fixture note.");
            answer_catalog(&mut fixture).await;
            let (request, ack) = fixture.request("chat.send").await;
            let key = request["params"]["idempotencyKey"].as_str().unwrap();
            ack.send(Ok(json!({"runId": key, "status": "ok"}))).unwrap();
            let mut history = vec![history_anchor(key, 1)];
            let mut expected = Vec::new();
            if with_commentary {
                let commentary = history_record(
                    json!({
                        "role": "assistant", "__openclaw": {"runId": key},
                        "openclawStreamFallback": {"source": "segment", "itemId": "commentary"},
                        "content": [{"type": "text", "text": "I checked the fixture note."}],
                    }),
                    2,
                );
                expected.push(commentary.clone());
                history.push(commentary);
            }
            let blank_final = history_record(
                json!({
                    "role": "assistant", "__openclaw": {"runId": key}, "stopReason": "stop",
                    "content": [{"type": "thinking", "thinking": "Reasoning"}, {"type": "text", "text": ""}],
                }),
                3,
            );
            expected.push(blank_final.clone());
            history.push(blank_final);
            history.push(history_record(
                json!({
                    "role": "assistant", "content": "[chat.history omitted: message too large]",
                    "__openclaw": {"truncated": true, "reason": "oversized"},
                }),
                4,
            ));
            fixture
                .request("chat.history")
                .await
                .1
                .send(Ok(history_page(json!(history), "physical", false, None)))
                .unwrap();
            let result = tokio::select! {
                result = &mut send => result.unwrap().unwrap(),
                _ = fixture.request("agent.wait") => panic!("complete history must not require a receipt"),
            };
            assert_eq!(result.recovered_messages.unwrap(), expected);
            assert_eq!(fixture.chat_frames().len(), 1);
        }
    }

    #[test]
    fn saved_failure_recovers_only_its_run_with_any_partial_output() {
        for with_partial in [false, true] {
            let failure = |run, seq| {
                history_record(
                    json!({
                        "role": "custom", "customType": "run-failed-before-reply",
                        "content": "The request failed.",
                        "__openclaw": {"runId": run},
                        "openclawRunError": {"runId": run, "summary": "The request failed."},
                    }),
                    seq,
                )
            };
            let mut rows = vec![history_anchor("run", 1), failure("other-run", 2)];
            let mut expected = Vec::new();
            if with_partial {
                let partial = history_record(
                    json!({
                        "role": "assistant", "content": "Partial reply",
                        "__openclaw": {"runId": "run"},
                    }),
                    3,
                );
                rows.push(partial.clone());
                expected.push(partial);
            }
            let notice = failure("run", 4);
            rows.push(notice.clone());
            expected.push(notice);
            assert!(matches!(reply_recovery_candidate(&rows, "run").unwrap(),
                Some(HistoryRecovery::Complete(recovered)) if recovered == expected));
        }
    }

    #[test]
    fn steering_does_not_hide_an_unattributed_oversized_reply() {
        let key = "original-run";
        let messages = [
            history_anchor(key, 1),
            history_record(
                json!({
                    "role": "user", "content": "Continue", "__openclaw": {"steerTargetRunId": key},
                }),
                2,
            ),
            history_record(
                json!({
                    "role": "assistant", "content": [{"type": "text", "text": "[chat.history omitted: message too large]"}],
                    "__openclaw": {"truncated": true, "reason": "oversized"},
                }),
                3,
            ),
        ];
        assert!(reply_recovery_candidate(&messages, key).unwrap().is_none());
    }

    #[test]
    fn mirrored_progress_requires_the_runs_terminal_row() {
        let row = |seq, text, item| {
            history_record(
                json!({
                    "role": "assistant", "content": text, "stopReason": "stop", "idempotencyKey": item,
                    "__openclaw": { "mirrorOrigin": "codex-app-server", "runId": "run", "idempotencyKey": item },
                }),
                seq,
            )
        };
        let mut rows = vec![
            history_anchor("run", 1),
            row(2, "Working", "thread:turn:progress"),
        ];
        assert!(reply_recovery_candidate(&rows, "run").unwrap().is_none());
        let mut answer = row(3, "Answer", "thread:turn:answer");
        answer["__openclaw"]["runTerminal"] = json!(true);
        rows.push(answer);
        assert!(matches!(reply_recovery_candidate(&rows, "run").unwrap(),
            Some(HistoryRecovery::Complete(output)) if output == rows[1..]));
    }

    #[test]
    fn history_identity_rejects_conflicts_and_preserves_distinct_commentary() {
        let key = "exact-run";
        let fallback_notice = history_record(
            json!({
                "role": "assistant", "content": "Model switched", "stopReason": "stop",
                "provider": "openclaw", "model": "delivery-mirror", "api": "openclaw-transcript",
                "idempotencyKey": "model-fallback:notice",
                "__openclaw": {"runId": key, "idempotencyKey": "model-fallback:notice"},
                "openclawDeliveryMirror": {"kind": "model-fallback", "runId": key},
            }),
            4,
        );
        for identity in [
            json!({"__openclaw": {"runId": key}}),
            json!({"__openclaw": {"idempotencyKey": key}}),
            json!({"idempotencyKey": key}),
        ] {
            let mut message = identity;
            message["role"] = json!("assistant");
            message["content"] = json!("answer");
            message["stopReason"] = json!("stop");
            assert!(matches!(
                reply_recovery_candidate(
                    &[
                        history_anchor(key, 1),
                        history_record(message, 3),
                        fallback_notice.clone(),
                    ],
                    key,
                )
                    .unwrap(),
                Some(HistoryRecovery::Complete(recovered))
                    if recovered.len() == 1 && recovered[0]["content"] == "answer"
            ));
        }
        for identity in [
            json!({"__openclaw": {"runId": key, "idempotencyKey": "different"}}),
            json!({"__openclaw": {"runId": key}, "idempotencyKey": "different"}),
            json!({"__openclaw": {"runId": format!("{key}:user")}}),
            json!({"__openclaw": {"id": key}}),
            json!({"idempotencyKey": format!(" {key} ")}),
            json!({"idempotencyKey": "opaque-message-key"}),
            json!({"provider":"openclaw", "model":"delivery-mirror", "api":"openclaw-transcript","idempotencyKey":"tool-write","openclawDeliveryMirror":{"kind":"message-tool-source-reply","toolCallId":"unattributed-call"}}),
            fallback_notice,
            json!({"provider":"openclaw", "model":"command", "api":"openclaw-transcript", "idempotencyKey":format!(r#"command-reply:["webchat","","main","{key}"]:single"#)}),
            json!({"provider":"openclaw", "model":"delivery-mirror","openclawDeliveryMirror":{"kind":"channel-final","sourceMessageId":"peer"},"__openclaw":{"runId":"other-run","idempotencyKey":"delivery-a"},"idempotencyKey":"delivery-b"}),
            json!({"senderLabel": "Forwarded agent message"}),
            json!({"provider":"openclaw","model":"delivery-mirror","openclawDeliveryMirror":{"kind":"channel-final","sourceMessageId":key},"idempotencyKey":format!("channel-final:{key}:single")}),
            json!({"provider":"openclaw","model":"delivery-mirror","openclawDeliveryMirror":{"kind":"channel-final","sourceMessageId":"peer"},"idempotencyKey":format!("channel-final:{key}:single")}),
            json!({"provenance":{"kind":"internal_system","sourceTool":"cron"}}),
            json!({"__openclaw": {"runId": "other-run"}, "idempotencyKey": key}),
            json!({"provider": "openclaw", "model": "gateway-injected", "idempotencyKey": format!("{key}:assistant-media")}),
            json!({"provider": "openclaw", "model": "gateway-injected", "__openclaw": {"truncated": true}}),
            json!({"__openclaw": {"truncated": true, "reason": "display-cap"}}),
        ] {
            let mut message = identity;
            message["role"] = json!("assistant");
            message["content"] = json!("must not recover");
            message["stopReason"] = json!("stop");
            let result = reply_recovery_candidate(
                &[history_anchor(key, 1), history_record(message, 3)],
                key,
            );
            assert!(result.is_err() || result.unwrap().is_none());
        }
        let mut messages = vec![history_anchor(key, 1)];
        for (id, item, seq) in [
            ("same", Some("a"), 3),
            ("same", Some("b"), 3),
            ("same", None, 3),
            ("distinct", None, 5),
        ] {
            let mut message = history_record(
                json!({
                    "role": "assistant", "content": "equal text",
                    "__openclaw": {"id": id, "runId": key},
                }),
                seq,
            );
            if let Some(item) = item {
                message["openclawStreamFallback"] = json!({"itemId": item, "source": "segment"});
            } else {
                message["stopReason"] = json!("stop");
            }
            messages.push(message);
        }
        messages.push(messages[1].clone());
        assert!(matches!(
            reply_recovery_candidate(&messages, key).unwrap(),
            Some(HistoryRecovery::Complete(recovered)) if recovered.len() == 4
        ));
        messages[5]["content"] = json!("conflicting overlap");
        assert!(reply_recovery_candidate(&messages, key)
            .unwrap_err()
            .contains("conflicting"));
        for reason in ["display-cap", "oversized"] {
            assert!(reply_recovery_candidate(&[history_anchor(key, 1), history_reply(key, 2, "Earlier complete snapshot"), history_record(json!({
                "role": "assistant", "content": "[chat.history omitted: message too large]",
                "__openclaw": {"idempotencyKey": key, "truncated": true, "reason": reason},
            }), 3)], key).unwrap_err().contains("truncated"));
        }
    }

    async fn assert_anchor_recovery_case(case: &str) {
        let source_reply = case.starts_with("message-tool");
        let answer = if source_reply {
            "Full answer. ".repeat(400)
        } else {
            "Saved answer".to_string()
        };
        let mut fixture = RpcFixture::new().await;
        let state = QuickChatState::new(true);
        let mut send = start_send(&state, &fixture, "hello");
        answer_catalog(&mut fixture).await;
        let (request, reply) = fixture.request("chat.send").await;
        let key = request["params"]["idempotencyKey"]
            .as_str()
            .unwrap()
            .to_string();
        reply
            .send(Ok(json!({"runId": key, "status": "ok"})))
            .unwrap();
        let (_, reply) = fixture.request("chat.history").await;
        let anchor = history_anchor(&key, 995);
        let mut final_message = history_reply(&key, 997, &answer);
        if case.starts_with("injected") || case.starts_with("stopped") {
            final_message = history_record(
                json!({
                    "role": "assistant", "content": [{"type": "text", "text": "Saved answer"}],
                    "api": "openai-responses", "provider": "openclaw", "model": "gateway-injected",
                    "stopReason": "stop", "idempotencyKey": key,
                    "__openclaw": {"idempotencyKey": key},
                }),
                997,
            );
            assert!(final_message["__openclaw"].get("runId").is_none());
        }
        let commentary = history_record(
            json!({
                "role": "assistant", "content": "Commentary", "__openclaw": {"runId": key},
                "openclawStreamFallback": {"source": "segment", "itemId": "commentary-a"},
            }),
            996,
        );
        let joined = matches!(
            case,
            "two-page" | "source-drift" | "total-drift" | "offset-drift"
        );
        let mut messages = vec![anchor.clone(), commentary.clone(), final_message.clone()];
        if source_reply {
            messages[2]["api"] = json!("openclaw-transcript");
            messages[2]["provider"] = json!("openclaw");
            messages[2]["model"] = json!("delivery-mirror");
            messages[2]["idempotencyKey"] = json!("delivered-reply-write");
            messages[2]["__openclaw"]["idempotencyKey"] = json!("delivered-reply-write");
        }
        match case {
            "message-tool-cached" => {
                messages[2]["openclawDeliveryMirror"] = json!({
                    "kind": "message-tool-source-reply", "final": true, "sourceTurnId": key,
                });
            }
            "cli" | "cli-conflicting-write" | "cli-wrong-run" | "cli-commentary-only" => {
                messages[1]["__openclaw"]["idempotencyKey"] =
                    json!(format!("cli-assistant:{key}:narration:0"));
                let write = json!(format!("cli-assistant:{key}"));
                messages[2]["api"] = json!("cli");
                messages[2]["idempotencyKey"] = write.clone();
                messages[2]["__openclaw"]["idempotencyKey"] = write;
                if case == "cli-conflicting-write" {
                    messages[2]["idempotencyKey"] = json!("cli-assistant:other");
                }
                if case == "cli-wrong-run" {
                    messages[2]["__openclaw"]["runId"] = json!("other");
                }
                if case == "cli-commentary-only" {
                    messages.pop();
                }
            }
            "length" => messages[2]["stopReason"] = json!("length"),
            "missing-anchor" => {
                messages[0]["idempotencyKey"] = json!("unrelated:user");
                messages[0]["__openclaw"]["idempotencyKey"] = json!("unrelated:user");
            }
            "late-media" => {
                messages[0]["idempotencyKey"] = json!(format!("{key}:user:late-media"));
                messages[0]["__openclaw"]["idempotencyKey"] =
                    json!(format!("{key}:user:late-media"));
            }
            "user-run-id" => {
                messages[0]
                    .as_object_mut()
                    .unwrap()
                    .remove("idempotencyKey");
                messages[0]["__openclaw"]
                    .as_object_mut()
                    .unwrap()
                    .remove("idempotencyKey");
                messages[0]["__openclaw"]["runId"] = json!(key);
            }
            "anchor-conflict" => messages[0]["idempotencyKey"] = json!("different:user"),
            "assistant-conflict" => messages[1]["idempotencyKey"] = json!("different"),
            "commentary-only" => {
                messages[2].as_object_mut().unwrap().remove("stopReason");
                messages[2]["openclawStreamFallback"] =
                    json!({"source": "segment", "itemId": "last"});
            }
            "transcript-only" => {
                messages[2]["provider"] = json!("openclaw");
                messages[2]["model"] = json!("delivery-mirror");
            }
            "wrong-final" => messages[2]["__openclaw"]["runId"] = json!("other"),
            "before-anchor" => {
                messages = vec![
                    history_reply(&key, 990, "Before this user turn"),
                    anchor.clone(),
                ];
            }
            "anchor-display-clipped" => {
                messages[0]["content"] = json!("Long prompt\n...(truncated)...");
                messages[0]["__openclaw"]["truncated"] = json!(true);
                messages[0]["__openclaw"]["reason"] = json!("display-cap");
            }
            "reply-truncated" => messages[2]["__openclaw"]["truncated"] = json!(true),
            "placeholder" => {
                messages[2]["content"] = json!("[chat.history omitted: message too large]");
            }
            "missing-position" => {
                messages[0]["__openclaw"]
                    .as_object_mut()
                    .unwrap()
                    .remove("transcriptPosition");
            }
            "injected-aborted" => messages[2]["stopReason"] = json!("aborted"),
            "injected-abort-marker" => messages[2]["openclawAbort"] = json!({"aborted": true}),
            "stopped" | "stopped-conflict" => {
                let write = json!(format!("{key}:assistant"));
                messages[2]["idempotencyKey"] = write.clone();
                messages[2]["__openclaw"]["idempotencyKey"] = write;
                messages[2]["openclawAbort"] =
                    json!({"aborted": true, "origin": "rpc", "runId": key});
                let run = if case == "stopped" {
                    key.as_str()
                } else {
                    "other"
                };
                messages[2]["__openclaw"]["runId"] = json!(run);
            }
            "injected-commentary" => {
                messages[2]["openclawStreamFallback"] =
                    json!({"source": "segment", "itemId": "injected-commentary"});
            }
            "injected-tool" => {
                messages[2]["content"].as_array_mut().unwrap().push(json!({
                    "type": "toolCall", "id": "fixture-tool", "name": "fixture", "arguments": {},
                }));
            }
            "injected-wrong-key" => {
                messages[2]["idempotencyKey"] = json!("other-run");
                messages[2]["__openclaw"]["idempotencyKey"] = json!("other-run");
            }
            "injected-provenance" => {
                messages[2]["openclawDeliveryMirror"] = json!({"kind": "channel-final"});
            }
            _ => {}
        }
        if joined || case == "split" {
            messages = vec![final_message.clone()];
        }
        let success = matches!(
            case,
            "recent"
                | "cli"
                | "message-tool"
                | "message-tool-cached"
                | "message-tool-error"
                | "message-tool-stop"
                | "length"
                | "two-page"
                | "injected"
                | "stopped"
                | "anchor-display-clipped"
        );
        let mut page = history_page(
            json!(messages),
            "physical",
            success || joined || case == "split",
            if joined {
                Some(4)
            } else if case == "split" {
                Some(3)
            } else if success {
                Some(6)
            } else {
                None
            },
        );
        if case == "split" {
            // The server asks to replay seq 997: this tail is only part of that record.
            page["nextOffset"] = json!(3);
        }
        reply.send(Ok(page)).unwrap();
        if source_reply && case != "message-tool-cached" {
            let (request, reply) = tokio::select! {
                request = fixture.request("agent.wait") => request,
                result = &mut send => panic!("{case}: recovery ended before confirming delivery: {result:?}"),
            };
            assert_eq!(request["params"]["runId"], key);
            reply.send(Ok(json!({
                "runId": key,
                "status": if case == "message-tool" { "ok" } else { "error" },
                "stopReason": (case == "message-tool-stop").then_some("rpc"),
                "error": "The provider connection closed.",
                "terminalReply": {"disposition": "visible", "text": "Short receipt summary"},
                "terminalReceipt": {"runId": key, "sessionId": "physical", "sourceReplyDelivered": true},
            }))).unwrap();
        }
        if joined {
            let (request, reply) = fixture.request("chat.history").await;
            assert_eq!(request["params"]["offset"], 4, "{case}");
            let mut older = history_page(json!([anchor, commentary]), "physical", true, Some(6));
            older["offset"] = json!(4);
            match case {
                "source-drift" => {
                    for message in older["messages"].as_array_mut().unwrap() {
                        message["__openclaw"]["transcriptPosition"]["source"] =
                            json!("transcript-generation-2");
                    }
                }
                "total-drift" => older["totalMessages"] = json!(1001),
                "offset-drift" => older["offset"] = json!(5),
                _ => {}
            }
            reply.send(Ok(older)).unwrap();
        }
        if case == "before-anchor" {
            let (_, reply) = fixture.request("agent.wait").await;
            reply
                .send(Ok(json!({"runId": "other-run", "status": "ok", "terminalReply": {"disposition": "silent"}})))
                .unwrap();
        }
        let result = tokio::select! {
            result = &mut send => result.unwrap(),
            _ = fixture.request("chat.history"), if success && !joined => {
                panic!("{case}: a complete recent turn must not request older history");
            }
        };
        if success {
            let mut recovered = result
                .unwrap_or_else(|error| panic!("{case}: {error}"))
                .recovered_messages
                .unwrap();
            if case == "message-tool-error" {
                assert_eq!(
                    recovered.pop().unwrap()["openclawRunError"]["summary"],
                    "The provider connection closed."
                );
            }
            assert_eq!(recovered.len(), 2, "{case}");
            assert_eq!(recovered[0]["content"], "Commentary", "{case}");
            if source_reply {
                assert_eq!(recovered[1]["quickChatSourceReply"], true);
            }
            if case == "message-tool-stop" {
                assert_eq!(recovered[1]["openclawAbort"]["aborted"], true);
            }
            let content = &recovered[1]["content"];
            assert_eq!(
                content.as_str().or_else(|| content[0]["text"].as_str()),
                Some(answer.as_str()),
                "{case}"
            );
        } else {
            assert!(
                result
                    .unwrap_err()
                    .as_str()
                    .unwrap()
                    .contains("without sending again"),
                "{case}"
            );
            // Even a rejected window remains terminal: retry must only load history.
            let retry = start_send(&state, &fixture, "hello");
            let (_, reply) = fixture.request("chat.history").await;
            final_message["content"] = json!("Recovered on history-only retry");
            reply
                .send(Ok(history_page(
                    json!([history_anchor(&key, 995), final_message,]),
                    "physical",
                    true,
                    Some(6),
                )))
                .unwrap();
            assert!(retry.await.unwrap().is_ok(), "{case}");
        }
        fixture.no_request().await;
        assert_eq!(fixture.chat_frames().len(), 1, "{case}");
    }

    #[tokio::test]
    async fn anchored_history_recovers_recent_turns_without_exhausting_the_session() {
        for case in [
            "recent",
            "cli",
            "message-tool",
            "message-tool-cached",
            "message-tool-error",
            "message-tool-stop",
            "length",
            "two-page",
            "injected",
            "stopped",
            "anchor-display-clipped",
        ] {
            assert_anchor_recovery_case(case).await;
        }
    }

    #[tokio::test]
    async fn anchored_history_rejects_incomplete_windows_without_resending() {
        for case in [
            "missing-anchor",
            "cli-conflicting-write",
            "cli-wrong-run",
            "cli-commentary-only",
            "late-media",
            "user-run-id",
            "anchor-conflict",
            "assistant-conflict",
            "commentary-only",
            "transcript-only",
            "wrong-final",
            "before-anchor",
            "split",
            "reply-truncated",
            "placeholder",
            "source-drift",
            "total-drift",
            "offset-drift",
            "missing-position",
            "injected-aborted",
            "injected-abort-marker",
            "stopped-conflict",
            "injected-commentary",
            "injected-tool",
            "injected-wrong-key",
            "injected-provenance",
        ] {
            assert_anchor_recovery_case(case).await;
        }
    }

    #[tokio::test]
    async fn mismatched_ack_does_not_mark_the_draft_terminal() {
        let mut fixture = RpcFixture::new().await;
        let state = QuickChatState::new(true);
        let first = start_send(&state, &fixture, "hello");
        answer_catalog(&mut fixture).await;
        let (request, reply) = fixture.request("chat.send").await;
        let key = request["params"]["idempotencyKey"].clone();
        reply
            .send(Ok(json!({"runId": "different-run", "status": "ok"})))
            .unwrap();
        assert!(first
            .await
            .unwrap()
            .unwrap_err()
            .as_str()
            .unwrap()
            .contains("different"));
        let retry = start_send(&state, &fixture, "hello");
        let (request, reply) = fixture.request("chat.send").await;
        assert_eq!(request["params"]["idempotencyKey"], key);
        reply
            .send(Ok(json!({"runId": key, "status": "started"})))
            .unwrap();
        assert!(retry.await.unwrap().is_ok());
        fixture.no_request().await;
    }

    #[tokio::test]
    async fn history_recovery_rejects_oversized_and_partial_pages() {
        for case in ["bytes", "count", "nonadvancing", "partial"] {
            let mut fixture = RpcFixture::new().await;
            let state = QuickChatState::new(true);
            let send = start_send(&state, &fixture, "hello");
            answer_catalog(&mut fixture).await;
            let (request, reply) = fixture.request("chat.send").await;
            let key = request["params"]["idempotencyKey"].clone();
            reply
                .send(Ok(json!({"runId": key, "status": "ok"})))
                .unwrap();
            let (_, reply) = fixture.request("chat.history").await;
            let message = history_record(
                json!({
                    "role": "assistant", "content": "partial answer", "__openclaw": {"runId": key},
                }),
                1000,
            );
            let page = match case {
                "bytes" => history_page(
                    json!([{
                        "role": "assistant", "content": "x".repeat(RECOVERY_MAX_BYTES + 1),
                        "__openclaw": {"runId": key},
                    }]),
                    "physical",
                    false,
                    None,
                ),
                "count" => history_page(json!(vec![message.clone(); 201]), "physical", false, None),
                "nonadvancing" => history_page(json!([message.clone()]), "physical", true, Some(0)),
                "partial" => history_page(json!([message.clone()]), "physical", true, Some(1)),
                _ => unreachable!(),
            };
            reply.send(Ok(page)).unwrap();
            if case == "partial" {
                let (request, reply) = fixture.request("chat.history").await;
                assert_eq!(request["params"]["offset"], 1);
                let mut older = history_page(
                    json!([history_record(message, 999)]),
                    "physical",
                    true,
                    Some(2),
                );
                older["offset"] = json!(1);
                reply.send(Ok(older)).unwrap();
            }
            assert!(
                send.await
                    .unwrap()
                    .unwrap_err()
                    .as_str()
                    .unwrap()
                    .contains("without sending again"),
                "{case}"
            );
            fixture.no_request().await;
        }
    }

    fn assert_position(actual: (f64, f64), expected: (f64, f64)) {
        assert!((actual.0 - expected.0).abs() < 1e-9);
        assert!((actual.1 - expected.1).abs() < 1e-9);
    }

    fn test_agent(id: &str, is_default: bool) -> QuickChatAgent {
        QuickChatAgent {
            id: id.to_string(),
            name: id.to_string(),
            emoji: None,
            avatar_url: None,
            is_default,
        }
    }

    fn test_directory(label: &str) -> PathBuf {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock before Unix epoch")
            .as_nanos();
        std::env::temp_dir().join(format!(
            "openclaw-quickchat-{label}-{}-{unique}",
            std::process::id()
        ))
    }

    #[test]
    fn unchanged_failed_draft_reuses_idempotency_key() {
        let state = QuickChatState::new(true);
        let agent = test_agent("main", true);
        let config = GatewayWsConfig::new(
            "ws://127.0.0.1:18789".into(),
            None,
            None,
            None,
            crate::gateway_ws::GatewayOwnership::Local,
        );
        let (first, _) = state
            .begin_send("hello", agent.clone(), "per-sender", "main", &config)
            .expect("first key");
        let (retry, _) = state
            .begin_send("hello", agent.clone(), "per-sender", "main", &config)
            .expect("retry key");
        let mut changed_config = config.clone();
        changed_config.token = Some("different-account".into());
        let (changed, _) = state
            .begin_send(
                "hello",
                agent.clone(),
                "per-sender",
                "main",
                &changed_config,
            )
            .expect("changed connection key");
        assert_ne!(first.idempotency_key, changed.idempotency_key);
        let (edited, _) = state
            .begin_send("hello again", agent.clone(), "per-sender", "main", &config)
            .expect("edited key");

        assert_eq!(first.idempotency_key, retry.idempotency_key);
        assert_ne!(first.idempotency_key, edited.idempotency_key);
        state.clear_send_retry(&first);
        assert!(state.update_retry(&edited, |_| Ok(())).is_ok());
        state.clear_send_retry(&edited);
        assert_ne!(
            state
                .begin_send("hello again", agent, "per-sender", "main", &config)
                .expect("post-ack key")
                .0
                .idempotency_key,
            edited.idempotency_key
        );
    }

    #[test]
    fn position_centers_window_at_twenty_two_percent_of_work_area() {
        assert_position(
            quickchat_position((0.0, 0.0), (1920.0, 1080.0), (640.0, 92.0)),
            (640.0, 237.6),
        );
        assert_position(
            quickchat_position((-1280.0, 40.0), (1280.0, 984.0), (640.0, 92.0)),
            (-960.0, 256.48),
        );
    }

    #[test]
    fn position_stays_inside_small_work_area() {
        assert_eq!(
            quickchat_position((10.0, 20.0), (500.0, 80.0), (640.0, 92.0)),
            (10.0, 20.0)
        );
    }

    #[test]
    fn agents_use_identity_precedence_and_render_fields() {
        let catalog = AgentsListResult {
            default_id: "main".to_string(),
            selection_required: false,
            main_key: "main".to_string(),
            scope: "per-sender".to_string(),
            agents: vec![
                crate::gateway_ws::GatewayAgentSummary {
                    id: "main".to_string(),
                    kind: Some("agent".to_string()),
                    name: Some("Configured".to_string()),
                    identity: Some(crate::gateway_ws::GatewayAgentIdentity {
                        name: Some("Molty".to_string()),
                        emoji: Some("🦞".to_string()),
                        avatar_url: Some("data:image/png;base64,AA==".to_string()),
                    }),
                },
                crate::gateway_ws::GatewayAgentSummary {
                    id: "other".to_string(),
                    kind: None,
                    name: None,
                    identity: None,
                },
                crate::gateway_ws::GatewayAgentSummary {
                    id: "ordinary-looking-id".to_string(),
                    kind: Some("system".to_string()),
                    name: Some("System".to_string()),
                    identity: None,
                },
            ],
        };
        let agents = build_agents(&catalog).expect("agent list");

        assert_eq!(agents[0].name, "Molty");
        assert_eq!(agents[0].emoji.as_deref(), Some("🦞"));
        assert_eq!(
            agents[0].avatar_url.as_deref(),
            Some("data:image/png;base64,AA==")
        );
        assert_eq!(agents[1].name, "other");
        assert_eq!(agents.len(), 2);
    }

    #[test]
    fn shortcut_preference_round_trips_and_resets() {
        let directory = test_directory("shortcut-roundtrip");
        fs::create_dir_all(&directory).expect("create test directory");
        let path = directory.join(QUICKCHAT_SHORTCUT_FILE);

        persist_shortcut_preference(&path, Some("Ctrl+Alt+KeyK")).expect("write shortcut");
        let loaded = shortcut_preference_from_path(&path);
        assert_eq!(loaded.accelerator, "Ctrl+Alt+KeyK");
        assert!(loaded
            .shortcut
            .matches(loaded.shortcut.mods, loaded.shortcut.key));

        persist_shortcut_preference(&path, None).expect("reset shortcut");
        assert!(!path.exists());
        assert_eq!(
            shortcut_preference_from_path(&path).accelerator,
            QUICKCHAT_SHORTCUT
        );
        fs::remove_dir_all(directory).expect("remove test directory");
    }

    #[test]
    fn invalid_shortcut_preference_falls_back_to_default() {
        let directory = test_directory("shortcut-fallback");
        fs::create_dir_all(&directory).expect("create test directory");
        let path = directory.join(QUICKCHAT_SHORTCUT_FILE);
        fs::write(&path, b"Ctrl+NotAKey").expect("write invalid shortcut");

        let loaded = shortcut_preference_from_path(&path);
        assert_eq!(loaded.accelerator, QUICKCHAT_SHORTCUT);
        fs::remove_dir_all(directory).expect("remove test directory");
    }

    #[test]
    fn browser_new_session_shortcut_preference_falls_back_to_default() {
        let directory = test_directory("shortcut-reserved");
        fs::create_dir_all(&directory).expect("create test directory");
        let path = directory.join(QUICKCHAT_SHORTCUT_FILE);
        fs::write(&path, "CmdOrCtrl+Shift+O").expect("write reserved shortcut");

        let loaded = shortcut_preference_from_path(&path);
        assert_eq!(loaded.accelerator, QUICKCHAT_SHORTCUT);
        fs::remove_dir_all(directory).expect("remove test directory");
    }

    #[test]
    fn new_session_shortcuts_reject_new_quickchat_preferences() {
        let platform_chords = if cfg!(target_os = "macos") {
            ["Super+KeyN", "Shift+Super+KeyO"]
        } else {
            ["Ctrl+KeyN", "Ctrl+Shift+KeyO"]
        };
        for accelerator in ["CmdOrCtrl+N", "CmdOrCtrl+Shift+O"]
            .into_iter()
            .chain(platform_chords)
        {
            assert!(validate_quickchat_shortcut(accelerator, None).is_err());
        }
        assert!(validate_quickchat_shortcut("Ctrl+Alt+KeyK", None).is_ok());
    }

    #[test]
    fn saved_desktop_new_session_shortcut_keeps_custom_binding() {
        let directory = test_directory("shortcut-existing-new-session");
        fs::create_dir_all(&directory).expect("create test directory");
        let path = directory.join(QUICKCHAT_SHORTCUT_FILE);
        let captured_accelerator = if cfg!(target_os = "macos") {
            "Super+KeyN"
        } else {
            "Ctrl+KeyN"
        };
        for accelerator in ["CmdOrCtrl+N", captured_accelerator] {
            persist_shortcut_preference(&path, Some(accelerator)).expect("write existing shortcut");
            let loaded = shortcut_preference_from_path(&path);
            assert_eq!(loaded.accelerator, accelerator);
            let state = QuickChatState::new(true);
            state.set_active_shortcut(loaded.accelerator, loaded.shortcut, true);
            assert!(state.matches_shortcut(&parse_shortcut("CmdOrCtrl+N").unwrap()));
            assert_eq!(fs::read_to_string(&path).unwrap(), accelerator);
            assert!(validate_quickchat_shortcut(accelerator, Some(loaded.shortcut)).is_ok());
            assert!(
                validate_quickchat_shortcut("CmdOrCtrl+Shift+O", Some(loaded.shortcut)).is_err()
            );
        }
        fs::remove_dir_all(directory).expect("remove test directory");
    }

    #[test]
    fn required_selection_does_not_offer_an_implicit_default() {
        let catalog = serde_json::from_value(serde_json::json!({
            "defaultId": "research", "selectionRequired": true, "mainKey": "main",
            "scope": "per-sender", "agents": [{ "id": "research" }, { "id": "writer" }]
        }))
        .expect("agents.list response");
        let agents = build_agents(&catalog).expect("selectable agents");
        assert_eq!(agents.len(), 2);
        assert!(!agents.iter().any(|agent| agent.is_default));
    }

    #[test]
    fn missing_pinned_agent_fails_sends_and_heals_identity() {
        let agents = [test_agent("main", true), test_agent("work", false)];

        let pinned = resolve_selected_agent(Some("work"), &agents, MissingSelection::Fail);
        assert_eq!(pinned.unwrap().expect("pinned agent").id, "work");
        let gone = resolve_selected_agent(Some("gone"), &agents, MissingSelection::Fail);
        assert!(gone.is_err());
        let healed =
            resolve_selected_agent(Some("gone"), &agents, MissingSelection::FallBackToDefault);
        assert_eq!(healed.unwrap().expect("default agent").id, "main");
    }

    #[test]
    fn shortcut_dispatch_matches_custom_accelerator() {
        let state = QuickChatState::new(true);
        let custom = parse_shortcut("Ctrl+Alt+KeyK").expect("custom shortcut");
        let default = parse_shortcut(QUICKCHAT_SHORTCUT).expect("default shortcut");
        state.set_active_shortcut("Ctrl+Alt+KeyK".to_string(), custom, true);

        assert!(state.matches_shortcut(&custom));
        assert!(!state.matches_shortcut(&default));
        state.set_shortcut_registered(false);
        assert!(!state.matches_shortcut(&custom));
    }

    #[test]
    fn target_size_is_identity_within_one_monitor() {
        // The single-monitor case must not move by even a pixel.
        assert_eq!(
            quickchat_target_size((1280.0, 720.0), 2.0, 2.0),
            (1280.0, 720.0)
        );
        assert_eq!(
            quickchat_target_size((640.0, 360.0), 1.0, 1.0),
            (640.0, 360.0)
        );
        assert_eq!(
            quickchat_target_size((960.0, 540.0), 1.5, 1.5),
            (960.0, 540.0)
        );
    }

    #[test]
    fn target_size_rescales_across_a_dpi_boundary() {
        // A 640pt window on a 2x display reports 1280px; on a 1x display it is
        // really 640px wide, and centring with 1280 would sit it far left.
        assert_eq!(
            quickchat_target_size((1280.0, 720.0), 2.0, 1.0),
            (640.0, 360.0)
        );
        // And the reverse direction.
        assert_eq!(
            quickchat_target_size((640.0, 360.0), 1.0, 2.0),
            (1280.0, 720.0)
        );
        // Fractional scales, as Windows and some Linux compositors report.
        assert_eq!(
            quickchat_target_size((1200.0, 600.0), 2.0, 1.5),
            (900.0, 450.0)
        );
    }

    #[test]
    fn target_size_falls_back_on_unusable_scales() {
        for scale in [0.0, -1.0, f64::NAN, f64::INFINITY] {
            assert_eq!(
                quickchat_target_size((800.0, 600.0), scale, 2.0),
                (800.0, 600.0)
            );
            assert_eq!(
                quickchat_target_size((800.0, 600.0), 2.0, scale),
                (800.0, 600.0)
            );
        }
    }
}
