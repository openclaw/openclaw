import type { PluginRuntime } from "openclaw/plugin-sdk/runtime-store";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createTextUpdate,
  settleAsyncWork,
  startPollingLifecycleMonitor,
} from "./test-support/lifecycle-test-support.js";
import {
  getUpdatesMock,
  loadCachedLifecycleMonitorModule,
  resetLifecycleTestState,
  setLifecycleRuntimeCore,
} from "./test-support/monitor-mocks-test-support.js";

type Reply = PluginRuntime["channel"]["reply"];
type Session = PluginRuntime["channel"]["session"];
type DispatchParams = {
  ctx: { BodyForAgent?: string; MessageSid?: string };
  replyOptions: { turnAdoptionLifecycle?: { onAdopted: () => Promise<void> } };
};

const CACHE_KEY = "zalo-polling-stop-interrupt";

// Cold state-database startup can exceed vi.waitFor's 1 s default.
const eventually = (check: () => void, timeout = 10_000) => vi.waitFor(check, { timeout });

// A scripted getUpdates: each call takes the next buffered response, or parks until one is pushed.
function createPollFeed() {
  const buffered: unknown[] = [];
  let waiter: ((response: unknown) => void) | undefined;
  getUpdatesMock.mockImplementation(
    () =>
      new Promise((resolve) => {
        if (buffered.length > 0) {
          resolve(buffered.shift());
          return;
        }
        waiter = resolve;
      }),
  );
  return {
    push(response: unknown) {
      if (waiter) {
        const release = waiter;
        waiter = undefined;
        release(response);
        return;
      }
      buffered.push(response);
    },
    pushUpdate(update: ReturnType<typeof createTextUpdate>) {
      this.push({ ok: true, result: update });
    },
  };
}

const textUpdate = (messageId: string, text: string, chatId = "dm-chat-1") =>
  createTextUpdate({ messageId, userId: "user-1", userName: "User One", chatId, text });

