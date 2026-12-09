import { readSqliteDatabaseWriteTokenForPath } from "../../infra/sqlite-database-admission.js";
import { readDatabasePathIdentity } from "../../infra/sqlite-worker-identity.js";
import type { AgentDatabaseRegistryChange } from "../../state/openclaw-agent-db-contract.js";
import { toAgentExecutionConstraints } from "../../state/openclaw-agent-execution-scope.js";
import { captureOpenClawAgentDatabaseExecutionAsync } from "../../state/openclaw-agent-execution.js";
import { runOpenClawAgentWorkerWrite } from "../../state/openclaw-agent-write-admission.js";
import { resolveSqliteSessionKey } from "./session-accessor.sqlite-scope-helpers.js";
import type {
  SessionEntryReadScope,
  SessionEntryTargetPatchScope,
} from "./session-accessor.types.js";
import {
  readRetainedSessionEntryFacts,
  retainSessionEntryReadFacts,
} from "./session-entry-read-facts.js";
import {
  withSessionStoreTarget,
  type prepareSessionStoreReaderCandidates,
} from "./session-store-target-runtime.js";
import { createSessionWorkerExecutionSource } from "./session-worker-execution-source.js";
import type { InternalSessionEntry as SessionEntry } from "./types.js";

export async function readCapturedWritableSessionEntry(
  scope: SessionEntryReadScope,
  env: NodeJS.ProcessEnv,
  agentId: string | undefined,
  storePath: string,
  candidates: Awaited<ReturnType<typeof prepareSessionStoreReaderCandidates>>["candidates"],
  assertCallerCurrent: () => void,
  onRegistryChange?: (change: AgentDatabaseRegistryChange) => void,
  onReadTarget?: (target: SessionEntryTargetPatchScope) => void,
): Promise<SessionEntry | undefined> {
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
      let entry: SessionEntry | undefined;
      let readTarget: SessionEntryTargetPatchScope | undefined;
      try {
        entry = await runOpenClawAgentWorkerWrite(options, async () => {
          await owner.refreshBeforeDispatch(() => execution.assertCurrent());
          execution.assertCurrent();
          await execution.prepare(source);
          assertCurrent();
          const nativeOwner = execution.captureGenerationClaim();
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
          return selected?.entries.find((row) => row.sessionKey === sessionKey)?.entry;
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
      return { entry, readTarget, assertCurrent: owner.assertCurrent };
    },
    assertCallerCurrent,
  );
  loadedRead.assertCurrent();
  if (loadedRead.readTarget) {
    onReadTarget?.(loadedRead.readTarget);
  }
  return loadedRead.entry;
}
