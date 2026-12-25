import { readSessionMessageIdentity } from "@openclaw/gateway-client/browser";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ChatCommandHost } from "./chat-commands.ts";
import { publishChatSessionProjectionMessages } from "./history-merge.ts";
import type { UsagePublicationOwner } from "./usage-publication-owner.ts";

const USAGE_COST_REFRESH_BUDGET_MS = 15_000;

export type UsageCostCardRefresher = (
  client: GatewayBrowserClient,
  sessionKey: string,
  agentId: string | undefined,
  signal: AbortSignal,
) => Promise<{ content: string; fresh: boolean }>;

export type UsageCostRefreshOptions = {
  host: ChatCommandHost;
  client: GatewayBrowserClient;
  sessionKey: string;
  agentId: string | undefined;
  cardMessageId: string;
  refreshCard: UsageCostCardRefresher;
  usagePublicationOwner: UsagePublicationOwner;
  commitRevision?: number;
  commitDuringRead?: boolean;
  isCurrent: () => boolean;
};

export function runUsageCostCardRefresh(options: UsageCostRefreshOptions): Promise<void> {
  return refreshUsageCostCardInBackground(options);
}

async function refreshUsageCostCardInBackground(options: UsageCostRefreshOptions): Promise<void> {
  const deadline = Date.now() + USAGE_COST_REFRESH_BUDGET_MS;
  const owner = options.usagePublicationOwner;
  let lastCommitted = options.commitRevision ?? owner.committedRevision(options.agentId);
  let publicationPending = options.commitDuringRead ?? false;
  let notifyPublication: (() => void) | undefined;
  const unsubscribe = owner.subscribe(() => {
    const committed = owner.committedRevision(options.agentId);
    if (committed <= lastCommitted) {
      return;
    }
    lastCommitted = committed;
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
      if (!options.isCurrent()) {
        return;
      }
      const controller = new AbortController();
      const abortTimer = setTimeout(() => controller.abort(), remaining);
      let refreshed;
      try {
        refreshed = await options.refreshCard(
          options.client,
          options.sessionKey,
          options.agentId,
          controller.signal,
        );
      } catch {
        controller.abort();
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
