import { channel } from "node:diagnostics_channel";
import { stat } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { isMainThread, threadId } from "node:worker_threads";
import { resolveAgentIdFromSqliteDatabasePath } from "../config/sessions/session-sqlite-target-paths.js";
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
  isActiveStoreWriter,
  runQueuedStoreWrite,
  waitForStoreWriterDrain,
} from "../shared/store-writer-queue.js";
import { shortenHomePath } from "../utils.js";
import type { OpenClawAgentDatabaseOptions } from "./openclaw-agent-db-contract.js";
import { resolveOpenClawAgentSqlitePath } from "./openclaw-agent-db.paths.js";
import type { AgentDatabaseRequestExecutionSource } from "./openclaw-agent-execution-admission-contract.js";
import {
  agentDatabaseWriteAdmissionState as admission,
  type AgentDatabaseWriteTiming,
} from "./openclaw-agent-write-admission-state.js";

type ReservationTiming = AgentDatabaseWriteTiming & {
  blockingOperation?: string;
  blockingCaller?: string;
  blockingWorker?: SqliteWorkerReservationObservation;
};

const MAX_BACKGROUND_DEFERRAL_MS = 5_000;

export type AgentBackgroundWriteBudget = { deferredMs: number };

function currentHolder(storePath: string) {
  return admission.queues.get(storePath)?.holder;
}

