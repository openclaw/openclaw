import { readSessionMessageIdentity } from "@openclaw/gateway-client/browser";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ChatCommandHost } from "./chat-commands.ts";
import { publishChatSessionProjectionMessages } from "./history-merge.ts";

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
  commitRevision?: number;
  isCurrent: () => boolean;
};

export type UsageCommitWatch = {
  revisionFor: (agentId: string) => number;
  stop: () => void;
};

export function startUsageCommitWatch(client: GatewayBrowserClient): UsageCommitWatch {
  const revisions = new Map<string, number>();
  const unsubscribe = client.addEventListener((event) => {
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
    revisions.set(publishedAgentId, Math.max(revisions.get(publishedAgentId) ?? 0, usageUpdatedAt));
  });
  return {
    revisionFor: (agentId) => revisions.get(agentId) ?? 0,
    stop: unsubscribe,
  };
}

export function runUsageCostCardRefresh(options: UsageCostRefreshOptions): Promise<void> {
  return refreshUsageCostCardInBackground(options);
}

async function refreshUsageCostCardInBackground(options: UsageCostRefreshOptions): Promise<void> {
  const deadline = Date.now() + USAGE_COST_REFRESH_BUDGET_MS;
  const commitRevision = options.commitRevision ?? 0;
  let lastUsageUpdatedAt = commitRevision;
  let publicationPending = commitRevision > 0;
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
