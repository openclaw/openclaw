import { AsyncLocalStorage } from "node:async_hooks";
import { expect, it, vi } from "vitest";
import { createSessionObserverEventSink } from "./session-observer-events.js";
import * as observerRead from "./session-observer-read.js";
import { useObserverSuite } from "./session-observer-suite.test-support.js";
import { event } from "./session-observer.test-utils.js";

const { createHarness } = useObserverSuite();

it.each([false, true])(
  "skips reads for new runs without a direct viewer (session list open: %s)",
  async (broadSubscribe) => {
    const { observer, readSession, subscribers, broadcastToConnIds } = createHarness({
      subscribe: false,
      broadSubscribe,
    });
    const start = (runId: string, sessionKey?: string) =>
      observer.handleEventAsync(
        event({ stream: "lifecycle", data: { phase: "start" }, runId, sessionKey }),
      );
    await start("unwatched");
    expect(readSession).not.toHaveBeenCalled();

    subscribers.subscribe("conn-1", "agent:main:session-1")?.commit();
    observer.setConnectionVisibility("conn-1", true);
    await observer.handleEventAsync(
      event({
        stream: "item",
        runId: "unwatched",
        data: { kind: "preamble", phase: "end", progressText: "Checking the build." },
      }),
    );
    expect(broadcastToConnIds.mock.calls[0]?.[1].headline).toBe("Checking the build.");
    expect(readSession).toHaveBeenCalled();
    observer.setConnectionVisibility("conn-1", false);
    readSession.mockClear();
    await start("sibling", "agent:main:sibling");
    expect(readSession).not.toHaveBeenCalled();
    await start("replacement");
    expect(readSession).toHaveBeenCalledWith("agent:main:session-1", "main");
  },
);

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

it("keeps another session's approval and failure visible while an answer streams", async () => {
  const { observer, subscribers } = createHarness();
  const other = { sessionKey: "agent:main:other", runId: "other" };
  subscribers.subscribe("conn-1", other.sessionKey)?.commit();
  const errors = vi.fn();
  const overflow = vi.fn();
  const send = createSessionObserverEventSink(observer, errors, overflow);
  for (let i = 1; i <= 256; i++) {
    send(event({ stream: "assistant", data: { text: "x".repeat(i), delta: "x" } }));
  }
  // Only the 64 excess snapshots should be skipped.
  send(event({ stream: "assistant", data: { delta: "!" } }));
  send(event({ stream: "assistant", data: { text: "corrected", delta: "new", replace: true } }));
  send(event({ stream: "assistant", data: { text: "done" } }));
  send(event({ ...other, stream: "approval", data: { status: "pending", title: "Deploy" } }));
  send(
    event({
      ...other,
      stream: "command_output",
      data: { phase: "end", title: "Check", exitCode: 1 },
    }),
  );
  const snapshot = await observer.getCompanionSnapshotAsync(other.sessionKey, "main");
  expect(snapshot.notes.map((note) => note.text)).toEqual([
    "Waiting for approval: Deploy",
    "Check: failed (exit 1)",
  ]);
  expect(overflow).toHaveBeenCalledExactlyOnceWith(64);
  expect(errors).not.toHaveBeenCalled();
});

it("keeps another session's approval and failure visible during streaming exec updates", async () => {
  const { observer, subscribers } = createHarness();
  const other = { sessionKey: "agent:main:other", runId: "other" };
  subscribers.subscribe("conn-1", other.sessionKey)?.commit();
  const errors = vi.fn();
  const overflow = vi.fn();
  const send = createSessionObserverEventSink(observer, errors, overflow);
  const tool = { name: "exec", toolCallId: "build" };
  const item = { ...tool, kind: "tool", itemId: "tool:build", title: "Build", status: "running" };
  send(event({ stream: "item", data: { ...item, phase: "start" } }));
  // Each sampled exec update also refreshes its running item before the output delta.
  for (let i = 0; i < 256; i++) {
    send(event({ stream: "tool", data: { ...tool, phase: "update" } }));
    send(event({ stream: "item", data: { ...item, phase: "update" } }));
    send(
      event({ stream: "command_output", data: { ...tool, phase: "delta", output: "building" } }),
    );
  }

  // The other viewer joined after the start of a tool with the same item id.
  send(event({ ...other, stream: "item", data: { ...item, phase: "update" } }));
  send(event({ ...other, stream: "approval", data: { status: "pending", title: "Deploy" } }));
  send(
    event({
      ...other,
      stream: "command_output",
      data: { phase: "end", title: "Check", exitCode: 1 },
    }),
  );
  const snapshot = await observer.getCompanionSnapshotAsync(other.sessionKey, "main");
  expect(snapshot.notes.map((note) => note.text)).toEqual([
    "Build: running",
    "Waiting for approval: Deploy",
    "Check: failed (exit 1)",
  ]);
  // One running update for the busy command shares the reserve with the other session.
  expect(overflow).toHaveBeenCalledExactlyOnceWith(1 + 3 * 256 - (192 + 1));
  expect(errors).not.toHaveBeenCalled();
});
