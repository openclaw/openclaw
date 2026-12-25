import path from "node:path";
import { createAiTransportHost, runWithAiTransportHost } from "@openclaw/ai";
import { createBoundaryAwareStreamFnForModel } from "@openclaw/ai/transports";
import { expectDefined } from "@openclaw/normalization-core";
import { expect, it } from "vitest";
import { resolveAgentReasoningOption } from "../../packages/agent-core/src/reasoning.js";
import {
  anthropicEvents,
  createAnthropicResponse,
} from "../../packages/ai/src/provider-transport-parity.test-support.js";
import { SYSTEM_PROMPT_CACHE_BOUNDARY } from "../../packages/ai/src/utils/system-prompt-cache-boundary.js";
import { applyExtraParamsToAgent } from "../../src/agents/embedded-agent-runner/extra-params.js";
import { prepareEmbeddedThinking } from "../../src/agents/embedded-agent-runner/utils.js";
import { prepareCandidateModelProfile } from "../../src/agents/model-profile-selection.js";
import { prepareThinkingProfileFixture } from "../../src/agents/model-profile-thinking.test-support.js";
import { normalizeStaticProviderModelId } from "../../src/agents/model-selection-normalize.js";
import { resolveThinkingSelection } from "../../src/agents/model-thinking-default.js";
import { resolveProviderRequestCapabilities } from "../../src/agents/provider-attribution.js";
import { resolveProviderRequestPolicyConfig } from "../../src/agents/provider-request-config.js";
import { loadPluginManifest } from "../../src/plugins/manifest.js";
import { runProviderStaticCatalog } from "../../src/plugins/provider-discovery.js";
import { attachModelProviderRuntimePluginHandle } from "../../src/plugins/provider-hook-runtime.js";
import { registerSingleProviderPlugin } from "../../src/test-utils/plugin-registration.js";
import { expectedProfileThinking } from "../helpers/expected-thinking-selection.js";
import { loadBundledProviderPlugin } from "../helpers/media-generation/bundled-provider-builders.js";

const provider = "vercel-ai-gateway";
const modelId = "anthropic/claude-opus-4.6";
const aliasId = "anthropic/claude-opus-4-6";
const route = { provider, modelId, wireModelId: modelId, runtime: "openclaw" };

it("requires the exact Vercel canonical and wire IDs for embedded chat", () => {
  const root = path.resolve(import.meta.dirname, "../../extensions", provider);
  const loaded = loadPluginManifest(root);
  if (!loaded.ok) {
    throw new Error(loaded.error);
  }
  const alias = normalizeStaticProviderModelId(provider, "opus-4.6", {
    manifestPlugins: [loaded.manifest],
  });
  expect(alias).toBe(aliasId);
  for (const variant of [
    { modelId: alias, wireModelId: alias },
    { modelId: alias },
    { wireModelId: alias },
    { wireModelId: undefined },
    { provider: "anthropic" },
    { runtime: "claude-cli" },
  ]) {
    const { resolved } = prepareCandidateModelProfile({ ...route, ...variant }).modelProfile;
    expect(resolved.profileId).toBe("openclaw/base");
    expect(resolved.origins["/behavior/chat/defaults/reasoning/level"]).toBeUndefined();
  }
});

