import type { GatewaySessionRow, SessionsListResult } from "../../api/types.ts";
import { t } from "../../i18n/index.ts";
import { isCapturedInterrupt } from "../../lib/chat/chat-queue-order.ts";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import type { SessionCapability } from "../../lib/sessions/index.ts";
import {
  isUiGlobalSessionKey,
  uiConversationMatches,
  normalizeDefaultMainSessionAliasForUi,
  normalizeStoredUiSessionKey,
  resolveUiSelectedSessionAgentId,
  type UiSessionDefaultsHost,
} from "../../lib/sessions/session-key.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import { readChatQueueForScope } from "./chat-queue.ts";
import type { ChatHost } from "./chat-send-contract.ts";
import { holdQueuedMessageEdit, isQueuedMessageBeingEdited } from "./queued-message-edit.ts";

export type ChatProviderReview = NonNullable<GatewaySessionRow["providerReview"]>;

type ReviewHost = UiSessionDefaultsHost & {
  sessionKey: string;
  sessions?: Partial<SessionCapability>;
  sessionsResult?: SessionsListResult | null;
  sessionsResultAgentId?: string | null;
};

export function chatProviderReviewRow(
  host: ReviewHost,
  sessionKey = host.sessionKey,
  agentId = resolveUiSelectedSessionAgentId(host),
): GatewaySessionRow | undefined {
  return readChatProviderReviewRow(host, sessionKey, agentId, false);
}

export function storedChatProviderReviewRow(
  host: ReviewHost,
  sessionKey: string,
  agentId = resolveUiSelectedSessionAgentId(host),
): GatewaySessionRow | undefined {
  return readChatProviderReviewRow(host, sessionKey, agentId, true);
}

function readChatProviderReviewRow(
  host: ReviewHost,
  sessionKey: string,
  agentId: string | undefined,
  stored: boolean,
): GatewaySessionRow | undefined {
  const normalize = stored ? normalizeStoredUiSessionKey : normalizeDefaultMainSessionAliasForUi;
  const normalizedKey = normalize(sessionKey);
  const global = isUiGlobalSessionKey(sessionKey);
  const matches = (row: GatewaySessionRow, resultAgentId?: string | null) =>
    Boolean(normalizedKey) &&
    normalize(row.key) === normalizedKey &&
    (!global || (row.agentId ?? resultAgentId) === agentId);
  let first: GatewaySessionRow | undefined;
  let disabled: GatewaySessionRow | undefined;
  const readRows = (
    rows: readonly GatewaySessionRow[] | undefined,
    resultAgentId?: string | null,
  ) => {
    for (const row of rows ?? []) {
      if (!matches(row, resultAgentId)) {
        continue;
      }
      const projected = host.sessions?.projectRows?.([row])[0] ?? row;
      if (!stored || projected.providerReview) {
        return projected;
      }
      first ??= projected;
      if (projected.sendDisabledReason) {
        disabled ??= projected;
      }
    }
    return undefined;
  };
  // One folded address can refer to several live rows; no holding row may be bypassed.
  return (
    readRows(host.sessionsResult?.sessions, host.sessionsResultAgentId) ??
    readRows(host.sessions?.state?.result?.sessions, host.sessions?.state?.agentId) ??
    disabled ??
    first
  );
}

export function holdProviderReviewQueuedInputs(
  host: ChatHost,
  sessionKey = host.sessionKey,
  agentId = resolveUiSelectedSessionAgentId(host),
): boolean {
  const sources = new Map<string, ChatQueueItem>();
  const updates = readChatQueueForScope(host, sessionKey, agentId)
    .filter(
      (item) =>
        !item.pendingRunId &&
        item.sendState !== "held" &&
        item.sendState !== "executing-command" &&
        !(
          item.sendState === "failed" &&
          isQueuedMessageBeingEdited(host, item.id) &&
          (isCapturedInterrupt(item) ||
            (item.sendAttempts === 0 && item.sendSubmittedAtMs !== undefined))
        ) &&
        (item.routingSessionKey === undefined ||
          uiConversationMatches(host, sessionKey, item.routingSessionKey, item.agentId, agentId)),
    )
    .map(({ id }) => ({
      id,
      update: (entry: ChatQueueItem) => {
        sources.set(id, entry);
        return {
          ...entry,
          sendState: "held" as const,
          sendError: t("chat.providerReview.queuedInputHeld"),
        };
      },
    }));
  if (!updates.length) {
    return true;
  }
  const held = chatOutboxOwner(host).update(host, updates);
  for (const item of held ?? []) {
    if (item) {
      holdQueuedMessageEdit(host, sources.get(item.id)!, item);
    }
  }
  return held !== null;
}
