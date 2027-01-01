import { createOpenAICompletionsTransportStreamFn } from "@openclaw/ai/transports";
import { afterEach, expect, it, vi } from "vitest";
import { applyExtraParamsToAgent } from "../../src/agents/embedded-agent-runner/extra-params.js";
import { prepareOpenClawModelProfiles } from "../../src/agents/model-profile.js";
import { resolveBuiltInModelProfile } from "../../src/agents/model-profiles/built-in.js";
import { buildAgentRuntimePlan } from "../../src/agents/runtime-plan/build.js";
import { makeProviderModelFixture } from "../../src/agents/test-helpers/provider-model-fixture.js";
import { registerSingleProviderPlugin } from "../../src/plugin-sdk/plugin-test-runtime.js";
import { attachModelProviderRuntimePluginHandle } from "../../src/plugins/provider-hook-runtime.js";
import { loadBundledPluginFacade } from "../../src/test-utils/bundled-plugin-public-surface.js";

const target = { provider: "deepinfra", modelId: "Anthropic/Claude-Sonnet-4-6" };
const baseUrl = "https://api.deepinfra.com/v1/openai";
const proxyUrl = "https://proxy.example/v1";
const profileId = "openclaw/deepinfra-anthropic";

afterEach(() => vi.unstubAllGlobals());

async function registerDeepInfra() {
  const { default: entry } = await loadBundledPluginFacade<{
    default: Parameters<typeof registerSingleProviderPlugin>[0];
  }>({ pluginId: target.provider, artifactBasename: "index.js" });
  return registerSingleProviderPlugin(entry);
}

it("limits the DeepInfra cache class to embedded Anthropic chat", async () => {
  const plugin = await registerDeepInfra();
  const context = {
    providerId: target.provider,
    canonicalModelId: target.modelId,
    runtime: "embedded",
    task: "chat",
  } as const;
  for (const [overrides, expected] of [
    [{}, profileId],
    [{ canonicalModelId: "anthropic/future-model" }, profileId],
    [{ canonicalModelId: "other/anthropic/claude" }, "openclaw/base"],
    [{ canonicalModelId: "alias", catalogCanonicalModelId: target.modelId }, "openclaw/base"],
    [{ catalogCanonicalModelId: "other/alias" }, profileId],
    [{ canonicalModelId: "x-ai/grok-4" }, "openclaw/base"],
    [{ canonicalModelId: "anthropic/gpt-5" }, "openclaw/gpt-5"],
    [{ providerId: "custom" }, "openclaw/base"],
    [{ runtime: "external" }, "openclaw/base"],
  ] as const) {
    const selected = resolveBuiltInModelProfile({ ...context, ...overrides }, undefined, plugin);
    expect(selected.resolved.profileId).toBe(expected);
  }
  expect(() => resolveBuiltInModelProfile(context, { agent: profileId })).toThrow(
    "Explicit profile does not apply",
  );
  expect(() =>
    resolveBuiltInModelProfile(
      { ...context, canonicalModelId: "meta/llama" },
      { agent: profileId },
      plugin,
    ),
  ).toThrow("Explicit profile does not apply");
  expect(resolveBuiltInModelProfile(context, { agent: profileId }, plugin).resolved).toMatchObject({
    profileId,
    selection: { source: "agent-explicit" },
  });
});

