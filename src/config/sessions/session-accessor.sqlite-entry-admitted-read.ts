import { withOpenClawAgentDatabaseReadOnly } from "../../state/openclaw-agent-db-readonly.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import type { ExactSessionEntry, SessionAccessScope } from "./session-accessor.sqlite-contract.js";
import {
  readExactSessionEntryCandidatesWithDatabase,
  resolveSessionEntryWithDatabase,
  type SessionEntryCandidatesScope,
  type SessionEntryResolutionOptions,
} from "./session-accessor.sqlite-exact-read.js";
import type { SessionEntryReadScope } from "./session-accessor.types.js";
import type { InternalSessionEntry as SessionEntry } from "./types.js";

const withAdmittedSessionEntryDatabase: typeof withOpenClawAgentDatabaseReadOnly = (
  read,
  options,
) => ({ found: true, value: read(openOpenClawAgentDatabase(options)) });

export function loadSessionEntry(scope: SessionAccessScope): SessionEntry | undefined {
  return resolveSessionEntry(scope).existing;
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
