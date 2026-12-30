import { readFileSync } from "node:fs";
import { getAiTransportHost } from "@openclaw/ai";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { parseAgentProfileV2Yaml } from "agentprofiles";
import { afterEach, assert, expect, it, vi } from "vitest";
import { resolveAgentReasoningOption } from "../../packages/agent-core/src/reasoning.js";
import {
  context,
  createAnthropicResponse,
} from "../../packages/ai/src/provider-transport-parity.test-support.js";
import { createAnthropicMessagesTransportStreamFn } from "../../packages/ai/src/transports/anthropic-transport-stream.js";
import "../../src/agents/ai-transport-runtime-host.js";
import { applyExtraParamsToAgent } from "../../src/agents/embedded-agent-runner/extra-params.js";
import { prepareEmbeddedThinking } from "../../src/agents/embedded-agent-runner/utils.js";
import { prepareCandidateModelProfile } from "../../src/agents/model-profile-selection.js";
import { prepareThinkingProfileFixture } from "../../src/agents/model-profile-thinking.test-support.js";
import { resolveThinkingSelectionCore } from "../../src/agents/model-thinking-default-core.js";
import { clearLiveCatalogCacheForTests } from "../../src/plugin-sdk/provider-catalog-live-runtime.js";
import { attachModelProviderRuntimePluginHandle } from "../../src/plugins/provider-hook-runtime.js";
import { resolveDirectBundledProviderPolicySurface } from "../../src/plugins/provider-policy-surface.js";
import { loadBundledPluginFacade } from "../../src/test-utils/bundled-plugin-public-surface.js";
import {
  registerProviderPlugin,
  requireRegisteredProvider,
} from "../../src/test-utils/plugin-registration.js";
import { expectedThinking } from "../helpers/expected-thinking-selection.js";

const provider = "minimax";
const id = "MiniMax-M3";
const route = { provider, modelId: id, wireModelId: id, runtime: "openclaw" };
const profileId = "openclaw/minimax-m3";
const target = { provider, model: id, agentRuntime: "openclaw" };

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  clearLiveCatalogCacheForTests();
});

it("selects the authored M3 preference and inherits both embedded tool policies", () => {
  const source = new URL("../../extensions/minimax/model-profiles/m3.yml", import.meta.url);
  const leaf = parseAgentProfileV2Yaml(readFileSync(source, "utf8"));
  expect(leaf.appliesTo).toEqual({
    providers: [provider],
    runtimes: ["embedded"],
    tasks: ["chat"],
  });
  const reasoning = leaf.spec.common?.behavior?.chat?.defaults?.reasoning;
  expect(reasoning).toEqual({ level: "adaptive" });
  const { resolved, codeMode, toolSearch } = prepareCandidateModelProfile(route).modelProfile;
  expect(resolved.profileId).toBe(profileId);
  expect(resolved.selection.source).toBe("model");
  expect(resolved.ancestry.map((entry) => entry.profileId)).toEqual(["openclaw/base", profileId]);
  expect(resolved.common?.behavior?.chat?.defaults?.reasoning).toEqual(reasoning);
  expect(resolved.origins["/behavior/chat/defaults/reasoning/level"]).toMatchObject({
    profileId,
    inherited: false,
    packIdentity: "openclaw/built-in",
  });
  for (const origin of [toolSearch?.origins.enabled, codeMode?.origins.enabled]) {
    expect(origin).toMatchObject({ profileId: "openclaw/base", inherited: true });
  }
});

it.each([
  ["minimax", "MiniMax-M3.1-Flash", "openclaw", "openclaw/minimax-m31-flash"],
  ["minimax", "MiniMax-M3.1-Flash-Preview", "openclaw", "openclaw/base"],
  ["minimax", "MiniMax-M3.1-Flash-Future", "openclaw", "openclaw/base"],
  ["minimax", "MiniMax-M3.2", "openclaw", "openclaw/base"],
  ["minimax", "MiniMax-M3-preview", "openclaw", "openclaw/base"],
  ["minimax", "minimax-m3", "openclaw", "openclaw/base"],
  ["minimax-portal", id, "openclaw", "openclaw/base"],
  ["minimax-cn", id, "openclaw", "openclaw/base"],
  ["openrouter", id, "openclaw", "openclaw/base"],
  ["minimax", id, "native-fixture", "openclaw/base"],
])("keeps %s/%s on %s outside automatic M3 selection", (providerId, modelId, runtime, expected) => {
  const prepared = prepareCandidateModelProfile({
    provider: providerId,
    modelId,
    runtime,
    wireModelId: id,
  });
  expect(prepared.modelProfile.resolved.profileId).toBe(expected);
});

