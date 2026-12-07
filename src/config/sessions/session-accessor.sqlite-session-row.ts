import { asFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { normalizeAgentId, parseAgentSessionKey } from "../../routing/session-key.js";
import type { SessionUsageSourceFacts } from "../../state/openclaw-agent-session-usage-schema.js";
import {
  deliveryContextFromSession,
  sessionDeliveryChannel,
} from "../../utils/delivery-context.read.js";
import { normalizeSessionRowChatType, normalizeText } from "./session-accessor.sqlite-normalize.js";
import { bindSessionEntryProvenance } from "./session-accessor.sqlite-provenance.js";
import { normalizeStatus } from "./session-accessor.sqlite-status.js";
import type { SessionEntryNumericSnapshot } from "./session-entry-numeric-snapshot.js";
import { deriveSessionPredicateColumns } from "./session-predicate-columns.js";
import { resolveSessionWindowCreatedAt } from "./session-window-created-at.js";
import type { SessionEntry } from "./types.js";

/** Doctor carries only numeric fields it converted; unrelated indexed facts stay untouched. */
export function bindSessionEntryNumericChanges(changes: SessionEntryNumericSnapshot) {
  return {
    node: {
      ...(changes.createdAt !== undefined ? { created_at: changes.createdAt } : {}),
      ...(changes.pinnedAt !== undefined ? { pinned_at: changes.pinnedAt } : {}),
      ...(changes.archivedAt !== undefined ? { archived_at: changes.archivedAt } : {}),
      ...(changes.lastReadAt !== undefined ? { last_read_at: changes.lastReadAt } : {}),
      ...(changes.lastInteractionAt !== undefined
        ? { last_interaction_at: changes.lastInteractionAt }
        : {}),
      ...(changes.lastActivityAt !== undefined ? { last_activity_at: changes.lastActivityAt } : {}),
    },
    window:
      changes.startedAt !== undefined || changes.endedAt !== undefined
        ? {
            ...(changes.startedAt !== undefined ? { started_at: changes.startedAt } : {}),
            ...(changes.endedAt !== undefined ? { ended_at: changes.endedAt } : {}),
          }
        : undefined,
  };
}

export function bindSessionRoot(params: {
  entry: SessionEntry;
  sessionKey: string;
  updatedAt: number;
}) {
  const updatedAt = Number.isFinite(params.entry.updatedAt)
    ? params.entry.updatedAt
    : params.updatedAt;
  return {
    session_id: params.entry.sessionId,
    session_key: params.sessionKey,
    reason: null,
    created_at: resolveSessionWindowCreatedAt(params.entry, updatedAt),
    updated_at: updatedAt,
    ...bindSessionEntryProvenance(params.entry),
    ...bindSessionWindowEntryProjection(params),
    primary_conversation_id: null,
  };
}

export function bindSessionWindowEntryProjection(params: {
  entry: SessionEntry;
  sessionKey: string;
}) {
  return {
    previous_session_id: normalizeText(params.entry.previousSessionId),
    session_scope: resolveSqliteSessionScope(params.entry, params.sessionKey),
    started_at: finiteSqliteNumber(params.entry.startedAt),
    ended_at: finiteSqliteNumber(params.entry.endedAt),
    status: normalizeStatus(params.entry.status),
    chat_type: normalizeSessionRowChatType(params.entry.chatType),
    channel: normalizeText(sessionDeliveryChannel(params.entry)),
    account_id: normalizeText(deliveryContextFromSession(params.entry)?.accountId),
    model_provider: normalizeText(params.entry.modelProvider),
    model: normalizeText(params.entry.model),
    agent_harness_id: normalizeText(params.entry.agentHarnessId),
    parent_session_key: normalizeText(params.entry.parentSessionKey),
    spawned_by: normalizeText(params.entry.spawnedBy),
    display_name: resolveSqliteSessionDisplayName(params.entry),
  };
}

/** Project canonical hot facts into the logical-node query columns. */
export function bindSessionNode(params: {
  entry: SessionEntry;
  entryJson: string;
  sessionKey: string;
  updatedAt: number;
}) {
  const actor = params.entry.createdActor;
  return {
    session_key: params.sessionKey,
    current_session_id: params.entry.sessionId,
    entry_json: params.entryJson,
    ...deriveSessionPredicateColumns(params.entryJson),
    entry_valid: 1,
    updated_at: params.updatedAt,
    status: normalizeStatus(params.entry.status),
    created_at: finiteSqliteNumber(params.entry.createdAt),
    created_via: normalizeSqliteCreatedVia(params.entry.createdVia),
    created_actor_type: normalizeSqliteCreatedActorType(actor?.type),
    created_actor_id: normalizeText(actor?.id),
    project_id: normalizeText(params.entry.projectId),
    parent_session_key:
      normalizeText(params.entry.parentSessionKey) ?? normalizeText(params.entry.spawnedBy),
    spawned_by: normalizeText(params.entry.spawnedBy),
    fork_source_session_key: normalizeText(params.entry.forkSource?.sessionKey),
    fork_source_session_id: normalizeText(params.entry.forkSource?.sessionId),
    fork_source_entry_id: normalizeText(params.entry.forkSource?.entryId),
    label: normalizeText(params.entry.label),
    display_name: normalizeText(params.entry.displayName),
    category: normalizeText(params.entry.category),
    icon: normalizeText(params.entry.icon),
    pinned_at: finiteSqliteNumber(params.entry.pinnedAt),
    archived_at: finiteSqliteNumber(params.entry.archivedAt),
    last_read_at: finiteSqliteNumber(params.entry.lastReadAt),
    last_interaction_at: finiteSqliteNumber(params.entry.lastInteractionAt),
    last_activity_at: finiteSqliteNumber(params.entry.lastActivityAt),
  };
}

/** Session facts a usage source keeps, also after the session is deleted. */
export function bindSessionUsageSourceFacts(
  sessionKey: string,
  entry: Pick<SessionEntry, "createdActor" | "visibility" | "usageFamilyKey">,
): SessionUsageSourceFacts {
  const agentId = parseAgentSessionKey(sessionKey)?.agentId;
  return {
    agent_id: agentId ? normalizeAgentId(agentId) : null,
    created_actor_type: normalizeSqliteCreatedActorType(entry.createdActor?.type),
    created_actor_id: normalizeText(entry.createdActor?.id),
    private: entry.visibility === "draft" ? 1 : 0,
    family_key: normalizeText(entry.usageFamilyKey) ?? sessionKey,
  };
}

function normalizeSqliteCreatedVia(value: SessionEntry["createdVia"]) {
  return value === "operator" ||
    value === "spawn" ||
    value === "channel" ||
    value === "cron" ||
    value === "talk" ||
    value === "run" ||
    value === "plugin" ||
    value === "internal"
    ? value
    : null;
}

function normalizeSqliteCreatedActorType(value: unknown) {
  return value === "human" || value === "agent" || value === "system" ? value : null;
}

function resolveSqliteSessionScope(
  entry: Pick<SessionEntry, "chatType">,
  sessionKey: string,
): "conversation" | "shared-main" | "group" | "channel" {
  const chatType = normalizeSessionRowChatType(entry.chatType);
  const normalizedKey = sessionKey.trim().toLowerCase();
  if (chatType === "direct" && (normalizedKey === "main" || normalizedKey.endsWith(":main"))) {
    return "shared-main";
  }
  if (chatType === "group" || chatType === "channel") {
    return chatType;
  }
  return "conversation";
}

function finiteSqliteNumber(value: unknown): number | null {
  return asFiniteNumber(value) ?? null;
}

function resolveSqliteSessionDisplayName(entry: SessionEntry): string | null {
  return (
    normalizeText(entry.displayName) ??
    normalizeText(entry.label) ??
    normalizeText(entry.subject) ??
    normalizeText(entry.groupId)
  );
}
