import path from "node:path";
import { WorkerTaskError } from "@openclaw/worker-runtime";
import { ContextPreparationTimeoutError } from "../../agents/failover/local-preparation-error.js";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { ensureSqliteLibrarySelected } from "../../infra/bun-sqlite-library.js";
import { getDatabaseEngineSelection } from "../../infra/database-engine/context.js";
import { runtimeProcessEntrypoints } from "../../infra/runtime-process-entrypoints.js";
import { resolveRuntimeWorkerUrl } from "../../infra/runtime-worker-url.js";
import { runWithSqliteDatabaseAdmissionTurn } from "../../infra/sqlite-database-admission-turn.js";
import {
  resolveWorkerPoolSize,
  SESSION_TRANSCRIPT_FOREGROUND_WORKERS,
} from "../../infra/worker-pool-sizing.js";
import { WorkerTaskPool } from "../../infra/worker-task-pool.js";
import type {
  OwnedWorkerTaskOptions,
  WorkerTaskOptions,
} from "../../infra/worker-task-pool.types.js";
import type { readSessionTranscriptModelContext } from "./session-accessor.sqlite-model-context.js";
import type { SessionTranscriptRuntimeTarget } from "./session-accessor.types.js";
import type { SessionContextMessagesWorkerInput } from "./session-history-read.types.js";
import { unwrapSessionTranscriptWorkerReply } from "./session-history-worker-errors.js";
import {
  listSqliteTargetCandidatePathsForSessionStorePath,
  resolveUnsuffixedSqliteTargetFromSessionStorePath,
} from "./session-sqlite-target-paths.js";
import { resolveSessionTranscriptReadFence } from "./session-transcript-read-fence.js";
import { SESSION_TRANSCRIPT_WORKER_LIMITS } from "./session-transcript-read-pools.js";
import type {
  SessionEntriesWorkerInput,
  SessionEntriesWorkerUpdate,
  SessionResetRecallWorkerInput,
  SessionModelContextWorkerInput,
  SessionSqliteTargetWorkerInput,
} from "./session-transcript-worker-read.types.js";
import {
  acquireSessionTranscriptReadResource,
  armDatabaseWorkerIdleRetirement,
  clearDatabaseWorkerIdleRetirement,
  pruneHistoryDatabases,
  refreshDatabaseWorkerPressureSubscription,
  registerSessionTranscriptReaderLane,
  type HistoryDatabaseResource,
} from "./session-transcript-worker-resources.js";
import type {
  SessionTranscriptWorkerInput,
  SessionTranscriptWorkerReply,
} from "./session-transcript-worker.types.js";

export function createSessionTranscriptReadPool<Input extends SessionTranscriptWorkerInput>(
  maxWorkers: number,
  sharedCompute = false,
) {
  const lane = registerSessionTranscriptReaderLane(
    "Session transcript read",
    (onRotationComplete) =>
      new WorkerTaskPool<Input, SessionTranscriptWorkerReply<Input["kind"]>>({
        workerUrl: resolveRuntimeWorkerUrl(runtimeProcessEntrypoints.sessionTranscript),
        prepareWorker: () => {
          ensureSqliteLibrarySelected();
          return {
            options: { workerData: { databaseEngineSelection: getDatabaseEngineSelection() } },
          };
        },
        workerOptions: { resourceLimits: SESSION_TRANSCRIPT_WORKER_LIMITS },
        maxWorkers,
        sharedCompute,
        onRotationComplete,
      }),
  );
  return {
    async run(
      input: Input | (() => Input),
      options: WorkerTaskOptions<Input> &
        Pick<OwnedWorkerTaskOptions<Input>, "diagnosticOperation">,
      databases: {
        storePaths: readonly string[];
        admissionPaths: readonly string[];
        families?: readonly string[];
      },
    ) {
      const resources = new Set<HistoryDatabaseResource>();
      clearDatabaseWorkerIdleRetirement(lane);
      lane.pending++;
      refreshDatabaseWorkerPressureSubscription();
      try {
        for (const storePath of databases.storePaths) {
          const resource = acquireSessionTranscriptReadResource(storePath);
          if (!resources.has(resource)) {
            resources.add(resource);
            resource.pending++;
          }
        }
        return await runWithSqliteDatabaseAdmissionTurn(
          databases.admissionPaths,
          () =>
            lane.pool.run(() => {
              if ([...resources].some((resource) => resource.revoked)) {
                throw new WorkerTaskError(
                  "Session transcript database read was revoked",
                  "unavailable",
                );
              }
              const prepared = typeof input === "function" ? input() : input;
              lane.native = true;
              for (const resource of resources) {
                resource.nativeLanes.add(lane);
              }
              return prepared;
            }, options),
          databases.families,
          options.hostTimeout === "owner" ? options.signal : undefined,
        );
      } finally {
        for (const resource of resources) {
          resource.pending--;
        }
        lane.pending--;
        pruneHistoryDatabases();
        armDatabaseWorkerIdleRetirement(lane);
      }
    },
  };
}

