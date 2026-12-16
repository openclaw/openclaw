import { createHash } from "node:crypto";
import { expectDefined } from "@openclaw/normalization-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import {
  GATEWAY_CLIENT_IDS,
  GATEWAY_CLIENT_MODES,
} from "../../packages/gateway-protocol/src/client-info.js";
import {
  WORKER_PROTOCOL_FEATURES,
  WORKER_RPC_SET_VERSION,
} from "../../packages/gateway-protocol/src/schema/worker-admission.js";
import {
  WORKER_PROTOCOL_MAX_INFERENCE_PAYLOAD_BYTES,
  type WorkerInferenceContext,
  type WorkerInferenceEventParams,
  type WorkerInferenceModelRef,
  type WorkerInferenceStartParams,
  type WorkerInferenceTerminalOutcome,
} from "../../packages/gateway-protocol/src/schema/worker-inference.js";
import { createDeferred } from "../../test/helpers/promise.js";
import { createUsageFixture } from "../agents/test-helpers/usage-fixtures.js";
import { WORKER_MESSAGE_MAX_TEXT_BYTES } from "../../packages/gateway-protocol/src/schema/worker-protocol-primitives.js";
import type { Usage } from "../llm/types.js";
import { createWorkerInferenceStreamAdapter } from "./inference-stream.runtime.js";
import { createWorkerImageHistory } from "./replay-images.test-support.js";
import {
  isWorkerTranscriptMessageFrameSafe,
  WORKER_PROVIDER_REPLAY_LOCAL_RETRY_MESSAGE,
} from "./transcript-message.js";
import { createWorkerConnection } from "./worker-connection.js";
import { WorkerInferenceProxyClient } from "./worker-rpc-inference-client.js";

const modelRef: WorkerInferenceModelRef = { provider: "test", model: "test-model" };
const usage: Usage = createUsageFixture(1, 2, 3);

it.each(["local", "remote"] as const)(
  "reports only remote cancellation to the turn (%s)",
  async (source) => {
    const client = createClient();
    const terminal = createDeferred<WorkerInferenceTerminalOutcome>();
    vi.spyOn(client, "start").mockReturnValue(terminal.promise);
    const outcome = { type: "error", reason: "cancelled", message: "Inference cancelled" } as const;
    const cancel = vi.spyOn(client, "cancel").mockImplementation(async () => {
      terminal.resolve(outcome);
      return { status: "cancelled" };
    });
    const onCancelled = vi.fn();
    const controller = new AbortController();
    const cause = new Error("input commit failed");
    const stream = createWorkerInferenceStreamAdapter({
      client,
      sessionId: "session-1",
      runEpoch: 1,
      runId: "run-1",
      turnId: "turn-1",
      modelRef,
      onCancelled,
    })({ modelRef, context: { messages: [] }, options: {}, signal: controller.signal });
    try {
      if (source === "local") {
        controller.abort(cause);
      } else {
        terminal.resolve(outcome);
      }
      expect(await stream.result()).toMatchObject({ stopReason: "aborted" });
      if (source === "local") {
        expect(cancel).toHaveBeenCalledOnce();
        expect(onCancelled).not.toHaveBeenCalled();
        expect(controller.signal.reason).toBe(cause);
      } else {
        expect(onCancelled).toHaveBeenCalledExactlyOnceWith(new Error("Inference cancelled"));
        expect(cancel).not.toHaveBeenCalled();
      }
    } finally {
      client.dispose();
    }
  },
);

function createClient() {
  return new WorkerInferenceProxyClient(
    createWorkerConnection({
      endpoint: { kind: "unix", socketPath: "/tmp/worker-inference-size-test.sock" },
      connectParams: {
        minProtocol: 1,
        maxProtocol: 1,
        client: {
          id: GATEWAY_CLIENT_IDS.WORKER,
          mode: GATEWAY_CLIENT_MODES.WORKER,
          version: "test",
          platform: process.platform,
        },
        role: "worker",
        admission: {
          environmentId: "environment-1",
          credential: "fixture-credential",
          ownerEpoch: 1,
          rpcSetVersion: WORKER_RPC_SET_VERSION,
          handshake: {
            bundleHash: "a".repeat(64),
            openclawVersion: "test",
            protocolFeatures: [...WORKER_PROTOCOL_FEATURES],
          },
          sessionId: "session-1",
          runId: "run-1",
        },
      },
    }),
  );
}

