import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { hostname } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginDoctorStateMigrationEntry as Entry } from "../plugins/doctor-contract-module.js";
import type * as DoctorContractRegistry from "../plugins/doctor-contract-registry.js";
import { defineRetiredPluginStateMigration } from "../plugins/doctor-retired-state.js";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
} from "../state/openclaw-agent-db.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { createOpenClawStateLeaseLostError } from "../state/openclaw-state-lease-error.js";
import { closeStateDatabaseForTest } from "../test-utils/database-cleanup.js";
import { createTrackedTempDirs } from "../test-utils/tracked-temp-dirs.js";
import {
  autoMigrateLegacyPluginDoctorState,
  runPluginDoctorStateMigrationPlans,
  runPostSessionPluginDoctorStateRepairs as repairPluginState,
} from "./state-migrations.plugin-doctor.js";

const controls = vi.hoisted(() => ({
  entries: [] as Entry[],
  failSettlement: false,
  revokeLeaseIn: undefined as string | undefined,
}));

const expiredLoss = {
  reason: "expired",
  expiresAt: 1_800_000_080_000,
  expiredByMs: 1_250,
  heartbeatAgeMs: 61_250,
} as const;

vi.mock("../plugins/doctor-contract-registry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof DoctorContractRegistry>();
  return {
    ...actual,
    readPluginDoctorContracts: async (
      params: Parameters<typeof actual.readPluginDoctorContracts>[0],
    ) =>
      params.surface === "stateMigrations"
        ? controls.entries
        : actual.readPluginDoctorContracts(params),
  };
});

vi.mock("../plugins/plugin-lifecycle-lease.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../plugins/plugin-lifecycle-lease.js")>();
  return {
    ...actual,
    withPluginLifecycleLease: ((options, run) =>
      actual.withPluginLifecycleLease(options, async (lease) => {
        const result = await run(lease);
        if (controls.revokeLeaseIn) {
          using db = new DatabaseSync(controls.revokeLeaseIn);
          db.exec(
            "DELETE FROM state_leases WHERE scope = 'core:agent-database-maintenance' AND lease_key = 'global'",
          );
        }
        if (controls.failSettlement) {
          throw createOpenClawStateLeaseLostError(
            {
              scope: "core:agent-database-maintenance",
              key: "global",
              leaseLabel: "agent database maintenance lease",
            },
            new Error(
              "state lease heartbeat exited: lease expired or ownership lost (exitCode=0, acquiredAt=1800000000000, lastRenewedAt=1800000020000)",
            ),
            expiredLoss,
          );
        }
        return result;
      })) satisfies typeof actual.withPluginLifecycleLease,
  };
});

const tempDirs = createTrackedTempDirs();

type Migration = Pick<Entry["migration"], "detectLegacyState"> &
  Partial<Omit<Entry["migration"], "id" | "detectLegacyState">>;
const unchanged = () => ({ changes: [], warnings: [] });
function entry(pluginId: string, id: string, migration: Migration): Entry {
  return {
    pluginId,
    channelIds: [],
    migration: { id, label: id, migrateLegacyState: unchanged, ...migration },
  };
}
function postEntry(pluginId: string, id: string, migration: Migration): Entry {
  return {
    ...entry(pluginId, id, { phase: "after-session-repair", ...migration }),
    trustedForDurableStores: false,
  };
}
function repairParams(env: NodeJS.ProcessEnv) {
  return { config: {}, env, maintenanceAuthority: { assertCurrent() {} } };
}
async function repairEnv() {
  const root = await tempDirs.make("openclaw-plugin-doctor-");
  return {
    ...process.env,
    HOME: root,
    OPENCLAW_CONFIG_PATH: path.join(root, "openclaw.json"),
    OPENCLAW_STATE_DIR: root,
  };
}
const plannedActions = () =>
  controls.entries.map(({ pluginId, migration }) => ({ pluginId, id: migration.id }));
const skippedNotices = [
  "Legacy import: legacy SQLite migration not applicable on PostgreSQL; legacy data is migrated before port. Preserve the source.",
];

afterEach(async () => {
  vi.useRealTimers();
  controls.entries = [];
  controls.failSettlement = false;
  controls.revokeLeaseIn = undefined;
  await closeOpenClawAgentDatabasesAsync();
  closeOpenClawAgentDatabasesForTest();
  await closeStateDatabaseForTest();
  await tempDirs.cleanup();
});

