import { channel } from "node:diagnostics_channel";
import { addAbortListener } from "node:events";
import { stat } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { isMainThread, threadId } from "node:worker_threads";
import { resolveAgentIdFromSqliteDatabasePath } from "../config/sessions/session-sqlite-target-paths.js";
import { captureSqliteWorkerClosePolicy } from "../infra/bun-sqlite-library.js";
import { getDatabaseEngineInput } from "../infra/database-engine/context.js";
import { runWithSqliteDatabaseAdmissionTurn } from "../infra/sqlite-database-admission-turn.js";
import {
  canShareSqliteDatabaseAdmissions,
  getSqliteDatabaseAdmissionIdentityForPath,
  hasSqliteDatabaseSchemaAdmissionForIdentity,
  getSqliteDatabaseAdmissionSourceForPath,
  prepareSqliteDatabaseAdmissionAsync,
  retainSqliteDatabaseAdmissionForPath,
} from "../infra/sqlite-database-admission.js";
import {
  assertExistingDatabaseIdentity,
  assertDatabaseFileIdentity,
  assertDatabasePathIdentityAsync,
  readDatabasePathIdentity,
  readDatabasePathIdentitySync,
  resolveDatabasePathKeyAsync,
  type DatabasePathIdentity,
} from "../infra/sqlite-worker-identity.js";
import { resolveWorkerComputeLimit } from "../infra/worker-pool-sizing.js";
import {
  withSqliteWorkerReservationObservation,
  type SqliteWorkerReservationObservation,
} from "../infra/worker-request-diagnostics.js";
import { getChildLogger } from "../logging/logger.js";
import { createDeferredCore } from "../shared/deferred.js";
import { fnv1aUtf16 } from "../shared/fnv1a.js";
import { runStoreWriterAcquisitions } from "../shared/store-writer-acquisitions.js";
import {
  captureStoreWriterOwnership,
  isActiveStoreWriter,
  runQueuedStoreWrite,
  waitForStoreWriterDrain,
} from "../shared/store-writer-queue.js";
import { shortenHomePath } from "../utils.js";
import type { OpenClawAgentDatabaseOptions } from "./openclaw-agent-db-contract.js";
import { resolveOpenClawAgentSqlitePath } from "./openclaw-agent-db.paths.js";
import {
  agentDatabaseWriteAdmissionState as admission,
  type AgentDatabaseWriteTiming,
  postgresWriterIndices,
} from "./openclaw-agent-write-admission-state.js";

type ReservationTiming = AgentDatabaseWriteTiming & {
  groupMember?: unknown;
  blockingOperation?: string;
  blockingCaller?: string;
  blockingWorker?: SqliteWorkerReservationObservation;
};

const MAX_BACKGROUND_DEFERRAL_MS = 5_000;

export type AgentBackgroundWriteBudget = { deferredMs: number };

function acquireAgentDatabaseWriter<T, Prepared>(
  prepared: Prepared | undefined,
  prepare: () => Promise<Prepared>,
  reserve: (prepared: Prepared) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const predecessor = admission.acquisition;
  if (prepared !== undefined && !predecessor) {
    signal?.throwIfAborted();
    return reserve(prepared);
  }
  const acquired = createDeferredCore();
  admission.acquisition = acquired.promise;
  const pending = (async () => {
    try {
      if (predecessor) {
        await predecessor;
      }
      signal?.throwIfAborted();
      const selected = prepared ?? (await prepare());
      return { operation: reserve(selected) };
    } finally {
      if (admission.acquisition === acquired.promise) {
        delete admission.acquisition;
      }
      acquired.resolve();
    }
  })();
  return pending.then(({ operation }) => operation);
}

