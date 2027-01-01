import { isMainThread } from "node:worker_threads";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { formatErrorMessage } from "../../infra/errors.js";
import { hasSqliteWorkerOutcomeUnknown } from "../../infra/sqlite-worker-contract.js";
import { assertExistingDatabaseIdentity } from "../../infra/sqlite-worker-identity.js";
import {
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
  type OpenClawAgentDatabase,
} from "../../state/openclaw-agent-db.js";
import { supportsOpenClawAgentDatabaseExecution } from "../../state/openclaw-agent-execution.js";
import { applySessionEntryLifecycleMutation } from "./session-accessor.lifecycle.js";
import {
  readSessionCreationSnapshotInDatabase,
  assertSessionCreationLabelAvailable,
  type SessionCreationSnapshot,
} from "./session-accessor.sqlite-creation-read.js";
import {
  withSessionEntryCreationPublication,
  runWithSessionEntryCreationPublication,
} from "./session-accessor.sqlite-entry-cache.js";
import { applySessionEntryCreationReplacement } from "./session-accessor.sqlite-replacement-projection.js";
import { prepareSessionEntryReplacementDatabase } from "./session-accessor.sqlite-replacement-worker.js";
import {
  runExclusiveSqliteSessionWrite,
  resolveSqliteTranscriptScope,
  toDatabaseOptions,
  type ResolvedSqliteScope,
} from "./session-accessor.sqlite-scope.js";
import { ensureTranscriptHeader } from "./session-accessor.sqlite-transcript-header.js";
import type {
  SessionEntryCreateWithTranscriptContext,
  SessionEntryCreateWithTranscriptOptions,
  SessionEntryCreateWithTranscriptPrepareResult,
  SessionEntryCreateWithTranscriptResult,
  SessionEntryCommitContext,
} from "./session-accessor.types.js";
import { createSessionActorEntryWithTranscriptInScope } from "./session-actor-entry-adapter.js";
import { publishSessionStateArchivesInWorker } from "./session-archive-publication.js";
import { SessionEntryCreationNotCommittedError } from "./session-creation-operation.js";
import { readRetainedSessionEntryFacts } from "./session-entry-read-facts.js";
import { composeSessionSourceAssertion } from "./session-source-authority.js";
import { initializeSessionTranscriptInWorker } from "./session-transcript-initialization.js";
import { retainSessionHistoryWorkerDatabase } from "./session-transcript-worker-runtime.js";
import { resolveSessionEntryCandidates } from "./store-entry.js";
import { markPrivateTranscriptHeader } from "./transcript-header.js";

type CreationScope = ResolvedSqliteScope & { path: string; env: NodeJS.ProcessEnv };
type CreationSource = {
  snapshot: SessionCreationSnapshot;
} & (
  | { kind: "native"; database: OpenClawAgentDatabase }
  | { kind: "worker"; databaseIdentity: string; databasePath: string; assertCurrent: () => void }
);