it.each([
  { engine: "postgres", familyEngine: undefined, skipped: true },
  { engine: "postgres", familyEngine: "sqlite", skipped: false },
  { engine: "sqlite", familyEngine: "postgres", skipped: true },
  { engine: "sqlite", familyEngine: undefined, skipped: false },
] as const)(
  "uses the effective family for legacy imports and replay: $engine / $familyEngine",
  async ({ engine, familyEngine, skipped }) => {
    const stateDir = await tempDirs.make("openclaw-doctor-sqlite-only-");
    const env = { ...process.env, OPENCLAW_STATE_DIR: stateDir };
    const config: OpenClawConfig = {
      database: {
        engine,
        ...(familyEngine ? { families: { state: { engine: familyEngine } } } : {}),
      },
    };
    let imported = false;
    const detectLegacyState = vi.fn(() => (imported ? null : { preview: ["legacy"] }));
    const migrateLegacyState = vi.fn(() => {
      imported = true;
      return { changes: ["imported"], warnings: [] };
    });
    const undeclaredDetector = vi.fn(() => null);
    controls.entries = [
      entry("legacy-owner", "legacy-import", {
        label: "Legacy import",
        sqliteOnly: { family: "state", postgresNote: "Preserve the source." },
        detectLegacyState,
        migrateLegacyState,
      }),
      entry("unrestricted-owner", "ordinary-repair", {
        detectLegacyState: undeclaredDetector,
      }),
    ];
    const params = {
      detected: { stateDir, oauthDir: stateDir, doctorOnlyStateMigrations: true },
      config,
      env,
      plannedActions: plannedActions(),
    };
    const first = await runPluginDoctorStateMigrationPlans(params);
    const replay = await runPluginDoctorStateMigrationPlans(params);

    expect(first).toMatchObject({ warnings: [], changes: skipped ? [] : ["imported"] });
    expect(replay).toMatchObject({ warnings: [], changes: [] });
    expect(detectLegacyState).toHaveBeenCalledTimes(skipped ? 0 : 2);
    expect(migrateLegacyState).toHaveBeenCalledTimes(skipped ? 0 : 1);
    expect(undeclaredDetector).toHaveBeenCalledTimes(2);
    expect(first.notices).toEqual(skipped ? skippedNotices : undefined);
    expect(replay.notices).toEqual(first.notices);
    expect(replay.completedPluginIds).toEqual(["legacy-owner", "unrestricted-owner"]);
  },
);

it.each([
  { failure: "none", stops: false },
  { failure: "migration", stops: true },
  { failure: "unreadable", stops: true },
])("stops Gateway start beside retired files only for a real failure: $failure", async (row) => {
  const stateDir = await tempDirs.make("openclaw-plugin-doctor-retired-");
  const source = path.join(stateDir, "old.json");
  fs.writeFileSync(source, "{}");
  controls.entries = [
    entry(
      "retired-owner",
      "retired",
      defineRetiredPluginStateMigration({
        id: "retired",
        label: "Old settings",
        intermediateVersion: "2026.9.5",
        findSources: () => [source],
      }),
    ),
    entry("other-owner", "import", {
      detectLegacyState: () => {
        if (row.failure === "unreadable") {
          throw Object.assign(new Error("denied"), { code: "EACCES" });
        }
        return row.failure === "migration" ? { preview: ["pending"] } : null;
      },
      migrateLegacyState: () => {
        throw new Error("import failed");
      },
    }),
  ];

  const result = await runPluginDoctorStateMigrationPlans({
    detected: { stateDir, oauthDir: stateDir, invocationPurpose: "startup" },
    config: {},
    env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
  });

  const kept = path.join(path.dirname(source), "retired-before-july-2026", path.basename(source));
  expect(result.changes).toContainEqual(expect.stringContaining(kept));
  expect(result.warningDisposition).toBeUndefined();
  expect(result.warnings.length > 0).toBe(row.stops);
  expect(fs.existsSync(source)).toBe(false);
  expect(fs.readFileSync(kept, "utf8")).toBe("{}");
});

