import fs from "node:fs";
import path from "node:path";
import { threadId } from "node:worker_threads";
import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { saveAuthProfileStore } from "./auth-profiles/store-runtime.js";
import { modelDefinition } from "./model-auth.fixtures.test-support.js";
import { apiKey, authStore } from "./model-catalog-fixtures.test-support.js";
import { stubCatalogEnv } from "./prepared-model-catalog-worker.shared.test-support.js";
import {
  createCatalogFixture,
  writeFixtureFiles,
} from "./prepared-model-catalog-worker.test-support.js";
import { publishPreparedModelRuntimeSnapshot } from "./prepared-model-runtime.js";
import {
  loadCompletedFullCatalog,
  usePreparedCatalogWorkerFixtures,
} from "./test-helpers/prepared-model-catalog-worker-fixture.js";

const { makeTempDir, readCatalogWorkers } = usePreparedCatalogWorkerFixtures();
const AUGMENT_ID = "augment-fixture";

async function createAugmentFixture(
  configure: (config: OpenClawConfig) => OpenClawConfig = (config) => config,
) {
  const fixture = await createCatalogFixture(makeTempDir, 0);
  const pluginDir = path.join(fixture.root, AUGMENT_ID);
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
      configSchema: { type: "object", additionalProperties: false, properties: {} },
    },
    "index.cjs": `module.exports = { id: ${JSON.stringify(AUGMENT_ID)}, register(api) {
  require("node:fs").appendFileSync(${JSON.stringify(registrations)},
    require("node:worker_threads").threadId + "\\n");
  api.registerProvider({ id: ${JSON.stringify(AUGMENT_ID)}, label: "Augment fixture", auth: [],
    augmentModelCatalog: ({ entries }) => entries
      .filter((entry) => entry.provider === ${JSON.stringify(AUGMENT_ID)})
      .map((entry) => ({ ...entry, id: "augmented-" + entry.id })),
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
      load: { paths: [...fixture.config.plugins.load.paths, pluginDir] },
      entries: { ...fixture.config.plugins.entries, [AUGMENT_ID]: { enabled: true } },
    },
  });
  stubCatalogEnv(fixture.env);
  const publish = (agentId: string) => {
    const agentDir = agentDirOf(agentId);
    fs.mkdirSync(agentDir, { recursive: true });
    return {
      agentDir,
      snapshot: () =>
        publishPreparedModelRuntimeSnapshot(
          {
            agentId,
            agentDir,
            config,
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
  it("defers an idle augmenter and loads it in the same worker once another agent has input", async () => {
    const { publish, workerRegistrations } = await createAugmentFixture();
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

    await loadCompletedFullCatalog(await credentialed.snapshot());
    expect(workerRegistrations()).toEqual(idleWorkers);
  });

  it("loads a third-party augmenter for configured rows and keeps its augmented rows", async () => {
    const { publish, workerRegistrations } = await createAugmentFixture((config) => ({
      ...config,
      models: {
        providers: {
          [AUGMENT_ID]: {
            baseUrl: "https://augment-fixture.invalid/v1",
            api: "openai-completions",
            models: [modelDefinition("configured-row")],
          },
        },
      },
    }));
    const catalog = await loadCompletedFullCatalog(await publish("agent-a").snapshot());
    expect(workerRegistrations()).toHaveLength(1);
    expect(catalog.entries).toContainEqual(
      expect.objectContaining({
        provider: AUGMENT_ID,
        id: "augmented-configured-row",
      }),
    );
  });
});
