import { randomUUID } from "node:crypto";
import path from "node:path";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSqliteLifecycleAggregateError } from "../../infra/sqlite-lifecycle-errors.js";
import { retainSqliteWorkerErrorCode } from "../../infra/sqlite-worker-contract.js";
import { readDatabasePathIdentity } from "../../infra/sqlite-worker-identity.js";
import { getChildLogger } from "../../logging/logger.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import type { AgentDatabaseRegistryChange } from "../../state/openclaw-agent-db-contract.js";
import { toAgentExecutionConstraints } from "../../state/openclaw-agent-execution-scope.js";
import { captureOpenClawAgentDatabaseExecutionAsync } from "../../state/openclaw-agent-execution.js";
import { forkCliSessionBindings } from "./cli-session-binding.js";
import { createSessionIdentityResultPublisher } from "./session-accessor.sqlite-identity.js";
import { withSessionEntryWorker } from "./session-accessor.sqlite-replacement-worker.js";
import {
  formatLegacySqliteSessionMarkerForScope,
  resolveSqliteSessionKey,
  toDatabaseOptions,
  type ResolvedSqliteScope,
} from "./session-accessor.sqlite-scope.js";
import type {
  ForkSessionFromParentTranscriptParams,
  SessionParentForkDecision,
} from "./session-accessor.types.js";
import { captureSessionActorStorageOwner } from "./session-actor-storage-binding.js";
import { restoreSessionColdTranscript } from "./session-cold-storage.js";
import { runSessionEntryWorkerOperation } from "./session-entry-patch.js";
import { executeSessionForkOperation } from "./session-fork-domain.js";
import type {
  ParentForkCandidate,
  ParentForkCommit,
  ParentForkEntryParams,
  ParentForkEntryPatch,
  PreparedSharedFork,
  SharedParentForkLimit,
  SharedParentForkRequest,
  ParentForkTailOptions,
  SessionForkOperations,
} from "./session-parent-fork.types.js";
import {
  prepareSessionStoreReaderCandidates,
  withSessionStoreTarget,
} from "./session-store-target-runtime.js";
import { prepareReconcileParams } from "./session-transcript-reconcile-readiness.js";
import {
  isSessionTranscriptIndexReconcileRunning,
  waitForPreparedSessionTranscriptProjection,
} from "./session-transcript-reconcile.js";
import { normalizeStoreSessionKey } from "./store-entry.js";
import { newTranscriptStorage } from "./transcript-storage-policy.js";
import { captureSessionTranscriptStorageEnvironment } from "./transcript-target-binding.js";
import type { SessionEntry } from "./types.js";

const PROJECTION_WAIT_TIMEOUT_MS = 10_000;

type ForkStoreScope = { agentId?: string; sessionKey: string; storePath: string };
type ForkOwner = Pick<
  Awaited<ReturnType<typeof captureForkWorker>>,
  | "scope"
  | "database"
  | "assertCurrent"
  | "prepareEntry"
  | "readSource"
  | "prepareShared"
  | "restore"
  | "commit"
>;
type ForkDiscoveryOwner = Parameters<Parameters<typeof withSessionStoreTarget>[1]>[1];

