import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { createOpenAIResponsesTransportStreamFn } from "@openclaw/ai/transports";
import { streamSimple, type Model } from "openclaw/plugin-sdk/llm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  needsUsageCostEstimate,
  parseUsageCostTranscriptRecord,
} from "../../src/infra/session-cost-usage-pricing.js";
import { reserveTestPortListener } from "../../src/test-utils/port-claims.js";
import { buildXaiProvider } from "./provider-catalog.js";
import { wrapXaiProviderStream } from "./stream.js";

// Exercise the API-key catalog default, provider wrapper, real SDK/HTTP SSE,
// and downstream transcript usage reader. No provider calls or real credentials.
const catalog = buildXaiProvider();
assert(catalog.api);
const definition = catalog.models.find(({ id }) => id === "grok-4.7");
assert(definition?.contextWindow && definition.maxTokens);
const model: Model = {
  ...definition,
  provider: "xai",
  api: catalog.api,
  baseUrl: catalog.baseUrl,
  input: definition.input.filter((input) => input === "text" || input === "image"),
  contextWindow: definition.contextWindow,
  maxTokens: definition.maxTokens,
};
const tokens = {
  input_tokens: 1000,
  input_tokens_details: { cached_tokens: 200 },
  output_tokens: 100,
  total_tokens: 1100,
};
const expectedTokens = {
  input: 800,
  output: 100,
  cacheRead: 200,
  cacheWrite: 0,
  totalTokens: 1100,
};

