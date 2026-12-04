import { isDeepStrictEqual } from "node:util";
import {
  currentSqliteWorkerOperationAdmission,
  type SqliteWorkerOperationContext,
} from "../../infra/sqlite-worker-operation-settlement.js";
import { readOpenClawAgentDatabaseIdentity } from "../../state/openclaw-agent-db-identity.js";
import type { OpenClawAgentReadOnlyDatabase } from "../../state/openclaw-agent-db-readonly.js";
import { SessionMetadataUnavailableError } from "../../state/session-metadata-unavailable-error.js";
import { selectConversationRowsFromDatabase } from "./session-accessor.sqlite-conversation-read.js";
import { readExactSessionEntryRowValidated } from "./session-accessor.sqlite-entry-read.js";
import { readTranscriptContextVersionInTransaction } from "./session-accessor.sqlite-transcript-state.js";
import { createSessionEntryReadScope } from "./session-entry-cohort.worker.js";
import type { SessionEntryPatchCommit } from "./session-entry-patch.types.js";
import type {
  SessionExactEntriesWorkerInput,
  SessionExactEntriesWorkerResult,
} from "./session-entry-read.types.js";
import { listSessionMembersInDatabase } from "./session-sharing-store.kernel.js";
import type { SessionSourceValidation } from "./session-source-authority.js";
import {
  assertSessionStoreReadCandidate,
  type SessionStoreReadCustody,
} from "./session-store-read-candidates.js";
import type { InternalSessionEntry as SessionEntry } from "./types.js";

const retainedOperationReadCustody = new WeakMap<
  SqliteWorkerOperationContext,
  SessionStoreReadCustody[]
>();

// Keep predicate-only custody (such as fresh transcript/turn sources) enforced through commit.
function retainOperationReadCustody(custody: readonly SessionStoreReadCustody[]): void {
  const scope = currentSqliteWorkerOperationAdmission.getStore();
  if (!scope?.active || custody.length === 0) {
    return;
  }
  const { owner } = scope;
  let retained = retainedOperationReadCustody.get(owner);
  if (!retained) {
    const entries: SessionStoreReadCustody[] = [];
    retained = entries;
    retainedOperationReadCustody.set(owner, entries);
    const previous = owner.assertPhysicalSourceCurrent;
    owner.assertPhysicalSourceCurrent = () => {
      previous?.();
      for (const source of entries) {
        assertSessionStoreReadCandidate(source.sourcePath, source.candidates);
      }
    };
  }
  for (const source of custody) {
    if (
      !retained.some(
        (existing) =>
          existing.sourcePath === source.sourcePath &&
          isDeepStrictEqual(existing.candidates, source.candidates),
      )
    ) {
      retained.push(source);
    }
  }
}

/** Currentness reads use the same admitted database and snapshot as entry reads. */
export function readSessionSourceChecks(
  request: SessionExactEntriesWorkerInput,
  capturedDatabase?: OpenClawAgentReadOnlyDatabase,
): SessionExactEntriesWorkerResult {
  const { readDatabase, snapshot } = createSessionEntryReadScope(capturedDatabase);
  const result = readDatabase(
    (database) =>
      snapshot(database, () => ({
        kind: "session-exact-entries" as const,
        entries: [],
        lifecycleTimestamps: {},
        sourceValidation: readSessionSourceValidation(database, request.sourceChecks),
      })),
    { ...request.database, env: request.env },
  );
  if (result.found) {
    return result.value;
  }
  if (result.reason !== "database-missing") {
    throw new SessionMetadataUnavailableError(result.reason);
  }
  return {
    kind: "session-exact-entries",
    entries: [],
    lifecycleTimestamps: {},
    sourceValidation: {
      conversationMatches: [],
      refusedSource: { index: 0, facts: { entry: undefined } },
    },
  };
}

export function readSessionSourceValidation(
  database: Parameters<typeof readExactSessionEntryRowValidated>[0],
  sources: SessionEntryPatchCommit["sources"],
  identity = readOpenClawAgentDatabaseIdentity(database).identity,
  entries?: ReadonlyMap<string, SessionEntry | undefined>,
): SessionSourceValidation {
  const validation: SessionSourceValidation = { conversationMatches: [] };
  const validatedCustody: SessionStoreReadCustody[] = [];
  for (const [index, source] of (sources ?? []).entries()) {
    if (identity !== source.source.databaseIdentity) {
      return { ...validation, refusedSource: { index, facts: { entry: undefined } } };
    }
    if (source.readCustody?.length) {
      try {
        for (const custody of source.readCustody) {
          assertSessionStoreReadCandidate(custody.sourcePath, custody.candidates);
          validatedCustody.push(custody);
        }
      } catch {
        return { ...validation, refusedSource: { index, facts: { entry: undefined } } };
      }
    }
    const entry = entries?.has(source.sessionKey)
      ? entries.get(source.sessionKey)
      : readExactSessionEntryRowValidated(database, source.sessionKey)?.entry;
    const members =
      source.members === undefined
        ? undefined
        : listSessionMembersInDatabase(database, source.sessionKey).map(
            (member) => member.identityId,
          );
    const alternatives = source.conversationAlternatives;
    let matching: number[] | undefined;
    if (alternatives) {
      const refs = [
        ...new Set(
          alternatives.flatMap((alternative) =>
            alternative.map(({ conversationRef }) => conversationRef),
          ),
        ),
      ];
      const rows = refs.length
        ? selectConversationRowsFromDatabase(database, {
            conversationRefs: refs,
            currentBindingOnly: true,
          })
        : [];
      const selected = new Map(
        rows.map((row) => [
          row.conversationRef,
          row.sessionKey && row.sessionId ? row.sessionKey : null,
        ]),
      );
      matching = alternatives.flatMap((alternative, alternativeIndex) =>
        alternative.every(
          (predicate) => (selected.get(predicate.conversationRef) ?? null) === predicate.sessionKey,
        )
          ? [alternativeIndex]
          : [],
      );
    }
    if (
      Boolean(entry) !== Boolean(source.expected) ||
      source.fields.some((field) => !isDeepStrictEqual(entry?.[field], source.expected?.[field])) ||
      matching?.length === 0 ||
      (members !== undefined && !isDeepStrictEqual(members, source.members)) ||
      (source.transcript &&
        !isDeepStrictEqual(
          { ...readTranscriptContextVersionInTransaction(database, source.transcript.sessionId) },
          source.transcript.version,
        ))
    ) {
      return { ...validation, refusedSource: { index, facts: { entry, members } } };
    }
    if (matching) {
      validation.conversationMatches.push({ index, alternatives: matching });
    }
  }
  retainOperationReadCustody(validatedCustody);
  return validation;
}
