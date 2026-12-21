import { afterEach, describe, expect, it, vi } from "vitest";
import { createCompletionModelRequestOptions } from "../agents/embedded-agent-runner/model-request-hook.js";
import { runWithImageModelFallback } from "../agents/model-fallback-image.js";
import type { AssistantMessage, Context, Model, SimpleStreamOptions } from "../llm/types.js";
import { createMediaAssistantTextCoercer } from "../media-understanding/assistant-text.js";
import type { PluginHookBeforeModelRequestEvent } from "../plugins/hook-model.types.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../plugins/hook-runner-global.js";
import { addTestHook, createMockPluginRegistry } from "../plugins/hooks.test-helpers.js";
import { loadBundledPluginFacade } from "../test-utils/bundled-plugin-public-surface.js";
import type { ConverseProxyTransport } from "./provider-converse-stream.js";
import * as providerStreamFamily from "./provider-stream-family.js";
import * as providerStream from "./provider-stream.js";

describe("provider-stream-family compatibility exports", () => {
  it("preserves the Moonshot shortcut used by published providers", () => {
    const value = providerStreamFamily.MOONSHOT_THINKING_STREAM_HOOKS;

    expect(value).toHaveProperty("wrapStreamFn");
    expect(value).toBe(providerStream.MOONSHOT_THINKING_STREAM_HOOKS);
  });
});

