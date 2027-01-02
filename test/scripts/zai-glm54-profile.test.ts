import path from "node:path";
import { createAiTransportHost, runWithAiTransportHost } from "@openclaw/ai";
import { createOpenAICompletionsTransportStreamFn } from "@openclaw/ai/transports";
import { assert, expect, it, vi } from "vitest";
import { resolveBundledStaticCatalogModel } from "../../src/agents/embedded-agent-runner/model.static-catalog.js";
import { resolveAttemptThinkLevel } from "../../src/agents/embedded-agent-runner/run/runtime-resolution.js";
import { prepareCandidateModelProfile } from "../../src/agents/model-profile-selection.js";
import {
  prepareThinkingAttemptFixture,
  prepareThinkingProfileFixture,
} from "../../src/agents/model-profile-thinking.test-support.js";
import {
  resolveThinkingDefault,
  resolveThinkingSelection,
} from "../../src/agents/model-thinking-default.js";
import { resolveProviderRequestCapabilities } from "../../src/agents/provider-attribution.js";
import {
  completionChunk,
  completionContext,
} from "../../src/agents/simple-completion.test-support.js";
import { createModelCatalogProviderAliasCanonicalizer } from "../../src/commands/models/provider-aliases.js";
import { loadPluginMetadataSnapshot } from "../../src/plugins/plugin-metadata-snapshot.js";
import { runProviderStaticCatalog } from "../../src/plugins/provider-discovery.js";
import {
  bindProviderManifestModelDefaults,
  captureProfileDefaultSources,
} from "../../src/plugins/provider-manifest-defaults.js";
import * as providerThinking from "../../src/plugins/provider-thinking.js";
import { registerSingleProviderPlugin } from "../../src/test-utils/plugin-registration.js";
import { expectedProfileThinking } from "../helpers/expected-thinking-selection.js";
import { loadBundledProviderPlugin } from "../helpers/media-generation/bundled-provider-builders.js";

