import { isPromiseLike } from "@openclaw/normalization-core/promise-like";
import { err, ok, type Result } from "@openclaw/normalization-core/result";
import { normalizeAgentId } from "../../routing/session-key.js";
import { isArtifactPreservingStateRead } from "../../state/artifact-preserving-state-reads.js";
import type { AgentDatabaseRegistryChange } from "../../state/openclaw-agent-db-contract.js";
import { resolveOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import { isInternalSessionEffectsKey } from "./internal-session-key.js";
import { resolveSessionLifecycleTimestampsWithHeader } from "./lifecycle-timestamps.js";
import { matchesPluginHostCleanupSession } from "./plugin-host-cleanup.js";
import {
  assertMemoryExactReadSource,
  captureMemoryExactSessionReader,
} from "./session-accessor.memory-exact-read.js";
import { resolveSqliteSessionKey } from "./session-accessor.sqlite-scope.js";
import type {
  SessionAccessScope,
  SessionEntryReadScope,
  SessionEntryReadOnlyWorkerScope,
  SessionEntrySummary,
} from "./session-accessor.types.js";
import { readAdmittedSessionEntry } from "./session-entry-read-admitted.js";
import { readSessionEntryListing, readSessionEntryPages } from "./session-entry-read-pages.js";
import {
  captureSessionEntryReadScope,
  captureSessionEntryWorkerRequest,
} from "./session-entry-read-request.js";
import type {
  SessionEntryWorkerRead,
  PreparedSessionEntryWorkerRead,
  SessionStoreWorkerReadInput,
  SessionStoreWorkerReadScope,
  SessionEntryReadSourcePreparation,
  SessionEntryCohortReadOptions,
  SessionEntryCohortReader,
  SessionEntrySummaryWorkerRead,
} from "./session-entry-read-runtime.types.js";
import { assertCapturedSessionEntryReadSource } from "./session-entry-read-source.js";
import type {
  SessionEntryListWorkerResult,
  SessionEntryReadWorkerResult,
  SessionExactEntriesWorkerResult,
} from "./session-entry-read.types.js";
import { sessionMemberSharingFacts } from "./session-member-access-facts.js";
import type {
  SessionStoreReadCandidate,
  SessionStoreReadCustody,
} from "./session-store-read-candidates.js";
import { prepareSessionStoreReaderCandidates } from "./session-store-target-runtime.js";
import type { SessionStoreWorkerReader } from "./session-store-worker-reader.types.js";
import {
  sessionStoreLane,
  prepareSessionStoreCandidatesInWorker,
  type SessionHistoryWorkerLane,
} from "./session-transcript-worker-resources.js";
import { captureSessionTranscriptStorageEnvironment } from "./transcript-target-binding.js";
import type { InternalSessionEntry as SessionEntry } from "./types.js";

export type SessionEntryReadWorkerOwner = {
  kind: "incognito" | "file" | "unresolved";
  assertCurrent: () => void;
  scope?: SessionEntryReadOnlyWorkerScope;
  source?: SessionEntryReadWorkerResult["source"];
  selectedStore?: Readonly<Pick<SessionStoreReadCandidate, "path" | "physicalPath">>;
  readCustody?: SessionStoreReadCustody;
  onRegistryChange?: (change: AgentDatabaseRegistryChange) => void;
  refreshBeforeDispatch?: (assertRetainedTarget: () => void) => Promise<void>;
  revalidateTarget?: () => Promise<void>;
};

/** Retain the original logical source through its asynchronous consumer and owned effects. */
export async function withSessionEntryReadOnlyInWorker<T>(
  input: SessionEntryReadScope,
  assertCallerCurrent: () => void,
  consume: (
    read: Result<SessionEntry | undefined, unknown>,
    owner: SessionEntryReadWorkerOwner,
  ) => Promise<T>,
  prepareSource?: SessionEntryReadSourcePreparation,
  lane?: SessionHistoryWorkerLane,
): Promise<T> {
  const memory = captureMemoryExactSessionReader(input, assertCallerCurrent);
  if (memory) {
    return consume(ok(memory.read(input.sessionKey, input.projection)), {
      kind: "incognito",
      assertCurrent: () => memory.assertCurrent(),
      source: memory.source,
    });
  }
  const { scope, agentId } = captureSessionEntryReadScope(input);
  assertCallerCurrent();
  const consumeRead = async (
    read: Result<SessionEntry | undefined, unknown>,
    owner: SessionEntryReadWorkerOwner,
  ) => {
    assertCallerCurrent();
    const value = await consume(read, owner);
    assertCallerCurrent();
    return value;
  };
  const onReadError = (error: unknown) =>
    consumeRead(err(error), { kind: "unresolved", assertCurrent: assertCallerCurrent });
  const storePath =
    scope.storePath || (agentId && resolveOpenClawAgentSqlitePath({ agentId, env: scope.env }));
  if (!storePath) {
    return onReadError(new Error("Cannot resolve SQLite session scope without an agent id"));
  }
  return withSessionStoreReaderInWorker(
    { ...scope, agentId, storePath },
    async ({ reader, database, continuation, logicalAgentId, ...owner }) => {
      // Keep live caller signals and callbacks out of request sizing and worker transport.
      const readScope = {
        agentId: logicalAgentId,
        databaseAgentId: database.agentId,
        storePath: database.path,
        env: database.env,
        sessionKey: scope.sessionKey,
        clone: scope.clone,
        defaultAgentId: scope.defaultAgentId,
        hydrateSkillPromptRefs: scope.hydrateSkillPromptRefs,
        readConsistency: scope.readConsistency,
        projection: scope.projection,
      };
      const { readSessionEntryWithRetainedFacts } =
        await import("./session-entry-read-runtime.execution.js");
      const read = await readSessionEntryWithRetainedFacts(database, readScope, () =>
        reader.readEntryResult({ scope: readScope, continuation }),
      );
      owner.assertCurrent();
      const value = await consumeRead(read, {
        ...owner,
        kind: "file",
        scope: readScope,
        source: read.source,
      });
      owner.assertCurrent();
      return value;
    },
    {
      backing: true,
      lane: lane ?? sessionStoreLane,
      dataOnly: true,
      logical: { assertCurrent: assertCallerCurrent, onReadError },
      prepareSource,
    },
  );
}

/** Return entry data only after the retained physical reader has finished its currentness checks. */
export function readSessionEntryReadOnlyInWorker(
  input: SessionEntryReadScope,
  assertCallerCurrent: () => void = () => {},
  reader?: SessionEntryCohortReader,
  lane?: SessionHistoryWorkerLane,
): Promise<SessionEntry | undefined> {
  if (reader) {
    return readAdmittedSessionEntry(reader, input, assertCallerCurrent);
  }
  return withSessionEntryReadOnlyInWorker(
    input,
    assertCallerCurrent,
    async (read) => {
      if (!read.ok) {
        throw read.error;
      }
      return read.value;
    },
    undefined,
    lane,
  );
}

/** Resolve a current transcript identity in the selected store without loading its siblings. */
export async function readSessionEntryByIdReadOnlyInWorker(
  input: Omit<SessionEntryReadScope, "sessionKey"> & {
    sessionId: string;
    orderBy?: "updatedAt";
  },
): Promise<SessionEntrySummary | undefined> {
  const { sessionId, orderBy } = input;
  const memory = captureMemoryExactSessionReader(input);
  if (memory) {
    return memory.readById(sessionId, input.projection, orderBy);
  }
  const { scope, agentId } = captureSessionEntryReadScope({ ...input, sessionKey: "" });
  const storePath =
    scope.storePath || (agentId && resolveOpenClawAgentSqlitePath({ agentId, env: scope.env }));
  if (!storePath) {
    throw new Error("Cannot resolve SQLite session scope without an agent id");
  }
  return withSessionStoreReaderInWorker(
    { ...scope, agentId, storePath },
    async ({ reader, database, continuation, assertCurrent }) => {
      const read = await reader.readExactEntries({
        selection: { kind: "session-id", sessionId, orderBy },
        projection: "full",
        env: database.env,
        continuation,
      });
      assertCurrent();
      return read.entries[0];
    },
    { backing: true, dataOnly: true },
  );
}

/** Envelope timestamps are descriptive reads; missing stores remain absent. */
export async function readSessionUpdatedAtInWorker(input: SessionAccessScope) {
  const entry = await readSessionEntryReadOnlyInWorker({ ...input, projection: "list" });
  return entry?.updatedAt;
}

export { readSessionEntryInWorker } from "./session-entry-read-writable.js";

/** Retain one metadata inventory; the worker checks its native revision before reusing it. */
export function createSessionEntryListReader(
  input: Pick<SessionStoreWorkerReadScope, "agentId" | "storePath" | "env">,
) {
  const memory = captureMemoryExactSessionReader(input);
  if (memory) {
    return async () => ({
      entries: memory.entries("list"),
      assertCurrent: () => memory.assertCurrent(),
    });
  }
  const scope = {
    ...input,
    env: captureSessionTranscriptStorageEnvironment(input.env ?? process.env),
  };
  let snapshot: SessionEntryListWorkerResult = { kind: "session-entry-list", entries: [] };
  let pending:
    | Promise<{
        entries: SessionEntryListWorkerResult["entries"];
        assertCurrent: () => void;
      }>
    | undefined;
  return () =>
    (pending ??= withSessionStoreReaderInWorker(
      scope,
      async (owner) => {
        const { database } = owner;
        const result = await readSessionEntryListing(
          owner,
          {
            agentId: database.agentId,
            storePath: database.path,
            env: database.env,
            projection: "list",
            includeParticipants: false,
            hydrateSkillPromptRefs: false,
          },
          snapshot.revision,
        );
        if (!result.unchanged) {
          snapshot = result;
        }
        const source = result.source;
        return {
          entries: snapshot.entries,
          // The worker lifetime ends on return. Retain only the physical source fence.
          assertCurrent: () => {
            if (source) {
              assertCapturedSessionEntryReadSource(source);
            }
          },
        };
      },
      { backing: true, dataOnly: true, capturePhysicalSource: true, lane: sessionStoreLane },
    ).finally(() => {
      pending = undefined;
    }));
}

/** Read descriptive summaries through the original store selection and reader lifetime. */
export async function readSessionEntrySummariesInWorker(
  input: SessionEntrySummaryWorkerRead & {
    restartRecovery?: {
      select: (summary: SessionEntrySummary) => boolean;
      signal: AbortSignal;
    };
  },
) {
  const { restartRecovery, readConsistency, sessionId, spawnedBy, includeParticipants } = input;
  // Capture the borrowed keys before selecting a store or awaiting worker admission.
  const keySelection = input.keySelection && structuredClone(input.keySelection);
  const sessionKeys = input.sessionKeys?.slice();
  const fields = input.fields?.slice();
  const cleanup = input.cleanup && { ...input.cleanup, slotKeys: input.cleanup.slotKeys.slice() };
  const memory = captureMemoryExactSessionReader(input);
  if (memory) {
    return memory.entries("list", keySelection).filter(({ sessionKey, entry }) => {
      if (restartRecovery) {
        return restartRecovery.select({ sessionKey, entry });
      }
      return (
        matchesPluginHostCleanupSession(sessionKey, entry, cleanup?.sessionKey) &&
        (spawnedBy === undefined || entry.spawnedBy === spawnedBy) &&
        ((sessionId === undefined && !sessionKeys) ||
          entry.sessionId === sessionId ||
          sessionKeys?.includes(sessionKey))
      );
    });
  }
  const { scope } = captureSessionEntryReadScope({ ...input, sessionKey: "" });
  return withSessionStoreReaderInWorker(
    { ...input, env: scope.env, storePath: scope.storePath ?? input.storePath },
    async (source) => {
      const { database } = source;
      const listScope = {
        agentId: database.agentId,
        storePath: database.path,
        env: database.env,
        projection: "list" as const,
        cleanup,
        fields,
        keySelection,
        sessionKeys,
        sessionId,
        spawnedBy,
        includeParticipants,
        hydrateSkillPromptRefs: false,
        readConsistency,
        restartRecovery: restartRecovery && (true as const),
      };
      const entries: SessionEntrySummary[] = [];
      for await (const page of readSessionEntryPages(source, listScope, {
        signal: restartRecovery?.signal,
      })) {
        for (const summary of page.entries) {
          if (!restartRecovery || restartRecovery.select(summary)) {
            entries.push(summary);
          }
        }
      }
      return entries;
    },
    { backing: true, dataOnly: true },
  );
}

/** Keep every discovered database and original admission alive through one synchronous consumer. */
export async function withSessionEntriesFromStoresInWorker<T>(
  inputs: readonly SessionEntryWorkerRead[],
  consume: (reads: readonly PreparedSessionEntryWorkerRead[]) => T,
  options?: SessionEntryCohortReadOptions,
): Promise<T> {
  options?.signal?.throwIfAborted();
  const custody = [...new Set(inputs.flatMap((input) => input.readCustody ?? []))];
  const prepareCaller = options?.prepareConsume;
  const prepareSource = options?.prepareSource;
  const onReadAdmitted = options?.onReadAdmitted;
  const signal = options?.signal;
  const prepareConsume =
    custody.length > 0
      ? async () => {
          await prepareCaller?.();
          await prepareSessionStoreCandidatesInWorker(
            {
              validate: { readCustody: custody, candidates: [], sources: [] },
            },
            capturedInputs.every((input) => input.pointRead) ? true : undefined,
          );
        }
      : prepareCaller;
  const originalInputs = [...inputs];
  const capturedInputs: SessionEntryWorkerRead[] = originalInputs.map((input) => {
    const captured: SessionEntryWorkerRead = {
      ...input,
      env: captureSessionTranscriptStorageEnvironment(input.env ?? process.env),
      snapshotFields: input.snapshotFields?.slice(),
      preparedSource: input.preparedSource && { ...input.preparedSource },
    };
    if (captured.selection) {
      captured.selection =
        captured.selection.kind === "children"
          ? { ...captured.selection, parentSessionKeys: [...captured.selection.parentSessionKeys] }
          : { ...captured.selection };
    } else {
      captured.sessionKeys = [...captured.sessionKeys];
    }
    return captured;
  });
  if (options?.ordered && !capturedInputs.some((input) => captureMemoryExactSessionReader(input))) {
    const captureStore = (input: SessionEntryWorkerRead) =>
      captureSessionStoreWorkerRead<never>(input, {
        lane: sessionStoreLane,
        prepareSource: prepareSource?.bind(options, originalInputs[capturedInputs.indexOf(input)]!),
      });
    const firstInput = capturedInputs[0];
    const firstStore = firstInput && captureStore(firstInput);
    const { withOrderedSessionEntriesInWorker } =
      await import("./session-entry-read-runtime.execution.js");
    return withOrderedSessionEntriesInWorker(capturedInputs, consume, {
      readStore: (input, read) =>
        withCapturedSessionStoreReader(
          firstStore && input === firstInput ? firstStore : captureStore(input),
          read,
        ),
      onReadAdmitted,
      prepareConsume,
      signal,
    });
  }
  const reads: PreparedSessionEntryWorkerRead[] = [];
  const enter = async (index: number): Promise<T> => {
    const input = capturedInputs[index];
    if (input) {
      return withSessionEntriesFromStoreInWorker(
        input,
        async (read) => {
          reads.push(read);
          try {
            return await enter(index + 1);
          } finally {
            reads.pop();
          }
        },
        false,
        prepareSource && ((...source) => prepareSource(originalInputs[index]!, ...source)),
        signal,
      );
    }
    if (prepareConsume) {
      await prepareConsume();
    }
    signal?.throwIfAborted();
    for (const read of reads) {
      read.assertCurrent();
    }
    const result = consume(reads);
    if (isPromiseLike(result)) {
      void Promise.resolve(result).catch(() => {});
      throw new Error("Session entry read consumers must remain synchronous");
    }
    return result;
  };
  return enter(0);
}

/** The ordinary return API returns data, never a retained authority claim. */
export function readSessionEntriesFromStoreInWorker(
  input: SessionEntryWorkerRead,
  /** Register keyed publication custody after source selection, before the row-read yield. */
  prepareSource?: SessionEntryReadSourcePreparation,
) {
  return withSessionEntriesFromStoreInWorker(
    input,
    async (read) => read.result,
    true,
    prepareSource,
  );
}

export async function withSessionEntriesFromStoreInWorker<T>(
  input: SessionEntryWorkerRead,
  consume: (read: PreparedSessionEntryWorkerRead) => Promise<T>,
  dataOnly = false,
  prepareSource?: SessionEntryReadSourcePreparation,
  signal?: AbortSignal,
): Promise<T> {
  signal?.throwIfAborted();
  const memory = captureMemoryExactSessionReader(input);
  if (memory) {
    assertMemoryExactReadSource(input.preparedSource, memory.source);
    const projection =
      input.snapshotFields ?? (!input.projection || input.projection === "full" ? "full" : "list");
    const selection = input.selection;
    let entries: SessionEntrySummary[];
    if (!selection) {
      entries = input.sessionKeys.flatMap((key) => {
        const sessionKey = resolveSqliteSessionKey(key, memory.agentId);
        const entry = memory.read(sessionKey, projection);
        return entry ? [{ sessionKey, entry }] : [];
      });
    } else if (selection.kind === "session-id") {
      const selected = memory.readById(selection.sessionId, projection, selection.orderBy);
      entries = selected ? [selected] : [];
    } else if (selection.kind === "children") {
      entries = memory.children(selection.parentSessionKeys, projection);
    } else {
      entries = memory
        .entries(projection)
        .filter(
          ({ sessionKey, entry }) =>
            !isInternalSessionEffectsKey(sessionKey) &&
            (selection.kind === "label"
              ? entry.label === selection.label
              : sessionKey === selection.sessionIdOrKey ||
                entry.sessionId === selection.sessionIdOrKey),
        );
      entries.sort((left, right) =>
        left.sessionKey < right.sessionKey ? -1 : left.sessionKey > right.sessionKey ? 1 : 0,
      );
    }
    const facts = new Map(entries.map(({ sessionKey }) => [sessionKey, memory.facts(sessionKey)]));
    const database = { agentId: memory.agentId, path: memory.path, env: input.env ?? process.env };
    const result: SessionExactEntriesWorkerResult = {
      kind: "session-exact-entries",
      entries,
      source: memory.source,
      lifecycleTimestamps: resolveSessionLifecycleTimestampsWithHeader({
        entry: entries.find(({ sessionKey }) => sessionKey === input.lifecycleSessionKey)?.entry,
        readHeader: () => undefined,
      }),
      ...(input.includeMembers
        ? { members: Object.fromEntries([...facts].map(([key, value]) => [key, value.members])) }
        : {}),
      ...(input.includeParticipantRecords
        ? {
            participantRecords: Object.fromEntries(
              [...facts].map(([key, value]) => [key, value.participants]),
            ),
          }
        : {}),
      ...(input.includeAuthorization && memory.source
        ? {
            databaseIdentity: {
              identity: memory.source.databaseIdentity,
              incarnation: memory.source.databaseIdentity,
              filename: memory.path,
            },
          }
        : {}),
      ...(input.projection === "sharing" && memory.source
        ? {
            sharing: {
              source: database,
              databaseIdentity: memory.source.databaseIdentity,
              placeholders: [],
              members: [...facts].map(([key, value]) =>
                sessionMemberSharingFacts(key, value.members),
              ),
            },
          }
        : {}),
    };
    return consume({ result, database, assertCurrent: () => memory.assertCurrent() });
  }
  const request = captureSessionEntryWorkerRequest(input);
  return withSessionStoreReaderInWorker(
    input,
    async ({ reader, database, continuation, assertCurrent }) => {
      assertCurrent();
      const { readSessionEntriesWithRetainedFacts } =
        await import("./session-entry-read-runtime.execution.js");
      const result = await readSessionEntriesWithRetainedFacts(database, request, () =>
        reader.readExactEntries({ ...request, env: database.env, continuation }, signal),
      );
      signal?.throwIfAborted();
      assertCurrent();
      return consume({ result, database, assertCurrent });
    },
    { backing: input.projection === "list", lane: sessionStoreLane, dataOnly, prepareSource },
  );
}

export async function withSessionStoreReaderInWorker<T>(
  input: SessionStoreWorkerReadInput,
  read: (source: SessionStoreWorkerReader) => Promise<T>,
  options: SessionStoreReaderOptions<T> = {},
): Promise<T> {
  return withCapturedSessionStoreReader(captureSessionStoreWorkerRead(input, options), read);
}

async function withCapturedSessionStoreReader<T>(
  captured: CapturedSessionStoreWorkerRead<T>,
  read: (source: SessionStoreWorkerReader) => Promise<T>,
): Promise<T> {
  const { withCapturedSessionStoreReaderInWorker } =
    await import("./session-entry-read-runtime.execution.js");
  return withCapturedSessionStoreReaderInWorker(captured, read);
}

export type SessionStoreReaderOptions<T> = {
  backing?: boolean;
  lane?: SessionHistoryWorkerLane;
  dataOnly?: boolean;
  logical?: { assertCurrent?: () => void; onReadError?: (error: unknown) => Promise<T> };
  prepareSource?: SessionEntryReadSourcePreparation;
  /** Retain existing-file identity across caller preparation and final data disclosure. */
  capturePhysicalSource?: boolean;
};

/** Capture the original read and begin its existing selection before loading execution code. */
function captureSessionStoreWorkerRead<T>(
  input: SessionStoreWorkerReadInput,
  {
    backing = false,
    lane,
    dataOnly = false,
    logical,
    prepareSource,
    capturePhysicalSource = false,
  }: SessionStoreReaderOptions<T> = {},
) {
  const env = captureSessionTranscriptStorageEnvironment(input.env ?? process.env);
  const agentId = input.agentId === undefined ? undefined : normalizeAgentId(input.agentId);
  const storePath = input.storePath;
  const preparedSource = input.preparedSource && { ...input.preparedSource };
  const readLane = lane ?? (input.projection === "sharing" ? sessionStoreLane : undefined);
  preparedSource?.assertCurrent();
  logical?.assertCurrent?.();
  const inspection = isArtifactPreservingStateRead();
  const privateCopy = isArtifactPreservingStateRead("agent");
  // Observe selection rejection immediately even if loading the execution module fails.
  type Selection = Awaited<ReturnType<typeof prepareSessionStoreReaderCandidates>>;
  const selection: Promise<Result<Selection, unknown>> = prepareSessionStoreReaderCandidates(
    storePath,
    {
      inspection,
      preparedSource,
      allowDirect: !preparedSource && !logical,
      pointRead: input.pointRead,
    },
  ).then(
    (value) => ok<Selection, unknown>(value),
    (error: unknown) => err<Selection, unknown>(error),
  );
  return {
    input: { ...input, env, preparedSource, readCustody: input.readCustody?.slice() },
    env,
    agentId,
    storePath,
    preparedSource,
    readLane,
    backing,
    dataOnly,
    logical,
    onReadError: logical?.onReadError,
    prepareSource,
    capturePhysicalSource,
    inspection,
    privateCopy,
    selection,
  };
}

export type CapturedSessionStoreWorkerRead<T> = ReturnType<typeof captureSessionStoreWorkerRead<T>>;
