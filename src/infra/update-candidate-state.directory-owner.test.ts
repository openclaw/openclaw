import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { openNodeSqliteDatabase } from "./node-sqlite.js";
import type { StateDatabaseDiscovery } from "./update-candidate-paths.js";
import { collectStateDatabasePaths } from "./update-candidate-state.js";
import {
  collectRegisteredPaths,
  rehydrateUpdateStateSchemaOwnership,
  writeUpdateStateSchemaOwnership,
} from "./update-candidate-state.shared.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);

it.each([
  { directory: "former", configured: "", registered: "scribe", expected: ["scribe"] },
  {
    directory: "former",
    configured: "former",
    registered: "scribe",
    expected: ["former", "scribe"],
  },
  {
    directory: "former",
    configured: "Former",
    registered: "scribe",
    expected: ["former", "scribe"],
  },
  { directory: "openclaw", configured: "", registered: "scribe", expected: ["openclaw", "scribe"] },
  { directory: "former", configured: "", registered: "bad id", expected: ["former"] },
])(
  "resolves $directory with configured '$configured' and registered '$registered'",
  async ({ directory, configured, registered, expected }) => {
    const stateDir = dirs.make("candidate-owner-");
    const relative = path.join("agents", directory, "agent", "openclaw-agent.sqlite");
    const file = path.join(stateDir, relative);
    await fs.mkdir(path.dirname(file), { recursive: true });
    const entries = { scribe: {}, ...(configured ? { [configured]: {} } : {}) };
    const files = await collectStateDatabasePaths({
      stateDir,
      config: { agents: { entries } },
      env: { HOME: stateDir, OPENCLAW_STATE_DIR: stateDir },
    });
    expect(files.get(file)?.owners).toEqual([{ role: "agent", agentId: directory }]);
    // Older drivers send only spellings; the worker recovers ownership from its private sidecar.
    await writeUpdateStateSchemaOwnership(stateDir, files);
    const plan = await rehydrateUpdateStateSchemaOwnership<{
      files: [string, StateDatabaseDiscovery][];
    }>({ stateDir, stagingRoot: stateDir }, { files: [[file, { spellings: [file] }]] });
    const rehydrated = new Map(plan.files);
    using db = openNodeSqliteDatabase(":memory:");
    db.exec("CREATE TABLE agent_databases (agent_id TEXT, path TEXT)");
    db.prepare("INSERT INTO agent_databases VALUES (?, ?)").run(registered, relative);
    for (const inventory of [files, rehydrated]) {
      collectRegisteredPaths(db, path.join(stateDir, "state", "openclaw.sqlite"), inventory, {
        agents: { entries },
      });
      expect(inventory.get(file)?.registeredPaths).toEqual([relative]);
      expect(inventory.get(file)?.owners).toEqual(
        expected.map((agentId) => ({ role: "agent", agentId })),
      );
    }
  },
);

it("keeps conflicts between registrations and never infers over a custom owner", async () => {
  const stateDir = dirs.make("candidate-registered-");
  const agentDir = path.join(stateDir, "agents", "former", "agent");
  await fs.mkdir(agentDir, { recursive: true });
  const file = path.join(agentDir, "openclaw-agent.sqlite");
  const config = { agents: { entries: { scribe: { agentDir } } } };
  const files = await collectStateDatabasePaths({
    stateDir,
    config,
    env: { HOME: stateDir, OPENCLAW_STATE_DIR: stateDir },
  });
  expect(files.get(file)?.owners).toEqual([{ role: "agent", agentId: "scribe" }]);
  using db = openNodeSqliteDatabase(":memory:");
  db.exec("CREATE TABLE agent_databases (agent_id TEXT, path TEXT)");
  const insert = db.prepare("INSERT INTO agent_databases VALUES (?, ?)");
  insert.run("scribe", path.relative(stateDir, file));
  insert.run("other", file);
  collectRegisteredPaths(db, path.join(stateDir, "state", "openclaw.sqlite"), files, config);
  expect(files.get(file)?.owners).toEqual([
    { role: "agent", agentId: "scribe" },
    { role: "agent", agentId: "other" },
  ]);
});
