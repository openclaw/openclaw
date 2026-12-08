import { isDeepStrictEqual, toUSVString } from "node:util";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
} from "../../infra/kysely-sync.js";
import { withSqliteDatabaseWriteScope } from "../../infra/sqlite-database-admission.js";
import {
  runOpenClawAgentWriteTransaction,
  type OpenClawAgentDatabase,
} from "../../state/openclaw-agent-db.js";
import type { SessionAccessScope } from "./session-accessor.sqlite-contract.js";
import { publishSessionSharingMemberChange } from "./session-accessor.sqlite-entry-cache.js";
import { readSessionEntryInstanceId } from "./session-accessor.sqlite-entry-identity.js";
import { readExactSessionEntryRow } from "./session-accessor.sqlite-entry-read.js";
import { advanceSessionRecipientAuthorityInTransaction } from "./session-accessor.sqlite-recipient-authority.js";
import {
  resolveSqliteScope,
  toDatabaseOptions,
  type ResolvedSqliteScope,
} from "./session-accessor.sqlite-scope.js";
import { readSessionActorTransactionState } from "./session-actor-transaction.js";
import type { SessionMember } from "./session-membership-facts.types.js";
import { revokeSessionParticipationQueueInTransaction } from "./session-participation-queue.kernel.js";
import type { SessionSharingExpectedEntry } from "./session-sharing-authority.types.js";
import { getSessionMemberKysely } from "./session-sharing-store.kernel.js";
import type {
  SessionMemberAdd,
  SessionMemberSetAccess,
  SessionMemberAccessChange,
} from "./session-sharing-store.types.js";
export type { SessionSharingExpectedEntry } from "./session-sharing-authority.types.js";

// Membership is bound to a live session entry, never a transcript placeholder.
// Authorization is rechecked before these transactions, but a reset/recreate
// can replace the row under the same key in between; the optional expected id
// adds a caller snapshot check after the canonical node/entry check.
function assertAuthorizedSessionInstance(
  database: OpenClawAgentDatabase,
  sessionKey: string,
  expectedSessionId: string | undefined,
  expectedEntry?: SessionSharingExpectedEntry,
): string {
  const entry = expectedEntry
    ? readExactSessionEntryRow(database, sessionKey, "list")?.entry
    : undefined;
  const sessionId = expectedEntry
    ? entry?.sessionId
    : readSessionEntryInstanceId(database, sessionKey);
  if (
    sessionId === undefined ||
    (expectedSessionId !== undefined && sessionId !== expectedSessionId)
  ) {
    throw new Error("session changed before sharing mutation");
  }
  if (expectedEntry) {
    if (
      !entry ||
      !isDeepStrictEqual(
        {
          sessionId: entry.sessionId,
          createdActor: entry.createdActor,
          visibility: entry.visibility,
          incognito: entry.incognito,
        },
        expectedEntry,
      )
    ) {
      throw new Error("session ownership changed before sharing mutation");
    }
  }
  return sessionId;
}

function publishCommittedSessionMembership(
  database: OpenClawAgentDatabase,
  agentId: string,
  sessionKey: string,
  sessionId: string,
  identityId: string,
  present: boolean,
  access?: SessionMember["access"],
): void {
  publishSessionSharingMemberChange(
    database,
    sessionKey,
    {
      kind: "member",
      sessionId,
      identityId: toUSVString(identityId),
      present,
      ...(access !== undefined ? { access } : {}),
    },
    agentId,
  );
}

export function addSessionMember(
  scope: SessionAccessScope,
  params: SessionMemberAdd,
): { member: SessionMember; inserted: boolean } {
  const resolved = resolveSqliteScope(scope);
  return runOpenClawAgentWriteTransaction(
    (database) => addSessionMemberInTransaction(database, resolved, params),
    toDatabaseOptions(resolved),
    { operationLabel: "session.sharing.add-member" },
  );
}

/** Transcript invitations borrow the existing writer so a posted tag and access cannot diverge. */
export function addSessionMemberInTransaction(
  database: OpenClawAgentDatabase,
  scope: Pick<ResolvedSqliteScope, "agentId" | "sessionKey">,
  params: SessionMemberAdd,
): { member: SessionMember; inserted: boolean } {
  const identityId = params.identityId.trim();
  const addedBy = params.addedBy.trim();
  if (!identityId || !addedBy) {
    throw new Error("session member identity and actor are required");
  }
  const { agentId, sessionKey } = scope;
  const addedAt = params.addedAt ?? Date.now();
  const sessionId = assertAuthorizedSessionInstance(
    database,
    sessionKey,
    params.expectedSessionId,
    params.expectedEntry,
  );
  const db = getSessionMemberKysely(database);
  const result = withSqliteDatabaseWriteScope(database.db, [sessionKey], () =>
    executeSqliteQuerySync(
      database.db,
      db
        .insertInto("session_members")
        .values({
          session_key: sessionKey,
          identity_id: identityId,
          added_by: addedBy,
          added_at: addedAt,
          access: params.access ?? null,
        })
        .onConflict((conflict) => conflict.columns(["session_key", "identity_id"]).doNothing()),
    ),
  );
  const changed = (result.numAffectedRows ?? 0n) > 0n;
  if (changed) {
    const actor = readSessionActorTransactionState(database, { sessionKey, sessionId });
    if (actor) {
      actor.hot.members = [
        ...actor.hot.members,
        {
          identityId: toUSVString(identityId),
          addedBy: toUSVString(addedBy),
          addedAt,
          ...(params.access !== undefined ? { access: params.access } : {}),
        },
      ];
    }
    publishCommittedSessionMembership(
      database,
      agentId,
      sessionKey,
      sessionId,
      identityId,
      true,
      params.access,
    );
  }
  return {
    member: {
      identityId,
      addedBy,
      addedAt,
      ...(params.access !== undefined ? { access: params.access } : {}),
    },
    inserted: changed,
  };
}

