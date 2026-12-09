import path from "node:path";
import { normalizeAgentId, parseAgentSessionKey } from "../../routing/session-key.js";
import type { AgentDatabaseRegistryChange } from "../../state/openclaw-agent-db-contract.js";
import { resolveOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import { captureMemoryExactSessionReader } from "./session-accessor.memory-exact-read.js";
import { resolveSqliteSessionKey } from "./session-accessor.sqlite-scope-helpers.js";
import type {
  SessionEntryReadScope,
  SessionEntryTargetPatchScope,
} from "./session-accessor.types.js";
import { readAdmittedSessionEntry } from "./session-entry-read-admitted.js";
import { captureSessionEntryReadScope } from "./session-entry-read-request.js";
import type { SessionEntryCohortReader } from "./session-entry-read-runtime.types.js";
import { prepareSessionStoreReaderCandidates } from "./session-store-target-runtime.js";
import type { InternalSessionEntry as SessionEntry } from "./types.js";

/** Preserve logical lookup and writable open semantics on the canonical file-backed actor. */
export async function readSessionEntryInWorker(
  input: SessionEntryReadScope,
  assertCallerCurrent: () => void = () => {},
  onRegistryChange?: (change: AgentDatabaseRegistryChange) => void,
  onReadTarget?: (target: SessionEntryTargetPatchScope) => void,
  reader?: SessionEntryCohortReader,
): Promise<SessionEntry | undefined> {
  if (reader) {
    return readAdmittedSessionEntry(reader, input, assertCallerCurrent, onReadTarget);
  }
  const { scope, env } = captureSessionEntryReadScope(input);
  assertCallerCurrent();
  const agentId = scope.agentId
    ? normalizeAgentId(scope.agentId)
    : parseAgentSessionKey(scope.sessionKey)?.agentId;
  let storePath = scope.storePath ? path.resolve(scope.storePath) : undefined;
  const memory = captureMemoryExactSessionReader(input, assertCallerCurrent);
  if (memory) {
    const sessionKey = resolveSqliteSessionKey(scope.sessionKey, memory.agentId);
    const entry = memory.read(sessionKey, scope.projection);
    onReadTarget?.({
      agentId: memory.agentId,
      env,
      storePath: memory.path,
      readSource: memory.source,
      target: { canonicalKey: sessionKey, storeKeys: [sessionKey] },
    });
    return entry;
  }
  if (!storePath) {
    if (!agentId) {
      throw new Error("Cannot resolve SQLite session scope without an agent id");
    }
    storePath = resolveOpenClawAgentSqlitePath({ agentId, env });
  }
  const { candidates } = await prepareSessionStoreReaderCandidates(storePath, {
    inspection: false,
    allowDirect: false,
  });
  const { readCapturedWritableSessionEntry } =
    await import("./session-entry-read-writable.execution.js");
  return readCapturedWritableSessionEntry(
    scope,
    env,
    agentId,
    storePath,
    candidates,
    assertCallerCurrent,
    onRegistryChange,
    onReadTarget,
  );
}