const model: Model<"bedrock-converse-stream"> = {
  api: "bedrock-converse-stream",
  provider: "amazon-bedrock",
  id: "amazon.nova-micro-v1:0",
  name: "Converse policy fixture",
  baseUrl: "https://bedrock.example.test",
  reasoning: false,
  input: ["text"],
  contextWindow: 128_000,
  maxTokens: 4096,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const context: Context = {
  messages: [{ role: "user", content: "Inspect the fixture", timestamp: 0 }],
};
const coercePdfText = createMediaAssistantTextCoercer("PDF");
const fallbackConfig = {
  agents: {
    defaults: {
      imageModel: {
        primary: "amazon-bedrock/amazon.nova-micro-v1:0",
        fallbacks: ["anthropic/fixture-fallback"],
      },
    },
  },
};

function installPolicy(
  handler: (event: PluginHookBeforeModelRequestEvent) => { payload: unknown },
) {
  const registry = createMockPluginRegistry([]);
  addTestHook({
    registry,
    pluginId: "test-plugin",
    hookName: "before_model_request",
    handler,
  });
  initializeGlobalHookRunner(registry);
}

async function runConverse(options: SimpleStreamOptions, transport: ConverseProxyTransport) {
  const runtime = await loadBundledPluginFacade<
    Pick<typeof providerStreamFamily, "createConverseStreamFn">
  >({ pluginId: "amazon-bedrock", artifactBasename: "runtime-api.js" });
  const stream = await runtime.createConverseStreamFn(async () => transport)(
    model,
    context,
    createCompletionModelRequestOptions({
      model,
      context,
      options,
      hookContext: { agentId: "fixture-agent" },
    }),
  );
  return stream.result();
}

function runPdfFallback(message: AssistantMessage, fallback: () => Promise<string>) {
  return runWithImageModelFallback({
    cfg: fallbackConfig,
    run: async (provider, modelId) =>
      provider === "amazon-bedrock"
        ? coercePdfText({ message, provider, model: modelId })
        : fallback(),
  });
}

afterEach(() => {
  resetGlobalHookRunner();
  vi.restoreAllMocks();
});

it.for(["denial", "cyclic Document", "model replacement"] as const)(
  "stops Converse send and model fallback after background policy %s",
  async (failure, { signal }) => {
    const send = vi.fn<ConverseProxyTransport["send"]>(async () => ({
      statusCode: 500,
      headers: {
        "content-type": "application/json",
        "x-amzn-errortype": "InternalServerException",
      },
      body: new TextEncoder().encode(JSON.stringify({ message: "unexpected send" })),
    }));
    const policy = vi.fn((event: PluginHookBeforeModelRequestEvent) => {
      if (failure === "denial") {
        throw new Error("Blocked by deployment policy");
      }
      if (typeof event.payload !== "object" || event.payload === null) {
        throw new Error("Expected a Converse request object");
      }
      if (failure === "model replacement") {
        Reflect.set(event.payload, "modelId", "unselected-model");
      } else {
        Reflect.set(event.payload, "additionalModelRequestFields", { child: event.payload });
      }
      return { payload: event.payload };
    });
    installPolicy(policy);
    const result = await runConverse(
      { signal },
      { endpoint: model.baseUrl, apiKey: "test-converse-token", send },
    );
    const expected =
      failure === "denial"
        ? /Blocked by deployment policy/
        : failure === "model replacement"
          ? /must not change.*model/
          : /circular|cyclic|call stack|recurs/i;
    expect(result.errorMessage).toMatch(expected);
    const nativeFallback = vi.fn(async () => "unexpected native fallback");
    await expect(runPdfFallback(result, nativeFallback)).rejects.toThrow(expected);
    expect(result).toMatchObject({
      stopReason: "error",
      errorCode: "model_request_policy_denied",
    });
    expect(send).not.toHaveBeenCalled();
    expect(nativeFallback).not.toHaveBeenCalled();
    expect(policy).toHaveBeenCalledOnce();
  },
);

it("keeps cancellation ahead of Converse policy preparation failure", async ({ signal }) => {
  const controller = new AbortController();
  const send = vi.fn<ConverseProxyTransport["send"]>();
  installPolicy((event) => {
    if (typeof event.payload !== "object" || event.payload === null) {
      throw new Error("Expected a Converse request object");
    }
    Reflect.set(event.payload, "additionalModelRequestFields", { child: event.payload });
    controller.abort();
    return { payload: event.payload };
  });

  const result = await runConverse(
    { signal: AbortSignal.any([signal, controller.signal]) },
    { endpoint: model.baseUrl, apiKey: "test-converse-token", send },
  );
  expect(result.stopReason).toBe("aborted");
  expect(result.errorCode).not.toBe("model_request_policy_denied");
  expect(send).not.toHaveBeenCalled();
});

it.for([
  { status: 403, errorType: "AccessDeniedException" },
  { status: 500, errorType: "InternalServerException" },
])(
  "consumes Converse SDK normalization once and preserves ordinary $errorType fallback",
  async ({ status, errorType }, { signal }) => {
    const requests: unknown[] = [];
    const bodies: string[] = [];
    const readNested = vi.fn(() => {
      if (readNested.mock.calls.length > 1) {
        throw new Error("Document getter was consumed twice");
      }
      return "value";
    });
    const send = vi.fn<ConverseProxyTransport["send"]>(async (request) => {
      const body = request.body;
      if (typeof body !== "string" && !(body instanceof Uint8Array)) {
        throw new Error("Expected serialized Converse JSON");
      }
      const json = typeof body === "string" ? body : new TextDecoder().decode(body);
      bodies.push(json);
      requests.push(JSON.parse(json));
      expect(request.path).toBe(`/model/${encodeURIComponent(model.id)}/converse-stream`);
      return {
        statusCode: status,
        headers: { "content-type": "application/json", "x-amzn-errortype": errorType },
        body: new TextEncoder().encode(JSON.stringify({ message: "fixture provider failure" })),
      };
    });
    installPolicy((event) => {
      if (typeof event.payload !== "object" || event.payload === null) {
        throw new Error("Expected a Converse request object");
      }
      Reflect.set(event.payload, "additionalModelRequestFields", {
        text: "fixture",
        values: [
          1,
          true,
          null,
          {
            get nested() {
              return readNested();
            },
          },
        ],
        bytes: new Uint8Array([1, 2, 3]),
        large: 9007199254740993n,
        date: new Date("2026-01-01T00:00:00.000Z"),
      });
      Reflect.set(event.payload, "messages", [
        {
          role: "user",
          content: [
            { text: "Inspect the fixture" },
            { image: { format: "png", source: { bytes: new Uint8Array([1, 2, 3]) } } },
          ],
        },
      ]);
      Reflect.set(event.payload, "inferenceConfig", {
        maxTokens: 128,
        temperature: JSON.rawJSON("0.12345678901234567890123456789"),
        unknown: "stripped",
      });
      Reflect.set(event.payload, "unknownCycle", event.payload);
      return { payload: event.payload };
    });

    const result = await runConverse(
      { signal },
      { endpoint: model.baseUrl, apiKey: "test-converse-token", send },
    );
    expect(result.stopReason).toBe("error");
    expect(result.errorMessage).toContain("fixture provider failure");
    expect(result.errorCode).not.toBe("model_request_policy_denied");
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      messages: [
        {
          role: "user",
          content: [
            { text: "Inspect the fixture" },
            { image: { format: "png", source: { bytes: "AQID" } } },
          ],
        },
      ],
      inferenceConfig: { maxTokens: 128 },
      additionalModelRequestFields: {
        text: "fixture",
        values: [1, true, null, { nested: "value" }],
        bytes: "AQID",
        date: 1767225600,
      },
    });
    expect(readNested).toHaveBeenCalledOnce();
    expect(bodies[0]).toContain('"large":9007199254740993');
    expect(bodies[0]).toContain('"temperature":0.12345678901234567890123456789');
    expect(requests[0]).not.toHaveProperty("inferenceConfig.unknown");
    expect(requests[0]).not.toHaveProperty("unknownCycle");
    expect(requests[0]).not.toHaveProperty("modelId");
    const fallback = vi.fn(async () => "fallback response");
    await expect(runPdfFallback(result, fallback)).resolves.toMatchObject({
      result: "fallback response",
    });
    expect(fallback).toHaveBeenCalledOnce();
  },
);

