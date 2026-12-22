import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { expectBytesEqual } from "../../test/helpers/file-snapshots.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { writeFixtureJsonSync } from "../cli/cli-fixtures.test-support.js";
import { automaticallyCleanUpdateRecovery } from "../cli/update-cli/automatic-cleanup.js";
import { prepareUpdateCommandTerminalResult } from "../cli/update-cli/update-command-terminal.js";
import { upsertSessionEntryCore } from "../config/sessions/session-accessor.sqlite-entry.js";
import { appendTranscriptMessage } from "../config/sessions/session-accessor.sqlite-transcript-write.js";
import { finalizeRestartUpdateRun } from "../gateway/server-restart-update-run.js";
import { cleanupGatewayUpdateRecovery } from "../gateway/update-automatic-cleanup.js";
import { readGatewayLockProcessNamespace } from "../infra/gateway-lock-payload.js";
import { acquireGatewayLock } from "../infra/gateway-lock.js";
import { acquireGatewayStateOwner } from "../infra/gateway-state-owner.js";
import {
  createSessionSqliteMigrationRun,
  readSessionSqliteMigrationManifest,
  resolveSessionSqliteMigrationRunsDir,
  writeSessionSqliteMigrationManifest,
} from "../infra/session-sqlite-migration-manifest.js";
import { resolveUpdateCaptureRoot } from "../infra/update-capture-paths.js";
import {
  UPDATE_CAPTURE_PRIVACY_MARKER,
  UPDATE_CAPTURE_PRIVACY_MARKER_CONTENT,
} from "../infra/update-capture-privacy-marker.js";
import { createRetainedUpdateRecovery } from "../infra/update-retained-recovery.test-support.js";
import {
  createUpdateRun,
  finishUpdateRun,
  getUpdateRun,
  recordUpdateRunPhase,
  recordUpdateRunStep,
  recordUpdateRunVerification,
} from "../infra/update-run-ledger.js";
import type { UpdateRunPhase, UpdateRunRecord } from "../infra/update-run-record.js";
import { updateRunWarningMessages } from "../infra/update-run-step.js";
import * as updateRunWrites from "../infra/update-run-write.async.js";
import type { UpdateRunResult } from "../infra/update-runner-types.js";
import { defaultRuntime } from "../runtime.js";
import { closeOpenClawAgentDatabasesAsync } from "../state/openclaw-agent-db-lifecycle.js";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import { closeOpenClawStateDatabaseAsync } from "../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import {
  completeDoctorMigrationBackups,
  recordDoctorMigrationBackups,
} from "./doctor-migration-backup-artifacts.js";
import { inspectSessionSqliteRecovery } from "./doctor-session-sqlite-recovery-inventory.js";
import { retireSessionSqliteRecovery } from "./doctor-session-sqlite-retirement.js";
import {
  runPublicSessionSqlite,
  useDoctorSessionSqliteTestFixture,
} from "./doctor-session-sqlite.test-support.js";
import { withDoctorSqliteMaintenanceLock } from "./doctor-sqlite-maintenance-lock.js";
import { cleanupCompletedUpdateRecovery } from "./update-automatic-cleanup.js";
import {
  cleanupUpdateCleanupTestState,
  prepareUpdateCleanupTestState,
} from "./update-cleanup.test-support.js";
import { createMissingConfigRecoveryManifest } from "./update-recovery-manifest.test-support.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);
const { createVerifiedRecoveryStore } = useDoctorSessionSqliteTestFixture();
let env: NodeJS.ProcessEnv;
let stateDir: string;
let now: number;
beforeEach(() => {
  ({ stateDir, env } = prepareUpdateCleanupTestState(dirs.make("automatic-recovery-cleanup-")));
  now = Date.now();
  vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
  vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
  vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
});
afterEach(cleanupUpdateCleanupTestState);