function checkWriterContention() {
  const { waiting, available, stalls } = admission;
  if (
    admission.checkingLocks ||
    !available.length ||
    admission.runningSessions !== 2 ||
    !waiting.some((entry) => entry.required === undefined)
  ) {
    return;
  }
  const pair = [...stalls.entries()];
  if (pair.length !== 2) {
    return;
  }
  const [left, a] = pair[0]!;
  const [right, b] = pair[1]!;
  const first = a();
  const second = b();
  if (!first || !second || first === second) {
    return;
  }
  const live = () =>
    stalls.get(left) === a && stalls.get(right) === b && a() === first && b() === second;
  const connection = getDatabaseEngineInput("agent")?.connection;
  if (!connection) {
    return;
  }
  admission.checkingLocks = true;
  void (async () => {
    try {
      const { confirmTransactionWaits } =
        await import("../infra/postgres-sync/transaction-waits.js");
      if (!live() || !(await confirmTransactionWaits(connection, first, second))) {
        return;
      }
      const next = waiting.findIndex((entry) => entry.required === undefined);
      if (next >= 0 && available.length && admission.runningSessions === 2 && live()) {
        waiting.splice(next, 1)[0]!.grant(available.shift()!);
      }
    } finally {
      admission.checkingLocks = false;
      if (!live()) {
        checkWriterContention();
      }
    }
  })().catch(() => {});
}

async function withAvailableWriter<T>(
  storePath: string,
  run: () => T | Promise<T>,
  signal?: AbortSignal,
  selection?: PostgresWriterSelection,
  chatKey?: string,
  sessionOperation = false,
): Promise<T> {
  signal?.throwIfAborted();
  const { writer } = admission;
  const required = typeof selection === "number" ? selection : undefined;
  if (required !== undefined && !postgresWriterIndices.some((index) => index === required)) {
    throw new Error("Unknown PostgreSQL writer");
  }
  const held = writer.getStore();
  if (held?.active) {
    if (required !== undefined && held.index !== required) {
      throw new Error("Nested PostgreSQL read requires a different writer");
    }
    return run();
  }
  const shared = captureSqliteWorkerClosePolicy();
  const { available, waiting } = shared
    ? admission
    : (admission.queues.get(storePath)!.postgresWriters ??= {
        available: [...postgresWriterIndices],
        waiting: [],
      });
  const small = shared && resolveWorkerComputeLimit() === 1;
  const controlled = small && sessionOperation;
  const preferred =
    (typeof selection === "function" ? selection() : undefined) ??
    (!small && chatKey ? fnv1aUtf16(chatKey) % postgresWriterIndices.length : undefined);
  const saturated = () => admission.runningSessions >= 2;
  function claim(index: number) {
    if (controlled) {
      admission.runningSessions++;
    }
    return index;
  }
  const position =
    required !== undefined
      ? available.indexOf(required)
      : small && saturated()
        ? -1
        : preferred === undefined
          ? 0
          : Math.max(0, available.indexOf(preferred));
  const index =
    position >= 0 && position < available.length
      ? claim(available.splice(position, 1)[0]!)
      : await new Promise<number>((resolve, reject) => {
          const entry = {
            required,
            grant(value: number) {
              listener?.[Symbol.dispose]();
              resolve(claim(value));
            },
          };
          const listener =
            signal &&
            addAbortListener(signal, () => {
              const at = waiting.indexOf(entry);
              if (at !== -1) {
                waiting.splice(at, 1);
                reject(
                  signal.reason instanceof Error
                    ? signal.reason
                    : new Error("PostgreSQL writer wait aborted", { cause: signal.reason }),
                );
              }
            });
          waiting.push(entry);
          if (small) {
            checkWriterContention();
          }
        });
  const ownsWriter = captureStoreWriterOwnership();
  let active = true;
  const reservation = {
    onPostgresWait: controlled
      ? (pending: () => number | undefined) => {
          const pid = pending();
          if (!active || !pid) {
            return;
          }
          // Repeated notices for the same pending query must not invalidate an in-flight check.
          if (admission.stalls.get(index)?.() !== pid) {
            admission.stalls.set(index, pending);
          }
          checkWriterContention();
        }
      : undefined,
    index,
    get active() {
      return active && ownsWriter();
    },
  };
  try {
    signal?.throwIfAborted();
    return await writer.run(reservation, run);
  } finally {
    active = false;
    if (controlled) {
      admission.runningSessions--;
      admission.stalls.delete(index);
    }
    const next = waiting.findIndex((entry) =>
      entry.required === undefined ? !small || !saturated() : entry.required === index,
    );
    if (next >= 0) {
      waiting.splice(next, 1)[0]!.grant(index);
    } else {
      available.unshift(index);
      if (small) {
        checkWriterContention();
      }
    }
  }
}

export type PostgresWriterSelection = number | (() => number | undefined);

