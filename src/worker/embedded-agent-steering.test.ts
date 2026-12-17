import type { Context, Model } from "openclaw/plugin-sdk/llm";
import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import type { WorkerTurnSteerReceiptParams } from "../../packages/gateway-protocol/src/schema/worker-turn-steer.js";
import {
  createAssistant,
  createAssistantResultStream,
  createTestSession,
  registerAgentSessionLoopTestLifecycle,
  streamMocks,
} from "../agents/sessions/agent-session-loop-correctness.test-support.js";
import type { ExtensionFactory } from "../agents/sessions/extensions/types.js";
import { createDeferredCore } from "../shared/deferred.js";
import {
  createWorkerTurnSteeringSource,
  runSteerableWorkerPrompt,
} from "./embedded-agent-steering.js";
import type { WorkerTurnSteeringFrame } from "./worker-connection-frames.js";

registerAgentSessionLoopTestLifecycle();

// The run-scoped source over the connection's frame stream, with the Gateway's receipts.
function steeringSource() {
  let onFrame: ((frame: WorkerTurnSteeringFrame) => void) | undefined;
  const receipts: [string, WorkerTurnSteerReceiptParams["state"]][] = [];
  const target = { runId: "run-1", runEpoch: 3 };
  const source = createWorkerTurnSteeringSource({
    ...target,
    onFrame: (listener) => {
      onFrame = listener;
      return () => {
        onFrame = undefined;
      };
    },
    sendReceipt: ({ steerIdentity, state }) => receipts.push([steerIdentity, state]),
  });
  return {
    source,
    receipts,
    deliver: (
      steerIdentity: string,
      text = steerIdentity,
      runtimeContext?: string,
      steeringTiming?: "after-tool",
    ) =>
      onFrame?.({
        type: "event",
        event: "worker.turn.steer",
        payload: {
          ...target,
          steerIdentity,
          text,
          ...(steeringTiming ? { steeringTiming } : {}),
          ...(runtimeContext
            ? { runtimeContext: [{ kind: "conversation-data" as const, text: runtimeContext }] }
            : {}),
        },
      }),
    sendNow: (steerIdentity: string) =>
      onFrame?.({
        type: "event",
        event: "worker.turn.steer.now",
        payload: { ...target, steerIdentity },
      }),
    withdraw: (steerIdentity: string) =>
      onFrame?.({
        type: "event",
        event: "worker.turn.steer.withdraw",
        payload: { ...target, steerIdentity },
      }),
  };
}

function heldTool() {
  const started = createDeferredCore<AbortSignal | undefined>();
  const release = createDeferredCore();
  return {
    started,
    release,
    tool: {
      name: "held_tool",
      label: "held_tool",
      description: "held_tool",
      parameters: Type.Object({}),
      execute: async (_id: string, _args: unknown, signal?: AbortSignal) => {
        started.resolve(signal);
        await release.promise;
        return { content: [{ type: "text" as const, text: "tool done" }], details: {} };
      },
    },
  };
}

function recordRequests(respond: (model: Model, index: number) => unknown) {
  const requests: string[] = [];
  streamMocks.streamSimple.mockImplementation((model: Model, context: Context) => {
    requests.push(JSON.stringify(context.messages));
    return respond(model, requests.length) as ReturnType<typeof streamMocks.streamSimple>;
  });
  return requests;
}

const text = (model: Model, value = "done") =>
  createAssistantResultStream(createAssistant(model, value));
const toolCall = (model: Model, name: string) =>
  createAssistantResultStream(
    createAssistant(model, [{ type: "toolCall", id: "call", name, arguments: {} }], "toolUse"),
  );
const settle = () =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });

