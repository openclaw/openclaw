import path from "node:path";
import { isPromiseLike } from "@openclaw/normalization-core/promise-like";
import {
  getSqliteDatabaseAdmissionIdentityForPath,
  readSqliteDatabaseScopedWriteTokenForPath,
  readSqliteDatabaseWriteTokenForPath,
  sqliteSessionIdWriteScope,
} from "../../infra/sqlite-database-admission.js";
import { readSqliteNativeMutationRevision } from "../../infra/sqlite-schema-facts.js";
import { sessionChanges } from "../../sessions/session-row-changes.js";
import { getOpenClawAgentDatabaseIfOpen } from "../../state/openclaw-agent-db.js";
import type { AgentDatabaseGenerationClaim } from "../../state/openclaw-agent-execution-admission-contract.js";
import type { OpenClawAgentDatabaseExecution } from "../../state/openclaw-agent-execution-contract.js";
import { runOpenClawAgentWriteAdmissions } from "../../state/openclaw-agent-write-admission.js";
import type {
  SessionEntryReadScope,
  SessionEntryTargetPatchScope,
} from "./session-accessor.types.js";
import type { CanonicalSessionReaderContinuation } from "./session-canonical-key.js";
import { assertSessionEntryCohortScope } from "./session-entry-cohort-scope.js";
import { SessionEntryChangedDuringReadError } from "./session-entry-read-errors.js";
import {
  readSessionEntriesWithRetainedFacts,
  readRetainedSessionEntryFacts,
  retainSessionEntryReadFacts,
} from "./session-entry-read-facts.js";
import { captureSessionEntryWorkerRequest } from "./session-entry-read-request.js";
import type {
  PreparedSessionEntryWorkerRead,
  SessionEntryWorkerRead,
  SessionEntryCohortReader,
} from "./session-entry-read-runtime.types.js";
import type { SessionEntryCohortRequest } from "./session-entry-read.types.js";
import { resolveUnsuffixedSqliteTargetFromSessionStorePath } from "./session-sqlite-target-paths.js";
import { captureSessionStoreReadCandidate } from "./session-store-read-candidates.js";
import { sessionStoreLane } from "./session-transcript-worker-resources.js";
import { withSessionHistoryWorkerDatabase } from "./session-transcript-worker-runtime.js";
import type { SessionHistoryWorkerDatabase } from "./session-transcript-worker.types.js";
import { createSessionWorkerExecutionSource } from "./session-worker-execution-source.js";
import { collectSessionEntryLookupKeys } from "./store-entry.js";

const MAX_SELECTION_READS = 8;

type SessionWriteScopes = Exclude<
  Parameters<typeof readSqliteDatabaseScopedWriteTokenForPath>[1],
  string
>;

type ReadSessionStore = <T>(
  input: SessionEntryWorkerRead,
  consume: (source: {
    reader: SessionHistoryWorkerDatabase;
    database: PreparedSessionEntryWorkerRead["database"];
    continuation?: CanonicalSessionReaderContinuation;
    assertCurrent: () => void;
  }) => Promise<T>,
) => Promise<T>;

export async function readAdmittedSessionEntry(
  reader: SessionEntryCohortReader,
  input: SessionEntryReadScope,
  assertCurrent: () => void,
  onReadTarget?: (target: SessionEntryTargetPatchScope) => void,
) {
  assertCurrent();
  const key = assertSessionEntryCohortScope(reader, input);
  const assertGenerationCurrent = reader.captureGenerationAssertion();
  const read = await reader.readEntry(assertCurrent, input.projection);
  assertCurrent();
  assertGenerationCurrent();
  onReadTarget?.({
    agentId: reader.logicalAgentId,
    env: reader.database.env,
    storePath: read.source.path,
    readSource: { ...read.source },
    target: { canonicalKey: key, storeKeys: [key] },
  });
  return read.entry;
}

