import fs from "node:fs";
import path from "node:path";
import { assert, afterEach, expect, it, vi } from "vitest";
import { runPublishModelCatalog } from "../../scripts/publish-model-catalog.mts";
import { loadBundledProviderPlugin } from "../../test/helpers/media-generation/bundled-provider-builders.js";
import { writeJsonFile } from "../../test/helpers/temp-repo.js";
import type { ModelProviderConfig } from "../config/types.models.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { prepareModelPricingContext, resolveModelPricing } from "../model-catalog/pricing.js";
import {
  captureRemoteModelCatalogStartupSnapshot,
  prepareRemoteModelCatalogStartupSnapshot,
} from "../model-catalog/remote-overlay.js";
import { setRemoteModelCatalogOverlaySourcesForTest } from "../model-catalog/remote-overlay.test-support.js";
import { refreshRemoteModelCatalog } from "../model-catalog/remote-refresh.js";
import { readRemoteModelCatalogAsync } from "../model-catalog/remote-store.js";
import { withServer } from "../plugin-sdk/test-helpers/http-test-server.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import { withEnvAsync } from "../test-utils/env.js";
import { registerSingleProviderPlugin } from "../test-utils/plugin-registration.js";
import { collectForRetentionCheck } from "../test-utils/retention.js";
import { resolveDecisionModelSetting } from "./decision-model-setting.js";
import { resolveTieredModel } from "./embedded-agent-runner/model-resolution.js";
import { modelDefinition } from "./model-auth.fixtures.test-support.js";
import { prepareCandidateModelProfile } from "./model-profile-selection.js";
import { buildAllowedModelSet } from "./model-selection.js";
import {
  mergeProviders,
  mergeWithExistingProviderSecrets,
  type ExistingProviderConfig,
} from "./models-config.merge.js";
import {
  catalogInput,
  createCatalogFixture,
  HARNESS_ID,
  PROVIDER_ID,
} from "./prepared-model-catalog-worker.test-support.js";
import { loadPreparedModelRuntimeAuth } from "./prepared-model-runtime-auth.js";
import {
  acquireAgentRunPreparedModelRuntime,
  applyRemoteModelCatalogUpdate,
  getPreparedModelRuntimeSnapshot,
  publishPreparedModelRuntimeSnapshot,
} from "./prepared-model-runtime.js";
import { resolvePreparedModelRuntimeOwnerBySnapshot } from "./prepared-model-runtime.owner.js";
import type {
  PreparedModelRuntimeInput,
  PreparedModelRuntimeLease,
} from "./prepared-model-runtime.types.js";
import { startCompletionServer } from "./simple-completion.test-support.js";
import { usePreparedCatalogWorkerFixtures } from "./test-helpers/prepared-model-catalog-worker-fixture.js";

const { makeTempDir } = usePreparedCatalogWorkerFixtures();
afterEach(() => setRemoteModelCatalogOverlaySourcesForTest());

const sourceUrl = "https://catalog-retention.invalid/catalog.json";
const modelCount = 256;
const retentionRoute = {
  api: "openai-completions" as const,
  baseUrl: "https://worker-catalog.invalid/v1",
};

function storedCatalog(revision: number) {
  return {
    id: 1,
    source_url: sourceUrl,
    generated_at: revision,
    min_version: null,
    etag: null,
    last_modified: null,
    checked_at: revision,
    bundle_json: JSON.stringify({
      schemaVersion: 1,
      sourceCommit: "retention-fixture",
      generatedAt: revision,
      providers: {
        [PROVIDER_ID]: {
          ...retentionRoute,
          models: Array.from({ length: modelCount }, (_, index) => ({
            id: `revision-${revision}-${index}`,
            name: `Revision ${revision} model ${index}`,
            contextWindow: 8192,
            maxTokens: 1024,
          })),
        },
      },
      pricing: {},
    }),
  };
}

type References = Record<string, WeakRef<object>>;

