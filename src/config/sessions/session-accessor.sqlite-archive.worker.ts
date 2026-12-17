import { randomUUID } from "node:crypto";
import { on } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { MessagePort, parentPort, threadId, workerData } from "node:worker_threads";
import zlib from "node:zlib";
import { toStringifiedError } from "@openclaw/normalization-core/error-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  installDatabaseEngineSelection,
  type DatabaseEngineSelection,
} from "../../infra/database-engine/context.js";
import {
  executeSqliteQuerySync,
  getNodeSqliteKysely,
  iterateSqliteQuerySync,
} from "../../infra/kysely-sync.js";
import { withSqliteDatabaseAdmissionExchange } from "../../infra/sqlite-database-admission.js";
import { runSqliteReadSnapshotSync } from "../../infra/sqlite-transaction.js";
import {
  bindSqliteDatabaseAdmissionUpstream,
  exchangeSqliteDatabaseAdmissions,
} from "../../infra/sqlite-worker-database-admission-relay.js";
import { assertDatabasePathIdentity } from "../../infra/sqlite-worker-identity.js";
import { cancelWorkerIdleGc, scheduleWorkerIdleGc } from "../../infra/worker-idle-gc.js";
import { serveWorkerMemorySamples } from "../../infra/worker-memory.js";
import { encodeNativeWorkerFailure } from "../../infra/worker-native-error.js";
import { routeLogsToStderr } from "../../logging/console.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db-contract.js";
import { readOpenClawAgentDatabaseIdentity } from "../../state/openclaw-agent-db-identity.js";
import { withFreshOpenClawAgentDatabaseReadOnly } from "../../state/openclaw-agent-db-readonly-open.js";
import { OpenClawAgentDatabaseReadOnlyScope } from "../../state/openclaw-agent-db-readonly-scope.js";
import type { DB as OpenClawAgentKyselyDatabase } from "../../state/openclaw-agent-db.generated.js";
import {
  hashSessionArchiveBytes,
  trackSqliteArchiveTemporaryFile,
  MAX_MATERIALIZED_ARCHIVE_BATCH_BYTES,
  publishEncodedSessionTranscriptArchive,
  resolveSqliteTranscriptArchivePath,
} from "./session-accessor.sqlite-archive-artifact.js";
import type {
  SessionColdBatchInput,
  LegacyWorkerPromptRepairSnapshot,
  SqliteArchiveInspectionSource,
  SqliteArchiveOneShotWorkerData,
  SqliteArchiveSessionRequest,
  SqliteArchiveSessionResponse,
  SessionTranscriptMaintenanceSizingInput,
  TranscriptArchivePageResult,
  TranscriptArchivePublishPlan,
  TranscriptArchivePublishResult,
  TranscriptArchivePublishWorkerMessage,
  TranscriptArchiveReadResult,
  TranscriptArchiveWorkerMessage,
  TranscriptArchiveWorkerPlan,
  TranscriptArchiveWorkerResult,
} from "./session-accessor.sqlite-archive-types.js";
import { SQLITE_COLD_PREPARATION_CHILD } from "./session-accessor.sqlite-archive-types.js";
import type {
  SqliteCanonicalValidationTaskMessage,
  SqliteCanonicalValidationTaskResult,
  SqliteCanonicalValidationWorkerTask,
} from "./session-accessor.sqlite-canonical-worker-pool.js";
import {
  planSessionStateDeleteIfUnreferenced,
  readSessionStateDeleteSnapshot,
  sqliteSessionStateDeleteSnapshotsEqual,
} from "./session-accessor.sqlite-delete-snapshot.js";
import { isRecentHistoricalSessionId } from "./session-accessor.sqlite-history-recency.js";
import type { SqliteSessionReclamationPlan } from "./session-accessor.sqlite-lifecycle-types.js";
import { iterateSessionColdRecords } from "./session-cold-storage-chunks.js";
import type { ColdPreparationReply } from "./session-cold-storage-prepare-process.js";
import { readSessionColdTranscript } from "./session-cold-storage-state.js";
import type { SqliteArchiveMutationRequest } from "./session-cold-storage-worker.js";
import type { SessionColdSource } from "./session-cold-storage.types.js";
import { transcriptEventJsonSql } from "./transcript-payload-read.js";