export function createAdmittedSessionEntryCohortReader(params: {
  execution: OpenClawAgentDatabaseExecution;
  generation: AgentDatabaseGenerationClaim;
  database: PreparedSessionEntryWorkerRead["database"];
  identity: SessionEntryCohortReader["identity"];
  sessionKey: string;
  logicalAgentId: string;
  storePaths: readonly string[];
  expected: NonNullable<SessionEntryCohortRequest["expected"]>;
}): SessionEntryCohortReader {
  const database = Object.freeze({
    ...params.database,
    env: Object.freeze({ ...params.database.env }),
  });
  const expected = structuredClone(params.expected);
  let readerGeneration = params.generation;
  const currentGeneration = () => {
    try {
      readerGeneration.assertCurrent();
    } catch (error) {
      const next = params.execution.capturePreparedGenerationClaim(
        params.generation.postgresWriter,
      );
      if (!next || next.identity !== params.generation.identity) {
        throw error;
      }
      readerGeneration = next;
    }
    return readerGeneration;
  };
  return {
    database,
    identity: Object.freeze(params.identity),
    sessionKey: params.sessionKey,
    logicalAgentId: params.logicalAgentId,
    storePaths: Object.freeze([
      ...new Set([...params.storePaths, database.path].map((p) => path.resolve(p))),
    ]),
    assertAdmitted() {
      params.execution.assertCurrent();
    },
    assertCurrent() {
      currentGeneration();
    },
    captureGenerationAssertion() {
      const generation = currentGeneration();
      return Object.assign(() => generation.assertCurrent(), {
        incarnation: generation.incarnation,
      });
    },
    async readEntry(assertCallerCurrent, projection) {
      const generation = currentGeneration();
      assertCallerCurrent();
      const request = {
        sessionKeys: [params.sessionKey],
        snapshotFields: projection === "list" ? [] : projection === "full" ? undefined : projection,
      };
      const read = await readSessionEntriesWithRetainedFacts(database, request, () =>
        withSessionHistoryWorkerDatabase(
          database,
          (reader) => reader.readExactEntries({ ...request, env: database.env }),
          sessionStoreLane,
        ),
      );
      generation.assertCurrent();
      assertCallerCurrent();
      const entry = read.entries.find((row) => row.sessionKey === params.sessionKey)?.entry;
      const admitted = expected.sessions.find(
        (session) => session.sessionKey === params.sessionKey,
      );
      if (
        !entry ||
        !admitted ||
        !read.source ||
        read.source.databaseIdentity !== generation.identity ||
        entry.sessionId !== admitted.sessionId ||
        entry.lifecycleRevision !== admitted.lifecycleRevision
      ) {
        throw new SessionEntryChangedDuringReadError();
      }
      return { entry, source: read.source };
    },
    async withRead(request, assertCallerCurrent, consume) {
      params.execution.assertCurrent();
      assertCallerCurrent();
      const captured = structuredClone({
        ...request,
        expected,
        transcript: request.transcript && {
          ...request.transcript,
          agentId: params.logicalAgentId,
        },
      });
      const keys = new Set<string>();
      const addKey = (key: string | undefined) => {
        for (const lookupKey of key ? collectSessionEntryLookupKeys(key) : []) {
          keys.add(lookupKey);
        }
      };
      [
        ...captured.sessionKeys,
        captured.replyInitializationSessionKey,
        captured.lifecycleSessionKey,
        captured.transcript?.sessionKey,
      ].forEach(addKey);
      const sessionIds = new Set(expected.sessions.map(({ sessionId }) => sessionId));
      if (captured.runtimeTarget) {
        sessionIds.add(captured.runtimeTarget.sessionId);
      }
      let admitted: AgentDatabaseGenerationClaim | undefined;
      const admittedGeneration = () => {
        if (!admitted) {
          throw new Error("Session cohort consumption has ended");
        }
        return admitted;
      };
      const assertAuthority = () => {
        admittedGeneration().assertCurrent();
        assertCallerCurrent();
      };
      const source = createSessionWorkerExecutionSource(
        assertAuthority,
        "Session cohort authority expired",
        captured.readCustody,
      );
      const result = await params.execution.runExisting(
        source,
        async (worker) => {
          const generation = admittedGeneration();
          for (let attempt = 1; attempt <= MAX_SELECTION_READS; attempt++) {
            const isDatabaseCurrent = captureNativeMutationState([database]);
            const isSelectionCurrent = captureNativeMutationState(
              [database],
              [...keys, ...Array.from(sessionIds, sqliteSessionIdWriteScope)],
            );
            const before =
              !database.readIdentity || getSqliteDatabaseAdmissionIdentityForPath(database.path)
                ? readSqliteDatabaseWriteTokenForPath(database.path)
                : undefined;
            const cached = readRetainedSessionEntryFacts(database, captured, generation);
            const read =
              cached ?? (await worker.execute({ type: "session.entry.read", input: captured }));
            assertAuthority();
            const known = keys.size + sessionIds.size;
            for (const { sessionKey, entry } of read.entries) {
              addKey(sessionKey);
              sessionIds.add(entry.sessionId);
              if (sessionKey === captured.replyInitializationSessionKey) {
                addKey(entry.parentSessionKey);
              }
            }
            const selectionKnown = keys.size + sessionIds.size === known;
            if (!isDatabaseCurrent() && !(selectionKnown && isSelectionCurrent())) {
              continue;
            }
            if (!cached) {
              retainSessionEntryReadFacts(database, captured, read, before);
            }
            const assertNativeCurrent = captureSessionEntryNativeMutationWitness([database]);
            const assertCurrent = () => {
              assertAuthority();
              assertNativeCurrent();
            };
            const value = consume(read, assertCurrent, () => generation.assertCurrent());
            if (isPromiseLike(value)) {
              void Promise.resolve(value).catch(() => {});
              throw new Error("Session cohort consumers must remain synchronous");
            }
            assertCurrent();
            return { value };
          }
          throw new SessionEntryChangedDuringReadError();
        },
        {
          withAdmission: (run, signal) =>
            runOpenClawAgentWriteAdmissions(
              [database],
              async () => {
                admitted = currentGeneration();
                captured.expected.incarnation = admitted.incarnation;
                try {
                  assertAuthority();
                  return await run();
                } finally {
                  admitted = undefined;
                }
              },
              signal,
              captured.runtimeTarget || captured.replyInitializationSessionKey
                ? undefined
                : [
                    params.sessionKey,
                    ...captured.sessionKeys,
                    ...expected.sessions.map(({ sessionKey }) => sessionKey),
                    ...(captured.lifecycleSessionKey ? [captured.lifecycleSessionKey] : []),
                    ...(captured.transcript ? [captured.transcript.sessionKey] : []),
                  ],
              params.generation.postgresWriter,
            ),
        },
      );
      if (!result) {
        throw new SessionEntryChangedDuringReadError();
      }
      return result.value;
    },
  };
}

