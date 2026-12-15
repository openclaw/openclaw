import { getAiTransportHost } from "@openclaw/ai";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createAnthropicResponse } from "../../../packages/ai/src/provider-transport-parity.test-support.js";
import { createAnthropicMessagesTransportStreamFn } from "../../../packages/ai/src/transports/anthropic-transport-stream.js";
import { createOpenAIResponsesTransportStreamFn } from "../../../packages/ai/src/transports/openai-responses-client.js";
import { sseResponse } from "../../../packages/ai/src/transports/openai-responses-prompt-observer.test-support.js";
import { completedResponse } from "../../../packages/ai/src/transports/openai-stream-cases.test-support.js";
import type { AssistantMessageEvent, Model } from "../../llm/types.js";
import { createAssistantMessageEventStream } from "../../llm/utils/event-stream.js";
import {
  createCapturedPluginRegistration,
  requireRegisteredProvider,
} from "../../plugin-sdk/plugin-test-runtime.js";
import { attachModelProviderRuntimePluginHandle } from "../../plugins/provider-hook-runtime.js";
import type { OpenClawPluginDefinition, ProviderPlugin } from "../../plugins/types.js";
import type { SpeedFallback } from "../../shared/speed-fallback.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import type { StreamFn } from "../runtime/index.js";
import { makeAgentAssistantMessage } from "../test-helpers/agent-message-fixtures.js";
import { makeProviderModelFixture } from "../test-helpers/provider-model-fixture.js";
import { applyExtraParamsToAgent } from "./extra-params.js";
import "../ai-transport-runtime-host.js";

const providers = new Map<string, ProviderPlugin>();
const registrations: ReturnType<typeof createCapturedPluginRegistration>[] = [];