async function captureGeneration(
  input: PreparedModelRuntimeInput,
  revision: number,
  leases: Map<number, PreparedModelRuntimeLease>,
): Promise<References> {
  const lease = await acquireAgentRunPreparedModelRuntime(input);
  leases.set(revision, lease);
  const snapshot = getPreparedModelRuntimeSnapshot(input);
  expect(snapshot).toBeDefined();
  const owner = resolvePreparedModelRuntimeOwnerBySnapshot(snapshot!);
  expect(owner).toBeDefined();
  const catalog = await snapshot!.loadFullModelCatalog!({ refresh: true, wait: true });
  const modelId = `revision-${revision}-0`;
  const entry = catalog.entries.find(
    (model) => model.provider === PROVIDER_ID && model.id === modelId,
  );
  const variant = catalog.routeVariants.find(
    (model) => model.provider === PROVIDER_ID && model.id === modelId,
  );
  const runtimeModel = snapshot!.readPublishedModels!()
    ?.get(PROVIDER_ID)
    ?.find((model) => model.id === "sqlite-model");
  const remote = lease.pluginGeneration.remoteCatalog;
  expect(remote?.generatedAt).toBe(revision);
  expect(entry).toBeDefined();
  expect(variant).toBeDefined();
  expect(runtimeModel).toBeDefined();
  expect(remote?.providers[PROVIDER_ID]?.models).toHaveLength(modelCount);
  return {
    owner: new WeakRef(owner!),
    generation: new WeakRef(lease.pluginGeneration),
    remote: new WeakRef(remote!),
    remoteRow: new WeakRef(remote!.providers[PROVIDER_ID]!.models![0]!),
    catalogRow: new WeakRef(entry!),
    routeRow: new WeakRef(variant!),
    runtimeModel: new WeakRef(runtimeModel!),
  };
}

async function releaseLease(leases: Map<number, PreparedModelRuntimeLease>, revision: number) {
  const lease = leases.get(revision);
  leases.delete(revision);
  await lease?.[Symbol.asyncDispose]();
}

function expectLeaseRevision(lease: PreparedModelRuntimeLease, revision: number) {
  lease.run(() => {
    expect(lease.pluginGeneration.remoteCatalog?.generatedAt).toBe(revision);
    expect(
      lease.snapshot.modelCatalog.entries.some(
        (model) => model.provider === PROVIDER_ID && model.id === `revision-${revision}-0`,
      ),
    ).toBe(true);
  });
}

function liveReferences(references: References) {
  const { remote, remoteRow, ...owned } = references;
  return {
    owned: Object.fromEntries(
      Object.entries(owned).map(([name, reference]) => [name, reference.deref() !== undefined]),
    ),
    remote: { root: remote!.deref() !== undefined, row: remoteRow!.deref() !== undefined },
  };
}