function capture(runId: string, doctor = false, age = 0) {
  const directory = path.join(resolveUpdateCaptureRoot(stateDir), runId);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(
    path.join(directory, UPDATE_CAPTURE_PRIVACY_MARKER),
    UPDATE_CAPTURE_PRIVACY_MARKER_CONTENT,
  );
  fs.writeFileSync(path.join(directory, "payload"), "preserved rollback bytes");
  writeFixtureJsonSync(
    path.join(directory, "manifest.json"),
    doctor
      ? createMissingConfigRecoveryManifest({
          runId,
          installRoot: stateDir,
          stateDir,
          configPath: env.OPENCLAW_CONFIG_PATH,
          createdAt: new Date(now - age * 86_400_000).toISOString(),
        })
      : {},
  );
  return directory;
}
function start(at: number) {
  using clock = vi.spyOn(Date, "now");
  clock.mockReturnValue(at);
  return createUpdateRun({ trigger: "cli" }, { env }).runId;
}
function capturedRun(at: number, status?: Parameters<typeof finishUpdateRun>[1]["status"]) {
  const runId = start(at);
  const directory = capture(runId);
  if (status) {
    finishUpdateRun(runId, { status }, { env });
  }
  return { runId, directory };
}
function failedRun(at: number, phases: readonly UpdateRunPhase[]) {
  const runId = start(at);
  recordUpdateRunStep(runId, { step: "original-state-capture", status: "completed" }, { env });
  for (const phase of phases) {
    recordUpdateRunPhase(runId, phase, {}, { env });
  }
  return { runId, directory: capture(runId) };
}
async function fail(runId: string, at: number) {
  using clock = vi.spyOn(Date, "now");
  clock.mockReturnValue(at);
  const emit = await prepareUpdateCommandTerminalResult(
    { opts: { json: true, run: { runId, env } } },
    { status: "error", mode: "git", reason: "update-failed", steps: [], durationMs: 1 },
    { rolledBack: false },
  );
  const result = await emit();
  expect(result.status).toBe("error");
  expect(getUpdateRun(runId, { env })?.status).toBe("failed");
  return result;
}
function verifyHealthy(runId: string) {
  const ready = { serviceRunning: true, versionMatch: true, settled: true, readyz: true };
  recordUpdateRunVerification(
    runId,
    { ...ready, channelsReady: true, coreReady: true, pluginErrors: [] },
    { env },
  );
}
async function recoveryFixture(beforeImport?: Parameters<typeof createVerifiedRecoveryStore>[1]) {
  const fixture = await createVerifiedRecoveryStore(undefined, beforeImport);
  env = fixture.store.env;
  stateDir = fixture.store.stateDir;
  return fixture;
}
type RecoveryFixture = Awaited<ReturnType<typeof recoveryFixture>>;
function acquireCurrentGateway() {
  return acquireGatewayStateOwner({
    databasePath: resolveOpenClawStateSqlitePath(env),
    payload: {
      pid: process.pid,
      createdAt: new Date().toISOString(),
      configPath: env.OPENCLAW_CONFIG_PATH!,
      role: "gateway",
      processNamespace: readGatewayLockProcessNamespace(),
    },
  });
}
function hasPendingClaim(fixture: RecoveryFixture) {
  return fixture.target.completedMoves.some((move) => {
    const disposal = readSessionSqliteMigrationManifest(
      fixture.manifestPath,
    )!.targets[0]!.completedMoves.find((current) => current.archivePath === move.archivePath)
      ?.artifact?.disposal;
    return disposal?.state === "pending-disposal" && fs.existsSync(disposal.claimPath);
  });
}
function originalBytes(fixture: RecoveryFixture, kind?: "protected" | "retirable") {
  return new Map(
    fixture.target.completedMoves
      .filter((move) => {
        const protectedMove = move.artifact?.classification === "protected";
        return kind === undefined || protectedMove === (kind === "protected");
      })
      .map((move) => [move.archivePath, fs.readFileSync(move.archivePath)]),
  );
}
function expectOriginals(originals: Map<string, Buffer>) {
  for (const [file, contents] of originals) {
    expect(fs.existsSync(file), file).toBe(true);
    expectBytesEqual(fs.readFileSync(file), contents, file);
  }
}
function warning(detail: string) {
  return expect.objectContaining({
    step: "warning:recovery-artifact-cleanup",
    detail: expect.stringContaining(detail),
  });
}
async function complete(runId: string, at: number, json = true) {
  using clock = vi.spyOn(Date, "now");
  clock.mockReturnValue(at);
  const emit = await prepareUpdateCommandTerminalResult(
    { opts: { json, run: { runId, env } } },
    { status: "ok", mode: "git", steps: [], durationMs: 1 },
    { rolledBack: false },
  );
  const result = await emit();
  expect(result.status).toBe("ok");
  expect(getUpdateRun(runId, { env })?.status).toBe("succeeded");
  return result;
}

async function migrationOriginal(deviceChanged = false) {
  await closeOpenClawStateDatabaseAsync();
  const shared = resolveOpenClawStateSqlitePath(env);
  const source = deviceChanged ? path.join(stateDir, "destination.sqlite") : shared;
  if (deviceChanged) {
    using database = new DatabaseSync(source);
    database.exec("CREATE TABLE migrated(value TEXT); INSERT INTO migrated VALUES ('migrated')");
  }
  const backupId = randomUUID();
  const backup = `${source}.pre-startup-migration-${backupId}.bak`;
  await withDoctorSqliteMaintenanceLock({
    env,
    operation: "fixture migration",
    run: () => {
      fs.copyFileSync(source, backup);
      recordDoctorMigrationBackups(env, backupId, [
        { path: source, identity: fs.statSync(source, { bigint: true }), archivePath: backup },
      ]);
      completeDoctorMigrationBackups(env, [source]);
    },
  });
  const manifestPath = path.join(
    resolveSessionSqliteMigrationRunsDir(env),
    `startup-migration-${backupId}.json`,
  );
  if (deviceChanged) {
    const manifest = readSessionSqliteMigrationManifest(manifestPath)!;
    const target = manifest.targets[0]!;
    for (const identity of [
      target.databaseIdentity!,
      ...[...target.plannedMoves, ...target.completedMoves].map((move) => move.artifact!.identity),
    ]) {
      identity.dev = String(BigInt(identity.dev) + 1n);
    }
    writeSessionSqliteMigrationManifest({ manifestPath, manifest });
  }
  return { backup, source, manifestPath };
}
function writeAfterReboot(source: string) {
  using database = new DatabaseSync(source);
  database.exec("CREATE TABLE after_reboot(value TEXT); INSERT INTO after_reboot VALUES ('later')");
}
function interruptDisposal(
  manifestPath: string,
  backup: string,
  phase: "intent" | "unlink-pending",
) {
  const manifest = readSessionSqliteMigrationManifest(manifestPath)!;
  const target = manifest.targets[0]!;
  const claimPath = path.join(path.dirname(backup), `.cleanup-${randomUUID()}`);
  for (const move of [...target.plannedMoves, ...target.completedMoves]) {
    move.artifact!.disposal = {
      state: "pending-disposal",
      intendedAt: new Date(now).toISOString(),
      phase,
      claimPath,
    };
  }
  writeSessionSqliteMigrationManifest({ manifestPath, manifest });
  fs.renameSync(backup, claimPath);
  return claimPath;
}
async function cleanUp() {
  await closeOpenClawStateDatabaseAsync();
  const report = await retireSessionSqliteRecovery({
    env,
    preview: await inspectSessionSqliteRecovery({ cfg: {}, env }),
    readConfig: async () => ({}),
    confirm: async () => true,
  });
  return Object.assign((file: string) => report.artifacts.find((item) => item.path === file), {
    report,
  });
}

