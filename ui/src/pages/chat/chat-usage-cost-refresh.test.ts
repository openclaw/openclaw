import { readSessionMessageIdentity } from "@openclaw/gateway-client/browser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { t } from "../../i18n/index.ts";
import { formatCost } from "../../lib/format.ts";
import { refreshUsageCostCard } from "./chat-command-executor.ts";
import type { ChatCommandHost } from "./chat-commands.ts";
import { runUsageCostCardRefresh } from "./chat-usage-cost-refresh.ts";
import { publishChatSessionProjectionMessages } from "./history-merge.ts";
import type { UsagePublicationOwner } from "./usage-publication-owner.ts";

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
  const client = { request } as unknown as GatewayBrowserClient;
  return { client, request };
}

function makeOwner() {
  let committed = 0;
  const listeners = new Set<() => void>();
  const owner: UsagePublicationOwner = {
    committedRevision: () => committed,
    subscribe: (notify) => {
      listeners.add(notify);
      return () => {
        listeners.delete(notify);
      };
    },
  };
  return {
    owner,
    advance: (value: number) => {
      committed = value;
      for (const listener of listeners) {
        listener();
      }
    },
    listeners,
  };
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

function windowReadCount(request: ReturnType<typeof makeClient>["request"]): number {
  return request.mock.calls.filter(
    ([, params]) => (params as { range?: string } | undefined)?.range === "30d",
  ).length;
}

describe("runUsageCostCardRefresh", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(publishChatSessionProjectionMessages).mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("swaps in the fresh card when the committed usage revision advances", async () => {
    const { client, request } = makeClient(() => usageWindow(freshCacheStatus));
    const { owner, advance } = makeOwner();
    const pending = runUsageCostCardRefresh({
      host: cardHost("card-1"),
      client,
      sessionKey: "agent:main:main",
      agentId: "main",
      cardMessageId: "card-1",
      refreshCard: refreshUsageCostCard,
      usagePublicationOwner: owner,
      isCurrent: () => true,
    });
    advance(1);
    await vi.advanceTimersByTimeAsync(1_000);
    await pending;
    expect(publishChatSessionProjectionMessages).toHaveBeenCalledTimes(1);
    expect(refreshedCard("card-1")?.content).toContain(formatCost(0.05));
    expect(windowReadCount(request)).toBe(1);
  });

  it("keeps waiting through a partial read and converges on the next commit", async () => {
    const { client, request } = makeClient((windowRead) =>
      usageWindow(windowRead === 1 ? partialCacheStatus : freshCacheStatus),
    );
    const { owner, advance } = makeOwner();
    const pending = runUsageCostCardRefresh({
      host: cardHost("card-1"),
      client,
      sessionKey: "agent:main:main",
      agentId: "main",
      cardMessageId: "card-1",
      refreshCard: refreshUsageCostCard,
      usagePublicationOwner: owner,
      isCurrent: () => true,
    });
    advance(1);
    await vi.advanceTimersByTimeAsync(1_000);
    advance(2);
    await vi.advanceTimersByTimeAsync(1_000);
    await pending;
    expect(publishChatSessionProjectionMessages).toHaveBeenCalledTimes(1);
    expect(refreshedCard("card-1")?.content).toContain(formatCost(0.05));
    expect(refreshedCard("card-1")?.content).not.toContain(
      t("chat.commandResults.usage.costCacheNote", { status: "partial" }),
    );
    expect(windowReadCount(request)).toBe(2);
  });

  it("leaves the partial card untouched when a refresh read fails", async () => {
    const { client, request } = makeClient(() => {
      throw new Error("overview read timed out");
    });
    const { owner, advance } = makeOwner();
    const pending = runUsageCostCardRefresh({
      host: cardHost("card-1"),
      client,
      sessionKey: "agent:main:main",
      agentId: "main",
      cardMessageId: "card-1",
      refreshCard: refreshUsageCostCard,
      usagePublicationOwner: owner,
      isCurrent: () => true,
    });
    advance(1);
    await vi.advanceTimersByTimeAsync(1_000);
    await pending;
    expect(publishChatSessionProjectionMessages).not.toHaveBeenCalled();
    expect(windowReadCount(request)).toBe(1);
  });

  it("does not read or swap when the command is no longer current", async () => {
    const { client, request } = makeClient(() => usageWindow(freshCacheStatus));
    const { owner, advance, listeners } = makeOwner();
    const pending = runUsageCostCardRefresh({
      host: cardHost("card-1"),
      client,
      sessionKey: "agent:main:main",
      agentId: "main",
      cardMessageId: "card-1",
      refreshCard: refreshUsageCostCard,
      usagePublicationOwner: owner,
      isCurrent: () => false,
    });
    advance(1);
    await vi.advanceTimersByTimeAsync(1_000);
    await pending;
    expect(publishChatSessionProjectionMessages).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
    expect(listeners.size).toBe(0);
  });

  it("does not start a refresh read after the connection retired while waiting", async () => {
    const { client, request } = makeClient(() => usageWindow(freshCacheStatus));
    const { owner, advance, listeners } = makeOwner();
    let current = true;
    const pending = runUsageCostCardRefresh({
      host: cardHost("card-1"),
      client,
      sessionKey: "agent:main:main",
      agentId: "main",
      cardMessageId: "card-1",
      refreshCard: refreshUsageCostCard,
      usagePublicationOwner: owner,
      isCurrent: () => current,
    });
    current = false;
    advance(1);
    await vi.advanceTimersByTimeAsync(1_000);
    await pending;
    expect(request).not.toHaveBeenCalled();
    expect(listeners.size).toBe(0);
  });

  it("ignores duplicate and stale commits", async () => {
    const { client, request } = makeClient((windowRead) =>
      usageWindow(windowRead === 1 ? partialCacheStatus : freshCacheStatus),
    );
    const { owner, advance } = makeOwner();
    const pending = runUsageCostCardRefresh({
      host: cardHost("card-1"),
      client,
      sessionKey: "agent:main:main",
      agentId: "main",
      cardMessageId: "card-1",
      refreshCard: refreshUsageCostCard,
      usagePublicationOwner: owner,
      isCurrent: () => true,
    });
    advance(5);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(windowReadCount(request)).toBe(1);
    advance(5);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(windowReadCount(request)).toBe(1);
    advance(6);
    await vi.advanceTimersByTimeAsync(1_000);
    await pending;
    expect(windowReadCount(request)).toBe(2);
    expect(publishChatSessionProjectionMessages).toHaveBeenCalledTimes(1);
  });

  it("gives up at the bounded deadline without reading", async () => {
    const { client, request } = makeClient(() => usageWindow(freshCacheStatus));
    const { owner, advance, listeners } = makeOwner();
    const pending = runUsageCostCardRefresh({
      host: cardHost("card-1"),
      client,
      sessionKey: "agent:main:main",
      agentId: "main",
      cardMessageId: "card-1",
      refreshCard: refreshUsageCostCard,
      usagePublicationOwner: owner,
      isCurrent: () => true,
    });
    await vi.advanceTimersByTimeAsync(16_000);
    await pending;
    expect(request).not.toHaveBeenCalled();
    expect(publishChatSessionProjectionMessages).not.toHaveBeenCalled();
    expect(listeners.size).toBe(0);
    advance(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(request).not.toHaveBeenCalled();
  });

  it("keeps the refresh window across in-flight reads and late results", async () => {
    let releaseWindow: ((value: unknown) => void) | undefined;
    let windowSignal: AbortSignal | undefined;
    const request = vi.fn(
      (method: string, params?: { range?: string }, options?: { signal?: AbortSignal }) => {
        if (method !== "sessions.usage") {
          throw new Error(`unexpected method: ${method}`);
        }
        if (params?.range === "all") {
          return Promise.resolve(usageLifetime());
        }
        windowSignal = options?.signal;
        return new Promise((resolve) => {
          releaseWindow = resolve;
        });
      },
    );
    const client = { request } as unknown as GatewayBrowserClient;
    const { owner, advance } = makeOwner();
    const pending = runUsageCostCardRefresh({
      host: cardHost("card-1"),
      client,
      sessionKey: "agent:main:main",
      agentId: "main",
      cardMessageId: "card-1",
      refreshCard: refreshUsageCostCard,
      usagePublicationOwner: owner,
      isCurrent: () => true,
    });
    await vi.advanceTimersByTimeAsync(14_000);
    advance(1);
    await vi.advanceTimersByTimeAsync(500);
    expect(windowSignal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(windowSignal?.aborted).toBe(true);
    releaseWindow?.(usageWindow(freshCacheStatus));
    await vi.advanceTimersByTimeAsync(100);
    await pending;
    expect(publishChatSessionProjectionMessages).not.toHaveBeenCalled();
  });

  it("aborts the paired usage read when one refresh request fails", async () => {
    let windowSignal: AbortSignal | undefined;
    const request = vi.fn(
      (method: string, params?: { range?: string }, options?: { signal?: AbortSignal }) => {
        if (method !== "sessions.usage") {
          throw new Error(`unexpected method: ${method}`);
        }
        if (params?.range === "all") {
          return Promise.reject(new Error("lifetime read failed"));
        }
        windowSignal = options?.signal;
        return new Promise(() => {});
      },
    );
    const client = { request } as unknown as GatewayBrowserClient;
    const { owner, advance } = makeOwner();
    const pending = runUsageCostCardRefresh({
      host: cardHost("card-1"),
      client,
      sessionKey: "agent:main:main",
      agentId: "main",
      cardMessageId: "card-1",
      refreshCard: refreshUsageCostCard,
      usagePublicationOwner: owner,
      isCurrent: () => true,
    });
    advance(1);
    await vi.advanceTimersByTimeAsync(1_000);
    await pending;
    expect(windowSignal?.aborted).toBe(true);
    expect(publishChatSessionProjectionMessages).not.toHaveBeenCalled();
  });

  it("reads immediately when a usage commit arrived during the initial reads", async () => {
    const { client, request } = makeClient(() => usageWindow(freshCacheStatus));
    const { owner } = makeOwner();
    const pending = runUsageCostCardRefresh({
      host: cardHost("card-1"),
      client,
      sessionKey: "agent:main:main",
      agentId: "main",
      cardMessageId: "card-1",
      refreshCard: refreshUsageCostCard,
      usagePublicationOwner: owner,
      commitRevision: 7,
      commitDuringRead: true,
      isCurrent: () => true,
    });
    await vi.advanceTimersByTimeAsync(1_000);
    await pending;
    expect(windowReadCount(request)).toBe(1);
    expect(publishChatSessionProjectionMessages).toHaveBeenCalledTimes(1);
    expect(refreshedCard("card-1")?.content).toContain(formatCost(0.05));
  });
});
