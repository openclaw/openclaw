import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { installMatrixMonitorTestRuntime } from "../../test-runtime.js";
import {
  createMatrixHandlerTestHarness,
  createMatrixTextMessageEvent,
} from "./handler.test-helpers.js";
import { createBundledReplacementEvent, createPollStartEvent } from "./test-events.js";
import type { MatrixRawEvent } from "./types.js";

const roomId = "!room:example.org";
type HarnessOptions = NonNullable<Parameters<typeof createMatrixHandlerTestHarness>[0]>;

function setup(options: HarnessOptions = {}) {
  const harness = createMatrixHandlerTestHarness({
    historyLimit: 20,
    groupPolicy: "open",
    isDirectMessage: false,
    dispatchInboundMessage: async () => ({
      queuedFinal: true,
      counts: { final: 1, block: 0, tool: 0 },
    }),
    ...options,
  });
  const receive = (event: MatrixRawEvent) => harness.handler(roomId, event);
  const text = (eventId: string, body: string, ts?: number, trigger = false) =>
    receive(
      createMatrixTextMessageEvent({
        eventId,
        body: trigger ? `@room ${body}` : body,
        originServerTs: ts,
        ...(trigger ? { mentions: { room: true } } : {}),
      }),
    );
  return {
    ...harness,
    receive,
    text,
    trigger: (eventId: string, body: string, ts?: number) => text(eventId, body, ts, true),
    history: (index = 0) =>
      harness.runPrepared.mock.calls[index]![0].ctxPayload.InboundHistory?.map(
        (entry) => entry.body,
      ) ?? [],
  };
}

beforeEach(() => installMatrixMonitorTestRuntime());

describe("matrix group chat history", () => {
  it("applies only the original sender's bundled correction without starting a turn", async () => {
    const f = setup();
    const original = createBundledReplacementEvent("$delivery");
    await f.receive({ ...original, unsigned: undefined });
    await f.receive(original);
    await f.receive(
      createBundledReplacementEvent("$delivery", {
        replacement: { sender: "@other:example.org" },
        replacementContent: { "m.new_content": { msgtype: "m.text", body: "another sender" } },
      }),
    );
    expect(f.runPrepared).not.toHaveBeenCalled();
    await f.trigger("$question", "when?");
    expect(f.history()).toEqual(["edited text"]);
  });

  it("respects historyLimit: caps to the most recent N entries", async () => {
    const f = setup({ historyLimit: 2 });
    for (let i = 1; i <= 4; i++) {
      await f.text(`$p${i}`, `pending ${i}`, i * 1000);
    }
    await f.trigger("$t", "trigger", 5000);
    const history = f.history();
    expect(history).toHaveLength(2);
    expect(history[0]).toContain("pending 3");
    expect(history[1]).toContain("pending 4");
  });

  it("history-enabled rooms do not serialize DM ingress heavy work", async () => {
    const entered = createDeferred<void>();
    const name = createDeferred<string>();
    const getMemberDisplayName = vi
      .fn(async () => "sender")
      .mockImplementationOnce(() => {
        entered.resolve();
        return name.promise;
      });
    const f = setup({
      isDirectMessage: true,
      getMemberDisplayName,
    });
    const first = f.text("$dm-a", "first dm");
    await entered.promise;
    const second = f.text("$dm-b", "second dm");
    await vi.waitFor(() => {
      expect(getMemberDisplayName).toHaveBeenCalledTimes(2);
    });
    name.resolve("sender");
    await Promise.all([first, second]);
  });

  it("includes skipped poll updates in next trigger history", async () => {
    const getEvent = vi.fn(async () => ({
      ...createPollStartEvent("$poll"),
      sender: "@user:example.org",
    }));
    const getRelations = vi.fn(async () => ({ events: [], nextBatch: null, prevBatch: null }));
    const f = setup({ client: { getEvent, getRelations } });
    await f.receive({
      type: "m.poll.response",
      sender: "@user:example.org",
      event_id: "$poll-response-1",
      origin_server_ts: 1000,
      content: {
        "m.poll.response": { answers: ["a1"] },
        "m.relates_to": { rel_type: "m.reference", event_id: "$poll" },
      },
    });
    expect(f.finalizeInboundContext).not.toHaveBeenCalled();
    await f.trigger("$trigger-poll", "trigger", 2000);
    expect(getEvent).toHaveBeenCalledOnce();
    expect(getRelations).toHaveBeenCalledOnce();
    expect(f.history().join("\n")).toContain("Lunch?");
  });

  it("retrying the same failed trigger reuses the original history window", async () => {
    const f = setup({
      createReplyDispatcherWithTyping: (params) => ({
        dispatcher: {
          markComplete: () => {},
          waitForIdle: async () => {
            params?.onError?.(new Error("simulated delivery failure"), { kind: "final" });
          },
        },
        replyOptions: {},
        markDispatchIdle: () => {},
        markRunComplete: () => {},
      }),
    });
    await f.text("$p", "pending msg", 1000);
    await f.trigger("$same", "trigger", 2000);
    await f.trigger("$same", "trigger", 2000);
    expect(f.finalizeInboundContext).toHaveBeenCalledTimes(2);
    expect(f.history(0)).toEqual(["pending msg"]);
    expect(f.history(1)).toEqual(["pending msg"]);
  });
});
