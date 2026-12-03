// One `doctor --fix` must converge for a published store with lost deletion history whose
// config still uses the legacy `agents.list` roster that Doctor itself migrates.
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { OPENCLAW_AGENT_SCHEMA_VERSION } from "../src/state/openclaw-agent-db-contract.js";
import { OPENCLAW_AGENT_SCHEMA_V24_SQL } from "../src/state/openclaw-agent-schema-v24.test-support.js";
import {
  createOpenClawTestInstance,
  type OpenClawTestInstance,
} from "./helpers/openclaw-test-instance.js";

const AGENT_STORE = "agents/main/agent/openclaw-agent.sqlite";
const PRESERVED = '{"bytes":"preserved"}';

const doctorFix = (instance: OpenClawTestInstance) =>
  instance.cli(["doctor", "--fix", "--non-interactive", "--yes", "--no-workspace-suggestions"], {
    timeoutMs: 120_000,
  });

async function writeLegacyRosterFixture(
  instance: OpenClawTestInstance,
  entry: Record<string, unknown> = {},
) {
  // Let the current release initialize shared state, then remove the deletion journal the
  // way a store published before that table existed lacks it.
  const init = await doctorFix(instance);
  expect(init.code, `${init.stdout}\n${init.stderr}`).toBe(0);
  const sharedPath = path.join(instance.stateDir, "state", "openclaw.sqlite");
  {
    using shared = new DatabaseSync(sharedPath);
    shared.exec("DROP TABLE agent_deletion_journal");
    shared
      .prepare(
        "INSERT INTO agent_databases (agent_id, path, schema_version, last_seen_at) VALUES ('main', ?, 24, 1000)",
      )
      .run(AGENT_STORE);
  }
  const agentPath = path.join(instance.stateDir, AGENT_STORE);
  fs.mkdirSync(path.dirname(agentPath), { recursive: true });
  {
    using agent = new DatabaseSync(agentPath);
    agent.exec(OPENCLAW_AGENT_SCHEMA_V24_SQL);
    agent.exec(`
      PRAGMA user_version = 24;
      INSERT INTO schema_meta VALUES ('primary', 'agent', 24, 'main', '2026.10.4', 1000, 1000);
    `);
    // A store with data stays held until Doctor restores it; empty stores are released.
    agent
      .prepare(
        "INSERT INTO cache_entries (scope, key, value_json, updated_at) VALUES ('user', 'preserved', ?, 1000)",
      )
      .run(PRESERVED);
  }
  const config = JSON.parse(fs.readFileSync(instance.configPath, "utf8"));
  config.agents = {
    list: [
      { id: "main", default: true, workspace: path.join(instance.stateDir, "workspace"), ...entry },
    ],
  };
  await instance.state.writeConfig(config);
  return { sharedPath, agentPath };
}

const tableExists = (pathname: string, table: string) => {
  using database = new DatabaseSync(pathname, { readOnly: true });
  return (
    database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !==
    undefined
  );
};

it(
  "restores a held store and starts the Gateway after one doctor --fix migrates agents.list",
  { timeout: 240_000 },
  async () => {
    const instance = await createOpenClawTestInstance({ name: "doctor-legacy-roster-journal" });
    try {
      const { sharedPath, agentPath } = await writeLegacyRosterFixture(instance);

      const doctor = await doctorFix(instance);
      // Startup refuses a missing journal or a store still held after reconstruction.
      await instance.startGateway();

      expect(tableExists(sharedPath, "agent_deletion_journal")).toBe(true);
      {
        using agent = new DatabaseSync(agentPath, { readOnly: true });
        expect(agent.prepare("PRAGMA user_version").get()?.user_version).toBe(
          OPENCLAW_AGENT_SCHEMA_VERSION,
        );
        expect(
          agent.prepare("SELECT value_json FROM cache_entries WHERE key = 'preserved'").get()
            ?.value_json,
        ).toBe(PRESERVED);
      }
      expect(JSON.parse(fs.readFileSync(instance.configPath, "utf8")).agents).not.toHaveProperty(
        "list",
      );
      const output = `${doctor.stdout}\n${doctor.stderr}`;
      expect(output).toContain("Automatically restored agent main");
      expect(output).not.toContain("ownership configuration could not be verified");
    } finally {
      await instance.cleanup();
    }
  },
);

it(
  "keeps the store held when the config is still invalid after Doctor's migration",
  { timeout: 240_000 },
  async () => {
    const instance = await createOpenClawTestInstance({ name: "doctor-invalid-roster-journal" });
    try {
      const { sharedPath, agentPath } = await writeLegacyRosterFixture(instance, {
        model: 42,
      });
      const agentBytes = fs.readFileSync(agentPath);

      const doctor = await doctorFix(instance);
      const output = `${doctor.stdout}\n${doctor.stderr}`;

      expect(output).toContain("ownership configuration could not be verified");
      expect(output).not.toContain("Automatically restored agent main");
      expect(tableExists(sharedPath, "agent_deletion_journal")).toBe(false);
      expect(fs.readFileSync(agentPath).equals(agentBytes)).toBe(true);
    } finally {
      await instance.cleanup();
    }
  },
);