it("leaves the Flash effort ladder in charge of a named adaptive preference", () => {
  const model = "MiniMax-M3.1-Flash";
  const preparedModelProfile = prepareCandidateModelProfile({
    ...route,
    modelId: model,
    wireModelId: model,
    config: { agents: { defaults: { modelProfile: profileId } } },
  });
  expect(preparedModelProfile.modelProfile.resolved.selection.source).toBe("defaults-explicit");
  const policy = resolveDirectBundledProviderPolicySurface(provider);
  assert(policy?.resolveThinkingProfile);
  expect(
    resolveThinkingSelectionCore({
      ...target,
      model,
      cfg: {},
      catalog: [{ provider, id: model, reasoning: true }],
      providerPolicySource: { providers: [{ provider: { id: provider, ...policy } }] },
      preparedModelProfile,
    }),
  ).toStrictEqual({
    requestedLevel: "adaptive",
    requestedProfileDefault: true,
    supported: false,
    level: "max",
  });
});

it.each(["api.minimax.io", "api.minimaxi.com"])(
  "carries the selected M3 level from the %s account catalog to the embedded request",
  async (host) => {
    const facade = await loadBundledPluginFacade<{
      default: Parameters<typeof registerProviderPlugin>[0]["plugin"];
    }>({ pluginId: provider, artifactBasename: "index.js" });
    const { providers } = await registerProviderPlugin({
      plugin: facade.default,
      id: provider,
      name: "MiniMax",
    });
    const plugin = requireRegisteredProvider(providers, provider);
    const apiKey = "synthetic-minimax-key";
    const baseUrl = `https://${host}/anthropic`;
    const requests: Request[] = [];
    const fixture = vi.fn<typeof fetch>(async (input, init) => {
      const request = new Request(input, init);
      requests.push(request);
      if (request.headers.get("x-api-key") !== apiKey) {
        return new Response(null, { status: 403 });
      }
      if (request.method === "GET" && request.url === `${baseUrl}/v1/models`) {
        return Response.json({ data: [{ id, reasoning: true }] });
      }
      if (request.method !== "POST" || request.url !== `${baseUrl}/v1/messages`) {
        return new Response(null, { status: 404 });
      }
      const payload: unknown = await request.clone().json();
      assert(isRecord(payload) && isRecord(payload.thinking));
      const disabled = payload.thinking.type === "disabled";
      return createAnthropicResponse([
        {
          type: "message_start",
          message: { id: "msg_m3", model: id, usage: { input_tokens: 2, output_tokens: 0 } },
        },
        ...(disabled
          ? []
          : [
              { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
              { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hi" } },
              { type: "content_block_stop", index: 0 },
            ]),
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
        { type: "message_stop" },
      ]);
    });
    vi.stubGlobal("fetch", fixture);
    vi.spyOn(getAiTransportHost(), "buildModelFetch").mockReturnValue(fixture);
    const result = await plugin.catalog?.run({
      config: {},
      env: { MINIMAX_API_HOST: baseUrl },
      resolveProviderApiKey: () => ({ apiKey }),
      resolveProviderAuth: () => ({ apiKey: undefined, mode: "none", source: "none" }),
    });
    assert(result && "provider" in result && result.provider.api === "anthropic-messages");
    expect(result.provider.baseUrl).toBe(baseUrl);
    const row = result.provider.models.find((entry) => entry.id === id);
    assert(row?.reasoning);
    expect(row.compat).toEqual({ codeMode: "preferred", supportsTemperature: false });
    const model = attachModelProviderRuntimePluginHandle(
      {
        ...row,
        provider,
        api: result.provider.api,
        baseUrl: result.provider.baseUrl,
        input: row.input.filter((kind) => kind === "text" || kind === "image"),
      },
      { provider, modelId: id, plugin },
    );
    const authored = prepareCandidateModelProfile(route);
    const base = prepareCandidateModelProfile({
      ...route,
      config: { agents: { defaults: { modelProfile: "openclaw/base" } } },
    });
    const alternate = prepareThinkingProfileFixture({
      provider,
      modelId: id,
      wireModelId: id,
      level: "off",
    });
    const input = {
      ...target,
      cfg: {},
      catalog: [model],
      providerPolicySource: { providers: [{ provider: plugin }] },
    };
    const models = { "minimax/MiniMax-M3": { params: { thinking: false } } };
    const configuredOff = { agents: { defaults: { models } } };
    const bodies: unknown[] = [];
    for (const [preparedModelProfile, level, expected, fromProfile, cfg] of [
      [undefined, undefined, "adaptive", false, {}],
      [authored, undefined, "adaptive", true, {}],
      [alternate, undefined, "adaptive", false, {}],
      [authored, "off", "off", false, {}],
      [alternate, "adaptive", "adaptive", false, {}],
      [authored, undefined, "off", false, configuredOff],
      [base, undefined, "adaptive", false, {}],
      [base, "off", "off", false, {}],
    ] as const) {
      const selected = resolveThinkingSelectionCore({ ...input, cfg, preparedModelProfile, level });
      expect(selected).toStrictEqual({
        requestedLevel: expected,
        level: expected,
        supported: true,
        ...(fromProfile ? { requestedProfileDefault: true } : {}),
      });
      const { providerThinkingLevel: effective, agentCoreThinkingLevel } = prepareEmbeddedThinking(
        selected.level,
        model,
      );
      const agent = { streamFn: createAnthropicMessagesTransportStreamFn() };
      applyExtraParamsToAgent(
        agent,
        cfg,
        provider,
        id,
        undefined,
        effective,
        undefined,
        undefined,
        model,
      );
      const stream = await agent.streamFn(model, context, {
        apiKey,
        maxTokens: 128,
        temperature: 0.2,
        cacheRetention: "none",
        reasoning: resolveAgentReasoningOption(model, agentCoreThinkingLevel),
      });
      const completion = await stream.result();
      expect(completion).toMatchObject({ provider, model: id, stopReason: "stop" });
      expect(completion.content).toEqual(
        expected === "off" ? [] : [expect.objectContaining({ type: "text", text: "Hi" })],
      );
      const request = requests.at(-1);
      assert(request);
      const body: unknown = await request.json();
      expect(body).toMatchObject({
        model: id,
        max_tokens: 128,
        thinking: { type: expected === "off" ? "disabled" : "adaptive" },
      });
      expect(body).not.toHaveProperty("temperature");
      expect(body).not.toHaveProperty("thinking.budget_tokens");
      expect(body).not.toHaveProperty("output_config.effort");
      bodies.push(body);
    }
    expect(requests).toHaveLength(9);
    expect(bodies[1]).toStrictEqual(bodies[0]);
    expect(bodies[2]).toStrictEqual(bodies[0]);
    expect(bodies[4]).toStrictEqual(bodies[0]);
    expect(bodies[5]).toStrictEqual(bodies[3]);
    expect(bodies[6]).toStrictEqual(bodies[0]);
    expect(bodies[7]).toStrictEqual(bodies[3]);
    for (const entry of [
      { ...model, reasoning: false },
      { ...model, compat: { defaultThinkingLevel: "off" } },
    ]) {
      expect(
        resolveThinkingSelectionCore({
          ...input,
          catalog: [entry],
          preparedModelProfile: authored,
        }),
      ).toStrictEqual({ requestedLevel: "off", level: "off", supported: true });
    }
    expect(
      resolveThinkingSelectionCore({
        ...input,
        cfg: { agents: { defaults: { models } } },
        preparedModelProfile: authored,
      }),
    ).toStrictEqual({ requestedLevel: "off", level: "off", supported: true });
    const stale = prepareThinkingProfileFixture({
      provider,
      modelId: id,
      wireModelId: "MiniMax-M3.1-Flash",
      level: "off",
    });
    expect(resolveThinkingSelectionCore({ ...input, preparedModelProfile: stale })).toStrictEqual(
      expectedThinking("adaptive", "adaptive", true),
    );
  },
);
