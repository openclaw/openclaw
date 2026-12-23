import { readSessionMessageIdentity } from "@openclaw/gateway-client/browser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { t } from "../../i18n/index.ts";
import { formatCost } from "../../lib/format.ts";
import type { ChatCommandHost } from "./chat-commands.ts";
import { runUsageCostCardRefresh } from "./chat-usage-cost-refresh.ts";
import { publishChatSessionProjectionMessages } from "./history-merge.ts";

vi.mock("./history-merge.ts", () => ({
  publishChatSessionProjectionMessages: vi.fn(),
}));

const todayKey = new Date().toLocaleDateString("en-CA");
const freshCacheStatus = { status: "fresh", cachedFiles: 1, pendingFiles: 0, staleFiles: 0 };
const partialCacheStatus = { status: "partial", cachedFiles: 0, pendingFiles: 2, staleFiles: 2 };

function usageLifetime() {
  return {
    sessions: [
      {
        key: "agent:main:main",
        usage: { totalTokens: 728, totalCost: 0.0041, missingCostEntries: 0 },
      },
    ],
    totals: { totalCost: 0.0041, missingCostEntries: 0 },
    aggregates: {},
  };
}

function usageWindow(cacheStatus: Record<string, unknown>) {
  return {
    totals: { totalCost: 0.05, missingCostEntries: 0 },
    aggregates: { costDaily: [{ date: todayKey, totalCost: 0.0041, missingCostEntries: 0 }] },
    cacheStatus,
  };
}

function makeClient(on30d: (windowRead: number) => unknown) {
  let windowReads = 0;
  const request = vi.fn(async (method: string, params?: { range?: string }) => {
    if (method !== "sessions.usage") {
      throw new Error(`unexpected method: ${method}`);
    }
    if (params?.range === "all") {
      return usageLifetime();
    }
    windowReads += 1;
    return on30d(windowReads);
  });
  return { client: { request } as unknown as GatewayBrowserClient, request };
}

function cardHost(messageId: string): ChatCommandHost {
  const cacheNote = t("chat.commandResults.usage.costCacheNote", { status: "partial" });
  return {
    chatMessages: [
      {
        role: "system",
        content: `partial card\n${cacheNote}`,
        timestamp: 1,
        __openclaw: { id: messageId },
      },
    ],
  } as unknown as ChatCommandHost;
}

function refreshedCard(messageId: string): Record<string, unknown> | undefined {
  const call = vi.mocked(publishChatSessionProjectionMessages).mock.calls.at(-1);
  const messages = call?.[1] as Array<Record<string, unknown>> | undefined;
  return messages?.find((message) => readSessionMessageIdentity(message)?.id === messageId);
}

async function runRefresh(options: Omit<Parameters<typeof runUsageCostCardRefresh>[0], "host">) {
  const pending = runUsageCostCardRefresh({ host: cardHost(options.cardMessageId), ...options });
  await vi.runAllTimersAsync();
  await pending;
}

describe("runUsageCostCardRefresh", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(publishChatSessionProjectionMessages).mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("swaps in the fresh card and stops after a single converging read", async () => {
    const { client, request } = makeClient(() => usageWindow(freshCacheStatus));
    await runRefresh({
      client,
      sessionKey: "agent:main:main",
      agentId: undefined,
      cardMessageId: "card-1",
      isCurrent: () => true,
    });
    expect(publishChatSessionProjectionMessages).toHaveBeenCalledTimes(1);
    expect(refreshedCard("card-1")?.content).toContain(formatCost(0.05));
    const windowReads = request.mock.calls.filter(
      ([, params]) => (params as { range?: string } | undefined)?.range === "30d",
    );
    expect(windowReads).toHaveLength(1);
  });

  it("keeps waiting through a partial read and converges on the next window", async () => {
    const { client, request } = makeClient((windowRead) =>
      usageWindow(windowRead === 1 ? partialCacheStatus : freshCacheStatus),
    );
    await runRefresh({
      client,
      sessionKey: "agent:main:main",
      agentId: undefined,
      cardMessageId: "card-1",
      isCurrent: () => true,
    });
    expect(publishChatSessionProjectionMessages).toHaveBeenCalledTimes(1);
    expect(refreshedCard("card-1")?.content).toContain(formatCost(0.05));
    expect(refreshedCard("card-1")?.content).not.toContain(
      t("chat.commandResults.usage.costCacheNote", { status: "partial" }),
    );
    const windowReads = request.mock.calls.filter(
      ([, params]) => (params as { range?: string } | undefined)?.range === "30d",
    );
    expect(windowReads).toHaveLength(2);
  });

  it("leaves the partial card untouched when a refresh read fails", async () => {
    const { client } = makeClient(() => {
      throw new Error("overview read timed out");
    });
    await runRefresh({
      client,
      sessionKey: "agent:main:main",
      agentId: undefined,
      cardMessageId: "card-1",
      isCurrent: () => true,
    });
    expect(publishChatSessionProjectionMessages).not.toHaveBeenCalled();
  });

  it("does not read or swap when the command is no longer current", async () => {
    const { client, request } = makeClient(() => usageWindow(freshCacheStatus));
    await runRefresh({
      client,
      sessionKey: "agent:main:main",
      agentId: undefined,
      cardMessageId: "card-1",
      isCurrent: () => false,
    });
    expect(publishChatSessionProjectionMessages).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });
});
