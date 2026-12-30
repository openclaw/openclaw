import { fileURLToPath } from "node:url";
import { createApiRegistry, createLlmRuntime } from "@openclaw/ai";
import type { AssistantMessage, Context, SimpleStreamOptions } from "@openclaw/llm-core";
import { setStreamTimingInterest } from "@openclaw/llm-core/event-stream";
import { afterEach, expect, it, vi } from "vitest";
import { runNodeScript } from "../../test/helpers/run-node-script.js";
import * as providerHttp from "../agents/provider-transport-dispatcher-pool.js";
import { buildGuardedModelFetch } from "../agents/provider-transport-fetch.js";
import { makeAgentAssistantMessage } from "../agents/test-helpers/agent-message-fixtures.js";
import { makeProviderModelFixture } from "../agents/test-helpers/provider-model-fixture.js";
import { attachModelProviderRuntimePluginHandle } from "../plugins/provider-hook-runtime.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import { bindModelLlmRuntime } from "./model-runtime-binding.js";
import { withModelTransportContext } from "./model-transport-context.js";
import { admitProviderRateLimitStream } from "./provider-rate-limit-stream.js";
import {
  claimTargetedProbeFetch,
  createProviderRateLimitRequest,
  withProviderRateLimitRetryDeadline,
  withTargetedRateLimitProbe,
} from "./provider-rate-limit.js";
import { complete, completeSimple, stream, streamSimple } from "./stream.js";
import { createAssistantMessageEventStream } from "./utils/event-stream.js";

afterEach(() => vi.useRealTimers());
const emptyContext: Context = { messages: [] };

