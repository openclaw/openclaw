import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  prepareDoctorDatabasePreflight,
  type DoctorDatabasePreflight,
} from "../commands/doctor-database-preflight.js";
import {
  handDoctorPendingDecisionsToStop,
  traceDoctorMaintenancePending,
  type DoctorPendingDecisions,
} from "../commands/doctor-maintenance-pending.js";
import type { DoctorOptions } from "../commands/doctor-prompter.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { databaseFixture } from "../state/database-preflight-fixtures.test-support.js";
import {
  closeOpenClawAgentDatabasesAsync,
  isOpenClawAgentDatabaseOpen,
} from "../state/openclaw-agent-db.js";
import {
  closeOpenClawStateDatabaseAsync,
  isOpenClawStateDatabaseOpen,
} from "../state/openclaw-state-db.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import {
  changedStoreFiles,
  listSqliteSidecars,
  removeEmptySqliteSidecars,
  snapshotStoreFiles,
} from "../test-utils/store-snapshot.test-support.js";
import { decideDoctorPendingBeforeStop } from "./doctor-health-pending-before-stop.js";

// Doctor --fix decides the pending answers of its steps up to the config flow before it stops
// the Gateway. These run that evaluation on a healthy install: beside connections that hold the
// stores, as a serving Gateway does, and with nothing holding them, as a Gateway stopped by
// hand leaves them. It must only read in both, and leave to the stop every decision whose
// inputs only the stop has.

const STEPS = [
  "legacy-state-dir",
  "client-credentials",
  "state-database-repair",
  "database-migrations",
  "state-schema",
  "runtime-checks",
  "config-flow.agent-databases",
  "config-flow",
];

// Decided after the config flow, on its result and the repairs before them: only inside the stop.
const STOP_ONLY = ["external-config", "maintenance-ready", "boot-lifecycle", "sqlite-nocow"];

async function closeStores() {
  await closeOpenClawAgentDatabasesAsync();
  await closeOpenClawStateDatabaseAsync();
}

// Holds the stores open from another process, as a serving Gateway does, until stdin ends.
function holdStores(paths: readonly string[]) {
  return spawn(
    process.execPath,
    [
      "-e",
      `const { DatabaseSync } = require("node:sqlite");
       const held = process.argv.slice(1).map((p) => new DatabaseSync(p));
       for (const db of held) db.prepare("SELECT count(*) FROM sqlite_schema").get();
       process.stdout.write("held\\n");
       process.stdin.on("end", () => held.forEach((db) => db.close())).resume();`,
      ...paths,
    ],
    { stdio: ["pipe", "pipe", "inherit"] },
  );
}

function captureTrace() {
  vi.stubEnv("OPENCLAW_GATEWAY_STARTUP_TRACE", "1");
  const lines: string[] = [];
  vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
    lines.push(String(chunk));
    return true;
  });
  return lines;
}

