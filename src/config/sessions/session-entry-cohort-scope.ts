import path from "node:path";
import { normalizeAgentId } from "../../routing/session-key.js";
import { resolveStateDir } from "../state-dir.js";
import { resolveSqliteSessionKey } from "./session-accessor.sqlite-scope-helpers.js";
import type { SessionAccessScope } from "./session-accessor.types.js";
import type { SessionEntryCohortReader } from "./session-entry-read-runtime.types.js";
import { sameSessionTranscriptStorePath } from "./transcript-store-identity.js";

export function matchSessionEntryCohortScope(
  reader: SessionEntryCohortReader,
  input: SessionAccessScope,
) {
  reader.assertCurrent();
  return matchTarget(reader, input);
}

function matchTarget(reader: SessionEntryCohortReader, input: SessionAccessScope) {
  const key = resolveSqliteSessionKey(input.sessionKey, reader.logicalAgentId);
  const storePath = input.storePath ? path.resolve(input.storePath) : undefined;
  if (
    key !== reader.sessionKey ||
    (input.agentId && normalizeAgentId(input.agentId) !== reader.logicalAgentId) ||
    (storePath &&
      !reader.storePaths.some((candidate) =>
        sameSessionTranscriptStorePath(candidate, storePath),
      )) ||
    (input.env && resolveStateDir(input.env) !== resolveStateDir(reader.database.env))
  ) {
    return undefined;
  }
  return key;
}

export function assertSessionEntryCohortScope(
  reader: SessionEntryCohortReader,
  input: SessionAccessScope,
) {
  reader.assertCurrent();
  return assertOrderedSessionEntryTarget(reader, input);
}

// Only for withRead callers. The worker is pinned after the ordered reservation.
export function assertOrderedSessionEntryTarget(
  reader: SessionEntryCohortReader,
  input: SessionAccessScope,
) {
  const key = matchTarget(reader, input);
  if (key === undefined) {
    throw new Error("Session read differs from its original admitted target");
  }
  return key;
}
