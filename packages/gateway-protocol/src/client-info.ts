import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";

export const GATEWAY_CLIENT_IDS = {
  WEBCHAT_UI: "webchat-ui",
  CONTROL_UI: "openclaw-control-ui",
  BROWSER_COPILOT: "openclaw-browser-copilot",
  TUI: "openclaw-tui",
  WEBCHAT: "webchat",
  CLI: "cli",
  GATEWAY_CLIENT: "gateway-client",
  MACOS_APP: "openclaw-macos",
  LINUX_APP: "openclaw-linux",
  IOS_APP: "openclaw-ios",
  WATCHOS_APP: "openclaw-watchos",
  ANDROID_APP: "openclaw-android",
  NODE_HOST: "node-host",
  WORKER: "openclaw-worker",
  TEST: "test",
  FINGERPRINT: "fingerprint",
  PROBE: "openclaw-probe",
} as const;

export type GatewayClientId = (typeof GATEWAY_CLIENT_IDS)[keyof typeof GATEWAY_CLIENT_IDS];

export const GATEWAY_CLIENT_NAMES = GATEWAY_CLIENT_IDS;
export type GatewayClientName = GatewayClientId;

export const GATEWAY_CLIENT_MODES = {
  WEBCHAT: "webchat",
  CLI: "cli",
  UI: "ui",
  BACKEND: "backend",
  NODE: "node",
  WORKER: "worker",
  PROBE: "probe",
  TEST: "test",
} as const;

export function isNativeAppUiClient(client?: {
  id?: string | null;
  mode?: string | null;
}): boolean {
  return (
    client?.mode === GATEWAY_CLIENT_MODES.UI &&
    (client.id === GATEWAY_CLIENT_IDS.MACOS_APP ||
      client.id === GATEWAY_CLIENT_IDS.LINUX_APP ||
      client.id === GATEWAY_CLIENT_IDS.IOS_APP ||
      client.id === GATEWAY_CLIENT_IDS.ANDROID_APP)
  );
}

export function isControlUiClient(client?: { id?: string | null; mode?: string | null }): boolean {
  return client?.id === GATEWAY_CLIENT_IDS.CONTROL_UI || isNativeAppUiClient(client);
}

export type GatewayClientMode = (typeof GATEWAY_CLIENT_MODES)[keyof typeof GATEWAY_CLIENT_MODES];

export type GatewayClientInfo = {
  id: GatewayClientId;
  displayName?: string;
  version: string;
  buildId?: string;
  platform: string;
  deviceFamily?: string;
  modelIdentifier?: string;
  timeZone?: string;
  mode: GatewayClientMode;
  instanceId?: string;
};

export const LONG_OPERATION_RECEIPTS = "long-operation-receipts-v1";
export const OPTIONAL_AUTH_ACCOUNT_NAME_CAP = "optional-auth-account-name";