it("retires remounted recovery after its Gateway writes the destination", async () => {
  const { runId: failed, directory: failedCapture } = failedRun(now - 240_000, [
    "staging",
    "validating",
    "activating",
  ]);
  finishUpdateRun(failed, { status: "failed" }, { env });
  const { runId: first, directory: firstCapture } = capturedRun(now - 120_000);
  const { backup, source, manifestPath } = await migrationOriginal(true);
  writeAfterReboot(source);
  await complete(first, now + 1_000);
  expect(fs.existsSync(firstCapture)).toBe(true);
  expect(fs.existsSync(backup)).toBe(true);
  const doctors = [5, 4, 3, 2, 1].map((age) => capture(`doctor-${randomUUID()}`, true, age));
  const orphan = capture("unmanifested");
  const { runId: second, directory: secondCapture } = capturedRun(now + 60_000);
  const result = await complete(second, now + 61_000);
  expect(result.steps.at(-1)?.advisory).toBeUndefined();
  const target = readSessionSqliteMigrationManifest(manifestPath)!.targets[0]!;
  const live = fs.statSync(source, { bigint: true });
  expect(target.databaseIdentity).toMatchObject({ dev: String(live.dev), ino: String(live.ino) });
  expect(target.completedMoves[0]!.artifact!.disposal.state).toBe("disposed");
  expect(fs.existsSync(firstCapture)).toBe(false);
  expect(fs.existsSync(backup)).toBe(false);
  expect([secondCapture, failedCapture, orphan].map(fs.existsSync)).toEqual([true, true, true]);
  expect(doctors.map(fs.existsSync)).toEqual([false, false, false, false, true]);
});

it.each(["archive", "interrupted claim"] as const)(
  "manual cleanup retires a pre-reboot original from its %s",
  async (witness) => {
    const { backup, source, manifestPath } = await migrationOriginal(true);
    writeAfterReboot(source);
    const retained =
      witness === "archive" ? backup : interruptDisposal(manifestPath, backup, "intent");
    finishUpdateRun(start(now + 60_000), { status: "succeeded" }, { env });
    const item = (await cleanUp())(backup);
    expect(item, item?.detail).toMatchObject({ outcome: "removed" });
    expect(fs.existsSync(retained)).toBe(false);
    const target = readSessionSqliteMigrationManifest(manifestPath)!.targets[0]!;
    expect(target.databaseIdentity!.dev).toBe(String(fs.statSync(source, { bigint: true }).dev));
    expect(target.completedMoves[0]!.artifact!.disposal.state).toBe("disposed");
    using database = new DatabaseSync(source, { readOnly: true });
    expect(database.prepare("SELECT value FROM after_reboot").get()).toEqual({ value: "later" });
  },
);

it("keeps a pre-reboot original when its destination was restored as a new file", async () => {
  const { backup, source, manifestPath } = await migrationOriginal(true);
  const original = fs.readFileSync(backup);
  fs.copyFileSync(source, `${source}.restored`);
  fs.renameSync(`${source}.restored`, source);
  finishUpdateRun(start(now + 60_000), { status: "succeeded" }, { env });
  expect((await cleanUp())(backup)).toMatchObject({
    outcome: "protected",
    reason: "destination-replaced",
  });
  expectBytesEqual(fs.readFileSync(backup), original, backup);
  const recorded = readSessionSqliteMigrationManifest(manifestPath)!.targets[0]!.databaseIdentity!;
  expect(recorded.dev).not.toBe(String(fs.statSync(source, { bigint: true }).dev));
});

it("keeps an original when its destination reports another volume than the original beside it", async () => {
  const { backup, source } = await migrationOriginal(true);
  const original = fs.readFileSync(backup);
  writeAfterReboot(source);
  const lstat = fs.lstatSync;
  using foreignVolume = vi.spyOn(fs, "lstatSync");
  foreignVolume.mockImplementation(((file: fs.PathLike, options?: fs.StatOptions) => {
    const stat = lstat(file, options);
    if (file === source && stat && options?.bigint) {
      Object.defineProperty(stat, "dev", { value: (stat as fs.BigIntStats).dev + 2n });
    }
    return stat;
  }) as typeof fs.lstatSync);
  const { runId } = capturedRun(now + 60_000);
  const result = await complete(runId, now + 61_000);
  expect(result.steps.at(-1)?.advisory?.message).toContain("destination-verification-failed");
  expectBytesEqual(fs.readFileSync(backup), original, backup);
});

it.each([true, false])(
  "keeps success and reports an actual retirement failure consistently (JSON: %s)",
  async (json) => {
    const { runId: first, directory: original } = capturedRun(now - 120_000);
    await complete(first, now - 60_000);
    const second = start(now);
    const rm = fs.promises.rm;
    using failure = vi.spyOn(fs.promises, "rm");
    failure.mockImplementation(async (target, options) => {
      if (String(target).startsWith(original + path.sep)) {
        throw new Error("injected retirement failure");
      }
      return rm(target, options);
    });
    vi.mocked(defaultRuntime.log).mockClear();
    const result = await complete(second, now + 1_000, json);
    expect(fs.existsSync(original)).toBe(true);
    expect(result.steps.at(-1)?.advisory?.message).toContain("injected retirement failure");
    if (json) {
      const output = vi
        .mocked(defaultRuntime.writeJson)
        .mock.calls.at(-1)?.[0] as UpdateRunResult & { run: UpdateRunRecord };
      expect(output.status).toBe("ok");
      expect(output.steps.at(-1)?.advisory?.message).toContain("injected retirement failure");
      expect(output.run.steps).toContainEqual(warning("injected retirement failure"));
    } else {
      const printed = vi.mocked(defaultRuntime.log).mock.calls.flat().join("\n");
      expect(printed).toContain("✅ OpenClaw updated.");
      expect(printed).toContain("injected retirement failure");
      expect(printed).toContain("The update outcome is unchanged and the next update retries");
      expect(printed).toContain("openclaw update cleanup --dry-run");
    }
    expect(getUpdateRun(second, { env })?.steps).toContainEqual(
      warning("injected retirement failure"),
    );
  },
);