type TranscriptArchiveDatabase = Pick<
  OpenClawAgentKyselyDatabase,
  "session_transcript_archives" | "transcript_events"
>;

const TRANSCRIPT_ARCHIVE_WRITE_BUFFER_BYTES = 64 * 1024;

function* readTranscriptArchiveRows(
  database: Pick<OpenClawAgentDatabase, "db" | "path">,
  sessionId: string,
  cold: ReturnType<typeof readSessionColdTranscript> | null,
) {
  if (cold) {
    for (const record of iterateSessionColdRecords(database.db, database.path, cold)) {
      if (record.kind === "event") {
        yield record.row;
      }
    }
    return;
  }
  const db = getNodeSqliteKysely<TranscriptArchiveDatabase>(database.db);
  yield* iterateSqliteQuerySync(
    database.db,
    db
      .selectFrom("transcript_events")
      .select(transcriptEventJsonSql(database.db).as("event_json"))
      .where("session_id", "=", sessionId)
      .orderBy("seq", "asc"),
  );
}

function stageTranscriptArchiveContent(
  rows: Iterable<{ event_json: string | null }>,
  sessionId: string,
  stagedPath: string,
): number {
  const fd = fs.openSync(stagedPath, "wx", 0o600);
  let rowCount = 0;
  const bufferedParts: string[] = [];
  let bufferedBytes = 0;
  const flush = () => {
    if (bufferedBytes === 0) {
      return;
    }
    fs.writeFileSync(fd, bufferedParts.join(""));
    bufferedParts.length = 0;
    bufferedBytes = 0;
  };
  try {
    for (const row of rows) {
      if (typeof row.event_json !== "string") {
        throw new Error(`Invalid transcript event row for ${sessionId}`);
      }
      const rowBytes = Buffer.byteLength(row.event_json, "utf8") + 1;
      if (bufferedBytes + rowBytes > TRANSCRIPT_ARCHIVE_WRITE_BUFFER_BYTES) {
        flush();
      }
      if (rowBytes >= TRANSCRIPT_ARCHIVE_WRITE_BUFFER_BYTES) {
        fs.writeFileSync(fd, row.event_json);
        fs.writeFileSync(fd, "\n");
      } else {
        bufferedParts.push(row.event_json, "\n");
        bufferedBytes += rowBytes;
      }
      rowCount += 1;
    }
    flush();
  } finally {
    fs.closeSync(fd);
  }
  return rowCount;
}