beforeAll(async () => {
  for (const id of ["openai", "clawrouter", "google", "anthropic", "amazon-bedrock"]) {
    const module = await loadBundledPluginFacade<{ default: OpenClawPluginDefinition }>({
      pluginId: id,
      artifactBasename: "index.ts",
    });
    const captured = createCapturedPluginRegistration({ id, name: id, source: "test", config: {} });
    registrations.push(captured);
    module.default.register?.(captured.api);
    providers.set(id, requireRegisteredProvider(captured.providers, id));
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

afterAll(async () => {
  for (const captured of registrations) {
    for (const lifecycle of captured.runtimeLifecycles) {
      await lifecycle.cleanup?.({ reason: "disable" });
    }
  }
});

function model(provider: string, tiers?: string[]): Model {
  return makeProviderModelFixture({
    provider,
    id: provider === "anthropic" ? "claude-opus-5" : "speed-fixture",
    api:
      provider === "openai" || provider === "clawrouter"
        ? "openai-responses"
        : provider === "google"
          ? "google-interactions"
          : provider === "amazon-bedrock"
            ? "bedrock-converse-stream"
            : "anthropic-messages",
    baseUrl:
      provider === "clawrouter"
        ? "https://clawrouter.openclaw.ai/v1"
        : provider === "openai"
          ? "https://api.openai.com/v1"
          : provider === "google"
            ? "https://generativelanguage.googleapis.com/v1beta"
            : provider === "amazon-bedrock"
              ? "https://bedrock-runtime.us-east-1.amazonaws.com"
              : "https://api.anthropic.com",
    ...(tiers ? { compat: { supportedServiceTiers: tiers } } : {}),
    ...(provider === "clawrouter"
      ? {
          params: {
            clawrouterRoute: {
              api: "openai-responses",
              baseUrl: "https://clawrouter.openclaw.ai/v1",
              serviceTiers: tiers,
            },
          },
        }
      : {}),
  });
}

async function run(params: {
  model: Model;
  mode?: boolean | "ultrafast" | (() => boolean | "ultrafast");
  failures?: string[];
  partial?: boolean;
  inheritedTier?: string;
  thrownError?: Error;
  billed?: boolean;
  startupUsage?: boolean;
  plugin?: ProviderPlugin;
  signal?: AbortSignal;
}) {
  const provider = params.plugin ?? providers.get(params.model.provider);
  if (!provider) {
    throw new Error("Missing registered fixture provider");
  }
  const requests: Record<string, unknown>[] = [];
  const notices: SpeedFallback[] = [];
  const failures = [...(params.failures ?? [])];
  const base: StreamFn = async (requestModel, _context, options) => {
    const payload: Record<string, unknown> = { model: requestModel.id };
    const replacement = await options?.onPayload?.(payload, requestModel);
    requests.push((replacement ?? payload) as Record<string, unknown>);
    if (params.thrownError) {
      throw params.thrownError;
    }
    const stream = createAssistantMessageEventStream();
    const message = makeAgentAssistantMessage({
      api: requestModel.api,
      provider: requestModel.provider,
      model: requestModel.id,
      content: [],
    });
    if (params.billed) {
      message.usage = { ...message.usage, input: 1, totalTokens: 1 };
    }
    stream.push({
      type: "start",
      partial: params.startupUsage
        ? { ...message, usage: { ...message.usage, input: 1, totalTokens: 1 } }
        : message,
    });
    if (params.partial) {
      stream.push({ type: "text_delta", contentIndex: 0, delta: "Already paid output" });
    }
    const failure = failures.shift();
    if (failure) {
      stream.push({
        type: "error",
        reason: "error",
        error: { ...message, stopReason: "error", errorMessage: failure },
      });
    } else {
      stream.push({
        type: "done",
        reason: "stop",
        message: { ...message, content: [{ type: "text", text: "Fixture reply" }] },
      });
    }
    return stream;
  };
  const agent = { streamFn: base };
  const prepared = attachModelProviderRuntimePluginHandle(params.model, {
    provider: params.model.provider,
    modelId: params.model.id,
    plugin: provider,
  });
  const extraParams = {
    ...(params.mode === undefined ? {} : { fastMode: params.mode }),
    ...(params.inheritedTier ? { serviceTier: params.inheritedTier } : {}),
  };
  applyExtraParamsToAgent(
    agent,
    undefined,
    prepared.provider,
    prepared.id,
    extraParams,
    undefined,
    undefined,
    undefined,
    prepared,
    undefined,
    undefined,
    {
      auth: { mode: "api_key" },
      onSpeedFallback: (notice) => {
        notices.push(notice);
      },
    },
  );
  const stream = await agent.streamFn(prepared, { messages: [] }, { signal: params.signal });
  const events: AssistantMessageEvent[] = [];
  for await (const event of stream) {
    events.push(event);
  }
  return { requests, notices, events, message: await stream.result() };
}

describe("provider-agnostic speed fallback through registered stream policy", () => {
  it.each([
    ["ultrafast", ["default", "priority"], "priority", "fast"],
    ["ultrafast", ["default"], "default", "standard"],
    [true, ["default"], "default", "standard"],
    [true, ["default", "ultrafast"], "default", "standard"],
  ] as const)(
    "resolves %s against %j without a rejected request",
    async (mode, tiers, wireTier, selected) => {
      const result = await run({ model: model("openai", [...tiers]), mode });
      expect(result.requests).toHaveLength(1);
      expect(result.requests[0]?.service_tier).toBe(wireTier);
      expect(result.notices).toEqual([expect.objectContaining({ selected })]);
      expect(result.message.content).toEqual([{ type: "text", text: "Fixture reply" }]);
    },
  );

  it.each(["openai", "google"])("retries only the next available speed on %s", async (provider) => {
    const result = await run({
      model: model(provider),
      mode: provider === "openai" ? "ultrafast" : true,
      failures:
        provider === "openai"
          ? [
              "400 Ultrafast is not available for this model",
              "400 service_tier priority is unsupported",
            ]
          : ["400 service_tier priority is unsupported"],
    });
    expect(result.requests.map((request) => request.service_tier)).toEqual(
      provider === "openai" ? ["ultrafast", "priority", undefined] : ["priority", undefined],
    );
    expect(result.notices).toEqual([expect.objectContaining({ provider, selected: "standard" })]);
    expect(result.events.map((event) => event.type)).toEqual(["start", "done"]);
    expect(result.message.errorMessage).toBeUndefined();
  });

  it("lowers Google Ultrafast to Fast before the request", async () => {
    const result = await run({ model: model("google"), mode: "ultrafast" });
    expect(result.requests.map((request) => request.service_tier)).toEqual(["priority"]);
    expect(result.notices).toEqual([
      expect.objectContaining({ requested: "ultrafast", selected: "fast" }),
    ]);
  });

  it("keeps unknown OpenAI Ultrafast support unknown", async () => {
    const result = await run({ model: model("openai"), mode: "ultrafast" });
    expect(result.requests.map((request) => request.service_tier)).toEqual(["ultrafast"]);
    expect(result.notices).toEqual([]);
  });

  it("honors declared ChatGPT route tiers before sending a request", async () => {
    const result = await run({
      model: {
        ...model("openai", ["default"]),
        api: "openai-chatgpt-responses",
        baseUrl: "https://chatgpt.com/backend-api/codex",
      },
      mode: "ultrafast",
    });
    expect(result.requests.map((request) => request.service_tier)).toEqual([undefined]);
    expect(result.notices).toEqual([expect.objectContaining({ selected: "standard" })]);
  });

  it.each([
    "429 service_tier priority unavailable because of rate limit",
    "503 service_tier priority is not available",
    "400 invalid tool schema",
    "401 authentication is required",
    "400 model not available. Requested speed: fast",
    "400 priority quota is not available",
    "400 unsupported response format for priority requests",
  ])("does not retry unrelated rejection: %s", async (failure) => {
    const result = await run({ model: model("openai"), mode: true, failures: [failure] });
    expect(result.requests).toHaveLength(1);
    expect(result.message.errorMessage).toBe(failure);
    expect(result.notices).toEqual([]);
  });

  it("preserves the exact Standard error after exhausting all speeds", async () => {
    const failure = "400 service_tier default is unsupported for this account";
    const result = await run({
      model: model("openai"),
      mode: "ultrafast",
      failures: [
        "400 Ultrafast is unsupported",
        "400 service_tier priority is unsupported",
        failure,
      ],
    });
    expect(result.requests).toHaveLength(3);
    expect(result.message.errorMessage).toBe(failure);
    expect(result.notices).toEqual([
      expect.objectContaining({ requested: "ultrafast", selected: "standard" }),
    ]);
  });

  it("never buys another request after any output", async () => {
    const result = await run({
      model: model("openai"),
      mode: true,
      failures: ["400 service_tier priority is unsupported"],
      partial: true,
    });
    expect(result.requests).toHaveLength(1);
    expect(result.events.map((event) => event.type)).toEqual(["start", "text_delta", "error"]);
  });

  it("never buys another request after recorded usage without output", async () => {
    const result = await run({
      model: model("openai"),
      mode: true,
      failures: ["400 service_tier priority is unsupported"],
      billed: true,
    });
    expect(result.requests).toHaveLength(1);
    expect(result.message.usage.input).toBe(1);
  });

  it("never replays a request whose startup event already recorded usage", async () => {
    const result = await run({
      model: model("openai"),
      mode: true,
      failures: ["400 service_tier priority is unsupported"],
      startupUsage: true,
    });
    expect(result.requests).toHaveLength(1);
    expect(result.events.map((event) => event.type)).toEqual(["start", "error"]);
    expect(result.message.errorMessage).toBe("400 service_tier priority is unsupported");
  });

  it("preserves typed local errors instead of creating an unclassified silent retry", async () => {
    const error = Object.assign(new Error("Invalid request parameter"), {
      code: "invalid_request_error",
    });
    const result = await run({ model: model("openai"), mode: true, thrownError: error });
    expect(result.requests).toHaveLength(1);
    expect(result.message).toMatchObject({
      errorCode: "invalid_request_error",
      errorMessage: error.message,
    });
  });

  it("does not send a request after cancellation", async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await run({ model: model("openai"), mode: true, signal: controller.signal });
    expect(result.requests).toHaveLength(0);
    expect(result.message.stopReason).toBe("aborted");
  });

  it("retains explicit provider tiers when no speed is selected", async () => {
    const result = await run({
      model: model("openai"),
      inheritedTier: "flex",
      failures: ["400 service_tier flex is unsupported"],
    });
    expect(result.requests.map((request) => request.service_tier)).toEqual(["flex"]);
    expect(result.notices).toEqual([]);
  });

  it("does not retry existing wrapper-only plugins that never opted into speed control", async () => {
    const result = await run({
      model: model("openai"),
      mode: true,
      plugin: { id: "openai", wrapStreamFn: (ctx) => ctx.streamFn },
      failures: ["400 service_tier priority is unsupported"],
    });
    expect(result.requests).toHaveLength(1);
    expect(result.notices).toEqual([]);
    expect(result.message.errorMessage).toBe("400 service_tier priority is unsupported");
  });

  it.each([
    ["openai", true],
    ["clawrouter", true],
    ["openai", false],
    ["clawrouter", false],
  ] as const)(
    "reports a downgrade owned by the actual %s Responses HTTP transport (Standard succeeds=%s)",
    async (provider, standardSucceeds) => {
      const requests: Record<string, unknown>[] = [];
      const fixture = vi.fn<typeof fetch>(async (input, init) => {
        const request = new Request(input, init);
        const body = (await request.json()) as Record<string, unknown>;
        requests.push(body);
        if (body.service_tier !== "default" || !standardSucceeds) {
          return Response.json(
            {
              error: {
                type: "invalid_request_error",
                code: "service_tier_not_allowed",
                param: "service_tier",
                message: "This service tier is not allowed",
              },
            },
            { status: 400 },
          );
        }
        return sseResponse([completedResponse("resp_speed", [], { service_tier: "default" })]);
      });
      vi.stubGlobal("fetch", fixture);
      vi.spyOn(getAiTransportHost(), "buildModelFetch").mockReturnValue(fixture);
      const selected = model(provider, ["ultrafast", "priority", "default"]);
      const registered = providers.get(provider);
      if (!registered) {
        throw new Error("Missing registered Responses provider");
      }
      const wrapper = vi.spyOn(registered, "wrapStreamFn");
      const prepared = attachModelProviderRuntimePluginHandle(selected, {
        provider,
        modelId: selected.id,
        plugin: providers.get(provider),
      });
      const agent = { streamFn: createOpenAIResponsesTransportStreamFn() };
      const onSpeedFallback = vi.fn();
      applyExtraParamsToAgent(
        agent,
        {},
        provider,
        selected.id,
        { fastMode: "ultrafast" },
        undefined,
        undefined,
        undefined,
        prepared,
        undefined,
        undefined,
        { auth: { mode: "api_key" }, onSpeedFallback },
      );
      const stream = await agent.streamFn(
        prepared,
        { messages: [{ role: "user", content: "Hi", timestamp: 0 }] },
        { apiKey: "fixture", transport: "sse", maxTokens: 128 },
      );
      expect((await stream.result()).stopReason).toBe(standardSucceeds ? "stop" : "error");
      expect(requests.map((request) => request.service_tier)).toEqual([
        "ultrafast",
        "priority",
        "default",
      ]);
      expect(wrapper).toHaveBeenLastCalledWith(
        expect.objectContaining({ onSpeedFallback: expect.any(Function) }),
      );
      expect(onSpeedFallback).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ requested: "ultrafast", selected: "standard" }),
      );
    },
  );

  it("preserves Google tier precedence without retrying the same raw tier", async () => {
    const result = await run({
      model: model("google"),
      mode: "ultrafast",
      inheritedTier: "flex",
      failures: ["400 service_tier flex is unsupported"],
    });
    expect(result.requests.map((request) => request.service_tier)).toEqual(["flex"]);
    expect(result.notices).toEqual([]);
  });

  it("uses Bedrock priority, then Standard when its route rejects priority", async () => {
    const result = await run({
      model: model("amazon-bedrock"),
      mode: "ultrafast",
      failures: ["400 serviceTier priority is not supported"],
    });
    expect(result.requests.map((request) => request.serviceTier)).toEqual([
      { type: "priority" },
      { type: "default" },
    ]);
    expect(result.notices).toEqual([
      expect.objectContaining({ requested: "ultrafast", selected: "standard" }),
    ]);
  });

  it("skips Bedrock priority on a known Standard-only model", async () => {
    const result = await run({
      model: { ...model("amazon-bedrock"), id: "global.anthropic.claude-opus-5" },
      mode: "ultrafast",
    });
    expect(result.requests.map((request) => request.serviceTier)).toEqual([{ type: "default" }]);
    expect(result.notices).toEqual([expect.objectContaining({ selected: "standard" })]);
  });

  it("reports a real Anthropic HTTP speed rejection without a third request", async () => {
    const requests: Record<string, unknown>[] = [];
    const fixture = vi.fn<typeof fetch>(async (input, init) => {
      const request = new Request(input, init);
      const body = (await request.json()) as Record<string, unknown>;
      requests.push(body);
      if (body.speed === "fast") {
        return Response.json(
          {
            type: "error",
            error: {
              type: "invalid_request_error",
              message: "This model does not support the `speed` parameter",
            },
          },
          { status: 400 },
        );
      }
      return createAnthropicResponse([
        {
          type: "message_start",
          message: {
            id: "msg_speed",
            model: "claude-opus-5",
            usage: { input_tokens: 2, output_tokens: 0 },
          },
        },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "Fixture reply" },
        },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
        { type: "message_stop" },
      ]);
    });
    vi.stubGlobal("fetch", fixture);
    vi.spyOn(getAiTransportHost(), "buildModelFetch").mockReturnValue(fixture);
    const selected = model("anthropic");
    const prepared = attachModelProviderRuntimePluginHandle(selected, {
      provider: selected.provider,
      modelId: selected.id,
      plugin: providers.get(selected.provider),
    });
    const agent = { streamFn: createAnthropicMessagesTransportStreamFn() };
    const notice = vi.fn();
    applyExtraParamsToAgent(
      agent,
      {},
      selected.provider,
      selected.id,
      { fastMode: "ultrafast" },
      undefined,
      undefined,
      undefined,
      prepared,
      undefined,
      undefined,
      { auth: { mode: "api_key" }, onSpeedFallback: notice },
    );
    const stream = await agent.streamFn(
      prepared,
      { messages: [{ role: "user", content: "Hi", timestamp: 0 }] },
      {
        apiKey: ["fixture", "speed", "transport"].join("-"),
        maxTokens: 128,
        cacheRetention: "none",
      },
    );
    expect(await stream.result()).toMatchObject({
      content: [{ type: "text", text: "Fixture reply" }],
      stopReason: "stop",
    });
    expect(requests.map((request) => request.speed)).toEqual(["fast", undefined]);
    expect(notice).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ requested: "ultrafast", selected: "standard" }),
    );
  });
});