it("carries published task facts through HTTP, SQLite and prepared role selection", async () => {
  const fixture = await createCatalogFixture(makeTempDir, 0);
  const route: Pick<ModelProviderConfig, "api" | "baseUrl"> = {
    api: "openai-completions",
    baseUrl: "https://worker-catalog.invalid/v1",
  };
  const nativeBaseUrl = "https://native-worker-catalog.invalid/v1";
  const manifestFile = path.join(fixture.root, "plugin/openclaw.plugin.json");
  const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
  manifest.modelCatalog.providers = {
    [PROVIDER_ID]: {
      ...route,
      models: [{ id: "sqlite-model" }, { id: "native", baseUrl: nativeBaseUrl }],
    },
  };
  manifest.modelCatalog.discovery = { [PROVIDER_ID]: "static" };
  writeJsonFile(manifestFile, manifest);
  const inference = {
    chat: false,
    decision: {
      protocol: "fixture.decisions",
      input: ["text"],
      questions: { boolean: { probabilities: "boolean", abstention: true } },
      limits: { maxQuestions: 32 },
      billing: { unit: "tokens", source: "provider-catalog", usdPerMillion: { input: 0 } },
    },
  };
  const publisherRoot = path.join(fixture.root, "publisher");
  writeJsonFile(path.join(publisherRoot, "extensions/fixture/openclaw.plugin.json"), {
    providers: ["anthropic", "openai", PROVIDER_ID],
    modelCatalog: {
      providers: {
        anthropic: { models: [{ id: "chat-a" }] },
        openai: { models: Array.from({ length: 199 }, (_, i) => ({ id: `chat-${i}` })) },
        [PROVIDER_ID]: {
          ...route,
          models: [
            { id: "native", baseUrl: nativeBaseUrl, inference },
            { id: "dual", inference: { ...inference, chat: true } },
            { id: "free" },
            { id: "unknown" },
          ],
        },
      },
    },
    modelPricing: { providers: { [PROVIDER_ID]: { openCode: { provider: "upstream" } } } },
  });
  writeJsonFile(path.join(publisherRoot, "scripts/lib/recommended-models.json"), []);
  await runPublishModelCatalog({
    rootDir: publisherRoot,
    sourceCommit: "fixture",
    args: ["--pricing", "--out", "v1.json", "--out-v3", "v3.json"],
    fetchImpl: async (url) => {
      if (url !== "https://models.opencode.ai/api.json") {
        throw new Error("unexpected publisher source");
      }
      return Response.json({
        upstream: {
          id: "upstream",
          models: { free: { id: "free", cost: { input: 0, output: 0 } } },
        },
      });
    },
  });
  const bytes = fs.readFileSync(path.join(publisherRoot, "v3.json"));
  await withServer(
    (_request, response) => {
      response.writeHead(200, { "content-type": "application/json", etag: '"task-catalog"' });
      response.end(bytes);
    },
    async (baseUrl) => {
      const config: OpenClawConfig = {
        ...fixture.config,
        agents: {
          defaults: {
            ...fixture.config.agents.defaults,
            decisionModel: `${PROVIDER_ID}/native`,
            models: {
              ...fixture.config.agents.defaults.models,
              [`${PROVIDER_ID}/dual`]: { agentRuntime: { id: HARNESS_ID } },
            },
          },
        },
        models: {
          catalogRefresh: { url: `${baseUrl}/v3.json` },
          providers: {
            [PROVIDER_ID]: {
              ...route,
              models: [
                {
                  id: "dual",
                  name: "Dual",
                  reasoning: false,
                  input: ["text"],
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                  contextWindow: 8192,
                  maxTokens: 1024,
                },
              ],
            },
          },
        },
      };
      await withEnvAsync(fixture.env, async () => {
        setRemoteModelCatalogOverlaySourcesForTest({ bundledGeneratedAt: () => 1 });
        expect(await prepareRemoteModelCatalogStartupSnapshot()).toBeNull();
        const input = catalogInput({ ...fixture, config });
        const before = await publishPreparedModelRuntimeSnapshot(input, {
          provenance: "configured",
          catalogMode: "static",
        });
        expect(before.modelCatalog.entries.some((row) => row.id === "native")).toBe(false);
        expect(await refreshRemoteModelCatalog({ config, force: true })).toMatchObject({
          status: "updated",
          models: 204,
        });
        expect(captureRemoteModelCatalogStartupSnapshot()).toBeNull();
        expect(await applyRemoteModelCatalogUpdate(() => config)).toBe("published");
        await using lease = await acquireAgentRunPreparedModelRuntime(input);
        await lease.run(async () => {
          const rows = lease.snapshot.modelCatalog.entries;
          expect(rows.find((row) => row.id === "native")?.inference).toEqual(inference);
          expect(rows.find((row) => row.id === "dual")?.inference).toEqual({
            ...inference,
            chat: true,
          });
          const allowed = buildAllowedModelSet({
            cfg: config,
            catalog: rows,
            defaultProvider: PROVIDER_ID,
            manifestPlugins: lease.snapshot.metadataSnapshot,
          });
          expect(allowed.allowedCatalog.some((row) => row.id === "native")).toBe(false);
          expect(allowed.allowedCatalog.some((row) => row.id === "dual")).toBe(true);
          expect(resolveDecisionModelSetting(config)).toEqual({
            provider: PROVIDER_ID,
            model: "native",
          });
          const pricing = await prepareModelPricingContext(config);
          expect(resolveModelPricing(pricing, `${PROVIDER_ID}/free`)).toMatchObject({
            input: 0,
            output: 0,
          });
          expect(resolveModelPricing(pricing, `${PROVIDER_ID}/unknown`)).toBeUndefined();
        });
        const stored = await readRemoteModelCatalogAsync(captureOpenClawStateWorkerContext());
        const persisted = JSON.parse(stored!.bundle_json);
        expect(persisted.schemaVersion).toBe(3);
        expect(
          persisted.models.find((row: { id: string }) => row.id === "native").inference,
        ).toEqual(inference);
      });
    },
  );
});

