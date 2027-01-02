import { getDatabaseEngineInput } from "../../infra/database-engine/context.js";
import { captureOpenClawAgentDatabaseExecutionAsync } from "../../state/openclaw-agent-execution.js";
import { SessionGoalOperationError } from "./goals-operations.types.js";
import type {
  SessionGoalManagementInput,
  SessionGoalOperationResult,
} from "./goals-operations.types.js";
import type { SessionAccessScope } from "./session-accessor.sqlite-contract.js";
import {
  captureLifecycleDatabaseScope,
  resolveSqliteScope,
  runExclusiveSqliteSessionWrite,
  toDatabaseOptions,
} from "./session-accessor.sqlite-scope.js";
import { withSessionActorStorage } from "./session-actor-storage-acquisition.js";
import { captureSessionActorStorageOwner } from "./session-actor-storage-binding.js";
import { readSessionActorStorageResult } from "./session-actor-storage-result.js";
import {
  prepareSessionSourceAuthority,
  type PreparedSessionSourceAuthority,
  type SessionSourceAssertion,
} from "./session-source-authority.js";
import type { SessionEntry } from "./types.js";

export type { SessionGoalOperation, SessionGoalOperationResult } from "./goals-operations.types.js";
export { SessionGoalOperationError } from "./goals-operations.types.js";

export async function mutateSessionGoal(
  options: SessionAccessScope &
    SessionGoalManagementInput & {
      assertCurrent?: SessionSourceAssertion;
    },
): Promise<{ result: SessionGoalOperationResult; sessionEntry?: SessionEntry }> {
  const assertCurrent = () => options.assertCurrent?.();
  const authority = { assertCurrent, authorize: assertCurrent };
  const memory = captureSessionActorStorageOwner(options, authority);
  if (memory) {
    const result = await withSessionActorStorage(
      options,
      { lifetime: { assertCurrent, assertReadable: assertCurrent }, authority: memory.authority },
      async (binding) => {
        let authorityFailure: unknown;
        const outcome = await binding.actor.storage!.mutate(
          {
            type: "session.goal.mutate",
            input: {
              sessionKey: binding.actor.target.sessionKey,
              expectedSessionId: options.expectedSessionId,
              operation: options.operation,
            },
          },
          {
            ...binding.authority,
            assertCurrent() {
              try {
                binding.authority.assertCurrent();
              } catch (error) {
                authorityFailure = error;
                throw error;
              }
            },
            authorize(stage, facts, publication) {
              try {
                binding.authority.authorize(stage, facts, publication);
              } catch (error) {
                authorityFailure = error;
                throw error;
              }
            },
          },
        );
        if (outcome.kind === "rolled-back" && authorityFailure instanceof Error) {
          throw authorityFailure;
        }
        const { previous: _previous, ...committed } = readSessionActorStorageResult(outcome);
        return committed;
      },
    );
    if (!result) {
      throw new SessionGoalOperationError(
        "session-rebound",
        "Session changed; refresh before changing its Goal.",
      );
    }
    return result;
  }
  const resolved = captureLifecycleDatabaseScope(resolveSqliteScope(options));
  const databaseOptions = toDatabaseOptions(resolved);
  const input = {
    sessionKey: resolved.sessionKey,
    expectedSessionId: options.expectedSessionId,
    operation: options.operation,
  };
  const assertion = options.assertCurrent;
  let prepared: PreparedSessionSourceAuthority | undefined;
  let chatKeys = [input.sessionKey];
  const resolveKeys = async () => {
    prepared = await prepareSessionSourceAuthority(assertion);
    if (
      prepared.transaction ||
      prepared.checks.some(
        ({ predicate }) =>
          predicate.sessionKey !== input.sessionKey ||
          predicate.transcript ||
          predicate.conversationAlternatives?.some((alternative) => alternative.length > 0),
      )
    ) {
      chatKeys = [];
    }
    return chatKeys;
  };
  try {
    return await runExclusiveSqliteSessionWrite(
      resolved,
      async () => {
        const execution = await captureOpenClawAgentDatabaseExecutionAsync(databaseOptions);
        const client = await import("./goals-management.js").catch(async (error: unknown) => {
          await execution.release();
          throw error;
        });
        return client.mutateSessionGoalInWorker(
          { ...databaseOptions, path: resolved.path },
          resolved.agentId,
          execution,
          input,
          chatKeys,
          async () => {
            const source = prepared ?? (await prepareSessionSourceAuthority(assertion));
            prepared = undefined;
            return source;
          },
        );
      },
      "session.goal.mutate",
      undefined,
      "foreground",
      undefined,
      chatKeys,
      undefined,
      assertion?.prepareSessionSource && getDatabaseEngineInput("agent") ? resolveKeys : undefined,
    );
  } finally {
    await prepared?.release?.();
  }
}
