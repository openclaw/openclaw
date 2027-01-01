import { deepStrictEqual } from "node:assert";
import { hash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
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
import { resolveRuntimeProcessEntrypointUrl } from "../../infra/runtime-process-url.js";
import { SESSION_READ_CAPACITY_WAIT_MS } from "../../infra/worker-task-capacity-wait.js";
import {
  DEFAULT_WORKER_PENDING_BYTES,
  getWorkerComputeCapacity,
} from "../../infra/worker-task-capacity.js";
import { WorkerTaskError, WorkerTaskPool } from "../../infra/worker-task-pool.js";
import type { Message } from "../../llm/types.js";
import { runWithJobBudget } from "../../shared/abort-deadline-budget.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { freezeJsonSnapshot } from "../../shared/immutable-data.js";
import { createZeroUsageFixture } from "../test-helpers/usage-fixtures.js";
import { log } from "./logger.js";
import { fingerprintMessage, messageFingerprints } from "./prompt-cache-history.js";
import { prepareProviderPrompt } from "./provider-prompt-serialization.js";
import {
  activeFirstEventWatchdog,
  beginThinkingAttempt,
  checkpointSummaryRequest,
  clearProviderPromptState,
  getProviderPromptState,
  markLastProviderPromptContextRejected,
  markRejectedThinkingRequest,
  preparePromptCacheHistory as preparePromptCacheHistoryCore,
  readSessionForkContext,
  readSettledTurnRequest,
  type PromptPreparationResult,
  type PromptPreparationTask,
  type ProviderPromptState,
  wrapStreamFnWithProviderPromptState,
} from "./provider-prompt-state.js";
import { optionalHistoryCapacityWaitMs } from "./run/attempt-prompt-submit.js";
import { streamWithIdleTimeout } from "./run/llm-idle-timeout.js";
import { estimateProjectedRequestTokenPressure } from "./run/preemptive-compaction.js";
import { applySessionForkRequest } from "./session-fork-request.js";

vi.mock("@openclaw/normalization-core/cjk-chars", async (importOriginal) => {
  const actual = await importOriginal<typeof cjk>();
  return { ...actual, estimateStringTokenPressure: vi.fn(actual.estimateStringTokenPressure) };
});

vi.mock("./provider-prompt-serialization.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./provider-prompt-serialization.js")>();
  return { ...actual, prepareProviderPrompt: vi.fn(actual.prepareProviderPrompt) };
});

vi.mock("./prompt-cache-history.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./prompt-cache-history.js")>();
  return { ...actual, fingerprintMessage: vi.fn(actual.fingerprintMessage) };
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
  getRunAbortDeadlineAtMs?: () => number | undefined,
  getRunAbortRemainingMs?: () => number | undefined,
  getEnclosingRemainingMs?: () => number | undefined,
) {
  return wrapStreamFnWithProviderPromptState({
    state: promptState,
    streamFn,
    recordEvent,
    effectiveContextTokenBudget,
    ...(getRunAbortRemainingMs ? { getRunAbortRemainingMs } : {}),
    ...(getEnclosingRemainingMs ? { getEnclosingRemainingMs } : {}),
  });
}

