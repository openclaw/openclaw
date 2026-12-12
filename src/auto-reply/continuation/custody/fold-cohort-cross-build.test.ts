import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";

// Runs only when a cross-build driver names a phase: fixtures and reupgrade on the new
// build, rollback on each older build's own source tree.
const phase = process.env.R5B3_XBUILD_PHASE;
const root = process.env.R5B3_XBUILD_DIR ?? "";
const build = process.env.R5B3_XBUILD_BUILD ?? "";

// mock-isolation: Spawn requests are recorded without starting real subagent runs.
vi.mock("../../../agents/subagents/spawn/subagent-spawn.js", () => ({
  spawnSubagentDirect: vi.fn(async () => ({ status: "accepted" })),
}));

vi.mock("../../../agents/subagents/registry/subagent-registry.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../../agents/subagents/registry/subagent-registry.js")
  >()),
  prepareSubagentRunsByRunIds: async () => ({
    consume: <T>(consume: (runs: ReadonlyMap<string, unknown>) => T) => ({
      ready: true as const,
      value: consume(new Map()),
    }),
  }),
}));

// mock-isolation: System events are captured instead of entering the process-wide event queue.
vi.mock("../../../infra/system-events.js", () => ({
  enqueueSystemEventRaw: vi.fn(),
}));

import { prepareSubagentContinuationAccounting } from "../../../agents/subagent-announce.continuation.accounting.js";
import { backupRestoreCommand } from "../../../commands/backup-restore.js";
import { backupCreateCommand } from "../../../commands/backup.js";
import { prepareDoctorDatabasePreflight } from "../../../commands/doctor-database-preflight.js";
import { createTestRuntime } from "../../../commands/test-runtime-config-helpers.js";
import { captureRuntimeConfigAsyncReader } from "../../../config/io.runtime.js";
import { clearRuntimeConfigSnapshot } from "../../../config/runtime-snapshot.js";
import { resolveSessionStorePathCore } from "../../../config/sessions/paths.js";
import {
  loadSessionEntry,
  upsertSessionEntryCore,
} from "../../../config/sessions/session-accessor.js";
import { listDirectoryTreeStrictSync } from "../../../infra/directory-walk.js";
import { closeOpenClawAgentDatabasesForTestAsync } from "../../../state/openclaw-agent-db-lifecycle.js";
import { repairDoctorStateSchemaAsync } from "../../../state/openclaw-state-db-doctor-repair.js";
import { closeOpenClawStateDatabaseAsync } from "../../../state/openclaw-state-db.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import { maintainContinuationCustody } from "../custody-boot.js";
import { recoverPendingContinuationDelegates } from "../delegate-dispatch-recovery.js";
import { resetDelegateDispatchHedgesForTests } from "../delegate-dispatch.js";
import {
  annotateQueuedDelegatesChainTokensFold,
  enqueuePendingDelegate,
} from "../delegate-store.js";
import { resetContinuationCustodyProjection } from "./custody-projection.js";
import {
  claimContinuationFoldPayment,
  hydrateContinuationCustody,
  pruneContinuationRecords,
} from "./custody-store.js";

const OWNER = "agent:main:subagent:fold-xbuild";
const PARENT = "agent:main:main";
const HOUR_MS = 3_600_000;

type Attempt<T> = { ok: true; value: T } | { ok: false; error: string };

async function attempt<T>(run: () => Promise<T> | T): Promise<Attempt<T>> {
  try {
    return { ok: true, value: await run() };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
    };
  }
}

function storePath(): string {
  return resolveSessionStorePathCore(undefined, { agentId: "main" });
}

async function openRuntime(): Promise<void> {
  await captureRuntimeConfigAsyncReader()();
  await hydrateContinuationCustody();
}

async function closeRuntime(): Promise<void> {
  resetDelegateDispatchHedgesForTests();
  resetContinuationCustodyProjection();
  clearRuntimeConfigSnapshot();
  await closeOpenClawStateDatabaseAsync();
  await closeOpenClawAgentDatabasesForTestAsync();
}

function sqliteFiles(dir: string): string[] {
  return listDirectoryTreeStrictSync(dir)
    .filter(({ dirent }) => dirent.isFile() && dirent.name.endsWith(".sqlite"))
    .map(({ relativePath }) => path.join(dir, relativePath));
}

function withReadOnly<T>(file: string, read: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return read(db);
  } finally {
    db.close();
  }
}

function tableNames(db: DatabaseSync): string[] {
  return (
    db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name").all() as {
      name: string;
    }[]
  ).map((row) => row.name);
}

