import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { setImmediate as nextTurn } from "node:timers/promises";
import { MAX_TIMER_TIMEOUT_MS } from "@openclaw/normalization-core/number-coercion";
import { Stream } from "openai/streaming";
import type { Model } from "openclaw/plugin-sdk/llm";
import { assert, describe, expect, it, vi } from "vitest";
import { prepareModelRequestBody } from "../../packages/ai/src/transports/model-request-body.js";
import { withinTest } from "../../test/helpers/promise.js";
import { makeStallingStream } from "../infra/http-body.test-support.js";
import type { GuardedFetchOptions } from "../infra/net/fetch-guard.js";
import { SsrFBlockedError } from "../infra/net/ssrf.js";
import { envProxyDispatch } from "../infra/net/undici-runtime.js";
import { withModelTransportContext } from "../llm/model-transport-context.js";
import { createProviderRateLimitRequest } from "../llm/provider-rate-limit.js";
import { flushLogger, setLoggerOverride } from "../logging/logger.js";
import { resetSecretRedactionRegistryForTest } from "../logging/secret-redaction-registry.test-support.js";
import { createDiagnosticLogRecordCapture } from "../logging/test-helpers/diagnostic-log-capture.js";
import { mintSecretSentinel } from "../secrets/sentinel.js";
import { createDeferredCore } from "../shared/deferred.js";
import { withTestDir } from "../test-helpers/temp-dir.js";
import { createLocalServiceLease } from "./provider-local-service-diagnostics.js";
import {
  buildGuardedModelFetch,
  buildProviderRequestDispatcherPolicyMock,
  ensureModelProviderLocalServiceMock,
  fetchWithSsrFGuardMock,
  installProviderTransportFetchTestHooks,
  latestGuardedFetchParams,
  managedStreamCleanupRegistrations,
  resolveProviderRequestPolicyConfigMock,
  shouldUseEnvHttpProxyForUrlMock,
} from "./provider-transport-fetch.test-harness.js";
import { makeAgentAssistantMessage } from "./test-helpers/agent-message-fixtures.js";
import { makeProviderModelFixture } from "./test-helpers/provider-model-fixture.js";

const model = makeProviderModelFixture<"openai-responses">({
  id: "fixture-model",
  provider: "openrouter",
  api: "openai-responses",
  baseUrl: "https://openrouter.ai/api/v1",
});
const streaming: RequestInit = {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: '{"stream":true}',
};
const localModel = { ...model, provider: "local", baseUrl: "http://127.0.0.1:18000/v1" };
const privateOrigin = "http://10.0.0.5:1234";
const nat64Origin = "http://[64:ff9b:1::8.8.8.8]:1234";

function mockResponse(
  response: Response,
  release = vi.fn(async () => {}),
  refreshTimeout?: () => void,
) {
  fetchWithSsrFGuardMock.mockResolvedValue({
    response,
    finalUrl: `${model.baseUrl}/responses`,
    release,
    refreshTimeout,
  });
  return release;
}

function mockStream(
  chunks: (string | Uint8Array)[],
  contentType?: string,
  options: Parameters<typeof responseStream>[1] = {},
  refreshTimeout?: () => void,
) {
  const source = responseStream(chunks, options);
  const init = contentType ? { headers: { "content-type": contentType } } : undefined;
  const release = mockResponse(new Response(source.stream, init), undefined, refreshTimeout);
  return { ...source, release };
}

function responseStream(
  chunks: (string | Uint8Array)[],
  options: { open?: boolean; cancel?: (reason: unknown) => Promise<void> } = {},
) {
  let close!: () => void;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      close = () => controller.close();
      for (const chunk of chunks) {
        controller.enqueue(typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk);
      }
      if (!options.open) {
        controller.close();
      }
    },
    cancel: options.cancel,
  });
  return { stream, close };
}

function request(
  init: RequestInit = { method: "POST" },
  target: Model = model,
  options?: Parameters<typeof buildGuardedModelFetch>[2],
) {
  return buildGuardedModelFetch(target, undefined, options)(`${target.baseUrl}/responses`, init);
}

async function parseSse(response: Response) {
  const items: unknown[] = [];
  for await (const item of Stream.fromSSEResponse(response, new AbortController())) {
    items.push(item);
  }
  return items;
}

function observeResendFloor(apiKey: string, retryAfterMs: number) {
  createProviderRateLimitRequest(model, { apiKey }).observe?.(
    makeAgentAssistantMessage({
      content: [],
      stopReason: "error",
      errorMessage: "Rate limit reached in organization on tokens per minute (TPM).",
      retryAfterMs,
    }),
  );
}