type AdmissionScope =
  | "store"
  | {
      chatKeys: readonly string[];
      postgresWriter?: PostgresWriterSelection;
    }
  | { resource: "preparation" | "usage-cache" };
type ScopedDatabase = OpenClawAgentDatabaseOptions & {
  admissionScope?: AdmissionScope;
  sessionOperation?: boolean;
};

function admissionKeys(scope: AdmissionScope = "store") {
  if (scope === "store" || !getDatabaseEngineInput("agent")) {
    return undefined;
  }
  if ("resource" in scope) {
    return ["resource:" + scope.resource];
  }
  const keys = scope.chatKeys.map((key) => key.trim().toLowerCase());
  return keys.length && keys.every(Boolean) ? keys.map((key) => "session:" + key) : undefined;
}

function currentHolder(storePath: string, keys?: readonly string[]) {
  const holders = admission.queues.get(storePath)?.holders;
  return holders?.findLast(
    (holder) => !keys || !holder.keys || holder.keys.some((key) => keys.includes(key)),
  )?.timing;
}

export function hasActiveOpenClawAgentWriteReservation(
  options: OpenClawAgentDatabaseOptions,
): boolean {
  const pathname = resolveOpenClawAgentSqlitePath(options);
  const canonicalPath = getSqliteDatabaseAdmissionSourceForPath(pathname)?.canonicalPath;
  return (
    admission.acquisition !== undefined ||
    admission.queues.has(pathname) ||
    (canonicalPath !== undefined && admission.queues.has(canonicalPath))
  );
}

export function holdsOpenClawAgentWriteAdmission(options: OpenClawAgentDatabaseOptions): boolean {
  const pathname = resolveOpenClawAgentSqlitePath(options);
  const canonicalPath = getSqliteDatabaseAdmissionSourceForPath(pathname)?.canonicalPath;
  return [pathname, canonicalPath].some(
    (storePath) => storePath !== undefined && isActiveStoreWriter(admission.queues, storePath),
  );
}

function observeBlockingWriter(storePath: string, observed: ReservationTiming): void {
  const holder = currentHolder(storePath);
  if (!holder || observed.holderAtEnqueue) {
    return;
  }
  observed.blockingOperation = holder?.operation;
  observed.blockingCaller = holder?.caller;
  observed.blockingWorker = holder?.worker;
  if (holder?.startedAt !== undefined) {
    const active = holder.worker?.active;
    observed.holderAtEnqueue = {
      operation:
        active?.requestClass ??
        holder.operationLabel ??
        holder.caller ??
        holder.operation ??
        "unlabeled",
      threadId: active ? active.threadId : threadId,
      heldMs: Math.max(0, Math.round(performance.now() - (active?.startedAt ?? holder.startedAt))),
    };
  }
}

const reservationDiagnostics = channel("openclaw.agent-database.reservation");
type WorkerReservationCaller = "session-reclamation.close";
type DirectReservationCaller =
  | "session-manager.write"
  | "session-manager.note"
  | "session-actor.command"
  | "session-turn.group"
  | "history.model-context"
  | "history.hydration";

