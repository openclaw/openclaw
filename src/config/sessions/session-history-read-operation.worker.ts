import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { assertExistingDatabaseIdentity } from "../../infra/sqlite-worker-identity.js";
import type { OpenClawAgentDatabaseOptions } from "../../state/openclaw-agent-db-contract.js";
import type { OpenClawAgentReadOnlyDatabase } from "../../state/openclaw-agent-db-readonly-open.js";
import { cloneEnvWithPlatformSemantics } from "../config-env-vars.js";
import type { SessionHistoryReadOperationRequest } from "./session-history-read-operation-kind.js";
import { runWithSessionTranscriptReadFence } from "./session-transcript-read-fence.js";
import type { SessionTranscriptWorkerValues } from "./session-transcript-worker.types.js";

export function prepareSessionHistoryReadOperation<
  Request extends SessionHistoryReadOperationRequest,
>(
  request: Request,
  retainedDatabase?: OpenClawAgentReadOnlyDatabase,
): Promise<() => SessionTranscriptWorkerValues[Request["kind"]]>;
export async function prepareSessionHistoryReadOperation(
  request: SessionHistoryReadOperationRequest,
  retainedDatabase?: OpenClawAgentReadOnlyDatabase,
): Promise<() => SessionTranscriptWorkerValues[SessionHistoryReadOperationRequest["kind"]]> {
  const execute = await prepareHistoryRead(request, retainedDatabase);
  return () => {
    if (
      "expectedIdentity" in request &&
      request.expectedIdentity &&
      request.kind !== "transcript-anchors" &&
      request.kind !== "context-messages"
    ) {
      assertExistingDatabaseIdentity(
        request.kind === "model-context" ? request.target.storePath : request.database.path,
        request.expectedIdentity.key,
        request.expectedIdentity.birthtime,
      );
    }
    return execute();
  };
}

