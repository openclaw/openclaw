import path from "node:path";
import { readSqliteDatabaseWriteTokenForPath } from "../../infra/sqlite-database-admission.js";
import { readDatabasePathIdentity } from "../../infra/sqlite-worker-identity.js";
import { normalizeAgentId, parseAgentSessionKey } from "../../routing/session-key.js";
import { resolveOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.js";
import type { AgentDatabaseRequestExecutionSource } from "../../state/openclaw-agent-execution-admission-contract.js";
import type { OpenClawAgentDatabaseExecution } from "../../state/openclaw-agent-execution-contract.js";
import { toAgentExecutionConstraints } from "../../state/openclaw-agent-execution-scope.js";
import { captureOpenClawAgentDatabaseExecutionAsync } from "../../state/openclaw-agent-execution.js";
import { runOpenClawAgentWorkerWrite } from "../../state/openclaw-agent-write-admission.js";
import { cloneEnvWithPlatformSemantics } from "../config-env-vars.js";
import { resolveStateDir } from "../paths.js";
import type { SessionAccessScope } from "./session-accessor.sqlite-contract.js";
import { resolveSqliteSessionKey } from "./session-accessor.sqlite-scope.js";
import { memorySessionActorOwners } from "./session-actor-memory-owner.js";
import { captureSessionActorStorageOwner } from "./session-actor-storage-binding.js";
import type {
  ActorSessionAdmissionClaim,
  SessionAdmissionDatabaseClaim,
} from "./session-admission-claim.types.js";
import type { SessionAdmissionTransition } from "./session-admission-transition.types.js";
import {
  readRetainedSessionEntryFacts,
  retainSessionEntryReadFacts,
} from "./session-entry-read-facts.js";
import { createAdmittedSessionEntryCohortReader } from "./session-entry-read-ordered.js";
import {
  prepareSessionStoreReaderCandidates,
  withSessionStoreTarget,
} from "./session-store-target-runtime.js";
import { createSessionWorkerExecutionSource } from "./session-worker-execution-source.js";
import type { InternalSessionEntry as SessionEntry } from "./types.js";

export type { SessionAdmissionDatabaseClaim } from "./session-admission-claim.types.js";

type SessionAdmissionEntryIdentity = SessionAdmissionTransition["current"];

export async function loadSessionEntryForAdmission(
  input: SessionAccessScope,
  preparation: {
    signal?: AbortSignal;
    assertCurrent?: () => void;
    onRegistryChange?: AgentDatabaseRequestExecutionSource["onRegistryChange"];
  } = {},
): Promise<{ entry: SessionEntry | undefined; databaseClaim: SessionAdmissionDatabaseClaim }> {
  const assertCurrent = () => {
    preparation.signal?.throwIfAborted();
    preparation.assertCurrent?.();
  };
  assertCurrent();
  const captured = captureSessionActorStorageOwner(input, {
    assertCurrent,
    authorize: assertCurrent,
  });
  if (captured) {
    const owner = captured.owner ?? memorySessionActorOwners.get(captured);
    const sessionKey = resolveSqliteSessionKey(input.sessionKey, captured.agentId);
    const env = cloneEnvWithPlatformSemantics(input.env ?? process.env);
    env.OPENCLAW_STATE_DIR = path.resolve(captured.path, "../../../..");
    const createClaim = (): ActorSessionAdmissionClaim => {
      let released = false;
      const assertClaimCurrent = () => {
        if (released) {
          throw new Error("Memory session admission claim is released");
        }
        owner.assertCurrent();
      };
      return {
        kind: "memory",
        identity: owner.identity.handle,
        incarnation: owner.identity.incarnation,
        target: {
          agentId: captured.agentId,
          env,
          storePath: captured.path,
          readSource: {
            agentId: captured.agentId,
            path: captured.path,
            databaseIdentity: owner.identity.incarnation,
          },
          target: { canonicalKey: sessionKey, storeKeys: [sessionKey] },
        },
        acquireSessionActor(lifetime) {
          assertClaimCurrent();
          return owner.acquire({ database: owner.identity, sessionKey }, lifetime);
        },
        assertCurrent: assertClaimCurrent,
        isCurrent() {
          try {
            assertClaimCurrent();
            return true;
          } catch {
            return false;
          }
        },
        async release() {
          released = true;
        },
        async afterTransition(_transition, assertOwnerCurrent) {
          assertClaimCurrent();
          assertOwnerCurrent();
          return createClaim();
        },
      };
    };
    return {
      entry: owner.readSession(sessionKey, captured.authority)?.entry,
      databaseClaim: createClaim(),
    };
  }
  const env = cloneEnvWithPlatformSemantics(input.env ?? process.env);
  env.OPENCLAW_STATE_DIR = resolveStateDir(env);
  const scope = { ...input, env };
  const agentId = scope.agentId
    ? normalizeAgentId(scope.agentId)
    : parseAgentSessionKey(scope.sessionKey)?.agentId;
  let storePath: string;
  if (scope.storePath) {
    storePath = path.resolve(scope.storePath);
  } else {
    if (!agentId) {
      throw new Error("Cannot resolve SQLite session scope without an agent id");
    }
    storePath = resolveOpenClawAgentSqlitePath({ agentId, env });
  }
  const { candidates } = await prepareSessionStoreReaderCandidates(storePath, {
    inspection: false,
    allowDirect: false,
  });
  let claim: ActorSessionAdmissionClaim | undefined;
  try {
    const result = await withSessionStoreTarget(
      { agentId, defaultAgentId: scope.defaultAgentId, storePath, env, candidates },
      async (target, owner) => {
        const options = { ...target.database, env };
        const observed = await readDatabasePathIdentity(options.path);
        return await runOpenClawAgentWorkerWrite(
          options,
          async () => {
            const execution = await captureOpenClawAgentDatabaseExecutionAsync(options, {
              ...toAgentExecutionConstraints(observed),
              requestedPath: target.sourcePath,
            });
            const assertSourceCurrent = () => {
              assertCurrent();
              execution.assertCurrent();
              owner.assertCurrent();
            };
            const source: AgentDatabaseRequestExecutionSource = {
              ...createSessionWorkerExecutionSource(
                assertSourceCurrent,
                "Session admission authority expired",
                [owner.readCustody],
              ),
              onRegistryChange(change) {
                owner.onRegistryChange(change);
                preparation.onRegistryChange?.(change);
              },
            };
            let transferred = false;
            try {
              await owner.refreshBeforeDispatch(() => execution.assertCurrent());
              assertSourceCurrent();
              await execution.prepare(source, preparation.signal);
              const sessionKey = resolveSqliteSessionKey(scope.sessionKey, target.logicalAgentId);
              assertSourceCurrent();
              const nativeOwner = execution.captureGenerationClaim();
              const request = { sessionKeys: [sessionKey] };
              const before = readSqliteDatabaseWriteTokenForPath(options.path);
              const cached = readRetainedSessionEntryFacts(options, request, nativeOwner);
              const initial =
                cached ??
                (await execution.runExisting(source, (worker) =>
                  worker.execute(
                    {
                      type: "session.entry.read",
                      input: request,
                    },
                    { signal: preparation.signal },
                  ),
                ));
              await owner.revalidateTarget();
              assertSourceCurrent();
              nativeOwner.assertCurrent();
              if (!initial) {
                throw new Error("Session admission lost its selected database");
              }
              if (!cached) {
                retainSessionEntryReadFacts(options, request, initial, before);
              }
              const entry = initial.entries.find((row) => row.sessionKey === sessionKey)?.entry;
              const createClaim = (
                borrowed: OpenClawAgentDatabaseExecution,
                admittedEntry: SessionAdmissionEntryIdentity | undefined,
              ): ActorSessionAdmissionClaim => {
                let generation = borrowed.captureGenerationClaim();
                const currentGeneration = () => {
                  try {
                    generation.assertCurrent();
                  } catch (error) {
                    // An idle worker can retire between reads. Follow only a prepared
                    // successor on this borrower and file, never reopen during validation.
                    const next = borrowed.capturePreparedGenerationClaim();
                    if (!next || next.identity !== generation.identity) {
                      throw error;
                    }
                    generation = next;
                  }
                  // A pending host open can hide a prepared worker without revoking
                  // this claim. Pin the generation we just validated.
                  return generation;
                };
                const assertGenerationCurrent = () => {
                  currentGeneration();
                };
                const identity = borrowed.fileIdentity;
                if (!identity) {
                  throw new Error("Session admission requires its captured physical identity");
                }
                const admitted = admittedEntry && {
                  sessionId: admittedEntry.sessionId,
                  lifecycleRevision: admittedEntry.lifecycleRevision,
                };
                return {
                  kind: "worker",
                  identity: generation.identity,
                  get incarnation() {
                    return generation.incarnation;
                  },
                  target: {
                    agentId: target.logicalAgentId,
                    env,
                    storePath: options.path,
                    readSource: {
                      agentId: borrowed.agentId,
                      path: options.path,
                      databaseIdentity: identity.physicalIdentity,
                      databaseBirthtime: identity.birthtime,
                    },
                    target: { canonicalKey: sessionKey, storeKeys: [sessionKey] },
                  },
                  async acquireSessionActor(lifetime) {
                    assertGenerationCurrent();
                    lifetime.assertCurrent();
                    const { captureDurableSessionActor } =
                      await import("./session-actor-durable.js");
                    assertGenerationCurrent();
                    lifetime.assertCurrent();
                    return captureDurableSessionActor({
                      database: { ...options, path: borrowed.path },
                      target: { database: identity, sessionKey },
                      lifetime,
                    });
                  },
                  reader: admitted
                    ? createAdmittedSessionEntryCohortReader({
                        execution: borrowed,
                        identity: {
                          key: `file:${identity.physicalIdentity}`,
                          canonicalPath: identity.nativeLocation,
                          birthtime: identity.birthtime,
                        },
                        currentGeneration,
                        database: { ...target.database, env },
                        sessionKey,
                        logicalAgentId: target.logicalAgentId,
                        storePaths: [storePath, target.sourcePath],
                        expected: {
                          incarnation: generation.incarnation,
                          sessions: [{ sessionKey, ...admitted }],
                        },
                      })
                    : undefined,
                  assertCurrent: assertGenerationCurrent,
                  isCurrent() {
                    try {
                      assertGenerationCurrent();
                      return true;
                    } catch {
                      return false;
                    }
                  },
                  release: () => borrowed.release(),
                  async afterTransition({ previous, current }, assertOwnerCurrent) {
                    assertGenerationCurrent();
                    assertOwnerCurrent();
                    if (
                      previous?.sessionId !== admitted?.sessionId ||
                      previous?.lifecycleRevision !== admitted?.lifecycleRevision
                    ) {
                      throw new Error("Session transition changed its admitted predecessor");
                    }
                    const expectedIdentity = borrowed.fileIdentity;
                    if (!expectedIdentity) {
                      throw new Error("Session transition lost its admitted physical identity");
                    }
                    const successor = await captureOpenClawAgentDatabaseExecutionAsync(
                      { ...options, path: borrowed.path },
                      { expectedIdentity, requestedPath: storePath },
                    );
                    try {
                      assertGenerationCurrent();
                      assertOwnerCurrent();
                      return createClaim(successor, {
                        sessionId: current.sessionId,
                        lifecycleRevision: current.lifecycleRevision,
                      });
                    } catch (error) {
                      await successor.release();
                      throw error;
                    }
                  },
                };
              };
              claim = createClaim(execution, entry);
              transferred = true;
              return { entry, databaseClaim: claim };
            } finally {
              if (!transferred) {
                await execution.release();
              }
            }
          },
          undefined,
          preparation.signal,
        );
      },
      assertCurrent,
    );
    assertCurrent();
    result.databaseClaim.assertCurrent();
    return result;
  } catch (error) {
    await claim?.release();
    throw error;
  }
}