function captureNativeMutationState(
  databases: readonly PreparedSessionEntryWorkerRead["database"][],
  writeScopes?: SessionWriteScopes,
) {
  const readToken = (database: PreparedSessionEntryWorkerRead["database"]) =>
    writeScopes && readSqliteDatabaseScopedWriteTokenForPath(database.path, writeScopes);
  const sources = databases.map((database) => {
    const native = getOpenClawAgentDatabaseIfOpen(database);
    return {
      database,
      native,
      token: native && readToken(database),
      revision: native && readSqliteNativeMutationRevision(native.db),
    };
  });
  return () =>
    sources.every(
      ({ database, native, token, revision }) =>
        getOpenClawAgentDatabaseIfOpen(database) === native &&
        (!native ||
          (!native.db.isTransaction &&
            revision !== undefined &&
            (readSqliteNativeMutationRevision(native.db) === revision ||
              (token !== undefined && readToken(database) === token)))),
    );
}

export function captureSessionEntryNativeMutationWitness(
  databases: readonly PreparedSessionEntryWorkerRead["database"][],
  writeScopes?: SessionWriteScopes,
) {
  const isCurrent = captureNativeMutationState(databases, writeScopes);
  return () => {
    if (!isCurrent()) {
      throw new SessionEntryChangedDuringReadError();
    }
  };
}

