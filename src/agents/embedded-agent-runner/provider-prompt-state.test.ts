import { deepStrictEqual } from "node:assert";
import { hash } from "node:crypto";
import { responsesPromptObserver } from "@openclaw/ai/internal/openai";
import * as cjk from "@openclaw/normalization-core/cjk-chars";
import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import {
  createAssistantMessageEventStream,
  type Context,
  type Model,
} from "openclaw/plugin-sdk/llm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { prepareModelRequestBody } from "../../../packages/ai/src/transports/model-request-body.js";
import { createDeferred } from "../../../test/helpers/promise.js";
import type { WorkerTaskPool } from "../../infra/worker-task-pool.js";
import type { Message } from "../../llm/types.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { freezeJsonSnapshot } from "../../shared/immutable-data.js";
import { createOperationalRunInstanceRef } from "../operational-run-instance.js";
import { createZeroUsageFixture } from "../test-helpers/usage-fixtures.js";
import { prepareProviderPrompt } from "./provider-prompt-serialization.js";
import {
  clearProviderPromptState,
  getProviderPromptState,
  markLastProviderPromptContextRejected,
  preparePromptCacheHistory,
  readSessionForkContext,
  captureSettledTurnRequest,
  type PromptPreparationResult,
  type PromptPreparationTask,
  type ProviderPromptState,
  wrapStreamFnWithProviderPromptState,
} from "./provider-prompt-state.js";
import { estimateProjectedRequestTokenPressure } from "./run/preemptive-compaction.js";
import { applySessionForkRequest } from "./session-fork-request.js";

vi.mock("@openclaw/normalization-core/cjk-chars", async (importOriginal) => {
  const actual = await importOriginal<typeof cjk>();
  return { ...actual, estimateStringTokenPressure: vi.fn(actual.estimateStringTokenPressure) };
});

const model = {
  id: "model-1",
  api: "openai-responses",
  provider: "openai",
  baseUrl: "https://api.openai.com/v1",
} as Model;
const context: Context = { systemPrompt: "system", messages: [], tools: [] };
let state: ProviderPromptState;
beforeEach(() => {
  state = {};
});

function observe(
  promptState: ProviderPromptState,
  streamFn: StreamFn,
  recordEvent?: Parameters<typeof wrapStreamFnWithProviderPromptState>[0]["recordEvent"],
  effectiveContextTokenBudget = 128_000,
) {
  return wrapStreamFnWithProviderPromptState({
    state: promptState,
    streamFn,
    recordEvent,
    effectiveContextTokenBudget,
  });
}

function endResultStream(
  stream: ReturnType<typeof createAssistantMessageEventStream>,
  stopReason: "error" | "stop",
  errorMessage = "context length exceeded",
) {
  stream.end({
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: { ...createZeroUsageFixture(), input: 1, output: 1, totalTokens: 2 },
    stopReason,
    ...(stopReason === "error" ? { errorMessage } : {}),
    timestamp: 1,
  });
}

function createResultStream(stopReason: "error" | "stop", errorMessage?: string) {
  const stream = createAssistantMessageEventStream();
  endResultStream(stream, stopReason, errorMessage);
  return stream;
}