it("releases remote catalog predecessors while the current publication and its callbacks remain live", async () => {
  const fixture = await createCatalogFixture(makeTempDir, 0);
  const manifestPath = path.join(fixture.root, "plugin/openclaw.plugin.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  manifest.modelCatalog.providers = {
    [PROVIDER_ID]: { ...retentionRoute, models: [{ id: "sqlite-model" }] },
  };
  manifest.modelCatalog.discovery = { [PROVIDER_ID]: "static" };
  fs.writeFileSync(manifestPath, JSON.stringify(manifest), "utf8");
  await withEnvAsync(fixture.env, async () => {
    const config: OpenClawConfig = {
      ...fixture.config,
      models: { catalogRefresh: { url: sourceUrl } },
    };
    const input = catalogInput({ ...fixture, config });
    const leases = new Map<number, PreparedModelRuntimeLease>();
    let stored: ReturnType<typeof storedCatalog> | undefined;
    setRemoteModelCatalogOverlaySourcesForTest({
      bundledGeneratedAt: () => 1,
      readStoredCatalog: () => stored,
    });
    try {
      expect(await prepareRemoteModelCatalogStartupSnapshot({ env: fixture.env })).toBeNull();
      await publishPreparedModelRuntimeSnapshot(input, {
        provenance: "configured",
        catalogMode: "static",
      });
      const adopt = async (revision: number) => {
        stored = storedCatalog(revision);
        expect(await applyRemoteModelCatalogUpdate(() => config)).toBe("published");
        expect(captureRemoteModelCatalogStartupSnapshot()?.generatedAt).toBe(revision);
        return captureGeneration(input, revision, leases);
      };
      const a = await adopt(100);
      const b = await adopt(200);
      expect(b.runtimeModel!.deref()).not.toBe(a.runtimeModel!.deref());
      expectLeaseRevision(leases.get(100)!, 100);
      expectLeaseRevision(leases.get(200)!, 200);
      await releaseLease(leases, 100);
      vi.clearAllMocks();
      await collectForRetentionCheck("remote-publication-a-b");
      const afterB = { a: liveReferences(a), b: liveReferences(b) };
      await leases.get(200)!.run(async () => {
        const snapshot = leases.get(200)!.snapshot;
        const catalog = await snapshot.loadFullModelCatalog!({ refresh: true, wait: true });
        expect(
          catalog.entries.some(
            (row) => row.provider === PROVIDER_ID && row.id === "revision-200-0",
          ),
        ).toBe(true);
        await expect(
          loadPreparedModelRuntimeAuth(snapshot, { providerIds: [PROVIDER_ID] }),
        ).resolves.toMatchObject({ authStore: { version: 1 } });
      });

      const c = await adopt(300);
      expect(c.runtimeModel!.deref()).not.toBe(b.runtimeModel!.deref());
      expectLeaseRevision(leases.get(200)!, 200);
      expectLeaseRevision(leases.get(300)!, 300);
      await releaseLease(leases, 200);
      vi.clearAllMocks();
      await collectForRetentionCheck("remote-publication-a-b-c");
      const afterC = { a: liveReferences(a), b: liveReferences(b), c: liveReferences(c) };

      expect(getPreparedModelRuntimeSnapshot(input)?.isCurrent()).toBe(true);
      const released = Object.fromEntries(Object.keys(afterB.a.owned).map((name) => [name, false]));
      const retained = Object.fromEntries(Object.keys(afterB.b.owned).map((name) => [name, true]));
      expect(afterB.b).toEqual({ owned: retained, remote: { root: true, row: true } });
      expect(afterC.c).toEqual({ owned: retained, remote: { root: true, row: true } });
      expect({ afterB: afterB.a.owned, a: afterC.a.owned, b: afterC.b.owned }).toEqual({
        afterB: released,
        a: released,
        b: released,
      });
      expect([afterB.a.remote, afterC.a.remote, afterC.b.remote]).toEqual(
        Array.from({ length: 3 }, () => ({ root: false, row: false })),
      );
    } finally {
      await Promise.all([...leases.keys()].map((revision) => releaseLease(leases, revision)));
    }
  });
});