it("runs retirement in the owning Gateway worker while retaining pending recovery", async () => {
  const { runId: pending, directory: pendingCapture } = capturedRun(now - 240_000, "rolled-back");
  const { directory: original } = capturedRun(now - 120_000, "succeeded");
  const { runId: second, directory: current } = capturedRun(now + 60_000);
  {
    using clock = vi.spyOn(Date, "now");
    clock.mockReturnValue(now + 61_000);
    finishUpdateRun(second, { status: "succeeded" }, { env });
  }
  const runtime = { root: stateDir, nodePath: process.execPath, version: "1.0.0", buildId: null };
  createRetainedUpdateRecovery({ runId: pending, from: runtime, to: runtime }, { env });
  await closeOpenClawStateDatabaseAsync();
  const lock = await acquireGatewayLock({ env, role: "gateway", allowInTests: true });
  expect(lock).toBeTruthy();
  const lstat = fs.lstatSync;
  let hostOwnerReads = 0;
  using hostProbe = vi.spyOn(fs, "lstatSync").mockImplementation((pathname, options) => {
    if (String(pathname) === lock!.stateLockPath) {
      hostOwnerReads++;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
    return lstat(pathname, options);
  });
  try {
    const result = await cleanupGatewayUpdateRecovery(second, env);
    expect(result?.advisory).toBeUndefined();
    expect(hostOwnerReads).toBe(0);
    expect(fs.existsSync(original)).toBe(false);
    expect(fs.existsSync(current)).toBe(true);
    expect(fs.existsSync(pendingCapture)).toBe(true);
    expect(getUpdateRun(second, { env })?.status).toBe("succeeded");
  } finally {
    hostProbe.mockRestore();
    await lock?.release();
  }
});

it("allows its current Gateway owner to mutate a recovery destination during retirement", async () => {
  const fixture = await recoveryFixture();
  const originals = originalBytes(fixture, "retirable");
  const protectedOriginals = originalBytes(fixture, "protected");
  fs.writeFileSync(
    fixture.store.configPath,
    `${JSON.stringify({ agents: { defaults: { workspace: "/existing-workspace" } } })}\n`,
  );
  const configBefore = fs.readFileSync(fixture.store.configPath);
  let sessionsBefore: Record<string, unknown>[];
  let transcriptBefore: Record<string, unknown>[];
  {
    using database = new DatabaseSync(fixture.target.sqlitePath, { readOnly: true });
    sessionsBefore = database.prepare("SELECT * FROM session_nodes ORDER BY session_key").all();
    transcriptBefore = database
      .prepare("SELECT * FROM transcript_events ORDER BY session_id, seq")
      .all();
  }
  const { runId } = capturedRun(now, "succeeded");
  await closeOpenClawStateDatabaseAsync();
  const owner = acquireCurrentGateway();
  let mutated = false;
  try {
    const result = await cleanupGatewayUpdateRecovery(runId, env, () => {
      const claimed = hasPendingClaim(fixture);
      if (!mutated && claimed) {
        using database = new DatabaseSync(fixture.target.sqlitePath);
        database.exec(
          "CREATE TABLE live_gateway_write(value TEXT); INSERT INTO live_gateway_write VALUES ('current owner')",
        );
        mutated = true;
      }
    });
    expect(mutated).toBe(true);
    expect(result?.advisory).toBeUndefined();
    for (const file of originals.keys()) {
      expect(fs.existsSync(file), file).toBe(false);
    }
    for (const [file, contents] of protectedOriginals) {
      expectBytesEqual(fs.readFileSync(file), contents, file);
    }
    expectBytesEqual(fs.readFileSync(fixture.store.configPath), configBefore, "Gateway config");
    using database = new DatabaseSync(fixture.target.sqlitePath, { readOnly: true });
    expect(database.prepare("SELECT * FROM session_nodes ORDER BY session_key").all()).toEqual(
      sessionsBefore,
    );
    expect(
      database.prepare("SELECT * FROM transcript_events ORDER BY session_id, seq").all(),
    ).toEqual(transcriptBefore);
    expect(database.prepare("SELECT value FROM live_gateway_write").get()).toEqual({
      value: "current owner",
    });
  } finally {
    owner.release();
  }
});

it("keeps retiring when its current Gateway owner writes during a destination check", async () => {
  const fixture = await recoveryFixture();
  const originals = fixture.target.completedMoves
    .filter((move) => move.artifact?.classification !== "protected")
    .map((move) => move.archivePath);
  const { runId } = capturedRun(now, "succeeded");
  await closeOpenClawStateDatabaseAsync();
  const owner = acquireCurrentGateway();
  const lstat = fs.lstatSync;
  let writes = 0;
  vi.spyOn(fs, "lstatSync").mockImplementation(((file: fs.PathLike, options?: fs.StatOptions) => {
    const stat = lstat(file, options);
    if (file === fixture.target.sqlitePath && options?.bigint) {
      using database = new DatabaseSync(fixture.target.sqlitePath);
      database.exec(`CREATE TABLE live_gateway_write_${++writes}(value TEXT)`);
    }
    return stat;
  }) as typeof fs.lstatSync);
  try {
    const result = await cleanupCompletedUpdateRecovery(runId, env, () => {});
    expect(writes).toBeGreaterThan(1);
    expect(result?.advisory).toBeUndefined();
    for (const file of originals) {
      expect(fs.existsSync(file), file).toBe(false);
    }
  } finally {
    owner.release();
  }
});

it("stops owned retirement when its recovery destination file is replaced", async () => {
  const fixture = await recoveryFixture();
  const originals = originalBytes(fixture, "retirable");
  const { runId } = capturedRun(now, "succeeded");
  await closeOpenClawStateDatabaseAsync();
  const owner = acquireCurrentGateway();
  let replaced = false;
  try {
    const result = await cleanupGatewayUpdateRecovery(runId, env, () => {
      const claimed = hasPendingClaim(fixture);
      if (!replaced && claimed) {
        const replacement = `${fixture.target.sqlitePath}.replacement`;
        fs.copyFileSync(fixture.target.sqlitePath, replacement);
        fs.renameSync(replacement, fixture.target.sqlitePath);
        replaced = true;
      }
    });
    expect(replaced).toBe(true);
    expect(result?.advisory?.message).toContain("Recovery destination database changed");
    for (const [file, contents] of originals) {
      const move = readSessionSqliteMigrationManifest(
        fixture.manifestPath,
      )!.targets[0]!.completedMoves.find((current) => current.archivePath === file)!;
      const disposal = move.artifact!.disposal;
      const retained = fs.existsSync(file)
        ? file
        : disposal.state === "pending-disposal" && fs.existsSync(disposal.claimPath)
          ? disposal.claimPath
          : undefined;
      expect(retained, file).toBeDefined();
      expectBytesEqual(fs.readFileSync(retained!), contents, file);
    }
  } finally {
    owner.release();
  }
});

it.each(["before-first-effect", "claim-publication", "first-unlink"] as const)(
  "stops migration-original retirement when its physical owner is replaced after %s",
  async (phase) => {
    const fixture = await recoveryFixture();
    const originals = originalBytes(fixture, "retirable");
    expect(originals.size).toBe(2);
    const { runId, directory: current } = capturedRun(now, "succeeded");
    await closeOpenClawStateDatabaseAsync();
    const originalOwner = acquireCurrentGateway();
    let successor: ReturnType<typeof acquireCurrentGateway> | undefined;
    const moves = () =>
      readSessionSqliteMigrationManifest(fixture.manifestPath)!.targets[0]!.completedMoves.filter(
        (move) => originals.has(move.archivePath),
      );
    const remaining = () =>
      moves().flatMap((move) => {
        const disposal = move.artifact!.disposal;
        const retained = fs.existsSync(move.archivePath)
          ? move.archivePath
          : disposal.state === "pending-disposal" && fs.existsSync(disposal.claimPath)
            ? disposal.claimPath
            : undefined;
        return retained ? [{ original: move.archivePath, retained }] : [];
      });
    try {
      const result = await cleanupGatewayUpdateRecovery(runId, env, () => {
        const reached =
          phase === "before-first-effect" ||
          (phase === "claim-publication"
            ? moves().some(
                (move) =>
                  move.artifact?.disposal.state === "pending-disposal" &&
                  fs.existsSync(move.artifact.disposal.claimPath),
              )
            : remaining().length < originals.size);
        if (!successor && reached) {
          originalOwner.release();
          successor = acquireCurrentGateway();
        }
      });
      expect(successor, JSON.stringify(result)).toBeDefined();
      expect(result?.advisory).toBeDefined();
      expect(() => originalOwner.assertCurrent()).toThrow();
      successor!.assertCurrent();
      const retained = remaining();
      expect(retained).toHaveLength(phase === "first-unlink" ? 1 : 2);
      for (const { original, retained: file } of retained) {
        expectBytesEqual(fs.readFileSync(file), originals.get(original)!, file);
      }
      if (phase !== "first-unlink") {
        expectOriginals(originals);
      }
      expect(fs.existsSync(current)).toBe(true);
      expect(getUpdateRun(runId, { env })?.status).toBe("succeeded");
      const retried = await cleanupGatewayUpdateRecovery(runId, env);
      expect(retried?.advisory).toBeUndefined();
      expect(remaining()).toEqual([]);
      expect(fs.existsSync(current)).toBe(true);
      expect(getUpdateRun(runId, { env })?.status).toBe("succeeded");
    } finally {
      originalOwner.release();
      successor?.release();
    }
  },
);

it("does not retire artifacts when another process owns live state", async () => {
  const { directory: original } = capturedRun(now - 120_000, "succeeded");
  const second = start(now);
  finishUpdateRun(second, { status: "succeeded" }, { env });
  await closeOpenClawStateDatabaseAsync();
  const owner = acquireGatewayStateOwner({ databasePath: resolveOpenClawStateSqlitePath(env) });
  const lockPath = owner.path;
  owner.release();
  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `
    import { acquireFileLockSync } from "@openclaw/fs-safe/file-lock";
    const pathname = process.argv[1];
    const lock = acquireFileLockSync(pathname, { lockPath: pathname, retry: { retries: 0 },
      payload: () => ({ pid: process.pid, createdAt: new Date().toISOString(), configPath: "synthetic", role: "gateway", processNamespace: ${JSON.stringify(readGatewayLockProcessNamespace())} }) });
    process.on("message", () => { lock.release(); process.disconnect(); });
    process.send("held");
  `,
      lockPath,
    ],
    { env, stdio: ["ignore", "ignore", "inherit", "ipc"] },
  );
  const closed = once(child, "close");
  try {
    await Promise.race([
      once(child, "message"),
      closed.then(() => {
        throw new Error("Foreign owner exited before acquiring its lock");
      }),
    ]);
    vi.spyOn(performance, "now").mockReturnValueOnce(5).mockReturnValue(29);
    const result = await automaticallyCleanUpdateRecovery(second, env);
    expect(result?.advisory?.message).toMatch(/owner|ownership|Gateway/);
    expect(result?.durationMs).toBe(24);
    expect(fs.existsSync(original)).toBe(true);
    expect(getUpdateRun(second, { env })?.status).toBe("succeeded");
  } finally {
    if (child.connected) {
      child.send("release");
    } else if (child.exitCode === null) {
      child.kill();
    }
    await closed;
  }
});