function preparePromptCacheHistory(
  messages: readonly Message[],
  signal?: AbortSignal,
  preparePressure = false,
  turnDeadlineAtMs?: number,
  grantedCapacityWaitMs?: number,
) {
  const allowanceMs =
    checkpointSummaryRequest.getStore() === true
      ? 0
      : (grantedCapacityWaitMs ??
        (turnDeadlineAtMs === undefined || turnDeadlineAtMs - Date.now() >= 20_000
          ? SESSION_READ_CAPACITY_WAIT_MS
          : 0));
  const capacityWaitDeadlineAtMs = allowanceMs > 0 ? performance.now() + allowanceMs : 0;
  return preparePromptCacheHistoryCore(messages, signal, preparePressure, capacityWaitDeadlineAtMs);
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
      expect(worker.mock.calls[0]?.[1]?.timeoutMs).toBeUndefined();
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

  it.each([
    ["identical body", {}, true],
    ["new switch", { enable_thinking: false }, false],
    ["new budget", { thinking: { budget_tokens: 256 } }, false],
    ["tool change", { tools: [{ type: "web_search" }] }, false],
    ["explicit none", { reasoning: { effort: "none" } }, false],
    ["explicit off", { reasoning_effort: "off" }, false],
  ] as const)("checks the finalized reasoning retry for %s", async (_label, patch, duplicate) => {
    const runId = crypto.randomUUID();
    const active = getProviderPromptState(runId);
    const send = vi.fn();
    const attempts = new Set<"high" | "low" | "medium">();
    const request = (thinkLevel: "low" | "high" | "medium", final: object, route = model) => {
      beginThinkingAttempt(runId, attempts, thinkLevel);
      return wrapStreamFnWithProviderPromptState({
        state: active,
        effectiveContextTokenBudget: 128_000,
        streamFn: async (target, _context, options) => {
          const encode = prepareModelRequestBody(options, () => final);
          const raw = { reasoning_effort: thinkLevel };
          await options?.onPayload?.(raw, target);
          await encode(raw);
          send();
        },
      })(route, context);
    };
    const reject = (level: "low" | "medium" = "low") =>
      markRejectedThinkingRequest({
        runId,
        route: attempts,
        responseApi: model.api,
        level,
        message: "Unsupported reasoning effort",
      });
    try {
      await request("high", {});
      reject();
      const retry = request("low", patch);
      if (duplicate) {
        await expect(retry).rejects.toThrow("Unsupported reasoning effort");
        reject("medium");
        await expect(request("medium", patch)).rejects.toThrow("Unsupported reasoning effort");
        reject();
        await request("low", { reasoning_effort: "low" });
      } else {
        await retry;
      }
      expect(send).toHaveBeenCalledTimes(2);
      // An independent call at the same level has no pending rejection.
      await request("low", {});
      reject("medium");
      await request("medium", {}, { ...model, baseUrl: "https://second.example.test" });
      expect(send).toHaveBeenCalledTimes(4);
    } finally {
      clearProviderPromptState(runId);
    }
  });

  it.each([200, 400])(
    "uses the chat response (%i) for prompt failures even after a summary",
    async (status) => {
      const runId = crypto.randomUUID();
      const active = getProviderPromptState(runId);
      const route = new Set<"high" | "low" | "medium">();
      const send = vi.fn();
      const request = (code: number, body: string) =>
        wrapStreamFnWithProviderPromptState({
          state: active,
          effectiveContextTokenBudget: 128_000,
          streamFn: async (target, _context, options) => {
            const encode = prepareModelRequestBody(options);
            const payload = { input: body };
            await options?.onPayload?.(payload, target);
            await encode(payload);
            send();
            await options?.onResponse?.({ status: code, headers: {} }, target);
          },
        })(model, context);
      const reject = (level: "low" | "medium" = "low") =>
        markRejectedThinkingRequest({
          runId,
          route,
          level,
          message: "Unsupported reasoning effort",
        });
      try {
        beginThinkingAttempt(runId, route, "high");
        await request(status, "chat");
        await checkpointSummaryRequest.run(true, () =>
          request(status === 400 ? 200 : 400, "summary"),
        );
        reject();
        beginThinkingAttempt(runId, route, "low");
        if (status === 400) {
          await expect(request(200, "chat")).rejects.toThrow("Unsupported reasoning effort");
          reject("medium");
          beginThinkingAttempt(runId, route, "medium");
          await expect(request(200, "chat")).rejects.toThrow("Unsupported reasoning effort");
        } else {
          await request(200, "chat");
        }
        expect(send).toHaveBeenCalledTimes(status === 400 ? 2 : 3);
        beginThinkingAttempt(runId, route, "high");
        reject();
        beginThinkingAttempt(runId, route, "low");
        await request(200, "chat");
        expect(send).toHaveBeenCalledTimes(status === 400 ? 3 : 4);
      } finally {
        clearProviderPromptState(runId);
      }
    },
  );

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
      onTestFinished(() => clearProviderPromptState(runId));
      const handle = new AbortController().signal;
      const item = () => ({ role: "user", content: ["original"] });
      const prepared = { instructions: "stable", input: [item()], config: { handle } };
      let sent: unknown;
      const observed = getProviderPromptState(runId);
      const wrapped = wrapStreamFnWithProviderPromptState({
        state: observed,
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
      expect(readSettledTurnRequest({ model, runId })).toBe(saved);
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
      expect(readSettledTurnRequest({ model, runId })).toBeUndefined();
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

  it("passes the wire-adapted model to finalizePayload and settled-turn checks", async ({
    onTestFinished,
  }) => {
    const runId = "adapted-wire-api";
    onTestFinished(() => clearProviderPromptState(runId));
    const observed = getProviderPromptState(runId);
    const catalogModel = {
      ...model,
      provider: "lmstudio",
      api: "openai-completions" as const,
    };
    const wireModel = {
      ...catalogModel,
      api: "anthropic-messages" as const,
    };
    const parentBody = {
      model: catalogModel.id,
      messages: [{ role: "user", content: "Question" }],
      tools: [{ name: "exec", input_schema: { type: "object" } }],
    };
    let finalizedBody: Record<string, unknown> | undefined;
    const parentWrapped = wrapStreamFnWithProviderPromptState({
      state: observed,
      effectiveContextTokenBudget: 128000,
      streamFn: async (_model, _context, options) => {
        await options?.onPayload?.(structuredClone(parentBody), wireModel);
        return createResultStream("stop");
      },
    });
    await parentWrapped(catalogModel, context, {});
    expect(readSettledTurnRequest({ model: catalogModel, runId })).toEqual(parentBody);

    const saved = readSessionForkContext({
      modelId: catalogModel.id,
      model: catalogModel,
      runId,
    }).preparedRequest;
    expect(saved?.model.api).toBe("anthropic-messages");

    const forkWrapped = wrapStreamFnWithProviderPromptState({
      state: {},
      effectiveContextTokenBudget: 128000,
      finalizePayload: (payload, payloadModel) =>
        applySessionForkRequest(
          payload,
          {
            preparedRequest: saved?.body,
            preparedRequestApi: saved?.model.api,
            ownOutputLimit: false,
          },
          { api: payloadModel.api, allowedTools: [] },
        ),
      streamFn: async (_model, _context, options) => {
        const payload = {
          model: catalogModel.id,
          messages: [
            { role: "user", content: "Question" },
            { role: "user", content: "Review" },
          ],
          tools: [{ name: "exec", input_schema: { type: "object" } }],
        };
        finalizedBody = (await options?.onPayload?.(payload, wireModel)) as
          | Record<string, unknown>
          | undefined;
        return createResultStream("stop");
      },
    });
    await forkWrapped(catalogModel, context, {});
    expect(finalizedBody?.tool_choice).toEqual({ type: "none" });

    const reversedRunId = "adapted-wire-api-reversed";
    onTestFinished(() => clearProviderPromptState(reversedRunId));
    const reversedCatalog = { ...model, provider: "lmstudio", api: "anthropic-messages" as const };
    const reversedWire = { ...reversedCatalog, api: "openai-completions" as const };
    const reversedWrapped = wrapStreamFnWithProviderPromptState({
      state: getProviderPromptState(reversedRunId),
      effectiveContextTokenBudget: 128000,
      streamFn: async (_model, _context, options) => {
        await options?.onPayload?.(
          { messages: [{ role: "user", content: "Structured" }] },
          reversedWire,
        );
        return createResultStream("stop");
      },
    });
    await reversedWrapped(reversedCatalog, context, {});
    expect(
      readSettledTurnRequest({ model: reversedCatalog, runId: reversedRunId }),
    ).toBeUndefined();
  });
});

describe("provider prompt worker capacity handling", () => {
  beforeEach(() => {
    vi.mocked(prepareProviderPrompt).mockClear();
    vi.mocked(fingerprintMessage).mockClear();
  });

  function promptPool() {
    return resolveGlobalSingleton<WorkerTaskPool<PromptPreparationTask, PromptPreparationResult>>(
      Symbol.for("openclaw.providerPromptHashPool"),
      () => {
        throw new Error("Expected provider prompt state to initialize its worker pool");
      },
    );
  }

  function submitProviderPrompt(
    payload: unknown,
    opts?: {
      signal?: AbortSignal;
      firstEventTimeoutMs?: number;
      getRunAbortDeadlineAtMs?: () => number | undefined;
      getRunAbortRemainingMs?: () => number | undefined;
      getEnclosingRemainingMs?: () => number | undefined;
      capacityWaitMs?: number;
    },
  ) {
    const wrapped = observe(
      state,
      async (_model, _context, options) => {
        await options?.onPayload?.(payload, model);
        return createResultStream("stop");
      },
      undefined,
      undefined,
      opts?.getRunAbortDeadlineAtMs,
      opts?.getRunAbortRemainingMs ??
        (opts?.getRunAbortDeadlineAtMs
          ? () => Math.max(0, (opts.getRunAbortDeadlineAtMs?.() ?? 0) - Date.now())
          : undefined),
      opts?.getEnclosingRemainingMs,
    );
    const turnDeadlineAtMs = opts?.getRunAbortDeadlineAtMs?.();
    const capacityWaitMs =
      opts?.capacityWaitMs ??
      (checkpointSummaryRequest.getStore() === true
        ? 0
        : (opts?.firstEventTimeoutMs === undefined || opts.firstEventTimeoutMs >= 20_000) &&
            (turnDeadlineAtMs === undefined || turnDeadlineAtMs - Date.now() >= 20_000)
          ? SESSION_READ_CAPACITY_WAIT_MS
          : 0);
    let firstEventDeadlineAtMs =
      opts?.firstEventTimeoutMs === undefined ? undefined : Date.now() + opts.firstEventTimeoutMs;
    let refundedCapacityWaitMs = 0;
    return activeFirstEventWatchdog.run(
      {
        get deadlineAtMs() {
          return firstEventDeadlineAtMs;
        },
        get remainingMs() {
          return firstEventDeadlineAtMs === undefined
            ? undefined
            : Math.max(0, firstEventDeadlineAtMs - Date.now());
        },
        capacityWaitMs,
        get remainingCapacityWaitMs() {
          return Math.max(0, capacityWaitMs - refundedCapacityWaitMs);
        },
        deferDeadlineBy(ms) {
          refundedCapacityWaitMs += ms;
          if (firstEventDeadlineAtMs !== undefined) {
            firstEventDeadlineAtMs += ms;
          }
        },
      },
      () =>
        wrapped(model, context, {
          ...(opts?.signal ? { signal: opts.signal } : {}),
          ...(opts?.firstEventTimeoutMs !== undefined
            ? { firstEventTimeoutMs: opts.firstEventTimeoutMs }
            : {}),
        } as Parameters<StreamFn>[2]),
    );
  }

  function overloadedError(
    capacityAvailable?: Promise<void>,
    recheckCapacity?: () => { message: string; capacityAvailable: Promise<void> } | undefined,
  ) {
    return new WorkerTaskError("worker task capacity reached [pool pending bytes]", "overloaded", {
      capacityAvailable,
      recheckCapacity,
    });
  }

  it("waits for provider capacity recovery and resubmits to the worker instead of falling back", async () => {
    const payload = { input: "provider capacity recovery 🦞".repeat(512), model: model.id };
    const expected = prepareProviderPrompt({ payload, encode: false });
    vi.mocked(prepareProviderPrompt).mockClear();
    const capacity = createDeferred();
    const worker = vi
      .spyOn(promptPool(), "run")
      .mockRejectedValueOnce(overloadedError(capacity.promise))
      .mockResolvedValueOnce({ kind: "provider", prompt: expected });

    try {
      const pending = submitProviderPrompt(payload, { firstEventTimeoutMs: 30_000 });
      const settled = Promise.allSettled([pending]);
      await delay(20);

      expect(worker).toHaveBeenCalledTimes(1);
      expect(vi.mocked(prepareProviderPrompt)).not.toHaveBeenCalled();

      capacity.resolve();
      await pending;

      expect(worker).toHaveBeenCalledTimes(2);
      const retriedInput = worker.mock.calls[1]?.[0];
      expect(typeof retriedInput).toBe("function");
      if (typeof retriedInput === "function") {
        expect(retriedInput()).toEqual({ payload, encode: false });
      }
      expect(vi.mocked(prepareProviderPrompt)).not.toHaveBeenCalled();
      expect(state.lastAttempt?.digest).toBe(expected.digest);
      await settled;
    } finally {
      capacity.resolve();
      worker.mockRestore();
    }
  });

  it("falls back locally for the provider after 2000ms when capacity never recovers", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const payload = { input: "provider timeout fallback", model: model.id };
    const capacity = createDeferred();
    const worker = vi
      .spyOn(promptPool(), "run")
      .mockRejectedValue(overloadedError(capacity.promise));

    try {
      const startedAt = performance.now();
      const pending = submitProviderPrompt(payload, { firstEventTimeoutMs: 30_000 });
      const settled = Promise.allSettled([pending]);

      await vi.advanceTimersByTimeAsync(1_999);
      expect(vi.mocked(prepareProviderPrompt)).not.toHaveBeenCalled();
      expect(worker).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1);
      await pending;

      expect(performance.now() - startedAt).toBe(2_000);
      expect(vi.mocked(prepareProviderPrompt)).toHaveBeenCalledTimes(1);
      expect(worker).toHaveBeenCalledTimes(1);
      expect(state.lastAttempt?.digest).toBe(
        vi.mocked(prepareProviderPrompt).mock.results[0]?.value.digest,
      );
      await settled;
    } finally {
      capacity.resolve();
      worker.mockRestore();
      vi.useRealTimers();
    }
  });

  it("bypasses optional provider capacity waiting under a short first-event watchdog", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const payload = { input: "short first-event window", model: model.id };
    const capacity = createDeferred();
    const controller = new AbortController();
    const watchdogReason = new Error("LLM idle timeout (1s): no response from model");
    const worker = vi
      .spyOn(promptPool(), "run")
      .mockRejectedValue(overloadedError(capacity.promise));

    try {
      const startedAt = performance.now();
      const watchdog = setTimeout(() => controller.abort(watchdogReason), 1_000);
      let done = false;
      const pending = submitProviderPrompt(payload, {
        signal: controller.signal,
        firstEventTimeoutMs: 1_000,
      }).then(() => {
        done = true;
      });
      const settled = Promise.allSettled([pending]);
      await vi.advanceTimersByTimeAsync(0);

      expect(done).toBe(true);
      expect(performance.now() - startedAt).toBe(0);
      expect(controller.signal.aborted).toBe(false);
      expect(worker).toHaveBeenCalledTimes(1);
      expect(worker.mock.calls[0]?.[1]?.timeoutMs).toBeUndefined();
      expect(vi.mocked(prepareProviderPrompt)).toHaveBeenCalledTimes(1);
      expect(state.lastAttempt?.digest).toBe(
        vi.mocked(prepareProviderPrompt).mock.results[0]?.value.digest,
      );
      clearTimeout(watchdog);
      await settled;
    } finally {
      await vi.advanceTimersByTimeAsync(2_000);
      capacity.resolve();
      worker.mockRestore();
      vi.useRealTimers();
    }
  });

  it("admits provider work without waiting when the first-event window cannot afford a dispatch reserve", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const payload = { input: "tiny first-event window", model: model.id };
    const capacity = createDeferred();
    const worker = vi
      .spyOn(promptPool(), "run")
      .mockRejectedValue(overloadedError(capacity.promise));

    try {
      const startedAt = performance.now();
      const pending = submitProviderPrompt(payload, { firstEventTimeoutMs: 100 });
      await vi.advanceTimersByTimeAsync(0);
      await pending;

      expect(performance.now() - startedAt).toBe(0);
      expect(worker).toHaveBeenCalledTimes(1);
      expect(worker.mock.calls[0]?.[1]?.timeoutMs).toBeUndefined();
      expect(vi.mocked(prepareProviderPrompt)).toHaveBeenCalledTimes(1);
    } finally {
      capacity.resolve();
      worker.mockRestore();
      vi.useRealTimers();
    }
  });

  it("bypasses optional provider capacity waiting when the turn deadline is too short for the wait window", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"] });
    const payload = { input: "short turn deadline provider", model: model.id };
    const capacity = createDeferred();
    const worker = vi
      .spyOn(promptPool(), "run")
      .mockRejectedValue(overloadedError(capacity.promise));

    try {
      const startedAt = performance.now();
      const turnDeadlineAtMs = Date.now() + 1_000;
      let done = false;
      const pending = submitProviderPrompt(payload, {
        firstEventTimeoutMs: 30_000,
        getRunAbortDeadlineAtMs: () => turnDeadlineAtMs,
      }).then(() => {
        done = true;
      });
      const settled = Promise.allSettled([pending]);
      await vi.advanceTimersByTimeAsync(0);

      expect(done).toBe(true);
      expect(performance.now() - startedAt).toBe(0);
      expect(worker).toHaveBeenCalledTimes(1);
      expect(worker.mock.calls[0]?.[1]?.timeoutMs).toBeUndefined();
      expect(vi.mocked(prepareProviderPrompt)).toHaveBeenCalledTimes(1);
      expect(state.lastAttempt?.digest).toBe(
        vi.mocked(prepareProviderPrompt).mock.results[0]?.value.digest,
      );
      await settled;
    } finally {
      await vi.advanceTimersByTimeAsync(2_000);
      capacity.resolve();
      worker.mockRestore();
      vi.useRealTimers();
    }
  });

  it("bypasses optional provider capacity waiting when a three-second turn leaves no response headroom", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"] });
    const payload = { input: "three-second turn deadline provider", model: model.id };
    const capacity = createDeferred();
    const worker = vi
      .spyOn(promptPool(), "run")
      .mockRejectedValue(overloadedError(capacity.promise));

    try {
      const startedAt = performance.now();
      const turnDeadlineAtMs = Date.now() + 3_000;
      let done = false;
      const pending = submitProviderPrompt(payload, {
        firstEventTimeoutMs: 30_000,
        getRunAbortDeadlineAtMs: () => turnDeadlineAtMs,
      }).then(() => {
        done = true;
      });
      const settled = Promise.allSettled([pending]);
      await vi.advanceTimersByTimeAsync(0);

      expect(done).toBe(true);
      expect(performance.now() - startedAt).toBe(0);
      expect(worker).toHaveBeenCalledTimes(1);
      expect(worker.mock.calls[0]?.[1]?.timeoutMs).toBeUndefined();
      expect(vi.mocked(prepareProviderPrompt)).toHaveBeenCalledTimes(1);
      await settled;
    } finally {
      await vi.advanceTimersByTimeAsync(2_000);
      capacity.resolve();
      worker.mockRestore();
      vi.useRealTimers();
    }
  });

  it("bypasses optional provider capacity waiting when the first-event watchdog leaves no response headroom", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const payload = { input: "three-second first-event window", model: model.id };
    const capacity = createDeferred();
    const worker = vi
      .spyOn(promptPool(), "run")
      .mockRejectedValue(overloadedError(capacity.promise));

    try {
      const startedAt = performance.now();
      let done = false;
      const pending = submitProviderPrompt(payload, { firstEventTimeoutMs: 3_000 }).then(() => {
        done = true;
      });
      const settled = Promise.allSettled([pending]);
      await vi.advanceTimersByTimeAsync(0);

      expect(done).toBe(true);
      expect(performance.now() - startedAt).toBe(0);
      expect(worker).toHaveBeenCalledTimes(1);
      expect(worker.mock.calls[0]?.[1]?.timeoutMs).toBeUndefined();
      expect(vi.mocked(prepareProviderPrompt)).toHaveBeenCalledTimes(1);
      await settled;
    } finally {
      await vi.advanceTimersByTimeAsync(2_000);
      capacity.resolve();
      worker.mockRestore();
      vi.useRealTimers();
    }
  });

  it("bypasses optional provider capacity waiting without an explicit deadline budget", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const payload = { input: "no deadline budget provider", model: model.id };
    const capacity = createDeferred();
    const worker = vi
      .spyOn(promptPool(), "run")
      .mockRejectedValue(overloadedError(capacity.promise));

    try {
      const startedAt = performance.now();
      let done = false;
      const pending = submitProviderPrompt(payload, { capacityWaitMs: 0 }).then(() => {
        done = true;
      });
      const settled = Promise.allSettled([pending]);
      await vi.advanceTimersByTimeAsync(0);

      expect(done).toBe(true);
      expect(performance.now() - startedAt).toBe(0);
      expect(worker).toHaveBeenCalledTimes(1);
      expect(worker.mock.calls[0]?.[1]?.timeoutMs).toBeUndefined();
      expect(vi.mocked(prepareProviderPrompt)).toHaveBeenCalledTimes(1);
      await settled;
    } finally {
      await vi.advanceTimersByTimeAsync(2_000);
      capacity.resolve();
      worker.mockRestore();
      vi.useRealTimers();
    }
  });

  it("bypasses optional provider capacity waiting during checkpoint summary requests", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"] });
    const payload = { input: "checkpoint summary provider", model: model.id };
    const capacity = createDeferred();
    const worker = vi
      .spyOn(promptPool(), "run")
      .mockRejectedValue(overloadedError(capacity.promise));

    try {
      const startedAt = performance.now();
      const turnDeadlineAtMs = Date.now() + 30_000;
      let done = false;
      const pending = checkpointSummaryRequest.run(true, () =>
        submitProviderPrompt(payload, {
          firstEventTimeoutMs: 30_000,
          getRunAbortDeadlineAtMs: () => turnDeadlineAtMs,
        }).then(() => {
          done = true;
        }),
      );
      const settled = Promise.allSettled([pending]);
      await vi.advanceTimersByTimeAsync(0);

      expect(done).toBe(true);
      expect(performance.now() - startedAt).toBe(0);
      expect(worker).toHaveBeenCalledTimes(1);
      expect(worker.mock.calls[0]?.[1]?.timeoutMs).toBeUndefined();
      expect(vi.mocked(prepareProviderPrompt)).toHaveBeenCalledTimes(1);
      await settled;
    } finally {
      await vi.advanceTimersByTimeAsync(2_000);
      capacity.resolve();
      worker.mockRestore();
      vi.useRealTimers();
    }
  });

  it("refuses the production capacity wait once pre-wrapper work leaves too little of the twenty-second watchdog", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"] });
    const payload = { input: "live production watchdog provider", model: model.id };
    const capacity = createDeferred();
    const worker = vi
      .spyOn(promptPool(), "run")
      .mockRejectedValue(overloadedError(capacity.promise));
    const preWrapper = createDeferred();
    setTimeout(() => preWrapper.resolve(), 18_100);
    const guarded = streamWithIdleTimeout(async (_model, _context, options) => {
      await preWrapper.promise;
      return observe(state, async (_m, _c, innerOptions) => {
        await innerOptions?.onPayload?.(payload, model);
        return createResultStream("stop");
      })(model, context, options);
    }, 20_000);

    try {
      const pending = guarded(model, context, {
        firstEventTimeoutMs: 20_000,
      } as unknown as Parameters<StreamFn>[2]);
      const settled = Promise.allSettled([pending]);
      await vi.advanceTimersByTimeAsync(18_100);
      await vi.advanceTimersByTimeAsync(0);

      expect(worker).toHaveBeenCalledTimes(1);
      expect(worker.mock.calls[0]?.[1]?.timeoutMs).toBeUndefined();
      expect(vi.mocked(prepareProviderPrompt)).toHaveBeenCalledTimes(1);
      expect(performance.now()).toBe(18_100);

      await pending;
      await settled;
    } finally {
      capacity.resolve();
      worker.mockRestore();
      vi.useRealTimers();
    }
  });

  it("refunds the granted capacity wait for an early-returning provider stream near the twenty-second deadline", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"] });
    const payload = { input: "near deadline provider reply", model: model.id };
    const expected = prepareProviderPrompt({ payload, encode: false });
    vi.mocked(prepareProviderPrompt).mockClear();
    const capacity = createDeferred();
    const worker = vi
      .spyOn(promptPool(), "run")
      .mockRejectedValueOnce(overloadedError(capacity.promise))
      .mockResolvedValue({ kind: "provider", prompt: expected });
    setTimeout(() => capacity.resolve(), 1_500);
    const guarded = streamWithIdleTimeout((_model, _context, options) => {
      const response = createAssistantMessageEventStream();
      const prepared = observe(state, async (_m, _c, innerOptions) => {
        await innerOptions?.onPayload?.(payload, model);
        return createResultStream("stop");
      })(model, context, options);
      void prepared.then(async () => {
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 19_000);
        });
        endResultStream(response, "stop");
      });
      return response;
    }, 20_000);

    try {
      const startedAt = performance.now();
      let completedAt: number | undefined;
      const stream = guarded(model, context, {
        firstEventTimeoutMs: 20_000,
      } as unknown as Parameters<StreamFn>[2]) as ReturnType<
        typeof createAssistantMessageEventStream
      >;
      const iterator = stream[Symbol.asyncIterator]();
      const next = iterator.next().then((result) => {
        completedAt = performance.now() - startedAt;
        return result;
      });
      void next.catch(() => {});
      await vi.advanceTimersByTimeAsync(21_000);
      const result = await next;

      expect(result.done).toBe(true);
      expect(completedAt).toBe(20_500);
      await expect(stream.result()).resolves.toMatchObject({ stopReason: "stop" });
      expect(worker).toHaveBeenCalledTimes(2);
      const retryTimeoutMs = worker.mock.calls[1]?.[1]?.timeoutMs;
      expect(retryTimeoutMs).toBeGreaterThan(0);
      expect(retryTimeoutMs).toBeLessThanOrEqual(SESSION_READ_CAPACITY_WAIT_MS);
      expect(vi.mocked(prepareProviderPrompt)).not.toHaveBeenCalled();
      expect(state.lastAttempt?.digest).toBe(expected.digest);
    } finally {
      capacity.resolve();
      worker.mockRestore();
      vi.useRealTimers();
    }
  });

  it("preserves a 3400ms provider reply inside a five-second first-event watchdog", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const payload = { input: "five second watchdog provider", model: model.id };
    const capacity = createDeferred();
    const controller = new AbortController();
    const worker = vi
      .spyOn(promptPool(), "run")
      .mockRejectedValue(overloadedError(capacity.promise));

    try {
      const startedAt = performance.now();
      setTimeout(() => controller.abort(new Error("LLM idle timeout (5s)")), 5_000);
      const pending = submitProviderPrompt(payload, {
        signal: controller.signal,
        firstEventTimeoutMs: 5_000,
      }).then(
        (result) =>
          new Promise<typeof result>((resolve) => {
            setTimeout(() => resolve(result), 3_400);
          }),
      );
      const settled = Promise.allSettled([pending]);
      await vi.advanceTimersByTimeAsync(0);

      expect(worker).toHaveBeenCalledTimes(1);
      expect(worker.mock.calls[0]?.[1]?.timeoutMs).toBeUndefined();
      expect(vi.mocked(prepareProviderPrompt)).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(3_400);
      await pending;
      await settled;

      expect(performance.now() - startedAt).toBe(3_400);
      expect(controller.signal.aborted).toBe(false);
    } finally {
      capacity.resolve();
      worker.mockRestore();
      vi.useRealTimers();
    }
  });

  it("preserves a 7000ms provider reply inside an eight-second first-event watchdog", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const payload = { input: "eight second watchdog provider", model: model.id };
    const capacity = createDeferred();
    const controller = new AbortController();
    const worker = vi
      .spyOn(promptPool(), "run")
      .mockRejectedValue(overloadedError(capacity.promise));

    try {
      const startedAt = performance.now();
      setTimeout(() => controller.abort(new Error("LLM idle timeout (8s)")), 8_000);
      const pending = submitProviderPrompt(payload, {
        signal: controller.signal,
        firstEventTimeoutMs: 8_000,
      }).then(
        (result) =>
          new Promise<typeof result>((resolve) => {
            setTimeout(() => resolve(result), 7_000);
          }),
      );
      const settled = Promise.allSettled([pending]);
      await vi.advanceTimersByTimeAsync(0);

      expect(worker).toHaveBeenCalledTimes(1);
      expect(worker.mock.calls[0]?.[1]?.timeoutMs).toBeUndefined();
      expect(vi.mocked(prepareProviderPrompt)).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(7_000);
      await pending;
      await settled;

      expect(performance.now() - startedAt).toBe(7_000);
      expect(controller.signal.aborted).toBe(false);
    } finally {
      capacity.resolve();
      worker.mockRestore();
      vi.useRealTimers();
    }
  });

  it("caps the provider capacity wait to preserve the provider window inside the hard attempt deadline", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"] });
    const payload = { input: "hard attempt provider window", model: model.id };
    const expected = prepareProviderPrompt({ payload, encode: false });
    vi.mocked(prepareProviderPrompt).mockClear();
    const capacity = createDeferred();
    const worker = vi
      .spyOn(promptPool(), "run")
      .mockRejectedValueOnce(overloadedError(capacity.promise))
      .mockResolvedValue({ kind: "provider", prompt: expected });
    setTimeout(() => capacity.resolve(), 1_800);

    try {
      const startedAt = performance.now();
      const turnDeadlineAtMs = Date.now() + 21_500;
      let completedAt: number | undefined;
      const pending = submitProviderPrompt(payload, {
        firstEventTimeoutMs: 20_000,
        getRunAbortDeadlineAtMs: () => turnDeadlineAtMs,
      }).then((result) => {
        completedAt = performance.now() - startedAt;
        return result;
      });
      await vi.advanceTimersByTimeAsync(1_800);
      await pending;

      expect(completedAt).toBe(1_250);
      expect(worker).toHaveBeenCalledTimes(1);
      expect(vi.mocked(prepareProviderPrompt)).toHaveBeenCalledTimes(1);
      expect(state.lastAttempt?.digest).toBe(
        vi.mocked(prepareProviderPrompt).mock.results[0]?.value.digest,
      );
    } finally {
      capacity.resolve();
      worker.mockRestore();
      vi.useRealTimers();
    }
  });

  it("keeps the provider retry on the worker when recovery fits inside the attempt spare", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"] });
    const payload = { input: "attempt spare provider retry", model: model.id };
    const expected = prepareProviderPrompt({ payload, encode: false });
    vi.mocked(prepareProviderPrompt).mockClear();
    const capacity = createDeferred();
    const worker = vi
      .spyOn(promptPool(), "run")
      .mockRejectedValueOnce(overloadedError(capacity.promise))
      .mockResolvedValue({ kind: "provider", prompt: expected });
    setTimeout(() => capacity.resolve(), 1_000);

    try {
      const startedAt = performance.now();
      const turnDeadlineAtMs = Date.now() + 21_500;
      const pending = submitProviderPrompt(payload, {
        firstEventTimeoutMs: 20_000,
        getRunAbortDeadlineAtMs: () => turnDeadlineAtMs,
      });
      await vi.advanceTimersByTimeAsync(1_000);
      await pending;

      expect(performance.now() - startedAt).toBe(1_000);
      expect(worker).toHaveBeenCalledTimes(2);
      expect(worker.mock.calls[1]?.[1]?.timeoutMs).toBeLessThanOrEqual(1_250);
      expect(worker.mock.calls[1]?.[1]?.timeoutMs).toBeGreaterThan(0);
      expect(vi.mocked(prepareProviderPrompt)).not.toHaveBeenCalled();
      expect(state.lastAttempt?.digest).toBe(expected.digest);
    } finally {
      capacity.resolve();
      worker.mockRestore();
      vi.useRealTimers();
    }
  });

  it("carries the scheduler job budget through async run context composition", () => {
    const input = {
      attemptRemainingMs: 61_900,
      responseWindowMs: 60_000,
      trigger: "cron" as const,
    };
    expect(optionalHistoryCapacityWaitMs(input)).toBe(0);
    runWithJobBudget(
      () => 60_400,
      () => {
        expect(optionalHistoryCapacityWaitMs(input)).toBe(150);
      },
    );
  });

  it("reserves the enclosing job deadline during provider encoding", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"] });
    const payload = { input: "enclosing job provider budget", model: model.id };
    vi.mocked(prepareProviderPrompt).mockClear();
    const capacity = createDeferred();
    const worker = vi
      .spyOn(promptPool(), "run")
      .mockRejectedValueOnce(overloadedError(capacity.promise))
      .mockResolvedValue({
        kind: "provider",
        prompt: prepareProviderPrompt({ payload, encode: false }),
      });
    vi.mocked(prepareProviderPrompt).mockClear();
    setTimeout(() => capacity.resolve(), 1_000);
    try {
      const startedAt = performance.now();
      const attemptDeadlineAtMs = Date.now() + 29_000;
      let completedAt: number | undefined;
      const pending = submitProviderPrompt(payload, {
        firstEventTimeoutMs: 20_000,
        getRunAbortDeadlineAtMs: () => attemptDeadlineAtMs,
        getEnclosingRemainingMs: () => 20_500,
      }).then((result) => {
        completedAt = performance.now() - startedAt;
        return result;
      });
      await vi.advanceTimersByTimeAsync(1_000);
      await pending;

      expect(completedAt).toBe(250);
      expect(worker).toHaveBeenCalledTimes(1);
      expect(vi.mocked(prepareProviderPrompt)).toHaveBeenCalledTimes(1);
    } finally {
      capacity.resolve();
      worker.mockRestore();
      vi.useRealTimers();
    }
  });

  it("honors the enclosing job deadline when the attempt has no timer", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"] });
    const payload = { input: "unlimited attempt job budget", model: model.id };
    vi.mocked(prepareProviderPrompt).mockClear();
    const capacity = createDeferred();
    const worker = vi
      .spyOn(promptPool(), "run")
      .mockRejectedValueOnce(overloadedError(capacity.promise))
      .mockResolvedValue({
        kind: "provider",
        prompt: prepareProviderPrompt({ payload, encode: false }),
      });
    vi.mocked(prepareProviderPrompt).mockClear();
    setTimeout(() => capacity.resolve(), 1_000);
    try {
      const startedAt = performance.now();
      let completedAt: number | undefined;
      const pending = submitProviderPrompt(payload, {
        firstEventTimeoutMs: 20_000,
        getEnclosingRemainingMs: () => 20_500,
      }).then((result) => {
        completedAt = performance.now() - startedAt;
        return result;
      });
      await vi.advanceTimersByTimeAsync(1_000);
      await pending;

      expect(completedAt).toBe(250);
      expect(worker).toHaveBeenCalledTimes(1);
      expect(vi.mocked(prepareProviderPrompt)).toHaveBeenCalledTimes(1);
    } finally {
      capacity.resolve();
      worker.mockRestore();
      vi.useRealTimers();
    }
  });

  it("bounds history recovery by the earlier cron job remaining time", () => {
    const cronInput = {
      attemptRemainingMs: 61_900,
      responseWindowMs: 60_000,
      trigger: "cron" as const,
    };
    expect(optionalHistoryCapacityWaitMs(cronInput)).toBe(0);
    runWithJobBudget(
      () => 60_400,
      () => {
        expect(optionalHistoryCapacityWaitMs(cronInput)).toBe(150);
        expect(optionalHistoryCapacityWaitMs({ ...cronInput, capacityWaitLimitMs: 100 })).toBe(100);
      },
    );
    expect(
      optionalHistoryCapacityWaitMs({
        attemptRemainingMs: 30_000,
        responseWindowMs: 20_000,
        trigger: "user",
      }),
    ).toBe(SESSION_READ_CAPACITY_WAIT_MS);
  });

  it("shares one provider recovery allowance across transport encodings under the same watchdog", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"] });
    const payload = { input: "shared recovery allowance", model: model.id };
    const capacity = createDeferred();
    const worker = vi
      .spyOn(promptPool(), "run")
      .mockRejectedValue(overloadedError(capacity.promise));
    const guarded = streamWithIdleTimeout((_m, _c, options) => {
      const response = createAssistantMessageEventStream();
      const prepared = observe(state, async (_m2, _c2, innerOptions) => {
        await innerOptions?.onPayload?.(payload, model);
        await innerOptions?.onPayload?.(payload, model);
        return createResultStream("stop");
      })(model, context, options);
      void prepared.then(async () => {
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 19_000);
        });
        endResultStream(response, "stop");
      });
      return response;
    }, 20_000);

    try {
      const startedAt = performance.now();
      let completedAt: number | undefined;
      const stream = guarded(model, context, {
        firstEventTimeoutMs: 20_000,
      } as unknown as Parameters<typeof guarded>[2]) as ReturnType<
        typeof createAssistantMessageEventStream
      >;
      const iterator = stream[Symbol.asyncIterator]();
      const next = iterator.next().then((result) => {
        completedAt = performance.now() - startedAt;
        return result;
      });
      void next.catch(() => {});
      await vi.advanceTimersByTimeAsync(25_000);
      const result = await next;

      expect(result.done).toBe(true);
      expect(completedAt).toBe(21_000);
      expect(worker).toHaveBeenCalledTimes(2);
      expect(vi.mocked(prepareProviderPrompt)).toHaveBeenCalledTimes(2);
    } finally {
      capacity.resolve();
      worker.mockRestore();
      vi.useRealTimers();
    }
  });

  it("declines the capacity wait when the effective response window fills the hard attempt budget", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"] });
    const payload = { input: "full response window hard attempt", model: model.id };
    vi.mocked(prepareProviderPrompt).mockClear();
    const capacity = createDeferred();
    const worker = vi
      .spyOn(promptPool(), "run")
      .mockRejectedValue(overloadedError(capacity.promise));

    try {
      const startedAt = performance.now();
      const turnDeadlineAtMs = Date.now() + 30_000;
      let completedAt: number | undefined;
      const pending = submitProviderPrompt(payload, {
        firstEventTimeoutMs: 30_000,
        getRunAbortDeadlineAtMs: () => turnDeadlineAtMs,
        getRunAbortRemainingMs: () => Math.max(0, turnDeadlineAtMs - Date.now()),
      }).then((result) => {
        completedAt = performance.now() - startedAt;
        return result;
      });
      await vi.advanceTimersByTimeAsync(100);
      await pending;

      expect(completedAt).toBe(0);
      expect(worker).toHaveBeenCalledTimes(1);
      expect(worker.mock.calls[0]?.[1]?.timeoutMs).toBeUndefined();
      expect(vi.mocked(prepareProviderPrompt)).toHaveBeenCalledTimes(1);
    } finally {
      capacity.resolve();
      worker.mockRestore();
      vi.useRealTimers();
    }
  });

  it("keeps the full provider capacity wait when the remaining turn budget absorbs it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"] });
    const payload = { input: "affordable turn deadline provider", model: model.id };
    const capacity = createDeferred();
    const worker = vi
      .spyOn(promptPool(), "run")
      .mockRejectedValue(overloadedError(capacity.promise));

    try {
      const startedAt = performance.now();
      const turnDeadlineAtMs = Date.now() + 35_000;
      const pending = submitProviderPrompt(payload, {
        firstEventTimeoutMs: 30_000,
        getRunAbortDeadlineAtMs: () => turnDeadlineAtMs,
      });
      const settled = Promise.allSettled([pending]);
      await vi.advanceTimersByTimeAsync(1_999);
      expect(worker).toHaveBeenCalledTimes(1);
      expect(vi.mocked(prepareProviderPrompt)).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      await pending;

      expect(performance.now() - startedAt).toBe(2_000);
      expect(Date.now()).toBe(turnDeadlineAtMs - 33_000);
      expect(worker).toHaveBeenCalledTimes(1);
      expect(vi.mocked(prepareProviderPrompt)).toHaveBeenCalledTimes(1);
      await settled;
    } finally {
      capacity.resolve();
      worker.mockRestore();
      vi.useRealTimers();
    }
  });

  it("bypasses optional provider capacity waiting when the turn deadline has less than twenty seconds left", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"] });
    const payload = { input: "unfunded turn deadline provider", model: model.id };
    const capacity = createDeferred();
    const worker = vi
      .spyOn(promptPool(), "run")
      .mockRejectedValue(overloadedError(capacity.promise));

    try {
      const startedAt = performance.now();
      const turnDeadlineAtMs = Date.now() + 4_000;
      let done = false;
      const pending = submitProviderPrompt(payload, {
        firstEventTimeoutMs: 30_000,
        capacityWaitMs: SESSION_READ_CAPACITY_WAIT_MS,
        getRunAbortDeadlineAtMs: () => turnDeadlineAtMs,
      }).then(() => {
        done = true;
      });
      const settled = Promise.allSettled([pending]);
      await vi.advanceTimersByTimeAsync(0);

      expect(done).toBe(true);
      expect(performance.now() - startedAt).toBe(0);
      expect(worker).toHaveBeenCalledTimes(1);
      expect(worker.mock.calls[0]?.[1]?.timeoutMs).toBeUndefined();
      expect(vi.mocked(prepareProviderPrompt)).toHaveBeenCalledTimes(1);
      await settled;
    } finally {
      capacity.resolve();
      worker.mockRestore();
      vi.useRealTimers();
    }
  });

  it("keeps promptly admitted provider work on the worker beyond the capacity wait window", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const payload = { input: "promptly admitted provider work", model: model.id };
    const expected = prepareProviderPrompt({ payload, encode: false });
    vi.mocked(prepareProviderPrompt).mockClear();
    const timeoutMsCalls: Array<number | undefined> = [];
    const worker = vi.spyOn(promptPool(), "run").mockImplementation(async (_input, options) => {
      timeoutMsCalls.push(options.timeoutMs);
      if (options.timeoutMs !== undefined) {
        return await new Promise<PromptPreparationResult>((_resolve, reject) => {
          setTimeout(
            () => reject(new WorkerTaskError("worker task timed out", "timeout")),
            options.timeoutMs,
          );
        });
      }
      return await new Promise<PromptPreparationResult>((resolve) => {
        setTimeout(() => resolve({ kind: "provider", prompt: expected }), 2_100);
      });
    });

    try {
      const startedAt = performance.now();
      let done = false;
      const pending = submitProviderPrompt(payload, { firstEventTimeoutMs: 30_000 }).then(() => {
        done = true;
      });
      const settled = Promise.allSettled([pending]);
      await vi.advanceTimersByTimeAsync(2_099);

      expect(timeoutMsCalls).toEqual([undefined]);
      expect(vi.mocked(prepareProviderPrompt)).not.toHaveBeenCalled();
      expect(done).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      await pending;

      expect(done).toBe(true);
      expect(performance.now() - startedAt).toBe(2_100);
      expect(vi.mocked(prepareProviderPrompt)).not.toHaveBeenCalled();
      expect(state.lastAttempt?.digest).toBe(expected.digest);
      await settled;
    } finally {
      worker.mockRestore();
      vi.useRealTimers();
    }
  });

  it("preserves provider first admission when the turn deadline is already spent", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"] });
    const payload = { input: "spent turn deadline provider", model: model.id };
    const capacity = createDeferred();
    const worker = vi
      .spyOn(promptPool(), "run")
      .mockRejectedValue(overloadedError(capacity.promise));

    try {
      const turnDeadlineAtMs = Date.now() - 10;
      const pending = submitProviderPrompt(payload, {
        firstEventTimeoutMs: 30_000,
        getRunAbortDeadlineAtMs: () => turnDeadlineAtMs,
      });
      await vi.advanceTimersByTimeAsync(0);
      await pending;

      expect(worker).toHaveBeenCalledTimes(1);
      expect(worker.mock.calls[0]?.[1]?.timeoutMs).toBeUndefined();
      expect(vi.mocked(prepareProviderPrompt)).toHaveBeenCalledTimes(1);
    } finally {
      capacity.resolve();
      worker.mockRestore();
      vi.useRealTimers();
    }
  });

  it("preserves provider first admission when a short first-event window leaves no wait budget", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const payload = { input: "short first-event provider admission", model: model.id };
    const expected = prepareProviderPrompt({ payload, encode: false });
    vi.mocked(prepareProviderPrompt).mockClear();
    const worker = vi
      .spyOn(promptPool(), "run")
      .mockResolvedValueOnce({ kind: "provider", prompt: expected });

    try {
      const pending = submitProviderPrompt(payload, { firstEventTimeoutMs: 100 });
      const settled = Promise.allSettled([pending]);
      await vi.advanceTimersByTimeAsync(0);
      await pending;

      expect(worker).toHaveBeenCalledTimes(1);
      expect(worker.mock.calls[0]?.[1]?.timeoutMs).toBeUndefined();
      expect(vi.mocked(prepareProviderPrompt)).not.toHaveBeenCalled();
      expect(state.lastAttempt?.digest).toBe(expected.digest);
      await settled;
    } finally {
      worker.mockRestore();
      vi.useRealTimers();
    }
  });

  it("bounds a recovered provider submission that is admitted while execution stays blocked", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const payload = { input: "admitted provider execution deadline", model: model.id };
    const capacity = createDeferred();
    const refused = createDeferred();
    let submitted = 0;
    const timeoutMsCalls: number[] = [];
    const worker = vi.spyOn(promptPool(), "run").mockImplementation(async (_input, options) => {
      submitted++;
      timeoutMsCalls.push(options.timeoutMs ?? -1);
      if (submitted === 1) {
        refused.resolve();
        throw overloadedError(capacity.promise, () => undefined);
      }
      return await new Promise<never>((_resolve, reject) => {
        setTimeout(
          () => reject(new WorkerTaskError("worker task timed out", "timeout")),
          Math.max(1, options.timeoutMs ?? 0),
        );
      });
    });

    try {
      const startedAt = performance.now();
      const pending = submitProviderPrompt(payload, { firstEventTimeoutMs: 30_000 });
      const settled = Promise.allSettled([pending]);

      await refused.promise;
      await vi.advanceTimersByTimeAsync(100);
      capacity.resolve();
      await vi.advanceTimersByTimeAsync(0);

      expect(submitted).toBe(2);
      expect(timeoutMsCalls[0]).toBe(-1);
      expect(timeoutMsCalls[1]).toBeCloseTo(1_900, -2);
      await vi.advanceTimersByTimeAsync(1_899);
      expect(vi.mocked(prepareProviderPrompt)).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await pending;

      expect(performance.now() - startedAt).toBe(2_000);
      expect(vi.mocked(prepareProviderPrompt)).toHaveBeenCalledTimes(1);
      expect(state.lastAttempt?.digest).toBe(
        vi.mocked(prepareProviderPrompt).mock.results[0]?.value.digest,
      );
      await settled;
    } finally {
      capacity.resolve();
      worker.mockRestore();
      vi.useRealTimers();
    }
  });

  it("stops waiting on turn cancellation before provider fallback", async () => {
    const payload = { input: "short window cancellation", model: model.id };
    const capacity = createDeferred();
    const controller = new AbortController();
    const abortReason = new Error("turn cancelled");
    const worker = vi
      .spyOn(promptPool(), "run")
      .mockRejectedValue(overloadedError(capacity.promise));

    try {
      const pending = submitProviderPrompt(payload, {
        signal: controller.signal,
        firstEventTimeoutMs: 30_000,
      });
      const outcome = Promise.allSettled([pending]);
      await vi.waitFor(() => expect(worker).toHaveBeenCalledTimes(1));

      controller.abort(abortReason);
      await expect(pending).rejects.toBe(abortReason);
      expect(vi.mocked(prepareProviderPrompt)).not.toHaveBeenCalled();
      expect(worker).toHaveBeenCalledTimes(1);

      capacity.resolve();
      await delay(10);
      expect(worker).toHaveBeenCalledTimes(1);
      expect(vi.mocked(prepareProviderPrompt)).not.toHaveBeenCalled();
      await outcome;
    } finally {
      capacity.resolve();
      worker.mockRestore();
    }
  });

  it("stops waiting on provider abort without executing local fallback", async () => {
    const payload = { input: "provider abort while waiting", model: model.id };
    const capacity = createDeferred();
    const controller = new AbortController();
    const abortReason = new Error("provider capacity wait cancelled");
    const worker = vi
      .spyOn(promptPool(), "run")
      .mockRejectedValue(overloadedError(capacity.promise));

    try {
      const pending = submitProviderPrompt(payload, {
        signal: controller.signal,
        firstEventTimeoutMs: 30_000,
      });
      const outcome = Promise.allSettled([pending]);
      await vi.waitFor(() => expect(worker).toHaveBeenCalledTimes(1));
      await delay(10);

      controller.abort(abortReason);

      await expect(pending).rejects.toBe(abortReason);
      expect(vi.mocked(prepareProviderPrompt)).not.toHaveBeenCalled();
      expect(worker).toHaveBeenCalledTimes(1);
      expect(state.lastAttempt).toBeUndefined();
      capacity.resolve();
      await delay(10);
      expect(worker).toHaveBeenCalledTimes(1);
      expect(vi.mocked(prepareProviderPrompt)).not.toHaveBeenCalled();
      await outcome;
    } finally {
      capacity.resolve();
      worker.mockRestore();
    }
  });

  it.each([
    ["unavailable", new WorkerTaskError("worker unavailable", "unavailable")],
    ["failed", new WorkerTaskError("worker failed", "failed")],
    ["timeout", new WorkerTaskError("worker timed out", "timeout")],
    ["plain error", new Error("ordinary preparation failure")],
    ["oversized overloaded without capacityAvailable", overloadedError()],
  ])("does not capacity-wait provider prompts on %s", async (_label, failure) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const payload = { input: "provider non-capacity fallback", model: model.id };
    const worker = vi.spyOn(promptPool(), "run").mockRejectedValue(failure);
    try {
      const pending = submitProviderPrompt(payload, { firstEventTimeoutMs: 30_000 });
      await vi.advanceTimersByTimeAsync(0);
      await pending;
      expect(worker).toHaveBeenCalledTimes(1);
      expect(vi.mocked(prepareProviderPrompt)).toHaveBeenCalledTimes(1);
      expect(state.lastAttempt?.digest).toBe(
        vi.mocked(prepareProviderPrompt).mock.results[0]?.value.digest,
      );
    } finally {
      worker.mockRestore();
      vi.useRealTimers();
    }
  });
});

