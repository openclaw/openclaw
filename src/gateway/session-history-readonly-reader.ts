import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  readRecentSessionTranscriptMessageEventsFromProjection,
  readSessionTranscriptBoundedMessageTailPageFromProjection,
} from "../config/sessions/session-accessor.sqlite-active-events-read.js";
import { resolveConversationInDatabase } from "../config/sessions/session-accessor.sqlite-conversation-read.js";
import { readSessionEntryRow } from "../config/sessions/session-accessor.sqlite-entry-read.js";
import { readSessionTranscriptRunInputVisibilityFromProjection } from "../config/sessions/session-accessor.sqlite-history-input-visibility.js";
import { resolveWorkerVisibleHistoryProjection } from "../config/sessions/session-accessor.sqlite-history-projection.worker.js";
import { readSessionTranscriptHistoryEventPageFromProjection } from "../config/sessions/session-accessor.sqlite-history-query.js";
import {
  readCurrentProjectionSnapshot,
  type CurrentTranscriptProjection,
  type SessionTranscriptBoundedMessageTailOptions,
} from "../config/sessions/session-accessor.sqlite-projection-read.js";
import { readTranscriptDisplayDeltaFromProjection } from "../config/sessions/session-accessor.sqlite-raw-delta-read.js";
import { readSessionTranscriptBindingFromProjection } from "../config/sessions/session-accessor.sqlite-transcript-binding.js";
import type { SessionTranscriptRawDeltaLimits } from "../config/sessions/session-accessor.types.js";
import { readWithCanonicalSessionAdmission } from "../config/sessions/session-canonical-key.js";
import { createSessionColdPayloadReader } from "../config/sessions/session-cold-storage-payload-read.js";
import type { SessionConversationBinding } from "../config/sessions/session-history-types.js";
import { listSessionReactionsInDatabase } from "../config/sessions/session-reaction-store.read.js";
import { readSessionTranscriptAccountingFromProjection } from "../config/sessions/session-transcript-accounting.js";
import type { SessionTranscriptAccountingOptions } from "../config/sessions/session-transcript-accounting.types.js";
import {
  SessionTranscriptProjectionUnavailableError,
  SessionTranscriptStorageUnavailableError,
} from "../config/sessions/session-transcript-projection-error.js";
import { hasSessionTranscriptEntryReceipt } from "../config/sessions/session-transcript-projection-facts-scope.js";
import {
  readRecentTranscriptConversationText,
  type ReadRecentSessionConversationTurnOptions,
} from "../config/sessions/transcript-recent-text.js";
import { buildRunUserTurnIdempotencyKey } from "../sessions/user-turn-transcript.metadata.js";
import { withScopedOpenClawAgentDatabaseReadOnly } from "../state/openclaw-agent-db-readonly-scope.js";
import type { OpenClawAgentReadOnlyDatabase } from "../state/openclaw-agent-db-readonly.js";
import { isSubagentCoordinationHistoryInput } from "./chat-display-projection.history.js";
import type {
  ArtifactSummaryExternalSeed,
  SessionArtifactReadQuery,
} from "./session-artifact-read.js";
import type { PreparedSessionHistoryReadTarget } from "./session-history-read.types.js";
import { createBoundSessionHistorySubagentSource } from "./session-history-subagent-sources.js";
import { aggregateSessionTranscriptUsage } from "./session-transcript-derived-readers.js";
import { createSessionTranscriptReader } from "./session-transcript-read-kernel.js";
import type { SubagentCoordinationDisplayResolver } from "./session-transcript-read.types.js";
import type { GatewaySessionStoreReadSources } from "./session-utils-store.types.js";

export function createBoundSessionHistorySubagentProjection(
  readSnapshot: <T>(read: (projection: CurrentTranscriptProjection) => T) => T,
  stateDatabase: PreparedSessionHistoryReadTarget["stateDatabase"],
  readSourceDatabases: () => GatewaySessionStoreReadSources | undefined,
): SubagentCoordinationDisplayResolver {
  const runs = new Map<
    string,
    ReturnType<typeof readSessionTranscriptRunInputVisibilityFromProjection>
  >();
  const readSource = createBoundSessionHistorySubagentSource(
    readSnapshot,
    stateDatabase,
    readSourceDatabases,
  );
  return {
    isSubagentSession: readSource,
    isSubagentRunMessage(runId, messageSeq) {
      if (messageSeq === undefined) {
        return false;
      }
      let visibility = runs.get(runId);
      if (
        !visibility ||
        (visibility.hidden &&
          visibility.firstVisibleMessageSeq === undefined &&
          visibility.scannedThroughMessageSeq < messageSeq)
      ) {
        visibility = readSnapshot((projection) =>
          readSessionTranscriptRunInputVisibilityFromProjection(projection, {
            idempotencyKey: buildRunUserTurnIdempotencyKey(runId),
            runId,
            messageSeq,
            previous: visibility?.hidden ? visibility : undefined,
            isHiddenInput: (message) => {
              const record = asOptionalRecord(message);
              return Boolean(record && isSubagentCoordinationHistoryInput(record, readSource));
            },
          }),
        );
        runs.set(runId, visibility);
      }
      return (
        visibility.hidden &&
        (visibility.firstVisibleMessageSeq === undefined ||
          messageSeq < visibility.firstVisibleMessageSeq)
      );
    },
  };
}

