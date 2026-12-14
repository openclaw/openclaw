import type { GatewaySessionRow, SessionsListResult } from "../../api/types.ts";
import { t } from "../../i18n/index.ts";
import { registerChatProviderReviewEnglish } from "../../i18n/locales/en-chat-provider-review.ts";
import type { SessionCapability } from "../../lib/sessions/index.ts";
import {
  isUiGlobalSessionKey,
  normalizeDefaultMainSessionAliasForUi,
  resolveUiSelectedSessionAgentId,
  type UiSessionDefaultsHost,
} from "../../lib/sessions/session-key.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import { readChatQueueForScope } from "./chat-queue.ts";
import type { ChatHost } from "./chat-send-contract.ts";

registerChatProviderReviewEnglish();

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
  const normalizedKey = normalizeDefaultMainSessionAliasForUi(sessionKey);
  const global = isUiGlobalSessionKey(sessionKey);
  const matches = (row: GatewaySessionRow, resultAgentId?: string | null) =>
    Boolean(normalizedKey) &&
    normalizeDefaultMainSessionAliasForUi(row.key) === normalizedKey &&
    (!global || (row.agentId ?? resultAgentId) === agentId);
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
        !item.pendingRunId && item.sendState !== "held" && item.sendState !== "executing-command",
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