it.each([
  ["short", undefined, undefined, target.modelId, baseUrl, "short"],
  ["none", undefined, undefined, target.modelId, baseUrl, "none"],
  ["short", "none", undefined, target.modelId, baseUrl, "none"],
  ["short", "none", "short", target.modelId, baseUrl, "short"],
  ["none", undefined, undefined, "anthropic/claude-haiku-4-5", baseUrl, "short"],
  ["none", undefined, undefined, target.modelId, proxyUrl, "short"],
] as const)(
  "serializes DeepInfra profile=%s configured=%s call=%s wire=%s endpoint=%s as %s",
  async (retention, configured, call, wireId, wireUrl, expected) => {
    const plugin = await registerDeepInfra();
    const config =
      configured === undefined
        ? {}
        : { agents: { defaults: { params: { cacheRetention: configured } } } };
    const handle = { ...target, plugin, config, prepared: true as const };
    const raw = makeProviderModelFixture({
      provider: target.provider,
      id: target.modelId,
      api: "openai-completions",
      baseUrl,
    });
    const model = attachModelProviderRuntimePluginHandle(
      plugin.normalizeResolvedModel?.({ ...target, model: raw }) ?? raw,
      handle,
    );
    const plan = buildAgentRuntimePlan({
      ...target,
      model,
      config: handle.config,
      providerRuntimeHandle: handle,
      ...(retention === "none" ? { modelProfile: alternateProfile() } : {}),
    });
    const preference = plan.transport.resolveCachePreference?.({ ...target, model });
    expect(preference).toMatchObject({
      retention,
      origin: { profileId: retention === "none" ? "fixture/no-cache" : profileId },
    });
    if (configured === undefined) {
      expect(plan.transport.extraParams).not.toHaveProperty("cacheRetention");
    } else {
      expect(plan.transport.extraParams).toHaveProperty("cacheRetention", configured);
    }
    expect(plan.transport.extraParams).not.toHaveProperty("cacheRetentionDefault");
    const transport = vi.fn(createOpenAICompletionsTransportStreamFn());
    const agent = { streamFn: transport };
    applyExtraParamsToAgent(
      agent,
      handle.config,
      target.provider,
      target.modelId,
      undefined,
      undefined,
      undefined,
      undefined,
      model,
      undefined,
      undefined,
      { preparedExtraParams: plan.transport.extraParams, cachePreference: preference },
    );

    const bodies: unknown[] = [];
    const capture = vi.fn<typeof fetch>(async (input, init) => {
      const request = new Request(input, init);
      expect(request.url).toBe(`${wireUrl}/chat/completions`);
      bodies.push(await request.json());
      return new Response(
        'data: {"id":"fixture","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { headers: { "Content-Type": "text/event-stream" } },
      );
    });
    vi.stubGlobal("fetch", capture);
    let callModel = wireId === model.id ? model : { ...model, id: wireId };
    if (wireUrl !== baseUrl) {
      const proxy = { ...raw, baseUrl: wireUrl };
      callModel = plugin.normalizeResolvedModel?.({ ...target, model: proxy }) ?? proxy;
    }
    const stream = await agent.streamFn(
      callModel,
      { systemPrompt: "STABLE", messages: [{ role: "user", content: "Question", timestamp: 1 }] },
      {
        apiKey: "fixture-key",
        sessionId: "fixture-session",
        ...(call === undefined ? {} : { cacheRetention: call }),
      },
    );
    expect((await stream.result()).stopReason).toBe("stop");
    expect(transport).toHaveBeenCalledOnce();
    const options = transport.mock.calls[0]?.[2];
    expect(options?.cacheRetention).toBe(expected);
    if (wireId !== target.modelId || wireUrl !== baseUrl) {
      const retargeted = plan.transport.resolveCachePreference?.({ ...target, model: callModel });
      expect(retargeted).toBeUndefined();
      expect(options).not.toHaveProperty("cacheRetentionDefault");
    }
    expect(capture).toHaveBeenCalledOnce();
    const [body] = bodies;
    if (expected === "none" || wireUrl === proxyUrl) {
      expect(body).not.toHaveProperty("prompt_cache_key");
    } else {
      expect(body).toHaveProperty("prompt_cache_key", "fixture-session");
    }
    const content = (text: string) =>
      expected === "none" ? text : [{ type: "text", text, cache_control: { type: "ephemeral" } }];
    expect(body).toHaveProperty("model", wireId);
    expect(body).toHaveProperty("messages", [
      { role: "system", content: content("STABLE") },
      { role: "user", content: content("Question") },
    ]);
    expect(body).not.toHaveProperty("cacheRetention");
    expect(body).not.toHaveProperty("cacheRetentionDefault");
    expect(body).not.toHaveProperty("prompt_cache_retention");
    expect(body).not.toHaveProperty("prompt_cache_options");
  },
);

function alternateProfile() {
  return prepareOpenClawModelProfiles(
    {
      schemaVersion: 2,
      profiles: [
        {
          apiVersion: "agentprofiles.io/v2",
          kind: "AgentProfile",
          metadata: { namespace: "fixture", name: "no-cache" },
          spec: { common: { behavior: { chat: { defaults: { cache: { retention: "none" } } } } } },
        },
      ],
      bindings: [],
    },
    { fallbackProfileId: "fixture/no-cache" },
  )({
    providerId: target.provider,
    canonicalModelId: target.modelId,
    wireModelId: target.modelId,
    runtime: "embedded",
    task: "chat",
  });
}
