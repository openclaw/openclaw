import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { createSuiteTempRootTracker } from "../test-helpers/temp-dir.js";

const roots = createSuiteTempRootTracker({ prefix: "openclaw-memory-provider-marker-" });
beforeAll(() => roots.setup());
beforeEach(() => vi.resetModules());
afterEach(async () => {
  const { closeStateDatabaseForTest } = await import("../test-utils/database-cleanup.js");
  await closeStateDatabaseForTest();
});
afterAll(() => roots.cleanup());

const workAgents = {
  ownership: "explicit",
  entries: { main: {}, work: { agentDir: "${MEMDATA}/work" } },
};

it.each([
  ["written inline", false],
  ["set in an include file", true],
])(
  "keeps an earlier install whose agent folder is an environment reference %s",
  async (_name, included) => {
    const home = await roots.make();
    const dataDir = path.join(home, "data");
    await fs.mkdir(path.join(dataDir, "work"), { recursive: true });
    const db = new DatabaseSync(path.join(dataDir, "work", "openclaw-agent.sqlite"));
    db.exec("CREATE TABLE memory_index_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    db.prepare("INSERT INTO memory_index_meta VALUES ('memory_index_meta_v1', ?)").run(
      JSON.stringify({ provider: "openai", model: "text-embedding-3-small" }),
    );
    db.close();
    const configPath = path.join(home, "openclaw.json");
    if (included) {
      await fs.writeFile(path.join(home, "agents.json"), JSON.stringify(workAgents));
    }
    await fs.writeFile(
      configPath,
      JSON.stringify({
        gateway: { mode: "local" },
        agents: included ? { $include: "./agents.json" } : workAgents,
      }),
    );
    const env: NodeJS.ProcessEnv = {
      HOME: home,
      NODE_ENV: "test",
      OPENCLAW_STATE_DIR: path.join(home, "state"),
      OPENCLAW_CONFIG_PATH: configPath,
      MEMDATA: dataDir,
    };
    const { createConfigIO } = await import("./io.factory.js");
    const io = createConfigIO({
      env,
      homedir: () => home,
      logger: { warn: vi.fn(), error: vi.fn() },
    });
    const snapshot = await io.readConfigFileSnapshot();
    await io.writeConfigFile({ ...snapshot.sourceConfig, gateway: { mode: "local", port: 19001 } });
    const saved = JSON.parse(await fs.readFile(configPath, "utf8"));
    expect(saved.gateway.port).toBe(19001);
    expect(saved.meta?.migrations?.explicitMemoryProvider).toBeUndefined();
  },
);