function createAdapterFixture(
  computerContextEpoch?: {
    value: number;
    frameToolCallId?: string;
    frameImageIdentity?: string;
  },
  events: WorkerInferenceEventParams["event"][] = [],
  gap = false,
) {
  const client = createClient();
  const start = vi.spyOn(client, "start").mockImplementation(async (request, handlers) => {
    if (gap) {
      handlers?.onStreamGap?.();
    }
    events.forEach((event, index) =>
      handlers?.onEvent?.({ ...request, seq: index + (gap ? 2 : 1), event }),
    );
    return {
      type: "done",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Done." }],
        api: "openai-responses",
        provider: "test",
        model: "test-model",
        stopReason: "stop",
        usage,
        timestamp: 1,
      },
    };
  });
  const options = {
    client,
    sessionId: "session-1",
    runEpoch: 1,
    runId: "run-1",
    turnId: "turn-1",
    modelRef,
    computerContextEpoch,
  };
  return { client, start, stream: createWorkerInferenceStreamAdapter(options) };
}

function inferenceFrameBytes(request: WorkerInferenceStartParams): number {
  return Buffer.byteLength(
    JSON.stringify({
      type: "req",
      id: "00000000-0000-4000-8000-000000000000",
      method: "worker.inference.start",
      params: request,
    }),
    "utf8",
  );
}

function inferenceRequest(context: WorkerInferenceContext): WorkerInferenceStartParams {
  return {
    runEpoch: 1,
    sessionId: "session-1",
    runId: "run-1",
    turnId: "turn-1:1",
    modelRef,
    context,
    options: {},
  };
}

it("returns large reasoning, text, signatures and opaque replay as a successful terminal", async () => {
  const fixture = createAdapterFixture();
  const message = {
    role: "assistant" as const,
    content: [
      {
        type: "thinking" as const,
        thinking: "reason-é\n".repeat(12_000),
        thinkingSignature: "sig\\".repeat(1000),
      },
      { type: "text" as const, text: 'answer"'.repeat(12_000), textSignature: "text-signature" },
    ],
    api: "openai-responses",
    provider: "test",
    model: "test-model",
    stopReason: "stop" as const,
    usage,
    timestamp: 1,
    providerReplay: {
      v: 1 as const,
      type: "checkpoint",
      provider: "test",
      api: "openai-responses",
      model: "test-model",
      data: 'opaque-\\"é'.repeat(24_000),
    },
  };
  fixture.start.mockResolvedValue({ type: "done", message });
  try {
    const events = [];
    for await (const event of fixture.stream({
      modelRef,
      context: { messages: [] },
      options: {},
    })) {
      events.push(event);
    }
    expect(events.at(-1)).toEqual({ type: "done", reason: "stop", message });
  } finally {
    fixture.client.dispose();
  }
});

it("keeps text and thinking content and signatures in their own stream blocks", async () => {
  const fixture = createAdapterFixture(undefined, [
    { type: "text_start", contentIndex: 0, contentSignature: "initial-text" },
    { type: "text_delta", contentIndex: 0, delta: "hello" },
    { type: "text_end", contentIndex: 0, contentSignature: "final-text" },
    { type: "thinking_start", contentIndex: 1 },
    { type: "thinking_delta", contentIndex: 1, delta: "reasoning" },
    { type: "thinking_end", contentIndex: 1, contentSignature: "final-thinking" },
  ]);
  try {
    const ended = [];
    for await (const event of fixture.stream({
      modelRef,
      context: { messages: [] },
      options: {},
    })) {
      if (event.type === "text_end" || event.type === "thinking_end") {
        ended.push({
          type: event.type,
          content: event.content,
          block: event.partial.content[event.contentIndex],
        });
      }
    }
    expect(ended).toEqual([
      {
        type: "text_end",
        content: "hello",
        block: { type: "text", text: "hello", textSignature: "final-text" },
      },
      {
        type: "thinking_end",
        content: "reasoning",
        block: { type: "thinking", thinking: "reasoning", thinkingSignature: "final-thinking" },
      },
    ]);
  } finally {
    fixture.client.dispose();
  }
});

it.each([62_500, null])(
  "retains provider retry floor %s when a worker error becomes an assistant failure",
  async (retryAfterMs) => {
    const fixture = createAdapterFixture();
    fixture.start.mockResolvedValue({
      type: "error",
      reason: "provider-error",
      message: "429: rate_limit_exceeded",
      retryAfterMs,
    });
    try {
      const result = await fixture
        .stream({ modelRef, context: { messages: [] }, options: {} })
        .result();
      expect(result).toMatchObject({ stopReason: "error", retryAfterMs });
      expect(isWorkerTranscriptMessageFrameSafe(result)).toBe(true);
    } finally {
      fixture.client.dispose();
    }
  },
);