describe("history prompt worker capacity handling", () => {
  beforeEach(() => {
    vi.mocked(prepareProviderPrompt).mockClear();
    vi.mocked(fingerprintMessage).mockClear();
  });

  function promptPool() {
    return resolveGlobalSingleton<WorkerTaskPool<PromptPreparationTask, PromptPreparationResult>>(
      Symbol.for("openclaw.providerPromptHashPool"),
      () => {
        throw new Error("Expected provider prompt state to initialize its worker pool");
      },
    );
  }

  function historyMessages(count: number, prefix: string): Message[] {
    return Array.from({ length: count }, (_, index) => {
      const message: Message = {
        role: "user",
        content: `${prefix} ${index} ${"history payload ".repeat(16)}`,
        timestamp: index + 1,
      };
      freezeJsonSnapshot(message);
      return message;
    });
  }

  function overloadedError(
    capacityAvailable?: Promise<void>,
    recheckCapacity?: () => { message: string; capacityAvailable: Promise<void> } | undefined,
  ) {
    return new WorkerTaskError("worker task capacity reached [shared compute]", "overloaded", {
      capacityAvailable,
      recheckCapacity,
    });
  }

  it("waits for history capacity recovery and resubmits the batch to the worker", async () => {
    const messages = historyMessages(3, "capacity recovery");
    const expected = messages.map((message, index) => ({
      role: message.role,
      identityLength: 1,
      layout: "worker",
      packed: `worker-fingerprint-${index}`,
    }));
    const capacity = createDeferred();
    const worker = vi
      .spyOn(promptPool(), "run")
      .mockRejectedValueOnce(overloadedError(capacity.promise))
      .mockResolvedValueOnce({ kind: "history", fingerprints: expected });

    try {
      const pending = preparePromptCacheHistory(messages);
      const settled = Promise.allSettled([pending]);
      await delay(20);

      expect(worker).toHaveBeenCalledTimes(1);
      expect(vi.mocked(fingerprintMessage)).not.toHaveBeenCalled();
      expect(messages.every((message) => !messageFingerprints.has(message))).toBe(true);

      capacity.resolve();
      await pending;

      expect(worker).toHaveBeenCalledTimes(2);
      expect(worker.mock.calls[1]?.[0]).toMatchObject({ history: messages });
      expect(vi.mocked(fingerprintMessage)).not.toHaveBeenCalled();
      expect(messages.map((message) => messageFingerprints.get(message)?.packed)).toEqual(
        expected.map((item) => item.packed),
      );
      await settled;
    } finally {
      capacity.resolve();
      worker.mockRestore();
    }
  });

  it("bounds a recovered history submission that is admitted while execution stays blocked", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const messages = historyMessages(3, "admitted execution deadline");
    const expectedPacked = messages.map((message) => fingerprintMessage(message).packed);
    const newMessages = historyMessages(3, "admitted execution deadline");
    vi.mocked(fingerprintMessage).mockClear();
    const capacity = createDeferred();
    const refused = createDeferred();
    let submitted = 0;
    const timeoutMsCalls: number[] = [];
    const worker = vi.spyOn(promptPool(), "run").mockImplementation(async (_input, options) => {
      submitted++;
      timeoutMsCalls.push(options.timeoutMs ?? -1);
      if (submitted === 1) {
        refused.resolve();
        throw overloadedError(capacity.promise, () => undefined);
      }
      return await new Promise<never>((_resolve, reject) => {
        setTimeout(
          () => reject(new WorkerTaskError("worker task timed out", "timeout")),
          Math.max(1, options.timeoutMs ?? 0),
        );
      });
    });
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});

    try {
      const startedAt = performance.now();
      let done = false;
      const pending = preparePromptCacheHistory(newMessages).then(() => {
        done = true;
      });
      const settled = Promise.allSettled([pending]);

      await refused.promise;
      await vi.advanceTimersByTimeAsync(100);
      capacity.resolve();
      await vi.advanceTimersByTimeAsync(0);

      expect(submitted).toBe(2);
      expect(timeoutMsCalls[0]).toBe(-1);
      expect(timeoutMsCalls[1]).toBeCloseTo(1_900, -2);
      expect(vi.mocked(fingerprintMessage)).not.toHaveBeenCalled();
      expect(done).toBe(false);

      await vi.advanceTimersByTimeAsync(1_899);
      expect(vi.mocked(fingerprintMessage)).not.toHaveBeenCalled();
      expect(done).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      await pending;

      expect(done).toBe(true);
      expect(performance.now() - startedAt).toBe(2_000);
      expect(submitted).toBe(2);
      expect(vi.mocked(fingerprintMessage)).toHaveBeenCalledTimes(3);
      expect(newMessages.map((message) => messageFingerprints.get(message)?.packed)).toEqual(
        expectedPacked,
      );
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.[0]).toMatch(/timed out/);
      await settled;
    } finally {
      capacity.resolve();
      worker.mockRestore();
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it("stops awaiting an admitted history task on cancellation and releases its deadline", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const messages = historyMessages(3, "cancel admitted history");
    const capacity = createDeferred();
    const controller = new AbortController();
    const abortReason = new Error("history turn cancelled");
    let submitted = 0;
    const worker = vi.spyOn(promptPool(), "run").mockImplementation(async (_input, options) => {
      submitted++;
      if (submitted === 1) {
        throw overloadedError(capacity.promise, () => undefined);
      }
      return await new Promise<never>((_resolve, reject) => {
        const timer = setTimeout(
          () => reject(new WorkerTaskError("worker task timed out", "timeout")),
          Math.max(1, options.timeoutMs ?? 0),
        );
        options.signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            reject(abortReason);
          },
          { once: true },
        );
      });
    });

    try {
      const pending = preparePromptCacheHistory(messages, controller.signal);
      const outcome = Promise.allSettled([pending]);
      await vi.advanceTimersByTimeAsync(0);
      capacity.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(submitted).toBe(2);

      controller.abort(abortReason);
      await expect(pending).rejects.toBe(abortReason);
      expect(vi.mocked(fingerprintMessage)).not.toHaveBeenCalled();
      expect(messages.every((message) => !messageFingerprints.has(message))).toBe(true);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(submitted).toBe(2);
      await outcome;
    } finally {
      capacity.resolve();
      worker.mockRestore();
      vi.useRealTimers();
    }
  });

  it("keeps promptly admitted history preparation on the worker beyond the capacity wait window", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const expected = historyMessages(3, "promptly admitted history").map((message) =>
      fingerprintMessage(message),
    );
    const messages = historyMessages(3, "promptly admitted history");
    vi.mocked(fingerprintMessage).mockClear();
    const timeoutMsCalls: Array<number | undefined> = [];
    const worker = vi.spyOn(promptPool(), "run").mockImplementation(async (_input, options) => {
      timeoutMsCalls.push(options.timeoutMs);
      if (options.timeoutMs !== undefined) {
        return await new Promise<PromptPreparationResult>((_resolve, reject) => {
          setTimeout(
            () => reject(new WorkerTaskError("worker task timed out", "timeout")),
            options.timeoutMs,
          );
        });
      }
      return await new Promise<PromptPreparationResult>((resolve) => {
        setTimeout(() => resolve({ kind: "history", fingerprints: expected }), 2_100);
      });
    });
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});

    try {
      const startedAt = performance.now();
      let done = false;
      const pending = preparePromptCacheHistory(messages).then(() => {
        done = true;
      });
      const settled = Promise.allSettled([pending]);
      await vi.advanceTimersByTimeAsync(2_099);

      expect(timeoutMsCalls).toEqual([undefined]);
      expect(vi.mocked(fingerprintMessage)).not.toHaveBeenCalled();
      expect(done).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      await pending;

      expect(done).toBe(true);
      expect(performance.now() - startedAt).toBe(2_100);
      expect(vi.mocked(fingerprintMessage)).not.toHaveBeenCalled();
      expect(messageFingerprints.get(messages[0]!)?.packed).toBe(expected[0]?.packed);
      expect(warn).not.toHaveBeenCalled();
      await settled;
    } finally {
      worker.mockRestore();
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it("preserves first admission for a later history batch after the shared capacity window expires", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const expected = historyMessages(129, "expired window batch").map((message) =>
      fingerprintMessage(message),
    );
    const messages = historyMessages(129, "expired window batch");
    vi.mocked(fingerprintMessage).mockClear();
    const timeoutMsCalls: Array<number | undefined> = [];
    const worker = vi.spyOn(promptPool(), "run").mockImplementation(async (input, options) => {
      timeoutMsCalls.push(options.timeoutMs);
      const count = (input as { history: Message[] }).history.length;
      if (timeoutMsCalls.length === 1) {
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 2_100);
        });
      }
      const offset = count === 128 ? 0 : 128;
      return { kind: "history", fingerprints: expected.slice(offset, offset + count) };
    });
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});

    try {
      let done = false;
      const pending = preparePromptCacheHistory(messages).then(() => {
        done = true;
      });
      const settled = Promise.allSettled([pending]);
      await vi.advanceTimersByTimeAsync(2_099);
      expect(worker).toHaveBeenCalledTimes(1);
      expect(done).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      await pending;

      expect(done).toBe(true);
      expect(timeoutMsCalls).toEqual([undefined, undefined]);
      expect(vi.mocked(fingerprintMessage)).not.toHaveBeenCalled();
      expect(messages.map((message) => messageFingerprints.get(message)?.packed)).toEqual(
        expected.map((item) => item.packed),
      );
      expect(warn).not.toHaveBeenCalled();
      await settled;
    } finally {
      worker.mockRestore();
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it("shares one 2000ms capacity deadline across all history batches", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const expectedPacked = historyMessages(257, "shared deadline").map(
      (message) => fingerprintMessage(message).packed,
    );
    const messages = historyMessages(257, "shared deadline");
    vi.mocked(fingerprintMessage).mockClear();
    const capacity = createDeferred();
    const worker = vi
      .spyOn(promptPool(), "run")
      .mockRejectedValue(overloadedError(capacity.promise));
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});

    try {
      const startedAt = performance.now();
      let done = false;
      const pending = preparePromptCacheHistory(messages);
      const tracked = pending.then(() => {
        done = true;
      });
      const settled = Promise.allSettled([pending]);

      await vi.advanceTimersByTimeAsync(1_999);
      expect(vi.mocked(fingerprintMessage)).not.toHaveBeenCalled();
      expect(worker).toHaveBeenCalledTimes(1);
      expect(done).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      await tracked;

      expect(done).toBe(true);
      expect(performance.now() - startedAt).toBe(2_000);
      expect(worker).toHaveBeenCalledTimes(3);
      for (const call of worker.mock.calls) {
        expect(call[1]?.timeoutMs).toBeUndefined();
      }
      expect(vi.mocked(fingerprintMessage)).toHaveBeenCalledTimes(257);
      expect(messages.map((message) => messageFingerprints.get(message)?.packed)).toEqual(
        expectedPacked,
      );
      expect(warn).toHaveBeenCalledTimes(3);
      expect(warn.mock.calls[0]?.[0]).toMatch(/still saturated after wait/);
      for (const call of warn.mock.calls.slice(1)) {
        expect(call[0]).toMatch(/worker is busy and the turn has too little time to wait/);
        expect(call[0]).not.toMatch(/capacity saturated/);
        expect(call[0]).not.toMatch(/after wait/);
        expect(call[0]).not.toMatch(/unavailable/i);
      }
      await settled;
    } finally {
      capacity.resolve();
      worker.mockRestore();
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it("bypasses optional history capacity waiting when the turn deadline is too short for the wait window", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"] });
    const messages = historyMessages(3, "short turn deadline history");
    vi.mocked(fingerprintMessage).mockClear();
    const capacity = createDeferred();
    const worker = vi
      .spyOn(promptPool(), "run")
      .mockRejectedValue(overloadedError(capacity.promise));
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});

    try {
      const startedAt = performance.now();
      const turnDeadlineAtMs = Date.now() + 1_000;
      let done = false;
      const pending = preparePromptCacheHistory(messages, undefined, false, turnDeadlineAtMs).then(
        () => {
          done = true;
        },
      );
      const settled = Promise.allSettled([pending]);
      await vi.advanceTimersByTimeAsync(0);

      expect(done).toBe(true);
      expect(performance.now() - startedAt).toBe(0);
      expect(worker).toHaveBeenCalledTimes(1);
      expect(worker.mock.calls[0]?.[1]?.timeoutMs).toBeUndefined();
      expect(vi.mocked(fingerprintMessage)).toHaveBeenCalledTimes(3);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.[0]).toMatch(
        /worker is busy and the turn has too little time to wait/,
      );
      expect(warn.mock.calls[0]?.[0]).not.toMatch(/capacity saturated/);
      await settled;
    } finally {
      await vi.advanceTimersByTimeAsync(2_000);
      capacity.resolve();
      worker.mockRestore();
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it("bypasses optional history capacity waiting when a three-second turn leaves no response headroom", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"] });
    const messages = historyMessages(3, "three-second turn deadline history");
    vi.mocked(fingerprintMessage).mockClear();
    const capacity = createDeferred();
    const worker = vi
      .spyOn(promptPool(), "run")
      .mockRejectedValue(overloadedError(capacity.promise));
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});

    try {
      const startedAt = performance.now();
      const turnDeadlineAtMs = Date.now() + 3_000;
      let done = false;
      const pending = preparePromptCacheHistory(messages, undefined, false, turnDeadlineAtMs).then(
        () => {
          done = true;
        },
      );
      const settled = Promise.allSettled([pending]);
      await vi.advanceTimersByTimeAsync(0);

      expect(done).toBe(true);
      expect(performance.now() - startedAt).toBe(0);
      expect(worker).toHaveBeenCalledTimes(1);
      expect(worker.mock.calls[0]?.[1]?.timeoutMs).toBeUndefined();
      expect(vi.mocked(fingerprintMessage)).toHaveBeenCalledTimes(3);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.[0]).toMatch(
        /worker is busy and the turn has too little time to wait/,
      );
      expect(warn.mock.calls[0]?.[0]).not.toMatch(/capacity saturated/);
      await settled;
    } finally {
      await vi.advanceTimersByTimeAsync(2_000);
      capacity.resolve();
      worker.mockRestore();
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it("charges elapsed history discovery against the caller's capacity wait deadline", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"] });
    let clockMs = 1_000_000;
    const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => clockMs);
    const baseMessages = historyMessages(3, "discovery budget history");
    vi.mocked(fingerprintMessage).mockClear();
    let discoveryAdvanced = false;
    const messages = new Proxy(baseMessages, {
      get(target, prop, receiver) {
        if (prop === Symbol.iterator) {
          return function* () {
            if (!discoveryAdvanced) {
              discoveryAdvanced = true;
              clockMs += 500;
            }
            yield* target;
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const capacity = createDeferred();
    const worker = vi
      .spyOn(promptPool(), "run")
      .mockRejectedValue(overloadedError(capacity.promise));
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});

    try {
      const capacityWaitDeadlineAtMs = clockMs + 1_250;
      let done = false;
      const pending = preparePromptCacheHistoryCore(
        messages,
        undefined,
        false,
        capacityWaitDeadlineAtMs,
      ).then(() => {
        done = true;
      });
      const settled = Promise.allSettled([pending]);
      await vi.advanceTimersByTimeAsync(0);

      expect(discoveryAdvanced).toBe(true);
      expect(done).toBe(false);
      expect(worker).toHaveBeenCalledTimes(1);

      clockMs += 749;
      await vi.advanceTimersByTimeAsync(749);
      expect(done).toBe(false);

      clockMs += 1;
      await vi.advanceTimersByTimeAsync(1);
      await vi.advanceTimersByTimeAsync(0);
      expect(done).toBe(true);
      expect(clockMs - capacityWaitDeadlineAtMs).toBe(0);
      expect(worker).toHaveBeenCalledTimes(1);
      expect(vi.mocked(fingerprintMessage)).toHaveBeenCalledTimes(3);
      await settled;
    } finally {
      capacity.resolve();
      nowSpy.mockRestore();
      worker.mockRestore();
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it("bypasses optional history capacity waiting during checkpoint summary requests", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"] });
    const messages = historyMessages(3, "checkpoint summary history");
    vi.mocked(fingerprintMessage).mockClear();
    const capacity = createDeferred();
    const worker = vi
      .spyOn(promptPool(), "run")
      .mockRejectedValue(overloadedError(capacity.promise));
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});

    try {
      const startedAt = performance.now();
      const turnDeadlineAtMs = Date.now() + 30_000;
      let done = false;
      const pending = checkpointSummaryRequest.run(true, () =>
        preparePromptCacheHistory(messages, undefined, false, turnDeadlineAtMs).then(() => {
          done = true;
        }),
      );
      const settled = Promise.allSettled([pending]);
      await vi.advanceTimersByTimeAsync(0);

      expect(done).toBe(true);
      expect(performance.now() - startedAt).toBe(0);
      expect(worker).toHaveBeenCalledTimes(1);
      expect(worker.mock.calls[0]?.[1]?.timeoutMs).toBeUndefined();
      expect(vi.mocked(fingerprintMessage)).toHaveBeenCalledTimes(3);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.[0]).toMatch(
        /worker is busy; preparing checkpoint summary history locally/,
      );
      expect(warn.mock.calls[0]?.[0]).not.toMatch(/too little time/);
      expect(warn.mock.calls[0]?.[0]).not.toMatch(/capacity saturated/);
      await settled;
    } finally {
      await vi.advanceTimersByTimeAsync(2_000);
      capacity.resolve();
      worker.mockRestore();
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it("keeps the full history capacity wait when the remaining turn budget absorbs it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"] });
    const messages = historyMessages(3, "affordable turn deadline history");
    vi.mocked(fingerprintMessage).mockClear();
    const capacity = createDeferred();
    const worker = vi
      .spyOn(promptPool(), "run")
      .mockRejectedValue(overloadedError(capacity.promise));
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});

    try {
      const startedAt = performance.now();
      const turnDeadlineAtMs = Date.now() + 25_000;
      let done = false;
      const pending = preparePromptCacheHistory(messages, undefined, false, turnDeadlineAtMs).then(
        () => {
          done = true;
        },
      );
      const settled = Promise.allSettled([pending]);
      await vi.advanceTimersByTimeAsync(1_999);
      expect(worker).toHaveBeenCalledTimes(1);
      expect(done).toBe(false);
      expect(vi.mocked(fingerprintMessage)).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      await pending;

      expect(done).toBe(true);
      expect(performance.now() - startedAt).toBe(2_000);
      expect(Date.now()).toBe(turnDeadlineAtMs - 23_000);
      expect(worker).toHaveBeenCalledTimes(1);
      expect(vi.mocked(fingerprintMessage)).toHaveBeenCalledTimes(3);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.[0]).toMatch(/still saturated after wait/);
      await settled;
    } finally {
      capacity.resolve();
      worker.mockRestore();
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it("preserves history first admission when the turn deadline is already spent", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"] });
    const messages = historyMessages(3, "spent turn deadline history");
    vi.mocked(fingerprintMessage).mockClear();
    const capacity = createDeferred();
    const worker = vi
      .spyOn(promptPool(), "run")
      .mockRejectedValue(overloadedError(capacity.promise));
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});

    try {
      const pending = preparePromptCacheHistory(messages, undefined, false, Date.now() - 10);
      await vi.advanceTimersByTimeAsync(0);
      await pending;

      expect(worker).toHaveBeenCalledTimes(1);
      expect(worker.mock.calls[0]?.[1]?.timeoutMs).toBeUndefined();
      expect(vi.mocked(fingerprintMessage)).toHaveBeenCalledTimes(3);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.[0]).toMatch(
        /worker is busy and the turn has too little time to wait/,
      );
      expect(warn.mock.calls[0]?.[0]).not.toMatch(/capacity saturated/);
    } finally {
      capacity.resolve();
      worker.mockRestore();
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it("stops waiting on history abort without local fallback or later batches", async () => {
    const messages = historyMessages(130, "history abort");
    const capacity = createDeferred();
    const controller = new AbortController();
    const abortReason = new Error("history capacity wait cancelled");
    const worker = vi
      .spyOn(promptPool(), "run")
      .mockRejectedValue(overloadedError(capacity.promise));

    try {
      const pending = preparePromptCacheHistory(messages, controller.signal);
      const outcome = Promise.allSettled([pending]);
      await vi.waitFor(() => expect(worker).toHaveBeenCalledTimes(1));
      await delay(10);

      controller.abort(abortReason);

      await expect(pending).rejects.toBe(abortReason);
      expect(vi.mocked(fingerprintMessage)).not.toHaveBeenCalled();
      expect(worker).toHaveBeenCalledTimes(1);
      expect(messages.every((message) => !messageFingerprints.has(message))).toBe(true);
      capacity.resolve();
      await delay(10);
      expect(worker).toHaveBeenCalledTimes(1);
      expect(vi.mocked(fingerprintMessage)).not.toHaveBeenCalled();
      await outcome;
    } finally {
      capacity.resolve();
      worker.mockRestore();
    }
  });

  it.each([
    ["unavailable", new WorkerTaskError("worker unavailable", "unavailable"), /unavailable/],
    ["failed", new WorkerTaskError("worker failed", "failed"), /unavailable/],
    ["timeout", new WorkerTaskError("worker timed out", "timeout"), /timed out/],
    ["plain error", new Error("ordinary preparation failure"), /unavailable/],
    [
      "oversized overloaded without capacityAvailable",
      overloadedError(),
      /exceeds worker capacity/,
    ],
  ])(
    "does not capacity-wait history on %s and logs accurate cause",
    async (_label, failure, expectedLog) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      const messages = historyMessages(130, "history non-capacity");
      const worker = vi.spyOn(promptPool(), "run").mockRejectedValue(failure);
      const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
      try {
        const startedAt = performance.now();
        await preparePromptCacheHistory(messages);
        expect(performance.now() - startedAt).toBe(0);
        expect(worker).toHaveBeenCalledTimes(2);
        expect(vi.mocked(fingerprintMessage)).toHaveBeenCalledTimes(130);
        expect(warn).toHaveBeenCalledTimes(2);
        for (const call of warn.mock.calls) {
          expect(call[0]).toMatch(expectedLog);
        }
        for (const message of messages) {
          expect(messageFingerprints.has(message)).toBe(true);
        }
      } finally {
        worker.mockRestore();
        warn.mockRestore();
        vi.useRealTimers();
      }
    },
  );
});

