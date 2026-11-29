import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { createRequire } from "node:module";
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
import { SqliteDatabaseAdmissionRegistry } from "../infra/sqlite-database-admission-record.js";
import { databaseFixture } from "../state/database-preflight-fixtures.test-support.js";
import {
  closeOpenClawAgentDatabasesAsync,
  isOpenClawAgentDatabaseOpen,
} from "../state/openclaw-agent-db.js";
import {
  closeOpenClawStateDatabaseAsync,
  isOpenClawStateDatabaseOpen,
} from "../state/openclaw-state-db.js";
import { resolveQuarantineStorePath } from "../state/openclaw-state-db.paths.js";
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
import {
  DOCTOR_PENDING_BEFORE_STOP,
  decideDoctorPendingBeforeStop,
} from "./doctor-health-pending-before-stop.js";

// A plugin's legacy-state detector that opens its own store, as Matrix's inbound-dedupe
// detector opens a per-account database: the core guard never sees that path.
const detector = vi.hoisted(() => ({ store: undefined as string | undefined, ran: 0 }));
vi.mock("../infra/state-migrations.doctor.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../infra/state-migrations.doctor.js")>();
  return {
    ...actual,
    detectLegacyStateMigrations: async (
      ...args: Parameters<typeof actual.detectLegacyStateMigrations>
    ) => {
      detector.ran += 1;
      if (detector.store) {
        const { DatabaseSync } = await import("node:sqlite");
        new DatabaseSync(detector.store, { readOnly: true })
          .prepare("SELECT count(*) FROM sqlite_schema")
          .get();
      }
      return actual.detectLegacyStateMigrations(...args);
    },
  };
});

// Child processes the pass starts (a pooled SQLite reader would be one).
const children = vi.hoisted(() => ({ spawned: [] as ChildProcess[] }));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const recorded = ((...args: Parameters<typeof actual.spawn>) => {
    const child = actual.spawn(...args);
    children.spawned.push(child);
    return child;
  }) as typeof actual.spawn;
  const mocked = { ...actual, spawn: recorded };
  return { ...mocked, default: mocked };
});

// Doctor --fix decides the steps on DOCTOR_PENDING_BEFORE_STOP before it stops the Gateway,
// beside connections that hold the stores, as a serving Gateway does. Everything else is the
// stop's to decide. The pass must only read, and only through the live-store guard.

async function closeStores() {
  await closeOpenClawAgentDatabasesAsync();
  await closeOpenClawStateDatabaseAsync();
}

