import { channel } from "node:diagnostics_channel";
import { addAbortListener } from "node:events";
import { stat } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { toUSVString } from "node:util";
import { isMainThread, threadId } from "node:worker_threads";
import { resolveAgentIdFromSqliteDatabasePath } from "../config/sessions/session-sqlite-target-paths.js";
import { collectSessionEntryLookupKeys } from "../config/sessions/store-entry.js";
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
import {
  withSqliteWorkerReservationObservation,
  type SqliteWorkerReservationObservation,
} from "../infra/worker-request-diagnostics.js";
import { getChildLogger } from "../logging/logger.js";
import { createDeferredCore } from "../shared/deferred.js";
import { runStoreWriterAcquisitions } from "../shared/store-writer-acquisitions.js";
import {
  captureStoreWriterOwnership,
  hasActiveStoreWriter,
  hasConflictingStoreWriter,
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

async function withAvailableWriter<T>(
  storePath: string,
  run: () => T | Promise<T>,
  signal?: AbortSignal,
  selection?: PostgresWriterSelection | "stop",
  preferOldestIdle = false,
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
  const { available, waiting } = captureSqliteWorkerClosePolicy()
    ? admission
    : (admission.queues.get(storePath)!.postgresWriters ??= {
        available: [...postgresWriterIndices],
        waiting: [],
      });
  const preferred =
    (typeof selection === "function" ? selection() : undefined) ??
    (preferOldestIdle ? available.at(-1) : undefined);
  const position =
    required !== undefined
      ? available.indexOf(required)
      : preferred === undefined
        ? 0
        : Math.max(0, available.indexOf(preferred));
  const index =
    position >= 0 && position < available.length
      ? available.splice(position, 1)[0]!
      : await new Promise<number>((resolve, reject) => {
          const entry = {
            required,
            stop: selection === "stop",
            grant(value: number) {
              listener?.[Symbol.dispose]();
              resolve(value);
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
          const ordinary = entry.stop ? waiting.findIndex((waiter) => !waiter.stop) : -1;
          if (ordinary === -1) {
            waiting.push(entry);
          } else {
            waiting.splice(ordinary, 0, entry);
          }
        });
  const ownsWriter = captureStoreWriterOwnership();
  let active = true;
  const reservation = {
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
    const next = waiting.findIndex(
      (entry) => entry.required === undefined || entry.required === index,
    );
    if (next >= 0) {
      waiting.splice(next, 1)[0]!.grant(index);
    } else {
      available.unshift(index);
    }
  }
}

export type PostgresWriterSelection = number | (() => number | undefined);

type AdmissionScope =
  | "store"
  | {
      chatKeys: readonly string[];
      postgresWriter?: PostgresWriterSelection;
      sqlite?: true;
    }
  | { resource: "preparation" | "usage-cache" };
type ScopedDatabase = OpenClawAgentDatabaseOptions & { admissionScope?: AdmissionScope };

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

function encodeSqliteSessionScopeKeys(chatKeys?: readonly string[]): string[] | undefined {
  if (!chatKeys?.length) {
    return undefined;
  }
  const encoded = new Set<string>();
  for (const raw of chatKeys) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("label:") || trimmed.startsWith("transcript:")) {
      return undefined;
    }
    for (const lookupKey of collectSessionEntryLookupKeys(trimmed)) {
      encoded.add(`session:${toUSVString(lookupKey)}`);
    }
  }
  return encoded.size > 0 ? [...encoded] : undefined;
}

function resolveWriterQueueKeys(
  scope: AdmissionScope = "store",
  concurrentBoardReads?: "transcript-only",
): string[] | undefined {
  if (getDatabaseEngineInput("agent")) {
    return admissionKeys(scope);
  }
  if (scope !== "store" && "chatKeys" in scope && scope.sqlite) {
    const encoded = encodeSqliteSessionScopeKeys(scope.chatKeys);
    if (encoded) {
      return concurrentBoardReads === "transcript-only"
        ? ["transcript", ...encoded]
        : ["transcript", "board", ...encoded];
    }
  }
  return concurrentBoardReads === "transcript-only" ? ["transcript"] : undefined;
}

function mergeReadSessionKeys(
  existing: readonly string[] | undefined,
  incoming: readonly string[] | undefined,
): readonly string[] | undefined {
  if (existing === undefined || incoming === undefined) {
    return undefined;
  }
  if (existing.length === 0 || incoming.length === 0) {
    return [];
  }
  return [...new Set([...existing, ...incoming])];
}

function holderConflicts(
  holder: { keys?: readonly string[]; sharedKeys?: readonly string[] },
  keys?: readonly string[],
): boolean {
  if (!keys) {
    return true;
  }
  if (holder.keys) {
    return holder.keys.some((key) => keys.includes(key));
  }
  if (holder.sharedKeys) {
    return holder.sharedKeys.some((key) => keys.includes(key));
  }
  return true;
}

function currentHolder(storePath: string, keys?: readonly string[]) {
  const holders = admission.queues.get(storePath)?.holders;
  if (!holders?.length) {
    return undefined;
  }
  let fallback: AgentDatabaseWriteTiming | undefined;
  for (let index = holders.length - 1; index >= 0; index--) {
    const holder = holders[index]!;
    if (!holderConflicts(holder, keys)) {
      continue;
    }
    if (holder.timing.worker || holder.timing.operation !== "ordered-read") {
      return holder.timing;
    }
    fallback ??= holder.timing;
  }
  return fallback;
}

function hasActiveWorkerHolder(storePath: string, keys?: readonly string[]): boolean {
  return (
    admission.queues
      .get(storePath)
      ?.holders?.some((holder) => Boolean(holder.timing.worker) && holderConflicts(holder, keys)) ??
    false
  );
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
    (storePath) => storePath !== undefined && hasActiveStoreWriter(admission.queues, storePath),
  );
}

