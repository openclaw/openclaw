import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db-contract.js";
import { assertConversationAuthority } from "./conversation-authority.js";
import type { SessionEntryPatchOptions } from "./session-accessor.sqlite-contract.js";
import {
  resolveConversationInDatabase,
  selectConversationRowsFromDatabase,
} from "./session-accessor.sqlite-conversation-read.js";
import {
  assertLifecycleTargetSnapshotUnchanged,
  type SqliteLifecycleTargetSnapshot,
} from "./session-accessor.sqlite-entry-equality.js";
import {
  readSessionIdentitySnapshot,
  writeSessionEntry,
} from "./session-accessor.sqlite-entry-store.js";
import { assertCanonicalSqliteSessionKeysCurrent } from "./session-canonical-key.js";
import type { SessionEntryPatchWriteIntent } from "./session-entry-patch-operation.js";
import type { SessionEntryPatchGuard } from "./session-entry-patch.types.js";
import type { SessionEntryWritePostimages } from "./session-entry-write-postimage.js";
import { collectSessionEntryLookupKeys } from "./store-entry.js";
import type { InternalSessionEntry as SessionEntry } from "./types.js";

type SessionEntryIdentityChange = {
  previous: Map<string, SessionEntry>;
  current: Map<string, SessionEntry>;
};

type SessionEntryPatchMutation = {
  applied: boolean;
  entry: SessionEntry;
  identity?: SessionEntryIdentityChange;
  postimages?: SessionEntryWritePostimages;
};

export function replaceSessionEntryInDatabase(
  database: OpenClawAgentDatabase,
  sessionKey: string,
  entry: SessionEntry,
): SessionEntryIdentityChange {
  const identityKeys = collectSessionEntryLookupKeys(sessionKey);
  const previous = readSessionIdentitySnapshot(database, identityKeys);
  const written = writeSessionEntry(database, sessionKey, entry, {
    archiveUndo: { kind: "invalidate" },
  });
  const current = new Map(previous);
  current.set(sessionKey, written);
  return { previous, current };
}

export function readTitlePrimaryInDatabase(
  database: OpenClawAgentDatabase,
  row: SqliteLifecycleTargetSnapshot[number] | undefined,
) {
  if (!row) {
    return undefined;
  }
  return selectConversationRowsFromDatabase(database, {
    primarySession: { sessionId: row.entry.sessionId, sessionKey: row.sessionKey },
  })[0];
}

export function applySessionEntryPatchInDatabase(
  database: OpenClawAgentDatabase,
  params: SessionEntryPatchWriteIntent & {
    operationLabel: "session-entry.patch" | "session-entry-target.patch";
    validateCanonicalKeys: boolean;
    readSnapshot: (database: OpenClawAgentDatabase) => SqliteLifecycleTargetSnapshot;
    prepared: SqliteLifecycleTargetSnapshot;
    sessionKey: string;
    writeBase: SessionEntry;
    next: SessionEntry | undefined;
    options: Pick<
      SessionEntryPatchOptions,
      "consumePendingReset" | "assertCommitAllowed" | "providerReviewMutation"
    > & { workerGuard?: Pick<SessionEntryPatchGuard, "conversation"> };
  },
): SessionEntryPatchMutation {
  if (params.validateCanonicalKeys) {
    assertCanonicalSqliteSessionKeysCurrent(database);
  }
  const fresh = params.readSnapshot(database);
  assertLifecycleTargetSnapshotUnchanged(params.prepared, fresh, params.operationLabel);
  return writeSessionEntryPatchInDatabase(database, { ...params, fresh });
}

export function writeSessionEntryPatchInDatabase(
  database: OpenClawAgentDatabase,
  params: Pick<
    Parameters<typeof applySessionEntryPatchInDatabase>[1],
    "sessionKey" | "writeBase" | "next" | "options" | keyof SessionEntryPatchWriteIntent
  > & { fresh: SqliteLifecycleTargetSnapshot },
): SessionEntryPatchMutation {
  const { fresh } = params;
  params.options.assertCommitAllowed?.();
  const conversation = params.options.workerGuard?.conversation;
  if (conversation) {
    assertConversationAuthority(
      resolveConversationInDatabase(database, conversation.conversationRef),
      conversation,
    );
  }
  // A topic edit confirms a remote address, not the session that currently owns it.
  if (
    !params.next ||
    (params.expectedForumRef &&
      fresh[0]?.window?.row?.primary_conversation_id !== params.expectedForumRef)
  ) {
    return { applied: false, entry: structuredClone(params.writeBase) };
  }
  const previous = new Map(fresh.map((row) => [row.sessionKey, row.entry]));
  const selectedPreviousEntry = fresh[0]?.entry ?? params.writeBase;
  const postimages: SessionEntryWritePostimages = new Map();
  const persisted = writeSessionEntry(database, params.sessionKey, params.next, {
    threadOwnerId: params.threadOwnerId,
    shellCallMutation: params.shellCallMutation,
    authoringPresentationMutation: params.authoringPresentationMutation,
    archiveUndo: params.invalidateArchiveUndo ? { kind: "invalidate" } : undefined,
    ...(params.options.consumePendingReset ? { consumePendingReset: true } : {}),
    ...(params.options.providerReviewMutation ? { providerReviewMutation: true } : {}),
    previousEntry: selectedPreviousEntry,
    postimages,
    canonicalPreviousEntry: fresh[0]?.sessionKey === params.sessionKey ? fresh[0].entry : null,
    ...(fresh[0]?.sessionKey === params.sessionKey
      ? {
          canonicalPreviousRow: fresh[0].row,
          canonicalPreviousWindow: fresh[0].window,
          canonicalPreviousSideTables: fresh[0].sideTables,
        }
      : {}),
  });
  if (postimages.get(params.sessionKey)?.changed === false) {
    return { applied: true, entry: persisted };
  }
  return {
    applied: true,
    entry: persisted,
    identity: { previous, current: new Map([[params.sessionKey, persisted]]) },
    postimages,
  };
}