function createArchiveByteLimitTransform(): Transform {
  let encodedBytes = 0;
  return new Transform({
    transform(chunk: unknown, encoding, callback) {
      let chunkBytes: number;
      if (typeof chunk === "string") {
        chunkBytes = Buffer.byteLength(chunk, encoding);
      } else if (chunk instanceof Uint8Array) {
        chunkBytes = chunk.byteLength;
      } else {
        callback(new TypeError("Archive encoder emitted an unsupported chunk type"));
        return;
      }
      encodedBytes += chunkBytes;
      if (encodedBytes > MAX_MATERIALIZED_ARCHIVE_BATCH_BYTES) {
        callback(
          new Error(
            `Archive exceeds ${MAX_MATERIALIZED_ARCHIVE_BATCH_BYTES} bytes during encoding`,
          ),
        );
        return;
      }
      callback(null, chunk);
    },
  });
}
async function encodeStagedTranscriptArchive(params: {
  archiveDirectory: string;
  generation: string;
  reason: "deleted" | "reset";
  sessionId: string;
  stagedPath: string;
}): Promise<NonNullable<TranscriptArchiveWorkerResult["archive"]>> {
  const createdAt = Date.now();
  const optionalZlib: Partial<typeof zlib> = zlib;
  const createZstdCompress = optionalZlib.createZstdCompress;
  const compressed = typeof createZstdCompress === "function";
  const archivePath = `${resolveSqliteTranscriptArchivePath({
    archiveDirectory: params.archiveDirectory,
    generation: params.generation,
    identityOwner: "registry",
    reason: params.reason,
    sessionId: params.sessionId,
    nowMs: createdAt,
  })}${compressed ? ".zst" : ""}`;
  const encodedPath = `${archivePath}.${randomUUID()}.stage`;
  trackSqliteArchiveTemporaryFile(encodedPath, true);
  try {
    await pipeline([
      fs.createReadStream(params.stagedPath),
      ...(compressed ? [createZstdCompress.call(zlib)] : []),
      createArchiveByteLimitTransform(),
      fs.createWriteStream(encodedPath, { flags: "wx", mode: 0o600 }),
    ]);
    const bytes = fs.readFileSync(encodedPath);
    return {
      archiveName: path.basename(archivePath),
      bytes,
      createdAt,
      encoding: compressed ? "zstd" : "identity",
      sha256: hashSessionArchiveBytes(bytes),
    };
  } finally {
    fs.rmSync(encodedPath, { force: true });
    trackSqliteArchiveTemporaryFile(encodedPath, false);
  }
}

export async function materializeTranscriptArchiveInWorker(
  input: TranscriptArchiveWorkerPlan,
  env?: NodeJS.ProcessEnv,
): Promise<TranscriptArchiveWorkerResult> {
  const history = "historyEviction" in input ? input.historyEviction : undefined;
  const assertSource = () => {
    if (history) {
      assertDatabasePathIdentity(input.databasePath, history.expectedIdentity);
    }
  };
  assertSource();
  const stagedPath = `${resolveSqliteTranscriptArchivePath({
    archiveDirectory: input.archiveDirectory,
    generation: "snapshot" in input ? (input.snapshot.generation ?? undefined) : undefined,
    identityOwner: "registry",
    reason: input.reason,
    sessionId: input.sessionId,
  })}.${randomUUID()}.jsonl-stage`;
  trackSqliteArchiveTemporaryFile(stagedPath, true);
  try {
    const opened = withFreshOpenClawAgentDatabaseReadOnly(
      (database) =>
        runSqliteReadSnapshotSync(
          database.db,
          () => {
            assertSource();
            if (
              history &&
              isRecentHistoricalSessionId({
                database,
                sessionId: input.sessionId,
                preserveRecentMs: history.preserveRecentMs,
              })
            ) {
              return null;
            }
            const preparedPlan =
              "snapshot" in input
                ? undefined
                : planSessionStateDeleteIfUnreferenced({
                    ...input,
                    database,
                    referencedSessionIds: new Set(),
                  });
            const plan = "snapshot" in input ? input : preparedPlan;
            if (!plan) {
              return null;
            }
            const cold =
              plan.snapshot.coldArchiveSha256 !== undefined
                ? (readSessionColdTranscript(database.db, input.sessionId) ?? null)
                : undefined;
            if (
              "snapshot" in input &&
              !sqliteSessionStateDeleteSnapshotsEqual(
                readSessionStateDeleteSnapshot(database.db, input.sessionId, cold),
                input.snapshot,
              )
            ) {
              throw new Error(
                `SQLite session state changed before archive materialization for ${input.sessionId}`,
              );
            }
            let rows = 0;
            if (plan.snapshot.lastSeq !== null) {
              fs.mkdirSync(input.archiveDirectory, { recursive: true, mode: 0o700 });
              rows = stageTranscriptArchiveContent(
                readTranscriptArchiveRows(database, input.sessionId, cold),
                input.sessionId,
                stagedPath,
              );
            }
            return { plan, rows, preparedPlan };
          },
          { databaseLabel: database.path, operationLabel: "session.archive.materialize" },
        ),
      { agentId: input.agentId, path: input.databasePath, env },
    );
    assertSource();
    if (!opened.found) {
      const reason = history ? opened.reason : opened.reason.replaceAll("-", " ");
      throw new Error(`Cannot archive SQLite transcript ${input.sessionId}: ${reason}`);
    }
    if (!opened.value) {
      return { archive: null, sessionId: input.sessionId, preparedPlan: null };
    }
    const { plan, rows, preparedPlan } = opened.value;
    const generation = plan.snapshot.generation;
    if (rows > 0 && !generation) {
      throw new Error(
        `Cannot archive SQLite transcript without a generation for ${input.sessionId}`,
      );
    }
    const archive =
      rows > 0 && generation
        ? await encodeStagedTranscriptArchive({ ...input, generation, stagedPath })
        : null;
    assertSource();
    return { archive, sessionId: input.sessionId, ...(history ? { preparedPlan } : {}) };
  } finally {
    fs.rmSync(stagedPath, { force: true });
    trackSqliteArchiveTemporaryFile(stagedPath, false);
  }
}