export function createReadonlySessionHistoryReader(
  target: Omit<PreparedSessionHistoryReadTarget, "sourceDiscovery">,
  resolveSourceDatabases?: () => GatewaySessionStoreReadSources | undefined,
) {
  let sourceDatabases = target.sourceDatabases;
  const readDatabase = <T>(read: (database: OpenClawAgentReadOnlyDatabase) => T): T => {
    const result = withScopedOpenClawAgentDatabaseReadOnly(
      (database) =>
        readWithCanonicalSessionAdmission(database, () => {
          const entryValidationKey = target.entryValidationKey;
          if (
            entryValidationKey !== undefined &&
            !hasSessionTranscriptEntryReceipt(
              database,
              target.transcript.sessionId,
              entryValidationKey,
            )
          ) {
            readSessionEntryRow(database, entryValidationKey);
          }
          return read(database);
        }),
      target.database,
    );
    if (!result.found) {
      throw new SessionTranscriptStorageUnavailableError(result.reason);
    }
    return result.value;
  };
  const readSnapshot = <T>(read: (projection: CurrentTranscriptProjection) => T): T => {
    const result = readDatabase((database) =>
      readCurrentProjectionSnapshot(
        database,
        {
          agentId: target.transcript.agentId,
          sessionId: target.transcript.sessionId,
          sessionKey: target.transcript.sessionKey,
          databaseAgentId: target.database.agentId,
          path: target.database.path,
        },
        (projection, cold) => {
          if (cold) {
            projection.readColdPayload = createSessionColdPayloadReader(
              database,
              target.transcript.sessionId,
            );
          }
          projection.resolveVisibleHistory = resolveWorkerVisibleHistoryProjection;
          return read(projection);
        },
        undefined,
        { allowCold: true },
      ),
    );
    if (result.kind === "unavailable") {
      throw new SessionTranscriptProjectionUnavailableError(target.transcript.sessionId);
    }
    return result.value;
  };
  const subagentCoordination = createBoundSessionHistorySubagentProjection(
    readSnapshot,
    target.stateDatabase,
    () => (sourceDatabases ??= resolveSourceDatabases?.()),
  );
  return {
    readRecentUsage: (maxBytes: number) =>
      readSnapshot((projection) =>
        aggregateSessionTranscriptUsage(
          readRecentSessionTranscriptMessageEventsFromProjection(projection, {
            maxBytes,
            maxLines: 1000,
            maxMessages: 1000,
            sinceUsageBoundary: true,
          }).events.map(({ event }) => asOptionalRecord(event)?.message),
        ),
      ),
    readHistoryEventPage: (
      options: Parameters<typeof readSessionTranscriptHistoryEventPageFromProjection>[1],
    ) =>
      readSnapshot((projection) =>
        readSessionTranscriptHistoryEventPageFromProjection(projection, options),
      ),
    readHistoryRevision: () =>
      readSnapshot((projection) => ({
        database: projection.database.db,
        generation: projection.generation,
        updatedAt: projection.version.updatedAt,
        indexedSeq: projection.state.indexedSeq,
        leafEventId: projection.state.leafEventId,
      })),
    readTranscriptAccounting: (
      options: SessionTranscriptAccountingOptions,
      onStats?: Parameters<typeof readSessionTranscriptAccountingFromProjection>[2],
    ) =>
      readSnapshot((projection) =>
        readSessionTranscriptAccountingFromProjection(projection, options, onStats),
      ),
    readBoundedMessageTail: (options: SessionTranscriptBoundedMessageTailOptions) =>
      readSnapshot((projection) =>
        readSessionTranscriptBoundedMessageTailPageFromProjection(projection, options),
      ),
    readRecentConversationText: (options: ReadRecentSessionConversationTurnOptions) =>
      readSnapshot((projection) =>
        readRecentTranscriptConversationText(
          (page) => readSessionTranscriptBoundedMessageTailPageFromProjection(projection, page),
          options,
        ),
      ),
    readArtifactSummaries: async (
      query: Extract<SessionArtifactReadQuery, { kind: "list" }>,
      externalSeed?: ArtifactSummaryExternalSeed,
      assistantFallback?: boolean,
    ) => {
      const { readArtifactSummariesSyncFromProjection } =
        await import("./session-artifact-read.js");
      const projectAttachment = query.includeAttachments
        ? (await import("./session-file-attachment-message.js")).sessionFileAttachmentMessage
        : undefined;
      return readSnapshot((projection) =>
        readArtifactSummariesSyncFromProjection(
          projection,
          query,
          projectAttachment,
          externalSeed,
          assistantFallback,
        ),
      );
    },
    readReactions: () =>
      readDatabase((database) => {
        if (!target.transcript.sessionKey) {
          throw new Error("Reaction reads require a session key");
        }
        return listSessionReactionsInDatabase(database, target.transcript.sessionKey, {
          sessionId: target.transcript.sessionId,
        });
      }),
    readConversationBinding: (conversationRef: string): SessionConversationBinding | null =>
      readDatabase((database) => {
        const conversation = resolveConversationInDatabase(database, conversationRef);
        if (!conversation) {
          return null;
        }
        const { channel, accountId, target: address, threadId, nativeChannelId } = conversation;
        return { channel, accountId, target: address, threadId, nativeChannelId };
      }),
    readTranscriptBinding: (ancestorOfSessionId?: string) =>
      readSnapshot((projection) =>
        readSessionTranscriptBindingFromProjection(projection, ancestorOfSessionId),
      ),
    readTranscriptDisplayDelta: (limits: SessionTranscriptRawDeltaLimits) =>
      readSnapshot((projection) => readTranscriptDisplayDeltaFromProjection(projection, limits)),
    ...createSessionTranscriptReader({
      subagentCoordination,
      resolveTarget: async () => target.transcript,
      readSnapshot: async (_transcript, read) => readSnapshot(read),
    }),
    subagentCoordination,
  };
}
