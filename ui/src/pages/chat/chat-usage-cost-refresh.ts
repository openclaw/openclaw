import { readSessionMessageIdentity } from "@openclaw/gateway-client/browser";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { refreshUsageCostCard } from "./chat-command-executor.ts";
import type { ChatCommandHost } from "./chat-commands.ts";
import { publishChatSessionProjectionMessages } from "./history-merge.ts";

const USAGE_COST_REFRESH_POLL_MS = 250;
// Mirrors the retry budget the card used to run inline (two attempts, waiting 5s
// then 10s) so a cold cost cache still converges — but now after the command has
// settled its outbox item, so a newer chat message is never held behind the reads.
const USAGE_COST_REFRESH_WAIT_MS = [5_000, 10_000] as const;

export type UsageCostRefreshOptions = {
  host: ChatCommandHost;
  client: GatewayBrowserClient;
  sessionKey: string;
  agentId: string | undefined;
  cardMessageId: string;
  isCurrent: () => boolean;
};

/**
 * Converges a partial `/usage cost` card in the background. The command has already
 * published the first card and settled the chat outbox; this re-reads the cost cache
 * on the old retry schedule and swaps the card in place when the aggregates turn fresh.
 * It is connection- and session-scoped: it stops as soon as `isCurrent()` goes false
 * (only a connection change cancels; a thread switch leaves the card where it is) and
 * always within the bounded wait window. Fails soft — the partial card stays on screen.
 */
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
      // Still converging; keep the card as-is and give it one more window.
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
    // The card is no longer on screen (session reset, cleared, or scrolled out of the
    // projection); there is nothing to refresh and nothing to leave behind.
    return;
  }
  const updated = [...messages];
  updated[index] = { ...(updated[index] as Record<string, unknown>), content };
  publishChatSessionProjectionMessages(host, updated);
}
