import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { stream as streamModel, type Model } from "openclaw/plugin-sdk/llm";
import {
  notifyProviderStreamOpened,
  withProviderAcceptanceObserver,
} from "openclaw/plugin-sdk/provider-transport-runtime";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AnthropicVertexStreamDeps } from "./stream-runtime.js";
import { createStreamDeps } from "./stream.test-support.js";

let createAnthropicVertexStreamFn: typeof import("./stream-runtime.js").createAnthropicVertexStreamFn;
let createAnthropicVertexStreamFnForModel: typeof import("./stream-runtime.js").createAnthropicVertexStreamFnForModel;

function makeModel(params: {
  id: string;
  maxTokens?: number;
  params?: Record<string, unknown>;
  reasoning?: boolean;
  thinkingLevelMap?: Model<"anthropic-messages">["thinkingLevelMap"];
}): Model<"anthropic-messages"> {
  return {
    id: params.id,
    name: params.id,
    api: "anthropic-messages",
    provider: "anthropic-vertex",
    baseUrl: "https://us-east5-aiplatform.googleapis.com",
    reasoning: params.reasoning ?? true,
    maxTokens: params.maxTokens ?? 128_000,
    contextWindow: 1_000_000,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    ...(params.params ? { params: params.params } : {}),
    ...(params.thinkingLevelMap ? { thinkingLevelMap: params.thinkingLevelMap } : {}),
  };
}

type PayloadHook = (payload: unknown, payloadModel: unknown) => Promise<unknown>;

function streamTransportOptions(
  streamAnthropicMock: ReturnType<typeof vi.fn>,
): Record<string, unknown> {
  const options = streamAnthropicMock.mock.calls[0]?.[2];
  if (!options || typeof options !== "object") {
    throw new Error("Expected streamAnthropic transport options");
  }
  return options as Record<string, unknown>;
}

function buildBudgetedTransportPayload() {
  return {
    system: [
      { type: "text", text: "Stable prefix", cache_control: { type: "ephemeral" } },
      { type: "text", text: "Dynamic suffix" },
    ],
    tools: [
      { name: "exec", input_schema: { type: "object" }, cache_control: { type: "ephemeral" } },
    ],
    messages: [
      {
        role: "user",
        content: [{ type: "text", text: "Hello", cache_control: { type: "ephemeral" } }],
      },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "exec", input: {} }] },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "t1",
            content: [],
            cache_control: { type: "ephemeral" },
          },
        ],
      },
    ],
  };
}

function captureOptions(
  model: Model<"anthropic-messages">,
  options: Parameters<ReturnType<typeof createAnthropicVertexStreamFn>>[2] = {},
) {
  const { deps, streamAnthropicMock } = createStreamDeps();
  const streamFn = createAnthropicVertexStreamFn("vertex-project", "us-east5", undefined, deps);
  void streamFn(model, { messages: [] }, options);
  return streamTransportOptions(streamAnthropicMock);
}

async function capturePayload(
  modelOptions: Parameters<typeof makeModel>[0],
  options: Parameters<ReturnType<typeof createAnthropicVertexStreamFn>>[2],
) {
  const { deps } = createStreamDeps();
  const streamFn = createAnthropicVertexStreamFn(
    "vertex-project",
    "us-east5",
    undefined,
    { ...deps, streamAnthropic: streamModel },
    {},
  );
  const onPayload = vi.fn((_payload: unknown) => {
    throw new Error("stop before network");
  });
  const model = makeModel(modelOptions);
  const stream = await streamFn(
    model,
    { messages: [{ role: "user", content: "hello", timestamp: 0 }] },
    { ...options, onPayload },
  );
  const result = await stream.result();
  expect(onPayload, result.errorMessage).toHaveBeenCalledOnce();
  return onPayload.mock.calls[0]?.[0];
}

