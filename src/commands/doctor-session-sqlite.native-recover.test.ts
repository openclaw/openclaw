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
