import { readSessionMessageIdentity } from "@openclaw/gateway-client/browser";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { refreshUsageCostCard } from "./chat-command-executor.ts";
import type { ChatCommandHost } from "./chat-commands.ts";
import { publishChatSessionProjectionMessages } from "./history-merge.ts";

const USAGE_COST_REFRESH_POLL_MS = 250;
const USAGE_COST_REFRESH_WAIT_MS = [5_000, 10_000] as const;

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
  for (const waitMs of USAGE_COST_REFRESH_WAIT_MS) {
    if (!(await waitForUsageCostRefresh(options.isCurrent, waitMs))) {
      return;
    }
    let refreshed;
    try {
      refreshed = await refreshUsageCostCard(options.client, options.sessionKey, options.agentId);
    } catch {
      return;
    }
    if (!options.isCurrent()) {
      return;
    }
    if (!refreshed.fresh) {
      continue;
    }
    replaceUsageCostCardMessage(options.host, options.cardMessageId, refreshed.content);
    return;
  }
}

async function waitForUsageCostRefresh(isCurrent: () => boolean, waitMs: number): Promise<boolean> {
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    if (!isCurrent()) {
      return false;
    }
    await new Promise((resolve) => {
      setTimeout(resolve, Math.min(USAGE_COST_REFRESH_POLL_MS, deadline - Date.now()));
    });
  }
  return isCurrent();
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