// Holds the stores open from another process, as a serving Gateway does, until stdin ends.
function holdStores(paths: readonly string[]) {
  const holder = spawn(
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
  return {
    ready: once(holder.stdout, "data"),
    release: async () => {
      holder.stdin.end();
      await once(holder, "exit");
    },
  };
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

// Every SQLite file this process opens: native opens in this thread, and core opens anywhere
// that register with the process's database admission, including workers that borrow it.
function recordSqliteOpens() {
  const opened = new Set<string>();
  const record = (location: unknown) => {
    if (typeof location === "string" && location !== ":memory:" && location !== "") {
      opened.add(path.resolve(location.replace(/^file:/u, "").split("?")[0] ?? location));
    }
  };
  const sqlite = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
  const Native = sqlite.DatabaseSync;
  class Recorded extends Native {
    constructor(...args: ConstructorParameters<typeof Native>) {
      record(args[0]);
      super(...args);
    }
  }
  sqlite.DatabaseSync = Recorded as typeof Native;
  const observe = vi.spyOn(SqliteDatabaseAdmissionRegistry.prototype, "observeLocation");
  return {
    opened: () => {
      for (const [location] of observe.mock.calls) {
        record(location);
      }
      return [...opened].map((pathname) => fs.realpathSync(pathname)).toSorted();
    },
    restore: () => {
      sqlite.DatabaseSync = Native;
    },
  };
}

describe("Doctor pending decisions before the stop", () => {
  let state: OpenClawTestState;
  let databases: ReturnType<typeof databaseFixture>;

  // Doctor hands in the preflight its archive preparation read before the stop.
  const prepare = () => prepareDoctorDatabasePreflight();
  const decide = async (
    preflight: DoctorDatabasePreflight | undefined,
    options: DoctorOptions = { repair: true, yes: true, nonInteractive: true },
  ) => {
    const decisions: DoctorPendingDecisions = new Map();
    await decideDoctorPendingBeforeStop({
      options,
      preflight,
      automaticHeartbeatRepair: false,
      decisions,
    });
    return decisions;
  };
  // The stores a serving Gateway holds open: the state database, the quarantine store and
  // the main agent's database.
  const served = () => [
    databases.statePath,
    resolveQuarantineStorePath(databases.env),
    databases.agentPath("main"),
  ];
  // The serving Gateway holds them from another process.
  const serve = async (extra: readonly string[] = []) => {
    await closeStores();
    removeEmptySqliteSidecars(state.root);
    const gateway = holdStores([...served(), ...extra].filter((p) => fs.existsSync(p)));
    await gateway.ready;
    return gateway;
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
    detector.store = undefined;
    detector.ran = 0;
    children.spawned.length = 0;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await closeStores();
    await state.cleanup();
  });

  it("decides exactly its allow-list beside held stores and changes no file", async () => {
    const preflight = await prepare();
    const gateway = await serve();
    try {
      const trace = captureTrace();
      const before = snapshotStoreFiles(state.root);

      const decisions = await decide(preflight);

      expect(changedStoreFiles(before, snapshotStoreFiles(state.root))).toEqual([]);
      expect([...decisions.keys()]).toEqual([...DOCTOR_PENDING_BEFORE_STOP]);
      expect(decisions.get("config-flow.agent-databases")).toMatch(/^(?:none|work)$/u);
      const lines = trace.filter((line) => line.includes("doctor.pending"));
      // One line per decision, then the summary.
      expect(lines.filter((line) => / at=before-stop /u.test(line))).toHaveLength(decisions.size);
      const summary = lines.find((line) => /doctor\.pending-before-stop [0-9.]+ms /u.test(line));
      expect(summary).toContain(` decisions=${DOCTOR_PENDING_BEFORE_STOP.length} `);
      expect(summary).not.toContain(" deferredAfter=");
      expect(summary).not.toContain(" failed=");
    } finally {
      await gateway.release();
    }
  });

  it("opens no SQLite store before the stop outside the guard's admitted set", async () => {
    const preflight = await prepare();
    const gateway = await serve();
    const opens = recordSqliteOpens();
    const admitted = new Set<string>();
    const spawnedBefore = children.spawned.length;
    try {
      const { collectDoctorLiveStoreReads } =
        await import("../commands/doctor-live-store-pending.js");
      const decisions = await collectDoctorLiveStoreReads(admitted, () => decide(preflight));
      expect([...decisions.keys()]).toEqual([...DOCTOR_PENDING_BEFORE_STOP]);
      // Every store opened is one the guard admitted.
      const guarded = new Set([...admitted].map((p) => fs.realpathSync(p)));
      expect(opens.opened().filter((p) => !guarded.has(p))).toEqual([]);
      expect(opens.opened().length).toBeGreaterThan(0);
      // Nor does the pass start a child process (a pooled SQLite reader would be one).
      expect(
        children.spawned.slice(spawnedBefore).map((child) => child.spawnargs.join(" ")),
      ).toEqual([]);
    } finally {
      opens.restore();
      await gateway.release();
    }
  });

  it("does not run plugin legacy-state detectors before the stop", async () => {
    // An unheld WAL store a plugin detector opens itself, beside the served stores.
    const pluginStore = path.join(state.stateDir, "plugin-detector.sqlite");
    const seeded = new (createRequire(import.meta.url)("node:sqlite").DatabaseSync)(pluginStore);
    seeded.exec("PRAGMA journal_mode=WAL; CREATE TABLE t (x)");
    seeded.close();
    detector.store = pluginStore;
    const preflight = await prepare();
    const gateway = await serve();
    try {
      const decisions = await decide(preflight);

      expect(detector.ran).toBe(0);
      expect([...decisions.keys()].filter((step) => step.includes("legacy-state"))).toEqual([
        "legacy-state-dir",
      ]);
      expect(
        listSqliteSidecars(path.dirname(pluginStore)).filter((f) =>
          f.startsWith("plugin-detector"),
        ),
      ).toEqual([]);
    } finally {
      await gateway.release();
    }
  });

  it("answers undecidable for stores nobody holds, leaves the rest to the stop, and creates no file", async () => {
    const preflight = await prepare();
    await closeStores();
    removeEmptySqliteSidecars(state.root);
    expect(listSqliteSidecars(state.root)).toEqual([]);
    const before = snapshotStoreFiles(state.root);
    const trace = captureTrace();

    const decisions = await decide(preflight);

    expect(changedStoreFiles(before, snapshotStoreFiles(state.root))).toEqual([]);
    // The state database repair may then change what the later checks read.
    expect([...decisions]).toEqual([
      ["legacy-state-dir", "none"],
      ["state-database-repair", "undecidable"],
    ]);
    expect(trace.join("")).toMatch(
      /doctor\.pending-before-stop [^\n]* deferredAfter=state-database-repair/u,
    );
  });

  it("leaves the decisions after a step with work to the stop", async () => {
    const preflight = await prepare();
    const gateway = await serve();
    try {
      // Modes the state database repair hardens on every run.
      fs.chmodSync(databases.statePath, 0o644);

      const decisions = await decide(preflight);

      expect(decisions.get("state-database-repair")).toBe("work");
      expect(fs.statSync(databases.statePath).mode & 0o777).toBe(0o644);
      expect(decisions.has("config-flow.agent-databases")).toBe(false);
    } finally {
      await gateway.release();
    }
  });

  it("leaves the config write check to the stop when Doctor generates a gateway token", async () => {
    // A placeholder token that `--generate-gateway-token` replaces inside the stop, after
    // which the final config write has work. Only the stop's context has that candidate.
    await state.writeConfig({
      gateway: { mode: "local", auth: { mode: "token", token: "undefined" } },
      agents: { entries: { main: { workspace: state.workspaceDir } } },
    });
    const preflight = await prepare();
    const gateway = await serve();
    try {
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
    } finally {
      await gateway.release();
    }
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

  it("does not open an agent database registered after the archive preflight and held by nobody", async () => {
    const preflight = await prepare();
    // The serving Gateway registers another agent after the archive warm-up read its list,
    // then closes that database: a read-only open would create its sidecars.
    databases.agent("ops");
    const opsPath = databases.agentPath("ops");
    const gateway = await serve();
    try {
      const before = snapshotStoreFiles(state.root);

      const decisions = await decide(preflight);

      expect(decisions.get("config-flow.agent-databases")).toBe("undecidable");
      expect(changedStoreFiles(before, snapshotStoreFiles(state.root))).toEqual([]);
      expect(listSqliteSidecars(path.dirname(opsPath))).toEqual([]);
    } finally {
      await gateway.release();
    }
  });

  it("closes its readers of an agent database registered after the archive preflight", async () => {
    const preflight = await prepare();
    // The serving Gateway registers another agent after the archive warm-up and keeps it open.
    databases.agent("ops");
    const opsPath = databases.agentPath("ops");
    const gateway = await serve([opsPath]);
    try {
      const decisions = await decide(preflight);
      expect(decisions.get("config-flow.agent-databases")).toMatch(/^(?:none|work)$/u);
      expect(isOpenClawAgentDatabaseOpen(opsPath)).toBe(false);
    } finally {
      await gateway.release();
    }
    expect(listSqliteSidecars(path.dirname(opsPath))).toEqual([]);
  });

  it("leaves every decision to the stop without an archive preflight or with a full integrity check", async () => {
    const preflightModule = await import("../commands/doctor-database-preflight.js");
    const prepared = vi.spyOn(preflightModule, "prepareDoctorDatabasePreflight");
    const trace = captureTrace();

    expect([...(await decide(undefined)).keys()]).toEqual([]);
    // Archive preparation reported the failed preflight; the stop prepares its own.
    expect(prepared).not.toHaveBeenCalled();
    expect(trace.join("")).toMatch(
      /doctor\.pending-before-stop [^\n]* failed=no-archive-preflight/u,
    );

    prepared.mockRestore();
    const preflight = await prepare();
    const full = await decide(preflight, {
      repair: true,
      yes: true,
      nonInteractive: true,
      fullIntegrityCheck: true,
    });
    expect([...full.keys()]).toEqual([]);
    expect(trace.join("")).toMatch(
      /doctor\.pending-before-stop [^\n]* failed=full-integrity-check/u,
    );
  });

  it("leaves no store connection of its own open for the stop", async () => {
    const preflight = await prepare();
    const gateway = await serve();
    try {
      const decisions = await decide(preflight);
      expect(decisions.get("state-database-repair")).toBe("none");
      expect(decisions.get("config-flow.agent-databases")).toMatch(/^(?:none|work)$/u);
      expect(isOpenClawStateDatabaseOpen(databases.statePath)).toBe(false);
      expect(isOpenClawAgentDatabaseOpen(databases.agentPath("main"))).toBe(false);
    } finally {
      await gateway.release();
    }
    // Once the Gateway closes the stores, nothing of this process holds them either: their
    // WAL sidecars go with the last connection, as they do when Doctor decides nothing early.
    expect(listSqliteSidecars(state.root)).toEqual([]);
  });
});