describe("worker turn steering window", () => {
  it("continues the same run for a steer admitted after the loop's final drain", async () => {
    const { source, deliver } = steeringSource();
    let delivered = false;
    const extension: ExtensionFactory = (api) => {
      api.on("agent_end", async () => {
        if (!delivered) {
          delivered = true;
          deliver("STEER-AFTER-DRAIN");
          await settle();
        }
        return undefined;
      });
    };
    const requests = recordRequests((model, index) => text(model, `answer ${index}`));
    const { session } = await createTestSession({ extension });

    await runSteerableWorkerPrompt(session, source, () =>
      session.agent.prompt([{ role: "user", content: "work", timestamp: Date.now() }]),
    );

    expect(requests).toHaveLength(2);
    expect(requests[0]).not.toContain("STEER-AFTER-DRAIN");
    expect(requests[1]?.split("STEER-AFTER-DRAIN")).toHaveLength(2);
    expect(session.agent.hasQueuedMessages()).toBe(false);
  });

  it.each([undefined, "after-tool", "send-now"] as const)(
    "delivers the worker correction and context at the requested boundary (%s)",
    async (timing) => {
      const { source, deliver, receipts, sendNow } = steeringSource();
      const held = heldTool();
      const requests = recordRequests((model, index) =>
        index === 1 ? toolCall(model, held.tool.name) : text(model, `answer ${index}`),
      );
      const { session } = await createTestSession({
        customTools: [{ ...held.tool, interruptible: true }],
      });

      const run = runSteerableWorkerPrompt(session, source, () =>
        session.agent.prompt([{ role: "user", content: "work", timestamp: Date.now() }]),
      );
      const signal = await held.started.promise;
      deliver(
        "steer-1",
        "Continue the OpenClaw runtime event.",
        "CHILD-RESULT-ONLY-IN-CONTEXT",
        timing === "send-now" ? "after-tool" : timing,
      );
      try {
        await expect.poll(() => receipts).toEqual([["steer-1", "queued"]]);
        if (timing === "send-now") {
          expect(signal?.aborted).toBe(false);
          sendNow("steer-1");
          expect(signal?.aborted).toBe(true);
        }
      } finally {
        held.release.resolve();
      }
      await run;

      expect(requests).toHaveLength(2);
      expect(signal?.aborted).toBe(timing !== "after-tool");
      expect(requests[0]).not.toContain("CHILD-RESULT-ONLY-IN-CONTEXT");
      expect(requests[1]?.split("CHILD-RESULT-ONLY-IN-CONTEXT")).toHaveLength(2);
      expect(JSON.stringify(session.agent.state.messages)).not.toContain(
        "CHILD-RESULT-ONLY-IN-CONTEXT",
      );
    },
  );

  it("refuses input that arrives after the run closes, before its terminal", async () => {
    const { source, deliver, receipts } = steeringSource();
    const requests = recordRequests((model) => text(model));
    const { session } = await createTestSession();

    await runSteerableWorkerPrompt(session, source, () =>
      session.agent.prompt([{ role: "user", content: "work", timestamp: Date.now() }]),
    );
    deliver("STEER-LATE");
    await settle();
    source.end();
    deliver("STEER-AFTER-TERMINAL");

    expect(requests).toHaveLength(1);
    expect(session.agent.hasQueuedMessages()).toBe(false);
    expect(receipts).toEqual([["STEER-LATE", "refused"]]);
  });

  it("settles input held for a prompt that never opens before the terminal", () => {
    const { source, deliver, withdraw, receipts } = steeringSource();

    deliver("STEER-HELD");
    deliver("STEER-CANCELLED");
    withdraw("STEER-CANCELLED");
    withdraw("STEER-UNSEEN");
    withdraw("STEER-CANCELLED");

    expect(receipts).toEqual([
      ["STEER-CANCELLED", "withdrawn"],
      ["STEER-UNSEEN", "not_withdrawn"],
    ]);

    source.end();
    deliver("STEER-AFTER-TERMINAL");

    expect(receipts).toEqual([
      ["STEER-CANCELLED", "withdrawn"],
      ["STEER-UNSEEN", "not_withdrawn"],
      ["STEER-HELD", "refused"],
    ]);
  });

  it("never delivers held input withdrawn before the prompt opens", async () => {
    const { source, deliver, withdraw, receipts } = steeringSource();
    const requests = recordRequests((model, index) => text(model, `answer ${index}`));
    const { session } = await createTestSession();

    deliver("KEEP-FIRST");
    deliver("CANCEL-HELD");
    deliver("KEEP-SECOND");
    withdraw("CANCEL-HELD");
    deliver("CANCEL-HELD");
    await runSteerableWorkerPrompt(session, source, () =>
      session.agent.prompt([{ role: "user", content: "work", timestamp: Date.now() }]),
    );

    const delivered = requests.join("\n");
    expect(delivered).not.toContain("CANCEL-HELD");
    expect(delivered.indexOf("KEEP-FIRST")).toBeGreaterThan(-1);
    expect(delivered.indexOf("KEEP-SECOND")).toBeGreaterThan(delivered.indexOf("KEEP-FIRST"));
    expect(receipts.filter(([id]) => id === "CANCEL-HELD")).toEqual([["CANCEL-HELD", "withdrawn"]]);
  });

  it("withdraws exactly one queued input and keeps the run and the other input", async () => {
    const { source, deliver, withdraw, receipts } = steeringSource();
    const { started, release, tool } = heldTool();
    const requests = recordRequests((model, index) =>
      index === 1 ? toolCall(model, tool.name) : text(model, `answer ${index}`),
    );
    const { session } = await createTestSession({ customTools: [tool] });

    const run = runSteerableWorkerPrompt(session, source, () =>
      session.agent.prompt([{ role: "user", content: "work", timestamp: Date.now() }]),
    );
    await started.promise;
    deliver("KEEP-ME");
    deliver("CANCEL-ME");
    await settle();
    withdraw("CANCEL-ME");
    release.resolve();
    await run;
    withdraw("KEEP-ME");

    expect(requests).toHaveLength(2);
    expect(requests[1]).toContain("KEEP-ME");
    expect(requests.join("\n")).not.toContain("CANCEL-ME");
    expect(receipts).toEqual([
      ["KEEP-ME", "queued"],
      ["CANCEL-ME", "queued"],
      ["CANCEL-ME", "withdrawn"],
      ["KEEP-ME", "not_withdrawn"],
    ]);
  });

  it("reports each input a stopped run removed unused", async () => {
    const { source, deliver, receipts } = steeringSource();
    const { started, release, tool } = heldTool();
    recordRequests((model, index) =>
      index === 1 ? toolCall(model, tool.name) : text(model, `answer ${index}`),
    );
    const { session } = await createTestSession({ customTools: [tool] });

    const run = runSteerableWorkerPrompt(session, source, () =>
      session.agent.prompt([{ role: "user", content: "work", timestamp: Date.now() }]),
    );
    await started.promise;
    deliver("UNUSED");
    await settle();
    session.agent.abort();
    release.resolve();
    await run.catch(() => undefined);

    expect(session.agent.hasQueuedMessages()).toBe(false);
    expect(receipts).toEqual([
      ["UNUSED", "queued"],
      ["UNUSED", "withdrawn"],
    ]);
  });

  it("gives two corrections received during one tool to the same next request", async () => {
    const { source, deliver } = steeringSource();
    const { started: toolStarted, release: releaseTool, tool } = heldTool();
    const requests = recordRequests((model, index) =>
      index === 1 ? toolCall(model, tool.name) : text(model, `answer ${index}`),
    );
    const { session } = await createTestSession({ customTools: [tool] });

    const run = runSteerableWorkerPrompt(session, source, () =>
      session.agent.prompt([{ role: "user", content: "work", timestamp: Date.now() }]),
    );
    await toolStarted.promise;
    deliver("CORRECTION-ONE");
    deliver("CORRECTION-TWO");
    await settle();
    releaseTool.resolve();
    await run;

    expect(requests).toHaveLength(2);
    expect(requests[1]).toContain("CORRECTION-ONE");
    expect(requests[1]).toContain("CORRECTION-TWO");
    expect(requests[1]!.indexOf("CORRECTION-ONE")).toBeLessThan(
      requests[1]!.indexOf("CORRECTION-TWO"),
    );
  });
});
