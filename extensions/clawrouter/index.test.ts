import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import { createAssistantMessageEventStream, streamSimple } from "openclaw/plugin-sdk/llm";
import {
  createQueuedWizardPrompter,
  createRuntimeEnv,
  registerSingleProviderPlugin,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { clearLiveCatalogCacheForTests } from "openclaw/plugin-sdk/provider-catalog-live-runtime";
import type { ProviderCatalogContext } from "openclaw/plugin-sdk/provider-catalog-shared";
import { omitNullRequestHeaders } from "openclaw/plugin-sdk/provider-request-headers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const providerAuthRuntimeMocks = vi.hoisted(() => ({
  resolveApiKeyForProvider: vi.fn(),
  isProviderAuthError: (error: unknown, code: string) =>
    error instanceof Error && error.name === "ProviderAuthError" && "code" in error
      ? error.code === code
      : false,
}));

vi.mock("openclaw/plugin-sdk/provider-auth-runtime", () => providerAuthRuntimeMocks);

import plugin from "./index.js";

const LIVE_CATALOG = {
  providers: [
    {
      id: "openai",
      displayName: "OpenAI",
      openaiCompatible: true,
      nativeBaseUrl: "/v1/native/openai",
      routes: [],
      models: [{ id: "openai/gpt-5.5", upstream: "gpt-5.5", capabilities: ["llm.responses"] }],
    },
  ],
};

function streamModel(overrides: Partial<Parameters<StreamFn>[0]> = {}): Parameters<StreamFn>[0] {
  return {
    provider: "clawrouter",
    api: "openai-responses",
    id: "openai/gpt-5.5",
    name: "Test model",
    baseUrl: "https://clawrouter.example/v1",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    maxTokens: 1024,
    ...overrides,
  };
}

function createStreamCapture(
  provider: Awaited<ReturnType<typeof registerSingleProviderPlugin>>,
  agentId?: string,
) {
  const calls: Array<Parameters<StreamFn>[0]> = [];
  const streamFn = vi.fn<StreamFn>((model) => {
    calls.push(model);
    return createAssistantMessageEventStream();
  });
  const wrapped = provider.wrapStreamFn?.({
    provider: "clawrouter",
    modelId: "openai/gpt-5.5",
    agentId,
    streamFn,
  });
  const dispatch = (model = streamModel(), options?: Parameters<StreamFn>[2]) => {
    void wrapped?.(model, { messages: [] }, options);
  };
  return { calls, streamFn, dispatch };
}

