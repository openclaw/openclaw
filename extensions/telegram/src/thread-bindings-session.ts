import {
  formatThreadBindingDurationLabel,
  resolveThreadBindingEffectiveExpiresAt,
  type SessionBindingBindInput,
  type SessionBindingRecord,
} from "openclaw/plugin-sdk/conversation-runtime";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { projectThreadBindingRecord } from "openclaw/plugin-sdk/thread-bindings-session-runtime";
import type { TelegramThreadBindingRecord } from "./thread-bindings-store.js";

export function resolveBindingKey(params: { accountId: string; conversationId: string }): string {
  return `${params.accountId}:${params.conversationId}`;
}

export function toSessionBindingRecord(
  record: TelegramThreadBindingRecord,
  defaults: { idleTimeoutMs: number; maxAgeMs: number },
): SessionBindingRecord {
  const lifecycleDuration = (field: "idleTimeoutMs" | "maxAgeMs") =>
    typeof record[field] === "number" ? Math.max(0, Math.floor(record[field])) : defaults[field];
  return projectThreadBindingRecord(record, {
    conversation: {
      channel: "telegram",
      conversationId: record.conversationId,
    },
    targetKind: record.targetKind === "subagent" ? "subagent" : "session",
    lifecycle: {
      expiresAt: resolveThreadBindingEffectiveExpiresAt({
        record,
        defaultIdleTimeoutMs: defaults.idleTimeoutMs,
        defaultMaxAgeMs: defaults.maxAgeMs,
      }),
      idleTimeoutMs: lifecycleDuration("idleTimeoutMs"),
      maxAgeMs: lifecycleDuration("maxAgeMs"),
    },
    metadata: (lifecycleMetadata) => ({
      ...lifecycleMetadata,
      ...record.metadata,
      idleTimeoutMs: lifecycleMetadata.idleTimeoutMs,
      maxAgeMs: lifecycleMetadata.maxAgeMs,
      lastActivityAt: lifecycleMetadata.lastActivityAt,
    }),
  });
}

export function fromSessionBindingInput(params: {
  accountId: string;
  existing?: TelegramThreadBindingRecord;
  input: {
    targetSessionKey: string;
    targetKind: TelegramThreadBindingRecord["targetKind"];
    conversationId: string;
    metadata?: Record<string, unknown>;
    lifetime?: SessionBindingBindInput["lifetime"];
  };
}): TelegramThreadBindingRecord {
  const now = Date.now();
  const metadata = params.input.metadata ?? {};
  const existing = params.existing;
  const targetKind = params.input.targetKind;
  const previous =
    existing?.targetSessionKey === params.input.targetSessionKey &&
    (existing.targetKind === "subagent") === (targetKind === "subagent")
      ? existing
      : undefined;

  const record: TelegramThreadBindingRecord = {
    accountId: params.accountId,
    conversationId: params.input.conversationId,
    targetKind,
    targetSessionKey: params.input.targetSessionKey,
    agentId: normalizeOptionalString(metadata.agentId) ?? previous?.agentId,
    label: normalizeOptionalString(metadata.label) ?? previous?.label,
    boundBy: normalizeOptionalString(metadata.boundBy) ?? previous?.boundBy,
    boundAt: now,
    lastActivityAt: now,
    metadata: {
      ...previous?.metadata,
      ...metadata,
    },
  };

  for (const key of ["idleTimeoutMs", "maxAgeMs"] as const) {
    const value = params.input.lifetime?.[key] ?? metadata[key];
    if (typeof value === "number" && Number.isFinite(value)) {
      record[key] = Math.max(0, Math.floor(value));
    } else if (typeof existing?.[key] === "number") {
      record[key] = existing[key];
    }
  }

  return record;
}

export function summarizeLifecycleForLog(
  record: TelegramThreadBindingRecord,
  defaults: {
    idleTimeoutMs: number;
    maxAgeMs: number;
  },
) {
  const idleTimeoutMs =
    typeof record.idleTimeoutMs === "number" ? record.idleTimeoutMs : defaults.idleTimeoutMs;
  const maxAgeMs = typeof record.maxAgeMs === "number" ? record.maxAgeMs : defaults.maxAgeMs;
  const idleLabel = formatThreadBindingDurationLabel(Math.max(0, Math.floor(idleTimeoutMs)));
  const maxAgeLabel = formatThreadBindingDurationLabel(Math.max(0, Math.floor(maxAgeMs)));
  return `idle=${idleLabel} maxAge=${maxAgeLabel}`;
}
