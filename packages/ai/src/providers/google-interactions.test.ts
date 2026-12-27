import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { makeTextToolResult } from "../../../../test/helpers/text-tool-result.js";
import { configureAiTransportHost } from "../host.js";
import {
  PROVIDER_CONTEXT_HANDOFF,
  PROVIDER_MODEL_INPUT,
  type AudioContent,
  type ProviderContext,
} from "../provider-types.js";
import type {
  AssistantMessage,
  AssistantMessageEvent,
  Context,
  Model,
  SimpleStreamOptions,
  ToolCall,
} from "../types.js";
import type {
  GoogleInteractionsOptions,
  GoogleInteractionsRequestBody,
} from "./google-interactions-request.js";
import { streamGoogleInteractions, streamSimpleGoogleInteractions } from "./google-interactions.js";
import { makeProviderModel } from "./provider-model.test-support.js";
import { makeStallingStream } from "./provider-stream.test-support.js";

const completedSse = (params?: {
  status?: string;
  usage?: Record<string, number> | null;
}): string =>
  `data: ${JSON.stringify({
    event_type: "interaction.completed",
    interaction: {
      status: params?.status ?? "completed",
      ...(params?.usage === null
        ? {}
        : {
            usage: params?.usage ?? {
              total_input_tokens: 1,
              total_output_tokens: 1,
              total_tokens: 2,
            },
          }),
    },
  })}\n\n`;

function makeInteractionsModel(provider = "google"): Model<"google-interactions"> {
  return makeProviderModel("google-interactions", provider, "gemini-3-flash-preview", {
    name: "Gemini 3 Flash",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    reasoning: false,
  });
}