it.each(["legacy-store", "transcript"] as const)(
  "keeps the entire mixed-proof recovery set when its %s needs historical verification",
  async (unverifiedKind) => {
    const fixture = await recoveryFixture();
    const originals = originalBytes(fixture);
    for (const move of [...fixture.target.plannedMoves, ...fixture.target.completedMoves]) {
      if (move.kind === unverifiedKind) {
        delete move.artifact;
      }
    }
    writeSessionSqliteMigrationManifest({
      manifestPath: fixture.manifestPath,
      manifest: fixture.manifest,
    });
    const runId = start(now + 60_000);
    await complete(runId, now + 61_000);
    expectOriginals(originals);
  },
);

it("retires a failed update's own capture only when it never activated", async () => {
  const { runId: succeeded, directory: succeededCapture } = capturedRun(now - 120_000);
  await complete(succeeded, now - 60_000);
  const activated = failedRun(now, ["staging", "validating", "activating"]);
  const activatedResult = await fail(activated.runId, now + 1_000);
  expect(activatedResult.steps.map((step) => step.name)).not.toContain("recovery-artifact-cleanup");
  expect(fs.existsSync(activated.directory)).toBe(true);
  const unactivated = failedRun(now + 2_000, ["staging", "validating"]);
  const result = await fail(unactivated.runId, now + 3_000);
  expect(fs.existsSync(unactivated.directory)).toBe(false);
  expect([activated.directory, succeededCapture].map(fs.existsSync)).toEqual([true, true]);
  const cleanup = result.steps.find((step) => step.name === "recovery-artifact-cleanup");
  expect(cleanup).toMatchObject({ exitCode: 0 });
  expect(cleanup?.advisory).toBeUndefined();
  const recorded = getUpdateRun(unactivated.runId, { env });
  expect(recorded?.status).toBe("failed");
  expect(recorded?.steps).toContainEqual(
    expect.objectContaining({ step: "recovery-artifact-cleanup", status: "completed" }),
  );
});

