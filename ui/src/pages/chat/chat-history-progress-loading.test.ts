// @vitest-environment node
import { expect, it, vi } from "vitest";
import { collectGarbageUntilCollected } from "../../test-helpers/garbage-collection.ts";
import { chatHistoryRequests } from "./chat-history-state.ts";
import { activeHistory, historyMessage, toolEvent } from "./chat-history.inflight.test-support.ts";
import { loadChatHistory } from "./chat-history.ts";
import { makeChatHost } from "./chat-host.test-support.ts";

const delivery = vi.hoisted(() => ({
  progress: { started: false, release: Promise.withResolvers<void>() },
  live: { started: false, release: Promise.withResolvers<void>() },
}));
vi.mock("./chat-history-progress.ts", async (original) => {
  delivery.progress.started = true;
  await delivery.progress.release.promise;
  return original<typeof import("./chat-history-progress.ts")>();
});
vi.mock("./chat-history-live-stream.ts", async (original) => {
  delivery.live.started = true;
  await delivery.live.release.promise;
  return original<typeof import("./chat-history-live-stream.ts")>();
});

function retiredRead(hasEvents: boolean) {
  const references: WeakRef<object>[] = [];
  const runId = hasEvents ? "retired-progress" : "retired-empty-events";
  const host = makeChatHost({
    requestHandlers: {
      "chat.history": () => {
        const body = historyMessage("assistant", "Retired wire body", { id: runId, seq: 9 });
        const snapshot = activeHistory(runId);
        const events = hasEvents ? [{ ...toolEvent("retired-tool"), runId }] : [];
        const run = { ...snapshot.inFlightRun!, events };
        references.push(new WeakRef(body), new WeakRef(run));
        for (const event of events) {
          references.push(new WeakRef(event), new WeakRef(event.data));
        }
        return { ...snapshot, messages: [body], inFlightRun: run };
      },
    },
  });
  const pending = loadChatHistory(host);
  const outcome: { settled: boolean; value?: unknown; error?: unknown } = { settled: false };
  void pending.then(
    (value) => Object.assign(outcome, { settled: true, value }),
    (error: unknown) => Object.assign(outcome, { settled: true, error }),
  );
  return { host, references, pending, outcome, read: chatHistoryRequests(host).historyRead! };
}

it("releases aborted progress and empty-event wire bodies before their cold modules resolve", async () => {
  const progress = retiredRead(true);
  const live = retiredRead(false);
  const reads = [progress, live];
  try {
    await vi.waitFor(() => {
      expect(delivery.progress.started).toBe(true);
      expect(delivery.live.started).toBe(true);
    });
    expect(progress.references).toHaveLength(4);
    expect(live.references).toHaveLength(2);
    for (const retired of reads) {
      expect(retired.references.every((reference) => reference.deref() !== undefined)).toBe(true);
      retired.read.abort();
    }
    // Fail before cleanup releases either module if a retired read still awaits it.
    await vi.waitFor(() => {
      for (const retired of reads) {
        expect(retired.outcome).toEqual({ settled: true, value: undefined });
      }
    });
    for (const retired of reads) {
      expect(retired.host.chatMessages).toEqual([]);
      expect(retired.host.chatRunId).toBeNull();
      expect(retired.host.lastError).toBeNull();
      // Request spies own fulfilled responses; release only those fixture records.
      retired.host.request.mockClear();
    }
    const control = new WeakRef({ unowned: true });
    expect(
      await collectGarbageUntilCollected([...progress.references, ...live.references, control]),
    ).toBe(true);
    expect(control.deref()).toBeUndefined();
    for (const retired of reads) {
      expect(retired.references.every((reference) => reference.deref() === undefined)).toBe(true);
    }
  } finally {
    delivery.progress.release.resolve();
    delivery.live.release.resolve();
    await Promise.allSettled(reads.map(({ pending }) => pending));
    await vi.dynamicImportSettled();
  }
  for (const retired of reads) {
    expect(retired.host.chatMessages).toEqual([]);
    expect(retired.host.chatRunId).toBeNull();
    expect(retired.host.lastError).toBeNull();
  }
});
