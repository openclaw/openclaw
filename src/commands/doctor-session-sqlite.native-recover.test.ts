import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import {
  closeOpenClawAgentDatabasesAsync,
  openOpenClawAgentDatabase,
} from "../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { runDoctorSessionSqlite } from "./doctor-session-sqlite.js";

function malform(pathname: string) {
  const fd = fs.openSync(pathname, "r+");
  fs.writeSync(fd, Buffer.alloc(400, 0xff), 0, 400, 100);
  fs.closeSync(fd);
}

it.each([{ agent: "main" }, { allAgents: true }])(
  "recovers a corrupt store in a custom agentDir (%o)",
  async (selection) => {
    await withOpenClawTestState({ label: "doctor-native-recover" }, async (state) => {
      const env = state.env;
      const agentDir = path.join(env.OPENCLAW_STATE_DIR!, "custom-main");
      fs.mkdirSync(agentDir, { recursive: true });
      const cfg = { agents: { entries: { main: { agentDir } } } };
      const dbPath = path.join(agentDir, "openclaw-agent.sqlite");
      openOpenClawAgentDatabase({ agentId: "main", path: dbPath, env });
      await closeOpenClawAgentDatabasesAsync();
      malform(dbPath);

      const report = await runDoctorSessionSqlite({ cfg, env, mode: "recover", ...selection });

      expect(report.targets.map((target) => target.sqlitePath)).toContain(dbPath);
      if (fs.existsSync(dbPath)) {
        using db = new DatabaseSync(dbPath, { readOnly: true });
        expect(db.prepare("PRAGMA quick_check").get()).toEqual({ quick_check: "ok" });
      }
    });
  },
);

it("still recovers the default-layout store of an agent with a custom agentDir", async () => {
  await withOpenClawTestState({ label: "doctor-native-recover-default" }, async (state) => {
    const env = state.env;
    const agentDir = path.join(env.OPENCLAW_STATE_DIR!, "custom-main");
    fs.mkdirSync(agentDir, { recursive: true });
    const cfg = { agents: { entries: { main: { agentDir } } } };
    const defaultPath = path.join(
      env.OPENCLAW_STATE_DIR!,
      "agents",
      "main",
      "agent",
      "openclaw-agent.sqlite",
    );
    openOpenClawAgentDatabase({ agentId: "main", path: defaultPath, env });
    await closeOpenClawAgentDatabasesAsync();
    malform(defaultPath);

    const report = await runDoctorSessionSqlite({ cfg, env, mode: "recover", agent: "main" });

    expect(report.targets.map((target) => target.sqlitePath)).toContain(defaultPath);
  });
});

it("recovers a corrupt custom agentDir store when the session store is also custom", async () => {
  await withOpenClawTestState({ label: "doctor-native-recover-store" }, async (state) => {
    const env = state.env;
    const agentDir = path.join(env.OPENCLAW_STATE_DIR!, "custom-main");
    fs.mkdirSync(agentDir, { recursive: true });
    const cfg = {
      session: { store: path.join(env.OPENCLAW_STATE_DIR!, "shared", "sessions.json") },
      agents: { entries: { main: { agentDir } } },
    };
    const dbPath = path.join(agentDir, "openclaw-agent.sqlite");
    openOpenClawAgentDatabase({ agentId: "main", path: dbPath, env });
    await closeOpenClawAgentDatabasesAsync();
    malform(dbPath);

    const report = await runDoctorSessionSqlite({ cfg, env, mode: "recover", agent: "main" });

    expect(report.targets.map((target) => target.sqlitePath)).toContain(dbPath);
  });
});

it.each([{ agent: "beta" }, { allAgents: true }])(
  "recovers a custom agentDir store for an agent that shares a session store (%o)",
  async (selection) => {
    await withOpenClawTestState({ label: "doctor-native-recover-shared" }, async (state) => {
      const env = state.env;
      const agentDir = path.join(env.OPENCLAW_STATE_DIR!, "custom-beta");
      fs.mkdirSync(agentDir, { recursive: true });
      const cfg = {
        session: { store: path.join(env.OPENCLAW_STATE_DIR!, "shared", "shared.sqlite") },
        agents: { entries: { main: {}, beta: { agentDir } } },
      };
      const dbPath = path.join(agentDir, "openclaw-agent.sqlite");
      openOpenClawAgentDatabase({ agentId: "beta", path: dbPath, env });
      await closeOpenClawAgentDatabasesAsync();
      malform(dbPath);

      const report = await runDoctorSessionSqlite({ cfg, env, mode: "recover", ...selection });

      expect(report.targets.map((target) => target.sqlitePath)).toContain(dbPath);
    });
  },
);

