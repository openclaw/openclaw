import fs from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { createVerifiedSqliteSnapshot } from "../infra/sqlite-snapshot.js";
import { loadPluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.js";
import { withEnv } from "../test-utils/env.js";
import {
  createFailedOAuthRefreshFence,
  createOAuthRefreshFence,
} from "./auth-profiles/oauth-refresh-marker.js";
import { saveAuthProfileStore } from "./auth-profiles/store-runtime.js";
import { apiKey, authStore, model } from "./model-catalog-fixtures.test-support.js";
import type { ModelCatalogSnapshot } from "./model-catalog.types.js";
import { loadPersistedPluginModelCatalogs } from "./plugin-model-catalog-execution.js";
import {
  encodePluginModelCatalogRelativePath,
  PLUGIN_MODEL_CATALOG_GENERATED_BY,
  replacePersistedPluginModelCatalogs,
} from "./plugin-model-catalog.js";
import { createPreparedModelCatalogWorker } from "./prepared-model-catalog-worker.js";
import {
  EXTERNAL_AUTH_PATH_ENV,
  PROVIDER_ID,
  PLUGIN_ID,
  makeCatalogAgentFacts,
  catalogEntry,
  catalogInput,
  createCatalogFixture,
  startCatalogBuild,
} from "./prepared-model-catalog-worker.test-support.js";
import { retainPreparedPluginGeneration } from "./prepared-model-runtime.plugin-lifetime.js";
import { usePreparedCatalogWorkerFixtures } from "./test-helpers/prepared-model-catalog-worker-fixture.js";

const { makeTempDir, readCatalogWorkers, retireAfterTest } = usePreparedCatalogWorkerFixtures();

it.each([
  ["merge", "allowed", true],
  ["replace", "allowed", false],
  ["merge", "proxy", false],
  ["merge", "disabled", false],
  ["merge", "memory-core", false],
] as const)(
  "tracks inline-key discovery outside the default model on restart in %s mode (%s)",
  async (mode, source, pendingExpected) => {
    const fixture = await createCatalogFixture(makeTempDir, 0, { [EXTERNAL_AUTH_PATH_ENV]: "" });
    const provider = source === "memory-core" ? source : PROVIDER_ID;
    if (source === "disabled") {
      fixture.config.plugins.entries[PLUGIN_ID] = { enabled: false };
    }
    if (source === "memory-core") {
      const root = path.join(fixture.root, "memory-core");
      fs.mkdirSync(root);
      const entry = path.join(root, "index.cjs");
      fs.writeFileSync(entry, 'module.exports = { id: "memory-core", register() {} };');
      fs.writeFileSync(
        path.join(root, "openclaw.plugin.json"),
        JSON.stringify({
          id: source,
          kind: "memory",
          configSchema: { type: "object", properties: {} },
        }),
      );
      fixture.config.plugins.allow.push(source);
      fixture.config.plugins.load.paths.push(entry);
      fixture.config.plugins.entries[source] = { enabled: true };
    }
    if (source === "proxy") {
      const manifestPath = path.join(fixture.root, "plugin", "openclaw.plugin.json");
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      manifest.providerEndpoints = [
        { endpointClass: "fixture", hosts: ["worker-catalog.invalid"] },
      ];
      fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    }
    const input = catalogInput(fixture, {
      config: {
        ...fixture.config,
        agents: { defaults: { model: "other/selected" } },
        models: {
          mode,
          providers: {
            [provider]: {
              api: "openai-completions",
              baseUrl:
                source === "proxy"
                  ? "https://proxy.example.test/v1"
                  : "https://worker-catalog.invalid/v1",
              apiKey: "fixture-key-not-real",
              models: [model("authored")],
            },
          },
        },
      },
    });
    const retirement = new AbortController();
    retireAfterTest(() => retirement.abort());
    const { pending } = startCatalogBuild(input, retirement, { provenance: "standalone" });
    const build = (await pending)[0]!;
    retireAfterTest(retainPreparedPluginGeneration(build.pluginGeneration));
    for (const demand of [{ changedOnly: true }, { refresh: true }]) {
      const discovery = build.snapshot.loadFullModelCatalog!({ ...demand, wait: true });
      const pendingProviders = build.snapshot.modelCatalog.pendingProviders;
      const catalog = await discovery;
      expect(pendingProviders).toEqual(pendingExpected ? [provider] : undefined);
      if (pendingExpected) {
        expect(catalog.entries).toContainEqual(catalogEntry("plugin-generation-v1"));
      } else {
        expect(catalog.entries).toContainEqual(
          expect.objectContaining({ provider, id: "authored" }),
        );
      }
      expect(catalog.pendingProviders).toBeUndefined();
    }
  },
);

it("keeps a discovered model after a restart whose sign-in has ended", async () => {
  const fixture = await createCatalogFixture(
    makeTempDir,
    0,
    { [EXTERNAL_AUTH_PATH_ENV]: "" },
    { catalogControl: true },
  );
  withEnv(fixture.env, () =>
    saveAuthProfileStore(
      authStore({ [`${PROVIDER_ID}:legacy`]: apiKey(PROVIDER_ID, "legacy-worker-key-not-real") }),
      fixture.agentDir,
    ),
  );
  const input = catalogInput(fixture);
  const learned = (catalog: ModelCatalogSnapshot) =>
    catalog.entries.some(({ provider, id }) => provider === PROVIDER_ID && id === "Learned");
  const start = async () => {
    const retirement = new AbortController();
    retireAfterTest(() => retirement.abort());
    const build = (
      await startCatalogBuild(input, retirement, { provenance: "standalone" }).pending
    )[0]!;
    retireAfterTest(retainPreparedPluginGeneration(build.pluginGeneration));
    return { snapshot: build.snapshot, retirement };
  };

  const first = await start();
  expect(learned(await first.snapshot.loadFullModelCatalog!({ refresh: true }))).toBe(true);
  first.retirement.abort();

  const profileId = `${PROVIDER_ID}:me@example.test`;
  withEnv(fixture.env, () =>
    saveAuthProfileStore(
      authStore({
        [profileId]: createFailedOAuthRefreshFence(
          createOAuthRefreshFence({
            profileId,
            credential: {
              type: "oauth",
              provider: PROVIDER_ID,
              access: "ended-access-not-real",
              refresh: "ended-refresh-not-real",
              expires: 0,
              email: "me@example.test",
            },
          }),
        ),
      }),
      fixture.agentDir,
    ),
  );
  fs.writeFileSync(path.join(fixture.root, "catalog-control.txt"), "auth-rejected", "utf8");
  const restarted = await start();
  const failed = await restarted.snapshot.loadFullModelCatalog!({ refresh: true });
  expect(failed.providerOutcomes).toContainEqual({
    provider: PROVIDER_ID,
    status: "auth-rejected",
  });
  expect(learned(failed)).toBe(true);
});

it("loads restored generated JSONC on the first writable catalog request", async () => {
  const fixture = await createCatalogFixture(makeTempDir, 0, {}, { catalogControl: true });
  fs.writeFileSync(path.join(fixture.root, "catalog-control.txt"), "configured");
  const emptyProvider = `${PROVIDER_ID}-alias`;
  const contents = `{
    // Imported generated catalogs may use comments and trailing commas.
    "generatedBy": "${PLUGIN_MODEL_CATALOG_GENERATED_BY}",
    "providers": {
      "${PROVIDER_ID}": {
        "baseUrl": "https://worker-catalog.invalid/v1", "api": "openai-completions",
        "models": [{ "id": "restored-only", "name": "Restored model" }],
      },
      "${emptyProvider}": {
        "baseUrl": "https://worker-catalog.invalid/v1", "api": "openai-completions", "models": []
      },
    },
  }`;
  await replacePersistedPluginModelCatalogs({
    agentDir: fixture.agentDir,
    env: fixture.env,
    pluginCatalogWrites: { [encodePluginModelCatalogRelativePath(PLUGIN_ID)]: contents },
  });
  const stateDir = makeTempDir("openclaw-restored-catalog-");
  const agentDir = path.join(stateDir, "agents", "main", "agent");
  fs.mkdirSync(agentDir, { recursive: true });
  const database = "openclaw-agent.sqlite";
  await createVerifiedSqliteSnapshot({
    sourcePath: path.join(fixture.agentDir, database),
    targetPath: path.join(agentDir, database),
  });
  const env = { ...fixture.env, OPENCLAW_STATE_DIR: stateDir };
  const input = catalogInput({ ...fixture, agentDir, env });
  const retirement = new AbortController();
  retireAfterTest(() => retirement.abort());
  const worker = createPreparedModelCatalogWorker({
    agentFacts: makeCatalogAgentFacts(input),
    pluginMetadataSnapshot: loadPluginMetadataSnapshot({
      config: input.config,
      workspaceDir: input.workspaceDir,
      env,
    }),
    isCurrent: () => !retirement.signal.aborted,
    retirementSignal: retirement.signal,
  });
  const { modelCatalog, runtimeModels } = await worker.loadCatalog();
  expect(readCatalogWorkers()).toHaveLength(1);
  expect(modelCatalog.entries).toContainEqual(
    expect.objectContaining({ provider: PROVIDER_ID, id: "restored-only" }),
  );
  expect(runtimeModels.get(emptyProvider)).toEqual([]);
  await expect(loadPersistedPluginModelCatalogs(agentDir, [PLUGIN_ID], env)).resolves.toEqual([
    { pluginId: PLUGIN_ID, contents },
  ]);
});