async function* materializeTranscriptArchiveBatch(
  plans: readonly TranscriptArchiveWorkerPlan[],
  env?: NodeJS.ProcessEnv,
): AsyncGenerator<TranscriptArchiveWorkerResult> {
  let bytes = 0;
  for (const plan of plans) {
    const result = await materializeTranscriptArchiveInWorker(plan, env);
    bytes += result.archive?.bytes.byteLength ?? 0;
    if (bytes > MAX_MATERIALIZED_ARCHIVE_BATCH_BYTES) {
      throw new Error(
        `Archive batch exceeds ${MAX_MATERIALIZED_ARCHIVE_BATCH_BYTES} bytes; use fewer sessions`,
      );
    }
    yield result;
  }
}

export function publishTranscriptArchiveInWorker(
  plan: TranscriptArchivePublishPlan,
  env?: NodeJS.ProcessEnv,
): TranscriptArchivePublishResult {
  try {
    const opened = withFreshOpenClawAgentDatabaseReadOnly(
      (database) => {
        if (
          plan.databaseIdentity !== undefined &&
          readOpenClawAgentDatabaseIdentity(database).identity !== plan.databaseIdentity
        ) {
          throw new Error("SQLite archive publication database was replaced");
        }
        const db = getNodeSqliteKysely<TranscriptArchiveDatabase>(database.db);
        return executeSqliteQuerySync(
          database.db,
          db
            .selectFrom("session_transcript_archives")
            .select(["archive_blob", "archive_name", "archive_sha256"])
            .where("session_id", "=", plan.sessionId)
            .where("generation", "=", plan.generation),
        ).rows[0];
      },
      { agentId: plan.agentId, path: plan.databasePath, env },
    );
    if (!opened.found || !opened.value) {
      throw new Error(`Canonical SQLite transcript archive is missing for ${plan.sessionId}`);
    }
    if (hashSessionArchiveBytes(opened.value.archive_blob) !== opened.value.archive_sha256) {
      throw new Error(`Canonical SQLite transcript archive is corrupt for ${plan.sessionId}`);
    }
    return {
      archivedPath: publishEncodedSessionTranscriptArchive({
        archiveDirectory: plan.archiveDirectory,
        archiveName: opened.value.archive_name,
        bytes: opened.value.archive_blob,
        sha256: opened.value.archive_sha256,
      }),
      generation: plan.generation,
      sessionId: plan.sessionId,
    };
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : String(error),
      generation: plan.generation,
      sessionId: plan.sessionId,
    };
  }
}

async function prepareColdBatch(
  input: SessionColdBatchInput & { source: SessionColdSource },
  assertCurrent?: () => void,
) {
  const { prepareSessionColdBatchInWorker } = await import("./session-cold-storage-prepare.js");
  const { assertSessionColdSourceCurrent } = await import("./session-cold-storage-worker.js");
  const scope = new OpenClawAgentDatabaseReadOnlyScope();
  try {
    return await scope.run(
      {
        ...input.databaseOptions,
        assertSourceCurrent: () =>
          assertSessionColdSourceCurrent(input.databaseOptions.path, input.source),
      },
      () => prepareSessionColdBatchInWorker(input, assertCurrent),
    );
  } finally {
    scope.close();
  }
}

