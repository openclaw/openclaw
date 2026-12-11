import { isProxy } from "node:util/types";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { operatorScopeSatisfied } from "../shared/operator-scope-compat.js";
import {
  GATEWAY_EVENT_DEVICE_PAIR_CHANGED,
  GATEWAY_EVENT_ID_PEOPLE_CHANGED,
  GATEWAY_EVENT_NODE_RUNNER_INVENTORY_CHANGED,
  GATEWAY_EVENT_CATALOG_ROUTES_CHANGED,
  GATEWAY_EVENT_UPDATE_RUN_CHANGED,
  MODEL_RUN_OUTPUT,
} from "./events.js";
import {
  ADMIN_SCOPE,
  APPROVALS_SCOPE,
  PAIRING_SCOPE,
  QUESTIONS_SCOPE,
  READ_SCOPE,
  SESSION_READ_SCOPE,
  TALK_SCOPE,
  WRITE_SCOPE,
} from "./operator-scopes.js";
import { isPublicationTransportScope } from "./publication-reader.js";
import type { GatewayPluginEventScope } from "./server-broadcast-types.js";
import type { GatewayWsClient } from "./server/ws-types.js";

// Pairing scope is for device-pairing handshakes only; chat transcript events
// require operator-level session access. Pairing-scoped and node-role clients
// must not passively receive chat-class broadcasts.
const EVENT_SCOPE_GUARDS: Record<string, string[]> = {
  agent: [SESSION_READ_SCOPE],
  [MODEL_RUN_OUTPUT]: [WRITE_SCOPE],
  [GATEWAY_EVENT_ID_PEOPLE_CHANGED]: [ADMIN_SCOPE],
  chat: [SESSION_READ_SCOPE],
  // This keyless, redacted invalidation tells session readers to refresh their own projection.
  "chat.metadata.changed": [SESSION_READ_SCOPE],
  "board.changed": [SESSION_READ_SCOPE],
  "board.command": [SESSION_READ_SCOPE],
  "progressCard.changed": [SESSION_READ_SCOPE],
  "ui.command": [READ_SCOPE],
  "chat.send_timing": [READ_SCOPE],
  "chat.side_result": [SESSION_READ_SCOPE],
  cron: [READ_SCOPE],
  "cron.inventory.changed": [READ_SCOPE],
  "worktrees.branches.changed": [WRITE_SCOPE],
  "projects.checkoutOptions.changed": [SESSION_READ_SCOPE],
  health: [],
  "exec.approval.requested": [APPROVALS_SCOPE],
  "exec.approval.resolved": [APPROVALS_SCOPE],
  "question.requested": [QUESTIONS_SCOPE],
  "question.resolved": [QUESTIONS_SCOPE],
  // Carries a proactive check's reply preview and delivery target; same scope as last-heartbeat.
  heartbeat: [READ_SCOPE],
  "plugin.approval.requested": [APPROVALS_SCOPE],
  "plugin.approval.resolved": [APPROVALS_SCOPE],
  "openclaw.approval.requested": [APPROVALS_SCOPE],
  "openclaw.approval.resolved": [APPROVALS_SCOPE],
  // The frame cadence itself exposes person activity; match system-presence access.
  presence: [SESSION_READ_SCOPE],
  shutdown: [],
  "gateway.suspension": [],
  tick: [],
  "talk.event": [READ_SCOPE, SESSION_READ_SCOPE],
  "talk.mode": [TALK_SCOPE],
  "talk.voice.change": [TALK_SCOPE],
  task: [READ_SCOPE],
  "task.suggestion": [READ_SCOPE],
  "update.available": [],
  [GATEWAY_EVENT_UPDATE_RUN_CHANGED]: [ADMIN_SCOPE],
  // Hash-only change notice after a persisted config write; content stays
  // behind the operator-scoped config.get.
  "config.changed": [READ_SCOPE],
  "agent.identity.changed": [READ_SCOPE],
  "users.prefs.changed": [SESSION_READ_SCOPE],
  "mentions.changed": [SESSION_READ_SCOPE],
  "mentions.failed": [SESSION_READ_SCOPE],
  "skills.changed": [READ_SCOPE],
  "plugins.changed": [READ_SCOPE],
  [GATEWAY_EVENT_CATALOG_ROUTES_CHANGED]: [SESSION_READ_SCOPE],
  "plugins.install.progress": [ADMIN_SCOPE],
  "templates.add.progress": [ADMIN_SCOPE],
  "voicewake.changed": [READ_SCOPE],
  "voicewake.routing.changed": [READ_SCOPE],
  [GATEWAY_EVENT_DEVICE_PAIR_CHANGED]: [PAIRING_SCOPE],
  "device.pair.requested": [PAIRING_SCOPE],
  "device.pair.resolved": [PAIRING_SCOPE],
  "device.pair.setup.completed": [PAIRING_SCOPE],
  "device.pair.setup.deliveryUncertain": [PAIRING_SCOPE],
  "node.pair.requested": [PAIRING_SCOPE],
  "node.pair.resolved": [PAIRING_SCOPE],
  "node.presence": [READ_SCOPE],
  "node.hostStats": [READ_SCOPE],
  [GATEWAY_EVENT_NODE_RUNNER_INVENTORY_CHANGED]: [READ_SCOPE],
  "sessions.catalog.host": [READ_SCOPE],
  "sessions.changed": [SESSION_READ_SCOPE],
  "sessions.processes.changed": [SESSION_READ_SCOPE],
  "controlUi.sessionPullRequests.changed": [SESSION_READ_SCOPE],
  "plugins.controlUi.changed": [READ_SCOPE],
  "mcp.app.resourceUpdated": [READ_SCOPE],
  "mcp.app.hostContextChanged": [READ_SCOPE],
  "session.approval": [APPROVALS_SCOPE],
  "session.message": [SESSION_READ_SCOPE],
  "session.narration": [SESSION_READ_SCOPE],
  "session.observer": [SESSION_READ_SCOPE],
  "session.operation": [READ_SCOPE],
  "session.sharing": [READ_SCOPE],
  "session.sharing.evidence": [READ_SCOPE],
  "session.suggestion": [SESSION_READ_SCOPE],
  "session.reaction": [SESSION_READ_SCOPE],
  "session.typing": [SESSION_READ_SCOPE],
  "session.tool": [SESSION_READ_SCOPE],
  "socket.drain": [SESSION_READ_SCOPE],
  // Operator terminal byte/exit streams. Admin-gated to match the terminal.*
  // methods; also targeted to the owning connection at broadcast time.
  "terminal.data": [ADMIN_SCOPE],
  "terminal.exit": [ADMIN_SCOPE],
  "portal.changed": [READ_SCOPE],
};