async function withForkWorkers<T>(
  scopes: { source: ForkStoreScope; target?: ForkStoreScope },
  guard: (() => void) | undefined,
  run: (source: ForkOwner, target?: ForkOwner) => Promise<T>,
): Promise<T> {
  guard?.();
  const env = captureSessionTranscriptStorageEnvironment(process.env);
  const captureRequest = (scope: ForkStoreScope) => ({
    ...scope,
    agentId: scope.agentId ?? parseAgentSessionKey(scope.sessionKey)?.agentId,
    storePath: path.resolve(scope.storePath),
    env,
  });
  const sourceRequest = captureRequest(scopes.source);
  const targetRequest = scopes.target ? captureRequest(scopes.target) : undefined;
  const requests = targetRequest ? [sourceRequest, targetRequest] : [sourceRequest];
  const candidates = (
    await Promise.all(
      requests.map((request) =>
        prepareSessionStoreReaderCandidates(request.storePath, {
          inspection: false,
          allowDirect: false,
        }),
      ),
    )
  ).flatMap((prepared) => prepared.candidates);
  const identities = new Map(
    await Promise.all(
      candidates
        .filter((candidate) => !candidate.scope)
        .map(async (candidate) => {
          const identity = await readDatabasePathIdentity(candidate.path);
          return [identity.canonicalPath, identity] as const;
        }),
    ),
  );
  guard?.();
  const discoveries: ForkDiscoveryOwner[] = [];
  const owners: Array<Awaited<ReturnType<typeof captureForkWorker>>> = [];
  const assertCurrent = () => {
    guard?.();
    for (const discovery of discoveries) {
      discovery.assertCurrent();
    }
    for (const owner of owners) {
      owner.execution.assertCurrent();
    }
  };
  const onRegistryChange = (change: AgentDatabaseRegistryChange) => {
    for (const discovery of discoveries) {
      discovery.onRegistryChange(change);
    }
  };
  const revalidateTarget = async () => {
    for (const discovery of discoveries) {
      await discovery.revalidateTarget();
    }
    assertCurrent();
  };
  const withOwner = (
    request: ReturnType<typeof captureRequest>,
    operation: (owner: Awaited<ReturnType<typeof captureForkWorker>>) => Promise<T>,
  ): Promise<T> => {
    return withSessionStoreTarget(
      { ...request, candidates },
      async (target, discovery) => {
        discoveries.push(discovery);
        const observed = await readDatabasePathIdentity(target.database.path);
        const captured = identities.get(target.database.path);
        if (
          captured
            ? observed.key !== captured.key || observed.birthtime !== captured.birthtime
            : observed.key.startsWith("file:")
        ) {
          throw new Error("Parent fork database changed during target discovery");
        }
        const existing = owners.find(
          (owner) =>
            owner.scope.agentId === target.logicalAgentId &&
            owner.database.agentId === target.database.agentId &&
            owner.database.path === target.database.path,
        );
        if (existing) {
          return operation(existing);
        }
        const owner = await captureForkWorker(
          {
            agentId: target.logicalAgentId,
            databaseAgentId: target.database.agentId,
            sessionKey: resolveSqliteSessionKey(request.sessionKey, target.logicalAgentId),
            ownerStorePath: request.storePath,
            path: target.database.path,
            env,
          },
          { ...discovery, assertCurrent, onRegistryChange, revalidateTarget },
          captured ?? observed,
        );
        owners.push(owner);
        return settleForkOwner(owner, () => operation(owner));
      },
      guard,
    );
  };
  let completed: { value: T } | undefined;
  const complete = async (
    source: Awaited<ReturnType<typeof captureForkWorker>>,
    target?: Awaited<ReturnType<typeof captureForkWorker>>,
  ) => {
    const value = await run(source, target);
    completed = { value };
    return value;
  };
  return withOwner(sourceRequest, (source) =>
    targetRequest
      ? withOwner(targetRequest, (target) => complete(source, target))
      : complete(source),
  ).catch((error: unknown) => {
    if (!completed) {
      throw error;
    }
    try {
      getChildLogger({ subsystem: "session-sqlite" }).warn(
        "Session fork completed before owner cleanup failed",
        { errors: [formatErrorMessage(error)] },
      );
    } catch {}
    return completed.value;
  });
}

async function captureForkWorker(
  scope: ResolvedSqliteScope & { path: string },
  discovery: ForkDiscoveryOwner,
  identity: Awaited<ReturnType<typeof readDatabasePathIdentity>>,
) {
  const database = { ...toDatabaseOptions(scope), path: scope.path };
  const execution = await captureOpenClawAgentDatabaseExecutionAsync(
    database,
    toAgentExecutionConstraints(identity),
  );
  const assertCurrent = () => {
    execution.assertCurrent();
    discovery.assertCurrent();
  };
  const read = <T>(consume: Parameters<typeof withSessionEntryWorker<T>>[3]) => {
    return withSessionEntryWorker(
      database,
      undefined,
      assertCurrent,
      async (reader, source, context) => {
        source.onRegistryChange = discovery.onRegistryChange;
        source.readCustody = [discovery.readCustody];
        await discovery.refreshBeforeDispatch(() => reader.assertCurrent());
        const result = await consume(reader, source, context);
        await discovery.revalidateTarget();
        return result;
      },
      undefined,
      execution,
    );
  };
  return {
    scope,
    database,
    execution,
    assertCurrent,
    prepareEntry: (input: ParentForkEntryParams) =>
      read(async (reader, source) => {
        await reader.prepare(source);
        return reader.runExisting(source, (worker) =>
          executeSessionForkOperation(worker, database.agentId, {
            type: "session.parentFork.prepare",
            input,
          }),
        );
      }),
    readSource: (input: SessionForkOperations["session.parentFork.source"]["input"]) =>
      read(async (reader, source) => {
        await reader.prepare(source);
        return reader.runExisting(source, (worker) =>
          executeSessionForkOperation(worker, database.agentId, {
            type: "session.parentFork.source",
            input,
          }),
        );
      }),
    prepareShared: (input: SharedParentForkRequest) =>
      read(async (reader, source) => {
        await reader.prepare(source);
        return reader.runExisting(source, (worker) =>
          executeSessionForkOperation(worker, database.agentId, {
            type: "session.parentFork.shared",
            input,
          }),
        );
      }),
    restore: (sessionId: string) =>
      restoreSessionColdTranscript(
        { ...scope, storePath: database.path, sessionId },
        assertCurrent,
      ),
    commit(input: ParentForkCommit) {
      return runSessionEntryWorkerOperation<ParentForkCandidate, ParentForkCandidate["result"]>({
        database,
        agentId: scope.agentId,
        assertCurrent,
        retainedExecution: execution,
        candidateKind: "session-parent-fork",
        prepareWorker(_execution, source) {
          source.onRegistryChange = discovery.onRegistryChange;
          source.readCustody = [discovery.readCustody];
          return {
            prepare: discovery.revalidateTarget,
            beforeWrite: assertCurrent,
            release: async () => {},
          };
        },
        run: (worker, commit) =>
          commit(() =>
            executeSessionForkOperation(worker, database.agentId, {
              type: "session.parentFork.commit",
              input,
            }),
          ),
        onCommitted: createSessionIdentityResultPublisher(scope),
      });
    },
  };
}