describe("xAI Responses reported cost", () => {
  const requests: Array<{ path: string | undefined; headers: IncomingHttpHeaders; body: unknown }> =
    [];
  let reportedUsage: Record<string, unknown>;
  let status = "completed";
  let serviceTier = "default";
  let fixture: Awaited<ReturnType<typeof reserveTestPortListener>>;

  beforeAll(async () => {
    fixture = await reserveTestPortListener({
      offsets: [0],
      createListener: () =>
        createServer((request, response) => {
          let body = "";
          request.setEncoding("utf8");
          request.on("data", (chunk: string) => {
            body += chunk;
          });
          request.on("end", () => {
            requests.push({ path: request.url, headers: request.headers, body: JSON.parse(body) });
            response.writeHead(200, { "content-type": "text/event-stream", connection: "close" });
            response.end(
              `data: ${JSON.stringify({
                type: `response.${status}`,
                response: {
                  id: "resp_xai_cost",
                  model: model.id,
                  status,
                  service_tier: serviceTier,
                  ...(status === "incomplete"
                    ? { incomplete_details: { reason: "max_output_tokens" } }
                    : {}),
                  ...(status === "failed"
                    ? { error: { code: "server_error", message: "fixture failure" } }
                    : {}),
                  output: [
                    {
                      id: "msg_xai_cost",
                      type: "message",
                      role: "assistant",
                      status: "completed",
                      content: [{ type: "output_text", text: "fixture response", annotations: [] }],
                    },
                  ],
                  usage: reportedUsage,
                },
              })}\n\n`,
            );
          });
        }),
    });
  });

  afterAll(async () => {
    try {
      await fixture?.releaseListener();
    } finally {
      await fixture?.claim.release();
    }
  });

  async function sample(
    transport: "simple" | "managed",
    usage: Record<string, unknown>,
    selected = model,
    terminalStatus = "completed",
    tier = "default",
  ) {
    reportedUsage = usage;
    status = terminalStatus;
    serviceTier = tier;
    requests.length = 0;
    const baseStreamFn =
      transport === "simple" ? streamSimple : createOpenAIResponsesTransportStreamFn();
    const streamFn =
      selected.provider === "xai"
        ? wrapXaiProviderStream({
            provider: selected.provider,
            modelId: selected.id,
            streamFn: baseStreamFn,
          })
        : baseStreamFn;
    assert(streamFn);
    const result = await (
      await streamFn(
        // Only the endpoint is configured locally; keep default Responses selection and fetch guards.
        { ...selected, baseUrl: `http://127.0.0.1:${fixture.claim.port}/v1` },
        { messages: [{ role: "user", content: "Say fixture response.", timestamp: 1 }] },
        { apiKey: "dummy-xai-cost-fixture", transport: "sse" },
      )
    ).result();
    expect(requests, result.errorMessage).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      path: "/v1/responses",
      headers: { authorization: "Bearer dummy-xai-cost-fixture" },
      body: { model: selected.id, stream: true },
    });
    expect(requests[0]?.headers["x-xai-token-auth"]).toBeUndefined();
    expect(result.api).toBe("openai-responses");
    expect(result.stopReason).toBe(
      terminalStatus === "failed" ? "error" : terminalStatus === "incomplete" ? "length" : "stop",
    );
    // Exercise transcript serialization, not an in-memory clone of the usage object.
    const transcriptLine = JSON.stringify({ message: result });
    const record = parseUsageCostTranscriptRecord(JSON.parse(transcriptLine));
    assert(record);
    expect(record.provider).toBe(selected.provider);
    expect(record.model).toBe(selected.id);
    return { result, record };
  }

  describe.each(["simple", "managed"] as const)("%s entry", (transport) => {
    it.each([37_756_000, 0])("records %s ticks instead of the catalog estimate", async (ticks) => {
      const { result, record } = await sample(transport, { ...tokens, cost_in_usd_ticks: ticks });
      expect(result.usage).toMatchObject(expectedTokens);
      // Identical tokens price at $0.0023; xAI's actual bill is $0.0037756 or zero.
      expect(result.usage.cost).toEqual({
        input: 0.0016,
        output: 0.0006,
        cacheRead: 0.0001,
        cacheWrite: 0,
        total: ticks === 0 ? 0 : 0.0037756,
        totalOrigin: "provider-billed",
      });
      expect(record.costTotal).toBe(ticks === 0 ? 0 : 0.0037756);
      expect(record.costBreakdown?.totalOrigin).toBe("provider-billed");
      expect(needsUsageCostEstimate(record)).toBe(false);
    });

    it.each([undefined, null, "37756000", -1, "invalid", {}])(
      "retains estimates for missing/invalid ticks: %s",
      async (ticks) => {
        const { result, record } = await sample(transport, { ...tokens, cost_in_usd_ticks: ticks });
        expect(result.usage).toMatchObject(expectedTokens);
        expect(result.usage.cost.total).toBeCloseTo(0.0023, 10);
        expect(result.usage.cost.totalOrigin).toBeUndefined();
        expect(record.costTotal).toBeCloseTo(0.0023, 10);
        expect(record.costBreakdown?.totalOrigin).toBeUndefined();
      },
    );

    it.each(["incomplete", "failed"])(
      "retains billed cost on %s terminal responses",
      async (terminal) => {
        const { record } = await sample(
          transport,
          { ...tokens, cost_in_usd_ticks: 37_756_000 },
          model,
          terminal,
        );
        expect(record.costTotal).toBe(0.0037756);
        expect(record.costBreakdown?.totalOrigin).toBe("provider-billed");
      },
    );

    it.each(["xai", "openai"])(
      "preserves cache/tier estimates and scopes the bill to %s",
      async (provider) => {
        const selected: Model = {
          ...model,
          provider,
          baseUrl: provider === "xai" ? model.baseUrl : "https://api.openai.com/v1",
          cost: {
            input: 1,
            output: 1,
            cacheRead: 1,
            cacheWrite: 1,
            tieredPricing: [{ range: [1000], input: 2, output: 6, cacheRead: 0.5, cacheWrite: 3 }],
          },
        };
        const { result, record } = await sample(
          transport,
          {
            ...tokens,
            cost_in_usd_ticks: 37_756_000,
            input_tokens_details: {
              cached_tokens: 200,
              cache_write_tokens: 100,
              cache_write_tokens_details: { ttl_30m_tokens: 40, ttl_12h_tokens: 60 },
            },
          },
          selected,
          "completed",
          "priority",
        );
        expect(result.usage).toMatchObject({ ...expectedTokens, input: 700, cacheWrite: 100 });
        expect(result.usage.cost.input).toBeCloseTo(0.0028, 10);
        expect(result.usage.cost.output).toBeCloseTo(0.0012, 10);
        expect(result.usage.cost.cacheRead).toBeCloseTo(0.0002, 10);
        expect(result.usage.cost.cacheWrite).toBeCloseTo(0.00096, 10);
        expect(record.costTotal).toBeCloseTo(provider === "xai" ? 0.0037756 : 0.00516, 10);
        expect(record.costBreakdown?.totalOrigin).toBe(
          provider === "xai" ? "provider-billed" : undefined,
        );
      },
    );
  });
});
