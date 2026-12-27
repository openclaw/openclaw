import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { createSuiteTempRootTracker } from "../test-helpers/temp-dir.js";
import type { OpenClawConfig } from "./types.openclaw.js";

const roots = createSuiteTempRootTracker({ prefix: "openclaw-memory-provider-marker-" });
beforeAll(() => roots.setup());
beforeEach(() => vi.resetModules());
afterEach(async () => {
  const { closeAgentAndStateDatabasesForTest } =
    await import("../state/openclaw-agent-db-lifecycle.test-support.js");
  await closeAgentAndStateDatabasesForTest();
});
afterAll(() => roots.cleanup());

async function seedIndex(env: NodeJS.ProcessEnv, agentId: string, file: string, provider: string) {
  const { openOpenClawAgentDatabase } = await import("../state/openclaw-agent-db.js");
  const { db } = openOpenClawAgentDatabase({ agentId, path: file, env });
  db.prepare("INSERT INTO memory_index_meta (key, value) VALUES ('memory_index_meta_v1', ?)").run(
    JSON.stringify({
      provider,
      model: provider === "none" ? "fts-only" : "text-embedding-3-small",
    }),
  );
}

it.each([
  ["OpenAI", "openai", false, undefined],
  ["keyword-only", "none", false, true],
  ["explicit agent provider", "openai", true, true],
  ["empty", "empty", false, true],
  ["unreadable", "unreadable", false, undefined],
] as const)(
  "keeps the same default before and after saving an unstamped config with a %s index",
  async (_name, provider, explicit, marker) => {
    const state = await roots.make();
    const env = { OPENCLAW_STATE_DIR: state };
    const dir = path.join(state, "agents", "work", "agent");
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(dir, "openclaw-agent.sqlite");
    if (provider === "unreadable" || provider === "empty") {
      await fs.writeFile(
        file,
        provider === "empty" ? "" : "not a database, but more than a header of text",
      );
    } else {
      await seedIndex(env, "work", file, provider);
    }
    const config: OpenClawConfig = explicit
      ? { agents: { entries: { main: {}, work: { memory: { search: { provider } } } } } }
      : {};
    const { usesImplicitMemoryEmbeddings } = await import("./implicit-memory-embedding-era.js");
    const { prepareConfigWriteMetadata } = await import("./io.meta.js");
    expect(await usesImplicitMemoryEmbeddings(config, env)).toBe(marker === undefined);
    const saved = await prepareConfigWriteMetadata(config, undefined, config, env);
    expect(saved.meta?.migrations?.explicitMemoryProvider).toBe(marker);
  },
);

it("leaves a closed agent store untouched during dry repair planning", async () => {
  const env = { OPENCLAW_STATE_DIR: await roots.make() };
  const dir = path.join(env.OPENCLAW_STATE_DIR, "agents", "main", "agent");
  const file = path.join(dir, "openclaw-agent.sqlite");
  await seedIndex(env, "main", file, "none");
  const { closeAgentAndStateDatabasesForTest } =
    await import("../state/openclaw-agent-db-lifecycle.test-support.js");
  await closeAgentAndStateDatabasesForTest();
  const before = await fs.readdir(dir);
  const { withArtifactPreservingStateReads } =
    await import("../state/artifact-preserving-state-reads.js");
  const { prepareConfigWriteMetadata } = await import("./io.meta.js");
  const planned = await withArtifactPreservingStateReads(
    () => prepareConfigWriteMetadata({}, undefined, {}, env),
    { agentDatabases: true },
  );
  expect(planned.meta?.migrations?.explicitMemoryProvider).toBe(true);
  expect(await fs.readdir(dir)).toEqual(before);
});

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
    await seedIndex(env, "work", path.join(dataDir, "work", "openclaw-agent.sqlite"), "openai");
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