const modelContextReads = createSessionTranscriptReadPool<
  | SessionModelContextWorkerInput
  | SessionSqliteTargetWorkerInput
  | SessionContextMessagesWorkerInput
>(SESSION_TRANSCRIPT_FOREGROUND_WORKERS);

const sessionEntries = createSessionTranscriptReadPool<
  SessionEntriesWorkerInput | SessionResetRecallWorkerInput
>(resolveWorkerPoolSize("singleton"), true);

let ownerManagedSessionEntries:
  | ReturnType<typeof createSessionTranscriptReadPool<SessionEntriesWorkerInput>>
  | undefined;

export async function readSessionTranscriptModelContextInWorker(
  target: SessionTranscriptRuntimeTarget,
  admission: SessionModelContextWorkerInput["admission"],
  signal?: AbortSignal,
  through?: SessionModelContextWorkerInput["through"],
  limits?: SessionModelContextWorkerInput["limits"],
  expectedIdentity?: SessionModelContextWorkerInput["expectedIdentity"],
  forkRead?: SessionModelContextWorkerInput["forkRead"],
): Promise<ReturnType<typeof readSessionTranscriptModelContext>> {
  signal?.throwIfAborted();
  const value = unwrapSessionTranscriptWorkerReply(
    await modelContextReads
      .run(
        {
          kind: "model-context",
          target,
          admission,
          through,
          limits,
          expectedIdentity,
          ...(forkRead ? { forkRead } : {}),
        },
        { diagnosticOperation: "model-context", timeoutMs: 180_000, signal },
        {
          storePaths: [target.storePath],
          admissionPaths: [
            resolveUnsuffixedSqliteTargetFromSessionStorePath(target.storePath).path,
          ],
        },
      )
      .catch((error: unknown) => {
        if (error instanceof WorkerTaskError && error.code === "timeout") {
          throw new ContextPreparationTimeoutError(error);
        }
        throw error;
      }),
  );
  if (!("events" in value)) {
    throw new Error("Session context worker returned a database target instead of context");
  }
  return value;
}

export async function resolveSessionSqliteTargetInWorker(
  input: Omit<SessionSqliteTargetWorkerInput, "kind">,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const target = resolveUnsuffixedSqliteTargetFromSessionStorePath(input.storePath);
  const value = unwrapSessionTranscriptWorkerReply(
    await modelContextReads.run(
      { kind: "sqlite-target", ...input },
      {
        diagnosticOperation: "sqlite-target",
        inputBytes: JSON.stringify(input).length * 2,
        timeoutMs: 60_000,
        signal,
      },
      {
        storePaths: [input.storePath],
        admissionPaths: listSqliteTargetCandidatePathsForSessionStorePath(input.storePath),
        families: target.agentId || target.shared ? [] : [path.dirname(target.path)],
      },
    ),
  );
  if (!("target" in value)) {
    throw new Error("Session context worker returned context instead of a database target");
  }
  return value.target;
}

export async function readSessionTranscriptContextMessagesInWorker(
  target: SessionTranscriptRuntimeTarget,
  admission: SessionContextMessagesWorkerInput["admission"],
  signal?: AbortSignal,
  expectedIdentity?: SessionContextMessagesWorkerInput["expectedIdentity"],
  seed?: SessionContextMessagesWorkerInput["seed"],
) {
  signal?.throwIfAborted();
  const value = unwrapSessionTranscriptWorkerReply(
    await modelContextReads.run(
      { kind: "context-messages", target, admission, expectedIdentity, seed },
      { diagnosticOperation: "context-messages", timeoutMs: 60_000, signal },
      {
        storePaths: [target.storePath],
        admissionPaths: [resolveUnsuffixedSqliteTargetFromSessionStorePath(target.storePath).path],
      },
    ),
  );
  if (!("messages" in value)) {
    throw new Error("Session context worker returned a different context operation");
  }
  return value;
}