const SESSION_CATALOG_INVALIDATIONS = new Set(["delete", "groups", "sharing", "profile-identity"]);

/** Classify source envelopes without invoking getters, toJSON, or Proxy traps. */
export function isPlainEventPayload(payload: unknown): payload is Record<string, unknown> {
  if (isProxy(payload) || !isRecord(payload)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(payload);
  return (prototype === null || prototype === Object.prototype) && !("toJSON" in payload);
}

export function resolveBroadcastSessionScope(
  payload: unknown,
  explicit: readonly string[] | undefined,
  explicitAgentId: string | undefined,
): { sessionKeys: readonly string[]; agentId?: string } {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return {
      sessionKeys: explicit ?? [],
      ...(explicitAgentId ? { agentId: explicitAgentId } : {}),
    };
  }
  // SAFETY: Internal event envelopes supply these optional fields; consumed values are checked below.
  const record = payload as {
    sessionKey?: unknown;
    agentId?: unknown;
    suggestion?: { sessionKey?: unknown; agentId?: unknown };
    request?: { sessionKey?: unknown; agentId?: unknown };
  };
  const source = [record, record.suggestion, record.request].find(
    (candidate) => typeof candidate?.sessionKey === "string" && candidate.sessionKey.trim(),
  );
  const sessionKey = typeof source?.sessionKey === "string" ? source.sessionKey.trim() : "";
  const agentId =
    explicitAgentId ??
    (typeof source?.agentId === "string" ? source.agentId.trim() || undefined : undefined);
  return {
    sessionKeys: explicit?.length ? explicit : sessionKey ? [sessionKey] : [],
    ...(agentId ? { agentId } : {}),
  };
}

/** Realtime Talk stays operator-only; session readers receive only targeted dictation. */
export function isTargetedTranscriptionEvent(payload: unknown, targeted: boolean): boolean {
  return (
    targeted &&
    isPlainEventPayload(payload) &&
    typeof Object.getOwnPropertyDescriptor(payload, "transcriptionSessionId")?.value === "string"
  );
}

export function isRetryArmCancellation(
  event: string,
  payload: unknown,
  targeted: boolean,
): boolean {
  if (event !== "sessions.changed" || !targeted || !isPlainEventPayload(payload)) {
    return false;
  }
  const fields = Object.getOwnPropertyDescriptors(payload);
  return (
    Object.keys(fields).length === 2 &&
    fields.reason?.value === "abort" &&
    typeof fields.retryArmId?.value === "string" &&
    fields.retryArmId.value.length > 0
  );
}

export function isSessionReadInvalidation(
  event: string,
  payload: unknown,
  targeted: boolean,
): boolean {
  if (!isPlainEventPayload(payload)) {
    return false;
  }
  const fields = Object.entries(Object.getOwnPropertyDescriptors(payload));
  if (event === "mentions.changed") {
    // Inbox producers target only the recipient's connections; this signal carries no message data.
    return (
      targeted &&
      Object.hasOwn(payload, "gatewayInstanceId") &&
      Object.hasOwn(payload, "revision") &&
      fields.every(
        ([key, field]) =>
          "value" in field &&
          ((key === "gatewayInstanceId" && typeof field.value === "string") ||
            (key === "revision" && Number.isSafeInteger(field.value) && field.value >= 0)),
      )
    );
  }
  if (event === "projects.checkoutOptions.changed") {
    return (
      targeted &&
      Object.hasOwn(payload, "projectId") &&
      fields.every(
        ([key, field]) =>
          "value" in field &&
          ((key === "projectId" && typeof field.value === "string") ||
            (key === "agentId" && (field.value === undefined || typeof field.value === "string"))),
      )
    );
  }
  if (isRetryArmCancellation(event, payload, targeted)) {
    return true;
  }
  // Hidden/deleted rows send subscribed readers only a signal to repeat an authorized read.
  return (
    event === "sessions.changed" &&
    targeted &&
    Object.hasOwn(payload, "reason") &&
    fields.every(
      ([key, field]) =>
        "value" in field &&
        ((key === "reason" && SESSION_CATALOG_INVALIDATIONS.has(field.value)) ||
          (key === "ts" && typeof field.value === "number" && Number.isFinite(field.value))),
    )
  );
}