describe("shared worker pool saturation integration", () => {
  const workerUrl = resolveRuntimeProcessEntrypointUrl("providerPromptState");

  function startBlocker() {
    const gate = createDeferred();
    const blockerController = new AbortController();
    const blockerPool = new WorkerTaskPool<PromptPreparationTask, PromptPreparationResult>({
      workerUrl,
      sharedCompute: true,
      maxWorkers: 1,
      idleTimeoutMs: 0,
    });
    const task = blockerPool.run(
      async () => {
        await gate.promise;
        return { payload: { input: "blocker" }, encode: false };
      },
      { inputBytes: DEFAULT_WORKER_PENDING_BYTES, signal: blockerController.signal },
    );
    expect(blockerPool.getSnapshot().pendingTasks).toBe(1);
    expect(getWorkerComputeCapacity().getSnapshot().pendingBytes).toBe(
      DEFAULT_WORKER_PENDING_BYTES,
    );
    const pool = resolveGlobalSingleton<
      WorkerTaskPool<PromptPreparationTask, PromptPreparationResult>
    >(Symbol.for("openclaw.providerPromptHashPool"), () => {
      throw new Error("Expected provider prompt hash pool");
    });
    const runSpy = vi.spyOn(pool, "run");
    let released = false;
    const freeBudget = () => {
      if (!released) {
        released = true;
        blockerController.abort(new Error("release shared budget"));
        gate.resolve();
      }
    };
    return {
      runSpy,
      async release() {
        freeBudget();
        await Promise.allSettled([task]);
        await vi.waitFor(() => expect(blockerPool.getSnapshot().pendingTasks).toBe(0));
      },
      async close() {
        freeBudget();
        await Promise.allSettled([task]);
        runSpy.mockRestore();
        await blockerPool.close();
      },
    };
  }

  beforeEach(() => {
    vi.mocked(prepareProviderPrompt).mockClear();
    vi.mocked(fingerprintMessage).mockClear();
  });

  it("runs provider prompt on the worker after real shared budget capacity recovers", async () => {
    const blocker = startBlocker();
    const payload = { input: "real shared provider capacity 🦞".repeat(128), model: model.id };
    const expected = prepareProviderPrompt({ payload, encode: false });
    vi.mocked(prepareProviderPrompt).mockClear();
    const workerRun = blocker.runSpy;
    const controller = new AbortController();
    try {
      const promptState: ProviderPromptState = {};
      const wrapped = observe(promptState, async (_model, _context, options) => {
        await options?.onPayload?.(payload, model);
        return createResultStream("stop");
      });
      let done = false;
      const pending = activeFirstEventWatchdog
        .run(
          {
            get deadlineAtMs() {
              return Date.now() + 30_000;
            },
            get remainingMs() {
              return 30_000;
            },
            capacityWaitMs: SESSION_READ_CAPACITY_WAIT_MS,
            get remainingCapacityWaitMs() {
              return SESSION_READ_CAPACITY_WAIT_MS;
            },
            deferDeadlineBy() {},
          },
          () =>
            wrapped(model, context, {
              signal: controller.signal,
              firstEventTimeoutMs: 30_000,
            } as Parameters<StreamFn>[2]),
        )
        .then((value) => {
          done = true;
          return value;
        });
      const settled = Promise.allSettled([pending]);
      await vi.waitFor(() => expect(workerRun).toHaveBeenCalledTimes(1));

      expect(done).toBe(false);
      expect(workerRun).toHaveBeenCalledTimes(1);
      expect(vi.mocked(prepareProviderPrompt)).not.toHaveBeenCalled();

      await blocker.release();
      await pending;

      expect(done).toBe(true);
      expect(workerRun.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(vi.mocked(prepareProviderPrompt)).not.toHaveBeenCalled();
      expect(promptState.lastAttempt?.digest).toBe(expected.digest);
      await settled;
    } finally {
      controller.abort();
      await blocker.close();
    }
  }, 30_000);

  it("runs prompt history on the worker after real shared budget capacity recovers", async () => {
    const blocker = startBlocker();
    const makeMessages = () =>
      Array.from({ length: 2 }, (_, index) => {
        const message: Message = {
          role: "user",
          content: `real shared history ${index} ${"shared saturation ".repeat(32)}`,
          timestamp: index + 1,
        };
        freezeJsonSnapshot(message);
        return message;
      });
    const expectedPacked = makeMessages().map((message) => fingerprintMessage(message).packed);
    vi.mocked(fingerprintMessage).mockClear();
    const messages = makeMessages();
    try {
      let done = false;
      const pending = preparePromptCacheHistory(messages).then(() => {
        done = true;
      });
      const settled = Promise.allSettled([pending]);
      await vi.waitFor(() => expect(blocker.runSpy).toHaveBeenCalledTimes(1));

      expect(done).toBe(false);
      expect(vi.mocked(fingerprintMessage)).not.toHaveBeenCalled();

      await blocker.release();
      await pending;

      expect(done).toBe(true);
      expect(vi.mocked(fingerprintMessage)).not.toHaveBeenCalled();
      expect(messages.map((message) => messageFingerprints.get(message)?.packed)).toEqual(
        expectedPacked,
      );
      await settled;
    } finally {
      await blocker.close();
    }
  }, 30_000);
});
