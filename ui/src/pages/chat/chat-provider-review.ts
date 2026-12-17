import type { GatewaySessionRow, SessionsListResult } from "../../api/types.ts";
import { t } from "../../i18n/index.ts";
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
  if (stored) {
    const rows = [
      ...(host.sessionsResult?.sessions.filter((row) => matches(row, host.sessionsResultAgentId)) ??
        []),
      ...(host.sessions?.state?.result?.sessions.filter((row) =>
        matches(row, host.sessions?.state?.agentId),
      ) ?? []),
    ].map((row) => host.sessions?.projectRows?.([row])[0] ?? row);
    // One folded address can refer to several live rows; no holding row may be bypassed.
    return (
      rows.find((row) => row.providerReview) ??
      rows.find((row) => row.sendDisabledReason) ??
      rows[0]
    );
  }
  const row =
    host.sessionsResult?.sessions.find((candidate) =>
      matches(candidate, host.sessionsResultAgentId),
    ) ??
    host.sessions?.state?.result?.sessions.find((candidate) =>
      matches(candidate, host.sessions?.state?.agentId),
    );
  return row && (host.sessions?.projectRows?.([row])[0] ?? row);
}

export function holdProviderReviewQueuedInputs(
  host: ChatHost,
  sessionKey = host.sessionKey,
  agentId = resolveUiSelectedSessionAgentId(host),
): boolean {
  const updates = readChatQueueForScope(host, sessionKey, agentId)
    .filter(
      (item) =>
        !item.pendingRunId &&
        item.sendState !== "held" &&
        item.sendState !== "executing-command" &&
        (item.routingSessionKey === undefined ||
          uiConversationMatches(host, sessionKey, item.routingSessionKey, item.agentId, agentId)),
    )
    .map((item) => ({
      id: item.id,
      update: (entry: typeof item) => ({
        ...entry,
        sendState: "held" as const,
        sendError: t("chat.providerReview.queuedInputHeld"),
      }),
    }));
  return updates.length === 0 || chatOutboxOwner(host).update(host, updates) !== null;
}