it.each([
  ["text", "end", { type: "text_end", contentIndex: 0 }],
  ["thinking", "delta", { type: "thinking_delta", contentIndex: 0, delta: "wrong block" }],
] as const)(
  "rejects %s %s when its content block has the wrong kind",
  async (kind, suffix, event) => {
    const fixture = createAdapterFixture(undefined, [
      { type: kind === "text" ? "thinking_start" : "text_start", contentIndex: 0 },
      event,
    ]);
    try {
      await expect(
        fixture.stream({ modelRef, context: { messages: [] }, options: {} }).result(),
      ).resolves.toMatchObject({
        stopReason: "error",
        errorMessage: `worker inference ${kind} ${suffix} has no active ${kind} block`,
      });
    } finally {
      fixture.client.dispose();
    }
  },
);

it("tolerates missing text and thinking blocks after a stream gap", async () => {
  const fixture = createAdapterFixture(
    undefined,
    [
      { type: "text_delta", contentIndex: 0, delta: "missing" },
      { type: "text_end", contentIndex: 0 },
      { type: "thinking_delta", contentIndex: 1, delta: "missing" },
      { type: "thinking_end", contentIndex: 1 },
    ],
    true,
  );
  try {
    const types = [];
    for await (const event of fixture.stream({
      modelRef,
      context: { messages: [] },
      options: {},
    })) {
      types.push(event.type);
    }
    expect(types).toEqual(["done"]);
  } finally {
    fixture.client.dispose();
  }
});

it("preserves large assistant text, signed thinking, and tool calls", async () => {
  const fixture = createAdapterFixture();
  const message: Extract<WorkerInferenceTerminalOutcome, { type: "done" }>["message"] = {
    role: "assistant",
    api: "openai-responses",
    ...modelRef,
    usage,
    timestamp: 1,
    stopReason: "toolUse",
    content: [
      { type: "text", text: "answer".repeat(15_000) },
      {
        type: "thinking",
        thinking: "reason".repeat(15_000),
        thinkingSignature: "s".repeat(80_000),
      },
      {
        type: "toolCall",
        id: "call_" + "x".repeat(453),
        name: "write",
        arguments: { content: "document".repeat(10_000) },
      },
    ],
  };
  fixture.start.mockResolvedValue({ type: "done", message });
  try {
    const result = await fixture
      .stream({ modelRef, context: { messages: [] }, options: {} })
      .result();
    expect(result).toEqual(message);
    expect(isWorkerTranscriptMessageFrameSafe(result)).toBe(true);
  } finally {
    fixture.client.dispose();
  }
});

it("preserves the provider failure, partial text, and usage after a large response", async () => {
  const fixture = createAdapterFixture();
  fixture.start.mockImplementation(async (request, handlers) => {
    const events: WorkerInferenceEventParams["event"][] = [
      { type: "text_start", contentIndex: 0 },
      { type: "text_delta", contentIndex: 0, delta: "x".repeat(WORKER_MESSAGE_MAX_TEXT_BYTES + 1) },
    ];
    events.forEach((event, index) => handlers?.onEvent?.({ ...request, seq: index + 1, event }));
    return { type: "error", reason: "provider-error", message: "429: rate limit exceeded", usage };
  });

  try {
    const result = await fixture
      .stream({ modelRef, context: { messages: [] }, options: {} })
      .result();
    expect(result).toMatchObject({
      stopReason: "error",
      errorMessage: "429: rate limit exceeded",
      usage,
      content: [{ type: "text", text: "x".repeat(WORKER_PROTOCOL_MAX_PAYLOAD_BYTES) }],
    });
    expect(isWorkerTranscriptMessageFrameSafe(result)).toBe(true);
  } finally {
    fixture.client.dispose();
  }
});

it("rejects an oversized successful reply without truncating it or losing its usage", async () => {
  const fixture = createAdapterFixture();
  const reply: Extract<WorkerInferenceTerminalOutcome, { type: "done" }>["message"] = {
    role: "assistant",
    content: [{ type: "text", text: "x".repeat(WORKER_MESSAGE_MAX_TEXT_BYTES + 1) }],
    api: "openai-responses",
    provider: modelRef.provider,
    model: modelRef.model,
    stopReason: "stop",
    usage,
    timestamp: 1,
  };
  fixture.start.mockResolvedValue({ type: "done", message: reply });

  try {
    const result = await fixture
      .stream({ modelRef, context: { messages: [] }, options: {} })
      .result();
    expect(result).toMatchObject({
      stopReason: "error",
      errorMessage: "Worker inference result exceeds the transcript message limit.",
      usage,
      content: [],
    });
    expect(isWorkerTranscriptMessageFrameSafe(result)).toBe(true);
    expect(reply.content).toEqual([
      { type: "text", text: "x".repeat(WORKER_MESSAGE_MAX_TEXT_BYTES + 1) },
    ]);
  } finally {
    fixture.client.dispose();
  }
});