export function runOpenClawAgentWriteAcquisition<T, Prepared>(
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

const reservationScopes = new WeakMap<
  AgentDatabaseWriteTiming,
  {
    keys?: ReadonlySet<string>;
    sharedKeys?: ReadonlySet<string>;
  }
>();
const reportingReservations = new WeakSet<AgentDatabaseWriteTiming>();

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

function observeBlockingWriter(
  storePath: string,
  observed: ReservationTiming,
  keys?: readonly string[],
  sharedKeys?: readonly string[],
): void {
  const scope = {
    keys: keys?.length ? new Set(keys) : undefined,
    sharedKeys: sharedKeys?.length ? new Set(sharedKeys) : undefined,
  };
  reservationScopes.set(observed, scope);
  const queue = admission.queues.get(storePath);
  if (!queue || observed.holderAtEnqueue) {
    return;
  }
  const holders = [...(queue.holders ?? (queue.holder ? [queue.holder] : []))].filter((holder) => {
    const held = reservationScopes.get(holder);
    if (!held) {
      return false;
    }
    if (!scope.keys || !held.keys) {
      return true;
    }
    return (
      [...scope.keys].some((key) => held.keys?.has(key) || held.sharedKeys?.has(key)) ||
      [...(scope.sharedKeys ?? [])].some((key) => held.keys?.has(key))
    );
  });
  if (holders.filter((holder) => holder.reentrant !== true).length !== 1) {
    return;
  }
  const holder = holders.at(-1);
  if (!holder) {
    return;
  }
  observed.blockingOperation = holder.operation;
  observed.blockingCaller = holder.caller;
  observed.blockingWorker = holder.worker;
  if (holder.startedAt !== undefined) {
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

const targetReadBarriers = ["transcript", "board"] as const;
const reservationDiagnostics = channel("openclaw.agent-database.reservation");
type WorkerReservationCaller = "session-reclamation.close";
type DirectReservationCaller =
  | "session-manager.write"
  | "session-manager.note"
  | "session-actor.command"
  | "history.model-context"
  | "history.hydration";

async function observeWriteAdmission<T>(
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
  if ((timing && !getDatabaseEngineInput("agent")) || reportingReservations.has(observed)) {
    return run(observed);
  }
  reportingReservations.add(observed);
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
      ...(observed.operationLabel ? { operationLabel: observed.operationLabel } : {}),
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
  try {
    return await run(observed).then(
      (value) => {
        report("ok");
        return value;
      },
      (error: unknown) => {
        report("error");
        throw error;
      },
    );
  } finally {
    reportingReservations.delete(observed);
  }
}

export function hasOpenClawAgentExclusiveWriteAdmission(pathname: string): boolean {
  if (!isActiveStoreWriter(admission.queues, pathname)) {
    return false;
  }
  if (currentHolder(pathname)?.worker) {
    throw new Error("Cannot borrow an active agent database worker reservation");
  }
  return true;
}

export type PendingLabelEdit = { sessionKey: string; sessionId: string };
export type PendingSessionTarget = { sessionKey: string; sessionId?: string };
export type AgentWriteScope =
  | "transcript-only"
  | { pendingSession: PendingSessionTarget; transcriptOnly?: true };

function pendingSessionBarriers(scope: AgentWriteScope | undefined) {
  if (
    typeof scope !== "object" ||
    !scope.pendingSession.sessionKey ||
    !getDatabaseEngineInput("agent")
  ) {
    return undefined;
  }
  return {
    waitingKeys: sessionKeys(scope.pendingSession),
    waitingSharedKeys: scope.transcriptOnly ? ["transcript"] : targetReadBarriers,
  };
}

export function runOpenClawAgentWriteAdmission<T>(
  options: OpenClawAgentDatabaseOptions,
  run: (identity: DatabasePathIdentity, assertCurrent: () => void) => Promise<T> | T,
  reentrant = false,
  timing?: AgentDatabaseWriteTiming,
  signal?: AbortSignal,
  caller?: DirectReservationCaller,
  scope?: AgentWriteScope,
): Promise<T> {
  return runOpenClawAgentPathWriteAdmission(
    resolveOpenClawAgentSqlitePath(options),
    run,
    reentrant,
    timing,
    signal,
    caller,
    scope,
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
  request?: { signal?: AbortSignal; caller?: DirectReservationCaller },
): Promise<T> {
  return runOpenClawAgentWriteAcquisition(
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
  scope?: AgentWriteScope,
): Promise<T> {
  return runAgentDatabasePathWriteAdmission(
    pathname,
    run,
    reentrant,
    timing,
    signal,
    caller,
    scope,
  );
}

function sessionKeys(target: PendingSessionTarget) {
  return [
    ...(target.sessionId ? [`pg-session-id:${target.sessionId}`] : []),
    `pg-session-key:${target.sessionKey.toLowerCase()}`,
  ];
}

async function runAgentDatabasePathWriteAdmission<T>(
  pathname: string,
  run: (identity: DatabasePathIdentity, assertCurrent: () => void) => Promise<T> | T,
  reentrant = false,
  timing?: AgentDatabaseWriteTiming,
  signal?: AbortSignal,
  caller?: DirectReservationCaller,
  scope?: AgentWriteScope,
  worker = false,
  preparedIdentity?: DatabasePathIdentity,
  sessionWrite?: AgentDatabaseRequestExecutionSource["sessionWrite"],
  targetReadKeys?: readonly string[],
  batchOwner?: object,
): Promise<T> {
  const sharedWorker = worker && canShareSqliteDatabaseAdmissions();
  const admitted = getSqliteDatabaseAdmissionIdentityForPath(pathname);
  let retained =
    canShareSqliteDatabaseAdmissions() &&
    admitted &&
    hasSqliteDatabaseSchemaAdmissionForIdentity(admitted)
      ? retainSqliteDatabaseAdmissionForPath(pathname)
      : undefined;
  const lane = sessionWrite?.lane;
  const transcriptOnly =
    scope === "transcript-only" || (typeof scope === "object" && scope.transcriptOnly);
  const sharedKeys = targetReadKeys
    ? targetReadBarriers
    : lane && sessionWrite?.kind === "terminal-cancellation"
      ? ["board"]
      : undefined;
  const keys =
    targetReadKeys ??
    (lane && sessionWrite
      ? sessionKeys(sessionWrite)
      : sessionWrite?.primaryPrepared
        ? [...sessionKeys(sessionWrite), "pg-session-lane:0"]
        : transcriptOnly
          ? getDatabaseEngineInput("agent")
            ? ["transcript", "pg-session-lane:0", "pg-session-lane:1", "pg-session-lane:2"]
            : ["transcript"]
          : undefined);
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
    observeBlockingWriter(storePath, observed, keys, sharedKeys);
    return runWithSqliteDatabaseAdmissionTurn(
      [pathname],
      () =>
        runQueuedStoreWrite({
          queues: admission.queues,
          storePath,
          label: "agent database write admission",
          batchOwner,
          ...(!sessionWrite && !targetReadKeys && pendingSessionBarriers(scope)),
          keys,
          sharedKeys,
          resource: lane
            ? {
                alternatives: [
                  "pg-session-lane:0",
                  ...(lane.canUsePeer ? ["pg-session-lane:1"] : []),
                  ...(sessionWrite?.kind === "terminal-cancellation" && lane.canUseStopPeer
                    ? ["pg-session-lane:2"]
                    : []),
                ],
                acquire: (key) =>
                  lane.acquire(
                    key === "pg-session-lane:0" ? 0 : key === "pg-session-lane:1" ? 1 : 2,
                  ),
              }
            : undefined,
          exclusiveUntil: sessionWrite?.primaryPrepared,
          reentrant:
            !lane &&
            !sessionWrite?.primaryPrepared &&
            reentrant &&
            !currentHolder(storePath)?.worker,
          fn: async () => {
            const queue = admission.queues.get(storePath)!;
            const holders = (queue.holders ??= new Set());
            holders.add(observed);
            queue.holder = [...holders].find((holder) => holder.worker) ?? observed;
            try {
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
              return await run(currentIdentity, assertCurrent);
            } finally {
              holders.delete(observed);
              queue.holder = [...holders].find((holder) => holder.worker) ?? [...holders].at(-1);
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
        observeBlockingWriter(pathname, observed, keys, sharedKeys);
        const reentrantIdentity =
          reentrant &&
          retained &&
          !currentHolder(retained.identity.canonicalPath)?.worker &&
          isActiveStoreWriter(
            admission.queues,
            retained.identity.canonicalPath,
            transcriptOnly ? new Set(["transcript"]) : undefined,
          )
            ? retained.identity
            : undefined;
        const capturedIdentity = preparedIdentity ?? reentrantIdentity;
        return capturedIdentity
          ? reserve(retained?.identity ?? capturedIdentity, observed)
          : runOpenClawAgentWriteAcquisition(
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
  options: OpenClawAgentDatabaseOptions,
  run: () => Promise<T>,
  timing?: AgentDatabaseWriteTiming,
  signal?: AbortSignal,
  priority?: "background" | AgentBackgroundWriteBudget,
  caller?: WorkerReservationCaller,
  scope?: AgentWriteScope,
  sessionWrite?: AgentDatabaseRequestExecutionSource["sessionWrite"],
  preparedIdentity?: DatabasePathIdentity,
  batchOwner?: object,
): Promise<T> {
  const budget = priority === "background" ? { deferredMs: 0 } : priority;
  if (budget && budget.deferredMs < MAX_BACKGROUND_DEFERRAL_MS) {
    const storePath = await resolveDatabasePathKeyAsync(resolveOpenClawAgentSqlitePath(options));
    let queue = admission.queues.get(storePath);
    while (queue?.drainPromise) {
      const remaining = MAX_BACKGROUND_DEFERRAL_MS - budget.deferredMs;
      if (
        remaining <= 0 ||
        (!currentHolder(storePath)?.worker && isActiveStoreWriter(admission.queues, storePath))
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
        scope,
        true,
        preparedIdentity,
        sessionWrite,
        undefined,
        batchOwner,
      ),
    caller,
    worker,
  );
}

export function runOpenClawAgentBoardReadAdmission<T>(
  options: OpenClawAgentDatabaseOptions,
  run: () => Promise<T>,
  snapshotOnly = false,
): Promise<T> {
  if (snapshotOnly) {
    return run();
  }
  const pathname = resolveOpenClawAgentSqlitePath(options);
  return runOpenClawAgentWriteAcquisition(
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
            keys: ["board"],
            reentrant: !currentHolder(identity.canonicalPath)?.worker,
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
  appendTarget?: { path: string; sessionKey: string } & (
    | { kind: "identify" }
    | { kind: "consume"; sessionId: string }
  ),
  pendingSession?: PendingSessionTarget,
): Promise<T> {
  signal?.throwIfAborted();
  const requested = new Map(
    options.map((option) => [resolveOpenClawAgentSqlitePath(option), option]),
  );
  const inherited = [...admission.queues.keys()].filter((pathname) =>
    isActiveStoreWriter(admission.queues, pathname),
  );
  const identities = new Map<string, DatabasePathIdentity>();
  const missing: string[] = [];
  for (const pathname of new Set([...requested.keys(), ...inherited])) {
    const prepared = requested.get(pathname)?.readIdentity;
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
    if (selected.size > 1) {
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
        physical.set(representative, { ...option, path: representative });
      }
      selected = physical;
    }
    const paths = [...selected.keys()].toSorted();
    const waitingScope =
      !appendTarget && pendingSession && requested.size === 1 && !inherited.length
        ? { pendingSession }
        : undefined;
    const targetReadKeys =
      appendTarget &&
      getDatabaseEngineInput("agent") &&
      paths.length === 1 &&
      !inherited.length &&
      paths[0] === appendTarget.path
        ? [
            ...(appendTarget.kind === "consume" ? [`pg-session-id:${appendTarget.sessionId}`] : []),
            `pg-session-key:${appendTarget.sessionKey.toLowerCase()}`,
          ]
        : undefined;
    const conflicting = paths.find(
      (pathname) =>
        inherited.includes(pathname) && (paths.length !== 1 || currentHolder(pathname)?.worker),
    );
    if (conflicting !== undefined) {
      const holder = currentHolder(conflicting);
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
                const option = selected.get(pathname)!;
                if (!option.readIdentity) {
                  return runAgentDatabasePathWriteAdmission(
                    pathname,
                    next,
                    true,
                    timing,
                    signal,
                    undefined,
                    waitingScope,
                    false,
                    captured.get(pathname),
                    undefined,
                    targetReadKeys,
                  );
                }
                if (option.readIdentity.canonicalPath !== pathname) {
                  throw new Error("Prepared session read lost its physical FIFO target");
                }
                observeBlockingWriter(
                  pathname,
                  timing,
                  targetReadKeys,
                  targetReadKeys ? targetReadBarriers : undefined,
                );
                return runQueuedStoreWrite({
                  queues: admission.queues,
                  storePath: pathname,
                  label: "agent database ordered read admission",
                  ...pendingSessionBarriers(waitingScope),
                  keys: targetReadKeys,
                  sharedKeys: targetReadKeys ? targetReadBarriers : undefined,
                  reentrant: true,
                  fn: next,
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
  return runOpenClawAgentWriteAcquisition(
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