export async function prepareSharedParentForkInWorker(
  params: ForkStoreScope & {
    sessionId: string;
    targetSessionId: string;
    forkFrom?: "last-completed";
    limit?: SharedParentForkLimit;
    commitGuard?: () => void;
  },
) {
  return withForkWorkers(
    {
      source: {
        agentId: params.agentId,
        sessionKey: params.sessionKey,
        storePath: params.storePath,
      },
    },
    params.commitGuard,
    (owner) =>
      owner.prepareShared({
        sessionKey: params.sessionKey,
        sessionId: params.sessionId,
        targetSessionId: params.targetSessionId,
        forkFrom: params.forkFrom,
        ...(params.limit ? { limit: params.limit } : {}),
        parentSessionFile: formatLegacySqliteSessionMarkerForScope({
          ...owner.scope,
          sessionId: params.sessionId,
        }),
      }),
  );
}

/** Undefined when the end of the parent is not enough and the whole chat has to be read. */
export async function decideParentForkFromTail(
  params: Omit<ForkStoreScope, "sessionKey"> &
    ParentForkTailOptions & { parentEntry: SessionEntry; parentSessionKey?: string },
): Promise<SessionParentForkDecision | undefined> {
  const { parentEntry, parentSessionKey: sessionKey = "", ...rest } = structuredClone(params);
  const { sessionId } = parentEntry;
  const source = { ...rest, sessionKey, sessionId };
  if (
    !sessionId ||
    captureSessionActorStorageOwner(source, { assertCurrent() {}, authorize() {} })
  ) {
    return undefined;
  }
  const { forkFrom, fromContext, maxTokens, checkSelectedHistory } = rest;
  const result = await withForkWorkers({ source }, undefined, (owner) =>
    owner.readSource({
      sessionId,
      forkFrom,
      fromContext,
      maxTokens,
      checkSelectedHistory,
      decideFor: parentEntry,
    }),
  );
  return result && "status" in result ? result : undefined;
}

/** Reads the parent's history before the commit, so other chats can save meanwhile. */
async function prepareSharedCommit(
  owner: ForkOwner,
  parent: {
    sessionKey: string;
    sessionId: string;
    targetSessionId?: string;
    forkFrom?: "last-completed";
  },
): Promise<PreparedSharedFork | undefined> {
  if (newTranscriptStorage() !== "v2") {
    return undefined;
  }
  const { targetSessionId = randomUUID(), ...source } = parent;
  const shared = await owner.prepareShared({
    ...source,
    targetSessionId,
    parentSessionFile: formatLegacySqliteSessionMarkerForScope({ ...owner.scope, ...source }),
  });
  owner.assertCurrent();
  return shared && "sharedFork" in shared ? { ...shared, targetSessionId } : undefined;
}

