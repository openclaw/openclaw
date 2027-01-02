import { err, ok } from "@openclaw/normalization-core/result";
import { resolveOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import { captureOpenClawAgentDatabaseExecutionAsync } from "../../state/openclaw-agent-execution.js";
import { runOpenClawAgentWorkerWrite } from "../../state/openclaw-agent-write-admission.js";
import { cloneEnvWithPlatformSemantics } from "../config-env-vars.js";
import { resolveStateDir } from "../state-dir.js";
import { SessionWorkStartInvalidatedError } from "./lifecycle.js";
import { resolveSqliteScope, toDatabaseOptions } from "./session-accessor.sqlite-scope.js";
import { acquireSessionActorStorage } from "./session-actor-storage-acquisition.js";
import { captureSessionActorStorageOwner } from "./session-actor-storage-binding.js";
import { readSessionActorStorageResult } from "./session-actor-storage-result.js";
import type { SessionCollaborationScope } from "./session-collaboration-scope.js";
import {
  SessionReactionLimitError,
  SessionReactionMessageMissingError,
} from "./session-reaction-errors.js";
import type {
  SessionReactionWrite,
  SetSessionReactionParams,
} from "./session-reaction-store.types.js";
import {
  prepareSessionStoreReaderCandidates,
  withSessionStoreTarget,
} from "./session-store-target-runtime.js";
import { createSessionWorkerExecutionSource } from "./session-worker-execution-source.js";

export { SessionReactionLimitError, SessionReactionMessageMissingError };

function restoreReactionError(error: unknown): never {
  if (error instanceof Error) {
    if (error.name === "SessionReactionLimitError") {
      throw new SessionReactionLimitError();
    }
    if (error.name === "SessionReactionMessageMissingError") {
      throw new SessionReactionMessageMissingError();
    }
    if (error.name === "SessionWorkStartInvalidatedError") {
      throw new SessionWorkStartInvalidatedError(error.message);
    }
  }
  throw error;
}

export async function setSessionReactionAsync(
  scope: SessionCollaborationScope,
  params: SetSessionReactionParams & { assertCurrent?: () => void },
): Promise<SessionReactionWrite> {
  const { assertCurrent = () => undefined, ...reaction } = params;
  const authority = { assertCurrent, authorize: assertCurrent };
  if (captureSessionActorStorageOwner(scope, authority)) {
    const memory = await acquireSessionActorStorage(scope, {
      lifetime: { assertCurrent, assertReadable: assertCurrent },
      authority,
    });
    if (!memory) {
      throw new SessionWorkStartInvalidatedError("session changed before reaction mutation");
    }
    try {
      const outcome = await memory.actor.storage.mutate(
        { type: "session.reaction.set", input: { params: reaction } },
        memory.authority,
      );
      if (outcome.kind === "committed") {
        return readSessionActorStorageResult(outcome);
      }
      const error = new Error(outcome.error.message);
      error.name = outcome.error.name;
      return restoreReactionError(error);
    } finally {
      await memory.actor.release();
    }
  }
  assertCurrent();
  const env = cloneEnvWithPlatformSemantics(scope.env ?? process.env);
  env.OPENCLAW_STATE_DIR = resolveStateDir(env);
  const logical = resolveSqliteScope({ ...scope, storePath: undefined, env });
  const storePath =
    logical.path ?? scope.storePath ?? resolveOpenClawAgentSqlitePath(toDatabaseOptions(logical));
  const { candidates } = await prepareSessionStoreReaderCandidates(storePath, {
    inspection: false,
    allowDirect: false,
  });
  try {
    return await withSessionStoreTarget(
      { agentId: logical.agentId, storePath, env, candidates },
      async (selected, owner) => {
        const options = { ...selected.database, env };
        const captured = captureOpenClawAgentDatabaseExecutionAsync(options).then(
          (execution) => ok(execution),
          (error: unknown) => err<never, unknown>(error),
        );
        try {
          const reservation = { ...options, admissionScope: { chatKeys: [logical.sessionKey] } };
          const result = await runOpenClawAgentWorkerWrite(reservation, async () => {
            const acquired = await captured;
            if (!acquired.ok) {
              throw acquired.error;
            }
            const execution = acquired.value;
            const assertHeld = () => {
              execution.assertCurrent();
              owner.assertCurrent();
            };
            assertHeld();
            return execution.runExisting(
              createSessionWorkerExecutionSource(assertHeld, "Reaction authority expired", [
                owner.readCustody,
              ]),
              (worker) =>
                worker.execute({
                  type: "session.reaction.set",
                  input: { sessionKey: logical.sessionKey, params: reaction },
                }),
            );
          });
          if (!result) {
            throw new SessionWorkStartInvalidatedError("session changed before reaction mutation");
          }
          return result;
        } finally {
          const acquired = await captured;
          if (acquired.ok) {
            await acquired.value.release();
          }
        }
      },
      assertCurrent,
    );
  } catch (error) {
    return restoreReactionError(error);
  }
}
