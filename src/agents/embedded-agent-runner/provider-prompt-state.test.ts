import { hash } from "node:crypto";
import { responsesPromptObserver } from "@openclaw/ai/internal/openai";
import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import {
  createAssistantMessageEventStream,
  type Context,
  type Model,
} from "openclaw/plugin-sdk/llm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { prepareModelRequestBody } from "../../../packages/ai/src/transports/model-request-body.js";
import { createDeferred } from "../../../test/helpers/promise.js";
import { WorkerTaskError, type WorkerTaskPool } from "../../infra/worker-task-pool.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { createZeroUsageFixture } from "../test-helpers/usage-fixtures.js";
import { fingerprintMessage } from "./prompt-cache-history.js";
import { prepareProviderPrompt } from "./provider-prompt-serialization.js";
import {
  clearProviderPromptState,
  getProviderPromptState,
  markLastProviderPromptContextRejected,
  preparePromptCacheHistory,
  type PromptPreparationResult,
  type PromptPreparationTask,
  type ProviderPromptState,
  wrapStreamFnWithProviderPromptState,
} from "./provider-prompt-state.js";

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

  describe("worker capacity wait", () => {
    const getPool = () =>
      resolveGlobalSingleton<WorkerTaskPool<PromptPreparationTask, PromptPreparationResult>>(
        Symbol.for("openclaw.providerPromptHashPool"),
        () => {
          throw new Error("Expected provider prompt state to initialize its worker pool");
        },
      );

    const sendPayload = (
      payload: unknown,
      promptState: ProviderPromptState,
      signal?: AbortSignal,
    ) =>
      observe(promptState, async (_model, _context, options) => {
        await options?.onPayload?.(payload, model);
        return createAssistantMessageEventStream();
      })(model, context, { signal });

    it("waits and retries without inline fallback on transient overload for provider and history", async () => {
      const cap1 = createDeferred();
      const cap2 = createDeferred();
      const blocked1 = createDeferred();
      const blocked2 = createDeferred();
      const prepared = {
        ...prepareProviderPrompt({ payload: { input: "ok" }, encode: false }),
        digest: "worker-digest",
      };
      const msg = Object.freeze({ role: "user" as const, content: "hi", timestamp: 1 });
      const fp = fingerprintMessage({ ...msg });
      let calls = 0;
      const run = vi.spyOn(getPool(), "run").mockImplementation(() => {
        calls += 1;
        if (calls === 1) {
          blocked1.resolve();
          return Promise.reject(
            new WorkerTaskError("busy", "overloaded", { capacityAvailable: cap1.promise }),
          );
        }
        if (calls === 2) {
          return Promise.resolve({ kind: "provider", prompt: prepared });
        }
        if (calls === 3) {
          blocked2.resolve();
          return Promise.reject(
            new WorkerTaskError("busy", "overloaded", { capacityAvailable: cap2.promise }),
          );
        }
        return Promise.resolve({ kind: "history", fingerprints: [fp] });
      });
      try {
        const p1 = sendPayload({ input: "ok" }, state);
        await blocked1.promise;
        expect(state.lastAttempt).toBeUndefined();
        cap1.resolve();
        await p1;
        expect(state.lastAttempt?.digest).toBe("worker-digest");

        const p2 = preparePromptCacheHistory([msg]);
        await blocked2.promise;
        cap2.resolve();
        await p2;
        expect(calls).toBe(4);
      } finally {
        run.mockRestore();
      }
    });

    it("rejects with signal.reason on abort during wait without inline work", async () => {
      const blocked = createDeferred();
      const controller = new AbortController();
      const reason = new Error("caller aborted");
      const run = vi.spyOn(getPool(), "run").mockImplementation(() => {
        blocked.resolve();
        return Promise.reject(
          new WorkerTaskError("busy", "overloaded", {
            capacityAvailable: new Promise<void>(() => {}),
          }),
        );
      });
      try {
        const pending = sendPayload({ input: "abort-me" }, state, controller.signal);
        await blocked.promise;
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 0);
        });
        controller.abort(reason);
        await expect(pending).rejects.toBe(reason);
        expect(state.lastAttempt).toBeUndefined();
      } finally {
        run.mockRestore();
      }
    });

    it("keeps inline fallback when error has no capacityAvailable or after pool close", async () => {
      const cap = createDeferred();
      const blocked = createDeferred();
      let calls = 0;
      const run = vi.spyOn(getPool(), "run").mockImplementation(() => {
        calls += 1;
        if (calls === 1) {
          return Promise.reject(new WorkerTaskError("too large", "overloaded"));
        }
        if (calls === 2) {
          blocked.resolve();
          return Promise.reject(
            new WorkerTaskError("busy", "overloaded", { capacityAvailable: cap.promise }),
          );
        }
        return Promise.reject(new WorkerTaskError("closed", "unavailable"));
      });
      try {
        const oversized = { input: "huge" };
        await sendPayload(oversized, state);
        expect(state.lastAttempt?.digest).toBe(
          prepareProviderPrompt({ payload: oversized, encode: false }).digest,
        );

        const state2: ProviderPromptState = {};
        const pending = sendPayload({ input: "after-close" }, state2);
        await blocked.promise;
        cap.resolve();
        await pending;
        expect(state2.lastAttempt?.digest).toBe(
          prepareProviderPrompt({ payload: { input: "after-close" }, encode: false }).digest,
        );
        expect(calls).toBe(3);

        const controller = new AbortController();
        const normalized = new Error("cancel");
        run.mockImplementationOnce(() => {
          controller.abort("cancel");
          return Promise.reject(normalized);
        });
        await expect(sendPayload({ input: "admitted-abort" }, {}, controller.signal)).rejects.toBe(
          normalized,
        );
      } finally {
        run.mockRestore();
      }
    });
  });
});