function observeBlockingWriter(
  storePath: string,
  observed: ReservationTiming,
  keys: readonly string[] | undefined,
): void {
  const holder = currentHolder(storePath, keys);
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
  options: ScopedDatabase & {
    resolveChatKeys?: (contended: boolean) => Promise<readonly string[]>;
    priority?: "stop";
  },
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
    resolveWriterQueueKeys(options.admissionScope, concurrentBoardReads),
    options.priority,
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
        resolveWriterQueueKeys(request?.admissionScope),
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
    resolveWriterQueueKeys(admissionScope, concurrentBoardReads),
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
  worker = false,
  preparedIdentity?: DatabasePathIdentity,
  keys?: string[],
  readWriter?: PostgresWriterSelection | "history" | "stop",
  resolveChatKeys?: (contended: boolean) => Promise<readonly string[]>,
  sharedKeys?: readonly string[],
): Promise<T> {
  let queueKeys: readonly string[] | undefined = sharedKeys
    ? undefined
    : (keys ?? (concurrentBoardReads ? ["transcript"] : undefined));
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
    if (
      !sharedKeys ||
      hasConflictingStoreWriter(admission.queues, storePath, new Set(sharedKeys))
    ) {
      observeBlockingWriter(storePath, observed, queueKeys ?? sharedKeys);
    }
    return runWithSqliteDatabaseAdmissionTurn(
      [pathname],
      () =>
        runQueuedStoreWrite({
          queues: admission.queues,
          storePath,
          label: "agent database write admission",
          keys: queueKeys,
          sharedKeys,
          resolveKeys:
            resolveChatKeys &&
            (async (contended) => {
              const checkLookup = async () => {
                signal?.throwIfAborted();
                if (retained) {
                  assertCurrent();
                } else {
                  await assertDatabasePathIdentityAsync(pathname, identity);
                }
              };
              await checkLookup();
              const resolved = await resolveChatKeys(contended);
              await checkLookup();
              return resolveWriterQueueKeys({ chatKeys: resolved }, concurrentBoardReads);
            }),
          onKeysResolved(resolved) {
            queueKeys = resolved;
            observeBlockingWriter(storePath, observed, queueKeys ?? sharedKeys);
          },
          reentrant: reentrant && !hasActiveWorkerHolder(storePath, queueKeys ?? sharedKeys),
          fn: async () => {
            const queue = admission.queues.get(storePath)!;
            const holders = (queue.holders ??= []);
            const holder = { timing: observed, keys: queueKeys, sharedKeys };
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
                (((worker || readWriter === "stop") && getDatabaseEngineInput("agent")) ||
                  (observed.operation === "ordered-read" && (keys || readWriter !== undefined)))
                ? await withAvailableWriter(
                    storePath,
                    dispatch,
                    signal,
                    readWriter,
                    worker && (queueKeys?.length ?? 0) > 1,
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
        if (
          !sharedKeys ||
          hasConflictingStoreWriter(admission.queues, pathname, new Set(sharedKeys))
        ) {
          observeBlockingWriter(pathname, observed, queueKeys ?? sharedKeys);
        }
        const reentrantIdentity =
          reentrant &&
          retained &&
          !hasActiveWorkerHolder(retained.identity.canonicalPath, queueKeys ?? sharedKeys) &&
          isActiveStoreWriter(
            admission.queues,
            retained.identity.canonicalPath,
            queueKeys ? new Set(queueKeys) : undefined,
            sharedKeys ? new Set(sharedKeys) : undefined,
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
  const keys = resolveWriterQueueKeys(options.admissionScope, concurrentBoardReads);
  const budget = priority === "background" ? { deferredMs: 0 } : priority;
  if (budget && budget.deferredMs < MAX_BACKGROUND_DEFERRAL_MS) {
    const storePath = await resolveDatabasePathKeyAsync(resolveOpenClawAgentSqlitePath(options));
    let queue = admission.queues.get(storePath);
    while (queue?.drainPromise) {
      const remaining = MAX_BACKGROUND_DEFERRAL_MS - budget.deferredMs;
      if (
        remaining <= 0 ||
        (!hasActiveWorkerHolder(storePath, keys) &&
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
        true,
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
            reentrant: !hasActiveWorkerHolder(identity.canonicalPath, chatKeys),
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
  options: readonly (OpenClawAgentDatabaseOptions & {
    readIdentity?: DatabasePathIdentity;
    readSessionKeys?: readonly string[];
  })[],
  run: () => Promise<T> | T,
  signal?: AbortSignal,
  chatKeys?: readonly string[],
  readWriter?: number | "history",
): Promise<T> {
  signal?.throwIfAborted();
  type BatchOption = OpenClawAgentDatabaseOptions & {
    readIdentity?: DatabasePathIdentity;
    readSessionKeys?: readonly string[];
  };
  const postgres = Boolean(getDatabaseEngineInput("agent"));
  const keys =
    postgres && options.length === 1 && chatKeys ? admissionKeys({ chatKeys }) : undefined;
  const requested = new Map<string, BatchOption>();
  for (const option of options) {
    const pathname = resolveOpenClawAgentSqlitePath(option);
    const existing = requested.get(pathname);
    requested.set(
      pathname,
      existing
        ? {
            ...option,
            readIdentity: existing.readIdentity ?? option.readIdentity,
            readSessionKeys: mergeReadSessionKeys(existing.readSessionKeys, option.readSessionKeys),
          }
        : option,
    );
  }
  const inherited = [...admission.queues.keys()].filter((pathname) =>
    hasActiveStoreWriter(admission.queues, pathname),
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
      const physical = new Map<string, BatchOption>();
      for (const [pathname, option] of selected) {
        const identity = physicalKey(pathname);
        const representative = representatives.get(identity) ?? pathname;
        representatives.set(identity, representative);
        if (option.readIdentity && representative !== pathname) {
          throw new Error("Prepared session read lost its physical FIFO target");
        }
        const existing = physical.get(representative);
        if (!existing) {
          physical.set(representative, { ...option, path: representative });
        } else {
          physical.set(representative, {
            ...(existing.readIdentity ? existing : option),
            path: representative,
            readIdentity: existing.readIdentity ?? option.readIdentity,
            readSessionKeys: mergeReadSessionKeys(existing.readSessionKeys, option.readSessionKeys),
          });
        }
      }
      selected = physical;
    }
    const paths = [...selected.keys()].toSorted();
    const conflicting = paths.find(
      (pathname) =>
        inherited.includes(pathname) &&
        (paths.length !== 1 || hasActiveWorkerHolder(pathname, keys)),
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
                const sharedKeys =
                  !postgres && option.readSessionKeys?.length
                    ? encodeSqliteSessionScopeKeys(option.readSessionKeys)
                    : undefined;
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
                    undefined,
                    sharedKeys,
                  );
                }
                if (
                  !sharedKeys ||
                  hasConflictingStoreWriter(admission.queues, pathname, new Set(sharedKeys))
                ) {
                  observeBlockingWriter(pathname, timing, keys ?? sharedKeys);
                }
                return runQueuedStoreWrite({
                  queues: admission.queues,
                  storePath: pathname,
                  label: "agent database ordered read admission",
                  keys,
                  sharedKeys,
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
