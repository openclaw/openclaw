// @vitest-environment node
import { setImmediate } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { collectGarbageUntilCollected } from "../../test-helpers/garbage-collection.ts";
import { dispatchChatSlashCommand } from "./chat-commands.ts";
import { chatHistoryRequests, retireChatHistoryRead } from "./chat-history-state.ts";
import { syncSelectedSessionMessageSubscription } from "./chat-history-subscription.ts";
import { historyMessage as message } from "./chat-history.inflight.test-support.ts";
import { loadChatHistory } from "./chat-history.ts";
import { makeChatHost } from "./chat-host.test-support.ts";
import { getChatSessionProjection, reduceChatSessionProjection } from "./history-merge.ts";
import { applyChatCacheSnapshot, readChatHistoryCursor } from "./session-message-cache.ts";

const delivery = vi.hoisted(() => ({
  attempts: 0,
  delivered: false,
  started: Promise.withResolvers<void>(),
  release: Promise.withResolvers<void>(),
}));
vi.mock("./chat-history-page-preparation.ts", async (original) => {
  delivery.attempts++;
  delivery.started.resolve();
  await delivery.release.promise;
  delivery.delivered = true;
  return original<typeof import("./chat-history-page-preparation.ts")>();
});

function observeSettlement(pending: Promise<unknown>) {
  const outcome: { settled: boolean; value?: unknown; error?: unknown } = { settled: false };
  void pending.then(
    (value) => Object.assign(outcome, { settled: true, value }),
    (error: unknown) => Object.assign(outcome, { settled: true, error }),
  );
  return outcome;
}

async function seedCursorTail(mode: "prewire" | "reset") {
  const seed = message("assistant", "Accepted history", { id: "accepted", seq: 8 });
  const source: { weak?: WeakRef<object> } = {};
  const created = Promise.withResolvers<void>();
  let calls = 0;
  const host = makeChatHost({
    requestHandlers: {
      "chat.history": () => {
        calls++;
        if (calls === 1) {
          return {
            messages: [seed],
            sessionId: "session",
            deltaCursor: `${mode}-cursor`,
            hasMore: false,
            totalMessages: 8,
            ...(mode === "prewire" ? { newerCursor: "newer-than-accepted" } : {}),
          };
        }
        if (mode === "prewire") {
          throw new Error("Retired prewire read dispatched a history request");
        }
        if (calls === 2) {
          return { kind: "reset" };
        }
        const body = message("assistant", "Reset fallback", { id: "fallback", seq: 9 });
        source.weak = new WeakRef(body);
        created.resolve();
        return { messages: [body], sessionId: "session", hasMore: false };
      },
    },
  });
  await loadChatHistory(host, { deferBranches: true });
  expect(host.currentSessionId).toBe("session");
  expect(readChatHistoryCursor(host)).toBe(`${mode}-cursor`);
  expect(Boolean(host.chatHistoryPagination.hasNewer)).toBe(mode === "prewire");
  expect(chatHistoryRequests(host).windowReset).toBeUndefined();
  host.request.mockClear();
  return { host, seed, source, created: created.promise };
}

async function compactOpeningTail() {
  const seed = message("assistant", "Cached history", { id: "cached", seq: 8 });
  const source: { weak?: WeakRef<object> } = {};
  const host = makeChatHost({
    sessionKey: "agent:main:compact",
    requestHandlers: {},
  });
  const response =
    Promise.withResolvers<Awaited<ReturnType<typeof host.sessions.subscribeMessages>>>();
  const subscription = vi
    .spyOn(host.sessions, "subscribeMessages")
    .mockReturnValue(response.promise);
  const ready = syncSelectedSessionMessageSubscription(host, { initialHistory: true });
  applyChatCacheSnapshot(host, {
    sessionId: "session",
    messages: [seed],
    displayedLeafEntryId: "cached",
    pagination: { hasMore: false, totalMessages: 8 },
    deltaCursor: "compact-cursor",
  });
  const pending = loadChatHistory(host, { startup: true, deferBranches: true });
  const body = message("assistant", "Compact opening", { id: "compact", seq: 9 });
  source.weak = new WeakRef(body);
  response.resolve({
    key: host.sessionKey,
    agentId: null,
    initialHistory: {
      ok: true,
      payload: {
        messages: [body],
        sessionInfo: {
          key: host.sessionKey,
          kind: "direct",
          updatedAt: 1,
          sessionId: "session",
        },
        hasMore: true,
        olderCursor: "older-than-compact",
        nextOffset: 1,
        totalMessages: 9,
      },
    },
  });
  await ready;
  // mockReturnValue retains the resolved wire payload independently of hydration.
  subscription.mockRestore();
  return { host, seed, source, pending };
}

function obsoleteTail() {
  const source: { weak?: WeakRef<object> } = {};
  const host = makeChatHost({
    currentSessionId: "session",
    requestHandlers: {
      "chat.history": () => {
        const body = message("assistant", "Retired response", { id: "retired", seq: 9 });
        source.weak = new WeakRef(body);
        return { messages: [body], sessionId: "session", hasMore: false };
      },
    },
  });
  const pending = loadChatHistory(host);
  return {
    host,
    source,
    request: host.request,
    pending,
  };
}