/** Raw bytes of what each database holds, read without any build's decoders. */
function dumpFiles(stateDir: string) {
  const out: Record<string, unknown> = {};
  for (const file of sqliteFiles(stateDir)) {
    const name = path.relative(stateDir, file);
    out[name] = withReadOnly(file, (db) => {
      const tables = tableNames(db);
      const integrity = db.prepare("PRAGMA integrity_check").all();
      const foreignKeys = db.prepare("PRAGMA foreign_key_check").all();
      const version = db.prepare("PRAGMA user_version").get();
      const custody = tables.includes("continuation_records")
        ? db
            .prepare(
              "SELECT record_id, status, revision, json_extract(state_json, '$.chainTokensFold') AS fold FROM continuation_records ORDER BY record_id",
            )
            .all()
        : undefined;
      const cohorts = tables.includes("continuation_fold_cohorts")
        ? db
            .prepare(
              "SELECT cohort_id, amount, origin, state, payer FROM continuation_fold_cohorts ORDER BY cohort_id",
            )
            .all()
        : undefined;
      const members = tables.includes("continuation_fold_cohort_members")
        ? db
            .prepare(
              "SELECT record_id, cohort_id, record_revision FROM continuation_fold_cohort_members ORDER BY record_id, cohort_id",
            )
            .all()
        : undefined;
      const entry = tables.includes("session_nodes")
        ? db
            .prepare(
              "SELECT json_extract(entry_json, '$.continuationChainTokens') AS tokens, json_extract(entry_json, '$.continuationChainCount') AS count, json_extract(entry_json, '$.continuationChainFoldReceipts') AS receipts, entry_valid FROM session_nodes WHERE session_key = ?",
            )
            .get(OWNER)
        : undefined;
      return { version, integrity, foreignKeys, custody, cohorts, members, entry };
    });
  }
  return out;
}

/** What this build's own readers see in the child entry. */
function readEntry() {
  const entry = loadSessionEntry({
    hydrateSkillPromptRefs: false,
    readConsistency: "latest",
    sessionKey: OWNER,
    storePath: storePath(),
  });
  return entry
    ? {
        tokens: entry.continuationChainTokens,
        count: entry.continuationChainCount,
        receipts: (entry as { continuationChainFoldReceipts?: unknown })
          .continuationChainFoldReceipts,
      }
    : undefined;
}