it.each([true, false])(
  "retires an update's own copies once its Gateway is verified healthy (verified: %s)",
  async (verified) => {
    const runId = start(now - 1_000);
    const directory = capture(runId);
    const { backup } = await migrationOriginal();
    if (verified) {
      verifyHealthy(runId);
    }
    const result = await complete(runId, now + 60_000);
    expect([directory, backup].map(fs.existsSync)).toEqual([!verified, !verified]);
    const cleanup = result.steps.at(-1);
    expect(cleanup).toMatchObject({ name: "recovery-artifact-cleanup", exitCode: 0 });
    expect(cleanup?.advisory).toBeUndefined();
  },
);

it("keeps the triggering update's capture when the wall clock moves backward", async () => {
  const { runId, directory: current } = capturedRun(now + 60_000);
  const result = await complete(runId, now);
  expect(fs.existsSync(current)).toBe(true);
  expect(result.steps.at(-1)?.advisory?.message).toContain("triggering update");
  expect(
    getUpdateRun(runId, { env })?.steps.find(
      (step) => step.step === "diagnostic:recovery-artifact-cleanup",
    )?.detail,
  ).toBe("Update backup cleanup did not finish on its latest attempt; see its warning.");
});

it.each([true, false])(
  "defers cross-manifest disposal even for protected historical originals (completed: %s)",
  async (completed) => {
    const fixture = await recoveryFixture();
    const originals = originalBytes(fixture);
    const transcript = fixture.target.completedMoves.find((move) => move.kind === "transcript")!;
    const separate = createSessionSqliteMigrationRun(env, []);
    separate.manifest.completedAt = fixture.manifest.completedAt;
    separate.manifest.targets = [
      {
        ...structuredClone(fixture.target),
        plannedMoves: [structuredClone(transcript)],
        completedMoves: [structuredClone(transcript)],
      },
    ];
    writeSessionSqliteMigrationManifest(separate);
    if (!completed) {
      delete fixture.manifest.completedAt;
    }
    fixture.target.plannedMoves = fixture.target.plannedMoves.filter(
      (move) => move.kind !== "transcript",
    );
    fixture.target.completedMoves = fixture.target.completedMoves.filter(
      (move) => move.kind !== "transcript",
    );
    for (const move of [...fixture.target.plannedMoves, ...fixture.target.completedMoves]) {
      if (move.kind === "legacy-store") {
        delete move.artifact;
      }
    }
    writeSessionSqliteMigrationManifest({
      manifestPath: fixture.manifestPath,
      manifest: fixture.manifest,
    });
    const { backup } = await migrationOriginal();
    const { directory: oldCapture } = capturedRun(now - 120_000, "succeeded");
    const second = start(now + 60_000);
    await complete(second, now + 61_000);
    expectOriginals(originals);
    expect(fs.existsSync(backup)).toBe(true);
    expect(fs.existsSync(oldCapture)).toBe(false);
  },
);

