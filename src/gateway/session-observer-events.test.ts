import { AsyncLocalStorage } from "node:async_hooks";
import { expect, it, vi } from "vitest";
import { createSessionObserverEventSink } from "./session-observer-events.js";
import * as observerRead from "./session-observer-read.js";
import { useObserverSuite } from "./session-observer-suite.test-support.js";
import { event } from "./session-observer.test-utils.js";

const { createHarness } = useObserverSuite();

it("bounds runtime progress before capture and drains completed preambles before terminal delivery", async () => {
  const owner = new AsyncLocalStorage<string>();
  const { observer, broadcastToConnIds, readSession } = createHarness({
    broadSubscribe: true,
    subscribe: false,
  });
  const capture = vi.spyOn(observerRead, "captureSessionObserverRead");
  const errors = vi.fn();
  const send = createSessionObserverEventSink(observer, errors);
  const contexts: (string | undefined)[] = [];
  readSession.mockImplementation(() => {
    contexts.push(owner.getStore());
    return { sessionId: "session-id", updatedAt: 0 };
  });
  owner.run("producer", () => {
    send(event({ stream: "lifecycle", data: { phase: "start" } }));
    for (let i = 0; i < 1024; i++) {
      send(event({ stream: "assistant", data: { text: String(i) } }));
    }
    send(
      event({
        stream: "item",
        data: { kind: "preamble", phase: "end", progressText: "Checking results" },
      }),
    );
    send(event({ stream: "lifecycle", data: { phase: "end", endedAt: 60000 } }));
  });
  const captures = capture.mock.calls.length;
  await observer.disposeAsync();
  expect(contexts.length).toBeGreaterThan(0);
  expect(broadcastToConnIds.mock.calls.map((call) => call[1].headline)).toContain(
    "Checking results",
  );
  expect(errors).not.toHaveBeenCalled();
  expect.soft(captures).toBeLessThanOrEqual(259);
  expect(contexts).not.toContain("producer");
});

it("releases saturated progress slots on rejection without dropping lifecycle boundaries", async () => {
  const failure = new Error("read source changed");
  const gate = Promise.withResolvers<void>();
  const errors = vi.fn();
  const overflow = vi.fn();
  const delivered: unknown[] = [];
  const send = createSessionObserverEventSink(
    {
      async handleEventAsync(evt) {
        delivered.push(evt.data.phase);
        if (evt.stream === "assistant") {
          await gate.promise;
          if (evt.data.phase === 0) {
            throw failure;
          }
        }
      },
    },
    errors,
    overflow,
  );
  for (let phase = 0; phase < 300; phase++) {
    send(event({ stream: "assistant", data: { phase } }));
  }
  for (const phase of ["error", "start", "end"]) {
    send(event({ stream: "lifecycle", data: { phase } }));
  }
  expect(delivered).toHaveLength(259);
  expect(delivered.slice(-3)).toEqual(["error", "start", "end"]);
  gate.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(errors).toHaveBeenCalledExactlyOnceWith(failure);
  expect(overflow).toHaveBeenCalledExactlyOnceWith(44);
  send(event({ stream: "assistant", data: { phase: 300 } }));
  expect(delivered.at(-1)).toBe(300);
});

it.each(["usage", "thinking"])(
  "keeps room for another session's status during a burst of %s events",
  async (stream) => {
    const gate = Promise.withResolvers<void>();
    const delivered: string[] = [];
    const overflow = vi.fn();
    const send = createSessionObserverEventSink(
      {
        handleEventAsync(evt) {
          delivered.push(evt.stream);
          return gate.promise;
        },
      },
      vi.fn(),
      overflow,
    );
    for (let i = 0; i < 256; i++) {
      send(event({ stream, data: {} }));
    }
    const other = { sessionKey: "agent:main:other", runId: "other" };
    send(event({ ...other, stream: "approval", data: { status: "pending" } }));
    send(event({ ...other, stream: "item", data: { title: "Build", status: "failed" } }));
    send(
      event({
        ...other,
        stream: "plan",
        data: { steps: [{ step: "Build", status: "completed" }] },
      }),
    );
    gate.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(delivered[0]).toBe(stream);
    expect(delivered.slice(-3)).toEqual(["approval", "item", "plan"]);
    expect(delivered.length).toBeLessThanOrEqual(256);
    expect(overflow).toHaveBeenCalledWith(259 - delivered.length);
  },
);