describe("Doctor pending decisions before the stop", () => {
  let state: OpenClawTestState;
  let databases: ReturnType<typeof databaseFixture>;
  const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };

  // Doctor hands in the preflight its archive preparation read before the stop.
  const prepare = () => prepareDoctorDatabasePreflight();
  const decide = async (
    preflight: DoctorDatabasePreflight,
    options: DoctorOptions = { repair: true, yes: true, nonInteractive: true },
  ) => {
    const decisions: DoctorPendingDecisions = new Map();
    await decideDoctorPendingBeforeStop({
      options,
      runtime,
      root: null,
      preflight,
      automaticHeartbeatRepair: false,
      decisions,
    });
    return decisions;
  };

  beforeEach(async () => {
    state = await createOpenClawTestState({ layout: "home", prefix: "openclaw-doctor-prestop-" });
    const cfg: OpenClawConfig = {
      gateway: { mode: "local", auth: { mode: "token", token: "prestop-test-token-0123456789" } },
      agents: { entries: { main: { workspace: state.workspaceDir } } },
    };
    await state.writeConfig(cfg);
    fs.mkdirSync(state.workspaceDir, { recursive: true });
    fs.writeFileSync(path.join(state.workspaceDir, "AGENTS.md"), "# Agent\n");
    databases = databaseFixture(state.stateDir, state.env);
    databases.state();
    databases.agent("main");
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await closeStores();
    await state.cleanup();
  });

  it("decides each step up to the config flow once beside held stores and changes no file", async () => {
    const preflight = await prepare();
    // Fold the fixture's own writes into the database files, so a changed file is a write.
    databases.state().db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    databases.agent("main").db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const trace = captureTrace();
    const before = snapshotStoreFiles(state.root);

    const decisions = await decide(preflight);

    expect(changedStoreFiles(before, snapshotStoreFiles(state.root))).toEqual([]);
    expect([...decisions.keys()]).toEqual(expect.arrayContaining(STEPS));
    // Stores held open decide; neither live-store read is left undecidable.
    for (const step of ["database-migrations", "config-flow.agent-databases"]) {
      expect([step, decisions.get(step)]).toEqual([
        step,
        expect.stringMatching(/^(?:none|work)$/u),
      ]);
    }
    // Contributions and the steps after the config flow are the stop's to decide.
    expect([...decisions.keys()].filter((step) => step.startsWith("contribution."))).toEqual([]);
    expect(STOP_ONLY.filter((step) => decisions.has(step))).toEqual([]);
    const lines = trace.filter((line) => line.includes("doctor.pending"));
    // One line per decision, then the summary.
    expect(lines.filter((line) => / at=before-stop /u.test(line))).toHaveLength(decisions.size);
    const summary = lines.find((line) => /doctor\.pending-before-stop [0-9.]+ms /u.test(line));
    const counts = { none: 0, work: 0, undecidable: 0 };
    for (const answer of decisions.values()) {
      counts[answer] += 1;
    }
    expect(summary).toContain(
      ` decisions=${decisions.size} none=${counts.none} work=${counts.work} undecidable=${counts.undecidable} `,
    );
    expect(summary).toContain(" notNone=client-credentials:work,");
    expect(summary).not.toContain(" deferredAfter=");
    expect(summary).not.toContain(" failed=");
  });

  it("answers undecidable for stores nobody holds, leaves what follows to the stop, and creates no file", async () => {
    const preflight = await prepare();
    await closeStores();
    removeEmptySqliteSidecars(state.root);
    expect(listSqliteSidecars(state.root)).toEqual([]);
    const before = snapshotStoreFiles(state.root);
    const trace = captureTrace();

    const decisions = await decide(preflight);

    expect(changedStoreFiles(before, snapshotStoreFiles(state.root))).toEqual([]);
    // The first repairing step that reads a store answers undecidable. Its repair may then
    // change what the later checks read, so the stop decides them.
    const deferredAfter = /doctor\.pending-before-stop [^\n]* deferredAfter=([a-z-]+)/u.exec(
      trace.join(""),
    )?.[1];
    expect(deferredAfter).toBe("state-database-repair");
    expect(decisions.get("state-database-repair")).toBe("undecidable");
    const later = STEPS.slice(STEPS.indexOf("state-database-repair") + 1);
    expect(later.filter((step) => decisions.has(step))).toEqual([]);
  });

  it("leaves the decisions after a step with work to the stop", async () => {
    const preflight = await prepare();
    expect((await decide(preflight)).get("state-database-repair")).toBe("none");
    // Modes the state database repair hardens on every run.
    fs.chmodSync(databases.statePath, 0o644);

    const decisions = await decide(preflight);

    expect(decisions.get("state-database-repair")).toBe("work");
    expect(fs.statSync(databases.statePath).mode & 0o777).toBe(0o644);
    // The repair rewrites the state database the later checks read.
    const later = STEPS.slice(STEPS.indexOf("state-database-repair") + 1);
    expect(later.filter((step) => decisions.has(step))).toEqual([]);
  });

  it("leaves the config write check to the stop when Doctor generates a gateway token", async () => {
    // A placeholder token that `--generate-gateway-token` replaces inside the stop, after
    // which the final config write has work. Only the stop's context has that candidate.
    await state.writeConfig({
      gateway: { mode: "local", auth: { mode: "token", token: "undefined" } },
      agents: { entries: { main: { workspace: state.workspaceDir } } },
    });
    const preflight = await prepare();

    const decisions = await decide(preflight, {
      repair: true,
      yes: true,
      nonInteractive: true,
      generateGatewayToken: true,
    });

    expect(decisions.has("contribution.doctor:write-config")).toBe(false);
    // Inside the stop that receives these decisions, the write check still runs.
    const check = vi.fn(() => "work" as const);
    const handoff = handDoctorPendingDecisionsToStop(decisions);
    try {
      expect(await traceDoctorMaintenancePending("contribution.doctor:write-config", check)).toBe(
        true,
      );
    } finally {
      handoff[Symbol.dispose]();
    }
    expect(check).toHaveBeenCalledTimes(1);
  });

  it("reports its progress outside JSON output", async () => {
    const preflight = await prepare();
    const lines: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
      lines.push(String(chunk));
      return true;
    });

    await decide(preflight);
    expect(lines).toContain("Doctor: pending before stop\n");

    lines.length = 0;
    await decide(preflight, { repair: true, yes: true, nonInteractive: true, json: true });
    expect(lines.filter((line) => line.startsWith("Doctor:"))).toEqual([]);
  });

  it("does not open an agent database registered after the archive preflight", async () => {
    const preflight = await prepare();
    // The serving Gateway registers another agent after the archive warm-up read its list,
    // then closes that database: nothing holds it, so a read-only open would create sidecars.
    databases.agent("ops");
    const opsPath = databases.agentPath("ops");
    await closeStores();
    removeEmptySqliteSidecars(state.root);
    const gateway = holdStores([databases.statePath, databases.agentPath("main")]);
    try {
      await once(gateway.stdout, "data");
      const before = snapshotStoreFiles(state.root);

      const decisions = await decide(preflight);

      expect(decisions.get("config-flow.agent-databases")).toBe("undecidable");
      expect(changedStoreFiles(before, snapshotStoreFiles(state.root))).toEqual([]);
      expect(listSqliteSidecars(path.dirname(opsPath))).toEqual([]);
    } finally {
      gateway.stdin.end();
      await once(gateway, "exit");
    }
  });

  it("closes its readers of an agent database registered after the archive preflight", async () => {
    const preflight = await prepare();
    // The serving Gateway registers another agent after the archive warm-up and keeps it open.
    databases.agent("ops");
    const opsPath = databases.agentPath("ops");
    await closeStores();
    removeEmptySqliteSidecars(state.root);
    const gateway = holdStores([databases.statePath, databases.agentPath("main"), opsPath]);
    try {
      await once(gateway.stdout, "data");
      await decide(preflight);
      expect(isOpenClawAgentDatabaseOpen(opsPath)).toBe(false);
    } finally {
      gateway.stdin.end();
      await once(gateway, "exit");
    }
    expect(listSqliteSidecars(path.dirname(opsPath))).toEqual([]);
  });

  it("leaves every decision to the stop when the archive preflight is missing", async () => {
    const preflight = await import("../commands/doctor-database-preflight.js");
    const prepared = vi.spyOn(preflight, "prepareDoctorDatabasePreflight");
    const trace = captureTrace();
    const decisions: DoctorPendingDecisions = new Map();

    await decideDoctorPendingBeforeStop({
      options: { repair: true, yes: true, nonInteractive: true },
      runtime,
      root: null,
      preflight: undefined,
      automaticHeartbeatRepair: false,
      decisions,
    });

    // Archive preparation reported the failed preflight; the stop prepares its own.
    expect(prepared).not.toHaveBeenCalled();
    expect([...decisions.keys()]).toEqual([]);
    expect(trace.join("")).toMatch(
      /doctor\.pending-before-stop [^\n]* failed=no-archive-preflight/u,
    );
  });

  it("leaves no store connection of its own open for the stop", async () => {
    const preflight = await prepare();
    await closeStores();
    // The serving Gateway holds the stores from another process.
    const gateway = holdStores([databases.statePath, databases.agentPath("main")]);
    try {
      await once(gateway.stdout, "data");
      const decisions = await decide(preflight);
      // The checks read both stores beside their holder.
      expect(decisions.get("state-database-repair")).toBe("none");
      expect(decisions.get("config-flow.agent-databases")).toMatch(/^(?:none|work)$/u);
      expect(isOpenClawStateDatabaseOpen(databases.statePath)).toBe(false);
      expect(isOpenClawAgentDatabaseOpen(databases.agentPath("main"))).toBe(false);
    } finally {
      gateway.stdin.end();
      await once(gateway, "exit");
    }
    // Once the Gateway closes the stores, nothing of this process holds them either: their
    // WAL sidecars go with the last connection, as they do when Doctor decides nothing early.
    expect(listSqliteSidecars(state.root)).toEqual([]);
  });
});