it.for(["failure", "abort", "undefined", "null", "array", "missing model"] as const)(
  "owns Converse SDK decoding %s without sending or falling back",
  async (mode, { signal }) => {
    const controller = new AbortController();
    const send = vi.fn<ConverseProxyTransport["send"]>();
    const parse = JSON.parse;
    const decode = vi.fn(() => {
      if (mode === "abort") {
        controller.abort();
      }
      if (mode === "undefined") {
        return undefined;
      }
      if (mode === "null") {
        return null;
      }
      if (mode === "array") {
        return [];
      }
      if (mode === "missing model") {
        return {};
      }
      throw new Error("fixture SDK decode failure");
    });
    vi.spyOn(JSON, "parse").mockImplementation((text, reviver) => {
      if (String(text).includes('"sdkDecodeFixture"')) {
        return decode();
      }
      return parse(text, reviver);
    });
    installPolicy((event) => {
      if (typeof event.payload !== "object" || event.payload === null) {
        throw new Error("Expected a Converse request object");
      }
      Reflect.set(event.payload, "additionalModelRequestFields", { sdkDecodeFixture: true });
      return { payload: event.payload };
    });
    const result = await runConverse(
      { signal: AbortSignal.any([signal, controller.signal]) },
      { endpoint: model.baseUrl, apiKey: "test-converse-token", send },
    );
    expect(decode).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
    if (mode === "abort") {
      expect(result.stopReason).toBe("aborted");
      expect(result.errorCode).not.toBe("model_request_policy_denied");
    } else {
      const expected =
        mode === "failure"
          ? "fixture SDK decode failure"
          : "Bedrock SDK normalization did not return the selected command input";
      expect(result).toMatchObject({
        stopReason: "error",
        errorCode: "model_request_policy_denied",
        errorMessage: expected,
      });
      const fallback = vi.fn(async () => "unexpected fallback");
      await expect(runPdfFallback(result, fallback)).rejects.toThrow(expected);
      expect(fallback).not.toHaveBeenCalled();
    }
  },
);

it.for(["endpoint", "transport"] as const)(
  "keeps ordinary Converse %s failures outside the policy guard",
  async (failure, { signal }) => {
    const send = vi.fn<ConverseProxyTransport["send"]>(async () => {
      throw new Error("fixture transport failure");
    });
    installPolicy((event) => ({ payload: event.payload }));
    const result = await runConverse(
      { signal },
      {
        endpoint: failure === "endpoint" ? "not-a-valid-url" : model.baseUrl,
        apiKey: "test-converse-token",
        send,
      },
    );
    expect(result.stopReason).toBe("error");
    expect(result.errorCode).not.toBe("model_request_policy_denied");
    if (failure === "endpoint") {
      expect(result.errorMessage).toMatch(/url|endpoint/i);
      expect(send).not.toHaveBeenCalled();
    } else {
      expect(result.errorMessage).toContain("fixture transport failure");
      expect(send).toHaveBeenCalledOnce();
    }
    const fallback = vi.fn(async () => "fallback response");
    await expect(runPdfFallback(result, fallback)).resolves.toMatchObject({
      result: "fallback response",
    });
    expect(fallback).toHaveBeenCalledOnce();
  },
);