function sseResponse(body: BodyInit): Response {
  return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

function mockSse(body: BodyInit) {
  const fetchMock = vi.fn<typeof fetch>(async () => sseResponse(body));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function mockError(status: number, body: () => { error: unknown }) {
  const fetchMock = vi.fn(async () => Response.json(body(), { status }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function requestJson(body: BodyInit | null | undefined): unknown {
  if (typeof body !== "string") {
    throw new Error("expected a JSON string request body");
  }
  return JSON.parse(body);
}

describe("google-interactions provider", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.unstubAllEnvs();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
    configureAiTransportHost({});
  });

  const basicContext: Context = {
    messages: [{ role: "user", content: "Hello", timestamp: 0 }],
  };

  function interactionResult(
    apiKey: string,
    options?: Pick<GoogleInteractionsOptions, "perUserQuota" | "timeoutMs">,
  ) {
    return streamGoogleInteractions(makeInteractionsModel(), basicContext, {
      apiKey,
      ...options,
    }).result();
  }

  async function thinkingRequest(
    id: string,
    thinkingLevelMap: Model<"google-interactions">["thinkingLevelMap"],
    options: SimpleStreamOptions,
  ) {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(sseResponse(completedSse() + "data: [DONE]\n\n"));
    await streamSimpleGoogleInteractions(
      { ...makeInteractionsModel(), id, reasoning: true, thinkingLevelMap },
      basicContext,
      options,
    ).result();
    return requestJson(fetchMock.mock.calls[0]?.[1]?.body);
  }

  type ModelReport = { id?: string | number; model?: string };
  const createdEvent = (interaction: ModelReport) => ({
    event_type: "interaction.created",
    interaction,
  });
  const completedEvent = (interaction: ModelReport) => ({
    event_type: "interaction.completed",
    interaction: { ...interaction, status: "completed" },
  });
  const reply = { event_type: "step.delta", delta: { type: "text", text: "reply" } };
  const flash = "gemini-3-flash-preview";

  it.each([
    {
      name: "matching creation model with a model-less completion",
      events: [createdEvent({ id: "int_1", model: flash }), reply, completedEvent({ id: "int_1" })],
      expected: "gemini-3-flash-preview",
    },
    {
      name: "matching completion model",
      events: [
        createdEvent({ id: "int_1" }),
        reply,
        completedEvent({ id: "int_1", model: " gemini-3-flash-preview " }),
      ],
      expected: "gemini-3-flash-preview",
    },
    {
      name: "different completion model without a creation event",
      events: [reply, completedEvent({ id: "int_1", model: "gemini-other" })],
      expected: "gemini-other",
    },
    {
      name: "same model on an ID-less creation and completion",
      events: [createdEvent({ model: flash }), reply, completedEvent({ id: "", model: flash })],
      expected: "gemini-3-flash-preview",
    },
    {
      name: "different requested model consistently reported without IDs",
      events: [
        createdEvent({ id: "", model: "gemini-other" }),
        reply,
        completedEvent({ model: "gemini-other" }),
      ],
      expected: "gemini-other",
    },
    {
      name: "conflicting ID-less model reports",
      events: [createdEvent({ model: flash }), reply, completedEvent({ model: "gemini-other" })],
    },
    {
      name: "creation alone supplies a model without IDs",
      events: [createdEvent({ model: flash }), reply, completedEvent({})],
    },
    {
      name: "completion alone supplies a model without IDs",
      events: [createdEvent({}), reply, completedEvent({ model: flash })],
    },
    {
      name: "ID-less completion without a creation event",
      events: [reply, completedEvent({ model: flash })],
    },
    {
      name: "creation lacks an ID but completion has one",
      events: [
        createdEvent({ model: flash }),
        reply,
        completedEvent({ id: "int_1", model: flash }),
      ],
    },
    {
      name: "malformed ID is not a missing ID",
      events: [createdEvent({ id: 42, model: flash }), reply, completedEvent({ model: flash })],
    },
    {
      name: "duplicate ID-less creation",
      events: [
        createdEvent({ model: flash }),
        createdEvent({ model: flash }),
        reply,
        completedEvent({ model: flash }),
      ],
    },
    {
      name: "duplicate ID-less completion",
      events: [
        createdEvent({ model: flash }),
        reply,
        completedEvent({ model: flash }),
        completedEvent({ model: flash }),
      ],
    },
    {
      name: "an unrelated creation competes with ID-less evidence",
      events: [
        createdEvent({ model: flash }),
        createdEvent({ id: "int_other", model: flash }),
        reply,
        completedEvent({ model: flash }),
      ],
    },
    {
      name: "missing and blank model reports",
      events: [createdEvent({ id: "int_1" }), reply, completedEvent({ id: "int_1", model: " " })],
    },
    {
      name: "conflicting model reports for the same interaction",
      events: [
        createdEvent({ id: "int_1", model: flash }),
        reply,
        completedEvent({ id: "int_1", model: "gemini-other" }),
      ],
    },
    {
      name: "creation model from an unrelated interaction",
      events: [createdEvent({ id: "int_2", model: flash }), reply, completedEvent({ id: "int_1" })],
    },
    {
      name: "completion model for an unrelated interaction",
      events: [
        createdEvent({ id: "int_2", model: "gemini-other" }),
        reply,
        completedEvent({ id: "int_1", model: flash }),
      ],
    },
    {
      name: "creation after completion does not confirm the terminal result",
      events: [reply, completedEvent({ id: "int_1" }), createdEvent({ id: "int_1", model: flash })],
    },
    {
      name: "completion lacks an interaction ID",
      events: [
        createdEvent({ id: "int_1", model: flash }),
        reply,
        completedEvent({ model: flash }),
      ],
    },
  ])("preserves only provider-confirmed models: $name", async ({ events, expected }) => {
    mockSse(events.map((event) => "data: " + JSON.stringify(event) + "\n\n").join(""));
    const model = makeInteractionsModel();
    const result = await streamGoogleInteractions(model, basicContext, {
      apiKey: "fixture-plan-token",
      perUserQuota: true,
    }).result();

    expect(result).toMatchObject({
      model: model.id,
      stopReason: "stop",
      content: [{ type: "text", text: "reply" }],
    });
    if (expected === undefined) {
      expect(result).not.toHaveProperty("responseModel");
    } else {
      expect(result.responseModel).toBe(expected);
    }
  });

  it.each([
    {
      name: "non-string completion model is not an omission",
      created: '{"id":"int_1","model":"gemini-3-flash-preview"}',
      completed: '{"id":"int_1","status":"completed","model":42}',
    },
    {
      name: "non-string creation model invalidates confirmation",
      created: '{"id":"int_1","model":null}',
      completed: '{"id":"int_1","status":"completed","model":"gemini-3-flash-preview"}',
    },
    {
      name: "unquoted unsafe integer IDs do not become identities",
      created: '{"id":9007199254740993,"model":"gemini-3-flash-preview"}',
      completed: '{"id":9007199254740993,"status":"completed"}',
    },
    {
      name: "matching unsafe integer models do not become model names",
      created: '{"model":9007199254740993}',
      completed: '{"status":"completed","model":9007199254740993}',
    },
    {
      name: "quoted numeric-looking IDs are legitimate strings",
      created: '{"id":"9007199254740993","model":"gemini-3-flash-preview"}',
      completed: '{"id":"9007199254740993","status":"completed"}',
      expected: "gemini-3-flash-preview",
    },
  ])("validates model confirmation wire types: $name", async ({ created, completed, expected }) => {
    const frame = (type: string, interaction: string) =>
      'data: {"event_type":' + JSON.stringify(type) + ',"interaction":' + interaction + "}\n\n";
    mockSse(
      frame("interaction.created", created) +
        'data: {"event_type":"step.delta","delta":{"type":"text","text":"reply"}}\n\n' +
        frame("interaction.completed", completed),
    );
    const result = await interactionResult("fixture-plan-token", { perUserQuota: true });
    expect(result.stopReason).toBe("stop");
    if (expected) {
      expect(result.responseModel).toBe(expected);
    } else {
      expect(result).not.toHaveProperty("responseModel");
    }
  });

  it("still preserves unsafe integers in tool arguments", async () => {
    mockSse(
      'data: {"event_type":"step.start","step":{"type":"function_call","id":"call_1","name":"lookup","arguments":{"id":9007199254740993}}}\n\n' +
        completedSse(),
    );
    const result = await interactionResult("fixture-plan-token", { perUserQuota: true });
    expect(result.stopReason).toBe("toolUse");
    expect(result.content).toContainEqual(
      expect.objectContaining({ type: "toolCall", arguments: { id: "9007199254740993" } }),
    );
  });

  it.each([
    { stream: true, tools: "auto", enabled: true },
    { stream: false, tools: "auto", enabled: false },
    { stream: true, tools: "absent", enabled: false },
    { stream: true, tools: "none", enabled: false },
  ] as const)(
    "sets argument streaming to $enabled when requested=$stream with tools=$tools",
    async ({ stream, tools, enabled }) => {
      mockSse(completedSse());
      const context: Context = {
        ...basicContext,
        tools:
          tools === "absent"
            ? []
            : [{ name: "write", description: "Write a file", parameters: { type: "object" } }],
      };
      const options = {
        apiKey: "test-token",
        perUserQuota: true,
        streamFunctionCallArguments: stream,
        ...(tools === "none" ? { toolChoice: "none" } : {}),
      };
      await streamSimpleGoogleInteractions(makeInteractionsModel(), context, options).result();
      const body = requestJson(vi.mocked(globalThis.fetch).mock.calls[0]?.[1]?.body);
      const flag = "generation_config.stream_function_call_arguments";
      if (enabled) {
        expect(body).toHaveProperty(flag, true);
      } else {
        expect(body).not.toHaveProperty(flag);
      }
    },
  );

  it("sends plan requests without API billing or device headers and reports zero billed cost", async () => {
    const fetchMock = mockSse(completedSse());
    const buildModelFetch = vi.fn(
      (_model: Model, _timeoutMs?: number, _options?: unknown) => fetchMock,
    );
    configureAiTransportHost({
      buildModelFetch,
      resolveProviderRequestHeaders: () => ({
        "X-Goog-User-Project": "host-project",
        DPoP: "host-proof",
      }),
    });
    const model = {
      ...makeInteractionsModel(),
      cost: { input: 10, output: 20, cacheRead: 5, cacheWrite: 5 },
      headers: { "X-Goog-Api-Key": "model-key", "x-GOOG-user-project": "model-project" },
    };
    const options = {
      apiKey: "plan-token",
      perUserQuota: true,
      headers: { dPoP: "option-proof", "X-Trace": "keep" },
    };
    const result = await streamSimpleGoogleInteractions(model, basicContext, options).result();
    expect(result.stopReason).toBe("stop");
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "https://generativelanguage.googleapis.com/v1beta/interactions:createPerUserQuota",
    );
    const headers = new Headers(fetchMock.mock.calls[0]?.[1]?.headers);
    expect(headers.get("authorization")).toBe("Bearer plan-token");
    expect(headers.get("content-type")).toBe("application/json");
    expect(headers.get("user-agent")).toMatch(/^openclaw\/\S+$/);
    expect(headers.get("x-trace")).toBe("keep");
    for (const name of ["x-goog-api-key", "x-goog-user-project", "dpop"]) {
      expect(headers.has(name)).toBe(false);
    }
    expect(requestJson(fetchMock.mock.calls[0]?.[1]?.body)).toMatchObject({
      store: false,
      stream: true,
    });
    expect(buildModelFetch.mock.calls[0]).toEqual([
      expect.objectContaining({ id: model.id }),
      3_600_000,
      { sanitizeSse: true },
    ]);
    expect(result.usage.cost).toMatchObject({ total: 0, totalOrigin: "provider-billed" });
  });

  it.each([
    { timeoutMs: 1234, modelTimeoutMs: 5678, expected: 1234 },
    { timeoutMs: undefined, modelTimeoutMs: 5678, expected: 5678 },
  ])(
    "retains configured plan request timeouts ($expected)",
    async ({ timeoutMs, modelTimeoutMs, expected }) => {
      const buildModelFetch = vi.fn((_model: Model, _timeoutMs?: number) => globalThis.fetch);
      mockSse(completedSse());
      configureAiTransportHost({
        buildModelFetch,
        resolveModelRequestTimeoutMs: () => modelTimeoutMs,
      });
      await interactionResult("plan-token", { perUserQuota: true, timeoutMs });
      expect(buildModelFetch.mock.calls[0]?.[1]).toBe(expected);
    },
  );

  it.each([
    [401, "no_service", "gateway_credential_missing"],
    [403, "not_in_session", "gateway_provider_not_in_session"],
    [401, "authentication_error", "401"],
    [503, "no_service", "503"],
  ] as const)("projects a verbose message-only response (%i, %s)", async (status, error, code) => {
    const fetchMock = mockError(status, () => ({
      details: "setup instructions ".repeat(250),
      error,
    }));
    const result = await interactionResult("synthetic-token");
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(result.stopReason).toBe("error");
    expect(result.errorBody).toBeUndefined();
    expect(result.errorMessage).toContain("[truncated]");
    expect(result.errorMessage).not.toContain(error);
    expect(result.errorCode).toBe(code);
  });

  it("leaves a fully redacted message-only response opaque", async () => {
    mockError(401, () => ({
      api_key: "synthetic-private-canary",
      details: "setup instructions ".repeat(250),
      error: "no_service",
    }));
    const result = await interactionResult("synthetic-token");
    expect(result.errorCode).toBe("401");
    expect(result.errorMessage).toContain("[Malformed diagnostic JSON redacted]");
    expect(JSON.stringify(result)).not.toContain("synthetic-private-canary");
  });

  it("preserves failed response status, body and Retry-After for host cooldown", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response("burst limit", {
            status: 429,
            headers: { "Retry-After": "60" },
          }),
      ),
    );
    const result = await interactionResult("plan-token", { perUserQuota: true });
    expect(result.errorMessage).toContain("HTTP 429: burst limit");
    expect(result.errorMessage).toContain("Retry-After: 60 seconds");
    expect(result.retryAfterMs).toBe(60_000);
  });

  it("keeps the bucket reset as a fallback when the quota detail is clipped", async () => {
    const retry = { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "6s" };
    const headers = { "x-ratelimit-remaining-tokens": "0", "x-ratelimit-reset-tokens": "5m" };
    for (const length of [0, 9000]) {
      const quota = {
        "@type": "type.googleapis.com/google.rpc.QuotaFailure",
        id: "x".repeat(length),
      };
      for (const [details, expected] of [
        [[quota], 300_000],
        [[retry, quota], 6000],
      ] as const) {
        vi.stubGlobal(
          "fetch",
          vi.fn(async () => Response.json({ error: { details } }, { status: 429, headers })),
        );
        const result = await interactionResult("plan-token", { perUserQuota: true });
        expect(result.retryAfterMs).toBe(expected);
      }
    }
  });

  it("keeps complete RetryInfo entries when later quota details exceed the diagnostic limit", async () => {
    const retry = { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "75s" };
    const quota = { "@type": "type.googleapis.com/google.rpc.QuotaFailure", id: "x".repeat(9000) };
    const earlier = { message: 'ignore } ], { and escaped "details": [ inside a string' };
    for (const [data, expected] of [
      [{ error: { details: [earlier, retry, quota] } }, 75_000],
      [
        {
          error: {
            message: "Invalid value for 'mode': \"Retry in 75 seconds.\"",
            details: [quota],
          },
        },
        2_000,
      ],
      [
        {
          error: {
            message:
              "Invalid value for 'mode': \"Retry in 75 seconds.\". Please retry in 12 seconds.",
            details: [quota],
          },
        },
        12_000,
      ],
      [[{ error: { details: [earlier] } }, { error: { details: [retry, quota] } }], 75_000],
      [[{ details: [retry] }, { error: { details: [quota] } }], 75_000],
      [[{}, { error: { message: "Retry in 75 seconds.", details: [quota] } }], 75_000],
      [[{}, { request: { message: "Retry in 75 seconds.", details: [retry, quota] } }], 2_000],
      [[{}, { error: { message: "Retry in 75 seconds." + quota.id } }], 2_000],
      [[{}, { error: { details: [{ ...retry, incomplete: quota }] } }], 2_000],
      [[...Array.from({ length: 16 }, () => ({})), { details: [retry, quota] }], 2_000],
      [{ error: { details: [retry, { ...retry, retryDelay: "90s" }], quota } }, 90_000],
      [{ error: { details: [{ ...retry, incomplete: quota }] } }, 2_000],
      [{ error: { details: [{ retryDelay: "75s" }, quota] } }, 2_000],
      [{ error: { details: [{ nested: retry }, quota] } }, 2_000],
      [{ request: { details: [retry, quota] } }, 2_000],
      [{ error: { attempts: [{ details: [retry] }], quota } }, 2_000],
      [
        {
          error: {
            message: "Retry in 75 seconds.",
            attempts: [{ status: 429, details: { message: "Retry in 6 seconds." } }],
            details: [quota],
          },
        },
        2_000,
      ],
      [
        {
          attempts: [{ status: 429 }],
          error: { message: "Retry in 75 seconds.", details: [quota] },
        },
        2_000,
      ],
    ] as const) {
      const cancel = vi.fn();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(JSON.stringify(data)));
        },
        cancel,
      });
      vi.stubGlobal(
        "fetch",
        vi.fn(
          async () =>
            new Response(body, {
              status: 429,
              headers: { "retry-after": "2" },
            }),
        ),
      );
      const result = await interactionResult("plan-token", { perUserQuota: true });
      expect(result.retryAfterMs).toBe(expected);
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(body.locked).toBe(false);
    }
  });

  it("reads only a bounded prefix of an oversized error body", async () => {
    const payload = new Uint8Array(1024 * 1024).fill(0x61);
    let pulled = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled >= payload.length) {
          controller.close();
          return;
        }
        const end = Math.min(pulled + 1024, payload.length);
        controller.enqueue(payload.subarray(pulled, end));
        pulled = end;
      },
      cancel() {
        cancelled = true;
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(body, { status: 429, headers: { "Retry-After": "60" } })),
    );
    const result = await interactionResult("plan-token", { perUserQuota: true });
    expect(pulled).toBeLessThan(64 * 1024);
    expect(cancelled).toBe(true);
    expect(result.errorMessage).toContain("HTTP 429: aaa");
    expect(result.retryAfterMs).toBe(60_000);
  });

  it.each([
    { status: 503, message: "Unavailable", perUserQuota: true, code: "google_plan_unavailable" },
    {
      status: 504,
      message: "Deadline exceeded",
      perUserQuota: true,
      code: "google_plan_unavailable",
    },
    {
      status: 403,
      message: "Propagation of the new permission may take a few minutes.",
      perUserQuota: true,
      code: "google_plan_permission_propagating",
    },
    ...[
      "ACCESS_TOKEN_SCOPE_INSUFFICIENT",
      "Request had insufficient authentication scopes.",
      "SERVICE_DISABLED",
      "OAuth client is not authorized",
    ].map((detail) => ({
      status: 403,
      message: `${detail}. Propagation of the new permission may take a few minutes.`,
      perUserQuota: true,
      code: "403",
    })),
    { status: 403, message: "Permission denied", perUserQuota: true, code: "403" },
    { status: 403, message: "Permission may take a few minutes", perUserQuota: true, code: "403" },
    { status: 401, message: "UNAUTHENTICATED", perUserQuota: true, code: "401" },
    { status: 503, message: "Unavailable", perUserQuota: false, code: "503" },
    { status: 504, message: "Deadline exceeded", perUserQuota: false, code: "504" },
    {
      status: 403,
      message: "Propagation of the new permission may take a few minutes.",
      perUserQuota: false,
      code: "403",
    },
  ])(
    "attributes opening failures without local replay: %j",
    async ({ status, message, perUserQuota, code }) => {
      const fetchMock = mockError(status, () => ({ error: { message } }));
      const result = await interactionResult("synthetic-token", { perUserQuota });
      expect(result.stopReason).toBe("error");
      expect(result.errorMessage).toContain(message);
      expect(result.errorCode).toBe(code);
      expect(fetchMock).toHaveBeenCalledOnce();
    },
  );

  it.each([
    {
      details: [
        {
          "@type": "type.googleapis.com/google.rpc.ErrorInfo",
          reason: "RATE_LIMIT_EXCEEDED",
          metadata: { quota_limit: "PlanTokensPerMonth" },
        },
      ],
      message: "Request cannot be served.",
      allowance: true,
    },
    {
      details: [
        {
          "@type": "type.googleapis.com/google.rpc.ErrorInfo",
          reason: "MONTHLY_ALLOWANCE_EXHAUSTED",
        },
      ],
      message: "Request cannot be served.",
      allowance: true,
    },
    {
      details: [
        {
          "@type": "type.googleapis.com/google.rpc.QuotaFailure",
          violations: [{ quotaMetric: "generativelanguage.googleapis.com/plan_tokens_per_month" }],
        },
      ],
      message: "Request cannot be served.",
      allowance: true,
    },
    {
      details: [
        {
          "@type": "type.googleapis.com/google.rpc.QuotaFailure",
          violations: [{ quotaId: "GenerateRequestsPerMinutePerUser" }],
        },
      ],
      message: "Your monthly allowance is available, but requests are too frequent.",
      allowance: false,
    },
    {
      details: [],
      message: "You've reached your monthly Google AI Ultra allowance in third-party apps.",
      allowance: true,
    },
    {
      details: [],
      message: "Too many requests.",
      allowance: false,
    },
  ])("classifies structured plan quotas: %j", async ({ details, message, allowance }) => {
    mockError(429, () => ({ error: { code: 429, message, details } }));
    const result = await interactionResult("synthetic-plan-token", { perUserQuota: true });
    expect(result.stopReason).toBe("error");
    expect(result.errorCode).toBe(allowance ? "google_plan_allowance_exhausted" : "429");
    expect(result.errorType).toBe(allowance ? "usage_limit_reached" : undefined);
    expect(result.retryAfterMs).toBeUndefined();
  });

  it.each([
    { quotaValue: 0, quotaId: "PlanTokensPerMonth" },
    { quotaValue: "0", quotaId: "GenerateRequestsPerMinutePerUser" },
  ])("keeps zero quota distinct from spent allowance: %j", async ({ quotaValue, quotaId }) => {
    mockError(429, () => ({
      error: {
        code: 429,
        message: "Request cannot be served.",
        details: [
          {
            "@type": "type.googleapis.com/google.rpc.ErrorInfo",
            metadata: { quota_limit: "PlanTokensPerMonth" },
          },
          {
            "@type": "type.googleapis.com/google.rpc.QuotaFailure",
            violations: [{ quotaId: "PlanTokensPerMonth" }, { quotaId, quotaValue }],
          },
        ],
      },
    }));
    for (const perUserQuota of [true, false]) {
      const result = await interactionResult("synthetic-token", { perUserQuota });
      expect(result.stopReason).toBe("error");
      expect(result.errorCode).toBe(perUserQuota ? "google_plan_not_on_plan" : "429");
      expect(result.errorType).toBeUndefined();
    }
  });

  it.each([
    {
      code: "invalid_request",
      message: "Model gemini-3-flash-preview is not supported for per-user quota requests.",
    },
    { code: "failed_precondition", message: "User location is not supported for the API use." },
    { code: "invalid_request", message: "Unknown request parameter." },
  ])("does not relabel API-key errors as plan refusals: %j", async (error) => {
    mockError(400, () => ({ error }));
    const result = await interactionResult("synthetic-api-key");
    expect(result.stopReason).toBe("error");
    expect(result.errorCode).toBe("400");
    expect(result.errorType).toBeUndefined();
  });

  it.each([
    ["direct", streamGoogleInteractions],
    ["simple", streamSimpleGoogleInteractions],
  ] as const)("sends and replays %s audio in user block order", async (_, stream) => {
    const fetchMock = mockSse(
      'data: {"event_type":"step.delta","delta":{"type":"text","text":"Heard it"}}\n\n' +
        completedSse(),
    );
    const wav: AudioContent = { type: "audio", mimeType: "audio/wav", data: "UklGRgQAAABXQVZF" };
    const mp3: AudioContent = { type: "audio", mimeType: "audio/mpeg", data: "SUQzBAAAAAAAFA==" };
    const image = { type: "image" as const, mimeType: "image/png", data: "iVBORw0KGgo=" };
    const caption = { type: "text" as const, text: "Compare these" };
    const tail = { type: "text" as const, text: "Which is louder?" };
    const projected: ProviderContext = {
      messages: [{ role: "user", timestamp: 0, content: [caption, wav, image, mp3, tail] }],
    };
    const options = {
      apiKey: "test-key",
      [PROVIDER_MODEL_INPUT]: ["text", "image", "audio"],
      [PROVIDER_CONTEXT_HANDOFF]: async () => projected,
    } satisfies GoogleInteractionsOptions;
    const model = makeInteractionsModel();
    const answer = await stream(model, basicContext, options).result();
    expect(answer.stopReason).toBe("stop");
    const first = {
      type: "user_input",
      content: [
        caption,
        { type: "audio", mime_type: "audio/wav", data: wav.data },
        { type: "image", mime_type: "image/png", data: image.data },
        { type: "audio", mime_type: "audio/mp3", data: mp3.data },
        tail,
      ],
    };
    expect(requestJson(fetchMock.mock.calls[0]?.[1]?.body)).toMatchObject({ input: [first] });
    const next = { role: "user" as const, timestamp: 2, content: "Explain" };
    projected.messages.push(answer, next);
    const replay = { messages: [...basicContext.messages, answer, next] };
    expect((await stream(model, replay, options).result()).stopReason).toBe("stop");
    expect(requestJson(fetchMock.mock.calls[1]?.[1]?.body)).toMatchObject({
      store: false,
      input: [
        first,
        { type: "model_output", content: [{ type: "text", text: "Heard it" }] },
        { type: "user_input", content: [{ type: "text", text: "Explain" }] },
      ],
    });
  });

  it("skips undeclared audio handoffs and omits unsupported audio without losing text", async () => {
    const fetchMock = mockSse(completedSse());
    const caption = { type: "text" as const, text: "Caption" };
    const handoff = vi.fn(async (): Promise<ProviderContext> => ({
      messages: [
        {
          role: "user",
          timestamp: 0,
          content: [
            { type: "audio", mimeType: "audio/ogg", data: "T2dnUw==" },
            caption,
            { type: "audio", mimeType: "audio/wav", data: " " },
          ],
        },
      ],
    }));
    const options = { apiKey: "test-key", [PROVIDER_CONTEXT_HANDOFF]: handoff };
    const model = makeInteractionsModel();
    await streamGoogleInteractions(model, basicContext, options).result();
    expect(handoff).not.toHaveBeenCalled();
    expect(requestJson(fetchMock.mock.calls[0]?.[1]?.body)).toMatchObject({
      input: [{ type: "user_input", content: [{ type: "text", text: "Hello" }] }],
    });
    await streamGoogleInteractions(model, basicContext, {
      ...options,
      [PROVIDER_MODEL_INPUT]: ["text", "audio"],
    }).result();
    const omitted = { type: "text", text: "(audio omitted: expected WAV or MP3 audio)" };
    expect(requestJson(fetchMock.mock.calls[1]?.[1]?.body)).toMatchObject({
      input: [{ type: "user_input", content: [omitted, caption, omitted] }],
    });
  });

  it.each(
    (["direct", "simple"] as const).flatMap((adapter) => [
      { adapter, options: {}, processing: undefined },
      {
        adapter,
        options: { videoMetadata: { startOffset: 0, endOffset: 10, fps: 0.5 } },
        processing: { type: "static", start_offset: 0, end_offset: 10, fps: 0.5 },
      },
      {
        adapter,
        options: { video_metadata: { start_offset: 2, end_offset: 5 } },
        processing: { type: "static", start_offset: 2, end_offset: 5 },
      },
    ]),
  )(
    "sends native video from the transient provider context handoff ($adapter, $options)",
    async ({ adapter, options, processing }) => {
      const fetchMock = mockSse(completedSse());
      const handoff = vi.fn(async () => ({
        messages: [
          {
            role: "user" as const,
            timestamp: 0,
            content: [{ type: "video" as const, mimeType: "video/mp4", data: "dmlkZW8=" }],
          },
        ],
      }));
      const streamOptions = {
        apiKey: "test-key",
        ...options,
        [PROVIDER_MODEL_INPUT]: ["text", "image", "video"] as Array<"text" | "image" | "video">,
        [PROVIDER_CONTEXT_HANDOFF]: handoff,
      };
      const stream =
        adapter === "simple"
          ? streamSimpleGoogleInteractions(makeInteractionsModel(), basicContext, streamOptions)
          : streamGoogleInteractions(makeInteractionsModel(), basicContext, streamOptions);
      expect((await stream.result()).stopReason).toBe("stop");
      expect(handoff).toHaveBeenCalledOnce();
      expect(requestJson(fetchMock.mock.calls[0]?.[1]?.body)).toMatchObject({
        input: [
          {
            type: "user_input",
            content: [
              {
                type: "video",
                mime_type: "video/mp4",
                data: "dmlkZW8=",
                ...(processing ? { processing } : {}),
              },
            ],
          },
        ],
      });
    },
  );

  it.each(["mutate", "replace"] as const)(
    "isolates native video from payload hooks that %s the request",
    async (mode) => {
      const fetchMock = mockSse(completedSse());
      let hookPayload: unknown;
      const stream = streamGoogleInteractions(makeInteractionsModel(), basicContext, {
        apiKey: "test-key",
        [PROVIDER_MODEL_INPUT]: ["text", "image", "video"],
        [PROVIDER_CONTEXT_HANDOFF]: async () => ({
          messages: [
            {
              role: "user",
              timestamp: 0,
              content: [0, 1, 2].map(() => ({
                type: "video" as const,
                mimeType: "video/mp4",
                data: "cHJpdmF0ZS12aWRlbw==",
              })),
            },
          ],
        }),
        onPayload: (payload) => {
          hookPayload = structuredClone(payload);
          // SAFETY: onPayload receives the Interactions request built by this transport.
          const body = payload as GoogleInteractionsRequestBody;
          const step = body.input[0];
          if (step?.type !== "user_input") {
            throw new Error("expected user input");
          }
          const first = step.content[0];
          const second = step.content[1];
          if (!first || !second) {
            throw new Error("expected video slots");
          }
          Object.assign(first, { text: "edited placeholder", data: "injected" });
          step.content[1] = { ...second };
          step.content[2] = { type: "text", text: "hook replacement" };
          step.content.push({ type: "video", mime_type: "video/mp4", data: "injected" });
          return mode === "replace" ? { ...body, input: [...body.input] } : undefined;
        },
      });
      expect((await stream.result()).stopReason).toBe("stop");
      expect(JSON.stringify(hookPayload)).not.toContain("cHJpdmF0ZS12aWRlbw==");
      expect(hookPayload).toMatchObject({
        input: [
          {
            content: Array.from({ length: 3 }, () => ({
              type: "text",
              text: "(video omitted: native video slot unavailable)",
            })),
          },
        ],
      });
      expect(requestJson(fetchMock.mock.calls[0]?.[1]?.body)).toMatchObject({
        input: [
          {
            content: [
              { type: "video", mime_type: "video/mp4", data: "cHJpdmF0ZS12aWRlbw==" },
              { type: "text", text: "(video omitted: native video slot unavailable)" },
              { type: "text", text: "hook replacement" },
              { type: "text", text: "(video omitted: native video slot unavailable)" },
            ],
          },
        ],
      });
    },
  );

  it.each(["cachedContent", "cached_content"])(
    "streams with %s configured while keeping system instructions and tools inline",
    async (cacheOption) => {
      const fetchMock = mockSse(
        'data: {"event_type":"step.delta","delta":{"type":"text","text":"Hello"}}\n\n' +
          completedSse() +
          "data: [DONE]\n\n",
      );
      const context: Context = {
        ...basicContext,
        systemPrompt: "Keep instructions inline.",
        tools: [
          {
            name: "lookup",
            description: "Look up a value",
            parameters: { type: "object", properties: {} },
          },
        ],
      };
      const options = {
        apiKey: "test-key",
        cacheRetention: "long" as const,
        [cacheOption]: "cachedContents/operator-cache",
      };
      const stream = streamGoogleInteractions(makeInteractionsModel(), context, options);
      const events: AssistantMessageEvent[] = [];
      for await (const event of stream) {
        events.push(event);
      }
      expect((await stream.result()).content).toEqual([{ type: "text", text: "Hello" }]);
      expect(events.some((event) => event.type === "text_delta")).toBe(true);
      expect(events.at(-1)?.type).toBe("done");
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0]?.[0]).toBe(
        "https://generativelanguage.googleapis.com/v1beta/interactions?alt=sse",
      );
      expect(requestJson(fetchMock.mock.calls[0]?.[1]?.body)).toEqual({
        model: "gemini-3-flash-preview",
        input: [{ type: "user_input", content: [{ type: "text", text: "Hello" }] }],
        system_instruction: "Keep instructions inline.",
        tools: [
          {
            type: "function",
            name: "lookup",
            description: "Look up a value",
            parameters: { type: "object", properties: {} },
          },
        ],
        store: false,
        stream: true,
      });
    },
  );

  it("exposes cumulative tool input before the provider completes the call", async ({
    onTestFinished,
  }) => {
    const gate = createDeferred();
    onTestFinished(() => gate.resolve());
    const encoder = new TextEncoder();
    mockSse(
      new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(
            encoder.encode(
              [
                'data: {"event_type":"step.start","step":{"type":"function_call","id":"progress","name":"write","arguments":{}}}\n\n',
                'data: {"event_type":"step.delta","delta":{"type":"arguments_delta","arguments":"{\\"content\\":\\"line"}}\n\n',
              ].join(""),
            ),
          );
          await gate.promise;
          controller.enqueue(
            encoder.encode(
              [
                'data: {"event_type":"step.delta","delta":{"type":"arguments_delta","arguments":" end\\"}"}}\n\n',
                'data: {"event_type":"step.stop"}\n\n',
                completedSse({ status: "requires_action" }),
              ].join(""),
            ),
          );
          controller.close();
        },
      }),
    );
    const stream = streamGoogleInteractions(makeInteractionsModel(), basicContext, {
      apiKey: crypto.randomUUID(),
    });
    let firstInput: unknown;
    try {
      for await (const event of stream) {
        if (event.type === "toolcall_delta" && firstInput === undefined) {
          firstInput = structuredClone(event.partial.content[event.contentIndex]);
          gate.resolve();
        }
      }
    } finally {
      gate.resolve();
    }
    expect(firstInput).toMatchObject({ partialJson: '{"content":"line' });
    expect((await stream.result()).content).toEqual([
      { type: "toolCall", id: "progress", name: "write", arguments: { content: "line end" } },
    ]);
  });

  it("terminates outer stream loop immediately and cancels reader upon receiving data: [DONE]", async () => {
    let cancelCalled = false;
    const encoder = new TextEncoder();

    const stream = makeStallingStream(
      [
        encoder.encode(
          'data: {"event_type":"step.delta","delta":{"type":"text","text":"Hello world"}}\n\n' +
            completedSse() +
            "data: [DONE]\n\n",
        ),
      ],
      () => {
        cancelCalled = true;
      },
    );

    mockSse(stream);

    const model = makeInteractionsModel();
    const eventStream = streamGoogleInteractions(model, basicContext, {
      apiKey: "test-api-key",
    });

    const events: AssistantMessageEvent[] = [];
    for await (const event of eventStream) {
      events.push(event);
      if (event.type === "start" || event.type === "text_end") {
        expect(event.partial.api).toBe("google-interactions");
      } else if (event.type === "text_delta") {
        expect(event.partial?.api).toBe("google-interactions");
      } else if (event.type === "done") {
        expect(event.message.api).toBe("google-interactions");
      }
    }

    expect(cancelCalled).toBe(true);
    expect(stream.locked).toBe(false);
    expect(events[0]?.type).toBe("start");
    const doneEvent = events.find((event) => event.type === "done");
    expect(doneEvent).toBeDefined();
    expect(doneEvent?.message.content).toEqual([{ type: "text", text: "Hello world" }]);
  });

  it.each([
    { provider: "google", geminiKey: "env-resolved-gemini-key", simple: false },
    { provider: "google-interactions", geminiKey: "env-resolved-gemini-key", simple: false },
    { provider: "google-interactions", geminiKey: "", simple: true },
  ])(
    "resolves environment auth for $provider (simple=$simple)",
    async ({ provider, geminiKey, simple }) => {
      vi.stubEnv("GEMINI_API_KEY", geminiKey);
      vi.stubEnv("GOOGLE_API_KEY", "google-fallback-key");
      let capturedHeaders: HeadersInit | undefined;
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_url: string, init?: RequestInit) => {
          capturedHeaders = init?.headers;
          return sseResponse(completedSse() + "data: [DONE]\n\n");
        }),
      );
      await (
        simple
          ? streamSimpleGoogleInteractions(makeInteractionsModel(provider), basicContext)
          : streamGoogleInteractions(makeInteractionsModel(provider), basicContext, {})
      ).result();
      expect(capturedHeaders).toBeDefined();
      expect(new Headers(capturedHeaders).get("x-goog-api-client")).toMatch(/^openclaw\//u);
      expect(new Headers(capturedHeaders).get("x-goog-api-key")).toBe(
        geminiKey || "google-fallback-key",
      );
    },
  );

  it.each([false, true])(
    "round-trips keyword parameters through Interactions (deltas=%s)",
    async (deltas) => {
      const wireArgs = { from_: "source", data: { from_: "opaque" } };
      const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
      mockSse(
        frame({
          event_type: "step.start",
          step: {
            type: "function_call",
            id: "call_kw",
            name: "lookup",
            arguments: deltas ? {} : wireArgs,
          },
        }) +
          (deltas
            ? frame({
                event_type: "step.delta",
                delta: {
                  type: "arguments_delta",
                  arguments: JSON.stringify(wireArgs),
                },
              })
            : "") +
          frame({ event_type: "step.stop" }) +
          completedSse({ status: "requires_action" }),
      );
      const model = makeInteractionsModel();
      const tools = [
        {
          name: "lookup",
          description: "Lookup",
          parameters: {
            type: "object",
            properties: { from: { type: "string" }, data: { type: "object" } },
            required: ["from"],
          },
        },
      ];
      const output = await streamGoogleInteractions(
        model,
        { ...basicContext, tools },
        { apiKey: "test-key" },
      ).result();
      expect(output.stopReason).toBe("toolUse");
      expect(output.content).toEqual([
        {
          type: "toolCall",
          id: "call_kw",
          name: "lookup",
          arguments: { from: "source", data: { from_: "opaque" } },
        },
      ]);
      const payload = requestJson(vi.mocked(globalThis.fetch).mock.calls[0]?.[1]?.body);
      expect(payload).toMatchObject({
        tools: [
          {
            type: "function",
            name: "lookup",
            parameters: {
              type: "object",
              properties: { from_: { type: "string" }, data: { type: "object" } },
              required: ["from_"],
            },
          },
        ],
      });
      mockSse(completedSse());
      await streamGoogleInteractions(
        model,
        { messages: [output, makeTextToolResult("call_kw", "lookup", "ok", false, 0)], tools },
        { apiKey: "test-key" },
      ).result();
      expect(requestJson(vi.mocked(globalThis.fetch).mock.calls[0]?.[1]?.body)).toMatchObject({
        input: [
          { type: "function_call", id: "call_kw", name: "lookup", arguments: wireArgs },
          {
            type: "function_result",
            call_id: "call_kw",
            name: "lookup",
            result: [{ type: "text", text: "ok" }],
            is_error: false,
          },
        ],
      });
    },
  );

  it("preserves streamed text, thought signatures, and tool arguments", async () => {
    const cases: Array<{
      frames: string[];
      content: AssistantMessage["content"];
      toolUse?: boolean;
    }> = [
      {
        frames: [
          'data: {"event_type":"step.start","step":{"type":"thought","summary":[{"type":"text","text":"Reasoning about tool..."}]}}\n\n',
          'data: {"event_type":"step.delta","delta":{"type":"thought_signature","signature":"sig_stream_thought=="}}\n\n',
          'data: {"event_type":"step.stop"}\n\n',
          'data: {"event_type":"step.start","step":{"type":"function_call","id":"call_99","name":"search","arguments":{"q":"gemini"}}}\n\n',
        ],
        toolUse: true,
        content: [
          {
            type: "thinking",
            thinking: "Reasoning about tool...",
            thinkingSignature: "sig_stream_thought==",
          },
          {
            type: "toolCall",
            id: "call_99",
            name: "search",
            arguments: { q: "gemini" },
          },
        ],
      },
      {
        frames: [
          'data: {"event_type":"step.start","step":{"type":"model_output","content":[{"type":"text","text":"Hello"}]}}\n\n',
          'data: {"event_type":"step.delta","delta":{"type":"text","text":" world"}}\n\n',
        ],
        content: [{ type: "text", text: "Hello world" }],
      },
      {
        frames: [
          'data: {"event_type":"step.start","step":{"type":"function_call","id":"call_exec_1","name":"exec","arguments":{}}}\n\n',
          'data: {"event_type":"step.delta","delta":{"type":"arguments_delta","arguments":"{\\"command\\":\\"ls "}}\n\n',
          'data: {"event_type":"step.delta","delta":{"type":"arguments_delta","arguments":"-la\\"}"}}\n\n',
        ],
        toolUse: true,
        content: [
          {
            type: "toolCall",
            id: "call_exec_1",
            name: "exec",
            arguments: { command: "ls -la" },
          },
        ],
      },
      {
        frames: [
          'data: {"event_type":"step.start","step":{"type":"function_call","id":"call_exec_1","name":"exec","arguments":{}}}\n\n',
          'data: {"event_type":"step.delta","delta":{"type":"arguments_delta","arguments":"{\\"target\\":9223372036854775807}"}}\n\n',
        ],
        toolUse: true,
        content: [
          {
            type: "toolCall",
            id: "call_exec_1",
            name: "exec",
            arguments: { target: "9223372036854775807" },
          },
        ],
      },
      {
        frames: [
          'data: {"event_type":"step.start","step":{"type":"function_call","id":"call_exec_1","name":"exec","arguments":{"target":9223372036854775807}}}\n\n',
        ],
        toolUse: true,
        content: [
          {
            type: "toolCall",
            id: "call_exec_1",
            name: "exec",
            arguments: { target: "9223372036854775807" },
          },
        ],
      },
    ];
    for (const { frames, content, toolUse } of cases) {
      mockSse(
        frames.join("") +
          'data: {"event_type":"step.stop"}\n\n' +
          completedSse({ status: toolUse ? "requires_action" : "completed" }) +
          "data: [DONE]\n\n",
      );
      const result = await interactionResult("test-key");
      expect(result.content).toEqual(content);
      expect(result.stopReason).toBe(toolUse ? "toolUse" : "stop");
      const toolCall = result.content.find((block): block is ToolCall => block.type === "toolCall");
      expect(toolCall?.thoughtSignature).toBeUndefined();
    }
  });

  it.each(["resolved", "rejected", "pending"])(
    "retires malformed tool streams when cancellation is %s",
    async (cancellationState) => {
      const encoder = new TextEncoder();
      const ssePayload = [
        'data: {"event_type":"step.start","step":{"type":"function_call","id":"call_exec_1","name":"exec","arguments":{}}}\n\n',
        'data: {"event_type":"step.delta","delta":{"type":"arguments_delta","arguments":"{\\"command\\":\\"ls"}}\n\n',
        'data: {"event_type":"step.stop"}\n\n',
      ].join("");
      const cancellation = createDeferred();
      const pendingWork: Promise<unknown>[] = [];
      configureAiTransportHost({
        observePendingProviderWork: (pending) => {
          pendingWork.push(pending);
        },
      });
      const cancel = vi.fn(() => {
        if (cancellationState === "resolved") {
          cancellation.resolve();
        } else if (cancellationState === "rejected") {
          cancellation.reject(new Error("cancel failed"));
        }
        return cancellation.promise;
      });
      const body = makeStallingStream([encoder.encode(ssePayload)], cancel);

      mockSse(body);

      try {
        const result = await interactionResult("test-key");

        expect(result).toMatchObject({
          stopReason: "error",
          errorCode: "malformed_tool_call_arguments",
          errorMessage: "Provider completed tool call with malformed JSON arguments",
        });
        expect(result.content[0]).not.toHaveProperty("partialJson");
        expect(cancel).toHaveBeenCalledOnce();
        expect(body.locked).toBe(false);
        expect(pendingWork).toHaveLength(1);
      } finally {
        cancellation.resolve();
        await Promise.all(pendingWork);
      }
    },
  );

  it("resolves sentinels before guarded egress and keeps request diagnostics secret-free", async () => {
    const sentinel = "oc-sent-v2.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA.end";
    const diagnostics: unknown[] = [];
    const guardedFetch = vi.fn(async (_url: string, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>;
      expect(headers["x-goog-api-key"]).toBe("resolved-secret");
      expect(headers.Authorization).toBe("Bearer resolved-secret");
      expect(headers["X-Option-Auth"]).toBe("resolved-secret");
      return sseResponse(new TextEncoder().encode(completedSse() + "data: [DONE]\n\n"));
    });
    configureAiTransportHost({
      buildModelFetch: () => guardedFetch as typeof fetch,
      resolveSecretSentinel: (value) => value.replaceAll(sentinel, "resolved-secret"),
      logDebug: (_subsystem, build) => diagnostics.push(build()),
    });

    const result = await streamGoogleInteractions(
      { ...makeInteractionsModel(), headers: { Authorization: `Bearer ${sentinel}` } },
      basicContext,
      { apiKey: sentinel, headers: { "X-Option-Auth": sentinel } },
    ).result();

    expect(result.stopReason).toBe("stop");
    expect(guardedFetch).toHaveBeenCalledOnce();
    const serialized = JSON.stringify(diagnostics);
    expect(serialized).not.toContain("resolved-secret");
    expect(serialized).not.toContain(sentinel);
    expect(serialized).not.toContain("Authorization");
    expect(serialized).not.toContain("Hello");
    expect(serialized).toContain('"message":"request"');
  });

  it.each([
    { name: "LF", newline: "\n", blankLine: "\n" },
    { name: "CRLF", newline: "\r\n", blankLine: "\r\n" },
    { name: "CR", newline: "\r", blankLine: "\r" },
    { name: "mixed", newline: "\r\n", blankLine: "\n" },
  ])("parses fragmented multiline $name events", async ({ newline, blankLine }) => {
    const data = JSON.stringify(
      { event_type: "step.delta", delta: { type: "text", text: "Hello" } },
      null,
      2,
    )
      .split("\n")
      .map((line) => `data: ${line}`)
      .join(newline);
    const body =
      `: heartbeat${newline}${blankLine}data:${newline}${blankLine}` +
      `event: step.delta${newline}${data}${newline}${blankLine}` +
      completedSse().replaceAll("\n", newline);
    mockSse(
      new ReadableStream<Uint8Array>({
        start(controller) {
          const encoder = new TextEncoder();
          for (const character of body) {
            controller.enqueue(encoder.encode(character));
          }
          controller.close();
        },
      }),
    );

    const result = await interactionResult("test-api-key");

    expect(result.stopReason).toBe("stop");
    expect(result.content).toEqual([{ type: "text", text: "Hello" }]);
  });

  it("coalesces adjacent Google Interactions text for one step and body read", async () => {
    const text = (index: number, value: string) =>
      `data: ${JSON.stringify({ event_type: "step.delta", index, delta: { type: "text", text: value } })}\n\n`;
    mockSse(
      new ReadableStream<Uint8Array>({
        start(controller) {
          const encoder = new TextEncoder();
          controller.enqueue(encoder.encode(text(0, "a") + text(0, "b") + text(1, "c")));
          controller.enqueue(encoder.encode(text(1, "d") + completedSse()));
          controller.close();
        },
      }),
    );
    const stream = streamGoogleInteractions(makeInteractionsModel(), basicContext, {
      apiKey: "test-api-key",
    });
    const deltas: string[] = [];
    for await (const event of stream) {
      if (event.type === "text_delta") {
        deltas.push(event.delta);
      }
    }
    expect(deltas).toEqual(["ab", "c", "d"]);
    expect((await stream.result()).content).toEqual([{ type: "text", text: "abcd" }]);
  });

  it("keeps a newline-terminated final event at EOF", async () => {
    mockSse(completedSse().trimEnd() + "\n");

    const result = await interactionResult("test-api-key");

    expect(result.stopReason).toBe("stop");
  });

  it("surfaces malformed complete data without exposing payloads in output or diagnostics", async () => {
    const diagnostics: unknown[] = [];
    configureAiTransportHost({ logWarn: (...args) => diagnostics.push(args) });
    mockSse(
      'data: {"event_type":"step.delta","delta":{"text":"private-broken-payload"\n\n' +
        completedSse(),
    );

    const result = await interactionResult("test-api-key");

    expect(result.stopReason).toBe("error");
    expect(result.errorMessage).toBe("OpenClaw transport error: malformed_streaming_fragment");
    expect(result).not.toHaveProperty("cause");
    expect(result).not.toHaveProperty("errorBody");
    expect(diagnostics).toContainEqual([
      "provider-error",
      "Model request failed",
      expect.objectContaining({ provider: "google" }),
    ]);
    expect(JSON.stringify({ result, diagnostics })).not.toContain("private-broken-payload");
  });

  it("surfaces a streamed provider error instead of completing successfully", async () => {
    mockSse(
      new TextEncoder().encode(
        'data: {"event_type":"error","error":{"message":"deadline expired","code":"gateway_timeout"}}\n\n',
      ),
    );

    const result = await interactionResult("test-api-key");

    expect(result.stopReason).toBe("error");
    expect(result.errorMessage).toContain("deadline expired");
    expect(result.errorCode).toBe("gateway_timeout");
  });

  it.each([
    { status: 503, message: "Unavailable" },
    { status: 504, message: "Deadline exceeded" },
    { status: 403, message: "Propagation of the new permission may take a few minutes." },
  ])("does not stamp plan policy after streaming starts: $status", async ({ status, message }) => {
    const fetchMock = mockSse(
      `data: ${JSON.stringify({ event_type: "error", error: { code: status, message } })}\n\n`,
    );
    const result = await interactionResult("synthetic-plan-token", { perUserQuota: true });
    expect(result.stopReason).toBe("error");
    expect(result.errorMessage).toContain(message);
    expect(result.errorCode).not.toEqual(expect.stringMatching(/^google_plan_/));
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it.each(["requires_continuation", "in_progress", "a_future_status"])(
    "never reports a turn that ended with status %s as complete",
    async (status) => {
      mockSse(completedSse({ status }) + "data: [DONE]\n\n");

      const result = await interactionResult("test-api-key");

      expect(result.stopReason).toBe("error");
      expect(result.errorMessage).toContain(`status: ${status}`);
    },
  );

  it.each([
    [40, undefined, 40, "available"],
    [40, 0, 0, "available"],
    [40, 25, 25, "available"],
    [0, undefined, 0, "available"],
    [undefined, undefined, 0, "unavailable"],
    [undefined, -1, 0, "unavailable"],
    [undefined, 1.5, 0, "unavailable"],
  ] as const)(
    "keeps cumulative cache usage %s when completion reports %s",
    async (first, final, read, state) => {
      const step = (usage: Record<string, number>) =>
        `data: ${JSON.stringify({ event_type: "step.stop", usage })}\n\n`;
      mockSse(
        step({
          total_input_tokens: 100,
          total_output_tokens: 3,
          total_tokens: 103,
          ...(first !== undefined && { total_cached_tokens: first }),
        }) +
          step({ total_output_tokens: 10 }) +
          completedSse({
            usage: {
              total_output_tokens: 20,
              ...(final !== undefined && { total_cached_tokens: final }),
            },
          }) +
          "data: [DONE]\n\n",
      );
      const result = await interactionResult("test-api-key");
      expect(result.usage).toMatchObject({
        input: 100 - read,
        output: 20,
        cacheRead: read,
        totalTokens: 120,
        cacheTelemetry: { state },
        usageReport: { state: "available" },
        contextUsage: { state: "unavailable" },
      });
    },
  );

  it.each(["completion", "step.stop"])("maps cumulative %s usage and costs", async (source) => {
    const cumulativeUsage = {
      total_input_tokens: 100,
      total_cached_tokens: 40,
      total_output_tokens: 20,
      total_thought_tokens: 30,
      total_tool_use_tokens: 5,
      total_tokens: 155,
    };
    mockSse(
      new TextEncoder().encode(
        (source === "step.stop"
          ? `data: ${JSON.stringify({ event_type: "step.stop", usage: cumulativeUsage })}\n\n` +
            completedSse({ usage: null })
          : completedSse({ usage: cumulativeUsage })) + "data: [DONE]\n\n",
      ),
    );

    const model = {
      ...makeInteractionsModel(),
      cost: { input: 1, output: 2, cacheRead: 0.25, cacheWrite: 0 },
    };
    const result = await streamGoogleInteractions(model, basicContext, {
      apiKey: "test-api-key",
    }).result();

    expect(result.usage).toMatchObject({
      input: 65,
      output: 50,
      cacheRead: 40,
      totalTokens: 155,
      cacheTelemetry: { state: "available" },
      cost: {
        input: 0.000065,
        output: 0.0001,
        cacheRead: 0.00001,
        total: 0.000175,
      },
    });
  });

  it.each([
    ["priority", "priority", 1.8],
    ["priority", "standard", 1],
    ["flex", null, 0.5],
  ] as const)("prices requested %s fulfilled as %s", async (requested, fulfilled, multiplier) => {
    const headers: Record<string, string> = { "Content-Type": "text/event-stream" };
    if (fulfilled) {
      headers["x-gemini-service-tier"] = fulfilled;
    }
    const usage = {
      total_input_tokens: 1_000_000,
      total_output_tokens: 0,
      total_tokens: 1_000_000,
    };
    const sse = completedSse({ usage }) + "data: [DONE]\n\n";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(sse, { status: 200, headers })),
    );
    const model = {
      ...makeInteractionsModel(),
      cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
    };
    const result = await streamGoogleInteractions(model, basicContext, {
      apiKey: "test-api-key",
      onPayload: (body) => ({ ...(body as object), service_tier: requested }),
    }).result();
    expect(result.usage.cost.total).toBeCloseTo(multiplier);
  });

  it.each([
    {
      modelId: "gemini-3.5-flash",
      reasoning: "medium" as const,
      expected: { thinking_level: "medium", thinking_summaries: "auto" },
    },
    {
      modelId: "gemini-2.5-flash",
      reasoning: "low" as const,
      expected: { thinking_level: "low", thinking_summaries: "auto" },
    },
    {
      modelId: "gemini-2.5-flash",
      reasoning: "xhigh" as const,
      expected: { thinking_level: "high", thinking_summaries: "auto" },
    },
    {
      modelId: "gemini-2.5-flash",
      reasoning: "max" as const,
      expected: { thinking_level: "high", thinking_summaries: "auto" },
    },
    {
      modelId: "gemini-3-flash-preview",
      reasoning: "off" as const,
      expected: { thinking_level: "minimal", thinking_summaries: "none" },
    },
    {
      modelId: "gemini-3-flash-preview",
      reasoning: "adaptive" as never,
      expected: { thinking_level: "medium", thinking_summaries: "auto" },
    },
    {
      modelId: "gemini-4-carbon",
      reasoning: "adaptive" as never,
      expected: { thinking_level: "medium", thinking_summaries: "auto" },
    },
    {
      modelId: "gemini-2.5-flash",
      reasoning: "adaptive" as never,
      expected: { thinking_summaries: "auto" },
    },
  ])(
    "maps $modelId reasoning=$reasoning and sampling controls into the request",
    async ({ modelId, reasoning, expected }) => {
      const options = { apiKey: "test-api-key", reasoning, topP: 0.4, seed: 7 };
      const request = await thinkingRequest(modelId, { xhigh: "high", max: "high" }, options);
      expect(request).toHaveProperty("model", modelId);
      expect(request).toHaveProperty("generation_config", { ...expected, top_p: 0.4, seed: 7 });
    },
  );

  it.each([
    ["off", "minimal"],
    ["minimal", "minimal"],
    ["low", "low"],
    ["medium", "medium"],
    ["high", "high"],
    ["xhigh", "xhigh"],
  ] as const)(
    "sends %s as native %s for a Gemini row that maps thinking levels whatever its id",
    async (reasoning, expected) => {
      const request = await thinkingRequest(
        "gemini-helium",
        {
          minimal: "minimal",
          low: "low",
          medium: "medium",
          high: "high",
          xhigh: "xhigh",
        },
        { apiKey: "test-api-key", reasoning },
      );
      expect(request).toHaveProperty("generation_config.thinking_level", expected);
    },
  );

  it("keeps disabled thinking off for a Gemma 4 row with a level map", async () => {
    const request = await thinkingRequest(
      "gemma-4-26b-a4b-it",
      { low: "minimal", high: "high" },
      { apiKey: "test-api-key", reasoning: "off" },
    );
    expect(request).not.toHaveProperty("generation_config.thinking_level");
  });

  it.each([
    { reasoning: "xhigh", thinkingLevelMap: { xhigh: "xhigh" }, expected: "xhigh" },
    { reasoning: "max", thinkingLevelMap: { xhigh: "xhigh" }, expected: "xhigh" },
    { reasoning: "xhigh", thinkingLevelMap: undefined, expected: "high" },
  ] as const)(
    "sends $expected for fixture reasoning=$reasoning map=$thinkingLevelMap",
    async ({ reasoning, thinkingLevelMap, expected }) => {
      const request = await thinkingRequest("fixture-thinking-row", thinkingLevelMap, {
        apiKey: "test-api-key",
        reasoning,
      });
      expect(request).toHaveProperty("generation_config.thinking_level", expected);
    },
  );
});