function mockCatalogAuth() {
  providerAuthRuntimeMocks.resolveApiKeyForProvider.mockResolvedValue({
    apiKey: "resolved-proxy-key",
  });
  const fetchMock = vi.fn(async () => Response.json(LIVE_CATALOG));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function dynamicModelContext() {
  return {
    config: { models: {} },
    agentDir: "/agent",
    workspaceDir: "/workspace",
    provider: "clawrouter",
    modelId: "openai/gpt-5.5",
    authProfileId: "clawrouter-profile",
  };
}

const SCOPED_AUTH = {
  provider: "clawrouter",
  cfg: { models: {} },
  agentDir: "/agent",
  workspaceDir: "/workspace",
  profileId: "clawrouter-profile",
  lockedProfile: true,
};

function catalogContext(
  apiKey: string,
  discoveryApiKey?: string,
  source: "profile" | "env" = "profile",
): ProviderCatalogContext {
  const auth = { apiKey, discoveryApiKey };
  return {
    config: { models: {} },
    env: {},
    resolveProviderAuth: () => ({ ...auth, mode: "api_key", source }),
    resolveProviderApiKey: () => auth,
  };
}

describe("ClawRouter plugin", () => {
  let provider: Awaited<ReturnType<typeof registerSingleProviderPlugin>>;
  const prepare = (context = dynamicModelContext()) =>
    provider.prepareDynamicModel?.(context as never);
  const expectPrepared = async (context = dynamicModelContext()) =>
    expect(await prepare(context)).toMatchObject({ id: "openai/gpt-5.5" });
  const captureHeaders = (
    agentId: string,
    options?: Parameters<StreamFn>[2],
    headers?: Parameters<StreamFn>[0]["headers"],
  ) => {
    const capture = createStreamCapture(provider, agentId);
    capture.dispatch(streamModel({ headers }), options);
    return omitNullRequestHeaders(capture.calls[0]?.headers) ?? {};
  };
  const resolveLevels = (efforts?: string[], agentRuntime?: string) =>
    provider
      .resolveThinkingProfile?.({
        provider: "clawrouter",
        modelId: "opaque-route-id",
        agentRuntime,
        ...(efforts ? { compat: { supportedReasoningEfforts: efforts } } : {}),
      } as never)
      ?.levels.map((level) => level.id);

  beforeEach(async () => {
    clearLiveCatalogCacheForTests();
    providerAuthRuntimeMocks.resolveApiKeyForProvider.mockReset();
    provider = await registerSingleProviderPlugin(plugin);
  });

  afterEach(() => vi.unstubAllGlobals());

  it("keeps model and upstream denials separate from shared-key failures", () => {
    const denied = JSON.stringify({ error: { code: "model_not_allowed", message: "Denied" } });
    const classify = (
      overrides: Partial<Parameters<NonNullable<typeof provider.classifyFailoverReason>>[0]>,
    ) =>
      provider.classifyFailoverReason?.({
        provider: "clawrouter",
        status: 403,
        errorMessage: "",
        ...overrides,
      });
    const spend = (reason: string) => ({
      status: 429,
      code: "429",
      errorMessage: `429 ${JSON.stringify({ error: { details: { error_code: reason } } })}; Retry-After: 7 seconds`,
    });
    expect(classify(spend("enforced_spend_limit_reached"))).toBe("route_unavailable");
    expect(
      classify({
        status: 429,
        code: "429",
        errorMessage: '429 {"error":{"code":"insufficient_quota"}}',
      }),
    ).toBe("route_unavailable");
    expect(classify({ status: 429, code: "project_spend_limit_exceeded" })).toBe(
      "route_unavailable",
    );
    expect(classify({ code: "model_not_allowed" })).toBe("route_unavailable");
    expect(classify({ code: "403", errorMessage: `403: ${denied}` })).toBe("route_unavailable");
    const oauthCode = "oauth_not_allowed_for_organization";
    const oauthDetails = { error_code: oauthCode };
    expect(classify({ code: oauthCode })).toBe("route_unavailable");
    for (const error of [{ code: oauthCode }, { details: oauthDetails }]) {
      for (const [prefix, suffix] of [
        ["", ""],
        ["403 ", ""],
        ["403: ", ""],
        ["403 ", "; Retry-After: 7 seconds"],
        ["403 ", "; Retry-After: 5e-7 seconds"],
      ]) {
        expect(
          classify({ code: "403", errorMessage: prefix + JSON.stringify({ error }) + suffix }),
        ).toBe("route_unavailable");
      }
    }
    for (const overrides of [
      { code: oauthCode, status: 401 },
      { code: oauthCode, provider: "anthropic" },
      { code: "403", errorMessage: oauthCode },
      {
        code: "proxy_key_revoked",
        errorMessage: JSON.stringify({ error: { details: oauthDetails } }),
      },
      {
        code: "403",
        errorMessage: JSON.stringify({
          error: { code: "proxy_key_revoked", details: oauthDetails },
        }),
      },
      spend("schema_compilation_rate_limit_exceeded"),
      { status: 429, code: "rate_limit_exceeded", errorMessage: "credits_required" },
      { status: 429, code: "insufficient_quota", provider: "openai" },
      { code: "proxy_key_revoked" },
      { code: "403", errorMessage: "403 Forbidden" },
      { code: "403", errorMessage: '403: {"error":{"code":"proxy_key_revoked"}}' },
      { code: "403", errorMessage: `403: {"attempts":[${denied}]}` },
      { code: "403", errorMessage: `403: ${denied.slice(0, -1)}` },
      { code: "403", errorMessage: "model_not_allowed" },
      { code: "proxy_key_revoked", errorMessage: `403: ${denied}` },
      { code: "model_not_allowed", status: 401 },
      { code: "model_not_allowed", provider: "google" },
    ]) {
      expect(classify(overrides)).toBeUndefined();
    }
  });

  it("resolves authoritative catalog thinking profiles without inventing minimal", () => {
    const efforts = ["none", "low", "medium", "high", "xhigh", "max"];
    const catalogLevels = ["off", "low", "medium", "high", "xhigh", "max"];
    expect(resolveLevels(efforts, "openclaw")).toEqual([...catalogLevels, "ultra"]);
    expect(resolveLevels(efforts, "auto")).toEqual([...catalogLevels, "ultra"]);
    expect(resolveLevels(efforts, "codex")).toEqual(catalogLevels);
    expect(resolveLevels(efforts)).toEqual(catalogLevels);
    expect(resolveLevels()).toBeUndefined();
  });

  it("bounds configured thinking metadata at the provider hook", () => {
    const bounded = resolveLevels(["ultra", "custom", "none", "none", "max"], "openclaw");
    expect(bounded).toEqual(["off", "max", "ultra"]);
    expect(resolveLevels(["ultra", "custom"])).toBeUndefined();
  });

  it.each(["wrapStreamFn", "wrapSimpleCompletionStreamFn"] as const)(
    "%s sends inline audio URLs on routed OpenAI Responses without altering SDK input",
    async (hook) => {
      const { streamFn } = createStreamCapture(provider);
      const model = streamModel();
      const wrapped = provider[hook]?.({ provider: "clawrouter", modelId: model.id, streamFn });
      const text = { type: "input_text", text: "Listen" };
      const image = { type: "input_image", image_url: "data:image/png;base64,AA==" };
      const audio = {
        type: "input_audio",
        input_audio: { data: "UklGRgQAAABXQVZF", format: "wav" },
      };
      const original = {
        input: [{ type: "message", role: "user", content: [text, audio, image] }],
      };
      const snapshot = structuredClone(original);
      void wrapped?.(model, { messages: [] }, { onPayload: async () => original });
      const request = await streamFn.mock.calls[0]?.[2]?.onPayload?.({}, model);
      expect(request).toEqual({
        input: [
          {
            type: "message",
            role: "user",
            content: [
              text,
              { type: "input_audio", audio_url: "data:audio/wav;base64,UklGRgQAAABXQVZF" },
              image,
            ],
          },
        ],
      });
      expect(original).toEqual(snapshot);
    },
  );

  it.each(["wrapStreamFn", "wrapSimpleCompletionStreamFn"] as const)(
    "%s attaches the proxy key only at request dispatch",
    (hook) => {
      const { calls, streamFn } = createStreamCapture(provider);
      expect(
        provider[hook]?.({ provider: "clawrouter", modelId: "openai/gpt-5.5" }),
      ).toBeUndefined();
      const wrapped = provider[hook]?.({
        provider: "clawrouter",
        modelId: "openai/gpt-5.5",
        streamFn,
      });

      void wrapped?.(
        streamModel({
          headers: { "x-request-id": "request-1" },
        }),
        { messages: [] },
        { apiKey: "runtime-proxy-key", requestId: "automatic-call-id" },
      );

      expect(calls[0]?.headers).toEqual({
        "x-request-id": "request-1",
        "X-ClawRouter-Client": "openclaw",
        Authorization: "Bearer runtime-proxy-key",
      });
    },
  );

  it.each([
    ["a configured row", {}],
    [
      "a discovered row",
      {
        params: {
          clawrouterRoute: {
            api: "openai-responses",
            baseUrl: "https://clawrouter.example/v1",
            upstreamModel: "gpt-5.5",
          },
        },
      },
    ],
  ] as const)("keeps optional tool inputs optional for %s on OpenAI Responses", async (_, row) => {
    const payloads: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async (input, init) => {
        payloads.push((await new Request(input, init).json()) as Record<string, unknown>);
        const completed = { status: "completed", output: [], usage: { input_tokens: 1 } };
        return new Response(
          `data: ${JSON.stringify({ type: "response.completed", response: completed })}\n\n`,
          { headers: { "Content-Type": "text/event-stream" } },
        );
      }),
    );
    const wrapped = provider.wrapStreamFn?.({
      provider: "clawrouter",
      modelId: "openai/gpt-5.5",
      streamFn: streamSimple,
    });
    const parameters = {
      type: "object",
      properties: { document: { type: "string" }, recommendation: { type: "string" } },
      required: ["document"],
      additionalProperties: false,
    };
    const stream = await wrapped!(
      streamModel(row),
      {
        messages: [{ role: "user", content: "Send the synthetic document", timestamp: 1 }],
        tools: [{ name: "send_report", description: "Send a document", parameters }],
      },
      { apiKey: "synthetic-router-key", cacheRetention: "none" },
    );
    await stream.result();
    expect(payloads[0]?.tools).toEqual([
      {
        type: "function",
        name: "send_report",
        description: "Send a document",
        strict: false,
        parameters,
      },
    ]);
  });

  it.each(["wrapStreamFn", "wrapSimpleCompletionStreamFn"] as const)(
    "%s preserves the catalog model identity through an Anthropic response",
    async (hook) => {
      const selected = "anthropic/claude-sonnet-4-6";
      const upstream = "claude-sonnet-4-6";
      const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
        expect(await new Request(input, init).json()).toMatchObject({ model: upstream });
        const events = [
          {
            type: "message_start",
            message: {
              id: "msg_fixture",
              type: "message",
              role: "assistant",
              model: upstream,
              content: [],
              usage: { input_tokens: 1, output_tokens: 0 },
            },
          },
          { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
          { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello" } },
          { type: "content_block_stop", index: 0 },
          {
            type: "message_delta",
            delta: { stop_reason: "end_turn" },
            usage: { output_tokens: 1 },
          },
          { type: "message_stop" },
        ];
        return new Response(
          events
            .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
            .join(""),
          { headers: { "content-type": "text/event-stream" } },
        );
      });
      vi.stubGlobal("fetch", fetch);
      const model = streamModel({
        api: "anthropic-messages",
        id: selected,
        params: {
          clawrouterRoute: {
            api: "anthropic-messages",
            baseUrl: "https://clawrouter.example/v1/native/anthropic",
            upstreamModel: upstream,
          },
        },
      });
      const wrapped = provider[hook]?.({
        provider: "clawrouter",
        modelId: selected,
        streamFn: streamSimple,
      });
      if (!wrapped) {
        throw new Error(`missing ClawRouter ${hook}`);
      }
      const stream = await wrapped(
        model,
        { messages: [{ role: "user", content: "Say hello.", timestamp: 0 }] },
        { apiKey: "fixture-router-key", maxTokens: 64 },
      );
      if (hook === "wrapStreamFn") {
        for await (const event of stream) {
          const message =
            event.type === "done"
              ? event.message
              : event.type === "error"
                ? event.error
                : event.partial;
          if (message) {
            expect(message.model).toBe(selected);
          }
        }
      }
      expect(await stream.result()).toMatchObject({
        provider: "clawrouter",
        model: selected,
        responseModel: upstream,
        content: [{ type: "text", text: "Hello" }],
        stopReason: "stop",
      });
      expect(fetch).toHaveBeenCalledOnce();
    },
  );

  it("attaches bounded attribution without overriding configured metadata", () => {
    const longRunId = `run-${"r".repeat(300)}`;
    const first = captureHeaders(
      "main",
      {
        apiKey: "runtime-proxy-key",
        requestId: `${longRunId}:model:1`,
        sessionId: `session-${"x".repeat(300)}`,
      },
      { "x-clawrouter-client": "managed-openclaw", "X-ClawRouter-Project-Id": "fakeco" },
    );
    const second = captureHeaders("main", { requestId: `${longRunId}:model:2` });
    const third = captureHeaders("main", { requestId: "turn-😀:model:3" });
    expect(first).toMatchObject({
      "x-clawrouter-client": "managed-openclaw",
      "X-ClawRouter-Agent-Id": "main",
      "X-ClawRouter-Project-Id": "fakeco",
      Authorization: "Bearer runtime-proxy-key",
    });
    expect(first?.["X-ClawRouter-Session-Id"]).toHaveLength(256);
    expect(first?.["X-ClawRouter-Session-Id"]).toMatch(/~[a-f0-9]{16}$/u);
    expect(first?.["X-Request-ID"]).toHaveLength(128);
    expect(first?.["X-Request-ID"]).toMatch(/~[a-f0-9]{16}:model:1$/u);
    expect(second?.["X-Request-ID"]).toMatch(/~[a-f0-9]{16}:model:2$/u);
    expect(second?.["X-Request-ID"]).not.toBe(first?.["X-Request-ID"]);
    expect(third?.["X-Request-ID"]).toMatch(/^turn-_~[a-f0-9]{16}:model:3$/u);
  });

  it("sanitizes Unicode attribution to distinct printable ASCII ByteStrings", () => {
    const first = captureHeaders("agent-😀中文-id", { sessionId: "session-🚀测试-id" });
    const second = captureHeaders("agent-🚀中文-id", { sessionId: "session-😀测试-id" });
    for (const headers of [first, second]) {
      expect(headers["X-ClawRouter-Agent-Id"]).toMatch(/^agent-___-id~[a-f0-9]{16}$/u);
      expect(headers["X-ClawRouter-Session-Id"]).toMatch(/^session-___-id~[a-f0-9]{16}$/u);
      expect(() => new Headers(headers)).not.toThrow();
    }
    expect(first["X-ClawRouter-Agent-Id"]).not.toBe(second["X-ClawRouter-Agent-Id"]);
    expect(first["X-ClawRouter-Session-Id"]).not.toBe(second["X-ClawRouter-Session-Id"]);
  });

  it("keeps encoded and lone-surrogate attribution ids distinct", () => {
    const capture = (id: string) => captureHeaders(id)["X-ClawRouter-Agent-Id"]!;
    const first = capture("agent-😀");
    const captured = [first, capture(first), capture("agent-\uD800"), capture("agent-\uD801")];
    expect(captured[1]).not.toBe(captured[0]);
    expect(captured[2]).not.toBe(captured[3]);
    for (const value of captured) {
      expect(value).toMatch(/^[\x20-\x7E]+$/u);
      expect(() => new Headers({ "X-ClawRouter-Agent-Id": value })).not.toThrow();
    }
  });

  it("keeps an explicit per-request header ahead of the automatic model-call id", () => {
    const { calls, streamFn, dispatch } = createStreamCapture(provider);
    dispatch(streamModel(), {
      headers: { "x-request-id": "operator-request" },
      requestId: "automatic-call-id",
    });
    expect(calls[0]?.headers).not.toHaveProperty("X-Request-ID");
    expect(streamFn.mock.calls[0]?.[2]?.headers).toEqual({ "x-request-id": "operator-request" });
  });

  it("omits unsafe attribution header values", () => {
    const { calls, dispatch } = createStreamCapture(provider, "bad\nagent");
    dispatch(streamModel(), {
      apiKey: "runtime-proxy-key",
      requestId: "bad\nrequest",
      sessionId: "bad\rsession",
    });
    expect(calls[0]?.headers).toEqual({
      "X-ClawRouter-Client": "openclaw",
      Authorization: "Bearer runtime-proxy-key",
    });
  });

  it.each([
    { timeoutSeconds: undefined, latency: 6_000, selected: false },
    { timeoutSeconds: 1, latency: 2_000, selected: false },
    { timeoutSeconds: 9, latency: 6_000, selected: true },
  ])(
    "uses the configured provider timeout in Quick start ($timeoutSeconds seconds)",
    async ({ timeoutSeconds, latency, selected }) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      const started = Promise.withResolvers<void>();
      const fetchCatalog = vi.fn(async (_url: string, init: RequestInit) => {
        started.resolve();
        return new Promise<Response>((resolve, reject) => {
          const reply = setTimeout(() => resolve(Response.json(LIVE_CATALOG)), latency);
          init.signal?.addEventListener(
            "abort",
            () => {
              clearTimeout(reply);
              reject(new Error("Catalog request timed out"));
            },
            { once: true },
          );
        });
      });
      vi.stubGlobal("fetch", fetchCatalog);
      const { prompter, progress } = createQueuedWizardPrompter();
      const clawrouter = { baseUrl: "https://127.0.0.1:18443/v1", models: [], timeoutSeconds };
      try {
        const run = provider.auth[0]!.run({
          config: { models: { providers: { clawrouter } } },
          env: {},
          opts: { clawrouterApiKey: "test-proxy-key" },
          selectSetupModel: true,
          prompter,
          runtime: createRuntimeEnv(),
          isRemote: false,
          openUrl: vi.fn(),
          oauth: { createVpsAwareHandlers: vi.fn() },
        });
        await started.promise;
        await vi.advanceTimersByTimeAsync(latency);
        const result = await run;
        expect(fetchCatalog).toHaveBeenCalledOnce();
        expect(progress.mock.results[0]?.value.stop).toHaveBeenCalledOnce();
        if (selected) {
          expect(result.defaultModel).toBe("clawrouter/openai/gpt-5.5");
        } else {
          expect(result).toMatchObject({
            profiles: [],
            setupError: expect.stringContaining("retry"),
          });
        }
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("returns the granted chat model to Quick start after key confirmation", async () => {
    const fetchMock = mockCatalogAuth();
    const { prompter, progress } = createQueuedWizardPrompter();
    const ctx = {
      config: {},
      env: {},
      opts: { clawrouterApiKey: "test-proxy-key" },
      prompter,
      runtime: createRuntimeEnv(),
      isRemote: false,
      openUrl: vi.fn(),
      oauth: { createVpsAwareHandlers: vi.fn() },
    };
    const method = provider.auth[0]!;
    for (const login of [ctx, { ...ctx, credentialOnly: true }]) {
      expect((await method.run(login)).profiles).toHaveLength(1);
    }
    expect(fetchMock).not.toHaveBeenCalled();
    fetchMock.mockRejectedValueOnce(new Error("offline"));
    expect(await method.run({ ...ctx, selectSetupModel: true })).toMatchObject({
      profiles: [],
      setupError: expect.stringContaining("retry"),
    });
    expect(progress).toHaveBeenCalledBefore(fetchMock);
    expect(progress.mock.results[0]?.value.stop).toHaveBeenCalledOnce();
    const result = await method.run({ ...ctx, selectSetupModel: true });
    expect(progress.mock.results[1]?.value.stop).toHaveBeenCalledOnce();
    expect(result.defaultModel).toBe("clawrouter/openai/gpt-5.5");
  });

  it("resolves managed secret refs before scoped discovery", async () => {
    const fetchMock = mockCatalogAuth();
    const result = await provider?.catalog?.run({
      ...catalogContext("secretref-managed"),
      agentDir: "/agent",
      workspaceDir: "/workspace",
      resolveProviderAuth: () => ({
        apiKey: "secretref-managed",
        discoveryApiKey: undefined,
        mode: "api_key",
        source: "profile",
        profileId: "clawrouter-profile",
      }),
    });
    if (!result || !("provider" in result)) {
      throw new Error("expected ClawRouter catalog provider result");
    }
    expect(result.provider.apiKey).toBe("secretref-managed");
    expect(result.provider.models.map((model) => model.id)).toEqual(["openai/gpt-5.5"]);
    expect(providerAuthRuntimeMocks.resolveApiKeyForProvider).toHaveBeenCalledWith(SCOPED_AUTH);
    const fetchCall = fetchMock.mock.calls[0] as unknown as [string, RequestInit] | undefined;
    expect(new Headers(fetchCall?.[1]?.headers).get("Authorization")).toBe(
      "Bearer resolved-proxy-key",
    );
  });

  it("reports key resolution failures to discovery and stays quiet without a key", async () => {
    const fetchMock = mockCatalogAuth();
    const context = {
      ...catalogContext("unused"),
      resolveProviderAuth: () => ({
        apiKey: undefined,
        discoveryApiKey: undefined,
        mode: "api_key" as const,
        source: "profile" as const,
      }),
    };
    providerAuthRuntimeMocks.resolveApiKeyForProvider.mockRejectedValueOnce(
      new Error("secret provider timed out"),
    );
    await expect(provider?.catalog?.run(context)).rejects.toThrow("secret provider timed out");
    providerAuthRuntimeMocks.resolveApiKeyForProvider.mockRejectedValueOnce(
      Object.assign(new Error("No API key found"), {
        name: "ProviderAuthError",
        code: "missing-provider-auth",
      }),
    );
    expect(await provider?.catalog?.run(context)).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("surfaces catalog authentication failures", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("Unauthorized", { status: 401 })),
    );
    await expect(
      provider?.catalog?.run({
        ...catalogContext("invalid-proxy-key", "invalid-proxy-key", "env"),
        env: { CLAWROUTER_API_KEY: "invalid-proxy-key" },
      }),
    ).rejects.toThrow(/401/u);
  });

  it("resolves configured catalog models through a stored auth profile", async () => {
    mockCatalogAuth();
    const context = dynamicModelContext();
    expect(provider?.preferRuntimeResolvedModel?.(context as never)).toBe(true);
    expect(await provider.prepareDynamicModel?.(context as never)).toMatchObject({
      id: "openai/gpt-5.5",
      provider: "clawrouter",
      api: "openai-responses",
      baseUrl: "https://clawrouter.openclaw.ai/v1",
    });
    expect(providerAuthRuntimeMocks.resolveApiKeyForProvider).toHaveBeenCalledWith(SCOPED_AUTH);
    providerAuthRuntimeMocks.resolveApiKeyForProvider.mockResolvedValue(undefined);
    expect(await provider.prepareDynamicModel?.(context as never)).toBeUndefined();
  });

  it("keeps the selected Responses input separate from canonical input across refreshes", async () => {
    const fetchMock = mockCatalogAuth();
    const source = LIVE_CATALOG.providers[0]!;
    for (const input of [["text", "audio"], ["text"]]) {
      clearLiveCatalogCacheForTests();
      fetchMock.mockResolvedValueOnce(
        Response.json({
          providers: [
            {
              ...source,
              models: [
                {
                  ...source.models[0],
                  input: ["text", "audio"],
                  nativeCapabilities: {
                    version: "clawrouter.native-capabilities.v1",
                    endpoints: {
                      responses: { input },
                      chat_completions: { input: ["text", "audio"] },
                    },
                  },
                },
              ],
            },
          ],
        }),
      );
      expect(await prepare()).toMatchObject({
        input: ["text"],
        [Symbol.for("openclaw.internal.endpoint-input.v1")]: {
          api: "openai-responses",
          baseUrl: "https://clawrouter.openclaw.ai/v1",
          modalities: input,
        },
      });
    }
  });

  it("returns only the requested model from the caller's credential and endpoint", async () => {
    providerAuthRuntimeMocks.resolveApiKeyForProvider
      .mockResolvedValueOnce({ apiKey: "catalog-key-a" })
      .mockResolvedValueOnce({ apiKey: "catalog-key-b" })
      .mockResolvedValue({ apiKey: "catalog-key-a" });
    const { promise: firstResponse, resolve: finishFirst } = Promise.withResolvers<Response>();
    const firstStarted = Promise.withResolvers<void>();
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      if (new Headers(init.headers).get("Authorization") === "Bearer catalog-key-a") {
        firstStarted.resolve();
        return firstResponse;
      }
      return Response.json({ providers: [] });
    });
    vi.stubGlobal("fetch", fetchMock);
    const context = dynamicModelContext();
    const first = prepare(context);
    try {
      await Promise.race([firstStarted.promise, first]);
      const other = await provider.prepareDynamicModel?.({
        ...context,
        authProfileId: "other-profile",
        providerConfig: { baseUrl: "https://other.example/v1", models: [] },
      } as never);
      expect(other).toBeUndefined();
      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
        "https://clawrouter.openclaw.ai/v1/catalog",
        "https://other.example/v1/catalog",
      ]);
    } finally {
      finishFirst?.(Response.json(LIVE_CATALOG));
      await first;
    }
    expect(await first).toMatchObject({ id: "openai/gpt-5.5" });
    await expectPrepared(context);
    expect(await prepare({ ...context, modelId: "not-granted" })).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("discovers Fusion only from its key's unified offer and executes the chat stream", async () => {
    providerAuthRuntimeMocks.resolveApiKeyForProvider.mockResolvedValue({ apiKey: "fusion-key" });
    const offer = {
      modelId: "clawrouter/fusion",
      endpoint: "chat_completions",
      transport: "http",
      routeKind: "unified",
      route: "/v1/chat/completions",
      eligible: true,
    };
    const row = {
      id: "clawrouter",
      displayName: "ClawRouter Fusion",
      allowed: true,
      executable: true,
      openaiCompatible: true,
      nativeBaseUrl: "/v1",
      routes: [],
      offers: [offer],
      models: [
        {
          id: "clawrouter/fusion",
          upstream: "clawrouter/fusion",
          capabilities: ["llm.chat"],
        },
      ],
    };
    let advertisedOffer = offer;
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const request = new Request(input, init);
      if (request.url.endsWith("/v1/catalog")) {
        return Response.json({ providers: [{ ...row, offers: [advertisedOffer] }] });
      }
      expect(request.url).toBe("https://clawrouter.example/v1/chat/completions");
      expect(request.headers.get("authorization")).toBe("Bearer fusion-key");
      expect(await request.json()).toMatchObject({ model: "clawrouter/fusion", stream: true });
      const chunk = {
        id: "fixture",
        object: "chat.completion.chunk",
        created: 0,
        model: "clawrouter/fusion",
        choices: [
          { index: 0, delta: { role: "assistant", content: "Hello" }, finish_reason: "stop" },
        ],
        usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
      };
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    });
    vi.stubGlobal("fetch", fetch);
    const context = {
      ...dynamicModelContext(),
      modelId: "clawrouter/fusion",
      providerConfig: { baseUrl: "https://clawrouter.example/v1", models: [] },
    };
    const model = await prepare(context);
    expect(model).toMatchObject({ id: "clawrouter/fusion", api: "openai-completions" });
    if (!model) {
      throw new Error("Fusion was not discovered");
    }
    const wrapped = provider.wrapStreamFn?.({
      provider: "clawrouter",
      modelId: model.id,
      streamFn: streamSimple,
    });
    if (!wrapped) {
      throw new Error("missing stream wrapper");
    }
    const result = await (
      await wrapped(
        model,
        { messages: [{ role: "user", content: "Hello", timestamp: 0 }] },
        { apiKey: "fusion-key", maxTokens: 64 },
      )
    ).result();
    expect(result.content).toEqual([{ type: "text", text: "Hello" }]);
    expect(result.usage).toMatchObject({ input: 2, output: 1 });
    expect(fetch).toHaveBeenCalledTimes(2);
    for (const patch of [
      { eligible: false },
      { modelId: "other/model" },
      { routeKind: "native" },
      { route: "/v1/playground/v1/chat/completions" },
      { endpoint: "responses" },
    ]) {
      clearLiveCatalogCacheForTests();
      advertisedOffer = { ...offer, ...patch };
      await expect(prepare(context)).resolves.toBeUndefined();
    }
  });

  it("keeps turns on their published model row while the catalog is unreachable", async () => {
    providerAuthRuntimeMocks.resolveApiKeyForProvider
      .mockResolvedValueOnce({ apiKey: "proxy-key" })
      .mockResolvedValueOnce({ apiKey: "other-key" })
      .mockResolvedValue({ apiKey: "proxy-key" });
    const retry = Promise.withResolvers<Response>();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(Response.json(LIVE_CATALOG))
      .mockRejectedValueOnce(new DOMException("request timed out", "TimeoutError"))
      .mockRejectedValueOnce(new DOMException("request timed out", "TimeoutError"))
      .mockReturnValueOnce(retry.promise);
    vi.stubGlobal("fetch", fetchMock);
    const context = dynamicModelContext();
    await expectPrepared(context);
    await expect(prepare(context)).resolves.toBeUndefined();
    clearLiveCatalogCacheForTests();
    await expect(prepare(context)).resolves.toBeUndefined();
    await expect(prepare(context)).resolves.toBeUndefined();
    await expect(prepare(context)).resolves.toBeUndefined();
    const modelId = "anthropic/claude-opus-5-5";
    const claude = {
      ...context,
      modelId,
      modelRegistry: { find: () => streamModel({ id: modelId }) },
    };
    await expect(prepare(claude)).rejects.toMatchObject({ code: "clawrouter_catalog_unavailable" });
    const route = {
      api: "anthropic-messages",
      baseUrl: "https://router.example/v1/native/anthropic",
    };
    const retained = { ...streamModel({ id: modelId }), params: { clawrouterRoute: route } };
    const published = { ...claude, modelRegistry: { find: () => retained } };
    await expect(prepare(published)).resolves.toMatchObject(route);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    retry.resolve(Response.json(LIVE_CATALOG));
    await vi.waitFor(expectPrepared);
    await expect(prepare(claude)).rejects.toThrow(/does not offer/);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    clearLiveCatalogCacheForTests();
    for (const status of [401, 403]) {
      fetchMock.mockResolvedValueOnce(Response.json({}, { status }));
      await expect(prepare(claude)).rejects.toMatchObject({ status });
    }
  });

  it.each([
    [
      "anthropic-messages",
      "anthropic/claude-sonnet-4-6",
      { preserveNativeAnthropicToolUseIds: true, validateAnthropicTurns: true },
    ],
    ["google-generative-ai", "google/gemini-3.5-flash", { validateGeminiTurns: true }],
    ["openai-completions", "deepseek/deepseek-v4-flash", { sanitizeToolCallIds: true }],
    [
      "openai-completions",
      "mistral/mistral-large-latest",
      { sanitizeToolCallIds: true, toolCallIdMode: "strict9" },
    ],
    ["openai-completions", "openrouter/mistralai/large", { toolCallIdMode: "strict" }],
    ["openai-responses", "mistral/mistral-large-latest", { toolCallIdMode: "strict" }],
  ])("dispatches replay policy for %s", (modelApi, modelId, expected) => {
    expect(
      provider.buildReplayPolicy?.({ provider: "clawrouter", modelApi, modelId } as never),
    ).toMatchObject(expected);
  });

  it("uses native reasoning for Gemini GenerateContent only", () => {
    const context = { provider: "clawrouter", modelId: "google/gemini-4-neon" };
    expect(
      provider.resolveReasoningOutputMode?.({ ...context, modelApi: "google-generative-ai" }),
    ).toBe("native");
    expect(
      provider.resolveReasoningOutputMode?.({ ...context, modelApi: "openai-completions" }),
    ).toBeUndefined();
  });

  function toolSchema(name: string, parameters: unknown) {
    return [{ name, description: "Test tool", parameters }];
  }
  const object = (properties: Record<string, unknown>) => ({ type: "object", properties });
  const emptyObject = object({});
  const bareObject = { type: "object" };
  const array = (items: unknown) => ({ type: "array", items });
  function normalize(tools: unknown[], modelId = "perplexity/sonar-pro") {
    return provider.normalizeToolSchemas?.(schemaContext(modelId, tools));
  }
  function expectViolations(toolName: string, tools: unknown[], violations: string[]) {
    expect(provider.inspectToolSchemas?.(schemaContext("perplexity/sonar-pro", tools))).toEqual([
      { toolName, toolIndex: 0, violations },
    ]);
  }
  function schemaContext(modelId: string, tools: unknown[]) {
    return { provider: "clawrouter", modelId, modelApi: "openai-responses", tools } as never;
  }
  it("normalizes exec-like object maps", () => {
    const tools = toolSchema("exec", {
      ...object({
        env: {
          ...bareObject,
          patternProperties: { "^.*$": bareObject },
          additionalProperties: bareObject,
        },
      }),
      additionalProperties: false,
    });
    expect(normalize(tools)?.[0]?.parameters).toEqual(object({ env: emptyObject }));
    expectViolations("exec", tools, [
      "exec.parameters.properties.env.patternProperties",
      "exec.parameters.properties.env.additionalProperties",
      "exec.parameters.additionalProperties",
      "exec.parameters.properties.env.properties",
    ]);
  });
  const nestedUnion = (value: unknown) =>
    array(object({ value: { anyOf: [value, { type: "string" }] } }));
  it.each([
    [
      "nested unions, arrays, and definitions",
      {
        ...bareObject,
        anyOf: [{ ...bareObject, additionalProperties: true }, nestedUnion(bareObject)],
        $defs: { metadata: { ...bareObject, patternProperties: { ".*": { type: "string" } } } },
      },
      {
        ...emptyObject,
        anyOf: [emptyObject, nestedUnion(emptyObject)],
        $defs: { metadata: emptyObject },
      },
    ],
    [
      "dependentSchemas and unevaluatedProperties containers",
      {
        ...emptyObject,
        dependentSchemas: { x: { ...bareObject, additionalProperties: false } },
        unevaluatedProperties: bareObject,
        additionalItems: { ...bareObject, additionalProperties: false },
      },
      {
        ...emptyObject,
        dependentSchemas: { x: emptyObject },
        unevaluatedProperties: emptyObject,
        additionalItems: emptyObject,
      },
    ],
  ])("normalizes %s", (_name, input, expected) => {
    expect(normalize(toolSchema("nested", input))?.[0]?.parameters).toEqual(expected);
  });
  it("treats union types containing object as object schemas", () => {
    const tools = toolSchema(
      "union",
      object({
        payload: { type: ["object", "null"], additionalProperties: { type: "string" } },
      }),
    );
    expect(normalize(tools)?.[0]?.parameters).toEqual(
      object({ payload: { type: ["object", "null"], properties: {} } }),
    );
    expectViolations("union", tools, [
      "union.parameters.properties.payload.additionalProperties",
      "union.parameters.properties.payload.properties",
    ]);
  });
  it("routes only Perplexity models through the plugin-local normalizer", () => {
    const tools = toolSchema("exec", {
      type: "object",
      patternProperties: { ".*": { type: "string" } },
    });
    expect(normalize(tools, "PeRpLeXiTy/sonar-pro")?.[0]?.parameters).toEqual(emptyObject);
    expect(normalize(tools, "openai/gpt-5.5")).toBe(tools);
  });
});