it("carries the admitted Z.AI GLM-5.4 default through selection to managed requests", async () => {
  const cfg = { plugins: { allow: ["zai"], entries: { zai: { enabled: true } } } };
  const metadataSnapshot = loadPluginMetadataSnapshot({
    config: cfg,
    env: { OPENCLAW_BUNDLED_PLUGINS_DIR: path.resolve(import.meta.dirname, "../../extensions") },
    installRecords: {},
    allowCurrent: false,
    pluginIds: ["zai"],
  });
  const aliases = createModelCatalogProviderAliasCanonicalizer({ cfg, metadataSnapshot });
  const route = aliases.ref({ provider: "z.ai", modelId: "glm-5.4" });
  expect(route).toEqual({ provider: "zai", modelId: "glm-5.4" });
  expect(aliases.ref({ ...route, provider: "z-ai" })).toEqual(route);
  const record = metadataSnapshot.byPluginId.get(route.provider);
  assert(record?.origin === "bundled");
  const provider = bindProviderManifestModelDefaults(
    await registerSingleProviderPlugin(await loadBundledProviderPlugin(route.provider)),
    record.manifestModelDefaults,
  );
  const catalog = await runProviderStaticCatalog({ provider });
  assert(catalog && "provider" in catalog);
  const row = catalog.provider.models.find(({ id }) => id === route.modelId);
  assert(row);
  const model = resolveBundledStaticCatalogModel({
    ...route,
    cfg,
    metadataSnapshot,
    includeRuntimeDiscovery: true,
  });
  assert(model);
  expect(model.api).toBe("openai-completions");
  for (const entry of [row, model]) {
    expect(entry.compat?.defaultThinkingLevel).toBe("max");
    expect(captureProfileDefaultSources([entry.compat])).toMatchObject([
      {
        profileId: "openclaw/zai-glm-5-4",
        provider: "zai",
        model: "glm-5.4",
        scope: "catalog",
        defaultThinkingLevel: "max",
      },
    ]);
  }

  const candidate = { ...route, wireModelId: model.id };
  const authored = prepareCandidateModelProfile({ ...candidate, runtime: "openclaw" });
  const alternate = prepareThinkingProfileFixture({ ...candidate, level: "low" });
  const query = {
    cfg,
    provider: route.provider,
    model: route.modelId,
    agentRuntime: "openclaw",
    providerPolicySource: { providers: [{ provider }] },
    catalog: [model],
    preparedModelProfile: alternate,
  };
  const fallback = { requestedLevel: "max", level: "max", supported: true };
  expect(resolveThinkingSelection({ ...query, preparedModelProfile: undefined })).toEqual(fallback);
  for (const changed of [
    { ...model, id: "proxy/other-glm" },
    { ...model, params: { canonicalModelId: "glm-5.3" } },
    { ...model, compat: structuredClone(model.compat) },
  ]) {
    expect(resolveThinkingSelection({ ...query, catalogResolver: () => changed })).toEqual(
      fallback,
    );
  }

  const named = prepareCandidateModelProfile({
    ...candidate,
    runtime: "openclaw",
    config: { agents: { defaults: { modelProfile: "openclaw/zai-glm-5-4" } } },
  });
  const restricted = { ...model, thinkingLevelMap: { ...model.thinkingLevelMap, max: null } };
  expect(
    resolveThinkingSelection({
      ...query,
      catalog: [restricted],
      preparedModelProfile: authored,
    }),
  ).toStrictEqual({ requestedLevel: "low", level: "low", supported: true });
  expect(
    resolveThinkingSelection({
      ...query,
      catalog: [restricted],
      preparedModelProfile: named,
    }),
  ).toStrictEqual(expectedProfileThinking("max", "high", false));
  {
    using policy = vi.spyOn(providerThinking, "resolveEffectiveThinkingProfile");
    for (const available of [false, true]) {
      policy.mockImplementation(({ context }) =>
        available ? provider.resolveThinkingProfile?.(context) : undefined,
      );
      for (const candidateModel of [model, restricted]) {
        const input = { ...route, model: candidateModel, agentRuntime: "openclaw" };
        const rawDefault = available ? "off" : "medium";
        expect(
          resolveThinkingDefault({
            cfg: {},
            provider: route.provider,
            model: route.modelId,
            catalog: [
              { provider: route.provider, id: route.modelId, reasoning: candidateModel.reasoning },
            ],
          }),
        ).toBe(rawDefault);
        const level = available ? "off" : "low";
        expect(resolveAttemptThinkLevel(prepareThinkingAttemptFixture(input))).toBe(level);
        expect(
          resolveAttemptThinkLevel(
            prepareThinkingAttemptFixture({ ...input, preparedModelProfile: authored }),
          ),
        ).toBe(level);
        expect(
          resolveAttemptThinkLevel(
            prepareThinkingAttemptFixture({ ...input, preparedModelProfile: named }),
          ),
        ).toBe(candidateModel === model ? "max" : "high");
      }
    }
  }
  const configured = { ...cfg, agents: { defaults: { thinkingDefault: "high" as const } } };
  const context = {
    ...completionContext("Continue the fixture."),
    systemPrompt: "Stable GLM prefix.",
  };
  const promptBytes = JSON.stringify([
    { role: "system", content: context.systemPrompt },
    { role: "user", content: "Continue the fixture." },
  ]);
  for (const [overrides, level, effort, fromProfile] of [
    [{ preparedModelProfile: authored }, "max", "max", true],
    [{}, "low", "medium", true],
    [{ cfg: configured }, "high", "high", false],
    [{ cfg: configured, level: "off" }, "off", undefined, false],
  ] as const) {
    const params = { ...query, ...overrides };
    const selected = resolveThinkingSelection(params);
    expect(selected).toEqual({
      requestedLevel: level,
      level,
      supported: true,
      ...(fromProfile ? { requestedProfileDefault: true } : {}),
    });
    const thinkingLevel = resolveAttemptThinkLevel(
      prepareThinkingAttemptFixture({
        ...route,
        model,
        agentRuntime: "openclaw",
        admittedLevel: selected.level,
        preparedModelProfile: params.preparedModelProfile,
      }),
    );
    assert(thinkingLevel === level);
    const wrapped = provider.wrapStreamFn?.({
      ...route,
      model,
      thinkingLevel,
      streamFn: createOpenAICompletionsTransportStreamFn(),
    });
    assert(wrapped);
    const requests: Request[] = [];
    const host = createAiTransportHost({
      resolveProviderRequestCapabilities,
      buildModelFetch: () => async (input, init) => {
        requests.push(new Request(input, init));
        return new Response(completionChunk("ok", model.id), {
          headers: { "content-type": "text/event-stream" },
        });
      },
    });
    const result = await runWithAiTransportHost(host, async () => {
      const stream = await wrapped(model, context, {
        apiKey: "synthetic-key",
        reasoning: thinkingLevel,
      });
      return stream.result();
    });
    expect(result.stopReason, result.errorMessage).toBe("stop");
    expect(requests).toHaveLength(1);
    const bytes = await requests[0]!.text();
    expect(bytes).toContain(`"messages":${promptBytes}`);
    const body: unknown = JSON.parse(bytes);
    expect(body).toMatchObject({ model: "glm-5.4", tool_stream: true });
    if (effort) {
      expect(body).toHaveProperty("reasoning_effort", effort);
      expect(body).not.toHaveProperty("thinking");
    } else {
      expect(body).not.toHaveProperty("reasoning_effort");
      expect(body).toHaveProperty("thinking", { type: "disabled" });
    }
  }
});