describe("Zalo polling stop interrupt", () => {
  const finalizeContext = vi.fn((ctx: Record<string, unknown>) => ctx);
  const recordSession = vi.fn(async () => undefined);
  const dispatchReply = vi.fn<(params: DispatchParams) => Promise<void>>();
  const monitors: Array<{ stop: () => Promise<void> }> = [];

  const dispatchedBodies = () =>
    dispatchReply.mock.calls.map(([params]) => params.ctx.BodyForAgent);
  const dispatchedIds = () => dispatchReply.mock.calls.map(([params]) => params.ctx.MessageSid);

  async function startMonitor() {
    const monitor = await startPollingLifecycleMonitor(CACHE_KEY, {
      accountId: "acct-zalo-stop",
      webhookUrl: "",
    });
    monitors.push(monitor);
    return monitor;
  }

  beforeAll(async () => {
    await loadCachedLifecycleMonitorModule(CACHE_KEY);
  });

  beforeEach(async () => {
    await resetLifecycleTestState();
    dispatchReply.mockReset();
    setLifecycleRuntimeCore({
      reply: {
        finalizeInboundContext: finalizeContext as unknown as Reply["finalizeInboundContext"],
        dispatchReplyWithBufferedBlockDispatcher:
          dispatchReply as unknown as Reply["dispatchReplyWithBufferedBlockDispatcher"],
      },
      session: {
        recordInboundSession: recordSession as unknown as Session["recordInboundSession"],
      },
    });
  });

  afterEach(async () => {
    await Promise.all(monitors.splice(0).map((monitor) => monitor.stop()));
    await resetLifecycleTestState();
  });

  it("keeps polling and dispatches /stop while the previous turn is still running", async () => {
    const turn = Promise.withResolvers<void>();
    const events: string[] = [];
    dispatchReply.mockImplementation(async ({ ctx, replyOptions }) => {
      events.push(`start ${ctx.BodyForAgent}`);
      await replyOptions.turnAdoptionLifecycle?.onAdopted();
      if (ctx.BodyForAgent === "/stop") {
        turn.resolve(); // the abort ends the running turn
        return;
      }
      await turn.promise;
      events.push(`end ${ctx.BodyForAgent}`);
    });
    const feed = createPollFeed();
    feed.pushUpdate(textUpdate("stop-turn-1", "long running task"));

    await startMonitor();
    await eventually(() => expect(dispatchedBodies()).toEqual(["long running task"]));
    // Turn 1 is still running; the loop must already be waiting on the next getUpdates.
    await eventually(() => expect(getUpdatesMock.mock.calls.length).toBeGreaterThanOrEqual(2));
    expect(events).toEqual(["start long running task"]);

    feed.pushUpdate(textUpdate("stop-turn-2", "/stop"));
    await eventually(() => expect(dispatchedBodies()).toEqual(["long running task", "/stop"]));
    await eventually(() =>
      expect(events).toEqual(["start long running task", "start /stop", "end long running task"]),
    );
  });

  it("keeps two messages in one chat ordered until the first turn is adopted", async () => {
    const adopt = Promise.withResolvers<void>();
    dispatchReply.mockImplementation(async ({ ctx, replyOptions }) => {
      if (ctx.MessageSid === "order-1") {
        await adopt.promise;
      }
      await replyOptions.turnAdoptionLifecycle?.onAdopted();
    });
    const feed = createPollFeed();
    feed.pushUpdate(textUpdate("order-1", "first"));
    feed.pushUpdate(textUpdate("order-2", "second"));

    await startMonitor();
    await eventually(() => expect(dispatchedIds()).toEqual(["order-1"]));
    await eventually(() => expect(getUpdatesMock.mock.calls.length).toBeGreaterThanOrEqual(3));
    await settleAsyncWork();
    expect(dispatchedIds()).toEqual(["order-1"]);

    adopt.resolve();
    await eventually(() => expect(dispatchedIds()).toEqual(["order-1", "order-2"]));
  });

  it("does not admit failed or empty getUpdates responses", async () => {
    dispatchReply.mockImplementation(async ({ replyOptions }) => {
      await replyOptions.turnAdoptionLifecycle?.onAdopted();
    });
    const feed = createPollFeed();
    feed.push({ ok: false, error_code: 500, description: "boom" });
    feed.push({ ok: true });
    feed.pushUpdate(textUpdate("valid-1", "real message"));

    const monitor = await startMonitor();
    await eventually(() => expect(dispatchedBodies()).toEqual(["real message"]));
    await monitor.waitForIdle();
    expect(dispatchReply).toHaveBeenCalledTimes(1);
    expect(monitor.runtime.error).not.toHaveBeenCalled();
  });

  it("skips a malformed update without backing off", async () => {
    dispatchReply.mockImplementation(async ({ replyOptions }) => {
      await replyOptions.turnAdoptionLifecycle?.onAdopted();
    });
    const feed = createPollFeed();
    const malformed = textUpdate("malformed-1", "no chat");
    feed.push({ ok: true, result: { ...malformed, message: { ...malformed.message, chat: {} } } });
    feed.pushUpdate(textUpdate("valid-2", "after malformed"));

    const monitor = await startMonitor();
    // No 5 s backoff: the next update is reached well inside the default test timeout.
    await eventually(() => expect(dispatchedBodies()).toEqual(["after malformed"]), 4_500);
    // Logged once as a skip, never as a polling error (which would trigger the 5 s backoff).
    expect(monitor.runtime.error).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("Zalo polling skipped malformed update"),
    );
  });

  it("stops the ingress and the poll loop on abort", async () => {
    dispatchReply.mockImplementation(async ({ replyOptions }) => {
      await replyOptions.turnAdoptionLifecycle?.onAdopted();
    });
    const feed = createPollFeed();
    feed.pushUpdate(textUpdate("stop-1", "before stop"));

    const monitor = await startMonitor();
    await eventually(() => expect(dispatchedBodies()).toEqual(["before stop"]));
    await monitor.waitForIdle();
    await eventually(() => expect(getUpdatesMock.mock.calls.length).toBeGreaterThanOrEqual(2));

    await monitor.stop();
    const callsAtStop = getUpdatesMock.mock.calls.length;
    feed.pushUpdate(textUpdate("stop-2", "after stop"));
    await settleAsyncWork();

    expect(getUpdatesMock).toHaveBeenCalledTimes(callsAtStop);
    expect(dispatchedBodies()).toEqual(["before stop"]);
  });

  it("does not process a replayed update with the same message_id twice", async () => {
    dispatchReply.mockImplementation(async ({ replyOptions }) => {
      await replyOptions.turnAdoptionLifecycle?.onAdopted();
    });
    const feed = createPollFeed();
    feed.pushUpdate(textUpdate("replay-1", "only once"));

    const monitor = await startMonitor();
    await eventually(() => expect(dispatchedBodies()).toEqual(["only once"]));
    await monitor.waitForIdle();
    feed.pushUpdate(textUpdate("replay-1", "only once"));
    await eventually(() => expect(getUpdatesMock.mock.calls.length).toBeGreaterThanOrEqual(3));
    await monitor.waitForIdle();

    expect(dispatchReply).toHaveBeenCalledTimes(1);
  });
});