it.each([
  "off",
  "metrics",
  "traced",
  "buffered",
  "result only",
  "result driven",
  "opaque result",
  "opaque ended",
  "rejected",
  "recovered",
  "recovered end",
  "recovered missing end",
  "drained",
  "terminal only",
  "no terminal",
  "late content",
  "unstamped text",
  "passive end",
  "queued whitespace",
  "unstamped recovery",
  "end only",
  "failed",
] as const)("isolated completion timing: %s", async (mode) => {
  const { model, message, providerStream } = createCompletionRuntime();
  const { completeWithPreparedSimpleCompletionModel } =
    await import("../agents/simple-completion-execution.js");
  const {
    onTrustedInternalDiagnosticEvent,
    resetDiagnosticEventsForTest,
    setDiagnosticsEnabledForProcess,
    waitForDiagnosticEventsDrained,
  } = await import("../infra/diagnostic-events.js");
  const origin = 1_800_000_000_000;
  const calls: unknown[] = [];
  const rejected = mode === "rejected";
  const opaque = mode === "opaque result" || mode === "opaque ended";
  const failed = mode === "failed" || rejected;
  const unstamped = mode === "unstamped recovery";
  const prebuilt =
    mode === "passive end" || mode === "unstamped text" || unstamped
      ? createAssistantMessageEventStream()
      : undefined;
  if (prebuilt && (unstamped || mode === "unstamped text")) {
    setStreamTimingInterest(prebuilt, false);
  }
  let providerFailure: unknown;
  const final = failed
    ? { ...message, stopReason: "error" as const, errorMessage: "provider failed" }
    : message;
  const enabled = mode !== "off";
  resetDiagnosticEventsForTest();
  setDiagnosticsEnabledForProcess(enabled);
  const stop = enabled
    ? onTrustedInternalDiagnosticEvent(
        (event) => {
          if (event.type === "model.call.completed" || event.type === "model.call.error") {
            calls.push(event);
          }
        },
        {
          include: ["model.call.completed", "model.call.error"],
          includeOutputTiming: mode !== "metrics",
        },
      )
    : undefined;
  using clock = vi.spyOn(Date, "now").mockReturnValue(origin);
  let clockReads = 0;
  let timingWrites = 0;
  providerStream.mockImplementationOnce(() => {
    const output = prebuilt ?? createAssistantMessageEventStream();
    const produce = () => {
      if (mode === "result only" || opaque) {
        return;
      }

      clock.mockReturnValue(origin + 20);
      output.push({ type: "start", partial: message });
      if (mode === "late content") {
        message.content = [];
      }
      if (mode === "terminal only" || mode === "late content" || unstamped) {
        clock.mockReturnValue(origin + 100);
        output.push(
          unstamped
            ? {
                type: "error",
                reason: "error",
                error: { ...message, stopReason: "error", errorMessage: "discarded" },
              }
            : { type: "done", reason: "stop", message },
        );
        return;
      }
      if (mode === "queued whitespace") {
        message.content = [{ type: "text", text: "  configured" }];
        output.push({ type: "text_delta", contentIndex: 0, delta: "  ", buffered: true });
      }
      clock.mockReturnValue(origin + 60);
      const before = clock.mock.calls.length;
      const writes = vi.spyOn(WeakMap.prototype, "set");
      try {
        for (const delta of "configured") {
          output.push({
            type: "text_delta",
            contentIndex: 0,
            delta,
            ...(mode === "buffered" ? { buffered: true as const } : {}),
          });
        }
        clockReads = clock.mock.calls.length - before;
        timingWrites = writes.mock.calls.filter(
          ([event]) => typeof event === "object" && "type" in event && event.type === "text_delta",
        ).length;
      } finally {
        writes.mockRestore();
      }
      clock.mockReturnValue(origin + 100);
      if (mode === "recovered end" || mode === "recovered missing end") {
        output.end(
          mode === "recovered end"
            ? { ...message, stopReason: "error", errorMessage: "failed end" }
            : undefined,
        );
        return;
      }
      if (mode === "no terminal") {
        return;
      }
      if (rejected) {
        output.end();
        return;
      }
      if (mode === "end only" || mode === "result driven" || mode === "passive end") {
        output.end(final);
        return;
      }
      output.push(
        mode === "recovered"
          ? {
              type: "error",
              reason: "error",
              error: { ...message, stopReason: "error", errorMessage: "recovered" },
            }
          : failed
            ? { type: "error", reason: "error", error: final }
            : { type: "done", reason: "stop", message },
      );
    };
    if (mode === "passive end") {
      runInDetachedAsyncContext(produce);
    } else if (mode !== "result driven") {
      produce();
    }
    if (mode === "result only" || mode === "opaque ended") {
      output.end(final);
    }
    const result = output.result.bind(output);
    const iterate = output[Symbol.asyncIterator].bind(output);
    let invoked = false;
    output[Symbol.asyncIterator] = () => {
      if (opaque || (mode === "result driven" && !invoked)) {
        throw new Error("cannot iterate before producer completion");
      }
      return iterate();
    };
    output.result = async () => {
      if (invoked) {
        throw new Error("duplicate completion");
      }
      invoked = true;
      if (mode === "result driven") {
        produce();
      }
      clock.mockReturnValue(origin + 750);
      if (mode === "drained") {
        for await (const event of output) {
          if (event.type === "done") {
            expect(event.message).toBe(final);
          }
        }
      }
      if (mode === "late content") {
        message.content = [{ type: "text", text: "configured" }];
      }
      if (
        mode === "opaque result" ||
        mode.startsWith("recovered") ||
        mode === "no terminal" ||
        unstamped
      ) {
        return final;
      }
      try {
        return await result();
      } catch (error) {
        providerFailure = error;
        throw error;
      }
    };
    return output;
  });
  try {
    const pending = completeWithPreparedSimpleCompletionModel({
      model,
      auth: { apiKey: "synthetic", source: "test", mode: "api-key" },
      context: emptyContext,
      purpose: "session-activity-summary",
    });
    if (rejected) {
      const error = await pending.catch((reason: unknown) => reason);
      expect(error).toBeInstanceOf(Error);
      expect(error).toBe(providerFailure);
    } else {
      expect(await pending).toBe(final);
    }
    expect(providerStream).toHaveBeenCalledTimes(1);
    await waitForDiagnosticEventsDrained();
    if (enabled) {
      if (rejected) {
        expect.soft(calls[0]).not.toHaveProperty("timeToFirstByteMs");
        expect.soft(calls[0]).not.toHaveProperty("responseStreamBytes");
      } else {
        expect.soft(calls[0]).toMatchObject({
          timeToFirstByteMs: 750,
          responseStreamBytes: Buffer.byteLength(JSON.stringify(final)),
        });
      }
    }
    if (!enabled || mode === "metrics") {
      expect({ clockReads, timingWrites }).toEqual({ clockReads: 0, timingWrites: 0 });
      if (enabled) {
        expect(calls).toMatchObject([{ type: "model.call.completed" }]);
        expect(calls[0]).not.toHaveProperty("timeToFirstTokenMs");
      }
      return;
    }
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      type: failed ? "model.call.error" : "model.call.completed",
      durationMs: 750,
      purpose: "session-activity-summary",
    });
    if (
      mode === "result only" ||
      opaque ||
      mode === "buffered" ||
      mode === "terminal only" ||
      mode === "unstamped text" ||
      mode === "late content" ||
      unstamped
    ) {
      expect(calls[0]).toHaveProperty(
        "timeToFirstTokenUpperBoundMs",
        mode === "buffered"
          ? 60
          : mode === "terminal only" || mode === "unstamped text"
            ? 100
            : 750,
      );
      expect(calls[0]).not.toHaveProperty("timeToFirstTokenMs");
    } else {
      expect(calls[0]).toHaveProperty("timeToFirstTokenMs", 60);
      expect(calls[0]).not.toHaveProperty("timeToFirstTokenUpperBoundMs");
    }
    if (
      mode === "passive end" ||
      mode === "queued whitespace" ||
      mode === "traced" ||
      mode === "end only" ||
      mode === "result driven" ||
      mode === "drained"
    ) {
      expect(calls[0]).toHaveProperty("generationDurationMs", 40);
    } else {
      expect(calls[0]).not.toHaveProperty("generationDurationMs");
    }
  } finally {
    stop?.();
    resetDiagnosticEventsForTest();
  }
});