it("carries the registered Opus default into the Vercel Messages request", async () => {
  const plugin = await registerSingleProviderPlugin(await loadBundledProviderPlugin(provider));
  const catalog = await runProviderStaticCatalog({ provider: plugin });
  const entry = catalog && "provider" in catalog ? catalog.provider : undefined;
  const row = entry?.models.find((model) => model.id === modelId);
  if (!row?.contextWindow || entry?.api !== "anthropic-messages") {
    throw new Error("Missing Vercel Opus 4.6 Messages model");
  }
  const model = attachModelProviderRuntimePluginHandle(
    {
      ...row,
      provider,
      api: entry.api,
      baseUrl: entry.baseUrl,
      contextWindow: row.contextWindow,
      input: row.input.filter((input) => input === "text" || input === "image"),
    },
    { provider, modelId, plugin },
  );
  const prepared = prepareCandidateModelProfile({ ...route, wireModelId: model.id });
  const { resolved, toolSearch } = prepared.modelProfile;
  const profileId = "openclaw/vercel-claude-opus-4-6";
  expect(resolved.profileId).toBe(profileId);
  expect(resolved.selection.source).toBe("model");
  expect(resolved.ancestry.map((ancestor) => ancestor.profileId)).toEqual([
    "openclaw/base",
    profileId,
  ]);
  expect(resolved.origins["/behavior/chat/defaults/reasoning/level"]).toMatchObject({
    profileId,
    inherited: false,
    packIdentity: "openclaw/built-in",
  });
  expect(toolSearch?.origins.searchDefaultLimit).toMatchObject({
    profileId: "openclaw/base",
    inherited: true,
  });

  const selection = {
    provider,
    model: modelId,
    agentRuntime: route.runtime,
    catalog: [model],
    providerPolicySource: { providers: [{ provider: plugin }] },
    cfg: {},
  };
  const fallback = { requestedLevel: "adaptive", level: "adaptive", supported: true };
  expect(resolveThinkingSelection(selection)).toStrictEqual(fallback);
  expect(resolveThinkingSelection({ ...selection, preparedModelProfile: prepared })).toStrictEqual({
    ...fallback,
    requestedProfileDefault: true,
  });
  const canonicalOnly = prepareCandidateModelProfile({ provider, modelId, runtime: route.runtime });
  expect(
    resolveThinkingSelection({ ...selection, preparedModelProfile: canonicalOnly }),
  ).toStrictEqual(fallback);
  const otherRoutes = [
    { api: undefined },
    { api: "openai-completions" },
    { baseUrl: undefined },
    { baseUrl: "https://ai-gateway.vercel.sh/proxy/v1" },
  ];
  for (const change of otherRoutes) {
    expect(
      resolveThinkingSelection({
        ...selection,
        preparedModelProfile: prepared,
        catalog: [{ ...model, ...change }],
      }),
    ).toStrictEqual(fallback);
  }
  expect(
    resolveThinkingSelection({
      ...selection,
      preparedModelProfile: prepared,
      catalog: [{ ...model, reasoning: false }],
    }),
  ).toStrictEqual({ requestedLevel: "off", level: "off", supported: true });
  expect(
    resolveThinkingSelection({
      ...selection,
      preparedModelProfile: prepared,
      cfg: { agents: { defaults: { thinkingDefault: "low" } } },
    }),
  ).toStrictEqual({ requestedLevel: "low", level: "low", supported: true });
  const alternate = prepareThinkingProfileFixture({
    provider,
    modelId,
    wireModelId: model.id,
    level: "low",
  });
  const requests: Request[] = [];
  const host = createAiTransportHost({
    resolveProviderRequestCapabilities,
    resolveProviderRequestHeaders: (input) => resolveProviderRequestPolicyConfig(input).headers,
    buildModelFetch: () => async (input, init) => {
      requests.push(new Request(input, init));
      return createAnthropicResponse(anthropicEvents);
    },
  });
  const versioned = { ...model, baseUrl: "https://ai-gateway.vercel.sh/v1/" };
  const proxy = { ...model, baseUrl: "https://ai-gateway.vercel.sh/proxy/v1" };
  const alias = attachModelProviderRuntimePluginHandle(
    { ...model, id: aliasId },
    { provider, modelId: aliasId, plugin },
  );
  const aliasLow = prepareThinkingProfileFixture({
    provider,
    modelId: aliasId,
    wireModelId: aliasId,
    level: "low",
  });
  let turn = 0;
  for (const [target, preparedModelProfile, level, expectedEffort] of [
    [model, undefined, undefined, "high"],
    [model, prepared, undefined, "high"],
    [model, alternate, undefined, "low"],
    [versioned, alternate, undefined, "low"],
    [alias, aliasLow, undefined, "high"],
    [proxy, alternate, undefined, "high"],
    [proxy, alternate, "low", "low"],
    [model, alternate, "medium", "medium"],
    [model, alternate, undefined, "low"],
    [model, prepared, "off", undefined],
  ] as const) {
    const suffix = `Turn ${++turn}`;
    const selected = resolveThinkingSelection({
      ...selection,
      model: target.id,
      catalog: [target],
      preparedModelProfile,
      level,
    });
    if (level !== undefined) {
      expect(selected).toStrictEqual({ requestedLevel: level, level, supported: true });
    } else if (target === proxy || target === alias) {
      expect(selected).toStrictEqual(fallback);
    } else if (preparedModelProfile === alternate) {
      expect(selected).toStrictEqual(expectedProfileThinking("low", "low", true));
    }
    const { providerThinkingLevel: thinking, agentCoreThinkingLevel } = prepareEmbeddedThinking(
      selected.level,
      target,
    );
    const result = await runWithAiTransportHost(host, async () => {
      const agent = {
        streamFn: expectDefined(createBoundaryAwareStreamFnForModel(target), "Messages stream"),
      };
      applyExtraParamsToAgent(
        agent,
        {},
        provider,
        target.id,
        undefined,
        thinking,
        undefined,
        undefined,
        target,
      );
      const stream = await agent.streamFn(
        target,
        {
          systemPrompt: `Stable${SYSTEM_PROMPT_CACHE_BOUNDARY}${suffix}`,
          messages: [{ role: "user", content: "Hi", timestamp: 1 }],
        },
        {
          apiKey: "synthetic-key",
          cacheRetention: "short",
          reasoning: resolveAgentReasoningOption(target, agentCoreThinkingLevel),
        },
      );
      return stream.result();
    });
    expect(result.stopReason, result.errorMessage).toBe("stop");
    expect(requests).toHaveLength(1);
    const request = expectDefined(requests.pop(), "Vercel Messages request");
    expect(request.url).toBe(
      target === proxy
        ? "https://ai-gateway.vercel.sh/proxy/v1/messages"
        : "https://ai-gateway.vercel.sh/v1/messages",
    );
    expect(request.headers.get("x-api-key")).toBe("synthetic-key");
    const body: unknown = await request.json();
    expect(body).toMatchObject({ model: target.id });
    expect(body).toHaveProperty("system", [
      { type: "text", text: "Stable", cache_control: { type: "ephemeral" } },
      { type: "text", text: `\n${suffix}` },
    ]);
    expect(body).not.toHaveProperty("providerOptions");
    if (expectedEffort) {
      expect(body).toMatchObject({
        thinking: { type: "adaptive" },
        output_config: { effort: expectedEffort },
      });
    } else {
      expect(body).toMatchObject({ thinking: { type: "disabled" } });
      expect(body).not.toHaveProperty("output_config");
    }
  }
});