it("refuses pre-July shared schema before plugin migrations", async () => {
  const root = await tempDirs.make("openclaw-plugin-doctor-shared-schema-");
  const stateDir = path.join(root, ".openclaw");
  const env = { ...process.env, HOME: root, OPENCLAW_STATE_DIR: stateDir };
  const cfg = {};
  const stateDbPath = path.join(stateDir, "state", "openclaw.sqlite");
  fs.mkdirSync(path.dirname(stateDbPath), { recursive: true });
  {
    using db = new DatabaseSync(stateDbPath);
    db.exec(`
      CREATE TABLE agent_databases (
        agent_id TEXT PRIMARY KEY,
        path TEXT NOT NULL,
        schema_version INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        size_bytes INTEGER
      );
      INSERT INTO agent_databases VALUES ('main', 'agent.sqlite', 1, 10, 20);
    `);
  }
  const migrateLegacyState = vi.fn(() => ({
    changes: ["plugin state migrated"],
    warnings: [],
  }));
  controls.entries = [
    entry("memory-core", "memory-core-test", {
      detectLegacyState: () => ({ preview: ["plugin state"] }),
      migrateLegacyState,
    }),
  ];

  await expect(
    autoMigrateLegacyPluginDoctorState({ config: cfg, env, homedir: () => root }),
  ).rejects.toThrow("unsupported agent database registry schema");
  expect(migrateLegacyState).not.toHaveBeenCalled();
  {
    using preserved = new DatabaseSync(stateDbPath, { readOnly: true });
    expect(preserved.prepare("SELECT * FROM agent_databases").all()).toEqual([
      {
        agent_id: "main",
        path: "agent.sqlite",
        schema_version: 1,
        last_seen_at: 10,
        size_bytes: 20,
      },
    ]);
  }

  const result = await autoMigrateLegacyPluginDoctorState({
    config: cfg,
    env,
    homedir: () => root,
    doctorOnlyStateMigrations: true,
  });

  expect(result.warnings).toEqual([
    expect.stringContaining("unsupported agent database registry schema"),
  ]);
  expect(result.changes).toEqual([]);
  expect(migrateLegacyState).not.toHaveBeenCalled();
});
it.each([
  ["reordered", ["z-prepare", "a-finalize"], ["a-finalize", "z-prepare"]],
  ["removed", ["z-prepare", "a-finalize"], ["z-prepare"]],
  ["duplicated", ["z-prepare", "z-prepare"], ["z-prepare", "z-prepare"]],
] as const)(
  "refuses a genuinely %s action within one owner",
  async (_name, actionIds, plannedIds) => {
    const env = await repairEnv();
    const detect = vi.fn(() => ({ preview: ["pending"] }));
    const migrate = vi.fn(unchanged);
    controls.entries = actionIds.map((id) =>
      postEntry("owner", id, {
        detectLegacyState: detect,
        migrateLegacyState: migrate,
      }),
    );

    await expect(
      repairPluginState({
        ...repairParams(env),
        plannedActions: plannedIds.map((id) => ({ pluginId: "owner", id })),
      }),
    ).resolves.toEqual({
      changes: [],
      completedPluginIds: undefined,
      requiredPluginIds: ["owner"],
      warnings: [expect.stringContaining("immutable action order")],
      warningDisposition: undefined,
    });
    expect(detect).not.toHaveBeenCalled();
    expect(migrate).not.toHaveBeenCalled();
  },
);