it("relists an unchanged provider when a running Gateway adopts a hosted catalog", async () => {
  const fixture = await createCatalogFixture(makeTempDir, 0);
  let requests = 0;
  let unavailable = false;
  await using server = await startCompletionServer((_req, res) => {
    requests++;
    if (unavailable) {
      res.writeHead(503).end();
      return;
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ data: [{ id: "local", context_length: 524_288 }] }));
  });
  await withEnvAsync(fixture.env, async () => {
    const config: OpenClawConfig = {
      ...fixture.config,
      models: {
        catalogRefresh: { url: sourceUrl },
        providers: {
          custom: {
            auth: "none",
            api: "openai-completions",
            baseUrl: server.baseUrl,
            models: [modelDefinition("local")],
          },
        },
      },
    };
    const input = catalogInput({ ...fixture, config });
    const hosted: { stored?: ReturnType<typeof storedCatalog> } = {};
    setRemoteModelCatalogOverlaySourcesForTest({
      bundledGeneratedAt: () => 1,
      readStoredCatalog: () => hosted.stored,
    });
    expect(await prepareRemoteModelCatalogStartupSnapshot({ env: fixture.env })).toBeNull();
    const listings = () => fs.readFileSync(fixture.marker, "utf8").split("start\n").length - 1;
    const published = await publishPreparedModelRuntimeSnapshot(input, {
      provenance: "configured",
      catalogMode: "static",
    });
    const startup = published.loadFullModelCatalog!({ changedOnly: true, wait: true });
    const startupProviders = published.modelCatalog.pendingProviders;
    await startup;
    expect(startupProviders ?? []).not.toContain("custom");
    expect(requests).toBe(0);
    const refresh = published.loadFullModelCatalog!({ refresh: true, wait: true });
    const refreshProviders = published.modelCatalog.pendingProviders;
    const refreshed = await refresh;
    expect(refreshProviders).toContain("custom");
    expect(refreshed.pendingProviders).toBeUndefined();
    expect(requests).toBe(1);
    const before = listings();

    hosted.stored = storedCatalog(100);
    expect(await applyRemoteModelCatalogUpdate(() => config)).toBe("published");
    expect(listings()).toBe(before + 1);
    const { entries: rows } = await getPreparedModelRuntimeSnapshot(input)!.loadFullModelCatalog!();
    expect(rows.some((row) => row.id.startsWith(`proof-refresh-${before + 1}-`))).toBe(true);
    expect(requests).toBe(1);
    expect(rows.find((row) => row.provider === "custom")?.contextWindow).toBe(524_288);
    expect(listings()).toBe(before + 1);

    unavailable = true;
    const failed = await getPreparedModelRuntimeSnapshot(input)!.loadFullModelCatalog!({
      refresh: true,
      wait: true,
      providerIds: ["custom"],
    });
    expect(requests).toBe(2);
    expect(failed.providerOutcomes).toContainEqual(
      expect.objectContaining({ provider: "custom", status: "unavailable" }),
    );
    expect(failed.entries.find((row) => row.provider === "custom")?.contextWindow).toBe(524_288);
  });
});