function observeWriteAdmission<T>(
  operation: "direct" | "worker" | "ordered-read",
  pathname: string,
  timing: AgentDatabaseWriteTiming | undefined,
  run: (timing: ReservationTiming) => Promise<T>,
  caller?: DirectReservationCaller | WorkerReservationCaller,
  worker?: SqliteWorkerReservationObservation,
): Promise<T> {
  const observed: ReservationTiming = timing ?? {};
  observed.operation ??= operation;
  observed.caller ??= caller;
  observed.worker ??= worker;
  if (timing) {
    return run(observed);
  }
  const enqueuedAt = performance.now();
  const report = (outcome: "ok" | "error") => {
    if (
      observed.reentrant !== false ||
      observed.startedAt === undefined ||
      observed.finishedAt === undefined ||
      (observed.finishedAt - enqueuedAt < 1_000 && !reservationDiagnostics.hasSubscribers)
    ) {
      return;
    }
    const completedAt = performance.now();
    const fields = {
      operation,
      ...(caller ? { caller } : {}),
      ...(worker
        ? {
            workerOperations: [...worker.operations],
            ...(worker.transactionCount !== undefined
              ? { transactionCount: worker.transactionCount }
              : {}),
          }
        : {}),
      ...(observed.holderAtEnqueue ? { holderAtEnqueue: observed.holderAtEnqueue } : {}),
      ...(observed.blockingOperation ? { blockingOperation: observed.blockingOperation } : {}),
      ...(observed.blockingCaller ? { blockingCaller: observed.blockingCaller } : {}),
      ...(observed.blockingWorker
        ? { blockingWorkerOperations: [...observed.blockingWorker.operations] }
        : {}),
      outcome,
      pid: process.pid,
      threadId,
      isMainThread,
      reentrant: false,
      elapsedMs: Math.round(completedAt - enqueuedAt),
      queueWaitMs: Math.round(observed.startedAt - enqueuedAt),
      writerExecutionMs: Math.round(observed.finishedAt - observed.startedAt),
      completionDelayMs: Math.round(completedAt - observed.finishedAt),
      // Never the full path: the file name stands in outside the standard agent layout.
      database: resolveAgentIdFromSqliteDatabasePath(pathname) ?? path.basename(pathname),
    };
    if (reservationDiagnostics.hasSubscribers) {
      reservationDiagnostics.publish(fields);
    }
    if (observed.finishedAt - enqueuedAt < 1_000) {
      return;
    }
    try {
      getChildLogger({ subsystem: "session-sqlite" }).warn(
        fields,
        "slow agent database reservation",
      );
    } catch {}
  };
  return run(observed).then(
    (value) => {
      report("ok");
      return value;
    },
    (error: unknown) => {
      report("error");
      throw error;
    },
  );
}

export function runOpenClawAgentWriteAdmission<T>(
  options: ScopedDatabase & { resolveChatKeys?: () => Promise<readonly string[]> },
  run: (identity: DatabasePathIdentity, assertCurrent: () => void) => Promise<T> | T,
  reentrant = false,
  timing?: AgentDatabaseWriteTiming,
  signal?: AbortSignal,
  caller?: DirectReservationCaller,
  concurrentBoardReads?: "transcript-only",
): Promise<T> {
  return runAgentDatabasePathWriteAdmission(
    resolveOpenClawAgentSqlitePath(options),
    run,
    reentrant,
    timing,
    signal,
    caller,
    concurrentBoardReads,
    false,
    undefined,
    admissionKeys(options.admissionScope),
    undefined,
    options.resolveChatKeys,
  );
}

function* readFollowingGroupMembers<Member>(canonicalPath: string): Generator<Member> {
  for (const { timing } of admission.queues.get(canonicalPath)?.pending ?? []) {
    const queued: ReservationTiming | undefined = timing;
    if (!queued?.groupMember) {
      return;
    }
    // SAFETY: Only grouped writes set a member, and one database groups one member type.
    yield queued.groupMember as Member;
  }
}

export function runOpenClawAgentGroupedWrite<Member, T>(
  options: OpenClawAgentDatabaseOptions,
  member: Member,
  run: (following: Iterable<Member>) => Promise<T>,
): Promise<T> {
  const pathname = resolveOpenClawAgentSqlitePath(options);
  return observeWriteAdmission(
    "direct",
    pathname,
    undefined,
    (observed) => {
      observed.groupMember = member;
      return runAgentDatabasePathWriteAdmission(
        pathname,
        ({ canonicalPath }) => run(readFollowingGroupMembers<Member>(canonicalPath)),
        false,
        observed,
      );
    },
    "session-turn.group",
  );
}

export function runOpenClawAgentPreparedWriteAdmission<
  Source extends { options: OpenClawAgentDatabaseOptions; identity: DatabasePathIdentity },
  T,
>(
  prepare: () => Promise<Source>,
  run: (
    source: Source,
    identity: DatabasePathIdentity,
    assertCurrent: () => void,
  ) => Promise<T> | T,
  reentrant = false,
  request?: {
    signal?: AbortSignal;
    caller?: DirectReservationCaller;
    admissionScope?: AdmissionScope;
  },
): Promise<T> {
  return acquireAgentDatabaseWriter(
    undefined,
    prepare,
    (source) =>
      runAgentDatabasePathWriteAdmission(
        resolveOpenClawAgentSqlitePath(source.options),
        (identity, assertCurrent) => run(source, identity, assertCurrent),
        reentrant,
        undefined,
        request?.signal,
        request?.caller,
        undefined,
        true,
        source.identity,
        admissionKeys(request?.admissionScope),
        request?.caller === "history.hydration" || request?.caller === "history.model-context"
          ? "history"
          : undefined,
      ),
    request?.signal,
  );
}

