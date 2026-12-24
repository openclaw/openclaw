import assert from "node:assert/strict";
import path from "node:path";
import { createAiTransportHost, runWithAiTransportHost } from "@openclaw/ai";
import { createOpenAICompletionsTransportStreamFn } from "@openclaw/ai/transports";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { loadBundledProviderPlugin } from "../../../test/helpers/media-generation/bundled-provider-builders.js";
import {
  clearLiveCatalogCacheForTests,
  type LiveModelCatalogFetchGuard,
} from "../../plugin-sdk/provider-catalog-live-runtime.js";
import { createPluginRecord } from "../../plugins/loader-records.js";
import { loadPluginMetadataSnapshot } from "../../plugins/plugin-metadata-snapshot.js";
import { runProviderCatalog, runProviderStaticCatalog } from "../../plugins/provider-discovery.js";
import { captureProfileDefaultSources } from "../../plugins/provider-manifest-defaults.js";
import type { ProviderRuntimeModel } from "../../plugins/provider-runtime-model.types.js";
import { createTestPluginRegistry } from "../../plugins/registry-runtime.test-helpers.js";
import { disposePluginRegistryInstances } from "../../plugins/runtime.js";
import type { ProviderPlugin } from "../../plugins/types.js";
import { requireRegisteredProvider } from "../../test-utils/plugin-registration.js";
import { prepareCandidateModelProfile } from "../model-profile-selection.js";
import {
  prepareThinkingAttemptFixture,
  prepareThinkingProfileFixture,
} from "../model-profile-thinking.test-support.js";
import { resolveThinkingSelectionCore } from "../model-thinking-default-core.js";
import { completionChunk, completionContext } from "../simple-completion.test-support.js";
import { buildInlineProviderModels, completeInlineProviderModel } from "./model.inline-provider.js";
import { createBundledStaticCatalogModelResolver } from "./model.static-catalog.js";
import { resolveAttemptThinkLevel } from "./run/runtime-resolution.js";
import { prepareEmbeddedThinking, type ThinkLevel } from "./utils.js";

const catalogFetch = vi.hoisted(() => vi.fn<LiveModelCatalogFetchGuard>());
vi.mock("../../plugin-sdk/ssrf-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugin-sdk/ssrf-runtime.js")>()),
  fetchWithSsrFGuard: catalogFetch,
}));

afterEach(() => {
  catalogFetch.mockReset();
  clearLiveCatalogCacheForTests();
});

async function registerTencent() {
  const cfg = { plugins: { allow: ["tencent"], entries: { tencent: { enabled: true } } } };
  const metadataSnapshot = loadPluginMetadataSnapshot({
    config: cfg,
    env: { OPENCLAW_BUNDLED_PLUGINS_DIR: path.resolve(import.meta.dirname, "../../../extensions") },
    installRecords: {},
    allowCurrent: false,
    pluginIds: ["tencent"],
  });
  const manifest = metadataSnapshot.byPluginId.get("tencent");
  assert(manifest?.origin === "bundled");
  const cold = createBundledStaticCatalogModelResolver({
    cfg,
    metadataSnapshot,
    includeRuntimeDiscovery: true,
  });
  const fixture = createTestPluginRegistry();
  onTestFinished(async () => {
    await disposePluginRegistryInstances(fixture.registry);
  });
  const record = createPluginRecord({
    ...manifest,
    enabled: true,
    providerIds: manifest.providers,
    configSchema: Boolean(manifest.configSchema),
  });
  fixture.registry.plugins.push(record);
  const plugin = await loadBundledProviderPlugin("tencent");
  plugin.register(fixture.createApi(record, { config: cfg }));
  return { cold, providers: fixture.registry.providers.map(({ provider }) => provider) };
}