function responseStream(message: AssistantMessage, emit = true) {
  const output = createAssistantMessageEventStream();
  if (emit) {
    output.push(
      message.stopReason === "error"
        ? { type: "error", reason: "error", error: message }
        : { type: "done", reason: "stop", message },
    );
  }
  output.end(emit ? undefined : message);
  return output;
}

function createCompletionRuntime(wrap = false) {
  const registry = createApiRegistry();
  const runtime = createLlmRuntime(registry);
  const model = makeProviderModelFixture({
    api: "test-runtime-host-api",
    provider: "test-runtime-host",
    id: "test-runtime-host-model",
    baseUrl: "https://example.test",
  });
  const message = makeAgentAssistantMessage({
    content: [{ type: "text", text: "configured" }],
    api: model.api,
    provider: model.provider,
    model: model.id,
  });
  const providerStream = vi.fn((..._args: Parameters<typeof streamSimple>) =>
    responseStream(message),
  );
  registry.registerApiProvider({
    api: model.api,
    stream: providerStream,
    streamSimple: providerStream,
  });
  const boundModel = bindModelLlmRuntime(
    wrap
      ? attachModelProviderRuntimePluginHandle(model, {
          provider: model.provider,
          plugin: {
            id: model.provider,
            label: "Completion fixture",
            auth: [],
            wrapSimpleCompletionStreamFn: ({ streamFn }) =>
              streamFn &&
              ((target, context, options) =>
                streamFn(target, context, {
                  ...options,
                  headers: { ...options?.headers, "x-runtime-host": "prepared" },
                })),
          },
        })
      : model,
    runtime,
  );
  const run = (options?: SimpleStreamOptions, assertCurrent?: () => void) =>
    completeSimple(boundModel, emptyContext, options, assertCurrent);
  const rateLimit = (organization: string, retryAfterMs: number): AssistantMessage => ({
    ...message,
    stopReason: "error",
    retryAfterMs,
    errorMessage: `Rate limit reached in organization org-synthetic-${organization} on tokens per min (TPM).`,
  });
  const limit = (organization: string, retryAfterMs: number) =>
    responseStream(rateLimit(organization, retryAfterMs), false);
  const embedded = async (
    apiKey: string,
    transport = streamSimple,
    signal?: AbortSignal,
    assertCurrent?: () => void,
  ) => {
    const { resolveEmbeddedAgentStream } =
      await import("../agents/embedded-agent-runner/stream-resolution.js");
    return resolveEmbeddedAgentStream({
      model: boundModel,
      llmRuntime: runtime,
      currentStreamFn: transport,
      providerStreamFn: transport,
      sessionId: "seed",
      resolvedApiKey: apiKey,
      signal,
      assertCurrent,
    }).streamFn;
  };
  return { model: boundModel, runtime, message, providerStream, run, limit, rateLimit, embedded };
}