it.each([false, true])(
  "bounds screenshot serialization work while preserving the fitted request (oversized: %s)",
  async (oversized) => {
    const messages = createWorkerImageHistory();
    for (const message of messages) {
      if (message.role === "assistant") {
        continue;
      }
      for (const part of message.content) {
        if (part.type === "image") {
          part.data = "A".repeat(oversized ? 8 * 1024 * 1024 : 8);
        }
      }
    }
    const context = { messages, systemPrompt: 'Inspect café 😀 with quotes " and a slash \\.' };
    const request = inferenceRequest(context);
    const originalBytes = inferenceFrameBytes(request);
    const fixture = createAdapterFixture();
    const stringify = JSON.stringify;
    let serializedBytes = 0;
    const frameMessageCounts: number[] = [];
    const serialization = vi.spyOn(JSON, "stringify").mockImplementation((value, ...args) => {
      const encoded = stringify(value, ...args);
      if (encoded !== undefined) {
        serializedBytes += Buffer.byteLength(encoded, "utf8");
      }
      if (isRecord(value) && value.method === "worker.inference.start") {
        frameMessageCounts.push(
          (value.params as WorkerInferenceStartParams).context.messages.length,
        );
      }
      return encoded;
    });
    try {
      await fixture.stream({ modelRef, context, options: {} }).result();
    } finally {
      serialization.mockRestore();
      fixture.client.dispose();
    }
    const [sent] = expectDefined(fixture.start.mock.calls[0], "inference start");
    expect(inferenceFrameBytes(sent)).toBeLessThanOrEqual(
      WORKER_PROTOCOL_MAX_INFERENCE_PAYLOAD_BYTES,
    );
    if (oversized) {
      // Several removals must not re-encode all stable screenshots for every candidate.
      expect(serializedBytes).toBeLessThan(originalBytes * 2);
    } else {
      expect(frameMessageCounts).toEqual([messages.length]);
    }
  },
);

it.each([true])(
  "fits observed screenshot history without changing durable messages (user image: %s)",
  async (userImage) => {
    const messages = createWorkerImageHistory(userImage);
    const originalContents = messages.map((message) => message.content);
    const current = messages.find(
      (message) => message.role === "toolResult" && message.toolCallId === "image-0",
    );
    const image = current?.content.find((part) => part.type === "image");
    if (image?.type !== "image") {
      throw new Error("Missing current computer image");
    }
    const computerContextEpoch = {
      value: 0,
      frameToolCallId: "image-0",
      frameImageIdentity: createHash("sha256")
        .update(JSON.stringify([image.mimeType, image.data]))
        .digest("hex"),
    };
    const fixture = createAdapterFixture(computerContextEpoch);
    try {
      await fixture.stream({ modelRef, context: { messages }, options: {} }).result();
      const request = fixture.start.mock.calls[0]?.[0];
      expect(request).toBeDefined();
      const bytes = Buffer.byteLength(
        JSON.stringify({
          type: "req",
          id: "00000000-0000-4000-8000-000000000000",
          method: "worker.inference.start",
          params: request,
        }),
        "utf8",
      );
      expect(bytes).toBeLessThanOrEqual(WORKER_PROTOCOL_MAX_INFERENCE_PAYLOAD_BYTES);
      expect(request?.context.messages).toHaveLength(messages.length);
      expect(request?.context.messages[2]).toEqual(current);
      expect(request?.context.messages.at(-1)).toEqual(messages.at(-1));
      for (const [index, message] of messages.entries()) {
        expect(message.content).toBe(originalContents[index]);
        if (message.role === "assistant") {
          expect(request?.context.messages[index]).toEqual(message);
        } else {
          for (const part of message.content.filter((block) => block.type === "text")) {
            expect(request?.context.messages[index]?.content).toContainEqual(part);
          }
        }
      }
      expect(computerContextEpoch.value).toBe(0);
    } finally {
      fixture.client.dispose();
    }
  },
);

it("invalidates computer coordinates when the final model context lacks their screenshot", async () => {
  const computerContextEpoch = {
    value: 0,
    frameToolCallId: "missing",
    frameImageIdentity: "missing",
  };
  const fixture = createAdapterFixture(computerContextEpoch);
  try {
    await fixture.stream({ modelRef, context: { messages: [] }, options: {} }).result();
    expect(computerContextEpoch.value).toBe(1);
    expect(computerContextEpoch).not.toHaveProperty("frameToolCallId");
  } finally {
    fixture.client.dispose();
  }
});