async function runArchiveSessionRequest(
  port: NonNullable<typeof parentPort>,
  env: NodeJS.ProcessEnv,
  message: unknown,
  inspect?: (sessionId: string) => LegacyWorkerPromptRepairSnapshot,
): Promise<boolean> {
  // SAFETY: only the paired scoped archive owner sends this private port's requests.
  const request = message as
    | SqliteArchiveSessionRequest
    | SqliteArchiveMutationRequest
    | { type: "close" };
  if (request.type === "close") {
    return false;
  }
  if (inspect) {
    if (
      request.type !== "archive-operation" ||
      request.operation !== "legacy-worker-prompt-snapshot" ||
      typeof request.sessionId !== "string"
    ) {
      throw new Error("SQLite inspection session only permits transcript inspection");
    }
    port.postMessage({
      type: "legacy-prompt-snapshot",
      sessionId: request.sessionId,
      result: inspect(request.sessionId),
    } satisfies SqliteArchiveSessionResponse);
    return true;
  }
  if (request.type === "cold-mutation") {
    const { runColdMutationWorkerPort } =
      await import("./session-accessor.sqlite-mutation-worker.runtime.js");
    await runColdMutationWorkerPort(request.port, request.data, request.operationId);
    return true;
  }
  if (request.operation === "legacy-worker-prompt-snapshot") {
    throw new Error("Transcript inspection requires an admitted read source");
  }
  let response: SqliteArchiveSessionResponse;
  if (request.operation === "cold-prepare") {
    const { assertSqliteReclamationAuthority } =
      await import("./session-accessor.sqlite-reclamation-commit.js");
    response = {
      type: "cold-prepared",
      results: [
        await prepareColdBatch(request.input, () =>
          assertSqliteReclamationAuthority(request.commitGate, () => undefined),
        ),
      ],
    };
  } else if (request.operation === "materialize") {
    const results: TranscriptArchiveWorkerResult[] = [];
    for await (const result of materializeTranscriptArchiveBatch(request.plans, env)) {
      results.push(result);
    }
    response = { type: "done", results };
  } else if (request.operation === "publish") {
    response = {
      type: "published",
      results: request.plans.map((plan) => publishTranscriptArchiveInWorker(plan, env)),
    };
  } else if (request.operation === "read-page") {
    const { readTranscriptArchivePageInWorker } =
      await import("./session-accessor.sqlite-archive-read.js");
    const results: Array<TranscriptArchivePageResult | undefined> = [];
    for (const plan of request.plans) {
      results.push(await readTranscriptArchivePageInWorker(plan, env));
    }
    response = { type: "page-read", results };
  } else {
    const { readTranscriptArchiveFinalInWorker } =
      await import("./session-accessor.sqlite-archive-read.js");
    const results: TranscriptArchiveReadResult[] = [];
    for (const plan of request.plans) {
      results.push(await readTranscriptArchiveFinalInWorker(plan, env));
    }
    response = { type: "final-read", results };
  }
  port.postMessage(response);
  return !(
    response.type === "published" && response.results.some((result) => result.error !== undefined)
  );
}

async function runArchiveSession(
  port: NonNullable<typeof parentPort>,
  env: NodeJS.ProcessEnv,
  inspect?: (sessionId: string) => LegacyWorkerPromptRepairSnapshot,
): Promise<void> {
  for await (const messages of on(port, "message")) {
    cancelWorkerIdleGc();
    if (!(await runArchiveSessionRequest(port, env, messages.pop(), inspect))) {
      break;
    }
    scheduleWorkerIdleGc();
  }
  port.close();
}