describe("buildGuardedModelFetch", () => {
  installProviderTransportFetchTestHooks();

  it.each([
    ["::1", "::1", 18000, "ECONNREFUSED", "direct", true],
    ["localhost", "127.0.0.1", 18000, "ECONNREFUSED", "direct", true],
    ["localhost.", "127.0.0.1", 18000, "ECONNREFUSED", "direct", true],
    ["127.0.0.1", "127.0.0.1", 18000, "ECONNREFUSED", "tls", true],
    ["127.0.0.1", "127.0.0.1", 18000, "ECONNREFUSED", "env-proxy", false],
    ["127.0.0.1", "127.0.0.1", 18000, "ECONNREFUSED", "explicit-proxy", false],
    ["example.org", "127.0.0.1", 18000, "ECONNREFUSED", "direct", false],
    ["127.0.0.1", "127.0.0.1", 18001, "ECONNREFUSED", "direct", false],
    ["127.0.0.1", "127.0.0.1", 18000, "ETIMEDOUT", "direct", false],
    ["127.0.0.1", "127.0.0.1", 18000, "ECONNREFUSED", "proxy", false],
    ["127.0.0.1", "127.0.0.1", 18000, "ECONNREFUSED", "redirect", false],
  ] as const)(
    "checks the configured socket for %s %s:%i %s via %s",
    async (host, address, port, code, route, expected) => {
      const protocol = route === "tls" ? "https" : "http";
      const baseUrl = `${protocol}://${host === "::1" ? "[::1]" : host}:18000/v1`;
      if (route === "tls") {
        buildProviderRequestDispatcherPolicyMock.mockReturnValue({
          mode: "direct",
          connect: { servername: "model.example.org" },
        });
      } else if (route === "explicit-proxy") {
        buildProviderRequestDispatcherPolicyMock.mockReturnValue({
          mode: route,
          proxyUrl: "http://proxy.example.org",
        });
      } else if (route === "env-proxy") {
        buildProviderRequestDispatcherPolicyMock.mockReturnValue({ mode: route });
      }
      const cause = Object.assign(new Error(), { syscall: "connect", address, port, code });
      const error = new TypeError("fetch failed", { cause });
      shouldUseEnvHttpProxyForUrlMock.mockReturnValue(route === "proxy");
      fetchWithSsrFGuardMock.mockImplementation(async (params: GuardedFetchOptions) => {
        params.onDispatch?.(new URL(baseUrl).origin);
        if (route === "proxy" || route === "env-proxy") {
          const dispatch = envProxyDispatch.getStore();
          assert.isDefined(dispatch);
          dispatch.usedProxy = true;
        }
        if (route === "redirect") {
          params.onDispatch?.("https://example.org");
        }
        throw error;
      });
      await expect(request({}, { ...model, api: "openai-completions", baseUrl })).rejects.toBe(
        error,
      );
      expect(Reflect.has(error, Symbol.for("openclaw.loopbackRefused"))).toBe(expected);
    },
  );

  it.each(["timeout", "mixed", "bad port"])(
    "does not tag a %s failure as a local refusal",
    async (kind) => {
      const socket = {
        syscall: "connect",
        address: "127.0.0.1",
        port: 18000,
        code: "ECONNREFUSED",
      };
      const cause =
        kind === "mixed"
          ? new AggregateError([socket, { ...socket, code: "ETIMEDOUT" }])
          : kind === "bad port"
            ? new Error("bad port")
            : socket;
      const error = Object.assign(
        new TypeError("fetch failed", { cause }),
        kind === "timeout" ? { code: "ETIMEDOUT" } : {},
      );
      fetchWithSsrFGuardMock.mockImplementation(async (params: GuardedFetchOptions) => {
        params.onDispatch?.(new URL(localModel.baseUrl).origin);
        throw error;
      });
      await expect(request({}, { ...localModel, api: "openai-completions" })).rejects.toBe(error);
      expect(Reflect.has(error, Symbol.for("openclaw.loopbackRefused"))).toBe(false);
    },
  );

  it.each([200, 400])("reports the responding endpoint after a redirect (%i)", async (status) => {
    const finalUrl = "https://answer.example.test/v1/responses";
    fetchWithSsrFGuardMock.mockImplementation(
      async (params: { onDispatch?: (origin: string) => void }) => {
        params.onDispatch?.(new URL(model.baseUrl).origin);
        params.onDispatch?.(new URL(finalUrl).origin);
        return { response: new Response("ok", { status }), finalUrl, release: async () => {} };
      },
    );
    const onEndpoint = vi.fn();
    const response = await withModelTransportContext({ requestId: "redirect", onEndpoint }, () =>
      request(),
    );
    expect(await response.text()).toBe("ok");
    expect(onEndpoint.mock.calls).toEqual([
      [new URL(model.baseUrl).origin],
      [new URL(finalUrl).origin],
    ]);
  });

  it.each([
    { stderrTail: "", callerTimeoutMs: undefined, source: "retry.provider.timeoutMs" },
    {
      stderrTail: "fixture service stderr",
      callerTimeoutMs: undefined,
      source: "retry.provider.timeoutMs",
    },
    { stderrTail: "", callerTimeoutMs: 2000, source: "timeoutMs request option" },
  ])(
    "ends only the header wait and preserves its $source reason ($stderrTail)",
    async ({ stderrTail, callerTimeoutMs, source }) => {
      ensureModelProviderLocalServiceMock.mockResolvedValue(
        createLocalServiceLease(() => {}, {
          serverName: "fixture",
          healthUrl: "http://127.0.0.1:18000",
          stderrTail,
        }),
      );
      vi.useFakeTimers();
      const caller = new AbortController();
      let pending: Promise<unknown> | undefined;
      let failure: unknown;
      try {
        fetchWithSsrFGuardMock.mockImplementation(async (params: GuardedFetchOptions) => {
          params.beforeRequest?.();
          const signal = params.signal;
          if (!signal) {
            throw new Error("Request signal missing");
          }
          await once(signal, "abort");
          signal.throwIfAborted();
        });
        const fetcher = buildGuardedModelFetch(model);
        pending = withModelTransportContext(
          { requestId: "headers", headersTimeoutMs: 2000, timeoutMs: callerTimeoutMs },
          () => fetcher(`${model.baseUrl}/responses`, { ...streaming, signal: caller.signal }),
        ).catch((error: unknown) => {
          failure = error;
        });
        await vi.advanceTimersByTimeAsync(2000);
        expect(failure).toMatchObject({
          message: `Model response headers timed out after 2000ms (${source}).`,
        });
      } finally {
        caller.abort();
        await pending;
        vi.useRealTimers();
      }
    },
  );

  it("uses one header budget across redirect hops", async () => {
    vi.useFakeTimers();
    const caller = new AbortController();
    let pending: Promise<unknown> | undefined;
    let failure: unknown;
    try {
      const dispatched = createDeferredCore<GuardedFetchOptions>();
      fetchWithSsrFGuardMock.mockImplementation(async (params: GuardedFetchOptions) => {
        params.beforeRequest?.();
        const signal = params.signal;
        if (!signal) {
          throw new Error("Request signal missing");
        }
        dispatched.resolve(params);
        await once(signal, "abort");
        signal.throwIfAborted();
      });
      pending = withModelTransportContext({ requestId: "redirect", headersTimeoutMs: 2000 }, () =>
        buildGuardedModelFetch(model)(`${model.baseUrl}/responses`, {
          ...streaming,
          signal: caller.signal,
        }),
      ).catch((error: unknown) => {
        failure = error;
      });
      const params = await dispatched.promise;
      await vi.advanceTimersByTimeAsync(1500);
      params.onResponse?.(302);
      params.beforeRequest?.();
      await vi.advanceTimersByTimeAsync(500);
      expect(failure).toMatchObject({
        message: "Model response headers timed out after 2000ms (retry.provider.timeoutMs).",
      });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      caller.abort();
      await pending;
      vi.useRealTimers();
    }
  });

  it.each([false, true])(
    "clears the header deadline before a healthy long body (redirect: %s)",
    async (redirect) => {
      vi.useFakeTimers();
      try {
        let signal: AbortSignal | undefined;
        const body = responseStream(["data: fixture\n\n"], { open: true });
        fetchWithSsrFGuardMock.mockImplementation(async (params: GuardedFetchOptions) => {
          params.beforeRequest?.();
          signal = params.signal;
          if (redirect) {
            params.onResponse?.(302);
            params.beforeRequest?.();
          }
          params.onResponse?.(200);
          return {
            response: new Response(body.stream, {
              headers: { "content-type": "text/event-stream" },
            }),
            finalUrl: model.baseUrl,
            release: async () => {},
          };
        });
        const response = await withModelTransportContext(
          { requestId: "body", headersTimeoutMs: 2000 },
          () => buildGuardedModelFetch(model)(`${model.baseUrl}/responses`, streaming),
        );
        await vi.advanceTimersByTimeAsync(6000);
        expect(signal?.aborted).toBe(false);
        body.close();
        expect(await response.text()).toBe("data: fixture\n\n");
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("keeps caller cancellation distinct from the header deadline", async () => {
    vi.useFakeTimers();
    try {
      const caller = new AbortController();
      const cancellation = new Error("caller cancelled");
      fetchWithSsrFGuardMock.mockImplementation(async (params: GuardedFetchOptions) => {
        params.beforeRequest?.();
        caller.abort(cancellation);
        throw params.signal?.reason;
      });
      await expect(
        withModelTransportContext({ requestId: "cancel", headersTimeoutMs: 2000 }, () =>
          buildGuardedModelFetch(model)(`${model.baseUrl}/responses`, {
            ...streaming,
            signal: caller.signal,
          }),
        ),
      ).rejects.toBe(cancellation);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { limit: "retry-cap", maxRetryDelayMs: 50_000, timeoutMs: undefined, fetchTimeout: undefined },
    { limit: "SDK-timeout", maxRetryDelayMs: 0, timeoutMs: 30_000, fetchTimeout: undefined },
    {
      limit: "transport-timeout",
      maxRetryDelayMs: 120_000,
      timeoutMs: undefined,
      fetchTimeout: 10_000,
    },
  ])(
    "sends as before when the shared floor exceeds the $limit",
    async ({ limit, maxRetryDelayMs, timeoutMs, fetchTimeout }) => {
      const apiKey = "fixture-" + limit;
      observeResendFloor(apiKey, 55_000);
      const onRateLimitWait = vi.fn(() => () => {});
      const send = buildGuardedModelFetch(model, fetchTimeout);
      const response = await withModelTransportContext(
        { requestId: limit, maxRetryDelayMs, timeoutMs, onRateLimitWait },
        () =>
          send(model.baseUrl + "/responses", { headers: { authorization: "Bearer " + apiKey } }),
      );
      expect(await response.text()).toBe("ok");
      expect(fetchWithSsrFGuardMock).toHaveBeenCalledOnce();
      expect(onRateLimitWait).not.toHaveBeenCalled();
    },
  );

  it("does not send when cancelled during a permitted shared wait", async () => {
    const apiKey = "fixture-cancel";
    observeResendFloor(apiKey, 90_000);
    const controller = new AbortController();
    const stopped = vi.fn();
    const pending = withModelTransportContext(
      {
        requestId: "cancel",
        maxRetryDelayMs: 120_000,
        onRateLimitWait: () => {
          controller.abort(new Error("resend cancelled"));
          return stopped;
        },
      },
      () => request({ signal: controller.signal, headers: { authorization: "Bearer " + apiKey } }),
    );
    await expect(pending).rejects.toThrow("resend cancelled");
    expect(fetchWithSsrFGuardMock).not.toHaveBeenCalled();
    expect(stopped).toHaveBeenCalledOnce();
  });

  it.each([
    ["arbitrary loopback proxy", "http://127.0.0.1:7799", undefined],
    ["non-loopback capture endpoint", "http://openclaw-capture:fixture@proxy.test:7799", undefined],
    ["managed mode", "http://openclaw-capture:fixture@127.0.0.1:7799", "1"],
  ])("does not exempt %s from existing routing", async (_name, proxyUrl, managed) => {
    vi.stubEnv("OPENCLAW_DEBUG_PROXY_ENABLED", "1");
    vi.stubEnv("OPENCLAW_DEBUG_PROXY_REQUIRE", "1");
    vi.stubEnv("OPENCLAW_DEBUG_PROXY_URL", proxyUrl);
    vi.stubEnv("OPENCLAW_PROXY_ACTIVE", managed);
    try {
      await (await request()).text();
      expect(resolveProviderRequestPolicyConfigMock).toHaveBeenCalledWith(
        expect.objectContaining({
          request: { proxy: { mode: "explicit-proxy", url: new URL(proxyUrl).origin } },
        }),
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("waits for local reconciliation and releases its lease after consuming the body", async () => {
    vi.stubEnv("OPENCLAW_DEBUG_PROXY_ENABLED", "1");
    vi.stubEnv("OPENCLAW_DEBUG_PROXY_URL", "http://127.0.0.1:7799");
    const entered = createDeferredCore();
    const lease = createDeferredCore<{ release: () => void }>();
    const release = vi.fn();
    ensureModelProviderLocalServiceMock.mockImplementation(() => {
      entered.resolve();
      return lease.promise;
    });
    try {
      const pending = request({ method: "POST" }, localModel);
      await entered.promise;
      expect(fetchWithSsrFGuardMock).not.toHaveBeenCalled();
      lease.resolve({ release });
      const response = await pending;
      await expect(response.text()).resolves.toBe("ok");
      expect(release).toHaveBeenCalledOnce();
      expect(resolveProviderRequestPolicyConfigMock).toHaveBeenCalledWith(
        expect.objectContaining({ request: { proxy: undefined } }),
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each(["guard cleanup", "fetch"])("releases the local lease on %s failure", async (stage) => {
    const release = vi.fn();
    const error = new Error("network down");
    ensureModelProviderLocalServiceMock.mockResolvedValue({ release });
    if (stage === "fetch") {
      fetchWithSsrFGuardMock.mockRejectedValue(error);
      await expect(request({}, localModel)).rejects.toBe(error);
    } else {
      const releaseGuard = mockResponse(
        new Response("ok"),
        vi.fn(async () => {
          throw error;
        }),
      );
      await expect((await request({}, localModel)).text()).resolves.toBe("ok");
      expect(releaseGuard).toHaveBeenCalledOnce();
    }
    expect(release).toHaveBeenCalledOnce();
  });

  it.each([
    ["caps model metadata", undefined, false, MAX_TIMER_TIMEOUT_MS],
    ["combines an explicit timeout with caller abort", 750, true, 750],
  ] as const)("%s for local startup and guarded fetch", async (_, timeout, caller, expected) => {
    const target = { ...localModel, requestTimeoutMs: Number.MAX_SAFE_INTEGER };
    const timeoutController = new AbortController();
    const callerController = new AbortController();
    const combinedController = new AbortController();
    using timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockReturnValue(timeoutController.signal);
    using anySpy = vi.spyOn(AbortSignal, "any").mockReturnValue(combinedController.signal);
    const signal = caller ? callerController.signal : undefined;
    const response = await buildGuardedModelFetch(target, timeout)(`${target.baseUrl}/responses`, {
      method: "POST",
      signal,
    });
    await response.text();
    expect(timeoutSpy).toHaveBeenCalledExactlyOnceWith(expected);
    expect(ensureModelProviderLocalServiceMock).toHaveBeenCalledWith(
      target,
      undefined,
      caller ? combinedController.signal : timeoutController.signal,
    );
    expect(latestGuardedFetchParams().timeoutMs).toBe(expected);
    expect(latestGuardedFetchParams().signal).toBe(signal);
    if (caller) {
      expect(anySpy).toHaveBeenCalledExactlyOnceWith([signal, timeoutController.signal]);
    } else {
      expect(anySpy).not.toHaveBeenCalled();
    }
  });

  it.each([false, true])(
    "scopes provider DNS trust with an explicit dispatcher=%s",
    async (explicit) => {
      const target = { ...model, provider: "openai", baseUrl: "https://api.openai.com/v1" };
      shouldUseEnvHttpProxyForUrlMock.mockReturnValue(true);
      const dispatcherPolicy = explicit ? { mode: "direct" as const } : undefined;
      buildProviderRequestDispatcherPolicyMock.mockReturnValue(dispatcherPolicy);
      await (await request({}, target)).text();
      const params = latestGuardedFetchParams();
      expect(params.policy).toEqual({
        allowRfc2544BenchmarkRange: true,
        allowIpv6UniqueLocalRange: true,
        hostnameAllowlist: ["api.openai.com"],
      });
      expect(params.dispatcherPolicy).toEqual(dispatcherPolicy);
      expect(params.mode).toBe(explicit ? undefined : "trusted_env_proxy");
    },
  );

  it("does not extend provider DNS exemptions to another hostname", async () => {
    const target = { ...model, provider: "openai", baseUrl: "https://api.openai.com/v1" };
    const response = await buildGuardedModelFetch(target)("https://uploads.openai.com/v1/files", {
      method: "POST",
    });
    await response.text();
    expect(latestGuardedFetchParams().policy).toBeUndefined();
  });

  it.each([
    ["configured origin", privateOrigin, true, false, { allowedOrigins: [privateOrigin] }],
    ["explicit denial", privateOrigin, false, false, undefined],
    ["different port", privateOrigin, true, false, undefined, "http://10.0.0.5:4321"],
    ["metadata IPv4", "http://169.254.169.254", true, false, undefined],
    ["metadata IPv6", "http://[fd00:ec2::254]", true, false, undefined],
    ["metadata DNS", "http://metadata-server.example", true, false, undefined],
    ["instance DNS", "http://instance-data.ec2.internal", true, false, undefined],
    ["NAT64 opt-in", nat64Origin, true, true, { allowPrivateNetwork: true }],
  ] as const)(
    "limits private trust: %s",
    async (_, base, trust, allowPrivateNetwork, expected, destination: string = base) => {
      resolveProviderRequestPolicyConfigMock.mockReturnValue({
        allowPrivateNetwork,
        trustConfiguredBaseUrlOrigin: trust,
        ...(base === privateOrigin ? { policy: { endpointClass: "custom" } } : {}),
      });
      const response = await buildGuardedModelFetch({ ...model, baseUrl: `${base}/v1` })(
        `${destination}/v1/responses`,
      );
      await response.text();
      expect(latestGuardedFetchParams().policy).toEqual(expected);
    },
  );

  it("rejects implicit NAT64 trust and explains the operator opt-in", async () => {
    resolveProviderRequestPolicyConfigMock.mockReturnValue({
      allowPrivateNetwork: false,
      trustConfiguredBaseUrlOrigin: true,
    });
    fetchWithSsrFGuardMock.mockRejectedValue(new SsrFBlockedError("Blocked address"));
    await expect(
      request(
        {},
        {
          ...model,
          provider: "nat64-lab",
          baseUrl: `${nat64Origin}/v1`,
        },
      ),
    ).rejects.toThrow(
      "models.providers.nat64-lab.request.allowPrivateNetwork=true only for an operator-controlled endpoint",
    );
    expect(latestGuardedFetchParams().policy).toBeUndefined();
  });

  it("releases guarded fetch slots when an unsanitized stream is abandoned", async () => {
    const { release } = mockStream(["chunk-1", "chunk-2"], undefined, { open: true });
    const response = await request(streaming, model, { sanitizeSse: false });
    const reader = response.body!.getReader();
    expect((await reader.read()).done).toBe(false);
    await managedStreamCleanupRegistrations.at(-1)!.held.finalize();
    expect(release).toHaveBeenCalledOnce();
    expect(managedStreamCleanupRegistrations).toHaveLength(0);
  });

  it.each([true, false])(
    "only records a buffered response for synthesized SSE (synthesized=%s)",
    async (synthesized) => {
      const payload = {
        choices: [{ index: 0, delta: { content: "reply" }, finish_reason: "stop" }],
      };
      const json = JSON.stringify(payload);
      const input = synthesized ? json : "data: " + json + "\n\ndata: [DONE]\n\n";
      mockStream([input], "application/json");
      const onBufferedResponse = vi.fn();
      const response = await withModelTransportContext(
        { requestId: "buffered", onBufferedResponse },
        () => request(streaming),
      );
      await expect(parseSse(response)).resolves.toEqual([payload]);
      expect(onBufferedResponse).toHaveBeenCalledTimes(synthesized ? 1 : 0);
    },
  );

  it.each([undefined, "\n", "\r\n", "\r"])("synthesizes %j JSON", async (ending) => {
    const payload = { text: "first\nsecond 🦞", nested: { ok: true } };
    const json = JSON.stringify(payload, null, ending ? 2 : undefined);
    const body = ending ? json.replaceAll("\n", ending) : json;
    mockStream([body.slice(0, 4), body.slice(4)], ending ? "application/json" : undefined);
    const response = await request(streaming);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    await expect(parseSse(response)).resolves.toEqual([payload]);
  });

  it.each([undefined, "application/json; charset=utf-8"])(
    "recognizes split SSE before EOF with content-type %s",
    async (contentType) => {
      const source = mockStream(["d", "ata", ': {"ok": true}\n\n'], contentType, { open: true });
      let response: Response;
      try {
        response = await request(streaming);
        expect(response.headers.get("content-type")).toContain("text/event-stream");
      } finally {
        source.close();
      }
      await expect(parseSse(response)).resolves.toEqual([{ ok: true }]);
    },
  );

  it("preserves non-retryable SSE error bodies for provider HTTP error parsing", async () => {
    mockResponse(
      new Response('{"error":{"message":"API key expired"}}', {
        status: 400,
        headers: { "content-type": "text/event-stream", "retry-after": "239" },
      }),
    );
    const response = await request();
    expect(response.status).toBe(400);
    expect(response.headers.get("x-should-retry")).toBeNull();
    await expect(response.json()).resolves.toEqual({ error: { message: "API key expired" } });
  });

  it.each(["opaque/credential", "opaque\\/credential", "\\u006fpaque/credential"])(
    "redacts reflected JSON credential %s before formatting raw provider logs",
    async (encodedCredential) =>
      withTestDir({ prefix: "provider-error-log-" }, async (dir) => {
        const logFile = `${dir}/provider.log`;
        setLoggerOverride({ level: "info", consoleLevel: "silent", file: logFile });
        const credential = "opaque/credential";
        const payload = {
          error: {
            type: `invalid_request_error: ${credential}`,
            code: credential,
            message: `Unsupported thinking field; ${"x".repeat(180)}${credential}\n${"x".repeat(800)}`,
          },
          request: { messages: [{ content: "unrelated prompt content" }] },
        };
        const body = JSON.stringify(payload).replaceAll(credential, encodedCredential);
        mockResponse(new Response(body, { status: 400 }));
        try {
          const response = await request({ headers: { "X-Proxy-Auth": credential } });
          await expect(response.json()).resolves.toEqual(payload);
          await flushLogger();
          const message = await readFile(logFile, "utf8");
          expect(message).toContain("status=400");
          expect(message).toContain("Unsupported thinking field");
          expect(message).toContain("invalid_request_error");
          expect(message).not.toContain("opaque");
          expect(message).not.toContain("unrelated prompt content");
          expect(message).not.toContain("x".repeat(500));
        } finally {
          setLoggerOverride(null);
        }
      }),
  );

  it.each(["stalled", "oversized", "HTML"])(
    "preserves HTTP errors when their diagnostic body is %s",
    async (kind) => {
      const capture = createDiagnosticLogRecordCapture();
      setLoggerOverride({ level: "info", consoleLevel: "silent" });
      const deadline = new AbortController();
      using timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
      const body = kind === "HTML" ? "<html>private proxy page</html>" : "x".repeat(20 * 1024);
      const source = responseStream(kind === "stalled" ? [] : [body], {
        open: kind === "stalled",
      });
      const release = mockResponse(new Response(source.stream, { status: 400 }));
      try {
        const pending = request();
        if (kind === "stalled") {
          deadline.abort(new DOMException("Diagnostic deadline", "TimeoutError"));
        }
        const response = await pending;
        expect(timeout).toHaveBeenCalledWith(1_000);
        expect(response.status).toBe(400);
        if (kind === "stalled") {
          source.close();
        }
        await expect(response.text()).resolves.toBe(kind === "stalled" ? "" : body);
        expect(release).toHaveBeenCalledOnce();
        await capture.flush();
        const message = capture.records.find((record) =>
          record.message.includes("[model-fetch] response"),
        )?.message;
        expect(message).toContain("status=400");
        expect(message).not.toContain("providerError=");
      } finally {
        capture.cleanup();
        setLoggerOverride(null);
      }
    },
  );

  it.each(["passthrough", "observe", "sanitize"])(
    "stops upstream reads while the SSE consumer pauses (%s)",
    async (mode) => {
      const event = "data: 1\n\n";
      const chunk = new TextEncoder().encode(event);
      const count = 16;
      let pulls = 0;
      const source = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            controller.enqueue(chunk);
            if (++pulls === count) {
              controller.close();
            }
          },
        },
        { highWaterMark: 0 },
      );
      const release = mockResponse(
        new Response(source, { headers: { "content-type": "text/event-stream" } }),
      );
      const response = await request(streaming, model, {
        sanitizeSse: mode === "sanitize",
        onSseComment: mode === "observe" ? vi.fn() : undefined,
      });
      const decoder = new TextDecoder();
      let body = "";
      for await (const bytes of response.body!) {
        if (!body) {
          await nextTurn();
          const paused = pulls;
          expect(paused).toBeLessThan(count);
          await nextTurn();
          expect(pulls).toBe(paused);
        }
        body += decoder.decode(bytes);
      }
      expect(body).toBe(event.repeat(count));
      expect(release).toHaveBeenCalledOnce();
    },
  );

  it("accepts a large batch of small SSE events followed by a large split event", async () => {
    const count = 5_000;
    const refreshTimeout = vi.fn();
    const payload = { text: "x".repeat(70 * 1024) };
    mockStream(
      ['data: {"ok":true}\n\n'.repeat(count), `data: ${JSON.stringify(payload)}`, "\n\n"],
      "text/event-stream",
      {},
      refreshTimeout,
    );
    const items = await parseSse(await request());
    expect(items).toHaveLength(count + 1);
    expect(items.slice(0, count)).toEqual(Array.from({ length: count }, () => ({ ok: true })));
    expect(items.at(-1)).toEqual(payload);
    expect(refreshTimeout).toHaveBeenCalledTimes(3);
  });

  it.for([
    { contentType: "text/event-stream", error: /exceeded max buffer size/i },
    { contentType: "application/json", error: /exceeded.*bytes while synthesizing SSE/i },
  ])(
    "reports oversized $contentType and releases resources while a clone stays unread",
    async ({ contentType, error }, { signal }) => {
      const upstream = new Response(makeStallingStream([new Uint8Array(17 * 1024 * 1024)]), {
        headers: { "content-type": contentType },
      });
      const unreadClone = upstream.clone();
      const release = mockResponse(upstream);
      const reading = (await request(streaming)).text();
      try {
        await expect(withinTest(reading, signal)).rejects.toThrow(error);
        expect(release).toHaveBeenCalledOnce();
        expect(upstream.body!.locked).toBe(false);
      } finally {
        await unreadClone.body!.cancel();
        await reading.catch(() => undefined);
      }
    },
  );

  it("returns the capped error body before guarded cleanup finishes", async () => {
    const pendingRelease = createDeferredCore();
    const release = mockResponse(
      new Response(new Uint8Array(100 * 1024), { status: 429 }),
      vi.fn(() => pendingRelease.promise),
    );
    try {
      const response = await request();
      expect(response.status).toBe(429);
      expect(response.headers.get("x-should-retry")).toBe("false");
      expect((await response.text()).length).toBe(64 * 1024);
      expect(release).toHaveBeenCalledOnce();
    } finally {
      pendingRelease.resolve();
    }
  });

  it("lets the SDK cancel a retryable error before consuming its whole body", async () => {
    let bytesPulled = 0;
    const total = 80 * 1024;
    mockResponse(
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            if (bytesPulled < total) {
              const chunk = new Uint8Array(8 * 1024);
              bytesPulled += chunk.byteLength;
              controller.enqueue(chunk);
            } else {
              controller.close();
            }
          },
        }),
        { status: 503 },
      ),
    );
    const response = await request();
    expect(response.status).toBe(503);
    expect(response.headers.get("x-should-retry")).toBeNull();
    await response.body!.cancel();
    expect(bytesPulled).toBeLessThan(total);
  });

  it.each([
    { contentType: "application/json", body: '{"ok":true}' },
    { contentType: "text/event-stream", body: 'data: {"ok":true}\n\n' },
  ])(
    "preserves consumer cancellation through $contentType cleanup failure",
    async ({ contentType, body }) => {
      const cancel = vi.fn(async () => {
        throw new Error("upstream cancellation failed");
      });
      const { release } = mockStream([body], contentType, { open: true, cancel });
      const response = await request(streaming, model, { onSseComment: vi.fn() });
      await expect(response.body!.cancel("consumer stopped")).resolves.toBeUndefined();
      expect(cancel).toHaveBeenCalledOnce();
      expect(release).toHaveBeenCalledOnce();
    },
  );

  it.each([
    ["10", "30", "false"],
    ["10s", "30", null],
    ["0", "239", null],
  ] as const)("applies SDK retry cap %s to 429/%s", async (cap, retryAfter, expected) => {
    process.env.OPENCLAW_SDK_RETRY_MAX_WAIT_SECONDS = cap;
    mockResponse(new Response(null, { status: 429, headers: { "retry-after": retryAfter } }));
    const response = await request();
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe(retryAfter);
    expect(response.headers.get("x-should-retry")).toBe(expected);
  });
});

describe("buildGuardedModelFetch headers", () => {
  const headerModel = {
    ...model,
    provider: "openai",
    baseUrl: "https://api.openai.com/v1",
  };
  const url = `${headerModel.baseUrl}/responses`;
  const egressHeaders = () => new Headers(fetchWithSsrFGuardMock.mock.lastCall?.[0]?.init?.headers);

  installProviderTransportFetchTestHooks();

  it.each(["Request", "custom iterator"] as const)(
    "resolves %s header sentinels only at egress without mutating the caller",
    async (form) => {
      const secret = form === "Request" ? "request-form-secret" : "iterable-header-secret";
      const sentinel = mintSecretSentinel(secret, { label: "header-form" });
      const header = form === "Request" ? "authorization" : "x-api-key";
      const prefix = form === "Request" ? "Bearer " : "";
      const original = form === "Request" ? `${prefix}${sentinel}` : "original-value";
      const headers = new Headers({ [header]: original });
      if (form === "custom iterator") {
        headers[Symbol.iterator] = function* () {
          yield [header, sentinel];
          return undefined;
        };
      }
      const headerRequest =
        form === "Request"
          ? new Request(url, { method: "POST", headers, body: '{"stream":true}' })
          : undefined;
      await (
        await buildGuardedModelFetch(headerModel)(
          headerRequest ?? url,
          headerRequest ? undefined : { headers },
        )
      ).text();
      expect(egressHeaders().get(header)).toBe(`${prefix}${secret}`);
      expect(headers.get(header)).toBe(original);
      if (headerRequest) {
        expect(
          new Headers(ensureModelProviderLocalServiceMock.mock.lastCall?.[1]).get(header),
        ).toBe(original);
        expect(headerRequest.headers.get(header)).toBe(original);
        const init = fetchWithSsrFGuardMock.mock.lastCall?.[0]?.init;
        expect(init.method).toBe("POST");
        await expect(new Response(init.body).text()).resolves.toBe('{"stream":true}');
      }
    },
  );

  it("escapes query credentials and redacts reflected values from raw HTTP error logs", async () =>
    withTestDir({ prefix: "provider-query-error-log-" }, async (dir) => {
      const logFile = `${dir}/provider.log`;
      setLoggerOverride({ level: "info", consoleLevel: "silent", file: logFile });
      const credential = "gemini&scope=two+#%";
      const encoded = "gemini%26scope%3Dtwo%2B%23%25";
      const sentinel = mintSecretSentinel(credential, { label: "gemini-query" });
      resetSecretRedactionRegistryForTest();
      const payload = { error: { message: `Upstream rejected ${credential}; encoded ${encoded}` } };
      mockResponse(Response.json(payload, { status: 400 }));
      try {
        const response = await buildGuardedModelFetch(headerModel)(`${url}?key=${sentinel}`);
        await expect(response.json()).resolves.toEqual(payload);
        expect(latestGuardedFetchParams().url).toBe(`${url}?key=${encoded}`);
        await flushLogger();
        const message = await readFile(logFile, "utf8");
        expect(message).toContain("Upstream rejected");
        expect(message).not.toContain(credential);
        expect(message).not.toContain(encoded);
      } finally {
        setLoggerOverride(null);
        resetSecretRedactionRegistryForTest();
      }
    }));

  it("rejects unregistered sentinels before guarded fetch", async () => {
    const unknown = "oc-sent-v2.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA.end";
    await expect(
      buildGuardedModelFetch(headerModel)(url, {
        headers: { Authorization: `Bearer ${unknown}` },
      }),
    ).rejects.toThrow(
      `Secret sentinel ${unknown} is not registered in this process; refusing to send request`,
    );
    expect(fetchWithSsrFGuardMock).not.toHaveBeenCalled();
  });
});

describe("buildGuardedModelFetch SSE readability", () => {
  const completionModel = { ...model, api: "openai-completions" as const };
  const url = `${completionModel.baseUrl}/chat/completions`;

  installProviderTransportFetchTestHooks();

  it.each(["prepared HTML", "untyped HTML"])(
    "rejects %s instead of returning a successful stream",
    async (mode) => {
      const { release } = mockStream(
        ["<html>not the API</html>"],
        mode === "prepared HTML" ? "text/html" : undefined,
      );
      const body =
        mode === "prepared HTML"
          ? (await prepareModelRequestBody(undefined)({ model: completionModel.id, stream: true }))
              .body
          : '{"stream":true}';
      await expect(
        buildGuardedModelFetch(completionModel)(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
        }),
      ).rejects.toMatchObject({
        name: "ProviderHttpError",
        status: 200,
        code: "invalid_provider_content_type",
        errorType: "invalid_response",
        message: expect.stringMatching(/baseUrl.*\/v1 path prefix/),
      });
      expect(release).toHaveBeenCalled();
    },
  );

  it.each(["sanitized", "official", "opt-out"])(
    "observes comment lines without event separators on %s streams",
    async (mode) => {
      const chunks = [
        "\uFEFF: 🦞 keep",
        "alive\r",
        "\n: second\n: third\r",
        '🦞: not a comment\nevent: ping\n\ndata: {"ok": true}\n\n',
      ];
      const bytes = new TextEncoder().encode(chunks.join(""));
      mockStream(
        Array.from(bytes, (_, index) => bytes.subarray(index, index + 1)),
        "text/event-stream",
      );
      using decode = vi.spyOn(TextDecoder.prototype, "decode");
      const target =
        mode === "official"
          ? { ...completionModel, provider: "openai", baseUrl: "https://api.openai.com/v1" }
          : completionModel;
      const onSseComment = vi.fn();
      const response = await request(undefined, target, {
        onSseComment,
        sanitizeSse: mode !== "opt-out",
      });

      if (mode === "sanitized") {
        await expect(response.text()).resolves.toBe('data: {"ok": true}\n\n');
      } else {
        expect(new Uint8Array(await response.arrayBuffer())).toEqual(
          new TextEncoder().encode(chunks.join("")),
        );
      }
      expect(onSseComment).toHaveBeenCalledTimes(3);
      if (mode !== "sanitized") {
        expect(decode).not.toHaveBeenCalled();
      }
    },
  );

  it("filters empty events when mixed line endings arrive one byte at a time", async () => {
    const bytes = new TextEncoder().encode(
      'data: {\r\ndata: "ok": true}\n\r\nevent: ping\n\ndata: {"next": true}\r\n\r',
    );
    mockStream(
      Array.from(bytes, (_, index) => bytes.subarray(index, index + 1)),
      "text/event-stream",
    );
    await expect(parseSse(await request(streaming, completionModel))).resolves.toEqual([
      { ok: true },
      { next: true },
    ]);
  });

  it.for(["\n\r", "\r\n\r"])(
    "delivers a mixed-ending event %j before the next chunk",
    async (ending, { signal }) => {
      const source = mockStream([`data: {"ok": true}${ending}`], "text/event-stream", {
        open: true,
      });
      const abort = new AbortController();
      const events = Stream.fromSSEResponse(await request(streaming, completionModel), abort)[
        Symbol.asyncIterator
      ]();
      try {
        await expect(withinTest(events.next(), signal)).resolves.toEqual({
          done: false,
          value: { ok: true },
        });
      } finally {
        source.close();
        abort.abort();
        await events.return?.();
      }
    },
  );

  it.each([
    {
      name: "keeps a split LF with its retained or filtered event",
      chunks: ['data: {"ok": true}\n\r', "\nevent: ping\r\n\r", '\ndata: {"next": true}\n\r', "\n"],
      expected: 'data: {"ok": true}\n\r\ndata: {"next": true}\n\r\n',
    },
    {
      name: "leaves a later LF alone after a mid-chunk boundary",
      chunks: ['data: {"ok": true}\n\rdata: {"next": true}\r\r', "\nevent: ping\n\n"],
      expected: 'data: {"ok": true}\n\rdata: {"next": true}\r\r',
    },
    {
      name: "leaves a later LF alone after a non-LF continuation",
      chunks: ['data: {"ok": true}\n\r', 'data: {"next": true}\r\r', "\nevent: ping\n\n"],
      expected: 'data: {"ok": true}\n\rdata: {"next": true}\r\r',
    },
  ])("preserves mixed-ending CRLF ownership: $name", async ({ chunks, expected }) => {
    mockStream(chunks, "text/event-stream");
    await expect((await request(streaming, completionModel)).text()).resolves.toBe(expected);
  });

  it.each([
    {
      name: "mixed chunked framing and multiline data, excluding blank keepalives",
      chunks: [
        "event: ping\ndata\ndata:\ndata: \t\uFEFF\u00A0\n\nData: ignored\n data: ignored\ndatabase: ignored\nignored\u2028data: ignored\u2029data: ignored\n\n",
        'data: {"ok"',
        ": true}\n",
        "\n",
        "event: ping\r",
        "\rdata: \u0085\r",
        "\rdata: \u200B\r\r",
        'data:\r\ndata: {\r\ndata: "ok": true}\r\ndata: \t\r',
        "\n\r",
        "\n",
        "event: ping\ndata\ndata: \t\uFEFF\u00A0",
      ],
      expected:
        'data: {"ok": true}\n\ndata: \u0085\r\rdata: \u200B\r\r' +
        'data:\r\ndata: {\r\ndata: "ok": true}\r\ndata: \t\r\n\r\n',
    },
    {
      name: "a readable EOF tail ending with a blank data line",
      chunks: ['data: {"ok": true}\ndata: \t'],
      expected: 'data: {"ok": true}\ndata: \t',
    },
  ])("preserves $name", async ({ chunks, expected }) => {
    mockStream(chunks, "text/event-stream");
    await expect((await buildGuardedModelFetch(completionModel)(url)).text()).resolves.toBe(
      expected,
    );
  });
});
