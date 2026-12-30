import type { Model } from "@openclaw/llm-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { streamSimpleOpenAIResponses } from "../providers/openai-responses.js";
import { modelRequestBodyState } from "./model-request-body.js";
import {
  responsesServiceTierObserver,
  type ResponsesServiceTierObservation,
} from "./openai-responses-contracts.js";
import type { SdkResponse } from "./openai-responses-sdk.test-support.js";

const sseState = vi.hoisted(() => ({
  outcomes: [] as Array<Error | SdkResponse>,
  requests: [] as Array<Record<string, unknown>>,
  requestBodies: [] as Uint8Array<ArrayBuffer>[],
}));

vi.mock("openai", async () => {
  const { createResponsesSdkMock } = await import("./openai-responses-sdk.test-support.js");
  return createResponsesSdkMock(sseState);
});

vi.mock("openai/resources/responses/ws.js", () => ({
  ResponsesWS: function UnexpectedResponsesWS() {
    throw new Error("pricing tests must not construct a WebSocket");
  },
}));

import { makeProviderModel } from "../providers/provider-model.test-support.js";
import { createOpenAIResponsesTransportStreamFn } from "./openai-responses-client.js";

const model = makeProviderModel("openai-responses", "openai", "gpt-5.5", {
  name: "GPT 5.5",
  baseUrl: "https://api.openai.com/v1",
  cost: { input: 2, output: 10, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 200_000,
}) satisfies Model<"openai-responses">;

function completedResponse(
  serviceTier: string | null | undefined,
  cachedTokens = 0,
  cacheWriteTokens = 0,
  cacheWriteDetails?: { ttl_30m_tokens: number; ttl_12h_tokens: number },
  billedTicks?: unknown,
  modelId = model.id,
): SdkResponse {
  return {
    data: (async function* () {
      yield {
        type: "response.completed",
        response: {
          id: "resp_priced",
          model: modelId,
          status: "completed",
          service_tier: serviceTier,
          output: [
            {
              id: "msg_priced",
              type: "message",
              status: "completed",
              role: "assistant",
              content: [{ type: "output_text", text: "ok", annotations: [] }],
            },
          ],
          usage: {
            input_tokens: 1_000_000,
            input_tokens_details: {
              cached_tokens: cachedTokens,
              cache_write_tokens: cacheWriteTokens,
              cache_write_tokens_details: cacheWriteDetails,
            },
            output_tokens: 1_000_000,
            total_tokens: 2_000_000,
            ...(billedTicks === undefined ? {} : { cost_in_usd_ticks: billedTicks }),
          },
        },
      };
    })(),
    response: new Response(null, { status: 200 }),
  };
}

describe("managed Responses transport service-tier pricing", () => {
  afterEach(() => {
    sseState.outcomes.length = 0;
    sseState.requests.length = 0;
    sseState.requestBodies.length = 0;
  });

  it.each([
    { route: "managed", id: "gpt-4.1", tier: "fast", expected: 16.1875 },
    { route: "simple", id: "gpt-4.1-2025-04-14", tier: "priority", expected: 16.1875 },
    { route: "proxy", id: "gpt-4.1", tier: "fast", expected: 18.5 },
  ])("prices $id $tier on the $route route", async ({ route, id, tier, expected }) => {
    sseState.outcomes.push(completedResponse(tier, 500_000));
    const streamFn =
      route === "simple" ? streamSimpleOpenAIResponses : createOpenAIResponsesTransportStreamFn();
    const result = await (
      await streamFn(
        {
          ...model,
          id,
          baseUrl: route === "proxy" ? "https://proxy.example/v1" : model.baseUrl,
          cost: { input: 2, cacheRead: 0.5, output: 8, cacheWrite: 0 },
        },
        { messages: [] },
        { apiKey: "test-key", transport: "sse" },
      )
    ).result();
    expect(result.usage.cost.total).toBeCloseTo(expected, 10);
  });

  it("applies the canonical 2.5x gpt-5.5 priority multiplier to usage cost", async () => {
    sseState.outcomes.push(completedResponse("priority"));
    const stream = await createOpenAIResponsesTransportStreamFn()(
      model,
      { messages: [], tools: [] },
      { apiKey: "test-key", sessionId: "session-pricing", transport: "sse" } as never,
    );
    const result = await stream.result();
    expect(result.usage.cost.total).toBeCloseTo(30, 6);
  });

  it.each([
    { route: "managed", id: "gpt-6-astra" },
    { route: "simple", id: "gpt-6-astra" },
    { route: "managed", id: "gpt-6.1-sol" },
    { route: "simple", id: "gpt-6.1-sol" },
    { route: "proxy", id: "gpt-6-astra" },
    { route: "proxy", id: "gpt-6.1-sol" },
  ])("prices $id Ultrafast on the $route route", async ({ route, id }) => {
    sseState.outcomes.push(
      completedResponse("ultrafast", 250_000, 250_000, undefined, undefined, id),
    );
    const streamFn =
      route === "simple" ? streamSimpleOpenAIResponses : createOpenAIResponsesTransportStreamFn();
    const result = await (
      await streamFn(
        {
          ...model,
          id,
          baseUrl: route === "proxy" ? "https://proxy.example/v1" : model.baseUrl,
          cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
        },
        { messages: [] },
        {
          apiKey: "test-key",
          transport: "sse",
          onPayload: (payload: unknown) => ({
            ...(payload as Record<string, unknown>),
            service_tier: "ultrafast",
          }),
        },
      )
    ).result();
    expect(result.stopReason).toBe("stop");
    expect(sseState.requests[0]?.service_tier).toBe("ultrafast");
    expect(result.usage.cost).toMatchObject(
      route === "proxy"
        ? {
            input: 1,
            output: 10,
            cacheRead: 0.025,
            cacheWrite: 0.625,
            total: expect.closeTo(11.65, 10),
          }
        : {
            input: 6,
            output: 60,
            cacheRead: expect.closeTo(0.15, 10),
            cacheWrite: 3.75,
            total: expect.closeTo(69.9, 10),
          },
    );
  });

  it.each([
    { route: "managed", tier: "flex", expected: 6 },
    { route: "simple", tier: "flex", expected: 6 },
    { route: "managed", tier: "fast", expected: 30 },
    { route: "simple", tier: "fast", expected: 30 },
    { route: "managed", tier: undefined, expected: 12 },
    { route: "simple", tier: undefined, expected: 12 },
  ] as const)(
    "prices $route from dispatched tier $tier when the response omits it",
    async ({ route, tier, expected }) => {
      sseState.outcomes.push(completedResponse(undefined));
      const streamFn =
        route === "managed"
          ? createOpenAIResponsesTransportStreamFn()
          : streamSimpleOpenAIResponses;
      const stream = await streamFn(
        model,
        { messages: [], tools: [] },
        {
          apiKey: "test-key",
          transport: "sse",
          serviceTier: "priority",
          onPayload: (payload: unknown) => {
            const request = { ...(payload as Record<string, unknown>) };
            if (tier === undefined) {
              delete request.service_tier;
            } else {
              request.service_tier = tier;
            }
            return request;
          },
        },
      );
      const result = await stream.result();
      expect(sseState.requests[0]?.service_tier).toBe(tier);
      expect(result.stopReason).toBe("stop");
      expect(result.usage.cost.total).toBeCloseTo(expected, 6);
    },
  );

  it.each([
    { route: "managed", served: undefined, baseUrl: "https://proxy.example/v1", expected: 12 },
    { route: "simple", served: undefined, baseUrl: "https://proxy.example/v1", expected: 12 },
    { route: "managed", served: "fast", baseUrl: "https://proxy.example/v1", expected: 30 },
    { route: "simple", served: "fast", baseUrl: "https://proxy.example/v1", expected: 30 },
    { route: "managed", served: undefined, baseUrl: "https://us.api.openai.com/v1", expected: 30 },
    { route: "simple", served: undefined, baseUrl: "https://us.api.openai.com/v1", expected: 30 },
  ] as const)(
    "preserves Fast pricing on $route at $baseUrl (served=$served)",
    async ({ route, served, baseUrl, expected }) => {
      sseState.outcomes.push(completedResponse(served));
      const streamFn =
        route === "simple" ? streamSimpleOpenAIResponses : createOpenAIResponsesTransportStreamFn();
      const result = await (
        await streamFn(
          { ...model, baseUrl },
          { messages: [] },
          {
            apiKey: "test-key",
            transport: "sse",
            onPayload: (payload: unknown) => ({
              ...(payload as Record<string, unknown>),
              service_tier: "fast",
            }),
          },
        )
      ).result();
      expect(sseState.requests[0]?.service_tier).toBe("fast");
      expect(result.stopReason).toBe("stop");
      expect(result.usage.cost.total).toBe(expected);
    },
  );

  it.each([
    { route: "managed", encoder: "toJSON" },
    { route: "simple", encoder: "toJSON" },
    { route: "managed", encoder: "final encoder" },
    { route: "simple", encoder: "final encoder" },
  ])("prices $route from the bytes after $encoder removes the tier", async ({ route, encoder }) => {
    sseState.outcomes.push(completedResponse(undefined));
    const options = {
      apiKey: "test-key",
      transport: "sse" as const,
      onPayload: (payload: unknown) => ({
        ...(payload as Record<string, unknown>),
        service_tier: "ultrafast",
        ...(encoder === "toJSON"
          ? {
              toJSON(this: Record<string, unknown>) {
                const wire = { ...this };
                delete wire.toJSON;
                delete wire.service_tier;
                return wire;
              },
            }
          : {}),
      }),
    };
    if (encoder === "final encoder") {
      modelRequestBodyState(options).encode = async (payload, finalize) => {
        const wire = { ...((finalize ? finalize(payload) : payload) as Record<string, unknown>) };
        delete wire.service_tier;
        return { body: new TextEncoder().encode(JSON.stringify(wire, null, 2)), stream: true };
      };
    }
    const streamFn =
      route === "simple" ? streamSimpleOpenAIResponses : createOpenAIResponsesTransportStreamFn();
    const result = await (
      await streamFn({ ...model, id: "gpt-6.1-sol" }, { messages: [] }, options)
    ).result();
    const wire = JSON.parse(new TextDecoder().decode(sseState.requestBodies[0]));
    expect(wire).not.toHaveProperty("service_tier");
    expect(result.stopReason).toBe("stop");
    expect(result.usage.cost.total).toBe(12);
  });

  it.each(["managed", "simple"])("observes the raw scale tier on %s", async (route) => {
    sseState.outcomes.push(completedResponse("default"));
    const observed: ResponsesServiceTierObservation[] = [];
    const options = {
      apiKey: "test-key",
      transport: "sse" as const,
      onPayload: (payload: unknown) => ({
        ...(payload as Record<string, unknown>),
        service_tier: "scale",
      }),
    };
    responsesServiceTierObserver.set(options, (value) => observed.push(value));
    const streamFn =
      route === "simple" ? streamSimpleOpenAIResponses : createOpenAIResponsesTransportStreamFn();
    const result = await (await streamFn(model, { messages: [] }, options)).result();
    expect(result.stopReason).toBe("stop");
    expect(observed).toEqual([
      expect.objectContaining({ requestedTier: "scale", responseTier: "default" }),
    ]);
  });

  it.each([
    { route: "managed", ttl: "30m", expectedWrite: 2.5 },
    { route: "managed", ttl: "12h", expectedWrite: 5 },
    { route: "simple", ttl: "30m", expectedWrite: 2.5 },
    { route: "simple", ttl: "12h", expectedWrite: 5 },
  ] as const)(
    "prices $route $ttl cache writes without charging ordinary input twice",
    async ({ route, ttl, expectedWrite }) => {
      sseState.outcomes.push(completedResponse("default", 0, 1_000_000));
      const pricedModel = { ...model, id: "gpt-6.1-sol", cost: { ...model.cost, cacheWrite: 2.5 } };
      const streamFn =
        route === "managed"
          ? createOpenAIResponsesTransportStreamFn()
          : streamSimpleOpenAIResponses;
      const stream = await streamFn(
        pricedModel,
        { messages: [] },
        { apiKey: "test-key", promptCacheTtl: ttl },
      );
      const result = await stream.result();
      expect(result.stopReason).toBe("stop");
      expect(sseState.requests[0]).toHaveProperty("prompt_cache_options.ttl", ttl);
      expect(result.usage.cost.input).toBe(0);
      expect(result.usage.cost.cacheWrite).toBeCloseTo(expectedWrite, 6);
      expect(result.usage.cost.total).toBeCloseTo(10 + expectedWrite, 6);
    },
  );

  it.each([
    { route: "managed", ttl: "12h", extended: 4000, expectedWrite: 0.0275, expectedInput: 1.978 },
    { route: "simple", ttl: "12h", extended: 4000, expectedWrite: 0.0275, expectedInput: 1.978 },
    { route: "managed", ttl: "30m", extended: 4000, expectedWrite: 0.0275, expectedInput: 1.978 },
    { route: "simple", ttl: "30m", extended: 4000, expectedWrite: 0.0275, expectedInput: 1.978 },
    { route: "managed", ttl: "12h", extended: 0, expectedWrite: 0.0075, expectedInput: 1.986 },
    { route: "simple", ttl: "12h", extended: 0, expectedWrite: 0.0075, expectedInput: 1.986 },
  ] as const)(
    "prices reported lifetime buckets on $route despite the $ttl request default: $extended extended tokens",
    async ({ route, ttl, extended, expectedWrite, expectedInput }) => {
      sseState.outcomes.push(
        completedResponse("default", 4000, 3000 + extended, {
          ttl_30m_tokens: 3000,
          ttl_12h_tokens: extended,
        }),
      );
      const pricedModel = {
        ...model,
        id: "gpt-6.1-sol",
        cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
      };
      const streamFn =
        route === "managed"
          ? createOpenAIResponsesTransportStreamFn()
          : streamSimpleOpenAIResponses;
      const stream = await streamFn(
        pricedModel,
        { messages: [] },
        { apiKey: "test-key", promptCacheTtl: ttl },
      );
      const result = await stream.result();
      expect(result.stopReason).toBe("stop");
      expect(result.usage.cacheWrite).toBe(3000 + extended);
      expect(result.usage.cost.cacheWrite).toBeCloseTo(expectedWrite, 10);
      expect(result.usage.cost.input).toBeCloseTo(expectedInput, 10);
      expect(result.usage.cost.cacheRead).toBeCloseTo(0.0004, 10);
      expect(result.usage.cost.total).toBeCloseTo(expectedInput + 10 + 0.0004 + expectedWrite, 10);
    },
  );

  it.each([
    { route: "managed", ticks: 37_756_000, expected: 0.0037756, billed: true },
    { route: "simple", ticks: 37_756_000, expected: 0.0037756, billed: true },
    { route: "managed", ticks: 0, expected: 0, billed: true },
    { route: "simple", ticks: -1, expected: 12, billed: false },
    { route: "managed", ticks: "37756000", expected: 12, billed: false },
  ] as const)(
    "records reported $ticks billed ticks on $route as the total",
    async ({ route, ticks, expected, billed }) => {
      sseState.outcomes.push(completedResponse("default", 0, 0, undefined, ticks));
      const streamFn =
        route === "managed"
          ? createOpenAIResponsesTransportStreamFn()
          : streamSimpleOpenAIResponses;
      const result = await (
        await streamFn(model, { messages: [] }, { apiKey: "test-key", transport: "sse" })
      ).result();
      expect(result.usage.cost.input).toBe(2);
      expect(result.usage.cost.output).toBe(10);
      expect(result.usage.cost.total).toBe(expected);
      expect(result.usage.cost.totalOrigin).toBe(billed ? "provider-billed" : undefined);
    },
  );

  it.each([
    { route: "managed", responseTier: "ultrafast" },
    { route: "simple", responseTier: "default" },
    { route: "simple", responseTier: undefined },
  ])(
    "observes $route terminal tier $responseTier against the final payload",
    async ({ route, responseTier }) => {
      sseState.outcomes.push(completedResponse(responseTier, 640_000));
      const observations: ResponsesServiceTierObservation[] = [];
      const options = {
        apiKey: "test-key",
        transport: "sse" as const,
        serviceTier: "priority" as const,
        onPayload: (payload: unknown) => ({
          ...(payload as Record<string, unknown>),
          service_tier: "ultrafast",
        }),
      };
      responsesServiceTierObserver.set(options, (observation) => observations.push(observation));
      const streamFn =
        route === "managed"
          ? createOpenAIResponsesTransportStreamFn()
          : streamSimpleOpenAIResponses;
      const stream = await streamFn(model, { messages: [], tools: [] }, { ...options });
      expect((await stream.result()).stopReason).toBe("stop");
      expect(sseState.requests[0]?.service_tier).toBe("ultrafast");
      expect(observations).toEqual(
        responseTier === "ultrafast" || responseTier === "default"
          ? [
              {
                requestedTier: "ultrafast",
                responseTier,
                responseId: "resp_priced",
                responseModel: "gpt-5.5",
                inputTokens: 1_000_000,
                cachedTokens: 640_000,
              },
            ]
          : [],
      );
    },
  );
});
