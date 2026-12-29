import { rm, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { withSessionHistoryWorkerDatabase } from "../config/sessions/session-transcript-worker-runtime.js";
import { requireDirectorySync, syncDirectory } from "../infra/directory-durability.js";
import { hasErrnoCode } from "../infra/errno.js";
import {
  prepareSqliteDatabaseScopedWriteRevisionForPath,
  sqliteSessionIdWriteScope,
} from "../infra/sqlite-database-admission.js";
import { sessionChanges } from "../sessions/session-row-changes.js";
import type { OpenClawAgentDatabaseOptions } from "../state/openclaw-agent-db-contract.js";
import { resolveOpenClawAgentSqlitePath } from "../state/openclaw-agent-db.paths.js";
import type {
  AgentDatabaseExecutionFileIdentity,
  AgentDatabaseExecutionScope,
  OpenClawAgentDatabaseExecution,
} from "../state/openclaw-agent-execution-contract.js";
import { toAgentExecutionConstraints } from "../state/openclaw-agent-execution-scope.js";
import { captureOpenClawAgentDatabaseExecutionAsync } from "../state/openclaw-agent-execution.js";
import { TRAJECTORY_RUNTIME_CAPTURE_MAX_BYTES } from "./paths.js";
import {
  ARCHIVE_REGISTER_BATCH,
  type readTrajectoryArchiveStatusInDatabase,
  TRAJECTORY_SETTLE_MS,
} from "./runtime-archive.sqlite.js";
import {
  appendLogBatch,
  compactedTrajectoryLogBytes,
  completeTrajectoryLogRevision,
  encodeLogRecord,
  publishTrajectoryLog,
  readLogRecord,
  readRollingSuffix,
  readTrajectoryLog,
  syncTrajectoryLog,
  visitTrajectoryLog,
  MIGRATION_SESSION_BATCH,
  trajectoryLogFiles,
  trajectoryLogPath,
  trajectoryLogQueue,
  type LogRecord,
  type TrajectoryLog,
  type TrajectoryLogRange,
  type TrajectoryLogPrefix,
} from "./runtime-log.js";
import {
  GLOBAL_MAX_BYTES,
  RETENTION_MAX_AGE_MS,
  type TrajectoryRuntimeRetentionPolicy,
} from "./runtime-retention.contract.js";
import type {
  SqliteTrajectoryRuntimeAppend,
  TrajectoryRuntimeWindowFacts,
} from "./runtime-store.contract.js";
import { clearTrajectoryRuntimeExpiry, trajectoryWindowOwner } from "./runtime-window-facts.js";

const MAX_BATCHES_PER_SWEEP = 128;
const DELETE_RUN_BATCH_SIZE = 16;
const BATCH_PAUSE_MS = 100;
/**
 * `changed` holds the net stored UTF-8 bytes each session gained since the sweep last read its log.
 * `stale` stops budget deletions after something else freed bytes; growth is still counted.
 */
type BudgetScan = { encoding: string; changed: Map<string, number>; stale: boolean };
const currentBudgetScans = new Map<string, BudgetScan>();

function recordBudgetGrowth(database: string, sessionId: string, bytes: number) {
  const changed = currentBudgetScans.get(database)?.changed;
  changed?.set(sessionId, (changed.get(sessionId) ?? 0) + bytes);
}

function invalidateBudgetScan(database: string) {
  const scan = currentBudgetScans.get(database);
  if (scan) {
    scan.stale = true;
  }
}
const archiveSessions = new WeakMap<AgentDatabaseExecutionFileIdentity, Map<number, string>>();

sessionChanges.subscribeFacts((change) => {
  if ("sessionKey" in change && change.facts?.kind === "removed" && change.storePath) {
    invalidateBudgetScan(change.storePath);
  }
});

type Run = {
  logRange?: TrajectoryLogRange;
  sessionId: string;
  runId: string | null;
  firstSeq: number;
  lastSeq: number;
  firstEventAtMs: number;
  lastEventAtMs: number;
  newest: number;
  logicalBytes: number;
  completedAtMs?: number;
  readyAt: number;
  cursor?: number;
};

function retentionOrder(run: Run, encoding: string) {
  const hex = (value: string) => {
    const bytes = Buffer.from(value, encoding === "UTF-8" ? "utf8" : "utf16le");
    return (encoding === "UTF-16be" ? bytes.swap16() : bytes).toString("hex");
  };
  return hex(run.sessionId) + "/" + (run.runId === null ? "0" : "1" + hex(run.runId));
}

function logicalBytes(record: LogRecord, encoding: string) {
  return encoding === "UTF-8" ? record.bytes : readLogRecord(record).length * 2 + 1;
}

function collectRun(
  runs: Map<string | null, Run>,
  sessionId: string,
  record: LogRecord,
  encoding: string,
  logRange?: TrajectoryLogRange,
) {
  let run = runs.get(record.runId);
  if (!run) {
    run = {
      logRange,
      sessionId,
      runId: record.runId,
      firstSeq: record.seq,
      lastSeq: record.seq,
      firstEventAtMs: record.at,
      lastEventAtMs: record.at,
      newest: record.at,
      logicalBytes: 0,
      readyAt: 0,
    };
    runs.set(record.runId, run);
  }
  if (run.logRange && logRange) {
    run.logRange.end = logRange.end;
  }
  run.lastSeq = record.seq;
  run.lastEventAtMs = record.at;
  run.newest = Math.max(run.newest, record.at);
  run.logicalBytes += logicalBytes(record, encoding);
  run.readyAt = record.observed + TRAJECTORY_SETTLE_MS;
  run.cursor = record.cursor;
  if (record.completedAtMs !== undefined) {
    run.completedAtMs = record.completedAtMs;
  } else if (record.marker) {
    run.completedAtMs = record.marker === "session.ended" ? record.at : undefined;
  }
}

export function trajectoryLogRuns(log: TrajectoryLog, encoding = "UTF-8") {
  const runs = new Map<string | null, Run>();
  for (const record of log.records) {
    collectRun(runs, log.sessionId, record, encoding);
  }
  return [...runs.values()];
}

async function scanTrajectoryLog(file: string, encoding = "UTF-8") {
  const runs = new Map<string | null, Run>();
  await visitTrajectoryLog(file, (sessionId, record, range) =>
    collectRun(runs, sessionId, record, encoding, range),
  );
  return [...runs.values()];
}

export async function scanTrajectoryLogs(
  database: string,
  encoding = "UTF-8",
  archive?: { after: number; through: number },
) {
  const runs: Run[] = [];
  for (const file of await trajectoryLogFiles(database)) {
    for (const run of await scanTrajectoryLog(file, encoding)) {
      if (
        !archive ||
        (run.cursor !== undefined && run.cursor > archive.after && run.cursor <= archive.through)
      ) {
        runs.push(run);
      }
    }
  }
  return runs;
}

function readSource(options: OpenClawAgentDatabaseOptions, sessionId?: string) {
  return withSessionHistoryWorkerDatabase(options, (reader) =>
    reader.readTrajectoryLogSource({
      sessionId,
      env: options.env ?? process.env,
    }),
  );
}

function trimPrefix(records: LogRecord[], limit: number) {
  let bytes = 0;
  for (let i = records.length - 1; i >= 0; i--) {
    const row = records[i]!;
    bytes += row.bytes;
    if (bytes > limit) {
      return records.slice(i + 1);
    }
  }
  return records;
}

function roll(
  log: TrajectoryLog,
  limit: number,
  archive: { acknowledgedThrough: number; encoding: string } | undefined,
  active: Set<string | null>,
) {
  const records = log.records;
  let total = records.reduce((sum, row) => sum + row.bytes, 0);
  if (total <= limit) {
    return;
  }
  if (!archive) {
    log.records = trimPrefix(records, limit);
    return;
  }
  const { acknowledgedThrough: acknowledged, encoding } = archive;
  const runs = trajectoryLogRuns(log, encoding);
  const disposable = runs
    .filter((run) => run.runId === null || (run.cursor !== undefined && run.cursor <= acknowledged))
    .toSorted((a, b) => (a.runId === null ? -1 : b.runId === null ? 1 : a.lastSeq - b.lastSeq));
  const remove = new Set<string | null>();
  for (const run of disposable) {
    if (total <= limit) {
      break;
    }
    remove.add(run.runId);
    total -= run.logicalBytes;
  }
  const oversized = new Map<string, Run>();
  for (const run of runs) {
    if (total > limit && run.runId !== null && active.has(run.runId) && run.logicalBytes > limit) {
      oversized.set(run.runId, run);
    }
  }
  log.records = records.filter((row) => !remove.has(row.runId));
  if (oversized.size) {
    log.records = log.records
      .toReversed()
      .filter((row) => {
        const run = row.runId === null ? undefined : oversized.get(row.runId);
        if (!run) {
          return true;
        }
        if (row.seq === run.lastSeq) {
          row.completedAtMs = run.completedAtMs;
          run.logicalBytes = 0;
        }
        run.logicalBytes += logicalBytes(row, encoding);
        return run.logicalBytes <= limit;
      })
      .toReversed();
  }
}

export function retainTrajectorySession(
  database: string,
  sessionId: string,
  assertCurrent: () => void,
) {
  const session = prepareSqliteDatabaseScopedWriteRevisionForPath(database, [
    sqliteSessionIdWriteScope(sessionId),
  ]);
  return {
    assertCurrent: () => {
      assertCurrent();
      if (session?.retired()) {
        throw new Error("Trajectory session deleted before publication");
      }
    },
    [Symbol.dispose]() {
      session?.release();
    },
  };
}

export async function appendTrajectoryLog(
  options: OpenClawAgentDatabaseOptions,
  input: SqliteTrajectoryRuntimeAppend & { maxRuntimeBytes: number },
  readPolicy: () => TrajectoryRuntimeRetentionPolicy,
  assertCurrent: () => void,
) {
  const database = resolveOpenClawAgentSqlitePath(options);
  const file = trajectoryLogPath(database, input.sessionId);
  const limit = input.maxRuntimeBytes;
  const known = input.windowFacts;
  const now = Date.now();
  const encode = (seq: number) =>
    Promise.all(input.events.map((event, index) => encodeLogRecord(event, seq + index, now)));
  const budget = Math.min(limit, TRAJECTORY_RUNTIME_CAPTURE_MAX_BYTES) / 8;
  const withMarker = (range: TrajectoryRuntimeWindowFacts["expired"]) => {
    if (range) {
      const bytes = range.bytes + `,"expired":[${range.from},${range.through}]`.length;
      if (bytes <= budget) {
        return { ...range, bytes };
      }
    }
    return undefined;
  };
  const previous = known?.expired;
  let expired = previous && withMarker(previous);
  const canAppend = !previous || Boolean(expired);
  const incoming =
    known && !input.discardPrevious && canAppend
      ? input.events.reduce((sum, event) => sum + Buffer.byteLength(event.line) + 1, 0)
      : undefined;
  if (known && incoming !== undefined && known.retainedBytes + incoming <= limit) {
    const additions = await encode(known.nextSeq);
    await appendLogBatch(file, additions, assertCurrent, expired);
    recordBudgetGrowth(database, input.sessionId, incoming);
    return {
      nextSeq: known.nextSeq + additions.length,
      retainedBytes: known.retainedBytes + incoming,
      expired,
    };
  }
  const guard = Boolean(readPolicy().trajectoryArchiveGuard);
  const assertPolicy = () => {
    assertCurrent();
    if (Boolean(readPolicy().trajectoryArchiveGuard) !== guard) {
      throw new Error("Trajectory archive policy changed during append");
    }
  };
  const readArchive = async () => {
    const status = await readSource(options);
    if (status.kind !== "inventory") {
      throw new Error("Missing archive watermark");
    }
    return status;
  };
  const publish = async (
    log: TrajectoryLog,
    retainedBytes: number,
    trimmed: boolean,
    retained?: Parameters<typeof publishTrajectoryLog>[3],
    marker?: TrajectoryRuntimeWindowFacts["expired"],
  ) => {
    const invalidateBudget = () => {
      if (
        trimmed &&
        (currentBudgetScans.get(database)?.encoding !== "UTF-8" ||
          retainedBytes < (known?.retainedBytes ?? Infinity))
      ) {
        invalidateBudgetScan(database);
      }
    };
    const check = () => {
      assertPolicy();
      invalidateBudget();
    };
    if (marker) {
      await appendLogBatch(file, log.records, check, marker);
    } else {
      await publishTrajectoryLog(file, log, check, retained);
    }
    invalidateBudget();
  };
  let prepared: LogRecord[] | undefined;
  let archive: Awaited<ReturnType<typeof readArchive>> | undefined;
  if (known && incoming !== undefined) {
    const total = known.retainedBytes + incoming;
    const hold = guard && known.archiveHold;
    if (hold && hold.limit === limit) {
      // Only an acknowledgement, a row without a run, or a run outgrowing the limit frees rows.
      const grown = new Map<string | null, number>();
      for (const { runId = null, line } of input.events) {
        const bytes = grown.get(runId) ?? hold.runBytes.get(runId) ?? 0;
        grown.set(runId, bytes + Buffer.byteLength(line) + 1);
      }
      if (!grown.has(null) && [...grown.values()].every((bytes) => bytes <= limit)) {
        archive = await readArchive();
        if (archive.acknowledgedThrough === hold.acknowledgedThrough) {
          const additions = await encode(known.nextSeq);
          await appendLogBatch(file, additions, assertPolicy, expired);
          for (const [runId, bytes] of grown) {
            hold.runBytes.set(runId, bytes);
          }
          recordBudgetGrowth(database, input.sessionId, incoming);
          return {
            nextSeq: known.nextSeq + additions.length,
            retainedBytes: total,
            archiveHold: hold,
            expired,
          };
        }
      }
    }
    if (
      !guard &&
      incoming <= limit &&
      known.retainedBytes <= TRAJECTORY_RUNTIME_CAPTURE_MAX_BYTES
    ) {
      const [retained, records] = await Promise.all([
        readRollingSuffix(file, total - limit, previous, budget),
        encode(known.nextSeq),
      ]);
      const next = withMarker(retained?.expired);
      if (retained && (retained.replacement || next)) {
        const retainedBytes = total - retained.removed;
        await publish(
          { sessionId: input.sessionId, records },
          retainedBytes,
          true,
          retained.replacement,
          next,
        );
        recordBudgetGrowth(database, input.sessionId, retainedBytes - known.retainedBytes);
        return { nextSeq: known.nextSeq + records.length, retainedBytes, expired: next };
      }
      prepared = records;
    }
  }
  const active = new Set(input.events.map((event) => event.runId ?? null));
  let prefix: TrajectoryLogPrefix | undefined;
  let tail: TrajectoryLogRange | undefined;
  const sizes: number[] = [];
  const existing = await readTrajectoryLog(file, (row, range, index) => {
    if (guard) {
      if (known) {
        sizes.push(range.end - range.start);
      } else {
        tail = range;
      }
      const gap = range.expired?.start;
      if (!prefix && process.platform !== "win32" && (gap !== undefined || active.has(row.runId))) {
        prefix = { records: index, bytes: gap ?? range.start, revision: range.revision };
      }
    }
  });
  let log = existing;
  if (!log) {
    const source = await readSource(options, input.sessionId);
    if (source.kind !== "session") {
      throw new Error("Trajectory session disappeared before append");
    }
    log = source.log;
  }
  const seq = (log.records.at(-1)?.seq ?? -1) + 1;
  const previousBytes = log.records.reduce((sum, row) => sum + row.bytes, 0);
  const additions = prepared && known?.nextSeq === seq ? prepared : await encode(seq);
  if (input.discardPrevious && !guard) {
    log.records = [];
  }
  log.records.push(...additions);
  if (guard && log.records.reduce((sum, row) => sum + row.bytes, 0) > limit) {
    archive ??= await readArchive();
  } else {
    archive = undefined;
  }
  const original = log.records;
  roll(log, limit, archive, active);
  const trimmed =
    log.records.length !== original.length || (input.discardPrevious === true && !guard);
  const retainedBytes = log.records.reduce((sum, row) => sum + row.bytes, 0);
  const warm = archive && existing && known?.nextSeq === seq && canAppend;
  if (warm && trimmed) {
    const start = original.findIndex((row, index) => log.records[index] !== row);
    const end = start + original.length - log.records.length;
    const first = original[start]!;
    const last = original[end - 1]!;
    const bytes = sizes.slice(start, end).reduce((sum, size) => sum + size, previous?.bytes ?? 0);
    expired =
      end <= sizes.length &&
      log.records[start] === original[end] &&
      (!previous ||
        (first.seq > previous.through && (original[start - 1]?.seq ?? -1) < previous.from))
        ? withMarker({ from: previous?.from ?? first.seq, through: last.seq, bytes })
        : undefined;
  }
  const revision =
    archive && existing && !trimmed && !input.discardPrevious && tail
      ? await completeTrajectoryLogRevision(file, tail)
      : undefined;
  if ((warm && !trimmed) || revision) {
    await appendLogBatch(file, additions, assertPolicy, expired, revision);
  } else if (warm && expired) {
    await publish(
      { sessionId: input.sessionId, records: additions },
      retainedBytes,
      true,
      undefined,
      expired,
    );
  } else {
    expired = undefined;
    // Rolling only removes rows. The previous runs still form a complete prefix if the
    // last row before this turn kept its position. The active run can change in place.
    const retain =
      archive &&
      trimmed &&
      prefix &&
      prefix.bytes >= limit &&
      prefix.records > 0 &&
      prefix.records < log.records.length &&
      log.records[prefix.records - 1] === original[prefix.records - 1]
        ? prefix
        : undefined;
    await publish(log, retainedBytes, trimmed, retain);
  }
  recordBudgetGrowth(database, input.sessionId, retainedBytes - previousBytes);
  let archiveHold: TrajectoryRuntimeWindowFacts["archiveHold"];
  if (archive?.encoding === "UTF-8" && retainedBytes > limit) {
    const runBytes = new Map<string | null, number>();
    for (const row of log.records) {
      runBytes.set(row.runId, (runBytes.get(row.runId) ?? 0) + row.bytes);
    }
    archiveHold = { acknowledgedThrough: archive.acknowledgedThrough, limit, runBytes };
  }
  return {
    nextSeq: (log.records.at(-1)?.seq ?? -1) + 1,
    retainedBytes,
    archiveHold,
    expired,
  };
}

type Execute = <T>(operation: (worker: AgentDatabaseExecutionScope) => Promise<T>) => Promise<T>;

export function maintainTrajectoryLogs(...args: Parameters<typeof maintainLogs>) {
  const database = resolveOpenClawAgentSqlitePath(args[0]);
  return trajectoryLogQueue.enqueue(database, () =>
    maintainLogs(...args).finally(() => currentBudgetScans.delete(database)),
  );
}

function oldestLoggedArchiveAge(runs: Run[], acknowledged: number, through: number, now: number) {
  let oldest: Run | undefined;
  for (const run of runs) {
    if (
      run.cursor !== undefined &&
      run.cursor > acknowledged &&
      run.cursor <= through &&
      run.cursor < (oldest?.cursor ?? Infinity)
    ) {
      oldest = run;
    }
  }
  return oldest?.completedAtMs === undefined ? null : Math.max(0, now - oldest.completedAtMs);
}

type ArchiveStatus = ReturnType<typeof readTrajectoryArchiveStatusInDatabase>;

export async function acknowledgeTrajectoryLogs(
  database: string,
  identity: AgentDatabaseExecutionFileIdentity | undefined,
  cursor: number,
  now: number,
  commit: (logged: boolean) => Promise<ArchiveStatus>,
) {
  const sessions = identity && archiveSessions.get(identity);
  const target = sessions?.get(cursor);
  const next = sessions?.get(cursor + 1);
  const acknowledge = (sessionId: string, requireNext = false) => {
    const file = trajectoryLogPath(database, sessionId);
    return trajectoryLogQueue.enqueue(file, async () => {
      const current = await scanTrajectoryLog(file);
      if (
        !current.some((run) => run.cursor === cursor) ||
        (requireNext && !current.some((run) => run.cursor === cursor + 1))
      ) {
        return undefined;
      }
      return { status: await commit(true), current };
    });
  };
  let runs: Run[] | undefined;
  let status: ArchiveStatus | undefined;
  if (target && next) {
    const following =
      target === next ? undefined : await scanTrajectoryLog(trajectoryLogPath(database, next));
    if (!following || following.some((run) => run.cursor === cursor + 1)) {
      const result = await acknowledge(target, target === next);
      if (result) {
        status = result.status;
        if (status.acknowledgedThrough === cursor) {
          runs = following ?? result.current;
        }
      }
    }
  }
  if (!status) {
    runs = await scanTrajectoryLogs(database);
    const candidate = runs.find((run) => run.cursor === cursor);
    status = candidate ? (await acknowledge(candidate.sessionId))?.status : await commit(false);
    if (!status) {
      throw new Error("Trajectory archive cursor is not current");
    }
  }
  if (
    status.oldestUnacknowledgedAgeMs === null &&
    status.acknowledgedThrough < status.registeredThrough
  ) {
    status.oldestUnacknowledgedAgeMs = oldestLoggedArchiveAge(
      runs ?? (await scanTrajectoryLogs(database)),
      status.acknowledgedThrough,
      status.registeredThrough,
      now,
    );
  }
  return status;
}

async function compactLog(
  file: string,
  log: TrajectoryLog,
  check: () => void,
  identity: AgentDatabaseExecutionFileIdentity | undefined,
) {
  await publishTrajectoryLog(file, log, check);
  if (identity) {
    clearTrajectoryRuntimeExpiry(identity, log.sessionId);
  }
}

export function reclaimExpiredTrajectoryLog(
  options: OpenClawAgentDatabaseOptions,
  file: string,
  assertCurrent: () => void,
) {
  return trajectoryLogQueue.enqueue(file, async () => {
    const header = await visitTrajectoryLog(file, "expired-header");
    if (!header) {
      return undefined;
    }
    const execution = await captureOpenClawAgentDatabaseExecutionAsync(options);
    try {
      using session = retainTrajectorySession(execution.path, header.sessionId, () => {
        execution.assertCurrent();
        assertCurrent();
      });
      const log = await readTrajectoryLog(file);
      if (!log) {
        return undefined;
      }
      const identity = trajectoryWindowOwner(
        execution.fileIdentity,
        toAgentExecutionConstraints(execution.capturedIdentity).expectedIdentity,
      );
      const before = await stat(file);
      try {
        await compactLog(file, log, session.assertCurrent, identity);
      } catch (error) {
        session.assertCurrent();
        const diskFull = error instanceof Error && error.message.startsWith("ENOSPC:");
        if (!hasErrnoCode(error, "ENOSPC") && !diskFull) {
          throw error;
        }
        return { saved: 0, deferred: Math.max(0, before.size - compactedTrajectoryLogBytes(log)) };
      }
      return { saved: before.size - (await stat(file)).size, deferred: 0 };
    } finally {
      await execution.release();
    }
  });
}

async function maintainLogs(
  options: OpenClawAgentDatabaseOptions,
  execute: Execute,
  assertCurrent: () => void,
  now: number,
  policy: TrajectoryRuntimeRetentionPolicy,
  cleanup?: { sessionId: string; invalidate: () => void },
  owner?: Pick<OpenClawAgentDatabaseExecution, "fileIdentity">,
) {
  const database = resolveOpenClawAgentSqlitePath(options);
  assertCurrent();
  let source;
  for (let batch = 1; ; batch++) {
    source = await readSource(options);
    if (source.kind !== "inventory") {
      throw new Error("Missing trajectory inventory");
    }
    for (const id of source.sessions.slice(0, MIGRATION_SESSION_BATCH)) {
      assertCurrent();
      const file = trajectoryLogPath(database, id);
      await trajectoryLogQueue.enqueue(file, async () => {
        using session = retainTrajectorySession(database, id, assertCurrent);
        const legacy = await readSource(options, id);
        if (legacy.kind !== "session" || !legacy.log.records.length) {
          return;
        }
        const digest = legacy.log.importedDigest!;
        const existing = await readTrajectoryLog(file);
        if (existing && existing.importedDigest !== legacy.log.importedDigest) {
          throw new Error("Existing trajectory log does not cover the database history");
        }
        if (!existing) {
          await publishTrajectoryLog(file, legacy.log, session.assertCurrent);
        }
        await syncTrajectoryLog(file);
        requireDirectorySync(
          await syncDirectory(database + ".trajectories"),
          "Trajectory log upgrade",
        );
        requireDirectorySync(await syncDirectory(path.dirname(database)), "Trajectory log parent");
        await execute((worker) =>
          worker.execute({ type: "trajectory.log.retire", input: { sessionId: id, digest } }),
        );
      });
    }
    if (source.sessions.length <= MIGRATION_SESSION_BATCH) {
      break;
    }
    if (cleanup && batch < MAX_BATCHES_PER_SWEEP) {
      await pause(BATCH_PAUSE_MS);
      assertCurrent();
      continue;
    }
    return {
      deleted: 0,
      deletedBytes: 0,
      refresh: Boolean(cleanup),
      headroom: undefined,
      status: {
        registeredThrough: source.registeredThrough,
        acknowledgedThrough: source.acknowledgedThrough,
        backfillComplete: false,
        more: true,
        oldestUnacknowledgedAgeMs: source.oldestUnacknowledgedAgeMs,
      },
    };
  }
  const { encoding } = source;
  const changed: BudgetScan["changed"] = new Map();
  const budgetScan: BudgetScan = { encoding, changed, stale: false };
  if (cleanup) {
    currentBudgetScans.set(database, budgetScan);
  }
  const runs = await scanTrajectoryLogs(database, encoding);
  const acknowledged = source.acknowledgedThrough;
  let registeredThrough = source.registeredThrough;
  let more = false;
  if (policy.trajectoryArchiveGuard) {
    const ready = runs
      .filter(
        (run) =>
          run.runId !== null &&
          run.cursor === undefined &&
          run.completedAtMs !== undefined &&
          run.readyAt <= now,
      )
      .toSorted(
        (a, b) =>
          a.readyAt - b.readyAt ||
          a.completedAtMs! - b.completedAtMs! ||
          a.sessionId.localeCompare(b.sessionId) ||
          a.runId!.localeCompare(b.runId!),
      );
    let cursor = runs.reduce((max, run) => Math.max(max, run.cursor ?? 0), registeredThrough);
    const assignments = new Map<string, Map<string | null, Run>>();
    const limit = MAX_BATCHES_PER_SWEEP * ARCHIVE_REGISTER_BATCH;
    more = ready.length >= limit;
    for (const run of ready.slice(0, limit)) {
      const batch = assignments.get(run.sessionId) ?? new Map<string | null, Run>();
      run.cursor = ++cursor;
      batch.set(run.runId, run);
      assignments.set(run.sessionId, batch);
    }
    for (const [id, batch] of assignments) {
      const file = trajectoryLogPath(database, id);
      await trajectoryLogQueue.enqueue(file, async () => {
        using session = retainTrajectorySession(database, id, assertCurrent);
        const log = await readTrajectoryLog(file);
        if (!log) {
          return;
        }
        for (const row of log.records.toReversed()) {
          const run = batch.get(row.runId);
          if (!run) {
            continue;
          }
          batch.delete(row.runId);
          if (row.seq === run.lastSeq) {
            row.cursor = run.cursor;
          } else {
            run.cursor = undefined;
          }
        }
        await compactLog(file, log, session.assertCurrent, owner?.fileIdentity);
      });
    }
    if (cursor > registeredThrough) {
      const files = new Set<string>();
      for (const run of runs) {
        if (run.cursor !== undefined && run.cursor > registeredThrough) {
          files.add(trajectoryLogPath(database, run.sessionId));
        }
      }
      for (const file of files) {
        await trajectoryLogQueue.enqueue(file, () => syncTrajectoryLog(file));
      }
      requireDirectorySync(
        await syncDirectory(database + ".trajectories"),
        "Trajectory archive registration",
      );
    }
    if (cursor > registeredThrough || !source.backfillComplete) {
      const status = await execute((worker) =>
        worker.execute({
          type: "trajectory.archive.advance",
          input: { now, logRuns: cursor - registeredThrough },
        }),
      );
      registeredThrough = status.registeredThrough;
    }
  }
  const pending = new Map(
    [...changed.keys()].map((id) => [id, new Map<string | null, number>()] as const),
  );
  changed.clear();
  let totalBytes = 0;
  const identity = policy.trajectoryArchiveGuard && owner?.fileIdentity;
  const locations = identity ? new Map<number, string>() : undefined;
  for (const [index, run] of runs.entries()) {
    if (
      locations &&
      run.cursor !== undefined &&
      run.cursor > acknowledged &&
      run.cursor <= registeredThrough &&
      run.cursor - acknowledged <= MAX_BATCHES_PER_SWEEP * ARCHIVE_REGISTER_BATCH
    ) {
      locations.set(run.cursor, run.sessionId);
    }
    const seen = pending.get(run.sessionId);
    if (seen) {
      seen.set(run.runId, index);
    } else {
      totalBytes += run.logicalBytes;
    }
  }
  for (const [id, seen] of pending) {
    assertCurrent();
    const file = trajectoryLogPath(database, id);
    // In the log's queue, so each write is either in this read or counted as growth after it.
    const current = await trajectoryLogQueue.enqueue(file, async () => {
      const scanned = await scanTrajectoryLog(file, encoding);
      changed.delete(id);
      return scanned;
    });
    for (const run of current) {
      totalBytes += run.logicalBytes;
      const index = seen.get(run.runId);
      if (index === undefined) {
        runs.push(run);
      } else if (runs[index]!.lastSeq === run.lastSeq) {
        runs[index] = run;
      }
    }
  }
  const maxBytes = Math.max(1, Math.floor(policy.maxGlobalRuntimeBytes ?? GLOBAL_MAX_BYTES));
  let deleted = 0;
  let deletedBytes = 0;
  let refresh = false;
  let heldOverBudget = false;
  const grownBytes = () => [...changed.values()].reduce((sum, bytes) => sum + bytes, 0);
  if (cleanup) {
    const protectedSessions = new Set([cleanup.sessionId]);
    const staleBudget = new Error("Trajectory window rolled during budget eviction");
    const expired = new Map<string, Map<string | null, number>>();
    const compact = new Map<string, number>();
    const overdue = (range: TrajectoryLogRange) =>
      (range.expired?.oldest ?? Infinity) < now - RETENTION_MAX_AGE_MS;
    const applyBatch = async () => {
      for (const [id, selected] of expired) {
        const file = trajectoryLogPath(database, id);
        await trajectoryLogQueue.enqueue(file, async () => {
          using session = retainTrajectorySession(database, id, assertCurrent);
          let reclaim = false;
          const log = await readTrajectoryLog(file, (_, range) => {
            reclaim ||= overdue(range);
          });
          if (!log) {
            refresh = true;
            return;
          }
          const matched = new Set<string | null>();
          let bytes = 0;
          let needsBudget = false;
          for (const run of trajectoryLogRuns(log, encoding)) {
            if (selected.get(run.runId) === run.lastSeq) {
              if (run.newest >= now - RETENTION_MAX_AGE_MS) {
                if (budgetScan.stale) {
                  continue;
                }
                needsBudget = true;
              }
              matched.add(run.runId);
              bytes += run.logicalBytes;
            }
          }
          refresh ||= matched.size !== selected.size;
          if (!matched.size) {
            if (reclaim) {
              await compactLog(file, log, session.assertCurrent, owner?.fileIdentity);
            }
            return;
          }
          log.records = log.records.filter((row) => !matched.has(row.runId));
          const assertDeletion = () => {
            session.assertCurrent();
            if (needsBudget && budgetScan.stale) {
              throw staleBudget;
            }
          };
          cleanup.invalidate();
          try {
            if (log.records.length) {
              await publishTrajectoryLog(file, log, assertDeletion);
            } else {
              await rm(file + ".tmp", { force: true });
              assertDeletion();
              await unlink(file);
            }
          } catch (error) {
            if (error !== staleBudget) {
              throw error;
            }
            refresh = true;
            return;
          }
          deletedBytes += bytes;
          deleted += matched.size;
        });
      }
      expired.clear();
    };
    let batches = 0;
    let count = 0;
    let bytes = 0;
    let heldBack = false;
    const reserve = async (size: number) => {
      if (
        count === DELETE_RUN_BATCH_SIZE ||
        (count > 0 && bytes + size > TRAJECTORY_RUNTIME_CAPTURE_MAX_BYTES)
      ) {
        await applyBatch();
        batches++;
        refresh ||= batches === MAX_BATCHES_PER_SWEEP;
        if (refresh) {
          return false;
        }
        await pause(BATCH_PAUSE_MS);
        assertCurrent();
        count = 0;
        bytes = 0;
      }
      bytes += size;
      count++;
      return true;
    };
    for (const { sessionId, logRange } of runs) {
      if (logRange && overdue(logRange)) {
        compact.set(sessionId, Math.max(compact.get(sessionId) ?? 0, logRange.end));
      }
    }
    for (const run of runs.toSorted((a, b) => {
      const order =
        a.newest - b.newest ||
        a.sessionId.localeCompare(b.sessionId) ||
        (a.runId ?? "").localeCompare(b.runId ?? "");
      if (order) {
        return order;
      }
      const left = retentionOrder(a, encoding);
      const right = retentionOrder(b, encoding);
      return left < right ? -1 : left > right ? 1 : 0;
    })) {
      if (run.newest >= now - RETENTION_MAX_AGE_MS && totalBytes <= maxBytes) {
        break;
      }
      if (
        policy.trajectoryArchiveGuard &&
        run.runId !== null &&
        (run.cursor ?? Infinity) > acknowledged
      ) {
        continue;
      }
      if (protectedSessions.has(run.sessionId)) {
        heldBack = true;
        continue;
      }
      if (!(await reserve(run.logicalBytes))) {
        break;
      }
      compact.delete(run.sessionId);
      const group = expired.get(run.sessionId) ?? new Map<string | null, number>();
      group.set(run.runId, run.lastSeq);
      expired.set(run.sessionId, group);
      totalBytes -= run.logicalBytes;
    }
    for (const [id, size] of compact) {
      if (refresh || !(await reserve(size))) {
        break;
      }
      expired.set(id, new Map());
    }
    await applyBatch();
    // Writes during the sweep alone free nothing. Look again only when more can go: growth passed
    // a budget this sweep had met, or it missed the budget and spared the writing session's runs.
    // Growth is only measured in UTF-8, so other encodings look again after any write.
    const overBudget = totalBytes + grownBytes() > maxBytes;
    refresh ||=
      (encoding !== "UTF-8" && changed.size > 0) || (totalBytes <= maxBytes && overBudget);
    // The shortfall is known here, so report it along with the retry.
    heldOverBudget = overBudget && heldBack;
  }
  if (identity && locations) {
    archiveSessions.set(identity, locations);
  }
  return {
    deleted,
    deletedBytes,
    refresh: refresh || heldOverBudget,
    headroom: refresh ? undefined : maxBytes - totalBytes - grownBytes(),
    status: {
      registeredThrough,
      acknowledgedThrough: acknowledged,
      backfillComplete: true,
      more,
      oldestUnacknowledgedAgeMs: oldestLoggedArchiveAge(runs, acknowledged, registeredThrough, now),
    },
  };
}