it("recovers a configured agent whose agentDir sits under another agent's directory name", async () => {
  await withOpenClawTestState({ label: "doctor-native-recover-nested" }, async (state) => {
    const env = state.env;
    const agentDir = path.join(env.OPENCLAW_STATE_DIR!, "agents", "archive", "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    const cfg = { agents: { entries: { main: { agentDir } } } };
    const dbPath = path.join(agentDir, "openclaw-agent.sqlite");
    openOpenClawAgentDatabase({ agentId: "main", path: dbPath, env });
    await closeOpenClawAgentDatabasesAsync();
    malform(dbPath);

    const report = await runDoctorSessionSqlite({ cfg, env, mode: "recover", agent: "main" });
    const target = report.targets.find((candidate) => candidate.sqlitePath === dbPath);
    expect(target?.agentId).toBe("main");
    expect(target?.corruptRecovery?.movedFiles).toHaveLength(1);
    openOpenClawAgentDatabase({ agentId: "main", path: dbPath, env });
    await closeOpenClawAgentDatabasesAsync();
    using db = new DatabaseSync(dbPath, { readOnly: true });
    expect(db.prepare("PRAGMA quick_check").get()).toEqual({ quick_check: "ok" });
  });
});

it.each([
  { selection: { allAgents: true }, owners: ["main"] },
  { selection: { agent: "archive" }, owners: [] },
])(
  "keeps a nested agentDir store under its configured owner only (%o)",
  async ({ selection, owners }) => {
    await withOpenClawTestState({ label: "doctor-native-recover-nested-owner" }, async (state) => {
      const env = state.env;
      const agentDir = path.join(env.OPENCLAW_STATE_DIR!, "agents", "archive", "agent");
      fs.mkdirSync(agentDir, { recursive: true });
      const cfg = { agents: { entries: { main: { agentDir } } } };
      const dbPath = path.join(agentDir, "openclaw-agent.sqlite");
      openOpenClawAgentDatabase({ agentId: "main", path: dbPath, env });
      await closeOpenClawAgentDatabasesAsync();
      malform(dbPath);

      const report = await runDoctorSessionSqlite({ cfg, env, mode: "recover", ...selection });

      expect(
        report.targets
          .filter((target) => target.sqlitePath === dbPath)
          .map((target) => target.agentId),
      ).toEqual(owners);
    });
  },
);

it("repairs a nested agentDir store in place and prepares its entries under the configured owner", async () => {
  await withOpenClawTestState({ label: "doctor-native-recover-nested-index" }, async (state) => {
    const env = state.env;
    const agentDir = path.join(env.OPENCLAW_STATE_DIR!, "agents", "archive", "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    const cfg = { agents: { entries: { main: { agentDir } } } };
    const dbPath = path.join(agentDir, "openclaw-agent.sqlite");
    const seeded = openOpenClawAgentDatabase({ agentId: "main", path: dbPath, env });
    seeded.db
      .prepare(
        "INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at) VALUES (?, ?, ?, ?)",
      )
      .run("agent:main:main", "nested-session", '{"sessionId":"nested-session","updatedAt":7}', 7);
    seeded.db.prepare("UPDATE session_nodes SET entry_valid = 1").run();
    await closeOpenClawAgentDatabasesAsync();
    {
      using db = new DatabaseSync(dbPath);
      db.exec(`
        INSERT INTO cache_entries (scope, key, value_json, expires_at, updated_at)
        VALUES ('doctor', 'canonical-index', '{"ok":true}', 100, 1);
        DROP INDEX idx_agent_cache_expiry;
        CREATE INDEX idx_agent_cache_expiry ON cache_entries(key);
      `);
      db.enableDefensive?.(false);
      db.exec("PRAGMA writable_schema = ON;");
      db.exec(
        "UPDATE sqlite_schema SET sql = 'CREATE INDEX idx_agent_cache_expiry ON cache_entries(scope, expires_at, key) WHERE expires_at IS NOT NULL' WHERE name = 'idx_agent_cache_expiry'",
      );
      db.exec("PRAGMA writable_schema = OFF;");
      const version = Number(db.prepare("PRAGMA schema_version").get()?.schema_version);
      db.exec(`PRAGMA schema_version = ${version + 1};`);
    }
    {
      using db = new DatabaseSync(dbPath, { readOnly: true });
      expect(db.prepare("PRAGMA integrity_check").get()).not.toEqual({ integrity_check: "ok" });
    }

    for (const round of [1, 2]) {
      const report = await runDoctorSessionSqlite({ cfg, env, mode: "recover", agent: "main" });
      expect({ round, issues: report.targets.flatMap((target) => target.issues) }).toEqual({
        round,
        issues: [],
      });
      expect(report.targets.find((target) => target.sqlitePath === dbPath)?.corruptRecovery).toBe(
        undefined,
      );
    }
    using db = new DatabaseSync(dbPath, { readOnly: true });
    expect(db.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    expect(db.prepare("SELECT key, value_json FROM cache_entries").all()).toEqual([
      { key: "canonical-index", value_json: '{"ok":true}' },
    ]);
    expect(db.prepare("SELECT session_key, current_session_id FROM session_nodes").all()).toEqual([
      { session_key: "agent:main:main", current_session_id: "nested-session" },
    ]);
  });
});