describe("createAnthropicVertexStreamFn", () => {
  beforeEach(() => {
    vi.stubEnv("GOOGLE_APPLICATION_CREDENTIALS", undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  beforeAll(async () => {
    ({ createAnthropicVertexStreamFn, createAnthropicVertexStreamFnForModel } =
      await import("./stream-runtime.js"));
  });

  it("uses resolver defaults only when no environment override is supplied", () => {
    vi.stubEnv("ANTHROPIC_VERTEX_PROJECT_ID", "default-project");
    vi.stubEnv("GOOGLE_CLOUD_LOCATION", "us-east5");
    const { deps, anthropicVertexCtorMock, googleAuthClient, buildLastClient } = createStreamDeps();
    const model = makeModel({ id: "claude-sonnet-5" });
    void createAnthropicVertexStreamFnForModel({}, undefined, deps)(model, { messages: [] }, {});
    buildLastClient();
    void createAnthropicVertexStreamFnForModel(
      {},
      { GOOGLE_CLOUD_PROJECT: "explicit-project", CLOUD_ML_REGION: "global" },
      deps,
    )(model, { messages: [] }, {});
    buildLastClient();
    expect(anthropicVertexCtorMock.mock.calls).toEqual([
      [
        {
          googleAuth: googleAuthClient,
          maxRetries: 0,
          projectId: "default-project",
          region: "us-east5",
        },
      ],
      [
        {
          googleAuth: googleAuthClient,
          maxRetries: 0,
          projectId: "explicit-project",
          region: "global",
        },
      ],
    ]);
  });

  it("omits projectId when ADC credentials are used without an explicit project", () => {
    const { deps, anthropicVertexCtorMock, googleAuthClient, buildLastClient } = createStreamDeps();
    void createAnthropicVertexStreamFn(
      undefined,
      "global",
      undefined,
      deps,
    )(makeModel({ id: "claude-sonnet-5" }), { messages: [] }, {});
    buildLastClient();

    expect(anthropicVertexCtorMock).toHaveBeenCalledWith({
      googleAuth: googleAuthClient,
      maxRetries: 0,
      region: "global",
    });
  });

  it("passes bounded ADC credentials to google-auth-library", () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "openclaw-anthropic-vertex-stream-adc-"));
    const credentialsPath = path.join(tempDir, "application_default_credentials.json");
    const credentials = {
      type: "service_account",
      project_id: "vertex-project",
    };
    const json = JSON.stringify(credentials);
    const env = { GOOGLE_APPLICATION_CREDENTIALS: credentialsPath } as NodeJS.ProcessEnv;
    const { deps, googleAuthCtorMock } = createStreamDeps();
    try {
      writeFileSync(credentialsPath, `${json}${" ".repeat(1024 * 1024 - json.length)}`);
      createAnthropicVertexStreamFnForModel({}, env, deps);
      expect(googleAuthCtorMock).toHaveBeenCalledWith({
        scopes: ["https://www.googleapis.com/auth/cloud-platform"],
        credentials,
        clientOptions: {
          transporterOptions: { fetchImplementation: expect.any(Function) },
        },
      });

      writeFileSync(credentialsPath, `${json}${" ".repeat(1024 * 1024 + 1 - json.length)}`);
      expect(() => createAnthropicVertexStreamFnForModel({}, env, deps)).toThrowError(
        expect.objectContaining({
          name: "FsSafeError",
          code: "too-large",
          message: `Anthropic Vertex ADC credentials file at ${credentialsPath} exceeds 1048576 bytes.`,
        }),
      );
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("uses provider-local proxy-aware fetch without mutating the global window", async () => {
    const { deps, anthropicVertexCtorMock, googleAuthCtorMock, googleAuthClient, buildLastClient } =
      createStreamDeps();
    const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");

    void createAnthropicVertexStreamFn(
      "vertex-project",
      "us-east5",
      undefined,
      deps,
    )(makeModel({ id: "claude-sonnet-5" }), { messages: [] }, {});
    buildLastClient();

    expect(googleAuthCtorMock).toHaveBeenCalledWith({
      scopes: ["https://www.googleapis.com/auth/cloud-platform"],
      clientOptions: {
        transporterOptions: { fetchImplementation: expect.any(Function) },
      },
    });
    const authOptions = googleAuthCtorMock.mock.calls[0]?.[0] as
      | {
          clientOptions?: {
            transporterOptions?: { fetchImplementation?: typeof globalThis.fetch };
          };
        }
      | undefined;
    const fetchImplementation = authOptions?.clientOptions?.transporterOptions?.fetchImplementation;
    expect(fetchImplementation).not.toBe(globalThis.fetch);

    let proxyHit = false;
    const proxy = createServer((_request, response) => {
      proxyHit = true;
      response.end("proxied");
    });
    proxy.on("connect", (_request, socket) => {
      proxyHit = true;
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      socket.once("data", () => {
        socket.end("HTTP/1.1 200 OK\r\nContent-Length: 7\r\n\r\nproxied");
      });
    });
    proxy.listen(0, "127.0.0.1");
    await once(proxy, "listening");
    const address = proxy.address();
    if (!address || typeof address === "string" || !fetchImplementation) {
      proxy.close();
      throw new Error("Expected local proxy and Google auth fetch implementation");
    }
    const proxyUrl = `http://127.0.0.1:${address.port}`;
    vi.stubEnv("HTTP_PROXY", proxyUrl);
    vi.stubEnv("http_proxy", proxyUrl);
    vi.stubEnv("NO_PROXY", "");
    vi.stubEnv("no_proxy", "");
    try {
      const response = await fetchImplementation("http://vertex-token.invalid/token", {
        agent: {},
      } as never);
      expect(await response.text()).toBe("proxied");
      expect(proxyHit).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      proxy.close();
      await once(proxy, "close");
    }
    expect(anthropicVertexCtorMock).toHaveBeenCalledWith({
      googleAuth: googleAuthClient,
      maxRetries: 0,
      projectId: "vertex-project",
      region: "us-east5",
    });
    expect(Object.getOwnPropertyDescriptor(globalThis, "window")).toEqual(windowDescriptor);
  });

  it("sends Vertex requests through the core guarded model fetch", async () => {
    const { AnthropicVertex } = await import("@anthropic-ai/vertex-sdk");
    const { configureAiTransportHost, getAiTransportHost } = await import("@openclaw/ai");
    const host = getAiTransportHost();
    const unguardedFetch = vi.fn(async () => {
      throw new Error("unguarded fetch");
    });
    vi.stubGlobal("fetch", unguardedFetch);
    const requestUrls: string[] = [];
    const guardedFetch = vi.fn(async (input: RequestInfo | URL) => {
      requestUrls.push(input instanceof Request ? input.url : String(input));
      return new Response(
        JSON.stringify({
          type: "error",
          error: { type: "invalid_request_error", message: "stop" },
        }),
        { status: 400, headers: { "content-type": "application/json" } },
      );
    });
    configureAiTransportHost({ ...host, buildModelFetch: () => guardedFetch as typeof fetch });
    try {
      const googleAuth = {
        getClient: async () => ({
          getRequestHeaders: async () => new Headers({ authorization: "Bearer vertex-test" }),
        }),
      };
      const streamFn = createAnthropicVertexStreamFn("vertex-project", "us-east5", undefined, {
        AnthropicVertex: AnthropicVertex as unknown as AnthropicVertexStreamDeps["AnthropicVertex"],
        GoogleAuth: function () {
          return googleAuth;
        } as unknown as AnthropicVertexStreamDeps["GoogleAuth"],
        streamAnthropic: streamModel,
      });
      const stream = await streamFn(
        makeModel({ id: "claude-sonnet-4-6" }),
        { messages: [{ role: "user", content: "hello", timestamp: 0 }] },
        {},
      );
      await stream.result();
      expect(unguardedFetch).not.toHaveBeenCalled();
      expect(requestUrls).toEqual([
        "https://us-east5-aiplatform.googleapis.com/v1/projects/vertex-project/locations/us-east5/publishers/anthropic/models/claude-sonnet-4-6:streamRawPredict",
      ]);
    } finally {
      configureAiTransportHost(host);
      vi.unstubAllGlobals();
    }
  });

  it("restores the canonical API before calling the shared Anthropic transport", () => {
    const { deps, streamAnthropicMock } = createStreamDeps();
    const streamFn = createAnthropicVertexStreamFn("vertex-project", "us-east5", undefined, deps);
    const model = {
      ...makeModel({ id: "claude-fable-5", maxTokens: 128000 }),
      api: "openclaw-anthropic-vertex-simple:default",
    };

    void streamFn(model as never, { messages: [] }, {});

    expect(streamAnthropicMock.mock.calls[0]?.[0]).toMatchObject({
      api: "anthropic-messages",
      provider: "anthropic-vertex",
      id: "claude-fable-5",
    });
  });

  it.each([
    ["defaults to the model limit instead of the old 32000 cap", 128000, undefined, 128000],
    ["clamps requests to the model limit", 128000, 999999, 128000],
    ["floors fractional requested limits", 128000, 4096.75, 4096],
  ] as const)("maxTokens %s", (_name, limit, requested, expected) => {
    const options = captureOptions(makeModel({ id: "claude-sonnet-4-6", maxTokens: limit }), {
      maxTokens: requested,
    });
    expect(options.maxTokens).toBe(expected);
  });

  it("omits unsupported temperature without adaptive thinking", async () => {
    const payload = await capturePayload({ id: "claude-opus-4-8" }, { temperature: 0.7 });
    expect(payload).not.toHaveProperty("temperature");
  });

  it("preserves temperature for Vertex models that support custom sampling", async () => {
    const payload = await capturePayload(
      { id: "claude-sonnet-4-6", maxTokens: 128000 },
      { temperature: 0.7 },
    );
    expect(payload).toHaveProperty("temperature", 0.7);
  });

  it.each([
    {
      id: "production-fable",
      params: { canonicalModelId: "claude-fable-5-1" },
      reasoning: false,
      effort: "medium",
    },
    { id: "claude-mythos-5", effort: "high" },
    { id: "claude-opus-5", effort: "high" },
    { id: "claude-opus-5-5", effort: "medium" },
    {
      id: "production-opus",
      params: { canonicalModelId: "claude-opus-5.5" },
      reasoning: false,
      effort: "medium",
    },
  ])("sends the shared Vertex default for $id", async ({ effort, ...modelOptions }) => {
    const payload = await capturePayload(
      { ...modelOptions, maxTokens: 128000 },
      { temperature: 0.7 },
    );
    expect(payload).toMatchObject({
      thinking: { type: "adaptive" },
      output_config: { effort },
      max_tokens: 128000,
    });
    expect(payload).not.toHaveProperty("temperature");
  });

  it.each([
    { reasoning: undefined, thinkingEnabled: true, effort: "high" },
    { reasoning: "off" as const, thinkingEnabled: false, effort: undefined },
  ])(
    "supports Sonnet 5 reasoning=$reasoning on Vertex",
    async ({ reasoning, thinkingEnabled, effort }) => {
      const payload = await capturePayload(
        { id: "claude-sonnet-5", maxTokens: 128_000 },
        { reasoning, temperature: 0.7 },
      );
      expect(payload).toMatchObject({
        thinking: { type: thinkingEnabled ? "adaptive" : "disabled" },
        max_tokens: 128_000,
      });
      expect(payload).not.toHaveProperty("temperature");
      if (effort) {
        expect(payload).toHaveProperty("output_config.effort", effort);
      } else {
        expect(payload).not.toHaveProperty("output_config");
      }
    },
  );

  it("preserves explicit Opus 5.5 effort on Vertex", async () => {
    const payload = await capturePayload(
      { id: "production-opus", params: { canonicalModelId: "claude-opus-5-5" } },
      { reasoning: "xhigh" },
    );
    expect(payload).toMatchObject({
      thinking: { type: "adaptive" },
      output_config: { effort: "xhigh" },
    });
  });

  it("uses canonical Claude policy for Vertex deployment aliases", async () => {
    const payload = await capturePayload(
      {
        id: "production-claude",
        maxTokens: 128000,
        params: { canonicalModelId: "claude-opus-4-8" },
      },
      { reasoning: "xhigh", temperature: 0.7 },
    );
    expect(payload).toMatchObject({
      thinking: { type: "adaptive" },
      output_config: { effort: "xhigh" },
    });
    expect(payload).not.toHaveProperty("temperature");
  });

  it.each([undefined, "off", "high"] as const)(
    "keeps Vertex Haiku 5.5 reasoning=%s distinct from direct-API defaults",
    async (reasoning) => {
      const payload = await capturePayload(
        { id: "claude-haiku-5-5", maxTokens: 128_000 },
        { reasoning, temperature: 0.7 },
      );
      expect(payload).toMatchObject({
        max_tokens: 128_000,
        thinking: { type: reasoning === "high" ? "adaptive" : "disabled" },
      });
      if (reasoning === "high") {
        expect(payload).toHaveProperty("output_config.effort", "high");
      } else {
        expect(payload).not.toHaveProperty("output_config");
      }
      expect(payload).not.toHaveProperty("temperature");
    },
  );

  it.each([
    {
      name: "low thinking with the model output limit",
      options: { reasoning: "low" },
      thinking: { type: "enabled", budget_tokens: 2048 },
      maxTokens: 8192,
    },
    {
      name: "high thinking fitted below the model output limit",
      options: { reasoning: "high" },
      thinking: { type: "enabled", budget_tokens: 7168 },
      maxTokens: 8192,
    },
    {
      name: "low thinking alongside an explicit visible-output cap",
      options: { reasoning: "low", maxTokens: 1024 },
      thinking: { type: "enabled", budget_tokens: 2048 },
      maxTokens: 3072,
    },
    {
      name: "disabled sub-minimum thinking without inflating the output cap",
      options: { reasoning: "low", maxTokens: 1024, thinkingBudgets: { low: 512 } },
      thinking: { type: "disabled" },
      maxTokens: 1024,
    },
  ] as const)("sends $name on Vertex", async ({ options, thinking, maxTokens }) => {
    const payload = await capturePayload({ id: "claude-haiku-4-5", maxTokens: 8192 }, options);
    expect(payload).toMatchObject({ thinking, max_tokens: maxTokens });
  });

  it("keeps max manual thinking independent from a custom high budget", async () => {
    const payload = await capturePayload(
      { id: "claude-haiku-4-5", maxTokens: 64_000 },
      { reasoning: "max", maxTokens: 1024, thinkingBudgets: { high: 512 } },
    );
    expect(payload).toMatchObject({
      thinking: { type: "enabled", budget_tokens: 32_768 },
      max_tokens: 33_792,
    });
  });

  it("keeps listed capability overrides authoritative for Vertex manual thinking", async () => {
    const payload = await capturePayload(
      {
        id: "claude-sonnet-5",
        maxTokens: 128_000,
        params: { claudeCapabilities: { adaptiveThinking: false } },
      },
      { reasoning: "high" },
    );
    expect(payload).toMatchObject({ thinking: { type: "enabled", budget_tokens: 16_384 } });
    expect(payload).not.toHaveProperty("output_config");
  });

  it.each([
    ["claude-sonnet-5", undefined],
    ["claude-opus-5", undefined],
    ["production-claude", "claude-opus-5.5"],
  ] as const)(
    "reserves a manual budget for %s when effort is omitted",
    async (id, canonicalModelId) => {
      const payload = await capturePayload(
        {
          id,
          maxTokens: 128_000,
          params: {
            ...(canonicalModelId ? { canonicalModelId } : {}),
            claudeCapabilities: { adaptiveThinking: false },
          },
        },
        { maxTokens: 1024 },
      );
      expect(payload).toMatchObject({
        thinking: { type: "enabled", budget_tokens: 16_384 },
        max_tokens: 17_408,
      });
      expect(payload).not.toHaveProperty("output_config");
    },
  );

  it("honors explicit max opt-outs for Vertex aliases", async () => {
    const payload = await capturePayload(
      {
        id: "production-claude",
        params: { canonicalModelId: "claude-sonnet-4-6" },
        reasoning: false,
        thinkingLevelMap: { xhigh: null, max: null },
      },
      { reasoning: "max", temperature: 0.2 },
    );
    expect(payload).toHaveProperty("output_config.effort", "high");
    expect(payload).not.toHaveProperty("temperature");
  });

  it.each([
    ["aiplatform.googleapis.com", "global", undefined, undefined, "short"],
    ["aiplatform.googleapis.com", "global", "long", undefined, "long"],
    ["aiplatform.us.rep.googleapis.com", "us", "none", undefined, "none"],
    ["aiplatform.eu.rep.googleapis.com", "eu", "long", undefined, "long"],
    ["europe-west4-aiplatform.googleapis.com", "europe-west4", "long", undefined, "long"],
    ["us-east5-aiplatform.googleapis.com", "us-east5", "long", "none", "none"],
    ["us-east5-aiplatform.googleapis.com", "us-east5", "none", "short", "short"],
    ["us-east5-aiplatform.googleapis.com", "us-east5", "short", "long", "long"],
    ["proxy.example.test/custom-root", "global", "long", undefined, "short"],
    ["proxy.example.test", "global", "none", undefined, "short", "aiplatform.googleapis.com"],
  ] as const)(
    "checks %s (%s) with profile %s and explicit retention %s",
    async (host, region, cacheRetentionDefault, cacheRetention, expected, callHost?: string) => {
      vi.stubEnv("OPENCLAW_CACHE_RETENTION", undefined);
      const { deps } = createStreamDeps();
      const baseUrl = `https://${host}`;
      const model = {
        ...makeModel({ id: "claude-sonnet-4-6" }),
        baseUrl: `https://${callHost ?? host}`,
      };
      const streamAnthropic = vi.fn(streamModel);
      const streamFn = createAnthropicVertexStreamFnForModel(
        { baseUrl },
        { GOOGLE_CLOUD_PROJECT_ID: "vertex-project", HOME: import.meta.dirname },
        {
          ...deps,
          AnthropicVertex: class {
            readonly region: string;
            readonly baseURL?: string;

            constructor(options: { region: string; baseURL?: string }) {
              this.region = options.region;
              this.baseURL = options.baseURL;
            }
          },
          streamAnthropic,
        },
      );
      const onPayload = vi.fn((_payload: unknown) => {
        throw new Error("stop before network");
      });
      const stream = await streamFn(
        model,
        { messages: [{ role: "user", content: "hello", timestamp: 0 }] },
        {
          ...(cacheRetentionDefault !== undefined ? { cacheRetentionDefault } : {}),
          cacheRetention,
          onPayload,
          sessionId: "vertex-session",
        },
      );
      const result = await stream.result();
      expect(onPayload, result.errorMessage).toHaveBeenCalledOnce();
      const options = streamTransportOptions(streamAnthropic);
      const createClient = options.createClient as (options: { maxRetries: 0 }) => unknown;
      expect(createClient({ maxRetries: 0 })).toMatchObject({ region, baseURL: `${baseUrl}/v1` });
      expect(options).not.toHaveProperty("client");
      expect(options).toMatchObject({
        sessionId: "vertex-session",
        cacheRetention,
      });
      if (cacheRetentionDefault === undefined) {
        expect(options).not.toHaveProperty("cacheRetentionDefault");
      } else {
        expect(options.cacheRetentionDefault).toBe(cacheRetentionDefault);
      }
      const payload = onPayload.mock.calls[0]?.[0];
      expect(payload).toHaveProperty("messages[0].role", "user");
      expect(payload).not.toHaveProperty("cacheRetentionDefault");
      const marker = "messages[0].content[0].cache_control";
      if (expected === "none") {
        expect(payload).not.toHaveProperty(marker);
      } else {
        expect(payload).toHaveProperty(marker, {
          type: "ephemeral",
          ...(expected === "long" ? { ttl: "1h" } : {}),
        });
      }
    },
  );

  it("forwards the private acceptance observer to the shared Anthropic transport", async () => {
    const acceptanceObserver = vi.fn();
    const onResponse = vi.fn();
    const options = withProviderAcceptanceObserver({ onResponse }, acceptanceObserver);

    const transportOptions = captureOptions(makeModel({ id: "claude-sonnet-4-6" }), options);
    expect(transportOptions.onResponse).toBe(onResponse);
    await notifyProviderStreamOpened({ options: transportOptions, cancelStream: vi.fn() });
    expect(acceptanceObserver).toHaveBeenCalledWith({ kind: "provider_stream_opened" });
  });

  it("keeps already-budgeted cache_control markers intact when forwarding payload hooks", async () => {
    const onPayload = vi.fn(async (payload: unknown) => payload);
    const model = makeModel({ id: "claude-sonnet-4-6", maxTokens: 64000 });
    const transportPayloadHook = captureOptions(model, { cacheRetention: "short", onPayload })
      .onPayload as PayloadHook | undefined;
    const payload = buildBudgetedTransportPayload();
    const expectedPayload = structuredClone(payload);

    const nextPayload = await transportPayloadHook?.(payload, model);

    expect(onPayload).toHaveBeenCalledWith(payload, model);
    expect(nextPayload).toEqual(expectedPayload);
  });
});

describe("createAnthropicVertexStreamFnForModel", () => {
  it.each([
    [
      "https://aiplatform.us.rep.googleapis.com",
      "us",
      "https://aiplatform.us.rep.googleapis.com/v1",
    ],
    [
      "https://aiplatform.eu.rep.googleapis.com",
      "eu",
      "https://aiplatform.eu.rep.googleapis.com/v1",
    ],
    [
      "https://europe-west4-aiplatform.googleapis.com",
      "europe-west4",
      "https://europe-west4-aiplatform.googleapis.com/v1",
    ],
    [
      "https://proxy.example.test/custom-root/v1",
      "global",
      "https://proxy.example.test/custom-root/v1",
    ],
    [
      "https://proxy.example.test/custom-root",
      "global",
      "https://proxy.example.test/custom-root/v1",
    ],
  ])("derives the SDK region and versioned endpoint from %s", (baseUrl, region, expected) => {
    const { deps, anthropicVertexCtorMock, googleAuthClient, buildLastClient } = createStreamDeps();
    const streamFn = createAnthropicVertexStreamFnForModel(
      { baseUrl },
      { GOOGLE_CLOUD_PROJECT_ID: "vertex-project" },
      deps,
    );
    void streamFn(makeModel({ id: "claude-sonnet-5", maxTokens: 128_000 }), { messages: [] }, {});
    buildLastClient();
    expect(anthropicVertexCtorMock).toHaveBeenCalledWith({
      googleAuth: googleAuthClient,
      maxRetries: 0,
      projectId: "vertex-project",
      region,
      baseURL: expected,
    });
  });
});