export async function withOrderedSessionEntriesInWorker<T>(
  inputs: readonly SessionEntryWorkerRead[],
  consume: (reads: readonly PreparedSessionEntryWorkerRead[]) => T,
  {
    readStore,
    onReadAdmitted,
    prepareConsume,
    signal,
  }: {
    readStore: ReadSessionStore;
    onReadAdmitted?: () => void;
    prepareConsume?: () => Promise<void>;
    signal?: AbortSignal;
  },
): Promise<T> {
  const selected: Array<{
    input: SessionEntryWorkerRead;
    owner: SessionHistoryWorkerDatabase;
    database: PreparedSessionEntryWorkerRead["database"];
    continuation: CanonicalSessionReaderContinuation | undefined;
    assertCurrent: () => void;
  }> = [];
  const enter = (index: number): Promise<T> => {
    const input = inputs[index];
    if (input) {
      return readStore(input, async ({ reader, database, continuation, assertCurrent }) => {
        selected.push({ input, owner: reader, database, continuation, assertCurrent });
        try {
          return await enter(index + 1);
        } finally {
          selected.pop();
        }
      });
    }
    return runOpenClawAgentWriteAdmissions(
      selected.map(({ input: selectedInput, database }) => {
        const readSessionKeys =
          !selectedInput.selection &&
          !selectedInput.transcript &&
          !selectedInput.lifecycleSessionKey &&
          selectedInput.sessionKeys?.length
            ? [
                ...new Set(
                  selectedInput.sessionKeys.flatMap((key) => collectSessionEntryLookupKeys(key)),
                ),
              ]
            : [];
        return { ...database, readSessionKeys };
      }),
      async () => {
        const sessionKeys = selected.map((read) => read.input.sessionKeys);
        const assertNativeCurrent = captureSessionEntryNativeMutationWitness(
          selected.map(({ database }) => database),
          sessionKeys.every((keys) => keys !== undefined)
            ? sessionKeys.flat().flatMap(collectSessionEntryLookupKeys)
            : undefined,
        );
        let changed = false;
        const unsubscribe = sessionChanges.subscribeFacts((change) => {
          if (!("all" in change) && change.scope === "acp") {
            return;
          }
          const scope = "all" in change ? change.scope : change;
          if (typeof scope === "string") {
            changed ||= scope === "stores";
            return;
          }
          if (
            !("all" in change) &&
            !change.factsInvalidated &&
            (!change.facts || change.facts.kind === "unchanged")
          ) {
            return;
          }
          const matching = selected.filter(
            ({ input: selectedInput }) =>
              (!scope.agentId || scope.agentId === selectedInput.agentId) &&
              ("all" in change ||
                !selectedInput.sessionKeys ||
                selectedInput.sessionKeys.includes(change.sessionKey)),
          );
          if (matching.length === 0) {
            return;
          }
          try {
            const physicalPath = scope.storePath
              ? captureSessionStoreReadCandidate(
                  resolveUnsuffixedSqliteTargetFromSessionStorePath(scope.storePath).path,
                ).physicalPath
              : undefined;
            changed ||= matching.some(
              ({ database }) => !physicalPath || physicalPath === database.path,
            );
          } catch {
            changed = true;
          }
        });
        let active = true;
        const assertCurrent = () => {
          signal?.throwIfAborted();
          if (!active) {
            throw new Error("Session entry read consumer is no longer active");
          }
          for (const read of selected) {
            read.assertCurrent();
          }
          assertNativeCurrent();
          if (changed) {
            throw new SessionEntryChangedDuringReadError();
          }
        };
        try {
          assertCurrent();
          onReadAdmitted?.();
          const reads: PreparedSessionEntryWorkerRead[] = [];
          for (const { input: selectedInput, owner, database, continuation } of selected) {
            assertCurrent();
            const request = captureSessionEntryWorkerRequest(selectedInput);
            const before =
              !database.readIdentity || getSqliteDatabaseAdmissionIdentityForPath(database.path)
                ? readSqliteDatabaseWriteTokenForPath(database.path)
                : undefined;
            const cached = readRetainedSessionEntryFacts(database, request);
            const result =
              cached ??
              (await owner.readExactEntries(
                {
                  ...request,
                  env: database.env,
                  continuation,
                },
                signal,
              ));
            assertCurrent();
            if (!cached) {
              retainSessionEntryReadFacts(database, request, result, before);
            }
            reads.push({ result, database, assertCurrent });
          }
          if (prepareConsume) {
            await prepareConsume();
            assertCurrent();
          }
          const result = consume(reads);
          if (isPromiseLike(result)) {
            void Promise.resolve(result).catch(() => {});
            throw new Error("Session entry read consumers must remain synchronous");
          }
          return result;
        } finally {
          active = false;
          unsubscribe();
        }
      },
      signal,
      selected[0]?.input.sessionKeys,
      "history",
    );
  };
  return enter(0);
}