it.each([
  { entry: "stream", floor: 999, sendAt: 999 },
  { entry: "complete", floor: 1000, sendAt: 1000 },
  { entry: "stream", floor: 10_000, sendAt: 0 },
  { entry: "complete", floor: 10_000, sendAt: 0 },
  { entry: "streamSimple", floor: 10_000, sendAt: 0 },
  { entry: "completeSimple", floor: 10_000, sendAt: 0 },
  { entry: "complete", floor: 999, sendAt: null },
  { entry: "complete", floor: 10_000, sendAt: 0, enclosing: "timeoutMs" },
  { entry: "stream", floor: 10_000, sendAt: 0, enclosing: "maxRetryDelayMs" },
] as const)("applies the direct resend policy: %j", async (scenario) => {
  const { entry, floor, sendAt } = scenario;
  const enclosing = "enclosing" in scenario ? scenario.enclosing : undefined;
  const { model, message, run, providerStream, rateLimit } = createCompletionRuntime();
  await run();
  vi.useFakeTimers();
  const key = ["fixture", entry, floor, sendAt, enclosing].join("-");
  const controller = new AbortController();
  const attempts: number[] = [];
  using http = vi
    .spyOn(providerHttp, "fetchWithProviderHttpGuard")
    .mockImplementation(async ({ url }) => {
      attempts.push(performance.now());
      return {
        response: new Response(null, {
          status: attempts.length === 1 ? 400 : performance.now() < floor ? 429 : 200,
        }),
        finalUrl: url,
        release: async () => {},
      };
    });
  const send = buildGuardedModelFetch(model);
  const peer = createProviderRateLimitRequest(model, { apiKey: key });
  const resendStarted = Promise.withResolvers<void>();
  providerStream.mockImplementationOnce((target, _context, options) => {
    const output = createAssistantMessageEventStream();
    const post = () =>
      send(target.baseUrl, {
        method: "POST",
        headers: { authorization: "Bearer " + options?.apiKey },
        signal: options?.signal,
      });
    void (async () => {
      const first = await post();
      await first.text();
      if (first.status !== 400) {
        throw new Error("fixture did not request a replay");
      }
      peer.observe?.(rateLimit(key, floor));
      resendStarted.resolve();
      const replay = await post();
      await replay.text();
      if (!replay.ok) {
        throw new Error("provider returned " + replay.status);
      }
      output.push({ type: "done", reason: "stop", message });
      output.end();
    })().catch((error: unknown) => {
      const failure = {
        ...message,
        stopReason: "error" as const,
        errorMessage: error instanceof Error ? error.message : String(error),
      };
      output.push({ type: "error", reason: "error", error: failure });
      output.end();
      resendStarted.reject(error);
    });
    return output;
  });
  const options = {
    apiKey: key,
    maxRetryDelayMs: enclosing ? 60_000 : 1000,
    timeoutMs: enclosing ? 60_000 : undefined,
    signal: controller.signal,
  };
  const invoke = () =>
    entry === "stream" || entry === "streamSimple"
      ? { stream, streamSimple }[entry](model, emptyContext, options).result()
      : { complete, completeSimple }[entry](model, emptyContext, options);
  const result = enclosing
    ? withModelTransportContext({ requestId: key, [enclosing]: 1000 }, invoke)
    : invoke();
  try {
    await resendStarted.promise;
    await vi.advanceTimersByTimeAsync(0);
    if (sendAt !== 0) {
      await vi.advanceTimersByTimeAsync(floor - 1);
      expect(attempts).toEqual([0]);
    }
    if (sendAt === null) {
      controller.abort(new Error("direct call cancelled"));
      await expect(result).resolves.toMatchObject({
        stopReason: "error",
        errorMessage: "direct call cancelled",
      });
      expect(http).toHaveBeenCalledOnce();
    } else {
      await vi.advanceTimersByTimeAsync(sendAt === 0 ? 0 : 1);
      expect(attempts).toEqual([0, sendAt]);
      if (sendAt === 0) {
        await expect(result).resolves.toMatchObject({
          stopReason: "error",
          errorMessage: "provider returned 429",
        });
      } else {
        await expect(result).resolves.toEqual(message);
      }
    }
  } finally {
    controller.abort();
    await vi.advanceTimersByTimeAsync(floor + 60_000);
  }
});

