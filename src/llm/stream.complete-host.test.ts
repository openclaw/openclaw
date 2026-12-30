import { fileURLToPath } from "node:url";
import { createApiRegistry, createLlmRuntime } from "@openclaw/ai";
import type { AssistantMessage, Context, SimpleStreamOptions } from "@openclaw/llm-core";
import { afterEach, expect, it, vi } from "vitest";
import { projectProviderError } from "../../packages/ai/src/utils/provider-error.js";
import { readProviderFailure } from "../../packages/ai/src/utils/provider-failure.js";
import { runNodeScript } from "../../test/helpers/run-node-script.js";
import { createProviderHttpError } from "../agents/provider-http-errors.js";
import * as providerHttp from "../agents/provider-transport-dispatcher-pool.js";
import { buildGuardedModelFetch } from "../agents/provider-transport-fetch.js";
import { makeAgentAssistantMessage } from "../agents/test-helpers/agent-message-fixtures.js";
import { makeProviderModelFixture } from "../agents/test-helpers/provider-model-fixture.js";
import { attachModelProviderRuntimePluginHandle } from "../plugins/provider-hook-runtime.js";
import { bindModelLlmRuntime } from "./model-runtime-binding.js";
import { withModelTransportContext } from "./model-transport-context.js";
import { admitProviderRateLimitStream } from "./provider-rate-limit-stream.js";
import {
  claimTargetedProbeFetch,
  createProviderRateLimitRequest,
  getProviderRateLimitState,
  withProviderRateLimitRetryDeadline,
  withTargetedRateLimitProbe,
} from "./provider-rate-limit.js";
import { complete, completeSimple, stream, streamSimple } from "./stream.js";
import { createAssistantMessageEventStream } from "./utils/event-stream.js";

afterEach(() => vi.useRealTimers());
const emptyContext: Context = { messages: [] };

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

it("does not install an account gate from unselected provider retry advice", async () => {
  vi.useFakeTimers();
  const model = {
    id: "fixture-vertex",
    provider: "google-vertex",
    baseUrl: "https://vertex-gate.example.invalid/v1",
  };
  const options = { apiKey: "synthetic-vertex-key" };
  const request = () => createProviderRateLimitRequest(model, options);
  const rawError = {
    status: 429,
    message: "429 Too many requests",
    body: [
      { details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "75s" }] },
      { message: "Too many requests" },
    ],
  };
  const decided = makeAgentAssistantMessage({
    content: [],
    ...projectProviderError(rawError, undefined, null),
  });
  expect(decided.retryAfterMs).toBeUndefined();
  const observer = request().observe;
  expect(observer).toBeDefined();
  observer?.(decided);
  expect(getProviderRateLimitState(model, options)).toBeUndefined();
  await expect(request().wait()).resolves.toBeUndefined();
  const rejection = await createProviderHttpError(
    Response.json(
      { error: { code: "unknown_parameter", param: "mode", message: "Invalid value for mode" } },
      { status: 429, headers: { "retry-after": "75" } },
    ),
    "Google Vertex AI API error",
    { includeRetryFloor: true },
  );
  const rejected = makeAgentAssistantMessage({
    content: [],
    ...projectProviderError(rejection, undefined, rejection.retryAfterMs ?? null),
  });
  expect(rejected.retryAfterMs).toBe(75_000);
  observer?.(rejected);
  expect(getProviderRateLimitState(model, options)).toBeUndefined();
  await expect(request().wait()).resolves.toBeUndefined();
  const echoed = await createProviderHttpError(
    Response.json(
      { error: { message: 'Invalid value for mode: "too many requests"' } },
      { status: 503, headers: { "retry-after": "75" } },
    ),
    "Google Vertex AI API error",
    { includeRetryFloor: true },
  );
  observer?.(
    makeAgentAssistantMessage({
      content: [],
      ...projectProviderError(echoed, undefined, echoed.retryAfterMs ?? null),
    }),
  );
  expect(getProviderRateLimitState(model, options)).toBeUndefined();
  await expect(request().wait()).resolves.toBeUndefined();
  observer?.({ ...decided, retryAfterMs: 75_000 });
  expect(getProviderRateLimitState(model, options)).toBeDefined();
  await expect(request().wait()).rejects.toThrow("exceeds maxRetryDelayMs=60000");
  await vi.advanceTimersByTimeAsync(135_001);
});

