import assert from "node:assert/strict";
import { Value } from "typebox/value";
import { describe, expect, it, vi } from "vitest";
import { SYSTEM_PROMPT_UPDATE_HEADER } from "../../packages/agent-core/src/operator-messages.js";
import { projectProviderError } from "../../packages/ai/src/utils/provider-error.js";
import {
  validateWorkerTranscriptCommitParams,
  WORKER_PROVIDER_REPLAY_MAX_DATA_BYTES,
  WorkerInferenceContextSchema,
  WorkerTranscriptMessageSchema,
} from "../../packages/gateway-protocol/src/index.js";
import { WORKER_INFERENCE_MAX_CONTEXT_MESSAGES } from "../../packages/gateway-protocol/src/schema/worker-inference.js";
import { WORKER_PROTOCOL_MAX_MEDIA_PAYLOAD_BYTES } from "../../packages/gateway-protocol/src/schema/worker-protocol-primitives.js";
import { guardSessionManager } from "../agents/session-tool-result-guard-wrapper.js";
import { SessionManager } from "../agents/sessions/session-manager.js";
import { createUsageFixture } from "../agents/test-helpers/usage-fixtures.js";
import type { AssistantMessage, Context } from "../llm/types.js";
import { createAssistantMessageEventStream } from "../llm/utils/event-stream.js";
import { createDeferredCore } from "../shared/deferred.js";
import { createWorkerLiveRuntime } from "./embedded-agent-live.runtime.js";
import {
  createWorkerTranscriptRuntime,
  toWorkerInferenceContext,
  type WorkerTranscriptClient,
} from "./embedded-agent-transcript.runtime.js";
import {
  isWorkerTranscriptMessageFrameSafe,
  toWorkerTranscriptMessage,
} from "./transcript-message.js";

const providerReplay = {
  v: 1 as const,
  type: "openai-responses-compaction",
  id: "cmp_worker_projection",
  data: "opaque-worker-projection",
  replayIndex: 1,
  provider: "openai",
  api: "openai-responses",
  model: "gpt-5.6-luna",
  baseUrlHash: "ozhevd1smnk8s",
  sessionHash: "171dzdv17gum5g",
  authProfileHash: "oe8bkr3r8947",
};

it("projects shipped runtime context into the worker without overriding current retention", () => {
  const message = { role: "user", content: "runtime facts", timestamp: 1 } as const;
  const legacy = { ...message, runtimeContextCarrier: true, runtimeContextCarrierRetained: true };
  const messages = [
    { ...message, runtimeContextCarrier: true },
    legacy,
    { ...legacy, runtimeContext: { retained: false } },
    { ...legacy, runtimeContext: {} },
    { ...message, runtimeContextCarrierRetained: true },
  ];

  expect(toWorkerInferenceContext({ messages })).toEqual({
    kind: "complete",
    context: {
      messages: [
        { ...message, runtimeContext: {} },
        { ...message, runtimeContext: { retained: true } },
        { ...message, runtimeContext: { retained: false } },
        { ...message, runtimeContext: {} },
        message,
      ],
    },
  });
});

it.each([
  { name: "canonical", marker: { runtimeContext: {} } },
  { name: "shipped", marker: { runtimeContextCarrier: true } },
])(
  "rejects mixed-media $name runtime context instead of projecting it as user input",
  ({ marker }) => {
    const context: Context = {
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "private legacy runtime context" },
            { type: "image", data: "AA==", mimeType: "image/png" },
          ],
          timestamp: 1,
          ...marker,
        },
      ],
    };

    expect(() => toWorkerInferenceContext(context)).toThrow(
      "Cloud worker cannot preserve runtime context with media. Stop or reclaim the cloud worker, then retry locally.",
    );
  },
);

it("keeps prompt updates that an inference window would drop", () => {
  const update = `${SYSTEM_PROMPT_UPDATE_HEADER}\n\n## Rules\nBRAVO`;
  const turn = (index: number): Context["messages"] => [
    { role: "user", content: `question ${index}`, timestamp: index },
    {
      role: "assistant",
      content: [{ type: "text", text: `answer ${index}` }],
      api: "openai-responses",
      provider: "openai",
      model: "gpt-5.6-luna",
      usage: createUsageFixture(1, 1, 2),
      stopReason: "stop",
      timestamp: index,
    },
  ];
  const carrier: Context["messages"][number] = {
    role: "user",
    content: update,
    timestamp: 1,
    runtimeContext: {},
  };
  const messages = [
    ...turn(0),
    carrier,
    ...Array.from({ length: WORKER_INFERENCE_MAX_CONTEXT_MESSAGES / 2 }, (_, index) =>
      turn(index + 1),
    ).flat(),
  ];
  const projected = toWorkerInferenceContext({ messages });
  assert(projected.kind === "complete");
  const kept = projected.context.messages;
  expect(kept.length).toBeLessThanOrEqual(WORKER_INFERENCE_MAX_CONTEXT_MESSAGES);
  expect(kept[0]).toMatchObject({ role: "user", content: update, runtimeContext: {} });
  expect(kept.filter((message) => message.content === "question 0")).toHaveLength(0);
  expect(kept.at(-1)).toMatchObject({ role: "assistant" });
  expect(kept[1]).toMatchObject({ role: "user" });
});