export function setSessionMemberAccess(
  scope: SessionAccessScope,
  params: SessionMemberSetAccess,
): SessionMemberAccessChange | undefined {
  const identityId = params.identityId.trim();
  if (!identityId) {
    return undefined;
  }
  const resolved = resolveSqliteScope(scope);
  const { agentId, sessionKey } = resolved;
  return runOpenClawAgentWriteTransaction(
    (database) => {
      const sessionId = assertAuthorizedSessionInstance(
        database,
        sessionKey,
        params.expectedSessionId,
        params.expectedEntry,
      );
      const db = getSessionMemberKysely(database);
      const previous = executeSqliteQueryTakeFirstSync(
        database.db,
        db
          .selectFrom("session_members")
          .select("access")
          .where("session_key", "=", sessionKey)
          .where("identity_id", "=", identityId),
      );
      if (!previous) {
        return undefined;
      }
      const result = {
        changed: previous.access !== params.access,
        ...(previous.access != null ? { previousAccess: previous.access } : {}),
      };
      if (!result.changed) {
        return result;
      }
      withSqliteDatabaseWriteScope(database.db, [sessionKey], () =>
        executeSqliteQuerySync(
          database.db,
          db
            .updateTable("session_members")
            .set({ access: params.access })
            .where("session_key", "=", sessionKey)
            .where("identity_id", "=", identityId),
        ),
      );
      if (params.access !== "send") {
        for (const profileId of new Set([identityId, params.revokedProfileId ?? identityId])) {
          revokeSessionParticipationQueueInTransaction(database, {
            sessionKey,
            sessionId,
            profileId,
          });
        }
      }
      const actor = readSessionActorTransactionState(database, { sessionKey, sessionId });
      if (actor) {
        const member = actor.hot.members.find((row) => row.identityId === toUSVString(identityId));
        if (member) {
          member.access = params.access;
        }
      }
      publishCommittedSessionMembership(
        database,
        agentId,
        sessionKey,
        sessionId,
        identityId,
        true,
        params.access,
      );
      return result;
    },
    toDatabaseOptions(resolved),
    { operationLabel: "session.sharing.set-member-access" },
  );
}

export function removeSessionMember(
  scope: SessionAccessScope,
  identityId: string,
  expected?: Pick<SessionMember, "addedBy" | "addedAt">,
  expectedSessionId?: string,
  expectedEntry?: SessionSharingExpectedEntry,
  revokedProfileId?: string,
): SessionMember | null {
  const normalizedIdentityId = identityId.trim();
  if (!normalizedIdentityId) {
    return null;
  }
  const resolved = resolveSqliteScope(scope);
  const { agentId, sessionKey } = resolved;
  return runOpenClawAgentWriteTransaction(
    (database) => {
      const sessionId = assertAuthorizedSessionInstance(
        database,
        sessionKey,
        expectedSessionId,
        expectedEntry,
      );
      const db = getSessionMemberKysely(database);
      // SQLite replaces lone surrogates at binding; the expected grant uses decoded row values.
      if (expected && expected.addedBy !== toUSVString(expected.addedBy)) {
        return null;
      }
      let removal = db
        .deleteFrom("session_members")
        .where("session_key", "=", sessionKey)
        .where("identity_id", "=", normalizedIdentityId);
      if (expected) {
        removal = removal
          .where("added_by", "=", expected.addedBy)
          .where("added_at", "=", expected.addedAt);
      }
      const row = withSqliteDatabaseWriteScope(database.db, [sessionKey], () =>
        executeSqliteQueryTakeFirstSync(
          database.db,
          removal.returning(["identity_id", "added_by", "added_at", "access"]),
        ),
      );
      if (!row) {
        return null;
      }
      // Removal revokes access, so advance recipient authority before observers
      // are notified of the membership change.
      advanceSessionRecipientAuthorityInTransaction(database, sessionKey);
      for (const profileId of new Set([
        normalizedIdentityId,
        revokedProfileId ?? normalizedIdentityId,
      ])) {
        revokeSessionParticipationQueueInTransaction(database, {
          sessionKey,
          sessionId,
          profileId,
        });
      }
      const actor = readSessionActorTransactionState(database, { sessionKey, sessionId });
      if (actor) {
        actor.hot.members = actor.hot.members.filter(
          (member) => member.identityId !== row.identity_id,
        );
      }
      publishCommittedSessionMembership(
        database,
        agentId,
        sessionKey,
        sessionId,
        normalizedIdentityId,
        false,
      );
      return {
        identityId: row.identity_id,
        addedBy: row.added_by,
        addedAt: row.added_at,
        ...(row.access !== null ? { access: row.access } : {}),
      };
    },
    toDatabaseOptions(resolved),
    { operationLabel: "session.sharing.remove-member" },
  );
}
