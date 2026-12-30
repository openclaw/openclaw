import { isPromiseLike } from "@openclaw/normalization-core/promise-like";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import {
  getSqliteDatabaseAdmissionSourceForPath,
  prepareSqliteDatabaseAdmissionAsync,
  readSqliteDatabaseScopedWriteTokenForPath,
  sqliteSessionIdWriteScope,
} from "../../infra/sqlite-database-admission.js";
import type { DatabaseFileIdentity } from "../../infra/sqlite-worker-identity.js";
import { freezeTrustedJsonSnapshot } from "../../shared/immutable-data.js";
import {
  assertAgentDatabaseTerminalOpenAllowed,
  revalidateAgentDatabaseTerminalOpenAsync,
} from "../../state/openclaw-agent-db-terminal.js";
import { resolveOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import { observeSessionTranscriptDatabase } from "./prepared-session-store.js";
import {
  prepareSqliteTranscriptReadScope,
  toDatabaseOptions,
  type ResolvedTranscriptReadScope,
} from "./session-accessor.sqlite-scope.js";
import type { SessionTranscriptRuntimeTarget } from "./session-accessor.types.js";
import type { SessionActorMemoryHistoryReads } from "./session-actor-memory-history-contract.js";
import {
  readSessionActorTranscriptReplica,
  readSessionActorTranscriptStateFromReplica,
  retainSessionActorTranscriptReplica,
} from "./session-actor-replica.js";
import { readSessionActorTranscriptAnchors } from "./session-actor-transcript-anchors.js";
import { captureSessionActorTranscriptRead } from "./session-actor-transcript-read.js";
import {
  readHeldSessionActorTranscriptRows,
  readSessionActorTranscriptContext,
  restoreHeldTranscriptEntries,
  seedSessionActorTranscriptContext,
} from "./session-actor-transcript-replica.js";
import { readRestoredSessionTranscriptInWorker } from "./session-cold-storage-read.js";
import type { SessionEntryCohortRequest } from "./session-entry-read.types.js";
import type { SessionTranscriptContextSelection } from "./session-history-read.types.js";
import { getSessionTranscriptHydrationCaller } from "./session-transcript-hydration-caller.js";
import type { SessionTranscriptMaintenanceRead } from "./session-transcript-hydration.types.js";
import { readSessionTranscriptCohort } from "./session-transcript-read-cohort.js";
import { SessionTranscriptReadFenceError } from "./session-transcript-read-fence-error.js";
import {
  resolveSessionTranscriptReadFence,
  resolveSqliteSessionTranscriptReadFence,
  runWithSessionTranscriptReadFence,
} from "./session-transcript-read-fence.js";
import { withSessionTranscriptReadSource } from "./session-transcript-read-source.js";
import {
  historyLane,
  sessionStoreLane,
  type SessionHistoryWorkerLane,
} from "./session-transcript-worker-resources.js";
import { withSessionHistoryWorkerDatabase } from "./session-transcript-worker-runtime.js";
import {
  MAX_SESSION_ROW_FACTS_KEYS,
  type PreparedSessionTranscriptHydration,
  type SessionHistoryWorkerDatabase,
  type SessionTranscriptCurrentTurnEntryRead,
  type SessionTranscriptCurrentTurnEntryRequest,
} from "./session-transcript-worker.types.js";
import { collectSessionEntryLookupKeys } from "./store-entry.js";
import { freezeTranscriptSnapshot } from "./transcript-snapshot.js";
import {
  captureSessionTranscriptTargetBinding,
  sameSessionTranscriptTargetBinding,
  type CapturedSessionTranscriptTargetBinding,
} from "./transcript-target-binding.js";
import {
  readOwnedSessionTranscriptEntry,
  readOwnedSessionTranscriptState,
} from "./transcript-write-context.js";

type PendingHydration = {
  promise: Promise<PreparedSessionTranscriptHydration>;
  result?: PreparedSessionTranscriptHydration;
  signal?: AbortSignal;
};
const pendingHydrations = new WeakMap<SessionHistoryWorkerLane, Map<string, PendingHydration>>();

export type SessionTranscriptHydrationReuse = {
  target: SessionTranscriptRuntimeTarget;
  identity: DatabaseFileIdentity;
  workerIncarnation: string;
  admission: ReturnType<typeof resolveSessionTranscriptReadFence>;
  snapshot: Extract<PreparedSessionTranscriptHydration, { kind: "bounded" }>["snapshot"];
};

function ownHydration(prepared: PreparedSessionTranscriptHydration) {
  freezeTranscriptSnapshot(prepared.snapshot);
  if (prepared.kind === "bounded") {
    delete prepared.residentRows;
    freezeTrustedJsonSnapshot(prepared.transcript);
  }
  return Object.freeze(prepared);
}

type SessionTranscriptHydrationReader = {
  target: CapturedSessionTranscriptTargetBinding;
  assertCurrent: () => void;
  read: (options?: { compaction?: true }) => Promise<PreparedSessionTranscriptHydration>;
  readCohort?: (
    selection: NonNullable<SessionEntryCohortRequest["transcript"]>,
    consume: (prepared: PreparedSessionTranscriptHydration) => void,
    readBeforeWriteSettlement?: boolean,
    reuse?: SessionTranscriptHydrationReuse,
  ) => Promise<void>;
  readCurrentTurnEntry: (
    request: SessionTranscriptCurrentTurnEntryRequest,
  ) => Promise<SessionTranscriptCurrentTurnEntryRead>;
  readMaintenance: (
    request: SessionTranscriptMaintenanceRead,
  ) => Promise<SessionActorMemoryHistoryReads["session.history.maintenance"]["output"]>;
  readRecentActiveEvents: (
    maxEvents: number,
  ) => Promise<SessionActorMemoryHistoryReads["session.history.recent-active-events"]["output"]>;
  readLatestActiveMessage: () => Promise<
    SessionActorMemoryHistoryReads["session.history.latest-active-message"]["output"]
  >;
};

export function prepareSessionTranscriptHydration(
  source: SessionTranscriptRuntimeTarget & { env?: NodeJS.ProcessEnv },
  limits?: SessionTranscriptContextSelection,
  signal?: AbortSignal,
  lane?: SessionHistoryWorkerLane,
): SessionTranscriptHydrationReader {
  const caller = getSessionTranscriptHydrationCaller();
  const memory = captureSessionActorTranscriptRead(source, signal);
  if (memory) {
    const version = () => ({ generation: null, rawSeq: null, updatedAt: null });
    return {
      target: memory.target,
      assertCurrent: memory.assertCurrent,
      read: async (options) => {
        if (!memory.missing) {
          const prepared = await memory.read("session.history.hydrate", { limits });
          if (options?.compaction && prepared.kind === "bounded") {
            const { resolveCurrentSessionPrimaryConversation } =
              await import("./conversation-registry.js");
            const entry = memory.currentEntry();
            prepared.compaction = {
              sessionTarget: memory.target,
              entry,
              runtimeEntry: entry,
              primaryConversation: await resolveCurrentSessionPrimaryConversation(memory.target),
            };
          }
          return ownHydration(prepared);
        }
        memory.assertCurrent();
        return ownHydration(
          limits
            ? {
                kind: "bounded",
                snapshot: {
                  activeLeafEntryId: null,
                  version: version(),
                  events: [],
                  opaqueParents: new Map(),
                  parents: new Map(),
                  firstKeptRanges: new Map(),
                  persistedSuffixStartSeq: 0,
                  boundaryCount: 0,
                  serializedBytes: 0,
                  totalEvents: 0,
                  transcriptMutationAt: null,
                  truncated: false,
                  completeActivePath: true,
                },
                ...(options?.compaction
                  ? {
                      compaction: {
                        sessionTarget: memory.target,
                        entry: undefined,
                        runtimeEntry: undefined,
                        primaryConversation: undefined,
                      },
                    }
                  : {}),
              }
            : {
                kind: "full",
                snapshot: { events: [], eventJson: [], eventSeqs: [], version: version() },
              },
        );
      },
      readCurrentTurnEntry: async (request) => {
        if (!memory.missing) {
          return memory.read("session.history.current-turn-entry", request);
        }
        memory.assertCurrent();
        return { kind: "current-turn-entry", version: version() };
      },
      readMaintenance: async (request) => {
        if (!memory.missing) {
          return memory.read("session.history.maintenance", { request });
        }
        memory.assertCurrent();
        return {
          kind: "transcript-maintenance",
          ...(request.operation === "code-mode-store" && request.leafEntryId === null
            ? { store: { writes: new Map(), incremental: false } }
            : {}),
          ...(request.operation === "custom-branch" && request.leafEntryId === null
            ? { events: [] }
            : {}),
        };
      },
      readRecentActiveEvents: async (maxEvents) => {
        if (!memory.missing) {
          return memory.read("session.history.recent-active-events", { maxEvents });
        }
        memory.assertCurrent();
        return [];
      },
      readLatestActiveMessage: async () => {
        if (!memory.missing) {
          return memory.read("session.history.latest-active-message", {});
        }
        memory.assertCurrent();
        return undefined;
      },
    };
  }
  const target = captureSessionTranscriptTargetBinding(source);
  const selectedTarget = { ...target };
  const contextLimits = limits ? { ...limits } : undefined;
  const receipt = resolveSessionTranscriptReadFence(target);
  const admission = receipt ? { ...receipt } : undefined;
  signal?.throwIfAborted();
  const readInOwner = async <T>(
    readInWorker: (
      owner: SessionHistoryWorkerDatabase,
      resolvedScope: ResolvedTranscriptReadScope,
      assertCurrent: () => void,
      workerIncarnation: string | undefined,
    ) => Promise<T>,
  ): Promise<T> => {
    signal?.throwIfAborted();
    const { assertGenerationCurrent, ...resolvedScope } = await prepareSqliteTranscriptReadScope(
      target,
      signal,
    );
    const assertSource = () => {
      signal?.throwIfAborted();
      assertGenerationCurrent?.();
    };
    assertSource();
    const options = toDatabaseOptions(resolvedScope);
    const databasePath = resolveOpenClawAgentSqlitePath(options);
    await revalidateAgentDatabaseTerminalOpenAsync(databasePath, assertSource, signal);
    try {
      const result = await withSessionHistoryWorkerDatabase(
        options,
        async (owner) => {
          const assertReadCurrent = () => {
            assertSource();
            owner.assertCurrent();
          };
          try {
            return await readRestoredSessionTranscriptInWorker(
              { scope: target, resolved: resolvedScope, owner, assertCurrent: assertReadCurrent },
              () =>
                readInWorker(
                  owner,
                  resolvedScope,
                  assertReadCurrent,
                  assertGenerationCurrent?.incarnation,
                ),
            );
          } finally {
            owner.assertCurrent();
          }
        },
        lane,
      );
      assertSource();
      return result;
    } finally {
      assertAgentDatabaseTerminalOpenAllowed(databasePath);
    }
  };
  const readState = (resolved?: ResolvedTranscriptReadScope) =>
    readOwnedSessionTranscriptState(target) ??
    (resolved?.sessionKey
      ? readSessionActorTranscriptStateFromReplica({
          path: resolveOpenClawAgentSqlitePath(toDatabaseOptions(resolved)),
          sessionId: resolved.sessionId,
          sessionKey: resolved.sessionKey,
        })
      : undefined);
  const retainedRead = (
    selection?: NonNullable<SessionEntryCohortRequest["transcript"]>,
    resolved?: ResolvedTranscriptReadScope,
  ) => {
    if (!contextLimits || "compaction" in contextLimits) {
      return undefined;
    }
    const hot = readState(resolved);
    if (!hot) {
      return undefined;
    }
    if (
      selection &&
      (selection.sessionKey !== hot.target.sessionKey ||
        selection.entryIds.length > MAX_SESSION_ROW_FACTS_KEYS)
    ) {
      return undefined;
    }
    const retained = readSessionActorTranscriptReplica(hot);
    const prepared = readSessionActorTranscriptContext(retained, hot, contextLimits, admission);
    if (!prepared) {
      return undefined;
    }
    const databasePath =
      hot.target.database.kind === "file" ? hot.target.database.nativeLocation : target.storePath;
    observeSessionTranscriptDatabase(selectedTarget, databasePath);
    runWithSessionTranscriptReadFence(admission, () =>
      resolveSqliteSessionTranscriptReadFence({
        database: { path: databasePath },
        ...target,
      }),
    );
    if (selection) {
      const transcript = readSessionActorTranscriptAnchors(
        hot,
        { agentId: target.agentId, path: databasePath, sessionId: target.sessionId },
        selection,
        retained?.tail,
        retained?.anchors,
      );
      if (!transcript) {
        return undefined;
      }
      return ownHydration({ ...prepared, transcript });
    }
    return prepared;
  };
  const retainRead = (
    prepared: PreparedSessionTranscriptHydration,
    resolved?: ResolvedTranscriptReadScope,
  ) => {
    if (prepared.kind !== "bounded" || !contextLimits || "compaction" in contextLimits) {
      return;
    }
    const hot = readState(resolved);
    if (!hot) {
      return;
    }
    const retained = seedSessionActorTranscriptContext(
      readSessionActorTranscriptReplica(hot),
      hot,
      prepared,
      contextLimits,
      admission,
    );
    if (retained) {
      retainSessionActorTranscriptReplica(hot, retained);
    }
  };
  const readPrepared = async (
    owner: SessionHistoryWorkerDatabase,
    input: Parameters<SessionHistoryWorkerDatabase["readTranscript"]>[0],
    assertCurrent: () => void,
    workerIncarnation: string | undefined,
    readerLane = lane ?? historyLane,
    reuse?: SessionTranscriptHydrationReuse,
  ): Promise<PreparedSessionTranscriptHydration> => {
    const resolved = input.resolvedScope;
    const databasePath = resolveOpenClawAgentSqlitePath(toDatabaseOptions(resolved));
    observeSessionTranscriptDatabase(selectedTarget, databasePath);
    const retained = input.compaction ? undefined : retainedRead(input.transcript, resolved);
    if (retained) {
      return retained;
    }
    if (!contextLimits || "compaction" in contextLimits || input.compaction) {
      return owner.readTranscript(input, signal);
    }
    const selection = input.transcript;
    if (
      reuse &&
      reuse.workerIncarnation === workerIncarnation &&
      input.expectedIdentity &&
      input.expectedIdentity.key === reuse.identity.key &&
      input.expectedIdentity.birthtime === reuse.identity.birthtime &&
      selection?.replayValidation &&
      selection.sessionKey === resolved.sessionKey &&
      reuse.admission === receipt &&
      sameSessionTranscriptTargetBinding(reuse.target, selectedTarget)
    ) {
      try {
        const transcript = await owner.readAnchors(
          {
            resolved: { ...resolved, sessionKey: selection.sessionKey },
            expectedIdentity: input.expectedIdentity,
            preparedEntry: input.preparedEntry,
            selection: { ...selection, contextValidation: { version: reuse.snapshot.version } },
          },
          signal,
        );
        if (transcript.contextValidated && transcript.replayValidated === "current") {
          return ownHydration({ kind: "bounded", snapshot: reuse.snapshot, transcript });
        }
      } catch (error) {
        if (!(error instanceof SessionTranscriptReadFenceError)) {
          throw error;
        }
      }
    }
    const load = async () => {
      const hot = readState(resolved);
      const held =
        hot && readHeldSessionActorTranscriptRows(readSessionActorTranscriptReplica(hot), hot);
      const read = await owner.readTranscript(
        held ? { ...input, held: held.entries } : input,
        signal,
      );
      return held && read.kind === "bounded" ? restoreHeldTranscriptEntries(read, held.rows) : read;
    };
    const consume = (prepared: PreparedSessionTranscriptHydration, shared?: PendingHydration) => {
      assertCurrent();
      retainRead(prepared, resolved);
      if (!shared) {
        return ownHydration(prepared);
      }
      shared.result ??= ownHydration({ ...prepared });
      return shared.result;
    };
    const admittedSource = getSqliteDatabaseAdmissionSourceForPath(databasePath);
    const preparedSource = await prepareSqliteDatabaseAdmissionAsync({
      location: databasePath,
      identity: admittedSource && {
        ...admittedSource.identity,
        canonicalPath: admittedSource.canonicalPath,
      },
      expectedIdentity: input.expectedIdentity,
      assertCurrent,
    });
    if (!preparedSource?.key.startsWith("file:")) {
      return consume(await load());
    }
    const revision = readSqliteDatabaseScopedWriteTokenForPath(
      databasePath,
      [
        ...(resolved.sessionKey ? collectSessionEntryLookupKeys(resolved.sessionKey) : []),
        sqliteSessionIdWriteScope(resolved.sessionId),
      ],
      preparedSource,
    );
    if (!revision) {
      return consume(await load());
    }
    const pending = pendingHydrations.get(readerLane) ?? new Map<string, PendingHydration>();
    pendingHydrations.set(readerLane, pending);
    const key = JSON.stringify({ ...input, caller: undefined, revision, workerIncarnation });
    let shared = pending.get(key);
    if (!shared) {
      const promise = load();
      shared = { promise, signal };
      pending.set(key, shared);
      const forget = () => pending.delete(key);
      void promise.then(forget, forget);
    }
    let prepared: PreparedSessionTranscriptHydration;
    try {
      prepared = await racePromiseWithAbortSignal(
        shared.promise,
        signal,
        (aborted) => aborted.reason,
      );
    } catch (error) {
      signal?.throwIfAborted();
      if (shared.signal?.aborted && shared.signal !== signal) {
        return readPrepared(owner, input, assertCurrent, workerIncarnation, readerLane);
      }
      throw error;
    }
    return consume(prepared, shared);
  };
  const read: SessionTranscriptHydrationReader["read"] = async (options) => {
    signal?.throwIfAborted();
    const retained = options?.compaction ? undefined : retainedRead();
    if (retained) {
      return retained;
    }
    return readInOwner<PreparedSessionTranscriptHydration>(
      (owner, resolvedScope, assertCurrent, workerIncarnation) =>
        readPrepared(
          owner,
          {
            target,
            resolvedScope,
            limits: contextLimits,
            admission,
            caller,
            ...options,
          },
          assertCurrent,
          workerIncarnation,
        ),
    );
  };
  const readCohort: SessionTranscriptHydrationReader["readCohort"] = contextLimits
    ? (selection, consume, readBeforeWriteSettlement, reuse) => {
        return withSessionTranscriptReadSource(
          target,
          async ({
            scope,
            resolved,
            owner,
            expectedIdentity,
            workerIncarnation,
            assertCurrent: assertSource,
          }) => {
            assertSource();
            const database = {
              agentId: resolved.databaseAgentId ?? resolved.agentId,
              path: scope.storePath,
              env: scope.env,
              expectedIdentity,
            };
            await readRestoredSessionTranscriptInWorker(
              { scope, resolved, owner, assertCurrent: assertSource },
              () =>
                readSessionTranscriptCohort(
                  database,
                  resolved,
                  () =>
                    readPrepared(
                      owner,
                      {
                        target: scope,
                        resolvedScope: resolved,
                        expectedIdentity,
                        limits: contextLimits,
                        admission,
                        transcript: selection,
                        preparedEntry: readOwnedSessionTranscriptEntry(target),
                        caller,
                      },
                      assertSource,
                      workerIncarnation,
                      sessionStoreLane,
                      reuse,
                    ),
                  (prepared) => {
                    observeSessionTranscriptDatabase(selectedTarget, database.path);
                    const consumed = consume(prepared);
                    if (isPromiseLike(consumed)) {
                      void Promise.resolve(consumed).catch(() => {});
                      throw new Error("Transcript cohort consumers must remain synchronous");
                    }
                  },
                  assertSource,
                  signal,
                  "history.hydration",
                  readBeforeWriteSettlement,
                ),
            );
          },
          signal,
          sessionStoreLane,
        );
      }
    : undefined;
  const readCurrentTurnEntry = (
    input: SessionTranscriptCurrentTurnEntryRequest,
  ): Promise<SessionTranscriptCurrentTurnEntryRead> => {
    const request = {
      entryId: input.entryId,
      version: { ...input.version },
      includeEntry: input.includeEntry,
      allowLaterAppends: input.allowLaterAppends,
    };
    return readInOwner((owner, resolvedScope) =>
      owner.readCurrentTurnEntry({ ...request, target, resolvedScope, admission }, signal),
    );
  };
  const readMaintenance = (request: SessionTranscriptMaintenanceRead) =>
    readInOwner((owner, resolvedScope) =>
      owner.readMaintenance({ target, resolvedScope, admission, request }, signal),
    );
  const readRecentActiveEvents = (maxEvents: number) =>
    readInOwner((owner, resolvedScope) =>
      owner.readRecentActiveEvents({ target, resolvedScope, maxEvents, admission }, signal),
    );
  const readLatestActiveMessage = () =>
    readInOwner((owner, resolvedScope) =>
      owner.readLatestActiveMessage({ target, resolvedScope, admission }, signal),
    );
  return {
    target: selectedTarget,
    read,
    readCohort,
    readCurrentTurnEntry,
    readMaintenance,
    readRecentActiveEvents,
    readLatestActiveMessage,
    assertCurrent: () => signal?.throwIfAborted(),
  };
}