export function runOpenClawAgentPathWriteAdmission<T>(
  pathname: string,
  run: (identity: DatabasePathIdentity, assertCurrent: () => void) => Promise<T> | T,
  reentrant = false,
  timing?: AgentDatabaseWriteTiming,
  signal?: AbortSignal,
  caller?: DirectReservationCaller,
  concurrentBoardReads?: "transcript-only",
  admissionScope?: AdmissionScope,
): Promise<T> {
  return runAgentDatabasePathWriteAdmission(
    pathname,
    run,
    reentrant,
    timing,
    signal,
    caller,
    concurrentBoardReads,
    false,
    undefined,
    admissionKeys(admissionScope),
  );
}

async function runAgentDatabasePathWriteAdmission<T>(
  pathname: string,
  run: (identity: DatabasePathIdentity, assertCurrent: () => void) => Promise<T> | T,
  reentrant = false,
  timing?: AgentDatabaseWriteTiming,
  signal?: AbortSignal,
  caller?: DirectReservationCaller,
  concurrentBoardReads?: "transcript-only",
  worker: boolean | "session" = false,
  preparedIdentity?: DatabasePathIdentity,
  keys?: string[],
  readWriter?: PostgresWriterSelection | "history",
  resolveChatKeys?: () => Promise<readonly string[]>,
): Promise<T> {
  let queueKeys = keys ?? (concurrentBoardReads ? ["transcript"] : undefined);
  const sharedWorker = worker && canShareSqliteDatabaseAdmissions();
  const admitted = getSqliteDatabaseAdmissionIdentityForPath(pathname);
  let retained =
    canShareSqliteDatabaseAdmissions() &&
    admitted &&
    hasSqliteDatabaseSchemaAdmissionForIdentity(admitted)
      ? retainSqliteDatabaseAdmissionForPath(pathname)
      : undefined;
  const reserve = (identity: DatabasePathIdentity, observed: ReservationTiming) => {
    const storePath = identity.canonicalPath;
    let currentIdentity = identity;
    const assertCurrent = () => {
      signal?.throwIfAborted();
      if (retained) {
        if (!retained.isCurrent()) {
          throw new Error("Agent database target changed before write admission");
        }
      } else if (!sharedWorker && identity.key.startsWith("file:")) {
        try {
          assertExistingDatabaseIdentity(pathname, identity.key, identity.birthtime);
        } catch (cause) {
          throw new Error("Agent database target changed before write admission", { cause });
        }
      } else if (
        !sharedWorker &&
        readDatabasePathIdentitySync(pathname).canonicalPath !== storePath
      ) {
        throw new Error("Agent database target changed before write admission");
      }
    };
    observeBlockingWriter(storePath, observed);
    return runWithSqliteDatabaseAdmissionTurn(
      [pathname],
      () =>
        runQueuedStoreWrite({
          queues: admission.queues,
          storePath,
          label: "agent database write admission",
          keys: queueKeys,
          resolveKeys:
            resolveChatKeys &&
            (async () => {
              const checkLookup = async () => {
                signal?.throwIfAborted();
                if (retained) {
                  assertCurrent();
                } else {
                  await assertDatabasePathIdentityAsync(pathname, identity);
                }
              };
              await checkLookup();
              const resolved = await resolveChatKeys();
              await checkLookup();
              queueKeys = admissionKeys({ chatKeys: resolved });
              return queueKeys;
            }),
          reentrant: reentrant && !currentHolder(storePath, keys)?.worker,
          fn: async () => {
            const queue = admission.queues.get(storePath)!;
            const holders = (queue.holders ??= []);
            const holder = { timing: observed, keys: queueKeys };
            holders.push(holder);
            try {
              const dispatch = async () => {
                if (worker && !retained) {
                  if (identity.key.startsWith("file:")) {
                    try {
                      assertDatabaseFileIdentity(await stat(pathname, { bigint: true }), identity);
                    } catch (cause) {
                      throw new Error("Agent database target changed before write admission", {
                        cause,
                      });
                    }
                  } else {
                    currentIdentity = await readDatabasePathIdentity(pathname);
                    if (currentIdentity.canonicalPath !== storePath) {
                      throw new Error("Agent database target changed before write admission");
                    }
                  }
                  if (sharedWorker) {
                    const prepared = await prepareSqliteDatabaseAdmissionAsync({
                      location: pathname,
                      identity: currentIdentity,
                      expectedIdentity: identity.key.startsWith("file:") ? identity : undefined,
                      assertCurrent: () => signal?.throwIfAborted(),
                    });
                    if (!prepared || prepared.canonicalPath !== storePath) {
                      throw new Error("Agent database target changed before write admission");
                    }
                    currentIdentity = prepared;
                    if (prepared.key.startsWith("file:")) {
                      const source = getSqliteDatabaseAdmissionSourceForPath(pathname);
                      if (
                        !source ||
                        source.identity.key !== prepared.key ||
                        source.identity.birthtime !== prepared.birthtime
                      ) {
                        throw new Error("Agent database target changed before write admission");
                      }
                      retained = retainSqliteDatabaseAdmissionForPath(pathname);
                    }
                  }
                }
                signal?.throwIfAborted();
                if (!worker || retained) {
                  assertCurrent();
                }
                return run(currentIdentity, assertCurrent);
              };
              return readWriter !== "history" &&
                ((worker && getDatabaseEngineInput("agent")) ||
                  (observed.operation === "ordered-read" && (keys || readWriter !== undefined)))
                ? await withAvailableWriter(
                    storePath,
                    dispatch,
                    signal,
                    readWriter,
                    keys?.[0]?.startsWith("session:") ? keys[0] : undefined,
                    worker === "session",
                  )
                : await dispatch();
            } finally {
              if (holders.at(-1) === holder) {
                holders.pop();
              } else {
                holders.splice(holders.indexOf(holder), 1);
              }
            }
          },
          timing: observed,
          signal,
        }),
      [],
      signal,
      retained ? undefined : { readIdentities: new Map([[pathname, identity]]) },
    );
  };
  try {
    if (
      preparedIdentity?.key.startsWith("file:") &&
      retained &&
      (retained.identity.key !== preparedIdentity.key ||
        retained.identity.birthtime !== preparedIdentity.birthtime)
    ) {
      throw new Error("Agent database target changed before write admission");
    }
    return await observeWriteAdmission(
      "direct",
      pathname,
      timing,
      (observed) => {
        observeBlockingWriter(pathname, observed);
        const reentrantIdentity =
          reentrant &&
          retained &&
          !currentHolder(retained.identity.canonicalPath, keys)?.worker &&
          isActiveStoreWriter(
            admission.queues,
            retained.identity.canonicalPath,
            queueKeys ? new Set(queueKeys) : undefined,
          )
            ? retained.identity
            : undefined;
        const capturedIdentity = preparedIdentity ?? reentrantIdentity;
        return capturedIdentity
          ? reserve(retained?.identity ?? capturedIdentity, observed)
          : acquireAgentDatabaseWriter(
              retained?.identity,
              () => readDatabasePathIdentity(pathname),
              (identity) => reserve(identity, observed),
              signal,
            );
      },
      caller,
    );
  } finally {
    retained?.release();
  }
}