it("admits a refreshed custom chat size without replacing a configured window", async () => {
  const fixture = await createCatalogFixture(makeTempDir, 0);
  const requests: string[] = [];
  let parameterCount: number | undefined;
  let unavailable = false;
  await using server = await startCompletionServer((req, res) => {
    requests.push(req.url ?? "");
    if (unavailable) {
      res.writeHead(503).end();
      return;
    }
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({
        data: [
          { id: "local", max_model_len: 4096, parameterCount, model_type: "llm" },
          { id: "local", model_type: "embedding", parameterCount: 7_000_000_000 },
          { id: "local", enabled: false, parameterCount: 7_000_000_000 },
          { id: "local", archived: true, parameterCount: 7_000_000_000 },
          { id: "negative", inference: { chat: false }, parameterCount: 500_000_000 },
          { id: "negative", parameterCount: 500_000_000 },
          { id: "ambiguous", parameterCount: 500_000_000 },
          { id: "ambiguous", parameterCount: 70_000_000_000 },
          { id: "embedding", model_type: "embedding", parameterCount: 500_000_000 },
          { id: "formatted", parameterCount: "500000000" },
        ],
      }),
    );
  });
  await withEnvAsync(fixture.env, async () => {
    const model = modelDefinition("local", { contextWindow: 128_000 });
    const unsupported = ["ambiguous", "embedding", "formatted", "negative"];
    const config: OpenClawConfig = {
      ...fixture.config,
      models: {
        providers: {
          custom: {
            auth: "none",
            api: "openai-completions",
            baseUrl: server.baseUrl,
            models: [
              model,
              ...unsupported.map((id) => modelDefinition(id, { contextWindow: 128_000 })),
            ],
          },
        },
      },
    };
    const input = catalogInput({ ...fixture, config });
    const published = await publishPreparedModelRuntimeSnapshot(input, {
      provenance: "configured",
      catalogMode: "static",
    });
    expect(requests).toEqual([]);
    const route = { provider: "custom", modelId: "local" };
    let previous: ReturnType<typeof prepareCandidateModelProfile> | undefined;
    for (const [total, failed, size] of [
      [500_000_000, false, "tiny"],
      [500_000_000, true, "tiny"],
      [70_000_000_000, false, "large"],
      [undefined, false, undefined],
    ] as const) {
      parameterCount = total;
      unavailable = failed;
      const catalog = await published.loadFullModelCatalog!({
        refresh: true,
        wait: true,
        providerIds: [route.provider],
      });
      expect(catalog.providerOutcomes).toContainEqual(
        expect.objectContaining({
          provider: route.provider,
          status: failed ? "unavailable" : "ready",
        }),
      );
      const row = catalog.entries.find(
        (entry) => entry.provider === route.provider && entry.id === route.modelId,
      );
      expect(row?.contextWindow).toBe(128_000);
      expect(row?.parameterCount).toBe(total);
      for (const id of unsupported) {
        const rejected = catalog.entries.find(
          (entry) => entry.provider === route.provider && entry.id === id,
        );
        expect(rejected?.contextWindow).toBe(128_000);
        expect(rejected?.parameterCount).toBeUndefined();
      }
      await using lease = await acquireAgentRunPreparedModelRuntime(input);
      await lease.run(async () => {
        const { resolution } = await resolveTieredModel({
          ...route,
          config,
          agentDir: input.agentDir,
          workspaceDir: fixture.workspaceDir,
          preparedModelRuntime: lease.snapshot,
        });
        expect(resolution.modelRegistry.find(route.provider, route.modelId)?.parameterCount).toBe(
          total,
        );
        expect(resolution.model?.contextWindow).toBe(128_000);
        expect(resolution.model?.parameterCount).toBe(total);
        previous = prepareCandidateModelProfile({
          ...route,
          config,
          runtime: "openclaw",
          previous,
          wireModelId: resolution.model?.id,
          selectedModel: resolution.model,
        });
        expect(previous.modelProfile.resolved.context.modelSizeClass).toBe(size);
      });
    }
    expect(model).toEqual(modelDefinition("local", { contextWindow: 128_000 }));
    expect(requests).toEqual(Array(4).fill("/v1/models"));
  });
});