it("refuses oversized unprocessed images without discarding them", async () => {
  const content = createWorkerImageHistory().flatMap((message) =>
    message.role === "toolResult" ? message.content : [],
  );
  const context: WorkerInferenceContext = { messages: [{ role: "user", content, timestamp: 1 }] };
  const fixture = createAdapterFixture();
  try {
    const result = await fixture.stream({ modelRef, context, options: {} }).result();
    expect(result.stopReason).toBe("error");
    expect(result.errorMessage).toMatch(/(image|context).*(limit|budget)/i);
    expect(fixture.start).not.toHaveBeenCalled();
    expect(context.messages[0]?.content).toBe(content);
    expect(content.filter((part) => part.type === "image")).toHaveLength(7);
  } finally {
    fixture.client.dispose();
  }
});

it("preserves opaque replay and its image history when the mandatory replay cannot fit", async () => {
  const messages = createWorkerImageHistory();
  const owner = messages[1];
  if (owner?.role !== "assistant") {
    throw new Error("Missing replay owner");
  }
  owner.providerReplay = {
    v: 1,
    type: "openai-responses-compaction",
    data: "opaque-checkpoint",
    provider: "test",
    api: "openai-responses",
    model: "test-model",
  };
  const before = JSON.stringify(messages);
  const fixture = createAdapterFixture();
  try {
    const result = await fixture.stream({ modelRef, context: { messages }, options: {} }).result();
    expect(result.stopReason).toBe("error");
    expect(result.errorMessage).toContain(WORKER_PROVIDER_REPLAY_LOCAL_RETRY_MESSAGE);
    expect(fixture.start).not.toHaveBeenCalled();
    expect(JSON.stringify(messages)).toBe(before);
  } finally {
    fixture.client.dispose();
  }
});

it("delays worker tool argument previews while preserving exact terminal arguments", async () => {
  const initialContent = "a".repeat(128);
  const checkpointContent = "b".repeat(400);
  const deltas = [`{"content":"${initialContent}`, checkpointContent, `","terminal":"exact"}`];
  const terminalArguments = {
    content: initialContent + checkpointContent,
    terminal: "exact",
  };
  const start: WorkerInferenceProxyClient["start"] = async (request, handlers) => {
    const identity = {
      runEpoch: request.runEpoch,
      sessionId: request.sessionId,
      runId: request.runId,
      turnId: request.turnId,
    };
    const streamEvents: WorkerInferenceEventParams["event"][] = [
      { type: "toolcall_start", contentIndex: 0, id: "call-1", toolName: "write" },
      ...deltas.map((delta) => ({ type: "toolcall_delta" as const, contentIndex: 0, delta })),
      { type: "toolcall_end", contentIndex: 0 },
    ];
    for (const [index, event] of streamEvents.entries()) {
      handlers?.onEvent?.({ ...identity, seq: index + 1, event });
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
    }
    return {
      type: "done",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "call-1", name: "write", arguments: terminalArguments }],
        api: "openai-responses",
        provider: modelRef.provider,
        model: modelRef.model,
        stopReason: "toolUse",
        usage,
        timestamp: 1,
      },
    } satisfies WorkerInferenceTerminalOutcome;
  };
  const client = createClient();
  vi.spyOn(client, "start").mockImplementation(start);
  const streamFn = createWorkerInferenceStreamAdapter({
    client,
    sessionId: "session-1",
    runEpoch: 1,
    runId: "run-1",
    turnId: "turn-1",
    modelRef,
  });

  const stream = streamFn({ modelRef, context: { messages: [] }, options: {} });
  const argumentSnapshots: Array<Record<string, unknown>> = [];
  let endArguments: Record<string, unknown> | undefined;
  for await (const event of stream) {
    if (event.type === "toolcall_delta") {
      const content = event.partial.content[event.contentIndex];
      if (content?.type === "toolCall") {
        argumentSnapshots.push(structuredClone(content.arguments));
      }
    } else if (event.type === "toolcall_end") {
      endArguments = structuredClone(event.toolCall.arguments);
    }
  }

  const checkpointPreview = { content: initialContent + checkpointContent };
  expect(argumentSnapshots).toEqual([{}, checkpointPreview, checkpointPreview]);
  expect(endArguments).toEqual(terminalArguments);
  await expect(stream.result()).resolves.toMatchObject({
    content: [{ type: "toolCall", arguments: terminalArguments }],
  });
  client.dispose();
});
