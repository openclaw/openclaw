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

it.each([false, true])(
  "resolves retained registration with configured directory owner: %s",
  async (configured) => {
    const stateDir = dirs.make("candidate-owner-");
    const relative = path.join("agents", "former", "agent", "openclaw-agent.sqlite");
    const file = path.join(stateDir, relative);
    await fs.mkdir(path.dirname(file), { recursive: true });
    const entries = { scribe: {}, ...(configured ? { former: {} } : {}) };
    const files = await collectStateDatabasePaths({
      stateDir,
      config: { agents: { entries } },
      env: { HOME: stateDir, OPENCLAW_STATE_DIR: stateDir },
    });
    expect(files.get(file)?.owners).toEqual([{ role: "agent", agentId: "former" }]);
    // Older drivers send only spellings; the worker recovers ownership from its private sidecar.
    await writeUpdateStateSchemaOwnership(stateDir, files);
    const plan = await rehydrateUpdateStateSchemaOwnership<{
      files: [string, StateDatabaseDiscovery][];
    }>({ stateDir, stagingRoot: stateDir }, { files: [[file, { spellings: [file] }]] });
    const rehydrated = new Map(plan.files);
    using db = openNodeSqliteDatabase(":memory:");
    db.exec("CREATE TABLE agent_databases (agent_id TEXT, path TEXT)");
    db.prepare("INSERT INTO agent_databases VALUES (?, ?)").run("scribe", relative);
    for (const inventory of [files, rehydrated]) {
      collectRegisteredPaths(db, path.join(stateDir, "state", "openclaw.sqlite"), inventory);
      expect(inventory.get(file)?.registeredPaths).toEqual([relative]);
      expect(inventory.get(file)?.owners).toEqual([
        ...(configured ? [{ role: "agent", agentId: "former" }] : []),
        { role: "agent", agentId: "scribe" },
      ]);
    }
  },
);