async function createLimitedRuntime(organization: string, options: SimpleStreamOptions) {
  const fixture = createCompletionRuntime();
  await fixture.run();
  vi.useFakeTimers();
  fixture.providerStream.mockImplementationOnce(() => fixture.limit(organization, 1000));
  await fixture.run(options);
  return fixture;
}

it.each(
  (["prepared", "full"] as const).flatMap((entry) =>
    (["current", "retired", "aborted"] as const).map((authority) => ({ entry, authority })),
  ),
)(
  "checks $authority $entry authority after transport initialization",
  async ({ entry, authority }) => {
    const { model, message, providerStream } = createCompletionRuntime(entry === "prepared");
    const controller = new AbortController();
    const authorityError = new Error("Completion owner retired.");
    let current = true;
    const assertCurrent = () => {
      if (!current) {
        throw authorityError;
      }
    };
    const options = { signal: controller.signal };
    const completion =
      entry === "full"
        ? complete(model, emptyContext, options, assertCurrent)
        : (
            await import("../agents/simple-completion-execution.js")
          ).completeWithPreparedSimpleCompletionModel({
            model,
            auth: { mode: "api-key", source: "test", apiKey: "synthetic-completion-key" },
            context: emptyContext,
            options,
            assertCurrent,
          });
    current = authority !== "retired";
    if (authority === "aborted") {
      controller.abort(authorityError);
    }

    if (authority === "current") {
      await expect(completion).resolves.toEqual(message);
      if (entry === "prepared") {
        expect(providerStream.mock.calls[0]?.[2]).toMatchObject({
          apiKey: "synthetic-completion-key",
          headers: { "x-runtime-host": "prepared" },
        });
      }
    } else {
      await expect(completion).rejects.toBe(authorityError);
      expect(providerStream).not.toHaveBeenCalled();
    }
  },
);
it("leaves unkeyed and inherited stream consumers intact while gating a changed account", async () => {
  const { model, message, rateLimit } = createCompletionRuntime();
  const unkeyed = responseStream(message);
  const iterate = unkeyed[Symbol.asyncIterator];
  const result = unkeyed.result.bind(unkeyed);
  unkeyed.result = result;
  expect(await admitProviderRateLimitStream(model, undefined, () => unkeyed)).toBe(unkeyed);
  expect(unkeyed[Symbol.asyncIterator]).toBe(iterate);
  expect(unkeyed).toHaveProperty("result", result);
  await expect(unkeyed.result()).resolves.toBe(message);

  vi.useFakeTimers();
  const source = responseStream(rateLimit("changed-account", 1000));
  const sourceIterate = source[Symbol.asyncIterator];
  const sourceResult = source.result.bind(source);
  source.result = sourceResult;
  const sameAccount = await admitProviderRateLimitStream(
    model,
    { apiKey: "synthetic-outer-account" },
    async (admittedOptions) => {
      const inherited = await admitProviderRateLimitStream(model, admittedOptions, (forwarded) => {
        expect(forwarded).toBe(admittedOptions);
        return source;
      });
      expect(inherited[Symbol.asyncIterator]).toBe(sourceIterate);
      expect(inherited).toHaveProperty("result", sourceResult);
      const changedOptions = { ...admittedOptions, apiKey: "synthetic-changed-account" };
      return admitProviderRateLimitStream(model, changedOptions, (forwarded) => {
        expect(forwarded).not.toBe(changedOptions);
        expect(forwarded.apiKey).toBe(changedOptions.apiKey);
        return inherited;
      });
    },
  );
  const events = [];
  for await (const event of sameAccount) {
    events.push(event);
  }
  expect(events).toEqual([
    { type: "error", reason: "error", error: rateLimit("changed-account", 1000) },
  ]);
  await expect(sameAccount.result()).resolves.toEqual(rateLimit("changed-account", 1000));
  const start = vi.fn(() => responseStream(message));
  await expect(
    admitProviderRateLimitStream(
      model,
      { apiKey: "synthetic-changed-account", maxRetryDelayMs: 1 },
      start,
    ),
  ).rejects.toMatchObject({ status: 429 });
  expect(start).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(61000);
});