/** Undefined means an ordinary event; null withholds an invalid metadata envelope from scoped readers. */
export function metadataInvalidationFragment(
  event: string,
  payload: unknown,
): string | null | undefined {
  if (event !== "chat.metadata.changed" && event !== GATEWAY_EVENT_CATALOG_ROUTES_CHANGED) {
    return undefined;
  }
  if (!isPlainEventPayload(payload)) {
    return null;
  }
  const keys = Reflect.ownKeys(payload);
  if (keys.length === 0) {
    return ',"payload":{}';
  }
  if (event === GATEWAY_EVENT_CATALOG_ROUTES_CHANGED) {
    const field = Object.getOwnPropertyDescriptor(payload, "generation");
    return keys.length === 1 &&
      field?.enumerable &&
      "value" in field &&
      Number.isSafeInteger(field.value) &&
      field.value >= 0
      ? `,"payload":{"generation":${field.value}}`
      : null;
  }
  const fields: Record<string, boolean> = {};
  for (const key of keys) {
    if (key !== "modelSelectionChanged" && key !== "modelCatalogChanged" && key !== "authChanged") {
      return null;
    }
    const field = Object.getOwnPropertyDescriptor(payload, key);
    if (
      !field?.enumerable ||
      !("value" in field) ||
      typeof field.value !== "boolean" ||
      (key === "modelSelectionChanged" && !field.value)
    ) {
      return null;
    }
    fields[key] = field.value;
  }
  return `,"payload":${JSON.stringify(fields)}`;
}

export function hasEventScope(
  client: GatewayWsClient,
  event: string,
  explicitPluginScope?: GatewayPluginEventScope,
  context: {
    ownRunQuestion?: boolean;
    hasSessionReadContext?: () => boolean;
    participationApprovalRecipient?: (client: GatewayWsClient) => boolean;
  } = {},
): boolean {
  const { ownRunQuestion, hasSessionReadContext, participationApprovalRecipient } = context;
  if (
    client.internal?.publicationTransport ||
    client.connect.scopes?.some(isPublicationTransportScope)
  ) {
    return event === "tick";
  }
  if (client.connectionKind === "worker") {
    return false;
  }
  const role = client.connect.role ?? "operator";
  const scopes = client.connect.scopes ?? [];
  const required = EVENT_SCOPE_GUARDS[event];
  const pluginScope =
    explicitPluginScope || (!required && event.startsWith("plugin.") ? WRITE_SCOPE : undefined);
  if (pluginScope) {
    return role === "operator" && operatorScopeSatisfied(pluginScope, scopes);
  }
  if (!required) {
    return false;
  }
  const participationApproval =
    participationApprovalRecipient !== undefined &&
    (event === "exec.approval.requested" ||
      event === "exec.approval.resolved" ||
      event === "session.approval");
  if (participationApproval) {
    try {
      if (!participationApprovalRecipient(client)) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return (
    required.length === 0 ||
    (role === "operator" &&
      (required.some(
        (scope) =>
          operatorScopeSatisfied(scope, scopes) &&
          (scope !== SESSION_READ_SCOPE ||
            // Presence carries no session content; its recipient projection filters rows.
            event === "presence" ||
            operatorScopeSatisfied(READ_SCOPE, scopes) ||
            hasSessionReadContext?.() === true),
      ) ||
        (ownRunQuestion && operatorScopeSatisfied("operator.sessions.write", scopes)) ||
        participationApproval))
  );
}

/** Preserve transport liveness without exposing arbitrary tick payloads or state versions. */
export function isPublicationTransportEventAllowed(
  client: GatewayWsClient,
  event: string,
  payload: unknown,
  stateVersion: unknown,
): boolean {
  if (
    !client.internal?.publicationTransport &&
    !client.connect.scopes?.some(isPublicationTransportScope)
  ) {
    return true;
  }
  const fields =
    event === "tick" && isPlainEventPayload(payload)
      ? Object.getOwnPropertyDescriptors(payload)
      : undefined;
  return Boolean(
    fields &&
    Reflect.ownKeys(fields).length === 1 &&
    fields.ts &&
    "value" in fields.ts &&
    typeof fields.ts.value === "number" &&
    Number.isFinite(fields.ts.value) &&
    stateVersion === undefined,
  );
}
