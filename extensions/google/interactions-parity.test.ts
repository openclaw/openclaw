import type { Context, Model } from "openclaw/plugin-sdk/llm";
import { closeOpenClawStateDatabaseAsync } from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { withOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, assert, describe, expect, it, vi } from "vitest";
import { GOOGLE_GEMINI_TEXT_MODEL_BY_ID } from "./provider-catalog.js";
import { buildGoogleProvider } from "./provider-registration.js";

const model: Model = {
  id: "gemini-2.5-flash",
  name: "Gemini Flash",
  api: "google-interactions",
  provider: "google",
  baseUrl: "https://generativelanguage.googleapis.com/v1beta",
  reasoning: true,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128000,
  maxTokens: 8192,
};
const context = { messages: [{ role: "user" as const, content: "hello", timestamp: 0 }] };

function success() {
  return new Response(
    'data: {"event_type":"step.delta","delta":{"type":"text","text":"recovered"}}\n\ndata: {"event_type":"interaction.completed"}\n\n',
    {
      headers: { "content-type": "text/event-stream" },
    },
  );
}
function select(requestModel: Model) {
  return buildGoogleProvider().createStreamFn?.({
    provider: requestModel.provider,
    modelId: requestModel.id,
    model: requestModel,
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("Google Interactions provider parity", () => {
  it.each(["gemini-4-neon", "gemini-4-hydrogen"])(
    "sends catalog xhigh on the %s subscription route",
    async (id) => {
      const fetch = vi.fn<typeof globalThis.fetch>(async () => success());
      vi.stubGlobal("fetch", fetch);
      const row = GOOGLE_GEMINI_TEXT_MODEL_BY_ID.get(id);
      assert(row);
      const requestModel = { ...model, id, thinkingLevelMap: row.thinkingLevelMap };
      const streamFn = select(requestModel);
      assert(streamFn);
      await (
        await streamFn(requestModel, context, {
          apiKey: JSON.stringify({ token: "synthetic-plan-token" }),
          reasoning: "xhigh",
        })
      ).result();
      const [url, init] = fetch.mock.calls[0] ?? [];
      expect(url).toContain("/interactions:createPerUserQuota");
      assert(typeof init?.body === "string");
      expect(JSON.parse(init.body)).toMatchObject({
        generation_config: { thinking_level: "xhigh" },
      });
    },
  );

  it("keeps the header timeout code when a request fails before streaming", async () => {
    const message = "Model response headers timed out after 2000ms (retry.provider.timeoutMs).";
    const timeout = Object.assign(new Error(message), {
      code: Symbol.for("openclaw.provider_headers_timeout"),
    });
    const fetchMock = vi.fn().mockRejectedValue(timeout);
    vi.stubGlobal("fetch", fetchMock);
    const selected = select(model);
    assert(selected, "Google must own the Interactions stream");
    const result = await (await selected(model, context, { apiKey: "synthetic-key" })).result();
    expect(result).toMatchObject({
      stopReason: "error",
      errorCode: "openclaw.provider_headers_timeout",
      errorMessage: message,
    });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("does not retry a temporary failure inside an attempt with a configured budget", async () => {
    const request = vi.fn(async () =>
      Response.json(
        { error: { code: 503, status: "UNAVAILABLE", message: "Service unavailable" } },
        { status: 503 },
      ),
    );
    vi.stubGlobal("fetch", request);
    const selected = select(model);
    assert(selected);
    const options = { apiKey: "fixture-key", openclawProviderRetryManaged: true };
    expect((await (await selected(model, context, options)).result()).stopReason).toBe("error");
    expect(request).toHaveBeenCalledOnce();
  });

  it("keeps runtime context append-only through a tool loop", async () => {
    const id = "gemini-4-neon";
    const requestModel = { ...model, id };
    const provider = buildGoogleProvider();
    const selected = select(requestModel);
    assert(selected, "Google must own the Interactions stream");
    const wrapped = provider.wrapStreamFn?.({
      provider: "google",
      modelId: id,
      streamFn: selected,
    });
    assert(wrapped, "Google must provide the transport wrapper");
    const payloads: Array<{ input: unknown[] }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: unknown, init?: RequestInit) => {
        if (typeof init?.body !== "string") {
          throw new Error("Expected serialized Interactions input");
        }
        payloads.push(JSON.parse(init.body));
        return success();
      }),
    );
    const first = await (
      await wrapped(requestModel, context, { apiKey: "synthetic-key" })
    ).result();
    const messages: Context["messages"] = [
      ...context.messages,
      first,
      { role: "user", content: "Which project is current?", timestamp: 1 },
      {
        role: "user",
        content: "The current project is amber.",
        timestamp: 2,
        runtimeContext: {},
      },
    ];
    const toolContext = {
      messages,
      tools: [{ name: "lookup", description: "Look up", parameters: { type: "object" } }],
    };
    const result = await (
      await wrapped(requestModel, toolContext, { apiKey: "synthetic-key" })
    ).result();
    expect(result.stopReason).toBe("stop");
    const toolLoop = await (
      await wrapped(
        requestModel,
        {
          ...toolContext,
          messages: [
            ...messages,
            {
              ...result,
              content: [{ type: "toolCall", id: "lookup_1", name: "lookup", arguments: {} }],
              stopReason: "toolUse",
            },
            {
              role: "toolResult",
              toolCallId: "lookup_1",
              toolName: "lookup",
              content: [{ type: "text", text: "Amber project details" }],
              isError: false,
              timestamp: 3,
            },
          ],
        },
        { apiKey: "synthetic-key" },
      )
    ).result();
    expect(toolLoop.stopReason).toBe("stop");
    const request = payloads[1]?.input;
    expect(payloads[2]?.input.slice(0, request?.length)).toEqual(request);
    expect(request).toEqual([
      { type: "user_input", content: [{ type: "text", text: "hello" }] },
      { type: "model_output", content: [{ type: "text", text: "recovered" }] },
      { type: "user_input", content: [{ type: "text", text: "Which project is current?" }] },
      { type: "user_input", content: [{ type: "text", text: "The current project is amber." }] },
    ]);
  });

  it.each([
    { proxy: { mode: "explicit-proxy", url: "http://8.8.8.8:8080" } },
    { tls: { insecureSkipVerify: false } },
  ])("dispatches Interactions through managed request settings %j", async (request) => {
    const requestModel = {
      ...model,
      [Symbol.for("openclaw.modelProviderRequestTransport")]: request,
    };
    const streamFn = select(requestModel);
    assert(streamFn, "Google must own managed Interactions requests");
    const fetch = vi.fn().mockResolvedValueOnce(success());
    vi.stubGlobal("fetch", fetch);
    const result = await (
      await streamFn(requestModel, context, { apiKey: "gemini-key-1" })
    ).result();
    expect(result.errorMessage).toBeUndefined();
    expect(result.content).toEqual([{ type: "text", text: "recovered" }]);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]?.[0]).toContain("/interactions?alt=sse");
    expect(fetch.mock.calls[0]?.[1]).toHaveProperty("redirect", "manual");
  });

  it("sends OAuth JSON credentials as a bearer token, not an API key", async () => {
    const fetch = vi.fn().mockResolvedValue(success());
    vi.stubGlobal("fetch", fetch);
    const streamFn = select(model);
    assert(streamFn);
    const result = await (
      await streamFn(model, context, {
        apiKey: JSON.stringify({ token: "oauth-token", projectId: "demo" }),
      })
    ).result();
    expect(result.stopReason).toBe("stop");
    const headers = new Headers(fetch.mock.calls[0]?.[1]?.headers);
    expect(headers.get("authorization")).toBe("Bearer oauth-token");
    expect(headers.has("x-goog-api-key")).toBe(false);
  });

  it.each([
    { id: "gemini-4-neon", plan: true, streams: true },
    { id: "gemini-4-carbon", plan: true, streams: true },
    { id: "gemini-4-hydrogen", plan: true, streams: true },
    { id: "gemini-3.5-flash-lite", plan: true, streams: true },
    { id: "gemini-flash-lite-latest", plan: true, streams: false },
    { id: "gemini-helium", plan: true, streams: true },
    { id: "gemini-4-neon", plan: false, streams: true },
    { id: "gemini-4-carbon", plan: false, streams: true },
    { id: "gemini-flash-lite-latest", plan: false, streams: false },
    { id: "gemini-4-neon", plan: false, streams: false, baseUrl: "https://proxy.example/v1beta" },
  ])("streams tool arguments for $id when plan=$plan: $streams", async (route) => {
    const { id, plan, streams, baseUrl } = route;
    const fetch = vi.fn<typeof globalThis.fetch>(async () => success());
    vi.stubGlobal("fetch", fetch);
    const requestModel = { ...model, id, baseUrl: baseUrl ?? model.baseUrl };
    const streamFn = select(requestModel);
    assert(streamFn);
    await (
      await streamFn(
        requestModel,
        { ...context, tools: [{ name: "write", description: "Write", parameters: {} }] },
        { apiKey: plan ? JSON.stringify({ token: "synthetic-plan-token" }) : "synthetic-key" },
      )
    ).result();
    const body = fetch.mock.calls[0]?.[1]?.body;
    assert(typeof body === "string", "Expected a serialized Interactions request");
    const request = JSON.parse(body);
    expect(request.generation_config?.stream_function_call_arguments).toBe(
      streams ? true : undefined,
    );
  });

  it("preserves a plan allowance decision and reset without rotating to an API key", async () => {
    vi.stubEnv("GEMINI_API_KEYS", "synthetic-paid-key");
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json(
        {
          error: {
            code: 429,
            message: "Request cannot be served.",
            details: [
              {
                "@type": "type.googleapis.com/google.rpc.QuotaFailure",
                violations: [{ quotaId: "PlanTokensPerMonth" }],
              },
              { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "1051200s" },
            ],
          },
        },
        { status: 429 },
      ),
    );
    vi.stubGlobal("fetch", fetch);
    const streamFn = select(model);
    assert(streamFn);
    const result = await (
      await streamFn(model, context, { apiKey: JSON.stringify({ token: "synthetic-plan-token" }) })
    ).result();
    expect(result.retryAfterMs).toBe(1_051_200_000);
    expect(
      buildGoogleProvider().formatUserFacingError?.({
        errorMessage: result.errorMessage ?? "",
        code: result.errorCode,
        errorType: result.errorType,
      }),
    ).toBe(
      "You've used your Google AI Ultra plan allowance for Gemini in OpenClaw. It refreshes in 12 days, 4 hours.\nUntil then, use a Gemini API key and claim the monthly Gemini API credits included with Ultra. Antigravity's limits are separate: https://ai.dev/connect",
    );
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]?.[0]).toContain("/interactions:createPerUserQuota");
  });

  it.each([
    {
      status: 400,
      error: {
        code: "invalid_request",
        message: "Model gemini-2.5-flash is not supported for per-user quota requests.",
      },
      expectedCode: "google_plan_not_on_plan",
      expectedCopy: "This model or feature isn't included in your Google AI Ultra plan.",
    },
    {
      status: 429,
      error: {
        code: 429,
        message: "Request cannot be served.",
        details: [
          {
            "@type": "type.googleapis.com/google.rpc.QuotaFailure",
            violations: [{ quotaId: "PlanTokensPerMonth", quotaValue: "0" }],
          },
        ],
      },
      expectedCode: "google_plan_not_on_plan",
      expectedCopy: "This model or feature isn't included in your Google AI Ultra plan.",
    },
    ...["invalid_request", "failed_precondition", 400].map((code) => ({
      status: 400,
      error: { code, message: "User location is not supported for the API use." },
      expectedCode: "google_plan_region_unsupported",
      expectedCopy: "Google AI Ultra plan access isn't available in your region.",
    })),
  ])(
    "preserves a terminal plan refusal without paid-key rotation: $expectedCode",
    async (testCase) => {
      vi.stubEnv("GEMINI_API_KEYS", "synthetic-paid-key");
      const fetch = vi.fn<typeof globalThis.fetch>(async () =>
        Response.json({ error: testCase.error }, { status: testCase.status }),
      );
      vi.stubGlobal("fetch", fetch);
      const streamFn = select(model);
      assert(streamFn);
      const result = await (
        await streamFn(model, context, {
          apiKey: JSON.stringify({ token: "synthetic-plan-token" }),
        })
      ).result();
      expect(result.errorCode).toBe(testCase.expectedCode);
      expect(result.errorType).toBeUndefined();
      const provider = buildGoogleProvider();
      const failure = {
        errorMessage: result.errorMessage ?? "",
        code: result.errorCode,
        errorType: result.errorType,
        status: testCase.status,
      };
      expect(provider.classifyFailoverReason?.(failure)).toBe("route_unavailable");
      const copy = provider.formatUserFacingError?.(failure);
      expect(copy).toContain(testCase.expectedCopy);
      expect(copy).not.toContain("allowance");
      expect(fetch).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    {
      message: "Request had insufficient authentication scopes.",
      code: "google_plan_scope_missing",
    },
    {
      message: "OAuth client is not authorized.",
      code: "google_plan_client_disabled",
    },
    { message: "Permission denied.", code: "403" },
  ])("preserves plan auth failure metadata: $code", async ({ message, code }) => {
    await withOpenClawTestState({ label: "google-plan-auth", applyEnv: true }, async () => {
      try {
        vi.stubEnv("GEMINI_API_KEYS", "synthetic-paid-key");
        const fetch = vi.fn(async () =>
          Response.json(
            { error: { code: 403, message, status: "PERMISSION_DENIED" } },
            { status: 403, headers: { "Retry-After": "60" } },
          ),
        );
        vi.stubGlobal("fetch", fetch);
        const streamFn = select(model);
        assert(streamFn);
        const result = await (
          await streamFn(model, context, {
            apiKey: JSON.stringify({ token: "synthetic-plan-token" }),
          })
        ).result();
        expect(result.errorCode).toBe(code);
        expect(result.errorMessage).toContain(message);
        expect(result.retryAfterMs).toBe(60_000);
        expect(fetch).toHaveBeenCalledOnce();
      } finally {
        await closeOpenClawStateDatabaseAsync();
      }
    });
  });

  it("does not classify API-key service-disabled errors as plan auth failures", async () => {
    const fetch = vi.fn(async () =>
      Response.json({ error: { message: "SERVICE_DISABLED" } }, { status: 403 }),
    );
    vi.stubGlobal("fetch", fetch);
    const streamFn = select(model);
    assert(streamFn);
    const result = await (await streamFn(model, context, { apiKey: "synthetic-api-key" })).result();
    expect(result.errorCode).not.toBe("google_plan_client_disabled");
    expect(result.errorMessage).toContain("SERVICE_DISABLED");
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each([
    ["none", "none"],
    ["required", "any"],
    [
      { type: "function", function: { name: "lookup" } },
      { allowed_tools: { mode: "any", tools: ["lookup"] } },
    ],
  ] as const)("forwards tool choice %j as %j", async (toolChoice, expected) => {
    const fetch = vi.fn().mockResolvedValue(success());
    vi.stubGlobal("fetch", fetch);
    const streamFn = select(model);
    assert(streamFn);
    const toolContext = {
      ...context,
      tools: [{ name: "lookup", description: "Look up", parameters: { type: "object" } }],
    };
    const callOptions = { apiKey: "gemini-key-1", toolChoice };
    await (await streamFn(model, toolContext, callOptions)).result();
    const body: unknown = JSON.parse(String(fetch.mock.calls[0]?.[1]?.body ?? "{}"));
    expect(body).toMatchObject({ generation_config: { tool_choice: expected } });
  });

  it("rotates a pre-stream HTTP 429 to the next Gemini key", async () => {
    vi.stubEnv("OPENCLAW_LIVE_GEMINI_KEY", "");
    vi.stubEnv("GEMINI_API_KEYS", "gemini-key-2");
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response('{"error":{"message":"rate limited"}}', { status: 429 }))
      .mockResolvedValueOnce(success());
    vi.stubGlobal("fetch", fetch);
    const streamFn = select(model);
    assert(streamFn);
    const stream = await streamFn(model, context, { apiKey: "gemini-key-1" });
    const result = await stream.result();
    expect(result.errorMessage).toBeUndefined();
    expect(result.stopReason).toBe("stop");
    expect(result.content).toEqual([{ type: "text", text: "recovered" }]);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(
      fetch.mock.calls.map((call) => new Headers(call[1]?.headers).get("x-goog-api-key")),
    ).toEqual(["gemini-key-1", "gemini-key-2"]);
  });

  it.each([
    {
      name: "OAuth credentials",
      apiKey: JSON.stringify({ token: "oauth-token", projectId: "demo" }),
    },
    { name: "model auth headers", model: { headers: { Authorization: "Bearer explicit-token" } } },
    { name: "option auth headers", headers: { "X-Goog-Api-Key": "explicit-key" } },
    { name: "custom endpoints", model: { baseUrl: "https://proxy.example.com/v1beta" } },
    {
      name: "non-TLS endpoints",
      model: { baseUrl: "http://generativelanguage.googleapis.com/v1beta" },
    },
  ])("does not rotate Gemini keys for $name", async (testCase) => {
    vi.stubEnv("OPENCLAW_LIVE_GEMINI_KEY", "");
    vi.stubEnv("GEMINI_API_KEYS", "gemini-key-2");
    const fetch = vi
      .fn()
      .mockResolvedValue(new Response('{"error":{"message":"rate limited"}}', { status: 429 }));
    vi.stubGlobal("fetch", fetch);
    const requestModel = { ...model, ...testCase.model };
    const streamFn = select(requestModel);
    assert(streamFn);
    const result = await (
      await streamFn(requestModel, context, {
        apiKey: testCase.apiKey ?? "gemini-key-1",
        headers: testCase.headers,
      })
    ).result();
    expect(result.stopReason).toBe("error");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each(["gemini-key-1", JSON.stringify({ token: "synthetic-plan-token" })])(
    "never replays after the stream has started (%s)",
    async (apiKey) => {
      vi.stubEnv("GEMINI_API_KEYS", "gemini-key-2");
      const fetch = vi
        .fn()
        .mockResolvedValue(
          new Response(
            'data: {"event_type":"step.delta","delta":{"type":"text","text":"partial"}}\n\ndata: {"event_type":"error","error":{"message":"HTTP 503 unavailable"}}\n\n',
            { headers: { "content-type": "text/event-stream" } },
          ),
        );
      vi.stubGlobal("fetch", fetch);
      const streamFn = select(model);
      assert(streamFn);
      const stream = await streamFn(model, context, { apiKey });
      const events = [];
      for await (const event of stream) {
        events.push(event.type);
      }
      expect(events).toEqual(["start", "text_start", "text_delta", "error"]);
      expect((await stream.result()).content).toEqual([{ type: "text", text: "partial" }]);
      expect(fetch).toHaveBeenCalledTimes(1);
    },
  );
});
