import { withOpenClawAgentDatabaseReadOnly } from "../../state/openclaw-agent-db-readonly.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import type { ExactSessionEntry, SessionAccessScope } from "./session-accessor.sqlite-contract.js";
import {
  readExactSessionEntryCandidatesWithDatabase,
  resolveSessionEntryWithDatabase,
  type SessionEntryCandidatesScope,
  type SessionEntryResolutionOptions,
} from "./session-accessor.sqlite-exact-read.js";
import { isSqliteSessionOwnerProvenAbsent } from "./session-accessor.sqlite-owner-projection.js";
import type { SessionEntryReadScope } from "./session-accessor.types.js";
import type { InternalSessionEntry as SessionEntry } from "./types.js";

const withAdmittedSessionEntryDatabase: typeof withOpenClawAgentDatabaseReadOnly = (
  read,
  options,
) => ({ found: true, value: read(openOpenClawAgentDatabase(options)) });

export function loadSessionEntry(scope: SessionAccessScope): SessionEntry | undefined {
  return resolveSessionEntry(scope).existing;
}

/** `entry.owner` alone can't tell "no owner" from an owner the projection couldn't decode. */
export function loadSessionEntryWithOwnerAbsence(scope: SessionAccessScope): {
  entry: SessionEntry | undefined;
  ownerAbsent: boolean;
} {
  let database: ReturnType<typeof openOpenClawAgentDatabase> | undefined;
  const { existing: entry, normalizedKey } = resolveSessionEntryWithDatabase(
    scope,
    {},
    (read, options) => {
      database = openOpenClawAgentDatabase(options);
      return { found: true, value: read(database) };
    },
  );
  // A memory session opens no database and has no owner columns to misread.
  const ownerAbsent =
    entry !== undefined &&
    !entry.owner &&
    (!database || isSqliteSessionOwnerProvenAbsent(database.db, normalizedKey));
  return { entry, ownerAbsent };
}

export function resolveSessionEntry(
  scope: SessionAccessScope,
  options: SessionEntryResolutionOptions = {},
) {
  return resolveSessionEntryWithDatabase(
    scope,
    options,
    options.readOnly ? withOpenClawAgentDatabaseReadOnly : withAdmittedSessionEntryDatabase,
  );
}

export function loadExactSessionEntry(scope: SessionEntryReadScope): ExactSessionEntry | undefined {
  return loadExactSessionEntryCandidates({
    ...scope,
    sessionKeys: [scope.sessionKey],
    readOnly: false,
  })[0];
}

export function loadExactSessionEntryCandidates(
  scope: SessionEntryCandidatesScope,
): ExactSessionEntry[] {
  return readExactSessionEntryCandidatesWithDatabase(
    scope,
    scope.readOnly ? withOpenClawAgentDatabaseReadOnly : withAdmittedSessionEntryDatabase,
  );
}