export async function forkParentEntryInWorker(
  params: ParentForkEntryParams & { commitGuard?: () => void; signal?: AbortSignal },
  patch?: ParentForkEntryPatch,
) {
  const { commitGuard: _guard, signal, ...serializable } = params;
  const planned = structuredClone(serializable);
  const plannedPatch = patch ? structuredClone(patch) : undefined;
  return withForkWorkers(
    {
      source: {
        agentId: params.agentId,
        sessionKey: "",
        storePath: params.storePath,
      },
    },
    params.commitGuard,
    async (owner) => {
      const prepared = await owner.prepareEntry(planned);
      owner.assertCurrent();
      if (!prepared?.parentEntry?.sessionId) {
        return { status: "missing-parent" as const };
      }
      if (!prepared.base) {
        return { status: "missing-entry" as const };
      }
      const skipExisting = plannedPatch?.skipExisting && prepared.base.sessionId?.trim();
      let cliForkProviders: string[] | undefined;
      let shared: PreparedSharedFork | undefined;
      if (!skipExisting) {
        const { sessionId } = prepared.parentEntry;
        await owner.restore(sessionId);
        const index =
          planned.contextOnly && isSessionTranscriptIndexReconcileRunning(owner.database)
            ? await owner.readSource({
                sessionId,
                decideFor: prepared.parentEntry,
                contextOnly: true,
              })
            : undefined;
        if (index && "waitForIndex" in index && index.waitForIndex) {
          const timeout = AbortSignal.timeout(PROJECTION_WAIT_TIMEOUT_MS);
          await waitForPreparedSessionTranscriptProjection(
            sessionId,
            prepareReconcileParams(owner.database),
            signal ? AbortSignal.any([signal, timeout]) : timeout,
          ).catch(() => {});
          signal?.throwIfAborted();
        }
        const { cliBackendSupportsSessionFork } = await import("../../agents/cli-backends.js");
        owner.assertCurrent();
        cliForkProviders = Object.keys(
          forkCliSessionBindings(prepared.parentEntry, cliBackendSupportsSessionFork) ?? {},
        );
        shared = await prepareSharedCommit(owner, {
          sessionKey: normalizeStoreSessionKey(planned.parentTarget.canonicalKey),
          sessionId,
        });
      }
      const result = await owner.commit({
        kind: "entry",
        agentId: owner.scope.agentId,
        params: planned,
        patch: plannedPatch,
        cliForkProviders,
        shared,
      });
      if (result.status === "created" || result.status === "too-large") {
        throw new Error("Parent entry fork returned a transcript-only result");
      }
      return result;
    },
  );
}

export async function forkParentTranscriptInWorker(params: ForkSessionFromParentTranscriptParams) {
  const { commitGuard: _guard, ...serializable } = params;
  const planned = structuredClone(serializable);
  return withForkWorkers(
    {
      source: {
        agentId: params.agentId,
        sessionKey: params.sessionKey,
        storePath: params.storePath,
      },
      target: params.targetStorePath
        ? { sessionKey: params.sessionKey, storePath: params.targetStorePath }
        : undefined,
    },
    params.commitGuard,
    async (source, target) => {
      const crossDatabase =
        target &&
        (target.scope.agentId !== source.scope.agentId ||
          target.database.path !== source.database.path);
      const destination = crossDatabase ? target : source;
      if (!planned.parentEntry.sessionId) {
        return { status: "missing-parent" as const };
      }
      await source.restore(planned.parentEntry.sessionId);
      source.assertCurrent();
      const snapshot = crossDatabase
        ? await source.readSource({
            sessionId: planned.parentEntry.sessionId,
            forkFrom: planned.forkFrom,
            fromContext: planned.contextOnly,
          })
        : undefined;
      source.assertCurrent();
      const shared = crossDatabase
        ? undefined
        : await prepareSharedCommit(source, {
            sessionKey: normalizeStoreSessionKey(planned.parentSessionKey),
            sessionId: planned.parentEntry.sessionId,
            targetSessionId: planned.targetSessionId,
            forkFrom: planned.forkFrom,
          });
      const result = await destination.commit({
        kind: "transcript",
        agentId: destination.scope.agentId,
        params: planned,
        shared,
        source:
          snapshot && "branchEntries" in snapshot ? snapshot : crossDatabase ? null : undefined,
        parentSessionFile: formatLegacySqliteSessionMarkerForScope({
          ...source.scope,
          sessionId: planned.parentEntry.sessionId,
          sessionKey: planned.parentSessionKey,
        }),
      });
      if (
        result.status === "forked" ||
        result.status === "skipped" ||
        result.status === "missing-entry"
      ) {
        throw new Error("Parent transcript fork returned an entry-only result");
      }
      return result;
    },
  );
}

async function settleForkOwner<T>(
  owner: Awaited<ReturnType<typeof captureForkWorker>>,
  run: () => Promise<T>,
): Promise<T> {
  const outcome = await run().then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  try {
    await owner.execution.release();
  } catch (error) {
    if (outcome.ok) {
      throw error;
    }
    throw retainSqliteWorkerErrorCode(
      createSqliteLifecycleAggregateError(
        [outcome.error, error],
        "Session fork and executor cleanup failed",
        outcome.error,
      ),
      outcome.error,
    );
  }
  if (!outcome.ok) {
    throw outcome.error;
  }
  return outcome.value;
}