it("keeps Gateway completion warnings visible when cleanup diagnostics cannot be persisted", async () => {
  const { directory: oldCapture } = capturedRun(now - 120_000, "succeeded");
  const { runId: second, directory: current } = capturedRun(now + 60_000);
  {
    using clock = vi.spyOn(Date, "now");
    clock.mockReturnValue(now + 61_000);
    finishUpdateRun(second, { status: "succeeded" }, { env });
  }
  const manifests = resolveSessionSqliteMigrationRunsDir(env);
  fs.mkdirSync(manifests, { recursive: true });
  fs.writeFileSync(path.join(manifests, "unreadable.json"), "invalid recovery metadata");
  await closeOpenClawStateDatabaseAsync();
  const lock = await acquireGatewayLock({ env, role: "gateway", allowInTests: true });
  expect(lock).toBeTruthy();
  using recordFailure = vi.spyOn(updateRunWrites, "recordUpdateRunStepAsync");
  recordFailure.mockRejectedValue(new Error("receipt write unavailable"));
  try {
    const completed = await finalizeRestartUpdateRun({
      kind: "update",
      status: "ok",
      ts: now,
      stats: { runId: second },
    });
    expect(completed?.status).toBe("succeeded");
    expect(completed?.steps).toContainEqual(warning("receipt write unavailable"));
    expect(completed?.steps).toContainEqual(warning("unreadable-manifest"));
    expect(
      getUpdateRun(second, { env })?.steps.some(
        (step) => step.step === "warning:recovery-artifact-cleanup",
      ),
    ).toBe(false);
    expect(fs.existsSync(oldCapture)).toBe(false);
    expect(fs.existsSync(current)).toBe(true);
  } finally {
    await lock?.release();
  }
});

it.each(["intent", "unlink-pending", "retained"] as const)(
  "records a pre-reboot original that is already gone under a %s receipt",
  async (state) => {
    const { backup, source, manifestPath } = await migrationOriginal(true);
    writeAfterReboot(source);
    fs.unlinkSync(state === "retained" ? backup : interruptDisposal(manifestPath, backup, state));
    finishUpdateRun(start(now + 60_000), { status: "succeeded" }, { env });
    const cleanup = await cleanUp();
    const target = readSessionSqliteMigrationManifest(manifestPath)!.targets[0]!;
    if (state === "retained") {
      expect(cleanup.report.missingOriginals).toBe(1);
      expect(target.completedMoves[0]!.artifact!.disposal.state).toBe("retained");
    } else {
      expect(cleanup(backup)).toMatchObject({
        outcome: "disposed",
        reason: "completed-interrupted-disposal",
      });
      expect(target.completedMoves[0]!.artifact!.disposal.state).toBe("disposed");
    }
  },
);

it("retires an already-current run's own capture when that run ends", async () => {
  const { runId, directory } = capturedRun(now);
  using clock = vi.spyOn(Date, "now");
  clock.mockReturnValue(now + 1_000);
  vi.mocked(defaultRuntime.log).mockClear();
  const emit = await prepareUpdateCommandTerminalResult(
    { opts: { json: false, run: { runId, env } } },
    { status: "skipped", mode: "git", reason: "already-current", steps: [], durationMs: 1 },
    { rolledBack: false },
  );
  const result = await emit();
  expect(getUpdateRun(runId, { env })?.status).toBe("skipped");
  expect(fs.existsSync(directory)).toBe(false);
  const summary = result.steps.at(-1)?.diagnostics?.[0];
  expect(summary).toContain("removed 1 item");
  expect(vi.mocked(defaultRuntime.log).mock.calls.flat()).toContain(summary);
});

it.each([false, true])(
  "settles late Gateway cleanup warnings (receipt write fails: %s)",
  async (writeFails) => {
    const { runId: failed, directory: failedCapture } = capturedRun(now - 240_000);
    {
      using clock = vi.spyOn(Date, "now");
      clock.mockReturnValue(now - 200_000);
      finishUpdateRun(failed, { status: "rolled-back" }, { env });
    }
    const { runId, directory } = capturedRun(now);
    const unreadable = path.join(resolveSessionSqliteMigrationRunsDir(env), "unreadable.json");
    fs.mkdirSync(path.dirname(unreadable), { recursive: true });
    fs.writeFileSync(unreadable, "{");
    recordUpdateRunStep(
      runId,
      { step: "warning:unrelated", status: "completed", detail: "other warning" },
      { env },
    );
    const first = (await complete(runId, now + 1_000)).steps.at(-1);
    expect(first?.advisory?.message).toContain("unreadable-manifest");
    expect([failedCapture, directory].map(fs.existsSync)).toEqual([true, true]);
    fs.unlinkSync(unreadable);
    {
      using clock = vi.spyOn(Date, "now");
      clock.mockReturnValue(now + 30_000);
      verifyHealthy(runId);
    }
    await closeOpenClawStateDatabaseAsync();
    const lock = await acquireGatewayLock({ env, role: "gateway", allowInTests: true });
    expect(lock).toBeTruthy();
    using receiptWrite = vi.spyOn(updateRunWrites, "recordUpdateRunStepAsync");
    if (writeFails) {
      receiptWrite.mockRejectedValue(new Error("receipt write unavailable"));
    }
    let completed: UpdateRunRecord | undefined;
    try {
      completed = await finalizeRestartUpdateRun({
        kind: "update",
        status: "ok",
        ts: now + 30_000,
        stats: { runId },
      });
    } finally {
      await lock?.release();
    }
    expect(completed?.status).toBe("succeeded");
    const warnings = updateRunWarningMessages(completed!.steps);
    expect(warnings).toContain("other warning");
    expect(warnings.join("\n")).not.toContain("unreadable-manifest");
    expect([failedCapture, directory].map(fs.existsSync)).toEqual([false, false]);
    if (writeFails) {
      expect(completed?.steps).toContainEqual(warning("receipt write unavailable"));
      expect(getUpdateRun(runId, { env })?.steps).toContainEqual(warning("unreadable-manifest"));
      return;
    }
    expect(warnings).toEqual(["other warning"]);
    const report = getUpdateRun(runId, { env })!.steps.filter((step) =>
      step.step.includes("recovery-artifact-cleanup"),
    );
    expect(report.map((step) => step.step).toSorted()).toEqual([
      "diagnostic:recovery-artifact-cleanup",
      "recovery-artifact-cleanup",
      "warning:recovery-artifact-cleanup",
    ]);
    expect(report.find((step) => step.step.startsWith("diagnostic:"))?.detail).toBe(
      completed?.steps.find((step) => step.step === "diagnostic:recovery-artifact-cleanup")?.detail,
    );
    expect(report.find((step) => step.step.startsWith("warning:"))).toMatchObject({
      status: "skipped",
    });
    expect(report.find((step) => step.step.startsWith("warning:"))?.detail).toBeUndefined();
    expect(
      completed?.steps.some(
        (step) => step.detail === "An earlier cleanup warning was resolved by a later cleanup.",
      ),
    ).toBe(true);
  },
);