describe("provider prompt state", () => {
  it.each([false, true])(
    "preserves projected token pressure when the worker fails=%s",
    async (workerFails) => {
      const profile = { ...model, imageTokenProfile: "openai-astra-patches" as const };
      const text = "tool result 0123456789 中".repeat(2048);
      const historical: Message = {
        role: "toolResult",
        toolName: "read",
        toolCallId: "call-read",
        content: [
          { type: "text", text },
          { type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAABLAAAALp" },
        ],
        isError: false,
        timestamp: 1,
      };
      freezeJsonSnapshot(historical);
      const current = { role: "user" as const, content: "before", timestamp: 2 };
      const legacyBlock = { type: "text" as const, text: "legacy text field".repeat(20) };
      Object.defineProperty(legacyBlock, "text", { enumerable: false });
      const legacy = freezeJsonSnapshot({
        role: "user" as const,
        timestamp: 3,
        content: [legacyBlock],
      });
      const toolText = "projected tool result 中".repeat(2048);
      const editedBlock = { type: "text" as const, text: "before edit" };
      const projectedTool = {
        ...historical,
        content: [{ type: "text" as const, text: toolText }, editedBlock],
      };
      const messages = [historical, current, legacy, projectedTool];
      const pool = resolveGlobalSingleton<
        WorkerTaskPool<PromptPreparationTask, PromptPreparationResult>
      >(Symbol.for("openclaw.providerPromptHashPool"), () => {
        throw new Error("Expected provider prompt state to initialize its worker pool");
      });
      const worker = vi.spyOn(pool, "run");
      if (workerFails) {
        worker.mockRejectedValueOnce(new Error("Fixture pressure worker failure"));
      }
      try {
        await preparePromptCacheHistory(messages, undefined, true);
        current.content = "after".repeat(20);
        editedBlock.text = "after edit".repeat(20);
        const expected = estimateProjectedRequestTokenPressure({
          context: {
            messages: [
              structuredClone(historical),
              { ...current },
              { ...legacy, content: [{ type: "text", text: legacyBlock.text }] },
              structuredClone(projectedTool),
            ],
          },
          model: profile,
        });
        vi.mocked(cjk.estimateStringTokenPressure).mockClear();
        expect(
          estimateProjectedRequestTokenPressure({ context: { messages }, model: profile }),
        ).toEqual(expected);
        expect(worker).toHaveBeenCalledTimes(1);
        const scanned = vi
          .mocked(cjk.estimateStringTokenPressure)
          .mock.calls.map(([input]) => input);
        expect(scanned.includes(text)).toBe(workerFails);
        expect(scanned.includes(toolText)).toBe(workerFails);
        expect(scanned).toContain(current.content);
        expect(scanned).toContain(legacyBlock.text);
        expect(scanned).toContain(editedBlock.text);
      } finally {
        worker.mockRestore();
      }
    },
  );

  it("retains active run state until its owned cleanup", () => {
    const runIds = Array.from({ length: 80 }, (_, index) => `active-run-${index}`);
    const first = getProviderPromptState(runIds[0]!);
    try {
      runIds.forEach((runId) => getProviderPromptState(runId));
      expect(getProviderPromptState(runIds[0]!)).toBe(first);
    } finally {
      runIds.forEach((runId) => clearProviderPromptState(runId));
    }
  });

  it("records only bounded private observer evidence", async () => {
    const marker = "PRIVATE-PROVIDER-PROMPT-MARKER";
    const recordEvent = vi.fn();
    const observation = {
      egress: "responses-sdk",
      payloadVariant: "initial",
      promptSource: "input.developer",
      expectedChars: marker.length,
      observedChars: marker.length,
      matchesAssembledPrompt: true,
    } as const;
    const wrapped = observe(
      state,
      async (_model, _context, options) => {
        if (!options) {
          throw new Error("missing stream options");
        }
        await options.onPayload?.({ input: marker }, model);
        responsesPromptObserver.get(options)?.(observation);
        return createResultStream("stop");
      },
      recordEvent,
    );

    await (await wrapped(model, { ...context, systemPrompt: marker })).result();

    expect(recordEvent).toHaveBeenCalledWith("provider.prompt.observed", observation);
    expect(JSON.stringify({ calls: recordEvent.mock.calls, state })).not.toContain(marker);
    expect(state.lastAttempt?.cachePrefix).toBeUndefined();
  });

  it("records recovery attempts and final response metadata without leaking them to the next call", async () => {
    const onResponse = vi.fn();
    let recover = true;
    const wrapped = observe(state, async (_model, _context, options) => {
      const encode = prepareModelRequestBody(options);
      for (const attempt of recover
        ? (["initial", "continuation-rejected"] as const)
        : (["initial"] as const)) {
        responsesPromptObserver.get(options!)?.({
          egress: "responses-sdk",
          payloadVariant: attempt,
          promptSource: "missing",
          expectedChars: 0,
          observedChars: 0,
          matchesAssembledPrompt: false,
        });
        await encode({ input: [], stream: true });
        await options?.onResponse?.(
          {
            status: attempt === "initial" ? 400 : 200,
            headers: { "x-request-id": attempt, "openai-processing-ms": "private-value" },
          },
          model,
        );
      }
      return createResultStream("stop");
    });
    await wrapped(model, { messages: [] }, { onResponse });
    expect(state.lastAttempt?.wire).toMatchObject({
      cacheKeyPresent: false,
      previousResponseIdPresent: false,
      attempts: 2,
      retried: true,
      egress: "responses-sdk",
      payloadVariant: "continuation-rejected",
      response: {
        status: 200,
        headers: { "x-request-id": hash("sha256", "continuation-rejected").slice(0, 16) },
      },
    });
    expect(state.lastAttempt?.wire?.response?.headers).not.toHaveProperty("openai-processing-ms");
    expect(onResponse).toHaveBeenCalledTimes(2);
    recover = false;
    await wrapped(model, { messages: [] });
    expect(state.lastAttempt?.wire).toMatchObject({
      attempts: 1,
      retried: false,
      payloadVariant: "initial",
    });
  });

  it("observes the final replacement body and blocks its rejected replay before network send", async () => {
    const userContext: Context = {
      ...context,
      messages: [{ role: "user", content: "hello", timestamp: 1 }],
    };
    const sentPayloads: unknown[] = [];
    const transport = vi.fn<StreamFn>(async (_model, _context, options) => {
      const rawPayload = { input: "raw", model: model.id };
      const replacement = await options?.onPayload?.(rawPayload, model);
      sentPayloads.push(replacement === undefined ? rawPayload : replacement);
      return createResultStream("error");
    });
    const finalPayload = { input: "final 🦞 日本語".repeat(3_000), model: model.id };
    const wrapped = observe(state, transport);

    await (await wrapped(model, userContext, { onPayload: () => finalPayload })).result();
    markLastProviderPromptContextRejected(state);

    const changedPayload = { input: "changed", model: model.id };
    await (await wrapped(model, userContext, { onPayload: () => changedPayload })).result();

    await expect(
      wrapped(model, userContext, {
        onPayload: () => ({ ...finalPayload }),
      }),
    ).rejects.toThrow("byte-identical provider payload");
    expect(transport).toHaveBeenCalledTimes(3);
    expect(sentPayloads).toEqual([finalPayload, changedPayload]);
    expect(JSON.stringify(state)).not.toContain("final");
  });

  it.each([
    {
      name: "ordinary nested payload",
      payload: { messages: [{ text: "earlier 🦞" }, { text: "tail" }], model: "model-1" },
      canonical: '{"messages":[{"text":"earlier 🦞"},{"text":"tail"}],"model":"model-1"}',
    },
    {
      name: "non-enumerable array element with metadata",
      payload: Object.defineProperty(Object.assign(["earlier"], { metadata: "fixture" }), "0", {
        enumerable: false,
      }),
      canonical: '["earlier"]',
    },
    {
      name: "array with a trailing hole",
      payload: Object.assign(["earlier"], { length: 2 }),
      canonical: '["earlier",undefined]',
    },
    {
      name: "sparse array rejected before inspecting a custom child",
      payload: Object.assign(
        [
          Object.create(
            new Proxy(
              {},
              {
                has() {
                  throw new Error("custom prototype must not be inspected");
                },
              },
            ),
          ),
        ],
        { length: 2 },
      ),
      canonical: "[{},undefined]",
    },
    {
      name: "accessor after ordinary prompt data",
      payload: {
        input: "earlier".repeat(1_000),
        get tail() {
          return "getter value";
        },
      },
      canonical: `{"input":"${"earlier".repeat(1_000)}","tail":"getter value"}`,
    },
    {
      name: "custom hook callback",
      payload: { input: "hello", callback: () => undefined },
      canonical: '{"callback":null,"input":"hello"}',
    },
    {
      name: "custom error name",
      payload: Object.assign(new Error("fixture"), {
        name: "FixtureError",
        stack: "fixture-stack",
      }),
      canonical: '{"message":"fixture","name":"FixtureError","stack":"fixture-stack"}',
    },
  ])("preserves canonical identity for $name", async ({ payload, canonical }) => {
    const wrapped = observe(state, async (_model, _context, options) => {
      await options?.onPayload?.(payload, model);
      return createResultStream("error");
    });
    await wrapped(model, { messages: [] });
    expect(markLastProviderPromptContextRejected(state)).toMatchObject({
      digest: hash("sha256", canonical),
      byteWeight: Buffer.byteLength(canonical),
    });
    await expect(wrapped(model, { messages: [] })).rejects.toThrow(
      "byte-identical provider payload",
    );
  });

  it("admits a large prompt without allocating key-entry iterators", async () => {
    const payload = {
      messages: Array.from({ length: 512 }, () => ({ text: "x".repeat(2048) })),
    };
    const prepared = prepareProviderPrompt({ payload, encode: false });
    const entries = vi.spyOn(Array.prototype, "entries");
    const pool = resolveGlobalSingleton<
      WorkerTaskPool<PromptPreparationTask, PromptPreparationResult>
    >(Symbol.for("openclaw.providerPromptHashPool"), () => {
      throw new Error("Expected provider prompt state to initialize its worker pool");
    });
    const worker = vi.spyOn(pool, "run").mockResolvedValueOnce({
      kind: "provider",
      prompt: prepared,
    });
    const wrapped = observe(state, async (_model, _context, options) => {
      await options?.onPayload?.(payload, model);
      return createResultStream("stop");
    });
    try {
      await wrapped(model, context);
      expect(worker).toHaveBeenCalledExactlyOnceWith(expect.any(Function), {
        inputBytes: 2_153_412,
        signal: undefined,
      });
      expect(state.lastAttempt?.digest).toBe(prepared.digest);
      expect(entries).not.toHaveBeenCalled();
    } finally {
      worker.mockRestore();
      entries.mockRestore();
    }
  });

  it("does not compare rejected payloads across effective context scopes", async () => {
    const payload = { input: "same", model: model.id };
    const transport = vi.fn<StreamFn>(async (_model, _context, options) => {
      await options?.onPayload?.(payload, model);
      return createResultStream("error");
    });
    await (await observe(state, transport, undefined, 64_000)(model, context)).result();
    markLastProviderPromptContextRejected(state);

    await (await observe(state, transport)(model, context)).result();

    expect(transport).toHaveBeenCalledTimes(2);
  });

  it("keeps a rejected primary identity across successful auxiliary attempts", async () => {
    const rejectedPayload = { input: "rejected", model: model.id };
    const successfulPayload = { input: "successful", model: model.id };
    const payloads = [rejectedPayload, successfulPayload, { ...rejectedPayload }];
    const stopReasons: Array<"error" | "stop"> = ["error", "stop"];
    const transport = vi.fn<StreamFn>(async (_model, _context, options) => {
      const payload = payloads.shift();
      await options?.onPayload?.(payload, model);
      return createResultStream(stopReasons.shift() ?? "error");
    });
    const wrapped = observe(state, transport);

    await (await wrapped(model, context)).result();
    markLastProviderPromptContextRejected(state);
    await (await wrapped(model, context)).result();

    await expect(wrapped(model, context)).rejects.toThrow("byte-identical provider payload");
    expect(transport).toHaveBeenCalledTimes(3);
  });

  it("does not invent an identity for a custom transport without onPayload", async () => {
    const observed = observe(state, async (_model, _context, options) => {
      await options?.onPayload?.({ input: "observed" }, model);
      return createResultStream("error");
    });
    await (await observed(model, context)).result();
    expect(state.lastAttempt).toBeDefined();

    const stream = createResultStream("error", "connection dropped after dispatch");
    const wrapped = observe(state, () => stream);

    await (await wrapped(model, context)).result();

    expect(state.lastAttempt).toBeUndefined();
    expect(markLastProviderPromptContextRejected(state)).toBeUndefined();
  });

  it("records identity after an asynchronous payload hook finishes", async () => {
    const stream = createAssistantMessageEventStream();
    const { promise: payloadHookGate, resolve: releasePayloadHook } = createDeferred();
    let observedPayloadHook: Promise<unknown> | undefined;
    const transport = vi.fn<StreamFn>((_model, _context, options) => {
      observedPayloadHook = options?.onPayload?.({ input: "hello" }, model) as Promise<unknown>;
      return stream;
    });
    const wrapped = observe(state, transport);

    const result = await wrapped(model, context, {
      onPayload: async (payload) => {
        await payloadHookGate;
        return payload;
      },
    });
    expect(state.lastAttempt).toBeUndefined();

    releasePayloadHook?.();
    await observedPayloadHook;
    expect(state.lastAttempt).toBeDefined();

    endResultStream(stream, "stop");
    await result.result();
  });
});

describe("final model request gate", () => {
  it.for([false, true])(
    "keeps the replayable prefix before in-place policy edits (encoded=%s)",
    async (encoded, { onTestFinished }) => {
      const runId = "in-place-gate-" + encoded;
      const settledScope = {
        instance: createOperationalRunInstanceRef(runId),
        turnSignal: new AbortController().signal,
        config: { tools: { web: { search: { enabled: true } } } },
        authProfileId: "profile-a",
      };
      onTestFinished(() => clearProviderPromptState(runId));
      const handle = new AbortController().signal;
      const item = () => ({ role: "user", content: ["original"] });
      const prepared = { instructions: "stable", input: [item()], config: { handle } };
      let sent: unknown;
      const observed = getProviderPromptState(runId);
      const wrapped = wrapStreamFnWithProviderPromptState({
        state: observed,
        settledScope,
        effectiveContextTokenBudget: 128000,
        transformPayload: async (payload) => {
          deepStrictEqual(payload, prepared);
          expect(payload.config.handle).toBe(handle);
          payload.input[0]!.content.push("policy");
          return payload;
        },
        streamFn: async (_model, _context, options) => {
          const encode = encoded ? prepareModelRequestBody(options) : undefined;
          const body = await options?.onPayload?.(prepared, model);
          sent = encode ? JSON.parse(new TextDecoder().decode((await encode(body)).body)) : body;
          return createResultStream("stop");
        },
      });
      await wrapped(model, context, {});
      expect(sent).toMatchObject({ input: [{ content: ["original", "policy"] }] });
      const live = readSessionForkContext({
        modelId: "selected-alias",
        model,
        runId,
        promptCacheKey: "parent",
      });
      expect(live).toMatchObject({
        modelId: "selected-alias",
        model: { id: model.id },
        promptCacheKey: "parent",
      });
      const saved = live.preparedRequest?.body;
      expect(saved?.input).toEqual([item()]);
      const captured = captureSettledTurnRequest({ model, runId }, settledScope);
      expect(captured?.(model)).toBe(saved);
      expect(captured?.({ ...model, wireModelId: "other-target" })).toBeUndefined();
      expect(captured?.({ ...model, baseUrl: "https://other.example" })).toBeUndefined();
      for (const change of [
        { instance: createOperationalRunInstanceRef(runId) },
        { turnSignal: new AbortController().signal },
        { config: { tools: { deny: ["web_search"] } } },
        { authProfileId: "profile-b" },
      ]) {
        expect(
          captureSettledTurnRequest({ model, runId }, { ...settledScope, ...change }),
        ).toBeUndefined();
      }
      const child = {
        instructions: "fresh",
        input: [item(), { role: "user", content: ["follow up"] }],
      };
      applySessionForkRequest(
        child,
        { preparedRequest: saved, ownOutputLimit: false },
        { api: model.api, allowedTools: [] },
      );
      expect(child.instructions).toBe("stable");
      expect(child.input).toEqual([item(), { role: "user", content: ["follow up"] }]);
      expect(prepared.input).toEqual([item()]);
    },
  );

  it.for([false, true])(
    "does not offer a refused request to a fork (encoded=%s)",
    async (encoded, { onTestFinished }) => {
      const runId = "refused-gate-" + encoded;
      onTestFinished(() => clearProviderPromptState(runId));
      const observed = getProviderPromptState(runId);
      const lookup = () =>
        readSessionForkContext({ modelId: model.id, model, runId }).preparedRequest;
      let refuse = false;
      const wrapped = wrapStreamFnWithProviderPromptState({
        state: observed,
        effectiveContextTokenBudget: 128000,
        transformPayload: async (payload) => {
          if (refuse) {
            throw new Error("policy refused");
          }
          return payload;
        },
        streamFn: async (_model, _context, options) => {
          const encode = encoded ? prepareModelRequestBody(options) : undefined;
          const prepared = await options?.onPayload?.(
            { input: [refuse ? "second" : "first"] },
            model,
          );
          if (encode) {
            await encode(prepared);
          }
          return createResultStream("stop");
        },
      });
      await wrapped(model, context, {});
      expect(lookup()?.body.input).toEqual(["first"]);
      markLastProviderPromptContextRejected(observed);
      expect(lookup()).toBeUndefined();
      refuse = true;
      await expect(wrapped(model, context, {})).rejects.toThrow("policy refused");
      expect(lookup()).toBeUndefined();
      expect(
        captureSettledTurnRequest(
          { model, runId },
          { instance: createOperationalRunInstanceRef(runId) },
        ),
      ).toBeUndefined();
    },
  );

  it.each([false, true])(
    "awaits one gate after provider transforms (encoded=%s)",
    async (encoded) => {
      const order: string[] = [];
      let sent: unknown;
      const transformPayload = vi.fn(async (payload, _model, receivedContext) => {
        expect(receivedContext).toBe(context);
        order.push("gate");
        expect(payload.input).toEqual(["provider addition"]);
        return { ...payload, input: ["withheld"] };
      });
      const wrapped = wrapStreamFnWithProviderPromptState({
        state,
        effectiveContextTokenBudget: 128000,
        transformPayload,
        streamFn: async (_model, _context, options) => {
          const encode = encoded ? prepareModelRequestBody(options) : undefined;
          const prepared = await options?.onPayload?.({ input: ["raw"] }, model);
          sent = encode
            ? JSON.parse(new TextDecoder().decode((await encode(prepared)).body))
            : prepared;
          order.push("send");
          return createResultStream("stop");
        },
      });
      await wrapped(model, context, {
        onPayload: async () => {
          order.push("provider");
          return { input: ["provider addition"] };
        },
      });
      expect(order).toEqual(["provider", "gate", "send"]);
      expect(transformPayload).toHaveBeenCalledTimes(1);
      expect(sent).toEqual({ input: ["withheld"] });
      expect(state.lastAttempt?.digest).toBe(
        prepareProviderPrompt({ payload: sent, encode: encoded }).digest,
      );
    },
  );

  it("gates encode-only retries and stops an aborted request after the gate", async () => {
    const controller = new AbortController();
    const gate = vi.fn(async (payload) => payload);
    const wrapped = wrapStreamFnWithProviderPromptState({
      state,
      effectiveContextTokenBudget: 128000,
      transformPayload: gate,
      streamFn: async (_model, _context, options) => {
        const encode = prepareModelRequestBody(options);
        await encode({ input: ["first"] });
        await encode({ input: ["retry"] });
        controller.abort();
        await encode({ input: ["aborted"] });
        throw new Error("must not send");
      },
    });
    await expect(wrapped(model, context, { signal: controller.signal })).rejects.toThrow();
    expect(gate).toHaveBeenCalledTimes(3);
  });
});