export const GATEWAY_CLIENT_CAPS = {
  HELLO_FEATURE_CATALOG: "hello-feature-catalog-v1",
  AGENT_KIND: "agent-kind",
  APPROVALS: "approvals",
  APPROVAL_REVIEW_EVIDENCE: "approval-review-evidence",
  CHAT_CURSOR_COMMANDS_ON_DEMAND: "chat-cursor-commands-on-demand",
  CHAT_SUBSCRIPTION_TAIL: "chat-subscription-tail-v1",
  CHAT_ONLY_ASSISTANT_TEXT: "chat-only-assistant-text",
  CHAT_SEND_TIMING: "chat-send-timing",
  CHAT_VIDEO_UPLOAD: "chat-video-upload",
  CHAT_QUEUE_STATUS: "chat-queue-status",
  CHAT_HISTORY_QUEUE_OBSERVATION: "chat-history-queue-observation",
  CHAT_HISTORY_COMPACT_DELTA: "chat-history-compact-delta-v1",
  CHAT_HISTORY_UNCLIPPED_RUN: "chat-history-unclipped-run",
  CHAT_HISTORY_SILENT_REPLY: "chat-history-silent-reply",
  EXEC_APPROVALS: "exec-approvals",
  HEALTH_SUMMARY: "health-summary",
  HELLO_HEALTH_ON_DEMAND: "hello-health-on-demand",
  HELLO_PRESENCE_SELF: "hello-presence-self",
  INLINE_WIDGETS: "inline-widgets",
  INVITE_PENDING_PROFILES: "invite-pending-profiles",
  LONG_OPERATION_RECEIPTS,
  MODEL_CATALOG_REFRESH_WAIT: "model-catalog-refresh-wait",
  MODEL_CATALOG_SNAPSHOT: "model-catalog-snapshot",
  MODEL_SELECTION_POLICY: "model-selection-policy",
  MODEL_WAIT_STATUS: "model-wait-status",
  NO_QUESTION_INPUT: "no-question-input",
  OPTIONAL_AUTH_ACCOUNT_NAME: OPTIONAL_AUTH_ACCOUNT_NAME_CAP,
  QUESTION_FORM_MESSAGE: "question-form-message",
  QUESTION_REQUESTER_SESSION: "question-requester-session",
  RUN_TOOL_BINDINGS: "run-tool-bindings",
  ROSTER_MESSAGE_BODIES_OPTIONAL: "roster-message-bodies-optional",
  SECRET_STORE_OWNER: "secret-store-owner",
  SESSION_SCOPED_EVENTS: "session-scoped-events",
  SESSION_EDITOR_ATTACHMENT_WARNINGS: "session-editor-attachment-warnings",
  SESSION_EDITOR_INLINE_VIDEO: "session-editor-inline-video",
  SESSION_FILE_STAT_RETRY: "session-file-stat-retry",
  SESSION_SCOPED_STREAM_DELTAS: "session-scoped-stream-deltas",
  PERSONAL_SESSION_PINS: "personal-session-pins",
  SESSION_SEARCH_MATCH_LINES: "session-search-match-lines",
  SESSION_ROW_DELTAS: "session-row-deltas",
  SESSION_EVENT_FIELD_REFS: "session-event-field-refs",
  SHUTDOWN_UPDATE_RUN_ID: "shutdown-update-run-id",
  PLUGIN_APPROVALS: "plugin-approvals",
  PRESENCE_DELTAS: "presence-deltas",
  PRESENCE_ON_DEMAND: "presence-on-demand",
  TASK_SUGGESTIONS: "task-suggestions",
  TEMPLATE_GREETING_PENDING: "template-greeting-pending",
  TEMPLATE_SCRIPTS: "template-scripts",
  TERMINAL_OFFSET_SEQ: "terminal-offset-seq",
  TERMINAL_SESSION_METADATA: "terminal-session-metadata",
  TERMINAL_UPLOAD_PATH_STYLE: "terminal-upload-path-style",
  TOOL_EVENTS: "tool-events",
  COMPACT_TOOL_EVENTS: "compact-tool-events",
  UI_AGENT_GITHUB_SETTINGS: "ui-agent-github-settings",
  UI_COMMANDS: "ui-commands",
  UI_DESKTOP_COMMANDS: "ui-desktop-commands",
  ULTRAFAST: "ultrafast",
  UPDATE_HOST_INSTALL: "update-host-install",
  USAGE_REFRESHING: "usage-refreshing",
} as const;

export type GatewayClientCap = (typeof GATEWAY_CLIENT_CAPS)[keyof typeof GATEWAY_CLIENT_CAPS];

const GATEWAY_CLIENT_ID_BY_VALUE = new Map<string, GatewayClientId>(
  Object.values(GATEWAY_CLIENT_IDS).map((value) => [value, value]),
);
const GATEWAY_CLIENT_MODE_BY_VALUE = new Map<string, GatewayClientMode>(
  Object.values(GATEWAY_CLIENT_MODES).map((value) => [value, value]),
);

export function normalizeGatewayClientId(raw?: string | null): GatewayClientId | undefined {
  return GATEWAY_CLIENT_ID_BY_VALUE.get(normalizeOptionalLowercaseString(raw) ?? "");
}

export function normalizeGatewayClientName(raw?: string | null): GatewayClientName | undefined {
  return normalizeGatewayClientId(raw);
}

export function normalizeGatewayClientMode(raw?: string | null): GatewayClientMode | undefined {
  return GATEWAY_CLIENT_MODE_BY_VALUE.get(normalizeOptionalLowercaseString(raw) ?? "");
}

export function supportsSubscriptionTail(connect?: { client: GatewayClientInfo; caps?: string[] }) {
  return (
    connect?.client.id === GATEWAY_CLIENT_IDS.CONTROL_UI &&
    connect.client.mode === GATEWAY_CLIENT_MODES.WEBCHAT &&
    hasGatewayClientCap(connect.caps, GATEWAY_CLIENT_CAPS.CHAT_SUBSCRIPTION_TAIL)
  );
}

export function hasGatewayClientCap(
  caps: string[] | null | undefined,
  cap: GatewayClientCap,
): boolean {
  if (!Array.isArray(caps)) {
    return false;
  }
  return caps.includes(cap);
}
