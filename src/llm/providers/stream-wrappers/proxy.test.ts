// Proxy stream wrapper tests cover wrapper selection and provider passthrough.
import { createAiTransportHost, runWithAiTransportHost } from "@openclaw/ai";
import { buildOpenAICompletionsParams } from "@openclaw/ai/transports";
import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import type { Model } from "openclaw/plugin-sdk/llm";
import { createAssistantMessageEventStream } from "openclaw/plugin-sdk/llm";
import { assert, describe, expect, it } from "vitest";
import { SYSTEM_PROMPT_CACHE_BOUNDARY } from "../../../../packages/ai/src/utils/system-prompt-cache-boundary.js";
import { resolveProviderRequestCapabilities } from "../../../agents/provider-attribution.js";
import { makeProviderModelFixture } from "../../../agents/test-helpers/provider-model-fixture.js";
import { createOpenRouterSystemCacheWrapper, createOpenRouterWrapper } from "./proxy.js";

const openRouterModel: Model<"openai-completions"> = makeProviderModelFixture<"openai-completions">(
  {
    api: "openai-completions",
    provider: "openrouter",
    id: "anthropic/claude-sonnet-4.6",
    name: "Claude",
    baseUrl: "",
    contextWindow: 200000,
    maxTokens: 8192,
  },
);
const transportHost = createAiTransportHost({ resolveProviderRequestCapabilities });

function runSystemCacheWrapper(model: Partial<Model<"openai-completions">>) {
  let payload: ReturnType<typeof buildOpenAICompletionsParams> | undefined;
  const baseStreamFn: StreamFn = (resolvedModel, context, options) => {
    payload = buildOpenAICompletionsParams(resolvedModel, context, {
      cacheRetention: options?.cacheRetention,
    });
    options?.onPayload?.(payload, resolvedModel);
    return createAssistantMessageEventStream();
  };

  const wrapped = createOpenRouterSystemCacheWrapper(baseStreamFn);
  void runWithAiTransportHost(transportHost, () =>
    wrapped(
      { ...openRouterModel, ...model },
      { systemPrompt: `STABLE${SYSTEM_PROMPT_CACHE_BOUNDARY}VOLATILE`, messages: [] },
      {},
    ),
  );

  assert(payload);
  return payload;
}

function captureHeaders(
  extraParams?: Record<string, unknown>,
  model: Partial<Model<"openai-completions">> = {},
) {
  const calls: Array<{ headers?: Model["headers"] }> = [];
  const baseStreamFn: StreamFn = (_model, _context, options) => {
    calls.push({ headers: options?.headers });
    return createAssistantMessageEventStream();
  };
  void createOpenRouterWrapper(baseStreamFn, undefined, extraParams)(
    {
      api: "openai-completions",
      provider: "openrouter",
      id: "openrouter/auto",
      ...model,
    } as Model<"openai-completions">,
    { messages: [] },
    {},
  );
  return calls;
}