async function prepareHistoryRead(
  request: SessionHistoryReadOperationRequest,
  retainedDatabase?: OpenClawAgentReadOnlyDatabase,
): Promise<() => SessionTranscriptWorkerValues[SessionHistoryReadOperationRequest["kind"]]> {
  switch (request.kind) {
    case "transcript-facts-discover": {
      const [{ discoverTranscriptActiveFactsBackfillSessions }, { isPostgresSqlConnection }] =
        await Promise.all([
          import("./session-transcript-active-facts-backfill.worker.js"),
          import("../../infra/sql-connection.js"),
        ]);
      const read = await prepareDatabaseRead(
        { ...request.database, env: request.env },
        ({ db }) =>
          isPostgresSqlConnection(db)
            ? { supported: false, sessions: [] }
            : { supported: true, sessions: discoverTranscriptActiveFactsBackfillSessions(db) },
        () => ({ supported: true, sessions: [] }),
      );
      return () => ({ kind: request.kind, result: read() });
    }
    case "transcript-facts-probe": {
      const { probeTranscriptActiveFactsBackfill } =
        await import("./session-transcript-active-facts-backfill.worker.js");
      const read = await prepareDatabaseRead(
        { ...request.database, env: request.env },
        ({ db }) => probeTranscriptActiveFactsBackfill(db, request.cursor),
        () => {
          throw new Error("Transcript facts backfill database disappeared");
        },
        { snapshot: true },
      );
      return () => ({ kind: request.kind, result: read() });
    }
    case "memory-embedding-index": {
      const { executeSqliteQueryTakeFirstSync, getNodeSqliteKysely } =
        await import("../../infra/kysely-sync.js");
      const read = await prepareDatabaseRead(
        { ...request.database, env: request.env },
        ({ db }) => {
          const query = getNodeSqliteKysely<{
            memory_index_meta: { key: string; value: string };
            memory_index_chunks: { model: string };
          }>(db);
          const row = executeSqliteQueryTakeFirstSync(
            db,
            query
              .selectFrom("memory_index_meta")
              .select("value")
              .where("key", "=", "memory_index_meta_v1"),
          );
          if (!row) {
            return Boolean(
              executeSqliteQueryTakeFirstSync(
                db,
                query
                  .selectFrom("memory_index_chunks")
                  .select("model")
                  .where("model", "!=", "fts-only")
                  .limit(1),
              ),
            );
          }
          const meta = asNullableRecord(JSON.parse(row.value));
          return (
            typeof meta?.provider === "string" &&
            meta.provider !== "none" &&
            typeof meta.model === "string" &&
            meta.model !== "fts-only"
          );
        },
        (reason) => reason === "schema-missing",
      );
      if (request.preserveSourceArtifacts) {
        const { withArtifactPreservingStateReads } =
          await import("../../state/artifact-preserving-state-reads.js");
        return () => ({
          kind: request.kind,
          embedded: withArtifactPreservingStateReads(read, { agentDatabases: true }),
        });
      }
      return () => ({ kind: request.kind, embedded: read() });
    }
    case "agent-tool-usage": {
      const { readAgentToolUsageInWorker } = await import("./tool-usage-read.worker.js");
      return () => readAgentToolUsageInWorker(request);
    }
    case "agent-tool-usage-import": {
      const { readAgentToolUsageImportInWorker } = await import("./tool-usage-read.worker.js");
      return () => readAgentToolUsageImportInWorker(request);
    }
    case "trajectory-log-source": {
      const { readTrajectoryLogSource } =
        await import("../../trajectory/runtime-log-source.worker.js");
      const read = await prepareDatabaseRead(
        { ...request.database, env: request.env },
        ({ db }) => readTrajectoryLogSource(db, request.sessionId),
        () => {
          throw new Error("Trajectory database is unavailable");
        },
        { snapshot: true },
      );
      return () => ({ kind: request.kind, source: read() });
    }
    case "trajectory-events": {
      const { loadSqliteTrajectoryRuntimeEventRowsSync } =
        await import("../../trajectory/runtime-store.sqlite.js");
      return () => ({
        kind: request.kind,
        events: loadSqliteTrajectoryRuntimeEventRowsSync({
          ...request.scope,
          agentId: request.database.agentId,
          storePath: request.database.path,
        }).map((row) => row.event),
      });
    }
    case "session-memory-capture": {
      const { readSessionMemoryCapture } =
        await import("../../hooks/bundled/session-memory/capture.worker.js");
      return () =>
        runWithSessionTranscriptReadFence(request.admission, () => ({
          kind: request.kind,
          result: readSessionMemoryCapture({
            scope: request.scope,
            resolvedScope: request.resolved,
            messageCount: request.messageCount,
          }),
        }));
    }
    case "transcript-latest-assistant": {
      const { readLatestSessionTranscriptAssistantInWorker } =
        await import("./session-cold-storage-read.worker.js");
      const read = await prepareDatabaseRead(
        { ...request.database, env: request.scope.env },
        (database) => readLatestSessionTranscriptAssistantInWorker(database, request.resolved),
        () => undefined,
        { snapshot: true, admission: request.admission },
      );
      return () => ({ kind: request.kind, result: read() });
    }
    case "transcript-raw-delta": {
      const [{ readWorkerTranscriptRawDelta }, { retainOpenClawAgentDatabaseReadOnly }] =
        await Promise.all([
          import("./session-accessor.sqlite-delta.js"),
          import("../../state/openclaw-agent-db-readonly.js"),
        ]);
      return () =>
        runWithSessionTranscriptReadFence(request.admission, () => {
          const retained = retainOpenClawAgentDatabaseReadOnly({
            ...request.database,
            env: request.scope.env,
          });
          if (!retained.found) {
            return { kind: request.kind, result: { kind: "missing" as const } };
          }
          try {
            return {
              kind: request.kind,
              result: readWorkerTranscriptRawDelta(
                retained.database,
                request.resolved,
                request.limits,
              ),
            };
          } finally {
            retained.claim.release();
          }
        });
    }
    case "transcript-replay-groups": {
      const { readSessionTranscriptReplayGroupsCore } =
        await import("./session-transcript-replay.kernel.js");
      return () =>
        runWithSessionTranscriptReadFence(request.admission, () => ({
          kind: request.kind,
          result: readSessionTranscriptReplayGroupsCore(request.scope, request.selection, {
            resolvedScope: request.resolved,
          }),
        }));
    }
    case "transcript-visible-delta": {
      const { readSessionTranscriptVisibleMessageDeltaCore } =
        await import("./session-accessor.sqlite-active-events.js");
      return () =>
        runWithSessionTranscriptReadFence(request.admission, () => ({
          kind: request.kind,
          result: readSessionTranscriptVisibleMessageDeltaCore(request.scope, request.limits, {
            readOnly: true,
            resolvedScope: request.resolved,
          }),
        }));
    }
    case "board-snapshot":
    case "board-widget-document": {
      const [
        { withScopedOpenClawAgentDatabaseReadOnly },
        { runOwnedReadSnapshotSync },
        { readBoardSnapshotWithHtmlViewMetadata, readBoardWidgetDocument },
      ] = await Promise.all([
        import("../../state/openclaw-agent-db-readonly-scope.js"),
        import("../../infra/database-engine/owned-read-snapshot.js"),
        import("../../boards/sqlite-board-store.kernel.js"),
      ]);
      return () => {
        const read = withScopedOpenClawAgentDatabaseReadOnly(
          (database) =>
            runOwnedReadSnapshotSync(database.db, () =>
              request.kind === "board-snapshot"
                ? {
                    kind: request.kind,
                    value: readBoardSnapshotWithHtmlViewMetadata(database, request.sessionKey),
                  }
                : {
                    kind: request.kind,
                    value: readBoardWidgetDocument(
                      database,
                      request.sessionKey,
                      request.name,
                      request.contentKind,
                    ),
                  },
            ),
          { ...request.database, env: request.env },
        );
        return read.found ? read.value : { kind: request.kind, value: undefined };
      };
    }
    case "transcript-anchors": {
      const {
        readSessionTranscriptAnchorFactsInDatabase,
        prepareSessionTranscriptAnchorMessageReader,
      } = await import("./session-transcript-anchor-read.kernel.js");
      const readMessage = await prepareSessionTranscriptAnchorMessageReader(request.selection);
      const read = await prepareDatabaseRead(
        { ...request.database, env: request.resolved.env },
        (database) =>
          readSessionTranscriptAnchorFactsInDatabase(
            database,
            request.resolved,
            request.selection,
            readMessage,
            undefined,
            request.preparedEntry,
          ),
        () => ({ anchors: [] }),
      );
      return () => {
        assertExistingDatabaseIdentity(
          request.database.path,
          request.expectedIdentity.key,
          request.expectedIdentity.birthtime,
        );
        return { kind: request.kind, facts: read() };
      };
    }
    case "session-pending-input-source": {
      const [{ assertCapturedSessionEntryReadSource }, { readPendingInputSourceInDatabase }] =
        await Promise.all([
          import("./session-entry-read-source.js"),
          import("./session-pending-input-source.kernel.js"),
        ]);
      const read = await prepareDatabaseRead(
        { ...request.database, env: request.env },
        (database) => {
          assertCapturedSessionEntryReadSource(request.source, database);
          return readPendingInputSourceInDatabase(database, request.input);
        },
        () => ({ kind: "source" as const, current: false }),
      );
      return () => ({ kind: request.kind, snapshot: read() });
    }
    case "transcript-match": {
      const [{ findSessionTranscriptEventInWorker }, { withOpenClawAgentDatabaseReadOnly }] =
        await Promise.all([
          import("./session-cold-storage-read.worker.js"),
          import("../../state/openclaw-agent-db-readonly.js"),
        ]);
      return () => {
        if (retainedDatabase) {
          return {
            kind: request.kind,
            result: findSessionTranscriptEventInWorker(retainedDatabase, request.request),
          };
        }
        const opened = withOpenClawAgentDatabaseReadOnly(
          (database) => findSessionTranscriptEventInWorker(database, request.request),
          {
            ...request.database,
            env: cloneEnvWithPlatformSemantics(request.request.target.env ?? process.env),
          },
        );
        return { kind: request.kind, result: opened.found ? opened.value : undefined };
      };
    }
    case "branch-summaries": {
      const { readSessionBranchSnapshot, readSessionBranchSummariesInWorker } =
        await import("./session-accessor.sqlite-branches.worker.js");
      if (retainedDatabase) {
        return () => ({
          kind: request.kind,
          result: readSessionBranchSnapshot(retainedDatabase, {
            sessionKey: request.request.sessionKey,
            previous: request.request.previous,
          }),
        });
      }
      return () => ({
        kind: request.kind,
        result: readSessionBranchSummariesInWorker({
          ...request.request,
          database: request.database,
        }),
      });
    }
    case "session-title-fields": {
      const { readSessionTitleFieldsFromTranscript } =
        await import("../../gateway/session-transcript-title-reader.worker.js");
      return () =>
        runWithSessionTranscriptReadFence(request.admission, () => ({
          kind: request.kind,
          fields: readSessionTitleFieldsFromTranscript(request.scope, {
            includeInterSession: request.includeInterSession,
            skillCommands: request.skillCommands,
          }),
        }));
    }
    case "session-search-titles": {
      const [{ readSessionTitleFieldsFromTranscript }, { deriveGoalSessionTitle }] =
        await Promise.all([
          import("../../gateway/session-transcript-title-reader.worker.js"),
          import("../../gateway/derive-goal-session-title.js"),
        ]);
      const { agentId, path: storePath } = request.database;
      const env = cloneEnvWithPlatformSemantics(request.env);
      return () => ({
        kind: request.kind,
        titles: request.sessions.map(({ sessionKey, sessionId }) =>
          deriveGoalSessionTitle(
            readSessionTitleFieldsFromTranscript({
              agentId,
              storePath,
              env,
              sessionKey,
              sessionId,
              sessionEntry: { sessionId },
            }).firstUserMessage,
          ),
        ),
      });
    }
    case "session-preview": {
      const { readSessionPreviewItemsReadOnly } =
        await import("../../gateway/session-transcript-preview-reader.js");
      return () =>
        runWithSessionTranscriptReadFence(request.admission, () => ({
          kind: request.kind,
          items: readSessionPreviewItemsReadOnly(request, retainedDatabase),
        }));
    }
    case "context-messages": {
      const [
        { readSessionTranscriptContextMessages, readSessionTranscriptContextSeed },
        { resolveSqliteTranscriptReadScope, toDatabaseOptions },
        { resolveOpenClawAgentSqlitePath },
        { readDatabasePathIdentitySync },
      ] = await Promise.all([
        import("./session-accessor.sqlite-model-context.js"),
        import("./session-accessor.sqlite-scope.js"),
        import("../../state/openclaw-agent-db.paths.js"),
        import("../../infra/sqlite-worker-identity.js"),
      ]);
      return () =>
        runWithSessionTranscriptReadFence(request.admission, () => {
          const databasePath = resolveOpenClawAgentSqlitePath(
            toDatabaseOptions(resolveSqliteTranscriptReadScope(request.target)),
          );
          if (request.expectedIdentity) {
            assertExistingDatabaseIdentity(
              databasePath,
              request.expectedIdentity.key,
              request.expectedIdentity.birthtime,
            );
          } else if (readDatabasePathIdentitySync(databasePath).key.startsWith("file:")) {
            throw new Error("Session context changed its captured database owner");
          }
          if (request.seed) {
            return readSessionTranscriptContextSeed(request.target, request.seed);
          }
          return readSessionTranscriptContextMessages(
            request.target,
            (messages, header, version) => ({
              messages: [...messages],
              header,
              version,
            }),
          );
        });
    }
    case "model-context": {
      const { readSessionTranscriptModelContext, readSessionForkTurnEntries } =
        await import("./session-accessor.sqlite-model-context.js");
      const { findSessionForkTurn } = await import("../../agents/session-fork-requester.js");
      const { target, through, limits, forkRead } = request;
      const kind = forkRead && !limits ? "fork" : "model";
      const prepare = forkRead
        ? (await import("../../agents/sessions/session-fork-context.js")).prepareSessionForkContext
        : undefined;
      return () => {
        const context = runWithSessionTranscriptReadFence(request.admission, () =>
          readSessionTranscriptModelContext(target, through, limits, kind),
        );
        if (prepare && forkRead) {
          context.forkFacts = prepare(context.events, forkRead);
          if (forkRead === "turn" && through) {
            context.forkFacts.turn ??= findSessionForkTurn(readSessionForkTurnEntries(through));
          }
          if (
            forkRead === "turn" ||
            forkRead === "latest-message" ||
            context.forkFacts.historyFits === false
          ) {
            context.events = [];
          }
        }
        return context;
      };
    }
    case "transcript-watermark": {
      const { readSessionTranscriptWatermark } =
        await import("./session-accessor.sqlite-transcript-watermark.js");
      return () => {
        return { kind: request.kind, watermark: readSessionTranscriptWatermark(request.scope) };
      };
    }
    case "transcript-stats": {
      const { readTranscriptStatsFromDatabase } =
        await import("./session-accessor.sqlite-transcript-stats.js");
      const read = await prepareDatabaseRead(
        { ...request.database, env: request.scope.env },
        (database) => readTranscriptStatsFromDatabase(database, request.scope.sessionId),
        () => ({ eventCount: 0, maxSeq: 0, sizeBytes: 0 }),
      );
      return () => ({ kind: request.kind, stats: read() });
    }
    case "transcript-message-presence": {
      const { readSessionTranscriptMessagePresenceInWorker } =
        await import("./session-cold-storage-read.worker.js");
      const read = await prepareDatabaseRead(
        { ...request.database, env: request.scope.env },
        (database) =>
          readSessionTranscriptMessagePresenceInWorker(database, request.scope.sessionId),
        () => false,
      );
      return () => ({ kind: request.kind, present: read() });
    }
    case "session-pending-input-orphans": {
      const { readOrphanedSessionPendingInputTargetsInWorker } =
        await import("./session-pending-input-withdrawal.worker.js");
      return () => ({
        kind: request.kind,
        targets: readOrphanedSessionPendingInputTargetsInWorker(request),
      });
    }
    case "session-pending-input-receipts": {
      const { listSessionPendingInputReceipts } =
        await import("./session-accessor.sqlite-pending-input-receipts.js");
      return () => ({
        kind: request.kind,
        receipts: listSessionPendingInputReceipts(
          {
            agentId: request.agentId,
            sessionKey: request.sessionKey,
            sessionId: request.sessionId,
            storePath: request.database.path,
            env: cloneEnvWithPlatformSemantics(request.env),
          },
          { runIds: request.runIds },
        ),
      });
    }
  }
  throw new Error("Unsupported session history read operation");
}

async function prepareDatabaseRead<Value, Missing>(
  databaseOptions: OpenClawAgentDatabaseOptions,
  read: (database: OpenClawAgentReadOnlyDatabase) => Value,
  missing: (reason: "database-missing" | "schema-missing") => Missing,
  options?: {
    snapshot?: true;
    admission?: Parameters<typeof runWithSessionTranscriptReadFence>[0];
  },
): Promise<() => Value | Missing> {
  const { withOpenClawAgentDatabaseReadOnly } =
    await import("../../state/openclaw-agent-db-readonly.js");
  return () =>
    runWithSessionTranscriptReadFence(options?.admission, () => {
      const result = withOpenClawAgentDatabaseReadOnly(read, databaseOptions, options);
      return result.found ? result.value : missing(result.reason);
    });
}