it.each([
  ["none", undefined, undefined],
  ["later-action", "second action failed", undefined],
  ["later-warning", "refusal", undefined],
  ["detector", "second detector failed", undefined],
  ["missing-lease", "lease loss: missing", { reason: "missing" }],
  [
    "lease-settlement",
    "lease expired or ownership lost (exitCode=0, acquiredAt=1800000000000, lastRenewedAt=1800000020000)",
    expiredLoss,
  ],
] as const)(
  "preserves completed mutations and replay truth when failure is %s",
  async (failure, message, expectedLoss) => {
    const env = await repairEnv();
    const root = env.OPENCLAW_STATE_DIR;
    const markers = [path.join(root, "first"), path.join(root, "second")] as const;
    controls.failSettlement = failure === "lease-settlement";
    if (failure === "missing-lease") {
      controls.revokeLeaseIn = resolveOpenClawStateSqlitePath(env);
    }
    controls.entries = markers.map((marker, index) =>
      postEntry("settlement-owner", `action-${index}`, {
        label: `Action ${index}`,
        detectLegacyState: () => {
          if (failure === "detector" && index === 1) {
            throw new Error("second detector failed");
          }
          return fs.existsSync(marker) ? null : { preview: ["pending"] };
        },
        migrateLegacyState: () => {
          if (failure === "later-action" && index === 1) {
            throw new Error("second action failed");
          }
          fs.writeFileSync(marker, "committed");
          return {
            changes: [`committed action ${index}`],
            warnings: index === 0 ? ["advisory"] : failure === "later-warning" ? ["refusal"] : [],
            ...(index === 0 ? { warningDisposition: "recoverable" as const } : {}),
          };
        },
      }),
    );
    const params = {
      ...repairParams(env),
      plannedActions: plannedActions(),
      beforeCompletion: async () => {},
    };

    const first = await repairPluginState(params);

    expect(first.requiredPluginIds).toEqual(["settlement-owner"]);
    expect(first.completedPluginIds).toBeUndefined();
    expect(first.leaseLoss).toEqual(expectedLoss);
    expect(fs.readFileSync(markers[0], "utf8")).toBe("committed");
    expect(fs.existsSync(markers[1])).toBe(!["later-action", "detector"].includes(failure));
    expect(first.changes).toEqual(
      ["later-action", "detector"].includes(failure)
        ? ["committed action 0"]
        : ["committed action 0", "committed action 1"],
    );
    if (failure === "none") {
      expect(first.warnings).toEqual(["advisory"]);
      expect(first.warningDisposition).toBe("recoverable");
    } else {
      expect(first.warningDisposition).toBeUndefined();
      expect(first.warnings.join("\n")).toContain(message);
    }

    const replay = await repairPluginState(params);
    expect(replay).toMatchObject({ requiredPluginIds: ["settlement-owner"], changes: [] });
    expect(replay.leaseLoss).toEqual(expectedLoss);
    expect(replay.completedPluginIds).toEqual(
      failure === "none" || failure === "later-warning" ? ["settlement-owner"] : undefined,
    );
    expect(fs.readFileSync(markers[0], "utf8")).toBe("committed");
  },
);

it.each([false, true])(
  "runs default-phase detectors only for a completion consumer (%s)",
  async (consumer) => {
    const env = await repairEnv();
    const detected: string[] = [];
    controls.entries = (["default", "after-session-repair"] as const).map((phase) =>
      postEntry("owner", `${phase}-action`, {
        phase: phase === "default" ? undefined : phase,
        detectLegacyState: () => {
          detected.push(phase);
          return null;
        },
      }),
    );
    const result = await repairPluginState({
      ...repairParams(env),
      ...(consumer ? { beforeCompletion: async () => {} } : {}),
    });
    expect(detected).toEqual(
      consumer ? ["after-session-repair", "default"] : ["after-session-repair"],
    );
    expect(result).toEqual({
      changes: [],
      completedPluginIds: consumer ? ["owner"] : undefined,
      requiredPluginIds: ["owner"],
      warnings: [],
    });
  },
);

it("waits out a lifecycle lease that a stopped pre-2026.11.5 Gateway left behind", async () => {
  const env = await repairEnv();
  controls.entries = [postEntry("owner", "action", { detectLegacyState: () => null })];
  const params = { ...repairParams(env), beforeCompletion: async () => {} };
  await expect(repairPluginState(params)).resolves.toMatchObject({ warnings: [] });
  const databasePath = resolveOpenClawStateSqlitePath(env);
  {
    using db = new DatabaseSync(databasePath);
    const owner = {
      pid: spawnSync(process.execPath, ["-e", ""]).pid,
      host: hostname(),
      startedAt: 1,
    };
    const now = Date.now();
    db.prepare(
      `INSERT INTO state_leases (scope, lease_key, owner, expires_at, heartbeat_at, payload_json, created_at, updated_at)
       VALUES ('core:plugin-lifecycle', 'global', 'stopped-gateway', ?, ?, ?, ?, ?)`,
    ).run(now + 300_000, now, JSON.stringify({ owner }), now, now);
  }
  vi.useFakeTimers({ toFake: ["performance"] });
  let settled = false;
  const repair = repairPluginState(params).finally(() => {
    settled = true;
  });
  for (let step = 0; step < 20; step += 1) {
    if (settled) {
      break;
    }
    vi.advanceTimersByTime(1_000);
    await delay(50);
  }
  expect(settled).toBe(false);
  const expire = spawn(process.execPath, [
    "-e",
    `new (require("node:sqlite").DatabaseSync)(process.argv[1], { timeout: 30000 })
       .prepare("DELETE FROM state_leases WHERE owner = 'stopped-gateway'").run();`,
    databasePath,
  ]);
  expect(await once(expire, "exit")).toEqual([0, null]);
  await expect(repair).resolves.toMatchObject({ completedPluginIds: ["owner"], warnings: [] });
});