export async function runOpenClawAgentWorkerWrite<T>(
  options: ScopedDatabase,
  run: () => Promise<T>,
  timing?: AgentDatabaseWriteTiming,
  signal?: AbortSignal,
  priority?: "background" | AgentBackgroundWriteBudget,
  caller?: WorkerReservationCaller,
  concurrentBoardReads?: "transcript-only",
): Promise<T> {
  const keys = admissionKeys(options.admissionScope);
  const budget = priority === "background" ? { deferredMs: 0 } : priority;
  if (budget && budget.deferredMs < MAX_BACKGROUND_DEFERRAL_MS) {
    const storePath = await resolveDatabasePathKeyAsync(resolveOpenClawAgentSqlitePath(options));
    let queue = admission.queues.get(storePath);
    while (queue?.drainPromise) {
      const remaining = MAX_BACKGROUND_DEFERRAL_MS - budget.deferredMs;
      if (
        remaining <= 0 ||
        (!currentHolder(storePath, keys)?.worker &&
          isActiveStoreWriter(admission.queues, storePath, keys ? new Set(keys) : undefined))
      ) {
        break;
      }
      const waitingAt = performance.now();
      try {
        await waitForStoreWriterDrain(queue, Math.ceil(remaining), signal);
      } finally {
        const deferredMs = performance.now() - waitingAt;
        budget.deferredMs += deferredMs;
        if (timing) {
          timing.backgroundDeferralMs = (timing.backgroundDeferralMs ?? 0) + deferredMs;
        }
      }
      queue = admission.queues.get(storePath);
    }
  }
  const worker: SqliteWorkerReservationObservation = { operations: new Set() };
  const pathname = resolveOpenClawAgentSqlitePath(options);
  return observeWriteAdmission(
    "worker",
    pathname,
    timing,
    (observed) =>
      runAgentDatabasePathWriteAdmission(
        pathname,
        () => withSqliteWorkerReservationObservation(worker, run),
        true,
        observed,
        signal,
        undefined,
        concurrentBoardReads,
        options.sessionOperation ? "session" : true,
        undefined,
        keys,
        options.admissionScope &&
          options.admissionScope !== "store" &&
          "chatKeys" in options.admissionScope
          ? options.admissionScope.postgresWriter
          : undefined,
      ),
    caller,
    worker,
  );
}

