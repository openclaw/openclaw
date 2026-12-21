import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { Type } from "typebox";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import { configureAiTransportHost, getAiTransportHost } from "../host.js";
import { modelRequestBodyState } from "../transports/model-request-body.js";
import { streamMistral } from "./mistral.js";
import { makeProviderModel } from "./provider-model.test-support.js";
import { publishRuntimeToolInputSchema } from "./tool-schema-json-projection.js";

const sse = (data = "") =>
  new Response(`${data}data: [DONE]\n\n`, {
    headers: { "content-type": "text/event-stream" },
  });
const model = makeProviderModel("mistral-conversations", "mistral", "mistral-test", {
  baseUrl: "https://mistral.invalid",
});
let host: ReturnType<typeof getAiTransportHost>;
beforeEach(() => {
  host = getAiTransportHost();
});
afterEach(() => {
  vi.restoreAllMocks();
  configureAiTransportHost(host);
});
function captureRequest(response = sse()) {
  const requests: Request[] = [];
  configureAiTransportHost({
    ...host,
    buildModelFetch: () => async (input, init) => {
      requests.push(new Request(input, init));
      return response;
    },
  });
  return requests;
}

describe("Mistral HTTPClient contract", () => {
  it.each([
    ["absent", {}, 0, "unavailable"],
    ["zero", { cached_tokens: 0 }, 0, "available"],
    ["positive", { cached_tokens: 25 }, 25, "available"],
    [
      "nested zero",
      { cached_tokens: 25, prompt_tokens_details: { cached_tokens: 0 } },
      0,
      "available",
    ],
    ["invalid", { cached_tokens: "25" }, 0, "unavailable"],
    ["negative", { cached_tokens: -1 }, 0, "unavailable"],
    ["overflow", { cached_tokens: 110 }, 100, "unavailable"],
  ] as const)("accounts for %s cache reads through the SDK", async (_name, fields, read, state) => {
    const chunk = (usage: Record<string, unknown>, done: boolean) =>
      `data: ${JSON.stringify({
        id: "response-cache",
        model: model.id,
        choices: [{ index: 0, delta: { content: "ok" }, finish_reason: done ? "stop" : null }],
        usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, ...usage },
      })}\n\n`;
    const requests = captureRequest(sse(chunk({ cached_tokens: 10 }, false) + chunk(fields, true)));
    const output = await streamMistral(
      model,
      { messages: [{ role: "user", content: "hello", timestamp: 0 }] },
      { apiKey: "fixture-key" },
    ).result();
    expect(requests).toHaveLength(1);
    expect(output.stopReason).toBe("stop");
    expect(output.usage).toMatchObject({
      input: 100 - read,
      output: 10,
      totalTokens: 110,
      cacheRead: read,
      cacheWrite: 0,
      cacheTelemetry: { state },
      usageReport: { state: "available" },
    });
  });

  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ])("isolates SDK schemas (published=%s, payload hook=%s)", async (published, hook) => {
    const source = Object.freeze(
      Type.Object({
        value: Object.freeze(Type.Optional(Type.String())),
        ["__proto__"]: Object.freeze(Type.String()),
      }),
    );
    Object.freeze(source.properties);
    const parameters = published ? publishRuntimeToolInputSchema(source).schema : source;
    assert(isRecord(parameters));
    const clone = vi.spyOn(globalThis, "structuredClone");
    const onResponse = vi.fn();
    const requests = captureRequest(
      sse(
        `data: ${JSON.stringify({
          id: "response-fixture",
          model: model.id,
          choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }],
        })}\n\n`,
      ),
    );
    const output = await streamMistral(
      model,
      {
        messages: [{ role: "user", content: "hello", timestamp: 0 }],
        tools: [{ name: "read", description: "Read a value", parameters }],
      },
      {
        apiKey: "fixture-key",
        onResponse,
        onPayload: hook
          ? (payload) => {
              type Schema = { properties: { value: { type: string; description?: string } } };
              const request = payload as { tools: [{ function: { parameters: Schema } }] };
              request.tools[0].function.parameters.properties.value.description =
                "Hook description";
            }
          : undefined,
      },
    ).result();
    expect(output).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "ok" }] });
    expect(onResponse).toHaveBeenCalledWith(
      expect.objectContaining({ status: 200 }),
      expect.objectContaining({ provider: "mistral" }),
    );
    expect(await requests[0]?.json()).toHaveProperty("tools.0.function.parameters", {
      type: "object",
      properties: {
        value: { type: "string", ...(hook ? { description: "Hook description" } : {}) },
        ["__proto__"]: { type: "string" },
      },
      required: ["__proto__"],
    });
    expect(parameters).not.toHaveProperty("properties.value.description");
    expect(clone.mock.calls.filter(([value]) => value === parameters)).toHaveLength(
      published && !hook ? 0 : 1,
    );
  });

  it.each([false, true])(
    "preserves SDK DTO transforms without a background guard (foreground policy=%s)",
    async (foregroundPolicy) => {
      const requests = captureRequest(
        sse(
          `data: ${JSON.stringify({
            id: "dto-response",
            model: model.id,
            choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }],
          })}\n\n`,
        ),
      );
      const serialize = vi.fn(() => ({ bytes: new Uint8Array([1, 2, 3]) }));
      const options: NonNullable<Parameters<typeof streamMistral>[2]> = {
        apiKey: "fixture-key",
        maxTokens: 7,
        headers: { "x-retained": "fixture" },
        onPayload: vi.fn((payload) => {
          assert(isRecord(payload));
          expect(payload).toHaveProperty("maxTokens", 7);
          expect(payload).not.toHaveProperty("max_tokens");
          return { ...payload, maxTokens: 17, metadata: { toJSON: serialize } };
        }),
      };
      const encode = vi.fn(async () => {
        throw new Error("foreground DTO must remain SDK-encoded");
      });
      if (foregroundPolicy) {
        const state = modelRequestBodyState(options);
        state.hasFinalPolicy = true;
        state.encode = encode;
      }
      const result = await streamMistral(model, { messages: [] }, options).result();
      expect(result).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "ok" }] });
      expect(options.onPayload).toHaveBeenCalledOnce();
      expect(encode).not.toHaveBeenCalled();
      expect(serialize).toHaveBeenCalledOnce();
      expect(requests).toHaveLength(1);
      expect(requests[0]?.method).toBe("POST");
      expect(requests[0]?.url).toBe("https://mistral.invalid/v1/chat/completions");
      expect(requests[0]?.headers.get("x-retained")).toBe("fixture");
      expect(await requests[0]?.json()).toMatchObject({
        max_tokens: 17,
        metadata: { bytes: "AQID" },
      });
    },
  );

  it("omits a deleted model header from the outbound request", async () => {
    const headerModel = {
      ...model,
      headers: { "X-Model-Header": "original", "x-retained": "retained" },
    };
    const requests = captureRequest();
    await streamMistral(
      headerModel,
      { messages: [] },
      {
        apiKey: "fixture-key",
        headers: { "x-model-header": null },
      },
    ).result();
    expect(requests[0]?.headers.has("x-model-header")).toBe(false);
    expect(requests[0]?.headers.get("x-retained")).toBe("retained");
    expect(headerModel.headers["X-Model-Header"]).toBe("original");
  });
});