it("carries registered HF chat size through provider merges and profile selection", async ({
  onTestFinished,
}) => {
  const provider = await registerSingleProviderPlugin(
    await loadBundledProviderPlugin("huggingface"),
  );
  assert(provider.catalog);
  const saved: Record<string, ExistingProviderConfig> = {};
  let previous: ReturnType<typeof prepareCandidateModelProfile> | undefined;
  const admitted: ReturnType<typeof prepareCandidateModelProfile>[] = [];
  const id = "test/chat-4B";
  const explicit = {
    huggingface: {
      baseUrl: "https://router.huggingface.co/v1",
      models: [modelDefinition(id, { contextWindow: 32768 })],
    },
  };
  const request = vi
    .spyOn(globalThis, "fetch")
    .mockRejectedValue(new Error("unexpected extra request"));
  onTestFinished(() => {
    request.mockRestore();
  });
  const small = 4_000_000_000;
  const large = 70_000_000_000;
  const ctx: Parameters<typeof provider.catalog.run>[0] = {
    config: { models: { providers: explicit } },
    env: {},
    resolveProviderApiKey: () => ({ apiKey: "fixture", discoveryApiKey: "fixture" }),
    resolveProviderAuth: () => ({ apiKey: undefined, mode: "none", source: "none" }),
  };
  for (const [counts, expected] of [
    [[small, small], small],
    [[large, small], undefined],
    [[large], large],
    [[undefined], undefined],
  ] as const) {
    const data = counts.map((parameterCount) => ({
      id,
      type: "chat",
      parameterCount,
      architecture: { input_modalities: ["text"], output_modalities: ["text"] },
      providers: [{ context_length: 65536 }],
    }));
    request.mockResolvedValueOnce(Response.json({ data }));
    const result = await provider.catalog.run(ctx);
    assert(result && "provider" in result);
    expect(result.provider.models).toMatchObject([{ id, contextWindow: 65536 }]);
    expect(result.provider.models[0]?.parameterCount).toBe(expected);
    const merged = mergeWithExistingProviderSecrets({
      declarations: explicit,
      nextProviders: mergeProviders({ implicit: { huggingface: result.provider }, explicit }),
      existingProviders: saved,
      secretRefManagedProviders: new Set(),
    });
    assert(merged.huggingface);
    const { apiKey, ...route } = merged.huggingface;
    assert(apiKey === undefined || typeof apiKey === "string");
    saved.huggingface = { ...route, apiKey };
    const row = saved.huggingface.models[0];
    expect(row?.contextWindow).toBe(32768);
    expect(row?.parameterCount).toBe(expected);
    const next = prepareCandidateModelProfile({
      provider: "huggingface",
      modelId: id,
      wireModelId: row?.id,
      runtime: "openclaw",
      previous,
      selectedModel: row,
    });
    expect(next).not.toBe(previous);
    previous = next;
    admitted.push(next);
  }
  expect(request).toHaveBeenCalledTimes(4);
  // A later refresh must not rewrite a previously admitted turn.
  expect(admitted.map((value) => value.modelProfile.resolved.context.modelSizeClass)).toEqual([
    "small",
    undefined,
    "large",
    undefined,
  ]);
});

it("keeps HF policy suffixes on the wire while using the router's base size", async () => {
  const fixture = await createCatalogFixture(makeTempDir, 0, {
    OPENCLAW_DISABLE_BUNDLED_PLUGINS: undefined,
  });
  const provider = "huggingface";
  const id = "test/chat";
  await withEnvAsync(fixture.env, async () => {
    const admitted: ReturnType<typeof prepareCandidateModelProfile>[] = [];
    for (const parameterCount of [4_000_000_000, 70_000_000_000, undefined]) {
      const config: OpenClawConfig = {
        plugins: {
          allow: [provider],
          entries: { huggingface: { enabled: true, config: { discovery: { enabled: false } } } },
        },
        models: {
          providers: {
            huggingface: {
              auth: "none",
              api: "openai-completions",
              baseUrl: "https://router.huggingface.co/v1",
              models: [modelDefinition(id, { contextWindow: 65536, parameterCount })],
            },
          },
        },
      };
      const input = catalogInput({ ...fixture, config });
      await publishPreparedModelRuntimeSnapshot(input, {
        provenance: "configured",
        catalogMode: "static",
      });
      await using lease = await acquireAgentRunPreparedModelRuntime(input);
      await lease.run(async () => {
        for (const suffix of ["fastest", "cheapest"]) {
          const modelId = id + ":" + suffix;
          const { resolution } = await resolveTieredModel({
            provider,
            modelId,
            config,
            agentDir: input.agentDir,
            workspaceDir: fixture.workspaceDir,
            preparedModelRuntime: lease.snapshot,
          });
          expect(resolution.modelRegistry.find(provider, id)?.parameterCount).toBe(parameterCount);
          expect(resolution.model?.id).toBe(modelId);
          expect(resolution.model?.parameterCount).toBe(parameterCount);
          admitted.push(
            prepareCandidateModelProfile({
              provider,
              modelId,
              config,
              runtime: "openclaw",
              wireModelId: resolution.model?.id,
              selectedModel: resolution.model,
            }),
          );
        }
      });
    }
    expect(admitted.map((value) => value.modelProfile.resolved.context.modelSizeClass)).toEqual([
      "small",
      "small",
      "large",
      "large",
      undefined,
      undefined,
    ]);
  });
});