export function runOpenClawAgentBoardReadAdmission<T>(
  options: OpenClawAgentDatabaseOptions & { sessionKey?: string },
  run: () => Promise<T>,
  snapshotOnly = false,
): Promise<T> {
  if (snapshotOnly) {
    return run();
  }
  const pathname = resolveOpenClawAgentSqlitePath(options);
  const chatKeys = options.sessionKey
    ? admissionKeys({ chatKeys: [options.sessionKey] })
    : undefined;
  return acquireAgentDatabaseWriter(
    undefined,
    () => readDatabasePathIdentity(pathname),
    (identity) =>
      runWithSqliteDatabaseAdmissionTurn(
        [pathname],
        () =>
          runQueuedStoreWrite({
            queues: admission.queues,
            storePath: identity.canonicalPath,
            label: "agent database board read admission",
            keys: getDatabaseEngineInput("agent") ? chatKeys : ["board"],
            reentrant: !currentHolder(identity.canonicalPath, chatKeys)?.worker,
            fn: run,
          }),
        [],
        undefined,
        hasSqliteDatabaseSchemaAdmissionForIdentity(identity)
          ? undefined
          : { readIdentities: new Map([[pathname, identity]]) },
      ),
  );
}

export async function runOpenClawAgentWriteAdmissions<T>(
  options: readonly (OpenClawAgentDatabaseOptions & { readIdentity?: DatabasePathIdentity })[],
  run: () => Promise<T> | T,
  signal?: AbortSignal,
  chatKeys?: readonly string[],
  readWriter?: number | "history",
): Promise<T> {
  signal?.throwIfAborted();
  const keys = options.length === 1 && chatKeys ? admissionKeys({ chatKeys }) : undefined;
  const requested = new Map(
    options.map((option) => [resolveOpenClawAgentSqlitePath(option), option]),
  );
  const inherited = [...admission.queues.keys()].filter((pathname) =>
    isActiveStoreWriter(
      admission.queues,
      pathname,
      requested.has(pathname) ? keys && new Set(keys) : new Set(),
    ),
  );
  const identities = new Map<string, DatabasePathIdentity>();
  const missing: string[] = [];
  for (const pathname of new Set([...requested.keys(), ...inherited])) {
    const prepared = requested.get(pathname)?.readIdentity;
    if (prepared && prepared.canonicalPath !== pathname) {
      throw new Error("Prepared session read lost its physical FIFO target");
    }
    const admitted = prepared ? undefined : getSqliteDatabaseAdmissionIdentityForPath(pathname);
    const retained =
      canShareSqliteDatabaseAdmissions() &&
      admitted &&
      hasSqliteDatabaseSchemaAdmissionForIdentity(admitted)
        ? retainSqliteDatabaseAdmissionForPath(pathname)
        : undefined;
    const identity = prepared ?? retained?.identity;
    retained?.release();
    if (identity) {
      identities.set(pathname, identity);
    } else {
      missing.push(pathname);
    }
  }
  const reserve = (captured: ReadonlyMap<string, DatabasePathIdentity>): Promise<T> => {
    let selected = requested;
    if (selected.size > 1 || inherited.length > 0) {
      const physicalKey = (pathname: string) => {
        const identity = captured.get(pathname)!;
        return `${identity.key}:${identity.birthtime ?? ""}`;
      };
      const representatives = new Map(
        inherited.map((pathname) => [physicalKey(pathname), pathname]),
      );
      const physical = new Map<
        string,
        OpenClawAgentDatabaseOptions & { readIdentity?: DatabasePathIdentity }
      >();
      for (const [pathname, option] of selected) {
        const identity = physicalKey(pathname);
        const representative = representatives.get(identity) ?? pathname;
        representatives.set(identity, representative);
        if (option.readIdentity && representative !== pathname) {
          throw new Error("Prepared session read lost its physical FIFO target");
        }
        if (!physical.get(representative)?.readIdentity) {
          physical.set(representative, { ...option, path: representative });
        }
      }
      selected = physical;
    }
    const paths = [...selected.keys()].toSorted();
    const conflicting = paths.find(
      (pathname) =>
        inherited.includes(pathname) &&
        (paths.length !== 1 || currentHolder(pathname, keys)?.worker),
    );
    if (conflicting !== undefined) {
      const holder = currentHolder(conflicting, keys);
      const database = shortenHomePath(conflicting);
      const facts = {
        database: database.length > 160 ? `...${database.slice(-157)}` : database,
        operation: holder?.operation ?? "unknown",
        ...(holder?.caller ? { caller: holder.caller } : {}),
        ...(holder?.worker ? { workerOperations: [...holder.worker.operations] } : {}),
        threadId,
        isMainThread,
        ...(holder?.startedAt !== undefined
          ? { ageMs: Math.max(0, Math.round(performance.now() - holder.startedAt)) }
          : {}),
      };
      throw new Error(
        `Session read batch cannot reenter an active SQLite writer admission: ${JSON.stringify(facts)}`,
      );
    }
    if (paths.some((pathname) => inherited.some((held) => held > pathname))) {
      throw new Error("Session read batch would invert inherited SQLite writer admission order");
    }
    const readIdentities = new Map<string, DatabasePathIdentity>();
    for (const [pathname, option] of selected) {
      const identity = option.readIdentity ?? captured.get(pathname)!;
      if (option.readIdentity || !hasSqliteDatabaseSchemaAdmissionForIdentity(identity)) {
        readIdentities.set(pathname, identity);
      }
    }
    return runWithSqliteDatabaseAdmissionTurn(
      paths,
      () =>
        runStoreWriterAcquisitions<T>((index, next) => {
          const pathname = paths[index];
          return pathname === undefined
            ? Promise.resolve().then(run)
            : observeWriteAdmission("ordered-read", pathname, undefined, (timing) => {
                if (
                  admission.writer.getStore()?.active &&
                  !inherited.includes(pathname) &&
                  admission.queues.get(pathname)?.drainPromise
                ) {
                  throw new Error("A PostgreSQL writer cannot wait for another store");
                }
                const option = selected.get(pathname)!;
                if (!option.readIdentity) {
                  return runAgentDatabasePathWriteAdmission(
                    pathname,
                    next,
                    true,
                    timing,
                    signal,
                    undefined,
                    undefined,
                    false,
                    captured.get(pathname),
                    keys,
                    readWriter,
                  );
                }
                observeBlockingWriter(pathname, timing);
                return runQueuedStoreWrite({
                  queues: admission.queues,
                  storePath: pathname,
                  label: "agent database ordered read admission",
                  keys,
                  reentrant: true,
                  fn:
                    typeof readWriter === "number"
                      ? () => withAvailableWriter(pathname, next, signal, readWriter)
                      : next,
                  timing,
                  signal,
                });
              });
        }),
      [],
      signal,
      readIdentities.size > 0 ? { readIdentities } : undefined,
    );
  };
  return acquireAgentDatabaseWriter(
    missing.length === 0 ? identities : undefined,
    async () => {
      await Promise.all(
        missing.map(async (pathname) => {
          identities.set(pathname, await readDatabasePathIdentity(pathname));
        }),
      );
      return identities;
    },
    reserve,
    signal,
  );
}
