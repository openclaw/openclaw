import path from "node:path";
import { isPromiseLike } from "@openclaw/normalization-core/promise-like";
import { getDatabaseEngineInput } from "../../infra/database-engine/context.js";
import {
  getSqliteDatabaseAdmissionIdentityForPath,
  readSqliteDatabaseWriteTokenForPath,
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
  const read = await reader.readEntry(assertCurrent, input.projection);
  assertCurrent();
  reader.assertCurrent();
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
  const assertOwnerCurrent = () => {
    params.execution.assertCurrent();
    params.generation.assertCurrent();
  };
  return {
    database,
    identity: Object.freeze(params.identity),
    sessionKey: params.sessionKey,
    logicalAgentId: params.logicalAgentId,
    storePaths: Object.freeze([
      ...new Set([...params.storePaths, database.path].map((p) => path.resolve(p))),
    ]),
    assertCurrent: assertOwnerCurrent,
    async readEntry(assertCallerCurrent, projection) {
      const assertCurrent = () => {
        assertOwnerCurrent();
        assertCallerCurrent();
      };
      assertCurrent();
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
      assertCurrent();
      const entry = read.entries.find((row) => row.sessionKey === params.sessionKey)?.entry;
      const admitted = expected.sessions.find(
        (session) => session.sessionKey === params.sessionKey,
      );
      if (
        !entry ||
        !admitted ||
        !read.source ||
        read.source.databaseIdentity !== params.generation.identity ||
        entry.sessionId !== admitted.sessionId ||
        entry.lifecycleRevision !== admitted.lifecycleRevision
      ) {
        throw new SessionEntryChangedDuringReadError();
      }
      return { entry, source: read.source };
    },
    async withRead(request, assertCallerCurrent, consume) {
      assertOwnerCurrent();
      assertCallerCurrent();
      const captured = structuredClone({
        ...request,
        expected,
        transcript: request.transcript && {
          ...request.transcript,
          agentId: params.logicalAgentId,
        },
      });
      let assertNativeCurrent: (() => void) | undefined;
      const assertCurrent = () => {
        if (!assertNativeCurrent) {
          throw new Error("Session cohort consumption has ended");
        }
        assertOwnerCurrent();
        assertCallerCurrent();
        assertNativeCurrent();
      };
      const source = createSessionWorkerExecutionSource(
        assertCurrent,
        "Session cohort authority expired",
        captured.readCustody,
      );
      const result = await params.execution.runExisting(
        source,
        async (worker) => {
          const before =
            !database.readIdentity || getSqliteDatabaseAdmissionIdentityForPath(database.path)
              ? readSqliteDatabaseWriteTokenForPath(database.path)
              : undefined;
          const cached = readRetainedSessionEntryFacts(database, captured, params.generation);
          const read =
            cached ?? (await worker.execute({ type: "session.entry.read", input: captured }));
          assertCurrent();
          if (!cached) {
            retainSessionEntryReadFacts(database, captured, read, before);
          }
          const value = consume(read, assertCurrent);
          if (isPromiseLike(value)) {
            void Promise.resolve(value).catch(() => {});
            throw new Error("Session cohort consumers must remain synchronous");
          }
          assertCurrent();
          return { value };
        },
        {
          withAdmission: (run, signal) =>
            runOpenClawAgentWriteAdmissions(
              [database],
              async () => {
                assertNativeCurrent = captureSessionEntryNativeMutationWitness([database]);
                try {
                  assertCurrent();
                  return await run();
                } finally {
                  assertNativeCurrent = undefined;
                }
              },
              signal,
              undefined,
              captured.sessionKeys?.length === 1 &&
                captured.sessionKeys[0] === params.sessionKey &&
                expected.sessions.every((entry) => entry.sessionKey === params.sessionKey)
                ? { sessionKey: params.sessionKey, sessionId: expected.sessions[0]?.sessionId }
                : undefined,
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

export function captureSessionEntryNativeMutationWitness(
  databases: readonly PreparedSessionEntryWorkerRead["database"][],
) {
  const sources = databases.map((database) => {
    const native = getOpenClawAgentDatabaseIfOpen(database);
    return { database, native, revision: native && readSqliteNativeMutationRevision(native.db) };
  });
  return () => {
    for (const { database, native, revision } of sources) {
      if (
        getOpenClawAgentDatabaseIfOpen(database) !== native ||
        (native &&
          (native.db.isTransaction ||
            revision === undefined ||
            readSqliteNativeMutationRevision(native.db) !== revision))
      ) {
        throw new SessionEntryChangedDuringReadError();
      }
    }
  };
}

export async function withOrderedSessionEntriesInWorker<T>(
  inputs: readonly SessionEntryWorkerRead[],
  consume: (reads: readonly PreparedSessionEntryWorkerRead[]) => T,
  {
    readStore,
    pointTarget,
    onReadAdmitted,
    prepareConsume,
    signal,
  }: {
    readStore: ReadSessionStore;
    pointTarget?: "append-target" | "observer-target";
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
  const enter = async (index: number): Promise<T> => {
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
    const only = selected.length === 1 ? selected[0]?.input : undefined;
    const waitingKey =
      !only?.selection && only?.sessionKeys?.length === 1 ? only.sessionKeys[0] : undefined;
    const pointRead =
      selected.length === 1 &&
      (pointTarget === "observer-target" || (pointTarget === "append-target" && !onReadAdmitted)) &&
      !prepareConsume &&
      getDatabaseEngineInput("agent")
        ? selected[0]
        : undefined;
    const key =
      pointRead?.input.sessionKeys?.length === 1 ? pointRead.input.sessionKeys[0] : undefined;
    const exactRead =
      key &&
      pointRead &&
      (pointTarget === "observer-target"
        ? pointRead.input.projection === "full" &&
          !pointRead.input.includeMembers &&
          !pointRead.input.transcript
        : pointRead.input.projection === "exact") &&
      !pointRead.input.selection &&
      collectSessionEntryLookupKeys(key).length === 1
        ? pointRead
        : undefined;
    const retained =
      key && exactRead
        ? (readRetainedSessionEntryFacts(exactRead.database, {
            sessionKeys: [key],
            snapshotFields: [],
          }) ??
          (await runOpenClawAgentWriteAdmissions(
            [exactRead.database],
            async () => {
              exactRead.assertCurrent();
              const identity = await exactRead.owner.readExactEntries(
                {
                  sessionKeys: [key],
                  projection: "exact",
                  snapshotFields: [],
                  env: exactRead.database.env,
                  continuation: exactRead.continuation,
                },
                signal,
              );
              exactRead.assertCurrent();
              return identity;
            },
            signal,
            { kind: "identify", path: exactRead.database.path, sessionKey: key },
          )))
        : undefined;
    const entry = retained?.entries.length === 1 ? retained.entries[0] : undefined;
    const hint =
      pointRead && entry?.sessionKey === key && entry?.entry.sessionId && retained?.source
        ? {
            kind: "consume" as const,
            path: pointRead.database.path,
            sessionKey: entry.sessionKey,
            sessionId: entry.entry.sessionId,
            source: retained.source,
          }
        : undefined;
    let changedTarget: SessionEntryChangedDuringReadError | undefined;
    const acquire = (bound?: typeof hint) =>
      runOpenClawAgentWriteAdmissions(
        selected.map(({ database }) => database),
        async () => {
          const assertNativeCurrent = captureSessionEntryNativeMutationWitness(
            selected.map(({ database }) => database),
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
              if (
                bound &&
                (result.entries.length !== 1 ||
                  result.entries[0]?.sessionKey !== bound.sessionKey ||
                  result.entries[0]?.entry.sessionId !== bound.sessionId ||
                  result.source?.databaseIdentity !== bound.source.databaseIdentity ||
                  result.source?.databaseBirthtime !== bound.source.databaseBirthtime)
              ) {
                changedTarget = new SessionEntryChangedDuringReadError();
                throw changedTarget;
              }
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
        bound,
        waitingKey && collectSessionEntryLookupKeys(waitingKey).length === 1
          ? { sessionKey: waitingKey }
          : undefined,
      );
    return hint
      ? acquire(hint).catch((error: unknown) => {
          if (!changedTarget || error !== changedTarget) {
            throw error;
          }
          return acquire();
        })
      : acquire();
  };
  return enter(0);
}
