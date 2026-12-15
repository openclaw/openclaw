import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { SessionMemberPermissionLevel } from "../../../packages/gateway-protocol/src/schema/sessions-sharing.js";
import {
  executeSqliteQuerySync,
  iterateSqliteQuerySync,
  sqliteStringSet,
} from "../../infra/kysely-sync.js";
import { sqlPublicationAnchor } from "../../infra/sql-connection.js";
import { SQLITE_BYTE_PAGE_ROWS } from "../../infra/sqlite-byte-page.js";
import { withSqlitePostCommitPublications } from "../../infra/sqlite-post-commit.js";
import { runSqliteReadSnapshotSync } from "../../infra/sqlite-transaction.js";
import { readOpenClawAgentDatabaseIdentity } from "../../state/openclaw-agent-db-identity.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { isInternalSessionEffectsKey } from "./internal-session-key.js";
import { validateDeliveryCanonicalSessionEntry } from "./session-accessor.sqlite-entry-read.js";
import { participantRecordsBySessionKey } from "./session-accessor.sqlite-participant-projection.js";
import { getSessionKysely } from "./session-accessor.sqlite-scope.js";
import { parseSessionEntryJson } from "./session-accessor.sqlite-status.js";
import { assertCanonicalSqliteSessionKeysCurrent } from "./session-canonical-key.js";
import { readSessionMemberAccess } from "./session-member-access-facts.js";
import type {
  SessionMembershipFact,
  SessionMembershipFacts,
  SessionParticipantProjection,
} from "./session-membership-facts.types.js";

/** The read-only worker projects a store once, then only keys named by committed publications. */
export function readSessionMembershipFactsInDatabase(
  database: Pick<OpenClawAgentDatabase, "agentId" | "db">,
  sessionKeys?: readonly string[],
): SessionMembershipFacts {
  const { identity, birthtime } = readOpenClawAgentDatabaseIdentity(database);
  if (typeof identity !== "string") {
    throw new Error("Durable session membership requires a physical database");
  }
  return {
    kind: "session-membership-facts",
    identity,
    birthtime,
    facts: readSessionMembershipRowsInDatabase(database, sessionKeys),
  };
}

/** Connection-bound catalog rows; the transport supplies its own store identity. */
function readSessionMembershipRowsInDatabase(
  database: Pick<OpenClawAgentDatabase, "agentId" | "db">,
  sessionKeys?: readonly string[],
): SessionMembershipFact[] {
  if (sessionKeys?.length === 0) {
    return [];
  }
  return withSqlitePostCommitPublications(sqlPublicationAnchor(database.db), () =>
    runSqliteReadSnapshotSync(database.db, () => {
      assertCanonicalSqliteSessionKeysCurrent(database);
      let entries = getSessionKysely(database.db)
        .selectFrom("session_nodes")
        .select(["session_key", "entry_json", "updated_at"])
        .orderBy("session_key")
        .limit(SQLITE_BYTE_PAGE_ROWS);
      let members = getSessionKysely(database.db)
        .selectFrom("session_members")
        .select(["session_key", "identity_id", "access"])
        .orderBy("session_key")
        .orderBy("identity_id");
      if (sessionKeys) {
        entries = entries.where("session_key", "in", sqliteStringSet(sessionKeys));
        members = members.where("session_key", "in", sqliteStringSet(sessionKeys));
      }
      const facts = new Map<string, SessionMembershipFact>();
      const noMembership: readonly string[] = [];
      const noParticipants: SessionParticipantProjection = {};
      const readableKeys: string[] = [];
      let after: string | undefined;
      let count: number;
      do {
        count = 0;
        const page = after === undefined ? entries : entries.where("session_key", ">", after);
        for (const row of iterateSqliteQuerySync(database.db, page)) {
          after = row.session_key;
          count++;
          const entry = parseSessionEntryJson(row, "list");
          if (!entry) {
            continue;
          }
          const internal = isInternalSessionEffectsKey(row.session_key);
          if (!internal) {
            validateDeliveryCanonicalSessionEntry(row.session_key, entry);
          }
          readableKeys.push(row.session_key);
          facts.set(row.session_key, [
            row.session_key,
            internal ? null : (normalizeOptionalString(entry.category) ?? null),
            noMembership,
            noParticipants,
            entry.sessionId,
          ]);
        }
      } while (count === SQLITE_BYTE_PAGE_ROWS);
      const memberships = new Map<string, string[]>();
      const levels = new Map<string, Record<string, SessionMemberPermissionLevel>>();
      for (const row of executeSqliteQuerySync(database.db, members).rows) {
        const values = memberships.get(row.session_key) ?? [];
        values.push(row.identity_id);
        memberships.set(row.session_key, values);
        if (row.access !== null) {
          const access = levels.get(row.session_key) ?? {};
          levels.set(row.session_key, {
            ...access,
            [row.identity_id]: readSessionMemberAccess(row.access)!,
          });
        }
      }
      for (const [sessionKey, values] of memberships) {
        const current = facts.get(sessionKey);
        facts.set(sessionKey, [
          sessionKey,
          current?.[1] ?? null,
          values,
          current?.[3] ?? noParticipants,
          current?.[4] ?? null,
          ...(levels.has(sessionKey) ? ([levels.get(sessionKey)!] as const) : ([] as const)),
        ]);
      }
      // Sharing survives worker transport; the Gateway freezes these snapshots before use.
      // The complete ordered identity key and its lookup live only for this database read.
      const participants = new Map<string, SessionParticipantProjection>();
      for (const [sessionKey, records] of participantRecordsBySessionKey(
        database.db,
        readableKeys,
      )) {
        const current = facts.get(sessionKey);
        const key = JSON.stringify(records.map(({ identity }) => identity));
        let projection = participants.get(key);
        if (!projection) {
          projection = {
            participants: records.map(({ identity }) => ({ identity })),
            participantCount: records.length,
          };
          participants.set(key, projection);
        }
        facts.set(sessionKey, [
          sessionKey,
          current?.[1] ?? null,
          current?.[2] ?? noMembership,
          projection,
          current?.[4] ?? null,
          ...(levels.has(sessionKey) ? ([levels.get(sessionKey)!] as const) : ([] as const)),
        ]);
      }
      return [...facts.values()];
    }),
  );
}
