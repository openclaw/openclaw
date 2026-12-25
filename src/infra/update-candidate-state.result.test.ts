import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { readUpdateSqliteDatabaseGenerationPairIsolated } from "./update-candidate-state.inspection.js";
import { readUpdateStateDatabaseInventory } from "./update-candidate-state.js";
import { createUpdateDatabaseBackup } from "./update-database-backup.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);

async function fixture() {
  const root = await fs.realpath(dirs.make("inventory-result-"));
  const stateDir = path.join(root, "state");
  await fs.mkdir(stateDir);
  const paths = Array.from({ length: 300 }, (_, i) =>
    path.join(
      stateDir,
      ...Array<string>(24).fill("a".repeat(80)),
      `agent-${i}`,
      "openclaw-agent.sqlite",
    ),
  );
  return {
    stateDir,
    paths,
    env: {
      HOME: root,
      USERPROFILE: root,
      OPENCLAW_HOME: root,
      OPENCLAW_STATE_DIR: stateDir,
      OPENCLAW_CONFIG_PATH: path.join(stateDir, "openclaw.json"),
      TMPDIR: root,
      XDG_CACHE_HOME: root,
      OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
    },
    config: {
      agents: {
        entries: Object.fromEntries(
          paths.map((agentDir, i) => [`agent-${i}`, { agentDir: path.dirname(agentDir) }]),
        ),
      },
    },
  };
}

it("returns discovered database inventory larger than stdout's cap", async () => {
  const { paths, ...input } = await fixture();
  const inventory = await readUpdateStateDatabaseInventory(input);
  const actual = new Set([...inventory.values()].flatMap((entry) => entry.spellings));
  expect(paths.filter((file) => !actual.has(file))).toEqual([]);
  expect(Buffer.byteLength(JSON.stringify([...inventory]))).toBeGreaterThan(1024 * 1024);
});

it("drops optional digests without truncating paired generations that exceed stdout", async () => {
  const { env, paths, stateDir } = await fixture();
  const file = path.join(stateDir, "present.sqlite");
  const database = new DatabaseSync(file);
  database.exec("CREATE TABLE example(value TEXT)");
  database.close();
  const clock = path.join(stateDir, "clock.mjs");
  await fs.writeFile(clock, "const now = Date.now; Date.now = () => now() + 3000;");
  const verifiedDatabases = new Map<string, string>();
  const options = {
    env: { ...env, NODE_OPTIONS: "--import=" + pathToFileURL(clock).href },
    verifiedDatabases,
  };
  const small = await readUpdateSqliteDatabaseGenerationPairIsolated([file], options);
  expect(verifiedDatabases.has(file)).toBe(true);
  const large = await readUpdateSqliteDatabaseGenerationPairIsolated([file, ...paths], options);
  expect(Buffer.byteLength(JSON.stringify(large))).toBeGreaterThan(1024 * 1024);
  expect(large.committed[file]).toBe(small.committed[file]);
  expect(paths.every((pathname) => large.committed[pathname] === null)).toBe(true);
  expect(verifiedDatabases.size).toBe(0);
});

it("returns the complete large backup receipt while missing databases stay missing", async () => {
  const { paths, ...input } = await fixture();
  const result = await createUpdateDatabaseBackup({
    ...input,
    backupRoot: path.join(input.env.HOME, "backup"),
  });
  expect(result.databases).toEqual([]);
  const missing = new Set(result.missingPaths);
  const sources = new Set(result.sourcePaths);
  expect(paths.filter((file) => !missing.has(file) || !sources.has(file))).toEqual([]);
  expect(Buffer.byteLength(JSON.stringify(result))).toBeGreaterThan(1024 * 1024);
});
