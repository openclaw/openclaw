import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it, vi } from "vitest";

// The deployed fleet line (state schema 39) meets fold cohorts only through a backup:
// it refuses a newer state database, restores its own backups, and is upgraded from.
const phase = process.env.R5B3_FLEET_PHASE;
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

import { backupRestoreCommand } from "../../../commands/backup-restore.js";
import { backupCreateCommand } from "../../../commands/backup.js";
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
import { closeOpenClawStateDatabaseAsync } from "../../../state/openclaw-state-db.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import { recoverPendingContinuationDelegates } from "../delegate-dispatch-recovery.js";
import { resetDelegateDispatchHedgesForTests } from "../delegate-dispatch.js";
import { enqueuePendingDelegate } from "../delegate-store.js";
import { resetContinuationCustodyProjection } from "./custody-projection.js";
import { hydrateContinuationCustody } from "./custody-store.js";

const OWNER = "agent:main:subagent:fold-fleet";

async function attempt<T>(run: () => Promise<T> | T) {
  try {
    return { ok: true as const, value: await run() };
  } catch (error) {
    return {
      ok: false as const,
      error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
    };
  }
}

function storePath(): string {
  return resolveSessionStorePathCore(undefined, { agentId: "main" });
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

function stateFacts(stateDir: string) {
  const file = sqliteFiles(stateDir).find((name) =>
    name.endsWith(`state${path.sep}openclaw.sqlite`),
  );
  if (!file) {
    return undefined;
  }
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const tables = (
      db
        .prepare(
          "SELECT name FROM sqlite_schema WHERE type = 'table' AND name LIKE 'continuation%'",
        )
        .all() as { name: string }[]
    ).map((row) => row.name);
    return {
      version: db.prepare("PRAGMA user_version").get(),
      integrity: db.prepare("PRAGMA integrity_check").all(),
      tables: tables.toSorted(),
      rows: tables.includes("continuation_records")
        ? db
            .prepare(
              "SELECT status, json_extract(state_json, '$.chainTokensFold') AS fold FROM continuation_records ORDER BY created_at",
            )
            .all()
        : [],
      cohorts: tables.includes("continuation_fold_cohorts")
        ? db.prepare("SELECT origin, amount, state FROM continuation_fold_cohorts").all()
        : undefined,
    };
  } finally {
    db.close();
  }
}

function entryTokens() {
  return loadSessionEntry({
    hydrateSkillPromptRefs: false,
    readConsistency: "latest",
    sessionKey: OWNER,
    storePath: storePath(),
  })?.continuationChainTokens;
}

function writeReport(name: string, report: unknown): void {
  const file = path.join(root, "reports", name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`);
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

describe.runIf(phase === "fleet")("the fleet line against fold-cohort state", () => {
  it("refuses the new build's state and round-trips its own backup", async () => {
    const report: Record<string, unknown> = { build };
    await isolated(async (stateDir) => {
      fs.cpSync(path.join(root, "fixtures"), stateDir, { recursive: true, force: true });
      report.openNewBuildState = await attempt(async () => {
        await captureRuntimeConfigAsyncReader()();
        await hydrateContinuationCustody();
      });
      await closeRuntime();
    });
    await isolated(async (stateDir) => {
      await captureRuntimeConfigAsyncReader()();
      await hydrateContinuationCustody();
      await upsertSessionEntryCore(
        { sessionKey: OWNER, agentId: "main", storePath: storePath() },
        {
          continuationChainCount: 1,
          continuationChainStartedAt: 1_700_000_000_000,
          continuationChainTokens: 1_000,
        },
      );
      // A fold the fleet wrote: no build ever recorded which annotation it came from.
      await enqueuePendingDelegate(OWNER, { task: "fleet", chainTokensFold: 77 });
      await closeRuntime();
      report.fleetState = stateFacts(stateDir);
      const restoredRoot = path.join(path.dirname(stateDir), "fleet-restored");
      report.backup = await attempt(async () => {
        const created = await backupCreateCommand(createTestRuntime(), {
          output: path.join(path.dirname(stateDir), "fleet-backup.tar.gz"),
          includeWorkspace: false,
          verify: true,
        });
        await backupRestoreCommand(createTestRuntime(), {
          archive: created.archivePath,
          target: restoredRoot,
        });
      });
      const restoredDatabase = sqliteFiles(restoredRoot).find((file) =>
        file.endsWith(`state${path.sep}openclaw.sqlite`),
      );
      const restoredStateDir = restoredDatabase
        ? path.dirname(path.dirname(restoredDatabase))
        : undefined;
      if (restoredStateDir) {
        process.env.OPENCLAW_STATE_DIR = restoredStateDir;
        report.restoredStart = await attempt(async () => {
          await captureRuntimeConfigAsyncReader()();
          await hydrateContinuationCustody();
          return entryTokens();
        });
        await closeRuntime();
        process.env.OPENCLAW_STATE_DIR = stateDir;
        fs.cpSync(restoredStateDir, path.join(root, "fleet-restored"), { recursive: true });
      }
    });
    writeReport(`fleet-${build}.json`, report);
  });
});

describe.runIf(phase === "upgrade")("the new build upgrading restored fleet state", () => {
  it("opens it, charges its unidentified fold once and keeps the tables first-use", async () => {
    const report: Record<string, unknown> = { build };
    await isolated(async (stateDir) => {
      fs.cpSync(path.join(root, "fleet-restored"), stateDir, { recursive: true, force: true });
      for (const file of sqliteFiles(stateDir)) {
        fs.rmSync(`${file}.seal`, { force: true });
      }
      report.before = stateFacts(stateDir);
      report.open = await attempt(async () => {
        await captureRuntimeConfigAsyncReader()();
        await hydrateContinuationCustody();
      });
      report.afterOpen = stateFacts(stateDir);
      report.recover = await attempt(async () => {
        const now = Date.now();
        return await recoverPendingContinuationDelegates({
          queuedCreatedAtOrBefore: now,
          includeRunningUpdatedAtOrBefore: now,
        });
      });
      report.tokens = await attempt(entryTokens);
      await closeRuntime();
      report.after = stateFacts(stateDir);
    });
    writeReport(`fleet-upgrade-${build}.json`, report);
  });
});
