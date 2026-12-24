import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createManager as createTunnelManager,
  environment,
  startRequest,
} from "../gateway/worker-environments/node-worker-tunnel.test-support.js";
import { find as findPlacement } from "../gateway/worker-environments/placement-row-codec.js";
import {
  buildLegacyStateMigrationPreludeSteps,
  buildUnresolvedBlockedPreludeSteps,
} from "../infra/state-migrations.prelude.js";
import { runLegacyStateMigrationSteps } from "../infra/state-migrations.steps.js";
import type { LegacyStateMigrationInvocationPurpose } from "../infra/state-migrations.types.js";
import { EMPTY_LEGACY_SESSION_SURFACES } from "../plugins/legacy-session-surfaces.types.js";
import {
  cleanupPluginLoaderFixturesForTest,
  resetPluginLoaderTestStateForTest,
  useNoBundledPlugins,
  writePlugin,
} from "../plugins/loader.test-fixtures.js";
import { updatePluginManifest } from "../plugins/loader.test-harness.js";
import {
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import {
  hasWorkerPlacementExecutionModeWork,
  migrateWorkerPlacementExecutionMode,
} from "./doctor-worker-placement-execution-mode.js";

const STEP_ID = "worker-placement-execution-mode";

type Mode = "worker-turn" | "remote-exec" | null;
type State =
  | "local"
  | "requested"
  | "provisioning"
  | "syncing"
  | "starting"
  | "active"
  | "draining"
  | "reconciling"
  | "reclaimed"
  | "failed";

const STATES: readonly State[] = [
  "local",
  "requested",
  "provisioning",
  "syncing",
  "starting",
  "active",
  "draining",
  "reconciling",
  "reclaimed",
  "failed",
];

let state: OpenClawTestState;

beforeEach(async () => {
  state = await createOpenClawTestState({ scenario: "minimal" });
});

afterEach(async () => {
  closeOpenClawStateDatabaseForTest();
  await state?.cleanup();
});

function db() {
  return openOpenClawStateDatabase({ env: state.env }).db;
}

function seed(
  sessionId: string,
  placementState: State,
  mode: Mode,
  claim?: "local" | "worker",
  environmentId = "env-1",
) {
  const env = placementState === "local" || placementState === "requested" ? null : environmentId;
  const bundle = ["local", "requested", "provisioning", "failed"].includes(placementState)
    ? null
    : "bundle-1";
  const workspace = ["starting", "active", "draining", "reconciling", "reclaimed"].includes(
    placementState,
  );
  const epoch = ["active", "draining", "reconciling", "reclaimed"].includes(placementState)
    ? 3
    : null;
  const terminal = placementState === "reclaimed" || placementState === "failed" ? 5 : null;
  db()
    .prepare(
      `INSERT INTO worker_session_placements (
        session_id, agent_id, session_key, execution_mode, state, environment_id,
        transition_generation, active_owner_epoch, workspace_base_manifest_ref,
        remote_workspace_dir, worker_bundle_hash, recovery_error, turn_claim_owner,
        turn_claim_id, turn_claim_run_id, turn_claim_generation, turn_claim_owner_epoch,
        created_at_ms, updated_at_ms, state_changed_at_ms, terminal_at_ms
      ) VALUES (?, 'main', ?, ?, ?, ?, 4, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 2, 3, ?)`,
    )
    .run(
      sessionId,
      `agent:main:${sessionId}`,
      mode,
      placementState,
      env,
      epoch,
      workspace ? "manifest-1" : null,
      workspace ? "/remote/workspace" : null,
      bundle,
      placementState === "failed" ? "worker lost" : null,
      claim ?? null,
      claim ? `claim-${sessionId}` : null,
      claim ? `run-${sessionId}` : null,
      claim ? 4 : null,
      claim === "worker" ? epoch : null,
      terminal,
    );
}

function seedEnvironment(
  environmentId: string,
  executionMode: "worker-turn" | "remote-exec",
  snapshot = JSON.stringify({ provider: "device", settings: {}, executionMode }),
  environmentState = "failed",
  providerId = "device",
) {
  db()
    .prepare(
      `INSERT INTO worker_environments (
        environment_id, provider_id, profile_id, profile_snapshot_json, provision_operation_id,
        state, created_at_ms, updated_at_ms, state_changed_at_ms
      ) VALUES (?, ?, 'laptop', ?, ?, ?, 1, 2, 3)`,
    )
    .run(environmentId, providerId, snapshot, `op-${environmentId}`, environmentState);
}

function environmentModes() {
  return Object.fromEntries(
    db()
      .prepare("SELECT environment_id, profile_snapshot_json FROM worker_environments")
      .all()
      .map((entry) => [
        entry.environment_id,
        (JSON.parse(String(entry.profile_snapshot_json)) as { executionMode?: string })
          .executionMode,
      ]),
  );
}

function environmentSnapshot(environmentId: string) {
  const entry = db()
    .prepare("SELECT profile_snapshot_json FROM worker_environments WHERE environment_id = ?")
    .get(environmentId);
  return JSON.parse(String(entry?.profile_snapshot_json)) as {
    executionMode?: "worker-turn" | "remote-exec";
  };
}

function rows() {
  return db().prepare("SELECT * FROM worker_session_placements ORDER BY session_id").all();
}

function row(sessionId: string) {
  return db()
    .prepare("SELECT * FROM worker_session_placements WHERE session_id = ?")
    .get(sessionId);
}

function modes() {
  return Object.fromEntries(
    db()
      .prepare("SELECT session_id, execution_mode FROM worker_session_placements")
      .all()
      .map((entry) => [entry.session_id, entry.execution_mode]),
  );
}

function preludeSteps(invocationPurpose: LegacyStateMigrationInvocationPurpose) {
  return buildLegacyStateMigrationPreludeSteps({
    mode: "doctor",
    invocationPurpose,
    config: {},
    configPath: path.join(state.stateDir, "openclaw.json"),
    configIncludedPaths: [],
    stateDir: state.stateDir,
    env: state.env,
    homedir: () => state.stateDir,
    agentDatabaseTargets: [],
    pluginSessionStoreAgentIds: [],
    legacySessionSurfaces: EMPTY_LEGACY_SESSION_SURFACES,
  });
}

async function runDoctorStep() {
  const steps = preludeSteps("doctor").filter((step) => step.id === STEP_ID);
  expect(steps).toHaveLength(1);
  const result = await runLegacyStateMigrationSteps(steps);
  expect(result.haltedBy).toBeUndefined();
  expect(result.receipts.map((receipt) => receipt.id)).toEqual([STEP_ID]);
  return result.entries[0]!.result;
}

const heldWarning = (...sessionIds: string[]) =>
  `Left chat(s) ${sessionIds.map((id) => `agent:main:${id}`).join(", ")} unchanged: a reply or machine setup from before the update is not finished. Leave the Gateway running so it can settle or cancel that work; if the chat's machine is offline, connect it. Then restart the Gateway.`;

describe("Doctor worker placement execution mode migration", () => {
  it("runs as a state migration step only in Doctor", () => {
    expect(preludeSteps("doctor").map((step) => step.id)).toContain(STEP_ID);
    expect(preludeSteps("startup").map((step) => step.id)).not.toContain(STEP_ID);
    expect(buildUnresolvedBlockedPreludeSteps("doctor", "doctor").map((step) => step.id)).toContain(
      STEP_ID,
    );
    expect(
      buildUnresolvedBlockedPreludeSteps("doctor", "startup").map((step) => step.id),
    ).not.toContain(STEP_ID);
    expect(
      buildUnresolvedBlockedPreludeSteps("automatic", "startup").map((step) => step.id),
    ).not.toContain(STEP_ID);
  });

  it("is a no-op without a state database or placements", async () => {
    expect(await hasWorkerPlacementExecutionModeWork(state.env)).toBe(false);
    expect(await runDoctorStep()).toEqual({ changes: [], warnings: [] });
    db();
    expect(await hasWorkerPlacementExecutionModeWork(state.env)).toBe(false);
    expect(await runDoctorStep()).toEqual({ changes: [], warnings: [] });
  });

  it("moves every unclaimed worker-turn and unset placement to remote-exec in every state", async () => {
    for (const placementState of STATES) {
      seed(`${placementState}-worker-turn`, placementState, "worker-turn");
      seed(`${placementState}-unset`, placementState, null);
      seed(`${placementState}-remote-exec`, placementState, "remote-exec");
    }
    const remoteBefore = STATES.map((placementState) => row(`${placementState}-remote-exec`));
    const before = new Map(rows().map((entry) => [entry.session_id, entry]));
    expect(await hasWorkerPlacementExecutionModeWork(state.env)).toBe(true);

    expect(await runDoctorStep()).toEqual({
      changes: [
        "Moved 10 unclaimed worker session placement(s) from execution_mode worker-turn to remote-exec.",
        "Moved 10 unclaimed worker session placement(s) without an execution_mode to remote-exec.",
      ],
      warnings: [],
    });

    for (const entry of rows()) {
      expect(entry).toEqual({ ...before.get(entry.session_id), execution_mode: "remote-exec" });
      const decoded = findPlacement(db(), String(entry.session_id));
      expect(decoded?.executionMode).toBe("remote-exec");
    }
    expect(STATES.map((placementState) => row(`${placementState}-remote-exec`))).toEqual(
      remoteBefore,
    );
    expect(await hasWorkerPlacementExecutionModeWork(state.env)).toBe(false);
  });

  it("migrates independent rows past a malformed environment snapshot and reports it", async () => {
    seedEnvironment("env-malformed", "worker-turn", "{not json");
    seedEnvironment("env-legacy", "worker-turn");
    seed("unrelated", "requested", "worker-turn");

    expect(await runDoctorStep()).toEqual({
      changes: [
        "Moved 1 unclaimed worker session placement(s) from execution_mode worker-turn to remote-exec.",
        "Moved 1 worker environment profile snapshot(s) to execution mode remote-exec.",
      ],
      warnings: [
        "Left 1 worker environment(s) with an unreadable profile snapshot unchanged; reclaim or destroy them from the session placement.",
      ],
      warningDisposition: "recoverable",
    });
    expect(modes()).toEqual({ unrelated: "remote-exec" });
    expect(
      db()
        .prepare("SELECT profile_snapshot_json FROM worker_environments WHERE environment_id = ?")
        .get("env-malformed"),
    ).toEqual({ profile_snapshot_json: "{not json" });
    expect(await hasWorkerPlacementExecutionModeWork(state.env)).toBe(false);
  });

  it("keeps an unfinished allocation and its placement until the provider settles it", async () => {
    seedEnvironment("env-1", "worker-turn", undefined, "provisioning");
    seed("allocating", "provisioning", "worker-turn");
    seedEnvironment("env-only", "worker-turn");
    seed("worker-unseeded", "requested", "worker-turn");
    const allocatingBefore = row("allocating");
    expect(await hasWorkerPlacementExecutionModeWork(state.env)).toBe(true);

    expect((await runDoctorStep()).warnings).toEqual([heldWarning("allocating")]);
    expect(row("allocating")).toEqual(allocatingBefore);
    expect(environmentModes()).toEqual({ "env-1": "worker-turn", "env-only": "remote-exec" });
    expect(await hasWorkerPlacementExecutionModeWork(state.env)).toBe(false);

    db()
      .prepare("UPDATE worker_environments SET state = 'failed' WHERE environment_id = 'env-1'")
      .run();
    expect(await hasWorkerPlacementExecutionModeWork(state.env)).toBe(true);
    await runDoctorStep();
    expect(modes()).toMatchObject({ allocating: "remote-exec" });
    expect(environmentModes()).toMatchObject({ "env-1": "remote-exec" });
  });

  it("reports an unreadable snapshot even when nothing else can migrate", async () => {
    seedEnvironment("env-malformed", "worker-turn", "{not json");
    expect(await hasWorkerPlacementExecutionModeWork(state.env)).toBe(false);
    const atStart = () =>
      migrateWorkerPlacementExecutionMode(state.env, { config: {}, refusedOnly: true });
    expect(await atStart()).toEqual({ changes: [], warnings: [] });
    seed("old", "active", "worker-turn");
    expect(await atStart()).toEqual({
      changes: [
        "Moved 1 unclaimed worker session placement(s) from execution_mode worker-turn to remote-exec.",
      ],
      warnings: [],
    });
    expect(await runDoctorStep()).toEqual({
      changes: [],
      warnings: [
        "Left 1 worker environment(s) with an unreadable profile snapshot unchanged; reclaim or destroy them from the session placement.",
      ],
      warningDisposition: "recoverable",
    });
  });

  it("leaves claimed placements untouched until their claim is released", async () => {
    seed("worker-claim", "active", "worker-turn", "worker");
    seed("worker-claim-unset", "draining", null, "worker");
    seed("local-claim", "local", "worker-turn", "local");
    seed("failed-local-claim", "failed", null, "local");
    seed("remote-local-claim", "active", "remote-exec", "local");
    seed("unclaimed", "requested", "worker-turn");
    const claimedBefore = [
      "worker-claim",
      "worker-claim-unset",
      "local-claim",
      "failed-local-claim",
      "remote-local-claim",
    ].map((sessionId) => ({ sessionId, entry: row(sessionId) }));

    expect(await runDoctorStep()).toEqual({
      changes: [
        "Moved 1 unclaimed worker session placement(s) from execution_mode worker-turn to remote-exec.",
      ],
      warnings: [heldWarning("worker-claim", "worker-claim-unset", "failed-local-claim")],
      warningDisposition: "recoverable",
    });
    for (const { sessionId, entry } of claimedBefore) {
      expect(row(sessionId)).toEqual(entry);
    }
    expect(modes()).toMatchObject({ unclaimed: "remote-exec" });

    db()
      .prepare(
        `UPDATE worker_session_placements
          SET turn_claim_owner = NULL, turn_claim_id = NULL, turn_claim_run_id = NULL,
            turn_claim_generation = NULL, turn_claim_owner_epoch = NULL, updated_at_ms = 9
          WHERE session_id IN ('worker-claim', 'worker-claim-unset', 'failed-local-claim')`,
      )
      .run();
    expect(await hasWorkerPlacementExecutionModeWork(state.env)).toBe(true);

    expect(await runDoctorStep()).toEqual({
      changes: [
        "Moved 1 unclaimed worker session placement(s) from execution_mode worker-turn to remote-exec.",
        "Moved 2 unclaimed worker session placement(s) without an execution_mode to remote-exec.",
      ],
      warnings: [],
    });
    expect(modes()).toEqual({
      "worker-claim": "remote-exec",
      "worker-claim-unset": "remote-exec",
      "local-claim": "worker-turn",
      "failed-local-claim": "remote-exec",
      "remote-local-claim": "remote-exec",
      unclaimed: "remote-exec",
    });
  });

  it("moves attached environment snapshots with their placements and holds pinned environments", async () => {
    seedEnvironment("env-1", "worker-turn");
    seedEnvironment("env-2", "worker-turn");
    seedEnvironment("env-3", "remote-exec");
    seed("free", "active", "worker-turn");
    seed("pinned", "active", "worker-turn", "worker");
    seed("pinned-peer", "active", "worker-turn");
    db()
      .prepare(
        "UPDATE worker_session_placements SET environment_id = 'env-2' WHERE session_id IN ('pinned', 'pinned-peer')",
      )
      .run();

    expect(await runDoctorStep()).toEqual({
      changes: [
        "Moved 1 unclaimed worker session placement(s) from execution_mode worker-turn to remote-exec.",
        "Moved 1 worker environment profile snapshot(s) to execution mode remote-exec.",
      ],
      warnings: [heldWarning("pinned", "pinned-peer")],
      warningDisposition: "recoverable",
    });
    expect(modes()).toEqual({
      free: "remote-exec",
      pinned: "worker-turn",
      "pinned-peer": "worker-turn",
    });
    expect(environmentModes()).toEqual({
      "env-1": "remote-exec",
      "env-2": "worker-turn",
      "env-3": "remote-exec",
    });
    expect(await hasWorkerPlacementExecutionModeWork(state.env)).toBe(false);

    db()
      .prepare(
        `UPDATE worker_session_placements
          SET turn_claim_owner = NULL, turn_claim_id = NULL, turn_claim_run_id = NULL,
            turn_claim_generation = NULL, turn_claim_owner_epoch = NULL
          WHERE session_id = 'pinned'`,
      )
      .run();
    expect(await hasWorkerPlacementExecutionModeWork(state.env)).toBe(true);
    expect(await runDoctorStep()).toEqual({
      changes: [
        "Moved 2 unclaimed worker session placement(s) from execution_mode worker-turn to remote-exec.",
        "Moved 1 worker environment profile snapshot(s) to execution mode remote-exec.",
      ],
      warnings: [],
    });
    expect(environmentModes()).toEqual({
      "env-1": "remote-exec",
      "env-2": "remote-exec",
      "env-3": "remote-exec",
    });
    expect(await runDoctorStep()).toEqual({ changes: [], warnings: [] });
  });

  it("migrates only providers that support remote-exec and keeps the rest recoverable", async () => {
    const snapshot = (provider: string) =>
      JSON.stringify({ provider, settings: {}, executionMode: "worker-turn" });
    seedEnvironment("env-1", "worker-turn");
    seedEnvironment("env-both", "worker-turn", snapshot("cloudbox"), "failed", "cloudbox");
    seedEnvironment("env-legacy", "worker-turn", snapshot("legacy"), "failed", "legacy");
    seed("device", "active", "worker-turn");
    seed("both", "active", "worker-turn");
    seed("legacy", "active", "worker-turn");
    db()
      .prepare("UPDATE worker_session_placements SET environment_id = ? WHERE session_id = ?")
      .run("env-both", "both");
    db()
      .prepare("UPDATE worker_session_placements SET environment_id = ? WHERE session_id = ?")
      .run("env-legacy", "legacy");
    const asked: string[][] = [];
    const migrate = () =>
      migrateWorkerPlacementExecutionMode(state.env, {
        config: {},
        resolveRemoteExecProviders: async (ids) => {
          asked.push([...ids].toSorted());
          return new Set(ids.filter((id) => id === "cloudbox"));
        },
      });
    const warning =
      "Left worker placements on provider(s) legacy at execution_mode worker-turn: the provider is not installed or does not support remote-exec, which OpenClaw sessions now require. Update or enable the provider plugin and run openclaw doctor --fix again, or move those sessions to the Gateway or another device. Affected chat(s): agent:main:legacy.";

    expect(await migrate()).toEqual({
      changes: [
        "Moved 2 unclaimed worker session placement(s) from execution_mode worker-turn to remote-exec.",
        "Moved 2 worker environment profile snapshot(s) to execution mode remote-exec.",
      ],
      warnings: [warning],
      warningDisposition: "recoverable",
    });
    expect(asked).toEqual([["cloudbox", "legacy"]]);
    expect(modes()).toEqual({ device: "remote-exec", both: "remote-exec", legacy: "worker-turn" });
    expect(environmentModes()).toEqual({
      "env-1": "remote-exec",
      "env-both": "remote-exec",
      "env-legacy": "worker-turn",
    });
    const after = rows();
    expect(await migrate()).toEqual({
      changes: [],
      warnings: [warning],
      warningDisposition: "recoverable",
    });
    expect(rows()).toEqual(after);
  });

  it("keeps placements on a provider no installed plugin registers", async () => {
    seedEnvironment(
      "env-1",
      "worker-turn",
      JSON.stringify({ provider: "acme", settings: {}, executionMode: "worker-turn" }),
      "failed",
      "acme",
    );
    seed("acme", "active", "worker-turn");
    seed("local", "local", "worker-turn");

    const result = await runDoctorStep();
    expect(result.changes).toEqual([
      "Moved 1 unclaimed worker session placement(s) from execution_mode worker-turn to remote-exec.",
    ]);
    expect(result.warnings).toEqual([expect.stringContaining("provider(s) acme")]);
    expect(modes()).toEqual({ acme: "worker-turn", local: "remote-exec" });
    expect(environmentModes()).toEqual({ "env-1": "worker-turn" });
  });

  it("moves a mode-less snapshot with its legacy placement so recovery and sandbox ops share one tunnel", async () => {
    seedEnvironment("env-1", "worker-turn", JSON.stringify({ provider: "device", settings: {} }));
    seed("legacy", "active", null);

    expect(await runDoctorStep()).toEqual({
      changes: [
        "Moved 1 unclaimed worker session placement(s) without an execution_mode to remote-exec.",
        "Moved 1 worker environment profile snapshot(s) to execution mode remote-exec.",
      ],
      warnings: [],
    });
    expect(environmentModes()).toEqual({ "env-1": "remote-exec" });
    expect(await runDoctorStep()).toEqual({ changes: [], warnings: [] });

    // Recovery picks the tunnel mode from the stored snapshot, as environment-access does;
    // the next sandbox op then asks for remote-exec in the same owner epoch.
    const record = environment();
    const { executionMode } = environmentSnapshot("env-1");
    if (executionMode) {
      record.profileSnapshot = { ...record.profileSnapshot, executionMode };
    }
    const manager = createTunnelManager(record);
    const recovered = await manager.start({
      ...startRequest(),
      executionMode:
        record.profileSnapshot.executionMode === "remote-exec" ? "remote-exec" : "worker-turn",
    });
    await expect(manager.start({ ...startRequest(), executionMode: "remote-exec" })).resolves.toBe(
      recovered,
    );
  });

  it("rewrites only readable object snapshots in a mixed batch and leaves the rest without rolling back", async () => {
    const snapshots = {
      "env-modeless": JSON.stringify({ provider: "device", settings: {} }),
      "env-null": "null",
      "env-array": "[]",
      "env-moded": JSON.stringify({
        provider: "device",
        settings: {},
        executionMode: "remote-exec",
      }),
    };
    for (const [environmentId, snapshot] of Object.entries(snapshots)) {
      seedEnvironment(environmentId, "worker-turn", snapshot);
      seed(`on-${environmentId}`, "active", null, undefined, environmentId);
    }
    const unreadable = {
      changes: [],
      warnings: [
        "Left 2 worker environment(s) with an unreadable profile snapshot unchanged; reclaim or destroy them from the session placement.",
      ],
      warningDisposition: "recoverable",
    };

    expect(await runDoctorStep()).toEqual({
      ...unreadable,
      changes: [
        "Moved 4 unclaimed worker session placement(s) without an execution_mode to remote-exec.",
        "Moved 1 worker environment profile snapshot(s) to execution mode remote-exec.",
      ],
    });
    expect(Object.values(modes())).toEqual(Array(4).fill("remote-exec"));
    expect(environmentSnapshot("env-modeless").executionMode).toBe("remote-exec");
    expect(environmentSnapshot("env-moded").executionMode).toBe("remote-exec");
    for (const environmentId of ["env-null", "env-array", "env-moded"] as const) {
      expect(
        db()
          .prepare("SELECT profile_snapshot_json FROM worker_environments WHERE environment_id = ?")
          .get(environmentId),
      ).toEqual({ profile_snapshot_json: snapshots[environmentId] });
    }
    const after = rows();
    expect(await hasWorkerPlacementExecutionModeWork(state.env)).toBe(false);
    expect(await runDoctorStep()).toEqual(unreadable);
    expect(rows()).toEqual(after);
  });

  it("makes no change on a second run", async () => {
    for (const placementState of STATES) {
      seed(`${placementState}-worker-turn`, placementState, "worker-turn");
      seed(`${placementState}-unset`, placementState, null);
    }
    seed("claimed", "active", "worker-turn", "worker");
    await runDoctorStep();
    const sharingClaimedMachine = STATES.flatMap((placementState) =>
      placementState === "local" || placementState === "requested"
        ? []
        : [`${placementState}-worker-turn`, `${placementState}-unset`],
    );
    const after = rows();

    expect(await runDoctorStep()).toEqual({
      changes: [],
      warnings: [heldWarning(...sharingClaimedMachine, "claimed")],
      warningDisposition: "recoverable",
    });
    expect(rows()).toEqual(after);
  });

  it("loads provider plugins at Gateway start only for chats that still have a machine, and a broken one holds back only its own", async () => {
    useNoBundledPlugins();
    try {
      const loads = path.join(state.stateDir, "plugin-loads");
      const plugins = ["broken", "healthy"].map((id) => {
        const plugin = writePlugin({
          id: `${id}-plugin`,
          registration: `require("node:fs").appendFileSync(${JSON.stringify(loads)}, "${id} ");
            ${id === "broken" ? 'throw new Error("register boom");' : ""}
            api.registerWorkerProvider({
              id: "${id}",
              supportedExecutionModes: ["remote-exec"],
              resolveAllocation: async () => ({ leaseId: "unused", sharedHost: false }),
              provision: async () => { throw new Error("not called"); },
              inspect: async () => ({ status: "unknown" }),
              destroy: async () => {},
            });`,
        });
        updatePluginManifest(plugin, { contracts: { workerProviders: [id] } });
        const cloud = JSON.stringify({ provider: id, settings: {}, executionMode: "worker-turn" });
        seedEnvironment(`env-${id}`, "worker-turn", cloud, "destroyed", id);
        return plugin;
      });
      seed("local", "local", null);
      seed("finished", "reclaimed", "worker-turn", undefined, "env-healthy");
      const start = () =>
        migrateWorkerPlacementExecutionMode(state.env, {
          config: {
            plugins: {
              allow: plugins.map((plugin) => plugin.id),
              load: { paths: plugins.map((plugin) => plugin.file) },
              slots: { memory: "none" },
            },
          },
          refusedOnly: true,
        });
      expect(await start()).toEqual({ changes: [], warnings: [] });
      expect(fs.existsSync(loads)).toBe(false);

      seed("broken", "active", "worker-turn", undefined, "env-broken");
      seed("healthy", "active", "worker-turn", undefined, "env-healthy");
      seed("device", "active", "worker-turn");
      const result = await start();
      expect(fs.readFileSync(loads, "utf8").trim().split(" ").toSorted()).toEqual([
        "broken",
        "healthy",
      ]);
      expect(result.warnings).toEqual([
        expect.stringMatching(
          /provider\(s\) broken at .*openclaw doctor --fix.*Affected chat\(s\): agent:main:broken\.$/,
        ),
      ]);
      expect(modes()).toEqual({
        local: null,
        finished: "worker-turn",
        broken: "worker-turn",
        healthy: "remote-exec",
        device: "remote-exec",
      });
    } finally {
      resetPluginLoaderTestStateForTest();
      cleanupPluginLoaderFixturesForTest();
    }
  });
});