it("paces 30 shared-account sessions once per request and admits interactive work first", async () => {
  const { model, message, providerStream, run, rateLimit, embedded } = createCompletionRuntime();
  await run();
  vi.useFakeTimers();
  vi.setSystemTime(1_700_000_000_000);
  providerStream
    .mockClear()
    .mockImplementationOnce(() =>
      responseStream({ ...rateLimit("priority", 1000), errorCode: "rate_limit_exceeded" }),
    );
  const calls = () => providerStream.mock.calls.map((call) => call[2]?.sessionId ?? "seed");
  const embeddedStream = await embedded("synthetic-priority-key");
  const seed = await embeddedStream(model, emptyContext);
  await expect(seed.result()).resolves.toMatchObject({ stopReason: "error" });
  await run({ apiKey: "unrelated-account-key", sessionId: "other-account" });
  const background = Array.from({ length: 20 }, (_, index) =>
    run({ apiKey: "synthetic-priority-key", sessionId: `background-${index}` }),
  );
  const stoppedWaiting = vi.fn();
  const onRateLimitWait = vi.fn(() => stoppedWaiting);
  const interactive = Array.from({ length: 10 }, (_, index) =>
    withModelTransportContext(
      {
        requestId: `interactive-${index}`,
        priority: "interactive",
        onRateLimitWait,
      },
      async () =>
        (
          await embeddedStream(model, emptyContext, {
            apiKey: "synthetic-priority-key",
            sessionId: `interactive-${index}`,
          })
        ).result(),
    ),
  );
  await vi.advanceTimersByTimeAsync(999);
  expect(calls()).toEqual(["seed", "other-account"]);
  expect(onRateLimitWait).toHaveBeenCalledTimes(10);
  expect(onRateLimitWait).toHaveBeenCalledWith(Date.now() + 1);
  await vi.advanceTimersByTimeAsync(1);
  expect(calls()).toEqual(["seed", "other-account", "interactive-0"]);
  expect(stoppedWaiting).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(7500);
  await expect(Promise.all([...background, ...interactive])).resolves.toEqual(
    Array.from({ length: 30 }, () => message),
  );
  expect(calls().slice(2)).toEqual([
    ...Array.from({ length: 10 }, (_, index) => `interactive-${index}`),
    ...Array.from({ length: 20 }, (_, index) => `background-${index}`),
  ]);
  expect(stoppedWaiting).toHaveBeenCalledTimes(10);

  await vi.advanceTimersByTimeAsync(60_000 - performance.now());
  const active = run({ apiKey: "synthetic-priority-key" });
  await vi.advanceTimersByTimeAsync(0);
  await active;
  await vi.advanceTimersByTimeAsync(1001);
  const recovered = [0, 1].map(() => run({ apiKey: "synthetic-priority-key" }));
  await vi.advanceTimersByTimeAsync(0);
  expect(calls()).toHaveLength(35);
  await Promise.all(recovered);
});