const openAgentDatabase = async () => {
  openOpenClawAgentDatabase({ agentId: "main", env });
};
const addChat = (sessionId: string) => async (storePath: string) => {
  await upsertSessionEntryCore(
    { agentId: "main", sessionKey: "agent:main:main", storePath, env },
    { sessionId, updatedAt: now },
  );
};
const recreateChat = async (storePath: string) => {
  const scope = { agentId: "main", sessionKey: "agent:main:main", storePath, env };
  await addChat("session-1")(storePath);
  await appendTranscriptMessage(
    { ...scope, sessionId: "session-1" },
    { message: { role: "user", content: "new" } },
  );
};
const rolledBackDatabases = [
  { state: "an empty database", rebuild: openAgentDatabase },
  { state: "only a new chat", rebuild: addChat("chat-after-rollback") },
  { state: "only some of the chats", rebuild: addChat("session-1") },
  {
    state: "the only chat recreated under its old ID",
    rebuild: recreateChat,
    beforeImport: undefined,
  },
];
const cleanupCases = ["automatic", "explicit"].flatMap((mode) =>
  rolledBackDatabases.map((database) => ({ mode, state: database.state, database })),
);
it.each(cleanupCases)(
  "$mode cleanup keeps every imported original when a rollback leaves $state",
  async ({ mode, database }) => {
    const fixture = await recoveryFixture(
      "beforeImport" in database ? database.beforeImport : addSecondLegacyChat,
    );
    const originals = originalBytes(fixture);
    await closeOpenClawAgentDatabasesAsync();
    for (const suffix of ["", "-wal", "-shm"]) {
      fs.rmSync(`${fixture.target.sqlitePath}${suffix}`, { force: true });
    }
    await database.rebuild(fixture.target.storePath);
    await closeOpenClawAgentDatabasesAsync();
    expect(fs.existsSync(fixture.target.sqlitePath)).toBe(true);

    if (mode === "automatic") {
      const { runId } = capturedRun(now);
      verifyHealthy(runId);
      await complete(runId, now + 1);
    } else {
      const item = (await cleanUp())(fixture.archivePath);
      expect(item).toMatchObject({ outcome: "protected", reason: "chats-not-in-database" });
      expect(item?.detail).toContain("openclaw doctor --session-sqlite restore");
    }

    expectOriginals(originals);
    await closeOpenClawStateDatabaseAsync();
    const restored = await runPublicSessionSqlite(fixture.store, "restore");
    expect(restored.exitCode, JSON.stringify(restored.report.targets)).toBe(0);
    expect(fs.existsSync(fixture.store.transcriptPath)).toBe(true);
  },
);
it("still removes an imported original after its chat continued", async () => {
  const fixture = await recoveryFixture();
  await appendTranscriptMessage(
    {
      agentId: "main",
      sessionKey: "agent:main:main",
      sessionId: "session-1",
      storePath: fixture.target.storePath,
      env,
    },
    { message: { role: "user", content: "continued" } },
  );
  await closeOpenClawAgentDatabasesAsync();
  const { runId } = capturedRun(now);
  verifyHealthy(runId);
  await complete(runId, now + 1);
  expect(fs.existsSync(fixture.archivePath)).toBe(false);
});
it("keeps imported originals when the agent database cannot be read", async () => {
  const fixture = await recoveryFixture();
  const originals = originalBytes(fixture);
  await closeOpenClawAgentDatabasesAsync();
  for (const suffix of ["-wal", "-shm"]) {
    fs.rmSync(`${fixture.target.sqlitePath}${suffix}`, { force: true });
  }
  fs.writeFileSync(fixture.target.sqlitePath, "not a database");
  expect((await cleanUp())(fixture.archivePath)?.outcome).not.toBe("removed");
  expectOriginals(originals);
});
function addSecondLegacyChat(store: RecoveryFixture["store"]) {
  const entries = JSON.parse(fs.readFileSync(store.storePath, "utf8"));
  entries["agent:main:second"] = {
    ...entries["agent:main:main"],
    sessionId: "session-2",
    sessionFile: "session-2.jsonl",
  };
  fs.writeFileSync(store.storePath, JSON.stringify(entries));
  fs.writeFileSync(
    path.join(path.dirname(store.storePath), "session-2.jsonl"),
    fs.readFileSync(store.transcriptPath, "utf8").replaceAll("session-1", "session-2"),
    { mode: 0o600 },
  );
}
