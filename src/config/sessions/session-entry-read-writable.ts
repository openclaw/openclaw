import path from "node:path";
import { readSqliteDatabaseWriteTokenForPath } from "../../infra/sqlite-database-admission.js";
import { readDatabasePathIdentity } from "../../infra/sqlite-worker-identity.js";
import { normalizeAgentId, parseAgentSessionKey } from "../../routing/session-key.js";
import type { AgentDatabaseRegistryChange } from "../../state/openclaw-agent-db-contract.js";
import { resolveOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import { toAgentExecutionConstraints } from "../../state/openclaw-agent-execution-scope.js";
import { captureOpenClawAgentDatabaseExecutionAsync } from "../../state/openclaw-agent-execution.js";
import { runOpenClawAgentWorkerWrite } from "../../state/openclaw-agent-write-admission.js";
import { captureMemoryExactSessionReader } from "./session-accessor.memory-exact-read.js";
import { resolveSqliteSessionKey } from "./session-accessor.sqlite-scope-helpers.js";
import type {
  SessionEntryReadScope,
  SessionEntryTargetPatchScope,
} from "./session-accessor.types.js";
import {
  readRetainedSessionEntryFacts,
  retainSessionEntryReadFacts,
} from "./session-entry-read-facts.js";
import { readAdmittedSessionEntry } from "./session-entry-read-ordered.js";
import { captureSessionEntryReadScope } from "./session-entry-read-request.js";
import type { SessionEntryCohortReader } from "./session-entry-read-runtime.types.js";
import {
  prepareSessionStoreReaderCandidates,
  withSessionStoreTarget,
} from "./session-store-target-runtime.js";
import { createSessionWorkerExecutionSource } from "./session-worker-execution-source.js";
import type { InternalSessionEntry as SessionEntry } from "./types.js";

type SessionEntryOwnerAbsence = { entry: SessionEntry | undefined; ownerAbsent: boolean };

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
  const { entry } = await readSessionEntryFactsInWorker(
    input,
    assertCallerCurrent,
    onRegistryChange,
    onReadTarget,
  );
  return entry;
}

/** Also reports whether the row has no owner, which an entry whose owner didn't decode can't show. */
export async function readSessionEntryWithOwnerAbsenceInWorker(
  input: SessionEntryReadScope,
  assertCallerCurrent: () => void = () => {},
): Promise<SessionEntryOwnerAbsence> {
  return await readSessionEntryFactsInWorker(
    input,
    assertCallerCurrent,
    undefined,
    undefined,
    true,
  );
}

async function readSessionEntryFactsInWorker(
  input: SessionEntryReadScope,
  assertCallerCurrent: () => void,
  onRegistryChange?: (change: AgentDatabaseRegistryChange) => void,
  onReadTarget?: (target: SessionEntryTargetPatchScope) => void,
  proveOwnerAbsence = false,
): Promise<SessionEntryOwnerAbsence> {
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
    // A memory session has no owner columns to misread.
    return { entry, ownerAbsent: entry !== undefined && !entry.owner };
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
  const loadedRead = await withSessionStoreTarget(
    { agentId, defaultAgentId: scope.defaultAgentId, storePath, env, candidates },
    async (target, owner) => {
      const sessionKey = resolveSqliteSessionKey(scope.sessionKey, target.logicalAgentId);
      const options = { ...target.database, env };
      const targetIdentity = await readDatabasePathIdentity(options.path);
      const execution = await captureOpenClawAgentDatabaseExecutionAsync(
        options,
        toAgentExecutionConstraints(targetIdentity),
      );
      const assertCurrent = () => {
        execution.assertCurrent();
        owner.assertCurrent();
      };
      const source = {
        ...createSessionWorkerExecutionSource(assertCurrent, "Session read authority expired", [
          owner.readCustody,
        ]),
        onRegistryChange(change: AgentDatabaseRegistryChange) {
          owner.onRegistryChange(change);
          onRegistryChange?.(change);
        },
      };
      let facts: SessionEntryOwnerAbsence;
      let readTarget: SessionEntryTargetPatchScope | undefined;
      try {
        facts = await runOpenClawAgentWorkerWrite(options, async () => {
          await owner.refreshBeforeDispatch(() => execution.assertCurrent());
          execution.assertCurrent();
          await execution.prepare(source);
          assertCurrent();
          const nativeOwner = execution.captureGenerationClaim();
          if (proveOwnerAbsence) {
            const proven = await execution.runExisting(source, (worker) =>
              worker.execute({ type: "session.entry.readOwnerAbsence", input: { sessionKey } }),
            );
            assertCurrent();
            nativeOwner.assertCurrent();
            return proven ?? { entry: undefined, ownerAbsent: false };
          }
          const request = {
            sessionKeys: [sessionKey],
            snapshotFields:
              scope.projection === "list"
                ? []
                : scope.projection === "full"
                  ? undefined
                  : scope.projection,
          };
          const before = readSqliteDatabaseWriteTokenForPath(options.path);
          const cached = readRetainedSessionEntryFacts(options, request, nativeOwner);
          const selected =
            cached ??
            (await execution.runExisting(source, (worker) =>
              worker.execute({ type: "session.entry.read", input: request }),
            ));
          assertCurrent();
          nativeOwner.assertCurrent();
          if (!cached && selected) {
            retainSessionEntryReadFacts(options, request, selected, before);
          }
          return {
            entry: selected?.entries.find((row) => row.sessionKey === sessionKey)?.entry,
            ownerAbsent: false,
          };
        });
        await owner.revalidateTarget();
        assertCurrent();
        if (onReadTarget) {
          const identity = execution.fileIdentity;
          if (!identity) {
            throw new Error("Session entry read omitted its admitted database identity");
          }
          readTarget = {
            agentId: target.logicalAgentId,
            env,
            storePath: options.path,
            readSource: {
              agentId: execution.agentId,
              path: options.path,
              databaseIdentity: identity.physicalIdentity,
              databaseBirthtime: identity.birthtime,
            },
            target: { canonicalKey: sessionKey, storeKeys: [sessionKey] },
          };
        }
      } finally {
        await execution.release();
      }
      owner.assertCurrent();
      return { facts, readTarget, assertCurrent: owner.assertCurrent };
    },
    assertCallerCurrent,
  );
  loadedRead.assertCurrent();
  if (loadedRead.readTarget) {
    onReadTarget?.(loadedRead.readTarget);
  }
  return loadedRead.facts;
}