it("shares TPM waits across runs of one model without delaying another model on the same organization", async () => {
  const { model, runtime, message, providerStream, run, limit } = createCompletionRuntime();
  await run();
  vi.useFakeTimers();
  vi.setSystemTime(1_700_000_000_000);
  const options = {
    apiKey: "synthetic-model-scoped-key",
    headers: { "OpenAI-Organization": "org-synthetic-model-scoped" },
  };
  providerStream.mockImplementationOnce(() => limit("model-scoped", 1000));
  await run(options);
  vi.setSystemTime(Date.now() + 90_000);
  providerStream.mockClear();
  const primary = withProviderRateLimitRetryDeadline(performance.now() + 1200, () =>
    run({ ...options, sessionId: "another-primary-run" }),
  );
  const primaryOutcome = Promise.allSettled([primary]);
  const fallbackModel = bindModelLlmRuntime({ ...model, id: "fallback-sibling" }, runtime);
  const fallback = completeSimple(fallbackModel, emptyContext, {
    ...options,
    sessionId: "fallback-run",
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(providerStream.mock.calls.map((call) => call[2]?.sessionId)).toEqual(["fallback-run"]);
  await expect(fallback).resolves.toEqual(message);
  await vi.advanceTimersByTimeAsync(999);
  expect(providerStream).toHaveBeenCalledOnce();
  vi.setSystemTime(Date.now() - 180_000);
  await vi.advanceTimersByTimeAsync(1);
  await expect(primaryOutcome).resolves.toEqual([{ status: "fulfilled", value: message }]);
  expect(providerStream).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(60_000);
});

it("merges credentials identified by the same organization and extends queued waits", async () => {
  const { message, providerStream, run, limit } = await createLimitedRuntime("merge", {
    apiKey: "merge-first-key",
  });
  const first = run({ apiKey: "merge-first-key" });
  await vi.advanceTimersByTimeAsync(100);
  providerStream.mockImplementationOnce(() => limit("merge", 2000));
  await run({ apiKey: "merge-second-key" });
  const second = run({ apiKey: "merge-second-key" });
  providerStream.mockClear();
  await vi.advanceTimersByTimeAsync(1999);
  expect(providerStream).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(providerStream).toHaveBeenCalledOnce();
  expect(providerStream.mock.calls[0]?.[2]?.apiKey).toBe("merge-first-key");
  await vi.advanceTimersByTimeAsync(250);
  await expect(Promise.all([first, second])).resolves.toEqual([message, message]);
  await vi.advanceTimersByTimeAsync(60_000);
});

it("spends a targeted admission once and retires only the verified floor", async () => {
  const { model, message } = createCompletionRuntime();
  const options = { apiKey: "synthetic-targeted-key" };
  const request = () => createProviderRateLimitRequest(model, options);
  const limited = {
    ...message,
    stopReason: "error" as const,
    errorMessage: "429 Too many requests",
    retryAfterMs: 3_600_000,
  };
  const prior = request();
  prior.observe?.(limited);
  const verify = (after?: () => void | Promise<void>, bearer = options.apiKey) =>
    withTargetedRateLimitProbe({ matchesBearer: (sent) => sent === options.apiKey }, async () => {
      const admission = request();
      await admission.wait();
      await admission.runWithSendLimit((admittedOptions) =>
        createProviderRateLimitRequest(model, admittedOptions).wait(),
      );
      claimTargetedProbeFetch(model, { authorization: `Bearer ${bearer}` });
      await after?.();
    });
  await expect(request().wait()).rejects.toMatchObject({ status: 429 });
  await expect(verify(undefined, "other-account")).rejects.toThrow("saved bearer credential");
  await expect(verify(() => request().wait())).rejects.toThrow("second provider request");
  await expect(verify(() => claimTargetedProbeFetch(model, {}))).rejects.toThrow("unadmitted");
  await expect(verify(() => prior.observe?.({ ...limited, retryAfterMs: 30_000 }))).rejects.toThrow(
    "new limit",
  );
  await expect(request().wait()).rejects.toMatchObject({ status: 429 });
  await verify();
  await expect(request().wait()).resolves.toBeUndefined();
});

it.each([
  ["explicit-organization", "429 Too many requests"],
  ["organization-tpm", "Rate limit reached in organization on tokens per minute (TPM)."],
  ["organization-quota", "This request would exceed your organization's rate limit."],
  ["queued-account", "429 Too many requests"],
])("preserves a %s rate limit during a targeted check", async (scope, errorMessage) => {
  const { model, message } = createCompletionRuntime();
  const options = {
    apiKey: `synthetic-protected-${scope}`,
    headers:
      scope === "explicit-organization" ? { "OpenAI-Organization": "org-protected" } : undefined,
  };
  const request = createProviderRateLimitRequest(model, options);
  request.observe?.({ ...message, stopReason: "error", errorMessage, retryAfterMs: 3_600_000 });
  const controller = new AbortController();
  const ordinary =
    scope === "queued-account"
      ? createProviderRateLimitRequest(model, {
          ...options,
          signal: controller.signal,
          maxRetryDelayMs: 0,
        }).wait()
      : undefined;
  await expect(
    withTargetedRateLimitProbe({ matchesBearer: () => false }, () => request.wait()),
  ).rejects.toMatchObject({
    status: 429,
  });
  if (ordinary) {
    controller.abort();
    await expect(ordinary).rejects.toThrow();
  }
});

it("returns excessive shared floors to failover, including a floor extended while queued", async () => {
  const options = { apiKey: "synthetic-cap-key", maxRetryDelayMs: 1500 };
  const { model, message, providerStream, run, limit } = await createLimitedRuntime("cap", options);
  const queued = run(options);
  const queuedProof = expect(queued).rejects.toMatchObject({ reason: "rate_limit", status: 429 });
  await vi.advanceTimersByTimeAsync(1);
  providerStream.mockImplementationOnce(() => limit("cap", 90_000));
  await run({ apiKey: "synthetic-cap-second-key" });
  await queuedProof;
  providerStream.mockClear();

  await expect(run({ apiKey: options.apiKey })).rejects.toMatchObject({
    reason: "rate_limit",
    status: 429,
    message: expect.stringContaining("Retry-After: 90 seconds"),
  });
  await expect(streamSimple(model, emptyContext, options).result()).resolves.toMatchObject({
    stopReason: "error",
    errorMessage: expect.stringContaining("Retry-After: 90 seconds"),
  });
  expect(providerStream).not.toHaveBeenCalled();
  const uncapped = run({ ...options, maxRetryDelayMs: 0 });
  await vi.advanceTimersByTimeAsync(89_999);
  expect(providerStream).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await expect(uncapped).resolves.toEqual(message);
  expect(providerStream).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(60_000);
});

it("bounds retry admission while shared floors extend and interactive peers remain queued", async () => {
  const options = { apiKey: "synthetic-deadline-key" };
  const { providerStream, run, limit } = await createLimitedRuntime("deadline", options);
  providerStream.mockClear();
  const retry = withProviderRateLimitRetryDeadline(performance.now() + 1200, () =>
    run({ ...options, sessionId: "bounded-retry" }),
  );
  const failed = expect(retry).rejects.toMatchObject({ reason: "rate_limit", status: 429 });
  await vi.advanceTimersByTimeAsync(100);
  providerStream.mockImplementationOnce(() => limit("deadline", 1000));
  await run({ apiKey: "synthetic-deadline-second-key" });
  const peers = Array.from({ length: 5 }, (_, index) =>
    withModelTransportContext({ requestId: `peer-${index}`, priority: "interactive" }, () =>
      run({ ...options, sessionId: `peer-${index}` }),
    ),
  );
  await vi.advanceTimersByTimeAsync(1100);
  await failed;
  expect(providerStream.mock.calls.some((call) => call[2]?.sessionId === "bounded-retry")).toBe(
    false,
  );
  await vi.advanceTimersByTimeAsync(2000);
  await Promise.all(peers);
  await vi.advanceTimersByTimeAsync(60_000);
});

it("cancels admission and rechecks authority without sending queued requests", async () => {
  const options = { apiKey: "synthetic-cancel-key" };
  const { model, providerStream, run, embedded } = await createLimitedRuntime("cancel", options);
  providerStream.mockClear();
  const controller = new AbortController();
  const aborted = run({ ...options, signal: controller.signal });
  const abortProof = expect(aborted).rejects.toThrow("stopped");
  const embeddedStream = await embedded(options.apiKey, providerStream, controller.signal);
  const embeddedAbortProof = expect(
    Promise.resolve(embeddedStream(model, emptyContext)),
  ).rejects.toThrow("stopped");
  let current = true;
  const retired = run(options, () => {
    if (!current) {
      throw new Error("retired");
    }
  });
  const retiredProof = expect(retired).rejects.toThrow("retired");
  const retiredStream = await embedded(options.apiKey, providerStream, undefined, () => {
    if (!current) {
      throw new Error("retired stream");
    }
  });
  const retiredStreamProof = expect(
    Promise.resolve(retiredStream(model, emptyContext)),
  ).rejects.toThrow("retired stream");
  await vi.advanceTimersByTimeAsync(1);
  controller.abort(new Error("stopped"));
  current = false;
  await vi.advanceTimersByTimeAsync(1250);
  await Promise.all([abortProof, embeddedAbortProof, retiredProof, retiredStreamProof]);
  expect(providerStream).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(60_000);
});

it("releases callbacks across completion, retry, and abandoned consumption", async ({ signal }) => {
  const result = await runNodeScript(
    [
      "--expose-gc",
      "--import",
      "./scripts/tsx.mjs",
      "scripts/perf/provider-rate-limit-retention.ts",
      "--turns=11",
      "--payload-bytes=8",
    ],
    { ...process.env, NODE_OPTIONS: "" },
    15_000,
    {
      cwd: fileURLToPath(new URL("../../", import.meta.url)),
      signal,
      maxBuffer: 64 * 1024,
      requireProcessTreeExit: process.platform !== "win32",
    },
  );
  expect([result.error, result.status], result.stderr).toEqual([undefined, 0]);
  expect(JSON.parse(result.stdout)).toMatchObject({
    turns: 11,
    retainedCallbacks: 0,
    retainedPayloadBytes: 0,
  });
});