type SessionEntriesStreamResult = Extract<SessionEntriesWorkerUpdate, { value: unknown }>["value"];

export async function streamSessionEntriesInWorker(
  entries: SessionEntriesWorkerInput["entries"],
  deliver: (index: number, update: SessionEntriesWorkerUpdate) => Promise<void>,
  signal?: AbortSignal,
  lifetime?: "owner",
): Promise<SessionEntriesStreamResult[]> {
  signal?.throwIfAborted();
  const results: SessionEntriesStreamResult[] = [];
  let received = 0;
  const ownerManaged = lifetime === "owner" && signal !== undefined;
  const pool = ownerManaged
    ? (ownerManagedSessionEntries ??= createSessionTranscriptReadPool<SessionEntriesWorkerInput>(
        resolveWorkerPoolSize("singleton"),
      ))
    : sessionEntries;
  const deliverCurrent = ownerManaged
    ? (index: number, update: SessionEntriesWorkerUpdate, deliverySignal?: AbortSignal) =>
        racePromiseWithAbortSignal(() => deliver(index, update), deliverySignal)
    : deliver;
  const admitted = entries.map((entry) => {
    const receipt = resolveSessionTranscriptReadFence(entry.options);
    return { ...entry, ...(receipt ? { admission: { ...receipt } } : {}) };
  });
  const result = unwrapSessionTranscriptWorkerReply<"session-entries" | "session-reset-recall">(
    await pool.run(
      () => {
        signal?.throwIfAborted();
        return { kind: "session-entries", entries: admitted };
      },
      {
        diagnosticOperation: "session-entries",
        inputBytes: JSON.stringify(entries).length * 2,
        ...(ownerManaged ? { signal, hostTimeout: "owner" as const } : {}),
        onRequest: async (progress, context) => {
          signal?.throwIfAborted();
          // SAFETY: The paired worker delivers one entry's updates in order, then its summary.
          const update = progress as {
            kind: "session-entries";
            index: number;
          } & SessionEntriesWorkerUpdate;
          if (
            update.kind !== "session-entries" ||
            !Number.isInteger(update.index) ||
            update.index < 0 ||
            update.index >= entries.length ||
            update.index in results
          ) {
            throw new Error("Invalid session export delivery");
          }
          if ("value" in update) {
            results[update.index] = update.value;
            received++;
            await deliverCurrent(update.index, { value: update.value }, context.signal);
          } else {
            await deliverCurrent(
              update.index,
              "page" in update
                ? { page: update.page }
                : { reset: true, ...(update.resetMessages ? { resetMessages: true } : {}) },
              context.signal,
            );
          }
          signal?.throwIfAborted();
          return { input: undefined, timeoutMs: 60_000 };
        },
      },
      {
        storePaths: entries.map(({ options }) => options.storePath),
        admissionPaths: [
          ...new Set(
            entries.map(
              ({ options }) =>
                resolveUnsuffixedSqliteTargetFromSessionStorePath(options.storePath).path,
            ),
          ),
        ],
      },
    ),
  );
  if (!("entries" in result)) {
    throw new Error("Session transcript worker returned reset metadata instead of exports");
  }
  if (received !== entries.length) {
    throw new Error("Session transcript worker returned an incomplete export batch");
  }
  return results;
}

export async function readSessionResetRecallCutoffInWorker(
  scope: SessionResetRecallWorkerInput["scope"],
) {
  const receipt = resolveSessionTranscriptReadFence(scope);
  const result = unwrapSessionTranscriptWorkerReply<"session-entries" | "session-reset-recall">(
    await sessionEntries.run(
      {
        kind: "session-reset-recall",
        scope,
        ...(receipt ? { admission: { ...receipt } } : {}),
      },
      {
        diagnosticOperation: "session-reset-recall",
        inputBytes: JSON.stringify(scope).length * 2,
      },
      {
        storePaths: [scope.storePath],
        admissionPaths: [resolveUnsuffixedSqliteTargetFromSessionStorePath(scope.storePath).path],
      },
    ),
  );
  if (!("cutoff" in result)) {
    throw new Error("Session transcript worker returned an export instead of reset metadata");
  }
  return result.cutoff;
}