it.each([
  ["Service unavailable", 503, false, "direct"],
  ["Service unavailable", 503, false, "detail"],
  ["Service unavailable", 503, false, "carrier"],
  ["Too many requests", 503, true, "direct"],
  ["Request denied", 429, true, "direct"],
])(
  "observes the selected provider diagnosis %s (HTTP %d, quota %s, route %s)",
  async (selected, status, limited, route) => {
    vi.useFakeTimers();
    const model = {
      id: "fixture-vertex",
      provider: "google-vertex",
      baseUrl: "https://vertex-selected-gate.example.invalid/v1",
    };
    const options = { apiKey: `synthetic-vertex-selected-${status}-${limited}-${route}` };
    const credential = "fixture-vertex-response-header-471902";
    const attempts = [
      {
        status,
        details: { error: { message: selected + ". Retry after 75s; header=" + credential } },
      },
    ];
    const outer = limited ? "Service unavailable" : "Too many requests";
    const path =
      route === "carrier"
        ? { attempts: [{ message: outer, response: { data: { attempts } } }] }
        : route === "detail"
          ? { detail: { attempts } }
          : { attempts };
    const error = await createProviderHttpError(
      Response.json(
        {
          error: {
            message: outer,
            ...path,
          },
        },
        { status, headers: { "retry-after": "2" } },
      ),
      "Google Vertex AI API error",
      { includeRetryFloor: true, requestHeaders: { "X-Proxy-Auth": credential } },
    );
    const request = () => createProviderRateLimitRequest(model, options);
    expect(error.retryAfterMs).toBe(75_000);
    const decided = makeAgentAssistantMessage({
      content: [],
      ...projectProviderError(error, undefined, error.retryAfterMs ?? null),
    });
    expect(decided.errorMessage).toContain(limited ? "Service unavailable" : "Too many requests");
    const diagnosis = readProviderFailure(decided, decided.errorMessage ?? "")?.retryDiagnostic;
    expect(diagnosis).toContain(selected);
    expect(diagnosis).not.toContain(credential);
    expect(decided.errorBody).not.toContain(credential);
    request().observe?.(decided);
    if (limited) {
      await expect(request().wait()).rejects.toThrow("exceeds maxRetryDelayMs=60000");
      await vi.advanceTimersByTimeAsync(135_001);
      expect(getProviderRateLimitState(model, options)).toBeUndefined();
      await expect(request().wait()).resolves.toBeUndefined();
    } else {
      expect(getProviderRateLimitState(model, options)).toBeUndefined();
      await expect(request().wait()).resolves.toBeUndefined();
    }
  },
);