describe("proxy stream wrappers", () => {
  it("adds opt-in OpenRouter response caching headers", () => {
    const calls = captureHeaders(
      { responseCache: true, responseCacheTtlSeconds: 900 },
      { baseUrl: "https://openrouter.ai/api/v1" },
    );

    expect(calls[0]?.headers?.["HTTP-Referer"]).toBe("https://openclaw.ai");
    expect(calls[0]?.headers?.["X-OpenRouter-Cache"]).toBe("true");
    expect(calls[0]?.headers?.["X-OpenRouter-Cache-TTL"]).toBe("900");
  });

  it("sends OpenRouter response cache disables for preset opt-outs", () => {
    const calls = captureHeaders(
      { response_cache: false, response_cache_ttl_seconds: 600 },
      { id: "openrouter/@preset/cached-tests" },
    );

    expect(calls[0]?.headers?.["X-OpenRouter-Cache"]).toBe("false");
    expect(calls[0]?.headers).not.toHaveProperty("X-OpenRouter-Cache-TTL");
  });

  it("supports OpenRouter response cache refresh and TTL clamping", () => {
    const calls = captureHeaders({ response_cache_clear: "true", response_cache_ttl: 999999 });

    expect(calls[0]?.headers?.["X-OpenRouter-Cache"]).toBe("true");
    expect(calls[0]?.headers?.["X-OpenRouter-Cache-Clear"]).toBe("true");
    expect(calls[0]?.headers?.["X-OpenRouter-Cache-TTL"]).toBe("86400");
  });

  it.each([Number.NaN, Infinity, -Infinity])("omits non-finite response cache TTL %s", (ttl) => {
    const calls = captureHeaders({ responseCache: true, responseCacheTtlSeconds: ttl });

    expect(calls[0]?.headers?.["X-OpenRouter-Cache"]).toBe("true");
    expect(calls[0]?.headers).not.toHaveProperty("X-OpenRouter-Cache-TTL");
  });

  it("does not add OpenRouter response caching headers to custom proxy routes", () => {
    const calls = captureHeaders(
      { responseCache: true },
      { baseUrl: "https://proxy.example.com/v1" },
    );

    expect(calls[0]?.headers).toBeUndefined();
  });

  it.each([
    "anthropic/claude-sonnet-4.6",
    "~anthropic/claude-haiku-latest",
    "openrouter/anthropic/claude-sonnet-4.6",
    "openrouter/~anthropic/claude-haiku-latest",
  ])("preserves the cache breakpoint through request building for OpenRouter model %s", (id) => {
    const payload = runSystemCacheWrapper({ id });

    expect(payload.messages).toEqual([
      {
        role: "system",
        content: [
          { type: "text", text: "STABLE", cache_control: { type: "ephemeral" } },
          { type: "text", text: "\nVOLATILE" },
        ],
      },
    ]);
    expect(payload.model).toBe(id);
  });

  it("does not inject cache_control markers for declared OpenRouter providers on custom proxy URLs", () => {
    const payload = runSystemCacheWrapper({
      baseUrl: "https://proxy.example.com/v1",
    });

    expect(payload.messages).toEqual([{ role: "system", content: "STABLE\nVOLATILE" }]);
  });

  it.each(["deepseek/deepseek-v3.2", "~openai/gpt-4o", "openrouter/~openai/gpt-4o"])(
    "does not inject Anthropic cache_control markers for OpenRouter model %s",
    (id) => {
      const payload = runSystemCacheWrapper({ id });

      expect(payload.messages).toEqual([{ role: "system", content: "STABLE\nVOLATILE" }]);
      expect(payload.model).toBe(id);
    },
  );

  it("injects cache_control markers for native OpenRouter hosts behind custom provider ids", () => {
    const payload = runSystemCacheWrapper({
      provider: "custom-openrouter",
      baseUrl: "https://openrouter.ai/api/v1",
    });

    expect(payload.messages).toEqual([
      {
        role: "system",
        content: [
          { type: "text", text: "STABLE", cache_control: { type: "ephemeral" } },
          { type: "text", text: "\nVOLATILE" },
        ],
      },
    ]);
  });

  it.each([
    ["none", false],
    ["short", false],
    ["long", false],
    ["short", true],
  ] as const)(
    "composes managed requests with %s retention and string-only=%s",
    (cacheRetention, requiresStringContent) => {
      const model: Model<"openai-completions"> & {
        compat: { requiresStringContent: boolean };
      } = {
        ...openRouterModel,
        id: "anthropic/claude-sonnet-4-6",
        baseUrl: "https://openrouter.ai/api/v1",
        compat: { requiresStringContent },
      };
      let payload: Record<string, unknown> = {};
      const base: StreamFn = (resolvedModel, context, options) => {
        // Request building must use this fixture's real endpoint policy, not a prior file's host.
        payload = runWithAiTransportHost(transportHost, () =>
          buildOpenAICompletionsParams(resolvedModel, context, {
            cacheRetention: options?.cacheRetention,
          }),
        );
        options?.onPayload?.(payload, resolvedModel);
        return createAssistantMessageEventStream();
      };
      for (const stable of ["STABLE", ""]) {
        for (const hasUser of [true, false]) {
          void createOpenRouterSystemCacheWrapper(base, { cacheRetention })(model, {
            systemPrompt: `${stable}${SYSTEM_PROMPT_CACHE_BOUNDARY}VOLATILE`,
            messages: [
              ...(hasUser ? [{ role: "user" as const, content: "Question", timestamp: 1 }] : []),
              {
                role: "user",
                content: "OpenClaw runtime context:\nRuntime",
                timestamp: 2,
                runtimeContext: {},
              },
            ],
          });
          const wire = JSON.stringify(payload);
          expect(wire.match(/"cache_control":/g) ?? []).toHaveLength(
            cacheRetention === "none" || requiresStringContent ? 0 : Number(Boolean(stable)) + 1,
          );
          expect(wire).not.toContain('"text":"VOLATILE","cache_control"');
          if (cacheRetention !== "none" && !requiresStringContent) {
            expect((payload.messages as unknown[]).at(-1)).toEqual({
              role: "user",
              content: [
                {
                  type: "text",
                  text: "OpenClaw runtime context:\nRuntime",
                  cache_control: {
                    type: "ephemeral",
                    ...(cacheRetention === "long" ? { ttl: "1h" } : {}),
                  },
                },
              ],
            });
          }
          if (requiresStringContent) {
            expect(payload.messages).toEqual([
              { role: "system", content: `${stable}\nVOLATILE` },
              ...(hasUser ? [{ role: "user", content: "Question" }] : []),
              { role: "user", content: "OpenClaw runtime context:\nRuntime" },
            ]);
          }
          expect(wire.includes('"ttl":"1h"')).toBe(
            cacheRetention === "long" && !requiresStringContent,
          );
        }
      }
    },
  );

  it("preserves native Anthropic Messages payloads", () => {
    const model: Model<"anthropic-messages"> = makeProviderModelFixture<"anthropic-messages">({
      api: "anthropic-messages",
      provider: "openrouter",
      id: "anthropic/claude-sonnet-4-6",
      name: "Claude",
      baseUrl: "https://openrouter.ai/api",
      contextWindow: 200000,
      maxTokens: 8192,
    });
    const original = {
      system: [{ type: "text", text: "system", cache_control: { type: "ephemeral" } }],
      messages: [{ role: "user", content: [{ type: "text", text: "question" }] }],
    };
    const payload = structuredClone(original);
    const base: StreamFn = (resolvedModel, _context, options) => {
      options?.onPayload?.(payload, resolvedModel);
      return createAssistantMessageEventStream();
    };
    void createOpenRouterSystemCacheWrapper(base)(
      model,
      { messages: [] },
      { cacheRetention: "long" },
    );
    expect(payload).toEqual(original);
  });

  it("forwards OpenRouter Anthropic cacheRetention to the underlying transport", () => {
    const payload = {
      messages: [{ role: "system", content: "system prompt" }],
    };
    const calls: Array<{ cacheRetention?: unknown }> = [];
    const baseStreamFn: StreamFn = (resolvedModel, _context, options) => {
      calls.push({ cacheRetention: options?.cacheRetention });
      options?.onPayload?.(payload, resolvedModel);
      return createAssistantMessageEventStream();
    };

    const wrapped = createOpenRouterSystemCacheWrapper(baseStreamFn);
    void wrapped(
      {
        api: "openai-completions",
        provider: "openrouter",
        id: "anthropic/claude-sonnet-4.6",
      } as Model<"openai-completions">,
      { messages: [] },
      { cacheRetention: "long" },
    );

    expect(calls[0]).toEqual({ cacheRetention: "long" });
    expect(payload.messages[0]?.content).toEqual([
      {
        type: "text",
        text: "system prompt",
        cache_control: { type: "ephemeral", ttl: "1h" },
      },
    ]);
  });
});
