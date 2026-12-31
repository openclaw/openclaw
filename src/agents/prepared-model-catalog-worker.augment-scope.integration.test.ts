import fs from "node:fs";
import path from "node:path";
import { threadId } from "node:worker_threads";
import { describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { saveAuthProfileStore } from "./auth-profiles/store-runtime.js";
import { modelDefinition } from "./model-auth.fixtures.test-support.js";
import { apiKey, authStore } from "./model-catalog-fixtures.test-support.js";
import type { ModelCatalogSnapshot } from "./model-catalog.types.js";
import { stubCatalogEnv } from "./prepared-model-catalog-worker.shared.test-support.js";
import {
  createCatalogFixture,
  writeFixtureFiles,
} from "./prepared-model-catalog-worker.test-support.js";
import { publishPreparedModelRuntimeSnapshot } from "./prepared-model-runtime.js";
import {
  loadCompletedFullCatalog,
  seedFixturePluginModelCatalog,
  usePreparedCatalogWorkerFixtures,
} from "./test-helpers/prepared-model-catalog-worker-fixture.js";

const { makeTempDir, readCatalogWorkers } = usePreparedCatalogWorkerFixtures();
const AUGMENT_ID = "augment-fixture";

const configuredRows = {
  providers: {
    [AUGMENT_ID]: {
      baseUrl: "https://augment-fixture.invalid/v1",
      api: "openai-completions" as const,
      models: [modelDefinition("configured-row")],
    },
  },
};

function fixtureRowIds(catalog: ModelCatalogSnapshot) {
  return catalog.entries
    .filter((entry) => entry.provider === AUGMENT_ID)
    .map((entry) => entry.id)
    .toSorted();
}

async function createAugmentFixture({
  bundled = false,
  configure = (config) => config,
}: { bundled?: boolean; configure?: (config: OpenClawConfig) => OpenClawConfig } = {}) {
  const bundledRoot = makeTempDir("openclaw-augment-bundled-");
  const fixture = await createCatalogFixture(
    makeTempDir,
    0,
    bundled
      ? {
          OPENCLAW_BUNDLED_PLUGINS_DIR: bundledRoot,
          OPENCLAW_DISABLE_BUNDLED_PLUGINS: "0",
          OPENCLAW_TEST_TRUST_BUNDLED_PLUGINS_DIR: "1",
        }
      : {},
  );
  const pluginDir = path.join(bundled ? bundledRoot : fixture.root, AUGMENT_ID);
  const registrations = path.join(fixture.root, "augment-registrations.txt");
  fs.mkdirSync(pluginDir);
  fs.writeFileSync(registrations, "");
  writeFixtureFiles(pluginDir, {
    "package.json": {
      name: AUGMENT_ID,
      version: "1.0.0",
      type: "commonjs",
      openclaw: { extensions: ["./index.cjs"] },
    },
    "openclaw.plugin.json": {
      id: AUGMENT_ID,
      providers: [AUGMENT_ID],
      ...(bundled ? { modelCatalog: { runtimeAugment: true } } : {}),
      configSchema: { type: "object", additionalProperties: false, properties: {} },
    },
    "index.cjs": `module.exports = { id: ${JSON.stringify(AUGMENT_ID)}, register(api) {
  require("node:fs").appendFileSync(${JSON.stringify(registrations)},
    require("node:worker_threads").threadId + "\\n");
  api.registerProvider({ id: ${JSON.stringify(AUGMENT_ID)}, label: "Augment fixture", auth: [],
    augmentModelCatalog: ({ entries, resolveProviderApiKey }) => entries
      .filter((entry) => entry.provider === ${JSON.stringify(AUGMENT_ID)})
      .map((entry) => ({ ...entry, id: "augmented-" + entry.id }))
      .concat(resolveProviderApiKey(${JSON.stringify(AUGMENT_ID)}).profileId === ${JSON.stringify(AUGMENT_ID + ":default")}
        ? [{provider:${JSON.stringify(AUGMENT_ID)},id:"selected-profile",name:"Selected profile"}] : [])
      .concat(${JSON.stringify(bundled ? [] : [{ provider: AUGMENT_ID, id: "bootstrap-row", name: "Bootstrap row" }])}),
  });
} };`,
  });
  const agentDirOf = (agentId: string) =>
    path.join(fixture.env.OPENCLAW_STATE_DIR!, "agents", agentId, "agent");
  const config = configure({
    ...fixture.config,
    agents: {
      ...fixture.config.agents,
      entries: Object.fromEntries(
        ["agent-a", "agent-b"].map((agentId) => [
          agentId,
          { agentDir: agentDirOf(agentId), workspace: fixture.workspaceDir },
        ]),
      ),
    },
    plugins: {
      ...fixture.config.plugins,
      allow: [...fixture.config.plugins.allow, AUGMENT_ID],
      load: {
        paths: [...fixture.config.plugins.load.paths, ...(bundled ? [] : [pluginDir])],
      },
      entries: { ...fixture.config.plugins.entries, [AUGMENT_ID]: { enabled: true } },
    },
  });
  stubCatalogEnv(fixture.env);
  if (bundled) {
    vi.stubEnv("OPENCLAW_BUNDLED_PLUGINS_DIR", bundledRoot);
    vi.stubEnv("OPENCLAW_TEST_TRUST_BUNDLED_PLUGINS_DIR", "1");
  }
  const publish = (agentId: string, override?: (config: OpenClawConfig) => OpenClawConfig) => {
    const agentDir = agentDirOf(agentId);
    fs.mkdirSync(agentDir, { recursive: true });
    return {
      agentDir,
      env: fixture.env,
      snapshot: () =>
        publishPreparedModelRuntimeSnapshot(
          {
            agentId,
            agentDir,
            config: override ? override(config) : config,
            workspaceDir: fixture.workspaceDir,
            allowGatewaySubagentBinding: true,
          },
          { provenance: "configured", catalogMode: "static" },
        ),
    };
  };
  const workerRegistrations = () =>
    fs
      .readFileSync(registrations, "utf8")
      .split("\n")
      .filter((line) => line && Number(line) !== threadId)
      .map(Number);
  return { publish, workerRegistrations };
}

describe("prepared model catalog worker augmentation scope", () => {
  it("defers an idle bundled augmenter and loads it in the same worker once another agent has input", async () => {
    const { publish, workerRegistrations } = await createAugmentFixture({ bundled: true });
    const idle = publish("agent-a");
    const credentialed = publish("agent-b");
    saveAuthProfileStore(
      authStore({ [`${AUGMENT_ID}:default`]: apiKey(AUGMENT_ID) }),
      credentialed.agentDir,
    );

    await loadCompletedFullCatalog(await idle.snapshot());
    expect(workerRegistrations()).toEqual([]);
    const idleWorkers = readCatalogWorkers().map((worker) => worker.threadId);
    expect(idleWorkers).toHaveLength(1);

    const catalog = await loadCompletedFullCatalog(await credentialed.snapshot());
    expect(fixtureRowIds(catalog)).toContain("selected-profile");
    expect(workerRegistrations()).toEqual(idleWorkers);
  });

  it("loads a third-party augmenter for configured rows and keeps its augmented rows", async () => {
    const { publish, workerRegistrations } = await createAugmentFixture({
      configure: (config) => ({ ...config, models: configuredRows }),
    });
    const catalog = await loadCompletedFullCatalog(await publish("agent-a").snapshot());
    expect(workerRegistrations()).toHaveLength(1);
    expect(fixtureRowIds(catalog)).toEqual([
      "augmented-configured-row",
      "bootstrap-row",
      "configured-row",
    ]);
  });

  it("loads a third-party augmenter without input and publishes the rows its hook creates", async () => {
    const { publish, workerRegistrations } = await createAugmentFixture();
    const catalog = await loadCompletedFullCatalog(await publish("agent-a").snapshot());
    expect(workerRegistrations()).toHaveLength(1);
    expect(fixtureRowIds(catalog)).toEqual(["bootstrap-row"]);
  });

  it("loads a skipped bundled augmenter in the same worker after a config change adds its rows", async () => {
    const { publish, workerRegistrations } = await createAugmentFixture({ bundled: true });
    await loadCompletedFullCatalog(await publish("agent-a").snapshot());
    expect(workerRegistrations()).toEqual([]);
    const idleWorkers = readCatalogWorkers().map((worker) => worker.threadId);

    const configured = await loadCompletedFullCatalog(
      await publish("agent-a", (config) => ({ ...config, models: configuredRows })).snapshot(),
    );
    expect(workerRegistrations()).toEqual(idleWorkers);
    expect(fixtureRowIds(configured)).toEqual(["augmented-configured-row", "configured-row"]);
  });

  it("loads an otherwise idle bundled augmenter for its hand-authored models.json rows", async () => {
    const { publish, workerRegistrations } = await createAugmentFixture({ bundled: true });
    const agent = publish("agent-a");
    fs.writeFileSync(path.join(agent.agentDir, "models.json"), JSON.stringify(configuredRows));
    const catalog = await loadCompletedFullCatalog(await agent.snapshot());
    expect(workerRegistrations()).toHaveLength(1);
    expect(fixtureRowIds(catalog)).toEqual(["augmented-configured-row", "configured-row"]);
  });

  it("loads an otherwise idle bundled augmenter whose saved catalog still publishes rows", async () => {
    const { publish, workerRegistrations } = await createAugmentFixture({ bundled: true });
    const agent = publish("agent-a");
    await seedFixturePluginModelCatalog(agent.agentDir, agent.env, AUGMENT_ID, AUGMENT_ID);
    const catalog = await loadCompletedFullCatalog(await agent.snapshot());
    expect(workerRegistrations()).toHaveLength(1);
    expect(fixtureRowIds(catalog)).toEqual(["augmented-sqlite-model", "sqlite-model"]);
  });
});