export async function createSessionEntryWithTranscriptInScope<TError>(
  scope: CreationScope,
  createEntry: (
    context: SessionEntryCreateWithTranscriptContext,
  ) =>
    | Promise<SessionEntryCreateWithTranscriptPrepareResult<TError>>
    | SessionEntryCreateWithTranscriptPrepareResult<TError>,
  options: SessionEntryCreateWithTranscriptOptions,
): Promise<SessionEntryCreateWithTranscriptResult<TError>> {
  const memory = await createSessionActorEntryWithTranscriptInScope(
    { ...scope, storePath: scope.path },
    createEntry,
    options,
  );
  if (memory) {
    return memory;
  }
  const databaseOptions = { ...toDatabaseOptions(scope), path: scope.path };
  const useWorker = isMainThread && supportsOpenClawAgentDatabaseExecution(databaseOptions);
  const retained = useWorker ? retainSessionHistoryWorkerDatabase(databaseOptions) : undefined;
  try {
    let source: CreationSource;
    if (retained) {
      const reader = retained.owner;
      const read = async () => {
        const facts =
          options.label === undefined
            ? readRetainedSessionEntryFacts(databaseOptions, { sessionKeys: [scope.sessionKey] })
            : undefined;
        if (facts) {
          const resolved = resolveSessionEntryCandidates({
            entries: facts.entries,
            sessionKey: scope.sessionKey,
            canonicalKeys: true,
          });
          const targetEntry = facts.entries[0]?.entry;
          return {
            normalizedKey: resolved.normalizedKey,
            legacyKeys: resolved.legacyKeys,
            existingEntry: resolved.existing ? { ...resolved.existing.entry } : undefined,
            targetEntry: targetEntry ? { ...targetEntry } : undefined,
            labelInUse: false,
            databaseIdentity: facts.source.databaseIdentity,
            databasePath: facts.source.path,
          };
        }
        return (
          await reader.readExactEntries({
            projection: "creation",
            creationLabel: options.label,
            sessionKeys: [scope.sessionKey],
            env: { ...scope.env },
          })
        ).creation;
      };
      let snapshot = await read();
      if (!snapshot) {
        await prepareSessionEntryReplacementDatabase(
          databaseOptions,
          composeSessionSourceAssertion([options.commitGuard], (assertSources) => {
            reader.assertCurrent();
            assertSources();
          }),
          undefined,
          options.followRegistration,
        );
        snapshot = await read();
      }
      if (!snapshot) {
        throw new Error("Session creation lost its initialized database");
      }
      const { databaseIdentity, databasePath } = snapshot;
      const assertCurrent = () => {
        reader.assertCurrent();
        assertExistingDatabaseIdentity(scope.path, `file:${databaseIdentity}`);
      };
      source = {
        kind: "worker",
        databaseIdentity,
        databasePath,
        snapshot,
        assertCurrent,
      };
    } else {
      const database = openOpenClawAgentDatabase(databaseOptions);
      const snapshot = readSessionCreationSnapshotInDatabase(
        database,
        scope.sessionKey,
        options.label,
      );
      source = {
        kind: "native",
        snapshot,
        database,
      };
    }
    const { normalizedKey, legacyKeys, existingEntry, targetEntry, labelInUse } = source.snapshot;
    return await withSessionEntryCreationPublication<
      SessionEntryCreateWithTranscriptResult<TError>
    >(
      {
        agentId: scope.agentId,
        sessionKey: normalizedKey,
        bind: options.bindCreation,
        ...(source.kind === "native"
          ? { database: source.database }
          : {
              file: {
                path: source.databasePath,
                agentId: databaseOptions.agentId,
                databaseIdentity: source.databaseIdentity,
                assertCurrent: source.assertCurrent,
              },
            }),
      },
      async (operation) => {
        const withSourceCommit = options.withCommit;
        const withCommit: typeof options.withCommit = withSourceCommit
          ? (run) =>
              withSourceCommit((assertCurrent) =>
                runWithSessionEntryCreationPublication(operation, () => run(assertCurrent)),
              )
          : undefined;
        const assertCurrent = composeSessionSourceAssertion(
          [options.commitGuard],
          (assertSources) => {
            if (source.kind === "worker") {
              source.assertCurrent();
            }
            assertSources();
          },
        );
        options.onPhase?.("entry");
        const created = await createEntry({ existingEntry, targetEntry, labelInUse });
        if (!created.ok) {
          return { ok: false, error: created.error, phase: "entry" };
        }
        const owner = options.resolveOwnerAssignment?.();
        const { sessionId, privateSession } = created.entry;
        const preparedTranscript = created.transcriptEvents
          ? {
              sessionKey: normalizedKey,
              sessionId,
              events: privateSession
                ? created.transcriptEvents.map((event) =>
                    isRecord(event) && event.type === "session"
                      ? markPrivateTranscriptHeader(event)
                      : event,
                  )
                : created.transcriptEvents,
              ...(created.sharedFork ? { sharedFork: created.sharedFork } : {}),
            }
          : undefined;
        const initialization = {
          sessionKey: normalizedKey,
          sessionId,
          cwd: options.cwd,
          privateSession,
        };
        const separateHeader = source.kind === "native" || legacyKeys.length > 0;
        if (separateHeader) {
          options.onPhase?.("transcript");
          const initialize = async (assertSourceCurrent?: () => void) => {
            const assertHeld = composeSessionSourceAssertion([assertCurrent, assertSourceCurrent]);
            try {
              if (source.kind === "worker") {
                await initializeSessionTranscriptInWorker(
                  databaseOptions,
                  source.databaseIdentity,
                  initialization,
                  assertHeld,
                );
              } else {
                const transcriptScope = resolveSqliteTranscriptScope({
                  agentId: scope.agentId,
                  env: scope.env,
                  storePath: scope.path,
                  sessionKey: normalizedKey,
                  sessionId,
                });
                await runExclusiveSqliteSessionWrite(
                  transcriptScope,
                  async () => {
                    runOpenClawAgentWriteTransaction(
                      (database) => {
                        assertHeld();
                        ensureTranscriptHeader(database, transcriptScope, options.cwd, {
                          privateSession,
                        });
                      },
                      toDatabaseOptions(transcriptScope),
                      { operationLabel: "session.entry.create-transcript" },
                    );
                  },
                  "session.entry.create-with-transcript",
                );
              }
            } catch (error) {
              if (source.kind === "worker" && hasSqliteWorkerOutcomeUnknown(error)) {
                throw error;
              }
              assertHeld();
              return formatErrorMessage(error);
            }
            return undefined;
          };
          const transcriptError = preparedTranscript
            ? undefined
            : withCommit
              ? await withCommit(initialize)
              : await initialize();
          if (transcriptError !== undefined) {
            return { ok: false, error: transcriptError, phase: "transcript" };
          }
        }
        let pendingArchiveRecovery = false;
        if (!separateHeader) {
          options.onPhase?.("writerAdmission");
        } else if (source.kind === "native") {
          options.onPhase?.("commit");
        }
        const afterSourceCommit = options.afterCommitted;
        const afterCommitted = afterSourceCommit
          ? (context: SessionEntryCommitContext) => afterSourceCommit(created.entry, context)
          : undefined;
        if (source.kind === "native") {
          await applySessionEntryLifecycleMutation({
            agentId: scope.agentId,
            env: scope.env,
            storePath: scope.path,
            removals: legacyKeys.map((sessionKey) => ({ sessionKey })),
            upserts: [{ sessionKey: normalizedKey, entry: created.entry }],
            skipMaintenance: true,
            withCommit,
            beforeCommitInTransaction: () => {
              try {
                assertCurrent();
                assertSessionCreationLabelAvailable(source.database, normalizedKey, options.label);
              } catch (error) {
                throw options.certifyNotCommitted
                  ? new SessionEntryCreationNotCommittedError(error)
                  : error;
              }
            },
            creation: {
              receipt: options.creationOperation
                ? {
                    operation: options.creationOperation,
                    sessionKey: normalizedKey,
                    entry: created.entry,
                  }
                : undefined,
              preparedTranscript,
              ownerAssignment: owner ? { sessionKey: normalizedKey, owner } : undefined,
            },
            onLifecycleCommitted: () => options.onLifecycleCommitted?.(created.entry),
            afterCommitted,
          });
          return { ok: true, entry: created.entry, sessionFile: normalizedKey };
        }
        try {
          assertCurrent();
          await applySessionEntryCreationReplacement({
            certifyNotCommitted: options.certifyNotCommitted,
            scope,
            agentId: scope.agentId,
            storePath: scope.path,
            env: scope.env,
            sessionKey: normalizedKey,
            creationSnapshot: {
              ...source.snapshot,
              databaseIdentity: source.databaseIdentity,
            },
            previousSessionKeys: legacyKeys,
            entry: created.entry,
            assertCommitAllowed: assertCurrent,
            withCommit,
            ownerAssignment: owner ? { sessionKey: normalizedKey, owner } : undefined,
            labelClaim:
              options.label === undefined
                ? undefined
                : { sessionKey: normalizedKey, label: options.label },
            creationOperation: options.creationOperation,
            preparedTranscript,
            initializeTranscript: separateHeader || preparedTranscript ? undefined : initialization,
            onWriterAdmitted: separateHeader ? undefined : () => options.onPhase?.("commit"),
            onLifecycleCommitted: (pending) => {
              pendingArchiveRecovery = pending;
              options.onLifecycleCommitted?.(created.entry);
            },
            checkPendingArchiveRecovery: true,
            afterCommitted,
          });
        } catch (error) {
          if (
            !separateHeader &&
            !hasSqliteWorkerOutcomeUnknown(error) &&
            error instanceof Error &&
            error.name === "SessionTranscriptInitializationError"
          ) {
            assertCurrent();
            return { ok: false, error: error.message, phase: "transcript" };
          }
          throw error;
        }
        if (pendingArchiveRecovery) {
          await publishSessionStateArchivesInWorker({
            scope,
            requested: [],
            databaseIdentity: source.databaseIdentity,
            assertCurrent,
          });
        }
        return { ok: true, entry: created.entry, sessionFile: normalizedKey };
      },
    );
  } finally {
    retained?.release();
  }
}