function writeReport(name: string, report: unknown): void {
  const file = path.join(root, "reports", name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`);
}

function copyState(from: string, to: string): void {
  fs.rmSync(to, { recursive: true, force: true });
  fs.cpSync(from, to, { recursive: true });
  for (const file of sqliteFiles(to)) {
    fs.rmSync(`${file}.seal`, { force: true });
  }
}

const isolated = <T>(run: (stateDir: string) => Promise<T>) =>
  withOpenClawTestState({ layout: "state-only", scenario: "minimal" }, async (state) => {
    await state.writeConfig({
      agents: {
        defaults: { continuation: { enabled: true, maxChainLength: 10, maxDelegatesPerTurn: 5 } },
      },
    });
    return await run(state.stateDir);
  });

async function doctorAndIntegrity() {
  return {
    preflight: await attempt(async () => {
      const result = await prepareDoctorDatabasePreflight({ scope: "state" });
      return Object.keys(result);
    }),
    repair: await attempt(() =>
      repairDoctorStateSchemaAsync({ env: process.env, integrityCheck: "full" }, "doctor"),
    ),
  };
}

describe.runIf(phase === "fixtures")("fold cohorts written by the new build", () => {
  it("writes the fixture state", async () => {
    await isolated(async (stateDir) => {
      await openRuntime();
      for (const sessionKey of [OWNER, PARENT]) {
        await upsertSessionEntryCore(
          { sessionKey, agentId: "main", storePath: storePath() },
          {
            continuationChainCount: 1,
            continuationChainStartedAt: 1_700_000_000_000,
            continuationChainTokens: 1_000,
          },
        );
      }
      const legacy = await enqueuePendingDelegate(OWNER, {
        task: "legacy",
        chainTokensFold: 77,
      });
      const rows = {
        legacy: legacy.recordId,
        a1: (await enqueuePendingDelegate(OWNER, { task: "a1", originRunId: "run-x" })).recordId,
        a2: (await enqueuePendingDelegate(OWNER, { task: "a2", originRunId: "run-x" })).recordId,
        b: (
          await enqueuePendingDelegate(OWNER, {
            task: "b",
            delayMs: HOUR_MS,
            originRunId: "run-x",
          })
        ).recordId,
        c: (await enqueuePendingDelegate(OWNER, { task: "c", originRunId: "run-y" })).recordId,
      };
      await annotateQueuedDelegatesChainTokensFold(
        OWNER,
        500,
        { queuedCreatedAtOrBefore: 0, queuedOriginRunIds: ["run-x"] },
        "continuation-fold-xbuild-x",
      );
      await annotateQueuedDelegatesChainTokensFold(
        OWNER,
        200,
        { queuedCreatedAtOrBefore: 0, queuedOriginRunIds: ["run-y"] },
        "continuation-fold-xbuild-y",
      );
      // A completion whose chain cost was written, with its receipt, by the real accounting.
      await prepareSubagentContinuationAccounting({
        enabled: true,
        childSessionKey: OWNER,
        childRunId: "run-z",
        requesterSessionKey: PARENT,
        task: "[continuation:chain-hop:1] z",
        queueCutoff: {},
        cfg: {},
        loadEntry: () => ({ inputTokens: 250, outputTokens: 0 }),
        invalidateSessionEntry: () => {},
      });
      // A payer of the new build that recorded its intent on Y and died before charging it.
      const intent = await claimContinuationFoldPayment({
        ownerSessionKey: OWNER,
        recordIds: [rows.c],
        cohortIds: [],
        excludeCohortIds: [],
        payer: "payer-of-a-dead-process",
        targetSessionId: loadSessionEntry({
          hydrateSkillPromptRefs: false,
          readConsistency: "latest",
          sessionKey: OWNER,
          storePath: storePath(),
        })?.sessionId,
        now: Date.now(),
      });
      expect(intent.claimed.map((cohort) => cohort.cohortId)).toEqual([
        "continuation-fold-xbuild-y",
      ]);
      const entry = readEntry();
      await closeRuntime();
      copyState(stateDir, path.join(root, "fixtures"));
      writeReport("fixtures.json", { build, rows, entry, files: dumpFiles(stateDir) });
    });
  });
});

describe.runIf(phase === "rollback")("fold cohorts under an older build", () => {
  it("opens, doctors, backs up, restores, runs and prunes the new build's state", async () => {
    const report: Record<string, unknown> = { build };
    await isolated(async (stateDir) => {
      copyState(path.join(root, "fixtures"), stateDir);
      report.doctor = await doctorAndIntegrity();
      report.afterDoctor = dumpFiles(stateDir);

      const archive = path.join(path.dirname(stateDir), "xbuild-backup.tar.gz");
      const restoredRoot = path.join(path.dirname(stateDir), "xbuild-restored");
      report.backup = await attempt(async () => {
        const created = await backupCreateCommand(createTestRuntime(), {
          output: archive,
          includeWorkspace: false,
          verify: true,
        });
        const restored = await backupRestoreCommand(createTestRuntime(), {
          archive: created.archivePath,
          target: restoredRoot,
        });
        return { archive: path.basename(created.archivePath), target: restored.targetPath };
      });
      const restoredDatabase = fs.existsSync(restoredRoot)
        ? sqliteFiles(restoredRoot).find((file) => file.endsWith(`state${path.sep}openclaw.sqlite`))
        : undefined;
      if (restoredDatabase) {
        // Activation as the restore prints it: point the state directory at the restored tree.
        const restoredStateDir = path.dirname(path.dirname(restoredDatabase));
        process.env.OPENCLAW_STATE_DIR = restoredStateDir;
        report.restoredStart = await attempt(async () => {
          await openRuntime();
          const entry = readEntry();
          await closeRuntime();
          return { entry, files: dumpFiles(restoredStateDir) };
        });
        process.env.OPENCLAW_STATE_DIR = stateDir;
      }

      report.open = await attempt(openRuntime);
      report.entryOnOpen = await attempt(readEntry);
      report.recover = await attempt(async () => {
        const now = Date.now();
        return await recoverPendingContinuationDelegates({
          queuedCreatedAtOrBefore: now,
          includeRunningUpdatedAtOrBefore: now,
        });
      });
      report.afterRecover = dumpFiles(stateDir);
      // Older builds take (session, fold, cutoff) and overwrite every queued row's fold.
      report.annotate = await attempt(() =>
        annotateQueuedDelegatesChainTokensFold(OWNER, 300, {}, "continuation-fold-older-build"),
      );
      report.entryAfterWrites = await attempt(readEntry);
      report.prune = await attempt(
        async () =>
          (await pruneContinuationRecords({ endedBefore: Date.now() + HOUR_MS })).deletedRecordIds
            .length,
      );
      await closeRuntime();
      report.final = dumpFiles(stateDir);
      copyState(stateDir, path.join(root, "after", build));
      writeReport(`rollback-${build}.json`, report);
    });
  });
});

describe.runIf(phase === "reupgrade")("fold cohorts back on the new build", () => {
  const afterRoot = path.join(root, "after");
  const builds = fs.existsSync(afterRoot) ? fs.readdirSync(afterRoot).toSorted() : [];
  it.for(builds)("re-upgrades what %s left", async (from) => {
    const report: Record<string, unknown> = { build, from };
    await isolated(async (stateDir) => {
      copyState(path.join(afterRoot, from), stateDir);
      report.doctor = await doctorAndIntegrity();
      report.open = await attempt(openRuntime);
      report.entryOnOpen = await attempt(readEntry);
      report.recover = await attempt(async () => {
        const now = Date.now();
        return await recoverPendingContinuationDelegates({
          queuedCreatedAtOrBefore: now,
          includeRunningUpdatedAtOrBefore: now,
        });
      });
      report.maintain = await attempt(() =>
        maintainContinuationCustody({ aliveSince: Date.now() + 1 }),
      );
      report.entryAfterRecover = await attempt(readEntry);
      await closeRuntime();
      report.final = dumpFiles(stateDir);
      writeReport(`reupgrade-${build}/${from}.json`, report);
    });
  });
});
