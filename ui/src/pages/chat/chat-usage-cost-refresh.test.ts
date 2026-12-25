import { readSessionMessageIdentity } from "@openclaw/gateway-client/browser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { t } from "../../i18n/index.ts";
import { formatCost } from "../../lib/format.ts";
import { refreshUsageCostCard } from "./chat-command-executor.ts";
import type { ChatCommandHost } from "./chat-commands.ts";
import { runUsageCostCardRefresh, startUsageCommitWatch } from "./chat-usage-cost-refresh.ts";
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

type GatewayEventStub = { event: string; payload?: unknown };

function makeClient(on30d: (windowRead: number) => unknown) {
  let windowReads = 0;
  const listeners = new Set<(event: GatewayEventStub) => void>();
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
  const addEventListener = (listener: (event: GatewayEventStub) => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  const dispatch = (event: GatewayEventStub) => {
    for (const listener of listeners) {
      listener(event);
    }
  };
  const client = { request, addEventListener };
  return {
    client: client as unknown as GatewayBrowserClient,
    request,
    dispatch,
    listeners,
  };
}

function usagePublication(agentId: string, usageUpdatedAt: number): GatewayEventStub {
  return {
    event: "chat.metadata.changed",
    payload: {
      agentId,
      usageUpdatedAt,
      modelCatalogChanged: false,
      authChanged: false,
      commandsChanged: false,
    },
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

  it("swaps in the fresh card when the agent-scoped usage publication advances", async () => {
    const { client, request, dispatch } = makeClient(() => usageWindow(freshCacheStatus));
    const pending = runUsageCostCardRefresh({
      host: cardHost("card-1"),
      client,
      sessionKey: "agent:main:main",
      agentId: "main",
      cardMessageId: "card-1",
      refreshCard: refreshUsageCostCard,
      isCurrent: () => true,
    });
    dispatch(usagePublication("main", 1));
    await vi.advanceTimersByTimeAsync(1_000);
    await pending;
    expect(publishChatSessionProjectionMessages).toHaveBeenCalledTimes(1);
    expect(refreshedCard("card-1")?.content).toContain(formatCost(0.05));
    expect(windowReadCount(request)).toBe(1);
  });

  it("keeps waiting through a partial read and converges on the next publication", async () => {
    const { client, request, dispatch } = makeClient((windowRead) =>
      usageWindow(windowRead === 1 ? partialCacheStatus : freshCacheStatus),
    );
    const pending = runUsageCostCardRefresh({
      host: cardHost("card-1"),
      client,
      sessionKey: "agent:main:main",
      agentId: "main",
      cardMessageId: "card-1",
      refreshCard: refreshUsageCostCard,
      isCurrent: () => true,
    });
    dispatch(usagePublication("main", 1));
    await vi.advanceTimersByTimeAsync(1_000);
    dispatch(usagePublication("main", 2));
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
    const { client, request, dispatch } = makeClient(() => {
      throw new Error("overview read timed out");
    });
    const pending = runUsageCostCardRefresh({
      host: cardHost("card-1"),
      client,
      sessionKey: "agent:main:main",
      agentId: "main",
      cardMessageId: "card-1",
      refreshCard: refreshUsageCostCard,
      isCurrent: () => true,
    });
    dispatch(usagePublication("main", 1));
    await vi.advanceTimersByTimeAsync(1_000);
    await pending;
    expect(publishChatSessionProjectionMessages).not.toHaveBeenCalled();
    expect(windowReadCount(request)).toBe(1);
  });

  it("does not read or swap when the command is no longer current", async () => {
    const { client, request, dispatch, listeners } = makeClient(() =>
      usageWindow(freshCacheStatus),
    );
    const pending = runUsageCostCardRefresh({
      host: cardHost("card-1"),
      client,
      sessionKey: "agent:main:main",
      agentId: "main",
      cardMessageId: "card-1",
      refreshCard: refreshUsageCostCard,
      isCurrent: () => false,
    });
    dispatch(usagePublication("main", 1));
    await vi.advanceTimersByTimeAsync(1_000);
    await pending;
    expect(publishChatSessionProjectionMessages).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
    expect(listeners.size).toBe(0);
  });

  it("does not start a refresh read after the connection retired while waiting", async () => {
    const { client, request, dispatch, listeners } = makeClient(() =>
      usageWindow(freshCacheStatus),
    );
    let current = true;
    const pending = runUsageCostCardRefresh({
      host: cardHost("card-1"),
      client,
      sessionKey: "agent:main:main",
      agentId: "main",
      cardMessageId: "card-1",
      refreshCard: refreshUsageCostCard,
      isCurrent: () => current,
    });
    current = false;
    dispatch(usagePublication("main", 1));
    await vi.advanceTimersByTimeAsync(1_000);
    await pending;
    expect(request).not.toHaveBeenCalled();
    expect(listeners.size).toBe(0);
  });

  it("ignores usage publications for other agents", async () => {
    const { client, request, dispatch } = makeClient(() => usageWindow(freshCacheStatus));
    const pending = runUsageCostCardRefresh({
      host: cardHost("card-1"),
      client,
      sessionKey: "agent:main:main",
      agentId: "main",
      cardMessageId: "card-1",
      refreshCard: refreshUsageCostCard,
      isCurrent: () => true,
    });
    dispatch(usagePublication("proof-other", 1));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(request).not.toHaveBeenCalled();
    dispatch(usagePublication("main", 2));
    await vi.advanceTimersByTimeAsync(1_000);
    await pending;
    expect(windowReadCount(request)).toBe(1);
    expect(publishChatSessionProjectionMessages).toHaveBeenCalledTimes(1);
  });

  it("ignores duplicate and stale usage publications", async () => {
    const { client, request, dispatch } = makeClient((windowRead) =>
      usageWindow(windowRead === 1 ? partialCacheStatus : freshCacheStatus),
    );
    const pending = runUsageCostCardRefresh({
      host: cardHost("card-1"),
      client,
      sessionKey: "agent:main:main",
      agentId: "main",
      cardMessageId: "card-1",
      refreshCard: refreshUsageCostCard,
      isCurrent: () => true,
    });
    dispatch(usagePublication("main", 5));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(windowReadCount(request)).toBe(1);
    dispatch(usagePublication("main", 5));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(windowReadCount(request)).toBe(1);
    dispatch(usagePublication("main", 6));
    await vi.advanceTimersByTimeAsync(1_000);
    await pending;
    expect(windowReadCount(request)).toBe(2);
    expect(publishChatSessionProjectionMessages).toHaveBeenCalledTimes(1);
  });

  it("ignores failed usage publications and converges on the next committed one", async () => {
    const { client, request, dispatch } = makeClient(() => usageWindow(freshCacheStatus));
    const pending = runUsageCostCardRefresh({
      host: cardHost("card-1"),
      client,
      sessionKey: "agent:main:main",
      agentId: "main",
      cardMessageId: "card-1",
      refreshCard: refreshUsageCostCard,
      isCurrent: () => true,
    });
    dispatch({
      event: "chat.metadata.changed",
      payload: { agentId: "main", usageUpdatedAt: 1, usageRefreshFailed: true },
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(request).not.toHaveBeenCalled();
    expect(publishChatSessionProjectionMessages).not.toHaveBeenCalled();
    dispatch(usagePublication("main", 2));
    await vi.advanceTimersByTimeAsync(1_000);
    await pending;
    expect(windowReadCount(request)).toBe(1);
    expect(publishChatSessionProjectionMessages).toHaveBeenCalledTimes(1);
  });

  it("gives up at the bounded deadline without reading", async () => {
    const { client, request, dispatch, listeners } = makeClient(() =>
      usageWindow(freshCacheStatus),
    );
    const pending = runUsageCostCardRefresh({
      host: cardHost("card-1"),
      client,
      sessionKey: "agent:main:main",
      agentId: "main",
      cardMessageId: "card-1",
      refreshCard: refreshUsageCostCard,
      isCurrent: () => true,
    });
    await vi.advanceTimersByTimeAsync(16_000);
    await pending;
    expect(request).not.toHaveBeenCalled();
    expect(publishChatSessionProjectionMessages).not.toHaveBeenCalled();
    expect(listeners.size).toBe(0);
    dispatch(usagePublication("main", 1));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(request).not.toHaveBeenCalled();
  });

  it("keeps the refresh window across in-flight reads and late results", async () => {
    let releaseWindow: ((value: unknown) => void) | undefined;
    let windowSignal: AbortSignal | undefined;
    const listeners = new Set<(event: GatewayEventStub) => void>();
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
    const client = {
      request,
      addEventListener: (listener: (event: GatewayEventStub) => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    } as unknown as GatewayBrowserClient;
    const pending = runUsageCostCardRefresh({
      host: cardHost("card-1"),
      client,
      sessionKey: "agent:main:main",
      agentId: "main",
      cardMessageId: "card-1",
      refreshCard: refreshUsageCostCard,
      isCurrent: () => true,
    });
    await vi.advanceTimersByTimeAsync(14_000);
    for (const listener of listeners) {
      listener(usagePublication("main", 1));
    }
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
    const listeners = new Set<(event: GatewayEventStub) => void>();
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
    const addEventListener = (listener: (event: GatewayEventStub) => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    };
    const client = { request, addEventListener } as unknown as GatewayBrowserClient;
    const pending = runUsageCostCardRefresh({
      host: cardHost("card-1"),
      client,
      sessionKey: "agent:main:main",
      agentId: "main",
      cardMessageId: "card-1",
      refreshCard: refreshUsageCostCard,
      isCurrent: () => true,
    });
    for (const listener of listeners) {
      listener(usagePublication("main", 1));
    }
    await vi.advanceTimersByTimeAsync(1_000);
    await pending;
    expect(windowSignal?.aborted).toBe(true);
    expect(publishChatSessionProjectionMessages).not.toHaveBeenCalled();
  });

  it("reads immediately when a usage commit arrived during the initial reads", async () => {
    const { client, request } = makeClient(() => usageWindow(freshCacheStatus));
    const pending = runUsageCostCardRefresh({
      host: cardHost("card-1"),
      client,
      sessionKey: "agent:main:main",
      agentId: "main",
      cardMessageId: "card-1",
      refreshCard: refreshUsageCostCard,
      commitRevision: 7,
      isCurrent: () => true,
    });
    await vi.advanceTimersByTimeAsync(1_000);
    await pending;
    expect(windowReadCount(request)).toBe(1);
    expect(publishChatSessionProjectionMessages).toHaveBeenCalledTimes(1);
    expect(refreshedCard("card-1")?.content).toContain(formatCost(0.05));
  });

  it("captures committed usage revisions and ignores failed publications", () => {
    const listeners = new Set<(event: GatewayEventStub) => void>();
    const client = {
      addEventListener: (listener: (event: GatewayEventStub) => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    } as unknown as GatewayBrowserClient;
    const watch = startUsageCommitWatch(client);
    const failedPublication: GatewayEventStub = {
      event: "chat.metadata.changed",
      payload: { agentId: "main", usageUpdatedAt: 9, usageRefreshFailed: true },
    };
    for (const listener of listeners) {
      listener(usagePublication("main", 3));
      listener(usagePublication("proof-other", 5));
      listener(failedPublication);
    }
    expect(watch.revisionFor("main")).toBe(3);
    expect(watch.revisionFor("proof-other")).toBe(5);
    expect(watch.revisionFor("nobody")).toBe(0);
    watch.stop();
    for (const listener of listeners) {
      listener(usagePublication("main", 11));
    }
    expect(watch.revisionFor("main")).toBe(3);
  });
});