async function expectCompletion(
  owner: ProviderPlugin,
  model: ProviderRuntimeModel,
  level: ThinkLevel,
  effort: string,
) {
  const { providerThinkingLevel: thinkingLevel, agentCoreThinkingLevel } = prepareEmbeddedThinking(
    level,
    model,
  );
  const wrapped = owner.wrapStreamFn?.({
    provider: owner.id,
    modelId: model.id,
    model,
    thinkingLevel,
    streamFn: createOpenAICompletionsTransportStreamFn(),
  });
  assert(wrapped);
  const requests: Request[] = [];
  const host = createAiTransportHost({
    buildModelFetch: () => async (input, init) => {
      requests.push(new Request(input, init));
      return new Response(completionChunk("ok", model.id), {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  const result = await runWithAiTransportHost(host, async () => {
    const stream = await wrapped(model, completionContext(), {
      apiKey: "synthetic-key",
      reasoning: agentCoreThinkingLevel,
    });
    return stream.result();
  });
  expect(result.stopReason, result.errorMessage).toBe("stop");
  expect(requests).toHaveLength(1);
  const request = expectDefined(requests[0], "Tencent completion");
  expect(request.method).toBe("POST");
  expect(request.url).toBe(`${model.baseUrl}/chat/completions`);
  const body: unknown = await request.json();
  expect(body).toMatchObject({ model: model.id, reasoning_effort: effort, stream: true });
  expect(body).not.toHaveProperty("thinking");
}

it.each([
  {
    provider: "tencent-tokenhub",
    sibling: "tencent-tokenplan",
    profileId: "openclaw/tencent-tokenhub-hy4",
    baseUrl: "https://tokenhub.tencentmaas.com/v1",
  },
  {
    provider: "tencent-tokenplan",
    sibling: "tencent-tokenhub",
    profileId: "openclaw/tencent-tokenplan-hy4",
    baseUrl: "https://api.lkeap.cloud.tencent.com/plan/v3",
  },
])(
  "carries only the exact $provider HY4 defaults to completions",
  async ({ provider, sibling, profileId, baseUrl }) => {
    const { cold, providers } = await registerTencent();
    const owner = requireRegisteredProvider(providers, provider);
    const registered = await runProviderStaticCatalog({ provider: owner });
    const other = await runProviderStaticCatalog({
      provider: requireRegisteredProvider(providers, sibling),
    });
    assert(registered && "provider" in registered && other && "provider" in other);
    const exact = ["hy4", "hy4-flash"];
    const listed = [...exact, "hy4-foo", "hy4-flash-2030", "hy4-preview", "hy3"];
    clearLiveCatalogCacheForTests();
    const url = `${baseUrl}/models`;
    const release = vi.fn(async () => {});
    catalogFetch.mockResolvedValueOnce({
      response: Response.json({ data: listed.map((id) => ({ id })) }),
      finalUrl: url,
      release,
    });
    const live = await runProviderCatalog({
      provider: owner,
      config: {},
      env: {},
      resolveProviderApiKey: () => ({ apiKey: "synthetic-key" }),
      resolveProviderAuth: () => ({ apiKey: undefined, mode: "none", source: "none" }),
    });
    expect(catalogFetch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ url }));
    expect(release).toHaveBeenCalledOnce();
    assert(live && "provider" in live);
    const config = live.provider;
    const models = buildInlineProviderModels({ [provider]: config }).map((row) =>
      completeInlineProviderModel(row, config),
    );
    expect(models.map(({ id }) => id).toSorted()).toEqual(listed.toSorted());
    for (const row of models.filter(({ id }) => !exact.includes(id))) {
      const inferred = row.id === "hy4-foo" || row.id === "hy4-flash-2030";
      expect(row.compat?.defaultThinkingLevel).toBe(inferred ? "high" : undefined);
      expect(captureProfileDefaultSources([row.compat])).toEqual([]);
      const candidate = prepareCandidateModelProfile({
        provider,
        modelId: row.id,
        runtime: "openclaw",
      });
      expect(candidate.modelProfile.resolved.profileId).not.toBe(profileId);
    }

    for (const modelId of exact) {
      const model = expectDefined(
        models.find((row) => row.id === modelId),
        modelId,
      );
      expect(model).toMatchObject({ provider, baseUrl, api: "openai-completions" });
      const staticRow = expectDefined(
        registered.provider.models.find((row) => row.id === modelId),
        modelId,
      );
      const peer = expectDefined(
        other.provider.models.find((row) => row.id === modelId),
        modelId,
      );
      const [peerSource] = captureProfileDefaultSources([peer.compat]);
      expect(peer.compat?.defaultThinkingLevel).toBe("high");
      const siblingId = `openclaw/${sibling}-hy4`;
      expect(peerSource?.profileId).toBe(siblingId);
      const identity = { provider, modelId, wireModelId: model.id };
      const candidate = { ...identity, runtime: "openclaw" };
      const siblingProfile = prepareCandidateModelProfile({ ...candidate, provider: sibling });
      expect(siblingProfile.modelProfile.resolved.profileId).toBe(siblingId);
      for (const row of [expectDefined(cold(identity), modelId), staticRow, model]) {
        expect(row.compat?.defaultThinkingLevel).toBe("high");
        expect(captureProfileDefaultSources([row.compat])).toStrictEqual([
          {
            profileId,
            pluginId: "tencent",
            providerCatalogEntry: "./provider-discovery.ts",
            packagedProviderCatalogEntry: "./dist/provider-discovery.js",
            provider,
            model: modelId,
            scope: "catalog",
            defaultThinkingLevel: "high",
          },
        ]);
      }
      const prepared = prepareCandidateModelProfile({
        ...candidate,
        selectedModel: model,
        modelParams: model.params,
      });
      expect(prepared.modelProfile.resolved).toMatchObject({
        profileId,
        selection: { source: "model" },
        origins: { "/behavior/chat/defaults/reasoning/level": { profileId, inherited: false } },
      });
      const alternate = prepareThinkingProfileFixture({ ...identity, level: "off" });
      const startup = { provider, modelId, model, agentRuntime: "openclaw" };
      expect(resolveAttemptThinkLevel(prepareThinkingAttemptFixture(startup))).toBe("medium");
      expect(
        resolveAttemptThinkLevel(
          prepareThinkingAttemptFixture({ ...startup, preparedModelProfile: prepared }),
        ),
      ).toBe("medium");
      const configured = { agents: { defaults: { thinkingDefault: "low" as const } } };
      for (const [preparedModelProfile, cfg, level, expected, effort, attributed] of [
        [prepared, {}, undefined, "high", "high", true],
        [alternate, {}, undefined, "off", "none", true],
        [alternate, configured, undefined, "low", "high", false],
        [prepared, configured, "off", "off", "none", false],
      ] as const) {
        const selected = resolveThinkingSelectionCore({
          provider,
          model: modelId,
          agentRuntime: startup.agentRuntime,
          catalog: [model],
          preparedModelProfile,
          cfg,
          level,
        });
        expect(selected).toStrictEqual({
          requestedLevel: expected,
          level: expected,
          supported: true,
          ...(attributed ? { requestedProfileDefault: true } : {}),
        });
        const initial = resolveAttemptThinkLevel(
          prepareThinkingAttemptFixture({
            ...startup,
            preparedModelProfile,
            admittedLevel: selected.level,
            config: cfg,
          }),
        );
        expect(initial).toBe(expected);
        await expectCompletion(owner, model, initial, effort);
      }
    }
  },
);