function assistantWithReplay(
  replay: AssistantMessage["providerReplay"] = structuredClone(providerReplay),
): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text: "visible" }],
    api: "openai-responses",
    provider: "openai",
    model: "gpt-5.6-luna",
    ...(replay ? { providerReplay: replay } : {}),
    usage: createUsageFixture(1, 1, 2),
    stopReason: "stop",
    timestamp: 1,
  };
}

describe("worker transcript provider replay", () => {
  it("keeps the signature format on tool calls sent back to the worker", () => {
    const { providerReplay: _, ...message } = assistantWithReplay();
    const call = {
      type: "toolCall" as const,
      id: "call_1",
      name: "lookup",
      arguments: {},
      thoughtSignature: "opaque-signature",
      thoughtSignatureFormat: "google" as const,
    };
    const projected = toWorkerInferenceContext({
      messages: [{ ...message, api: "openai-completions", stopReason: "toolUse", content: [call] }],
    });
    assert(projected.kind === "complete");
    expect(projected.context.messages[0]?.content).toEqual([call]);
    expect(Value.Check(WorkerInferenceContextSchema, projected.context)).toBe(true);
  });

  it("holds completed model output until pipelined input is acknowledged", async () => {
    const acknowledged = createDeferredCore();
    const started = createDeferredCore();
    const runtime = createWorkerTranscriptRuntime({
      commit: (_messages, submitted) => {
        submitted?.();
        return acknowledged.promise;
      },
    });
    const stream = createAssistantMessageEventStream();
    await runtime.withPipelinedInput(async () => {
      await runtime.withSessionWriteSettlement(() =>
        runtime.onMessagePersisted({
          role: "user",
          content: "fixture input",
          timestamp: 1,
        }),
      );
      const inference = runtime.startInference(() => {
        started.resolve();
        return stream;
      });
      let exposed = false;
      void inference.then(() => {
        exposed = true;
      });
      await started.promise;
      stream.push({ type: "done", reason: "stop", message: assistantWithReplay() });
      stream.end();
      await stream.result();
      expect(exposed).toBe(false);
      acknowledged.resolve();
      expect(await inference).toBe(stream);
    });
  });

  it.each([true, false])(
    "correlates identical assistant occurrences through guarded persistence (previews=%s)",
    async (previews) => {
      const commit = vi.fn<WorkerTranscriptClient["commit"]>(async () => {});
      const transcript = createWorkerTranscriptRuntime({ commit });
      const manager = guardSessionManager(SessionManager.inMemory(), {
        onMessagePersisted: transcript.onMessagePersisted,
      });
      const liveItemIds: Array<string | undefined> = [];
      const live = createWorkerLiveRuntime({
        enqueuePreview: (event) => {
          if (event.kind === "assistant") {
            liveItemIds.push(event.payload.itemId);
          }
          return previews;
        },
        emitTerminal: async () => {},
      });
      live.handleSessionEvent({ type: "agent_start" });
      for (let index = 0; index < 2; index++) {
        const message = assistantWithReplay();
        live.handleSessionEvent({ type: "message_start", message });
        live.handleSessionEvent({
          type: "message_update",
          message,
          assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "visible" },
        });
        const completed = structuredClone(message);
        live.handleSessionEvent({ type: "message_end", message: completed });
        const entryId = await transcript.withSessionWriteSettlement(() =>
          manager.appendMessageAsync(completed),
        );
        if (!entryId) {
          throw new Error("Expected a persisted assistant entry");
        }
        expect(manager.getEntry(entryId)).not.toHaveProperty("message.itemId");
        expect(toWorkerInferenceContext({ messages: [completed] })).not.toHaveProperty(
          "context.messages.0.itemId",
        );
      }
      const messages = commit.mock.calls.flatMap(([batch]) => batch);
      const itemIds = messages.flatMap((message) =>
        message.role === "assistant" ? [message.itemId] : [],
      );
      expect(itemIds).toEqual([expect.any(String), expect.any(String)]);
      expect(new Set(itemIds).size).toBe(2);
      expect(liveItemIds).toEqual(previews ? itemIds : []);
      expect(
        validateWorkerTranscriptCommitParams({
          runEpoch: 1,
          seq: 1,
          baseLeafId: null,
          messages,
        }),
      ).toBe(true);
    },
  );

  it.each(["accepted", "failed"] as const)(
    "settles a submitted transcript commit after cancellation when it is %s",
    async (outcome) => {
      const started = createDeferredCore();
      const completed = createDeferredCore();
      const controller = new AbortController();
      const commit = vi.fn(() => {
        started.resolve();
        return completed.promise;
      });
      const runtime = createWorkerTranscriptRuntime({ commit }, controller.signal);
      runtime.onMessagePersisted(assistantWithReplay());
      const first = runtime.withSessionWriteSettlement(() => undefined);
      const firstOutcome = first.then(
        () => undefined,
        (error: unknown) => error,
      );
      await started.promise;
      controller.abort();
      runtime.onMessagePersisted(assistantWithReplay());
      const final = runtime.withSessionWriteSettlement(() => undefined);
      let settled = false;
      const finalOutcome = final.then(
        () => {
          settled = true;
          return undefined;
        },
        (error: unknown) => {
          settled = true;
          return error;
        },
      );
      await Promise.resolve();
      expect(settled).toBe(false);
      const failure = new Error("submitted commit outcome unavailable");
      if (outcome === "accepted") {
        completed.resolve();
      } else {
        completed.reject(failure);
      }
      expect(await firstOutcome).toBe(outcome === "accepted" ? undefined : failure);
      expect(await finalOutcome).toBe(outcome === "accepted" ? undefined : failure);
      expect(commit).toHaveBeenCalledTimes(1);
    },
  );

  it("preserves mixed image and text bytes within the transcript transport budget", async () => {
    const message = {
      role: "toolResult" as const,
      toolCallId: "capture",
      toolName: "computer",
      content: [{ type: "image" as const, data: "a".repeat(128 * 1024), mimeType: "image/png" }],
      isError: false,
      timestamp: 1,
    };
    const commit = vi.fn(async () => {});
    const runtime = createWorkerTranscriptRuntime({ commit });
    runtime.onMessagePersisted(message);
    await runtime.withSessionWriteSettlement(() => undefined);
    expect(commit).toHaveBeenCalledWith([message]);
    expect(isWorkerTranscriptMessageFrameSafe(message)).toBe(true);
    expect(
      isWorkerTranscriptMessageFrameSafe({
        ...message,
        details: { text: "x".repeat(64 * 1024) },
      }),
    ).toBe(true);
    const oversized = {
      ...message,
      content: [
        { ...message.content[0]!, data: "a".repeat(WORKER_PROTOCOL_MAX_MEDIA_PAYLOAD_BYTES) },
      ],
    };
    expect(() => runtime.onMessagePersisted(oversized)).toThrow(
      "Worker transcript message exceeds the protocol payload limit",
    );
  });
  it.each(["unsupported"])("projects %s content with opaque replay state", (type) => {
    const message = assistantWithReplay();
    Object.assign(message.content[0]!, { type });
    Object.assign(message.providerReplay!, { providerScratch: "private" });

    const result = toWorkerTranscriptMessage(message, "transcript");
    expect(result?.kind).toBe("complete");
    if (!result || result.kind !== "complete" || result.message.role !== "assistant") {
      throw new Error("expected projected assistant message");
    }
    const projected = result.message;
    expect(projected.providerReplay).toEqual(providerReplay);
    expect(JSON.stringify(projected)).not.toContain("providerScratch");
    expect(isWorkerTranscriptMessageFrameSafe(projected)).toBe(true);
    expect(
      validateWorkerTranscriptCommitParams({
        runEpoch: 1,
        seq: 1,
        baseLeafId: null,
        messages: [projected],
      }),
    ).toBe(type === "text");
  });

  it.each([
    {
      name: "raw UTF-8 data over the replay field budget",
      replay: { ...providerReplay, data: "x".repeat(WORKER_PROVIDER_REPLAY_MAX_DATA_BYTES + 1) },
      text: "visible",
      reason: "provider-replay-data-budget" as const,
    },
    {
      name: "message and replay whose complete frame is over budget",
      replay: providerReplay,
      text: "x".repeat(WORKER_PROTOCOL_MAX_MEDIA_PAYLOAD_BYTES),
      reason: "transcript-commit-frame-budget" as const,
    },
  ])("degrades without ciphertext for $name", ({ replay, text, reason }) => {
    const message = assistantWithReplay(replay);
    message.content = [{ type: "text", text }];
    const result = toWorkerTranscriptMessage(message, "transcript");

    if (!result || result.kind !== "provider-replay-unavailable") {
      throw new Error("expected degraded replay projection");
    }
    expect(result.details).toMatchObject({ reason });
    expect(JSON.stringify(result.details)).not.toContain(replay.data);
  });

  it("redacts diagnostic media while preserving conversation text and replay ciphertext", () => {
    const ciphertext = `cipher-${"x".repeat(60 * 1024)}-€`;
    const message = assistantWithReplay({ ...providerReplay, data: ciphertext });
    Object.assign(message.providerReplay!, { providerScratch: "private" });
    const terminal = projectProviderError({
      message: "provider failed",
      code: "c".repeat(320),
      type: "t".repeat(320),
    });
    expect(terminal.errorCode?.length).toBeLessThanOrEqual(256);
    expect(terminal.errorType?.length).toBeLessThanOrEqual(256);
    Object.assign(message, terminal);
    message.usage.usageReport = { state: "available" };
    message.content = [
      { type: "text", text: "keep data:video/mp4;base64,QUJDRA== byte-identical".repeat(2_000) },
    ];
    message.diagnostics = [
      {
        type: "provider_transport_failure",
        timestamp: 1,
        error: { message: "failed data:video/mp4;base64,QUJDRA==" },
        details: { type: "audio", data: "QUJDRA==" },
      },
    ];

    const result = toWorkerTranscriptMessage(message, "transcript");
    if (!result || result.kind !== "complete" || result.message.role !== "assistant") {
      throw new Error("expected projected assistant message");
    }

    expect(result.message.content[0]).toEqual(message.content[0]);
    expect(result.message.providerReplay).toEqual({ ...providerReplay, data: ciphertext });
    expect(result.message).toMatchObject({ usage: { usageReport: { state: "available" } } });
    expect(JSON.stringify(result.message)).not.toContain("providerScratch");
    expect(isWorkerTranscriptMessageFrameSafe(result.message)).toBe(true);
    expect(JSON.stringify(result.message.diagnostics)).not.toContain("QUJDRA==");
    expect(Value.Check(WorkerTranscriptMessageSchema, result.message)).toBe(true);
  });

  it("keeps assistant projection valid when one optional diagnostic leaf is unreadable", () => {
    const message = assistantWithReplay();
    message.usage.usageReport = { state: "unavailable" };
    const details = new Proxy(
      { type: "video", data: "QUJDRA==" },
      {
        ownKeys: () => {
          throw new Error("details keys unavailable");
        },
      },
    );
    message.diagnostics = [
      {
        type: "provider_transport_failure",
        timestamp: 1,
        error: Object.assign(new Error("provider failed"), { unexpected: "drop me" }),
        details,
      },
    ];

    const result = toWorkerTranscriptMessage(message, "transcript");
    if (!result || result.kind !== "complete" || result.message.role !== "assistant") {
      throw new Error("expected projected assistant message");
    }

    expect(Array.isArray(result.message.diagnostics)).toBe(true);
    expect(result.message).toMatchObject({ usage: { usageReport: { state: "unavailable" } } });
    expect(Value.Check(WorkerTranscriptMessageSchema, result.message)).toBe(true);
  });

  it("redacts media bytes from tool-result diagnostic details only", () => {
    const result = toWorkerTranscriptMessage(
      {
        role: "toolResult",
        toolCallId: "tool-1",
        toolName: "video_generate",
        content: [{ type: "text", text: "keep data:video/mp4;base64,QUJDRA==" }],
        details: { type: "video", blob: Buffer.from([1, 2, 3]) },
        isError: false,
        timestamp: 1,
      },
      "transcript",
    );
    if (!result || result.kind !== "complete" || result.message.role !== "toolResult") {
      throw new Error("expected projected tool result");
    }

    expect(result.message.content[0]).toEqual({
      type: "text",
      text: "keep data:video/mp4;base64,QUJDRA==",
    });
    expect(JSON.stringify(result.message.details)).not.toContain("QUJDRA==");
    expect(JSON.stringify(result.message.details)).not.toMatch(/"[0-9]+":(?:[0-9]+|\{)/u);
    expect(Value.Check(WorkerTranscriptMessageSchema, result.message)).toBe(true);
  });
});
