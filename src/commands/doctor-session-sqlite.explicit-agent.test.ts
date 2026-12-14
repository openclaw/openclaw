import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  resolveDoctorSessionSqliteConfig,
  resolveDoctorSessionSqliteTargets,
} from "./doctor-session-sqlite-targets.js";

describe("doctor session sqlite explicit store owner", () => {
  const tempDirs = useAutoCleanupTempDirTracker(afterEach);

  it("uses the requested agent when an explicit store path is supplied", () => {
    const root = tempDirs.make("openclaw-doctor-agent-");
    const store = path.join(root, "sessions.json");
    const report = resolveDoctorSessionSqliteTargets({
      mode: "inspect",
      store,
      agent: "other",
      cfg: { agents: { entries: { main: {}, other: {} } } },
      env: { ...process.env, OPENCLAW_STATE_DIR: root },
    });
    expect(report.targets).toHaveLength(1);
    expect(report.targets[0]?.agentId).toBe("other");
  });

  it.each(["restore", "recover", "import", "dry-run", "validate", "inspect", "compact"] as const)(
    "rejects unrepresentable --agent in %s mode instead of targeting main",
    (mode) => {
      const root = tempDirs.make(`openclaw-doctor-invalid-${mode}-`);
      const mainStore = path.join(root, "agents", "main", "sessions", "sessions.json");
      fs.mkdirSync(path.dirname(mainStore), { recursive: true });
      fs.writeFileSync(mainStore, "{}");
      const cfg = { agents: { entries: { main: {}, work: {} } } };
      const env = { ...process.env, OPENCLAW_STATE_DIR: root };

      expect(
        resolveDoctorSessionSqliteTargets({ mode, agent: "main", cfg, env }).targets,
      ).toHaveLength(1);

      for (const invalidAgent of ["客服", "---", "🚀"] as const) {
        expect(() =>
          resolveDoctorSessionSqliteTargets({ mode, agent: invalidAgent, cfg, env }),
        ).toThrow(`Unknown agent id "${invalidAgent}"`);
      }
    },
  );

  it("does not synthesize a main entry when --store is paired with an unrepresentable --agent", () => {
    const root = tempDirs.make("openclaw-doctor-store-invalid-");
    const store = path.join(root, "sessions.json");
    const cfg = resolveDoctorSessionSqliteConfig({
      mode: "import",
      store,
      agent: "客服",
    });
    expect(cfg.agents?.entries).toEqual({});
    expect(() =>
      resolveDoctorSessionSqliteTargets({
        mode: "import",
        store,
        agent: "客服",
        cfg,
        env: { ...process.env, OPENCLAW_STATE_DIR: root },
      }),
    ).toThrow('Unknown agent id "客服"');
  });

  it("normalizes valid mixed-case ASCII --agent ids in restore mode", () => {
    const root = tempDirs.make("openclaw-doctor-case-");
    const workStore = path.join(root, "agents", "work", "sessions", "sessions.json");
    fs.mkdirSync(path.dirname(workStore), { recursive: true });
    fs.writeFileSync(workStore, "{}");
    const cfg = { agents: { entries: { main: {}, work: {} } } };
    const env = { ...process.env, OPENCLAW_STATE_DIR: root };

    const report = resolveDoctorSessionSqliteTargets({
      mode: "restore",
      agent: "WORK",
      cfg,
      env,
    });
    expect(report.targets).toHaveLength(1);
    expect(report.targets[0]?.agentId).toBe("work");
  });
});
