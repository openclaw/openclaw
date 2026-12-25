import { readSessionMessageIdentity } from "@openclaw/gateway-client/browser";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { refreshUsageCostCard } from "./chat-command-executor.ts";
import type { ChatCommandHost } from "./chat-commands.ts";
import { publishChatSessionProjectionMessages } from "./history-merge.ts";

const USAGE_COST_REFRESH_BUDGET_MS = 15_000;

export type UsageCostRefreshOptions = {
  host: ChatCommandHost;
  client: GatewayBrowserClient;
  sessionKey: string;
  agentId: string | undefined;
  cardMessageId: string;
  isCurrent: () => boolean;
};

export function runUsageCostCardRefresh(options: UsageCostRefreshOptions): Promise<void> {
  return refreshUsageCostCardInBackground(options);
}

async function refreshUsageCostCardInBackground(options: UsageCostRefreshOptions): Promise<void> {
  const deadline = Date.now() + USAGE_COST_REFRESH_BUDGET_MS;
  let lastUsageUpdatedAt = 0;
  let publicationPending = false;
  let notifyPublication: (() => void) | undefined;
  const unsubscribe = options.client.addEventListener((event) => {
    if (event.event !== "chat.metadata.changed") {
      return;
    }
    const publication = asOptionalRecord(event.payload);
    const publishedAgentId = publication?.agentId;
    const usageUpdatedAt = publication?.usageUpdatedAt;
    if (typeof publishedAgentId !== "string" || typeof usageUpdatedAt !== "number") {
      return;
    }
    if (publication?.usageRefreshFailed === true) {
      return;
    }
    if (options.agentId !== undefined && publishedAgentId !== options.agentId) {
      return;
    }
    if (usageUpdatedAt <= lastUsageUpdatedAt) {
      return;
    }
    lastUsageUpdatedAt = usageUpdatedAt;
    publicationPending = true;
    const notify = notifyPublication;
    notifyPublication = undefined;
    notify?.();
  });
  try {
    for (;;) {
      if (!options.isCurrent() || deadline - Date.now() <= 0) {
        return;
      }
      if (!publicationPending) {
        const woken = await new Promise<boolean>((resolve) => {
          const timer = setTimeout(() => {
            notifyPublication = undefined;
            resolve(false);
          }, deadline - Date.now());
          notifyPublication = () => {
            clearTimeout(timer);
            resolve(true);
          };
        });
        if (!woken) {
          return;
        }
      }
      publicationPending = false;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return;
      }
      const controller = new AbortController();
      const abortTimer = setTimeout(() => controller.abort(), remaining);
      let refreshed;
      try {
        refreshed = await refreshUsageCostCard(
          options.client,
          options.sessionKey,
          options.agentId,
          controller.signal,
        );
      } catch {
        return;
      } finally {
        clearTimeout(abortTimer);
      }
      if (!options.isCurrent() || deadline - Date.now() <= 0) {
        return;
      }
      if (!refreshed.fresh) {
        continue;
      }
      replaceUsageCostCardMessage(options.host, options.cardMessageId, refreshed.content);
      return;
    }
  } finally {
    unsubscribe();
  }
}

function replaceUsageCostCardMessage(
  host: ChatCommandHost,
  messageId: string,
  content: string,
): void {
  const messages = host.chatMessages;
  const index = messages.findIndex(
    (message) => readSessionMessageIdentity(message)?.id === messageId,
  );
  if (index === -1) {
    return;
  }
  const updated = [...messages];
  updated[index] = { ...(updated[index] as Record<string, unknown>), content };
  publishChatSessionProjectionMessages(host, updated);
}