it.each(
  (["error", "body", "data"] as const).flatMap((carrier) =>
    [
      { status: 503, headline: "429 Too many requests", wait: 0 },
      { status: 503, headline: "429 status code (no body)", wait: 0 },
      { status: 429, headline: "429 Too many requests", wait: 75_000 },
      { status: 503, headline: "429 Too many requests. Retry after 90 seconds", wait: 90_000 },
    ].map((test) => Object.assign({ carrier }, test)),
  ),
)(
  "admits the same account from the active projected response.$carrier ($status, $headline)",
  async ({ carrier, status, headline, wait }) => {
    const { message, providerStream, run } = createCompletionRuntime();
    await run();
    vi.useFakeTimers();
    const options = {
      apiKey: `synthetic-primary-admission-${carrier}-${status}-${wait}-${headline.length}`,
      maxRetryDelayMs: 100_000,
    };
    const diagnostic = {
      status,
      message: "Too many requests",
      details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "75s" }],
    };
    const error = Object.assign(new Error(headline), {
      status: 429,
      response: { status, [carrier]: carrier === "error" ? diagnostic : { error: diagnostic } },
    });
    const decided = makeAgentAssistantMessage({ content: [], ...projectProviderError(error) });
    expect(decided.retryAfterMs).toBe(status === 429 ? 75_000 : undefined);
    expect(decided.errorBody).toContain('"retryDelay":"75s"');
    providerStream.mockClear().mockImplementationOnce(() => responseStream(decided));
    await expect(run(options)).resolves.toBe(decided);
    const admitted = run(options);
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect.soft(providerStream).toHaveBeenCalledTimes(wait ? 1 : 2);
      if (wait) {
        await vi.advanceTimersByTimeAsync(wait - 1);
        expect.soft(providerStream).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(1);
        expect.soft(providerStream).toHaveBeenCalledTimes(2);
      }
    } finally {
      await vi.advanceTimersByTimeAsync(150_001);
    }
    await expect(admitted).resolves.toEqual(message);
  },
);

it.each(
  (["error", "body", "data"] as const).flatMap((carrier) =>
    [
      { status: 503, responseStatus: 429, accountWait: 0, peerWait: 0 },
      { status: 429, responseStatus: 429, accountWait: 1_000, peerWait: 1_000 },
      { status: 429, responseStatus: 503, accountWait: 75_000, peerWait: 0 },
    ].map((test) => Object.assign({ carrier }, test)),
  ),
)(
  "admits an organization peer using the active SDK diagnosis ($carrier, $status/$responseStatus)",
  async ({ carrier, status, responseStatus, accountWait, peerWait }) => {
    const { model, message, providerStream, run } = createCompletionRuntime();
    await run();
    vi.useFakeTimers();
    const organization = `org-synthetic-sdk-${carrier}-${status}-${responseStatus}`;
    const seed = { apiKey: `synthetic-seed-${organization}` };
    const peer = {
      apiKey: `synthetic-peer-${organization}`,
      headers: { "OpenAI-Organization": organization },
    };
    const retryAfterMs = accountWait === 75_000 ? 75_000 : undefined;
    const diagnostic = {
      status: responseStatus,
      message: `Rate limit reached in organization ${organization} on tokens per min (TPM).`,
    };
    const error = Object.assign(new Error(`${status} status code (no body)`), {
      status,
      ...(retryAfterMs !== undefined && { headers: { "retry-after": "75" } }),
      response: {
        status: responseStatus,
        [carrier]: carrier === "error" ? diagnostic : { error: diagnostic },
      },
    });
    const decided = makeAgentAssistantMessage({ content: [], ...projectProviderError(error) });
    expect(decided.retryAfterMs).toBe(retryAfterMs);
    expect(decided.errorBody).toContain(organization);
    expect(decided.errorMessage).toContain(organization);
    providerStream.mockClear().mockImplementationOnce(() => responseStream(decided));
    await run(seed);
    const peerSend = run(peer);
    try {
      await vi.advanceTimersByTimeAsync(0);
      const retryAt = (options: typeof seed | typeof peer) =>
        getProviderRateLimitState(model, options)?.retryAt;
      expect.soft(retryAt(seed)).toBe(accountWait ? Date.now() + accountWait : undefined);
      expect.soft(retryAt(peer)).toBe(peerWait ? Date.now() + peerWait : undefined);
      if (peerWait) {
        await vi.advanceTimersByTimeAsync(peerWait - 1);
        expect(providerStream).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);
      }
      expect.soft(providerStream).toHaveBeenCalledTimes(2);
    } finally {
      await vi.advanceTimersByTimeAsync(136_001);
    }
    await expect(peerSend).resolves.toEqual(message);
  },
);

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