if (process.argv[2] === SQLITE_COLD_PREPARATION_CHILD && process.send) {
  routeLogsToStderr();
  const reply = (message: ColdPreparationReply) =>
    process.send?.(message, (error) => {
      if (error) {
        process.exitCode = 1;
      }
      process.disconnect?.();
    });
  process.once("message", (input: SessionColdBatchInput & { source: SessionColdSource }) => {
    void prepareColdBatch(input).then(
      (result) => reply({ type: "cold-prepared", results: [result] }),
      (error: unknown) => reply({ type: "error", message: toStringifiedError(error).message }),
    );
  });
} else if (isRecord(workerData) && workerData.type === "sqlite-transcript-archive-v2") {
  // SAFETY: The paired archive owner captures this immutable private boot selection.
  const { databaseEngineSelection } = workerData as {
    databaseEngineSelection?: DatabaseEngineSelection;
  };
  if (databaseEngineSelection) {
    installDatabaseEngineSelection(databaseEngineSelection);
  }
  if (!parentPort) {
    throw new Error("SQLite transcript archive worker requires a parent port");
  }
  const workerPort = parentPort;
  const run = async (port: MessagePort) => {
    routeLogsToStderr();
    const operation = workerData.operation;
    if (operation === "canonical-validation-pool") {
      const { serveWorkerTasks } = await import("../../infra/worker-task-server.js");
      const { runReclamationWorkerPort } =
        await import("./session-accessor.sqlite-mutation-worker.runtime.js");
      const taskSequence = { operationId: 0 };
      serveWorkerTasks<SqliteCanonicalValidationTaskResult>(async (value, channel) => {
        // SAFETY: the matching pool owns the typed private task and its transferred port.
        const task = value as SqliteCanonicalValidationWorkerTask;
        try {
          if (!(task?.port instanceof MessagePort) || !channel) {
            throw new Error("Canonical validation task requires its own message port");
          }
          task.port.postMessage(
            {
              type: "ready",
              threadId,
              operationId: taskSequence.operationId,
            } satisfies SqliteCanonicalValidationTaskMessage,
            [],
          );
          const cleanup = await runReclamationWorkerPort(
            task.port,
            task.databaseOptions,
            taskSequence,
          );
          channel.consumeInput();
          return { status: "closed", cleanup };
        } catch (error) {
          return {
            status: "failed",
            error: encodeNativeWorkerFailure(toStringifiedError(error)),
          };
        } finally {
          task?.port?.close();
        }
      });
    } else if (operation === "archive-session") {
      if (Object.hasOwn(workerData, "inspection")) {
        const input: unknown = workerData.inspection;
        if (
          !isRecord(input) ||
          typeof input.location !== "string" ||
          !isRecord(input.admission) ||
          typeof input.admission.identity !== "string" ||
          typeof input.admission.canonicalPath !== "string" ||
          typeof input.sourceStorePath !== "string"
        ) {
          throw new Error("Invalid transcript inspection source");
        }
        const inspection: SqliteArchiveInspectionSource = {
          location: input.location,
          admission: {
            identity: input.admission.identity,
            canonicalPath: input.admission.canonicalPath,
          },
          sourceStorePath: input.sourceStorePath,
        };
        const { openNodeSqliteDatabase } = await import("../../infra/node-sqlite.js");
        const { readLegacyWorkerPromptRepairSnapshot } =
          await import("./session-cold-storage-read.worker.js");
        const { isLegacyWorkerPromptUpdateCandidate, planLegacyWorkerPromptUpdates } =
          await import("./legacy-worker-prompt-updates.js");
        using database = openNodeSqliteDatabase(
          inspection.location,
          { readOnly: true },
          inspection.admission.identity,
        );
        await runArchiveSession(port, {}, (sessionId) =>
          runSqliteReadSnapshotSync(database, () =>
            readLegacyWorkerPromptRepairSnapshot(
              database,
              sessionId,
              inspection.sourceStorePath,
              isLegacyWorkerPromptUpdateCandidate,
              planLegacyWorkerPromptUpdates,
            ),
          ),
        );
      } else {
        // SAFETY: the parent captures the state root before entering the scoped FIFO.
        const data = workerData as { env: NodeJS.ProcessEnv };
        await runArchiveSession(port, data.env);
      }
    } else if (operation === "materialize") {
      // SAFETY: the paired archive owner constructs this private typed boot payload.
      const data = workerData as Extract<
        SqliteArchiveOneShotWorkerData,
        { operation: "materialize" }
      >;
      for await (const result of materializeTranscriptArchiveBatch(data.plans)) {
        port.postMessage(
          { type: "done", results: [result] } satisfies TranscriptArchiveWorkerMessage,
          [],
        );
      }
      port.close();
    } else if (operation === "publish") {
      // SAFETY: the paired archive owner constructs this private typed boot payload.
      const data = workerData as Extract<SqliteArchiveOneShotWorkerData, { operation: "publish" }>;
      const results = data.plans.map((plan) => publishTranscriptArchiveInWorker(plan));
      port.postMessage(
        { type: "published", results } satisfies TranscriptArchivePublishWorkerMessage,
        [],
      );
      port.close();
    } else if (operation === "cold-embed-snapshot") {
      const { openNodeSqliteDatabase, resolveExistingSqliteFileUri } =
        await import("../../infra/node-sqlite.js");
      const { embedSessionColdArchivesInSnapshotInWorker } =
        await import("./session-cold-storage-backup.worker.js");
      // SAFETY: the snapshot owner retains this private file until the worker joins.
      const data = workerData as Extract<
        SqliteArchiveOneShotWorkerData,
        { operation: "cold-embed-snapshot" }
      >;
      {
        using database = openNodeSqliteDatabase(resolveExistingSqliteFileUri(data.snapshotPath));
        await embedSessionColdArchivesInSnapshotInWorker({
          database,
          sourceStorePath: data.sourceStorePath,
        });
      }
      port.postMessage({ type: "done", results: [] }, []);
      port.close();
    } else if (operation === "maintenance-size") {
      const { readSessionTranscriptJsonlBytesInDatabase } =
        await import("./session-accessor.sqlite-maintenance-store.js");
      // SAFETY: the maintenance owner constructs this private worker payload.
      const { input } = workerData as { input: SessionTranscriptMaintenanceSizingInput };
      const opened = withFreshOpenClawAgentDatabaseReadOnly(
        (database) => readSessionTranscriptJsonlBytesInDatabase(database, input.sessionIds),
        input,
      );
      if (!opened.found) {
        throw new Error(
          `Cannot size SQLite session transcripts: ${opened.reason.replaceAll("-", " ")}`,
        );
      }
      port.postMessage({ type: "sized", results: [opened.value] }, []);
      port.close();
    } else if (operation === "reclaim") {
      const { runReclamationWorkerPort } =
        await import("./session-accessor.sqlite-mutation-worker.runtime.js");
      await runReclamationWorkerPort(
        port,
        // SAFETY: the parent creates these cloneable boot options from its typed plan.
        (workerData as { databaseOptions: SqliteSessionReclamationPlan["databaseOptions"] })
          .databaseOptions,
      );
    } else {
      throw new Error("SQLite transcript archive worker requires a supported operation");
    }
  };
  const admissionPort = workerData.databaseAdmissionPort;
  const memorySamples =
    workerData.operation === "canonical-validation-pool"
      ? undefined
      : serveWorkerMemorySamples(workerPort);
  try {
    if (admissionPort instanceof MessagePort) {
      bindSqliteDatabaseAdmissionUpstream(admissionPort);
      try {
        await withSqliteDatabaseAdmissionExchange(
          (admissions, location, create, observedLocation) =>
            exchangeSqliteDatabaseAdmissions(
              admissionPort,
              admissions,
              location,
              create,
              observedLocation,
            ),
          () => run(workerPort),
        );
      } finally {
        admissionPort.close();
      }
    } else {
      await run(workerPort);
    }
  } finally {
    memorySamples?.close();
  }
}
