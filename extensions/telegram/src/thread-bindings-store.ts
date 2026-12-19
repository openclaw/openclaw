import { sha256Hex } from "openclaw/plugin-sdk/node-crypto-runtime";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { AccountScopedConversationBindingRecord } from "openclaw/plugin-sdk/thread-bindings-session-runtime";

export const TELEGRAM_THREAD_BINDINGS_NAMESPACE = "telegram.thread-bindings";
export const TELEGRAM_THREAD_BINDINGS_MAX_ENTRIES = 5_000;

type TelegramBindingTargetKind = "subagent" | "acp" | "session";

export type TelegramThreadBindingRecord =
  AccountScopedConversationBindingRecord<TelegramBindingTargetKind> & {
    botUserId?: number;
    topicEndpoint?: string;
    // Process-local visibility follows the live record through touches. The
    // stored row stays account-owned and sanitizeStoredBinding omits this.
    topicVisibility?: { key: string; deleted?: true };
    unverifiedPrivateTopic?: true;
    idleTimeoutMs?: number;
    maxAgeMs?: number;
    metadata?: Record<string, unknown>;
  };

export type TelegramThreadBindingManager = {
  accountId: string;
  readonly topicEndpoint: string;
  currentBotUserId: () => number | undefined;
  shouldPersistMutations: () => boolean;
  getIdleTimeoutMs: () => number;
  getMaxAgeMs: () => number;
  getByConversationId: (conversationId: string) => TelegramThreadBindingRecord | undefined;
  listBySessionKey: (targetSessionKey: string) => TelegramThreadBindingRecord[];
  listBindings: () => TelegramThreadBindingRecord[];
  touchConversation: (
    conversationId: string,
    at?: number,
  ) => Promise<TelegramThreadBindingRecord | null>;
  unbindConversation: (params: {
    conversationId: string;
    expected?: TelegramThreadBindingRecord;
    reason?: string;
    sendFarewell?: boolean;
    throwOnPersistError?: boolean;
  }) => Promise<TelegramThreadBindingRecord | null>;
  unbindBySessionKey: (params: {
    targetSessionKey: string;
    reason?: string;
    sendFarewell?: boolean;
    throwOnPersistError?: boolean;
  }) => Promise<TelegramThreadBindingRecord[]>;
  updateBySessionKey: (
    targetSessionKey: string,
    update: (entry: TelegramThreadBindingRecord, now: number) => TelegramThreadBindingRecord,
  ) => Promise<TelegramThreadBindingRecord[]>;
  /** @deprecated Use touchConversation or updateBySessionKey; compatible through 2026-12-31, removed in the first January 2027 stable. */
  updateConversationSync: (
    conversationId: string,
    update: (entry: TelegramThreadBindingRecord) => TelegramThreadBindingRecord | undefined,
  ) => TelegramThreadBindingRecord | null;
  stop: () => Promise<void>;
};

export function telegramBindingRevision(record: TelegramThreadBindingRecord) {
  const { accountId, conversationId, botUserId, boundAt, targetKind, targetSessionKey } = record;
  return sha256Hex(
    JSON.stringify([
      accountId,
      conversationId,
      record.topicEndpoint,
      botUserId,
      boundAt,
      targetKind,
      targetSessionKey,
    ]),
  );
}

export function resolveStoredBindingKey(params: {
  accountId: string;
  conversationId: string;
  topicEndpoint?: string;
  botUserId?: number;
}): string {
  // Separate overlapping topic IDs on disk, including private topics on different bots.
  // Shipped bindings have no endpoint and keep their original account/address keys.
  const address = `${params.accountId}\0${params.conversationId}`;
  const key = params.topicEndpoint
    ? JSON.stringify([
        params.accountId,
        params.conversationId,
        params.topicEndpoint,
        params.botUserId,
      ])
    : address;
  return sha256Hex(key).slice(0, 32);
}

export function normalizeMetadataForStore(
  metadata: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!metadata) {
    return undefined;
  }
  const serialized = JSON.stringify(metadata);
  if (!serialized) {
    return undefined;
  }
  const parsed = JSON.parse(serialized) as Record<string, unknown>;
  return Object.keys(parsed).length > 0 ? parsed : undefined;
}

export function sanitizeStoredBinding(
  accountId: string,
  entry: Partial<TelegramThreadBindingRecord> | null | undefined,
): TelegramThreadBindingRecord | null {
  const conversationId = normalizeOptionalString(entry?.conversationId);
  const targetSessionKey = normalizeOptionalString(entry?.targetSessionKey) ?? "";
  const targetKind =
    entry?.targetKind === "subagent" || entry?.targetKind === "session" ? entry.targetKind : "acp";
  if (!conversationId || !targetSessionKey) {
    return null;
  }
  const boundAt =
    typeof entry?.boundAt === "number" && Number.isFinite(entry.boundAt)
      ? Math.floor(entry.boundAt)
      : Date.now();
  const lastActivityAt =
    typeof entry?.lastActivityAt === "number" && Number.isFinite(entry.lastActivityAt)
      ? Math.floor(entry.lastActivityAt)
      : boundAt;
  const record: TelegramThreadBindingRecord = {
    accountId,
    conversationId,
    targetSessionKey,
    targetKind,
    boundAt,
    lastActivityAt,
  };
  if (
    entry?.botUserId !== undefined &&
    Number.isSafeInteger(entry.botUserId) &&
    entry.botUserId > 0
  ) {
    record.botUserId = entry.botUserId;
  }
  if (typeof entry?.topicEndpoint === "string") {
    record.topicEndpoint = entry.topicEndpoint;
  }
  if (typeof entry?.idleTimeoutMs === "number" && Number.isFinite(entry.idleTimeoutMs)) {
    record.idleTimeoutMs = Math.max(0, Math.floor(entry.idleTimeoutMs));
  }
  if (typeof entry?.maxAgeMs === "number" && Number.isFinite(entry.maxAgeMs)) {
    record.maxAgeMs = Math.max(0, Math.floor(entry.maxAgeMs));
  }
  for (const field of ["agentId", "label", "boundBy"] as const) {
    const value = entry?.[field];
    if (typeof value === "string" && value.trim()) {
      record[field] = value.trim();
    }
  }
  const metadata = normalizeMetadataForStore(
    entry?.metadata && typeof entry.metadata === "object" ? { ...entry.metadata } : undefined,
  );
  if (metadata) {
    record.metadata = metadata;
  }
  return record;
}