it("releases an aborted tail before module delivery and publishes only current view facts", async () => {
  const incoming = message("assistant", "Tail", { id: "tail", seq: 5 });
  const fresh = makeChatHost({
    requestHandlers: {
      "chat.history": { messages: [incoming], sessionId: "session", hasMore: false },
    },
  });
  await loadChatHistory(fresh);
  expect(delivery.attempts).toBe(0);
  expect(fresh.chatMessages).toEqual([incoming]);

  const reset = await seedCursorTail("reset");
  const prewire = await seedCursorTail("prewire");

  const held = message("assistant", "Held", { id: "held", seq: 4 });
  const current = makeChatHost({
    renderLifecycle: { afterCommit: () => () => undefined },
    currentSessionId: "session",
    chatMessages: [held],
    requestHandlers: {
      "chat.history": { messages: [{ ...held }], sessionId: "session", hasMore: false },
    },
  });
  const hidden = makeChatHost({
    currentSessionId: "session",
    chatHistoryPagination: { hasMore: false, totalMessages: 4 },
    requestHandlers: {
      "chat.history": {
        messages: [incoming],
        sessionId: "session",
        hasMore: true,
        olderCursor: "raw-tail",
        nextOffset: 1,
        totalMessages: 5,
      },
    },
  });
  // Start reset first: the marker proves its fallback body exists before
  // another caller can satisfy the shared module-start notification.
  const resetLoading = loadChatHistory(reset.host, { deferBranches: true });
  const retired = obsoleteTail();
  const loading = loadChatHistory(current);
  const hiddenLoading = loadChatHistory(hidden);
  const prewireLoading = loadChatHistory(prewire.host, { deferBranches: true });
  let compact: Awaited<ReturnType<typeof compactOpeningTail>> | undefined;
  try {
    await reset.created;
    await delivery.started.promise;
    expect(reset.source.weak).toBeDefined();
    compact = await compactOpeningTail();
    await setImmediate();
    expect(chatHistoryRequests(compact.host).initialHistory).toBeUndefined();
    expect(compact.source.weak).toBeDefined();

    const retiredReads = [
      { host: retired.host, request: retired.request, pending: retired.pending },
      { host: reset.host, request: reset.host.request, pending: resetLoading },
      { host: prewire.host, request: prewire.host.request, pending: prewireLoading },
      { host: compact.host, request: compact.host.request, pending: compact.pending },
    ];
    const outcomes = retiredReads.map(({ pending }) => observeSettlement(pending));
    for (const { host, request } of retiredReads) {
      retireChatHistoryRead(host);
      request.mockClear();
    }
    expect(retired.source.weak).toBeDefined();
    const control = new WeakRef({ unowned: true });
    expect(
      await collectGarbageUntilCollected([
        retired.source.weak!,
        reset.source.weak!,
        compact.source.weak!,
        control,
      ]),
    ).toBe(true);
    expect(delivery.delivered).toBe(false);
    // Observe bounded event-loop/GC turns before releasing the module in finally.
    for (const outcome of outcomes) {
      expect(outcome.settled).toBe(true);
      expect(outcome.error).toBeUndefined();
      expect(outcome.value).toBeUndefined();
    }
    expect(control.deref()).toBeUndefined();
    expect(retired.source.weak?.deref()).toBeUndefined();
    expect(reset.source.weak?.deref()).toBeUndefined();
    expect(compact.source.weak?.deref()).toBeUndefined();
    expect(reset.host.connected).toBe(true);
    expect(reset.host.chatMessages).toEqual([reset.seed]);
    expect(prewire.host.chatMessages).toEqual([prewire.seed]);
    expect(compact.host.chatMessages).toEqual([compact.seed]);
    expect(prewire.host.request).not.toHaveBeenCalled();

    const restored = { ...held };
    const live = message("assistant", "Arrived during import", { id: "live", seq: 6 });
    reduceChatSessionProjection(current, { type: "snapshotLoaded", messages: [restored] });
    reduceChatSessionProjection(current, { type: "messagePersisted", message: live });
    await expect(dispatchChatSlashCommand(current, "help", "")).resolves.toBe("completed");
    const outputs = getChatSessionProjection(current).entries.filter((entry) => entry.localOutput);
    expect(outputs).toHaveLength(1);
    const output = outputs[0]?.message;
    expect(output).toBeDefined();
    delivery.release.resolve();
    await Promise.all([loading, hiddenLoading]);
    expect(current.chatMessages).toEqual([restored, live, output]);
    expect(current.chatMessages[0]).toBe(restored);
    expect(current.chatMessages[1]).toBe(live);
    expect(current.chatMessages.at(-1)).toBe(output);
    expect(
      getChatSessionProjection(current).entries.filter((entry) => entry.localOutput),
    ).toHaveLength(1);
    expect(hidden.chatMessages).toEqual([incoming]);
    expect(hidden.chatHistoryPagination).toMatchObject({ hasMore: false, totalMessages: 5 });
    expect(delivery.delivered).toBe(true);
    expect(prewire.host.request).not.toHaveBeenCalled();
  } finally {
    delivery.release.resolve();
    await Promise.allSettled([
      retired.pending,
      resetLoading,
      prewireLoading,
      loading,
      hiddenLoading,
      ...(compact ? [compact.pending] : []),
    ]);
  }
});
