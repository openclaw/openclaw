import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { InternalSessionEffectsTarget } from "../agents/internal-session-effects.js";
import { resolveIncognitoOpenClawAgentSqlitePath } from "../state/openclaw-agent-db.paths.js";
import { SYSTEM_AGENT_ID } from "../system-agent/agent-id.js";
import type { SystemAgentWorkerSession } from "../system-agent/worker-session.js";
import type { GatewayRequestContext } from "./server-methods/types.js";
import { deleteIncognitoSession } from "./session-incognito-lifetime.js";
import { workerInferencePlacement } from "./worker-environments/inference-placement.js";

export function createSystemAgentWorkerSession(
  context: GatewayRequestContext,
  profile: string,
): SystemAgentWorkerSession {
  const profileConfig = structuredClone(
    context.getRuntimeConfig().cloudWorkers?.profiles?.[profile],
  );
  let target: Promise<InternalSessionEffectsTarget> | undefined;
  let disposed = false;
  return {
    async prepareRun(assertRequestCurrent, signal) {
      const assertRequestActive = () => {
        assertRequestCurrent();
        signal?.throwIfAborted();
        if (disposed) {
          throw new Error("This Ask OpenClaw session has ended.");
        }
      };
      if (
        !profileConfig ||
        workerInferencePlacement({
          providerId: profileConfig.provider,
          profileSnapshot: profileConfig,
        }) !== "worker"
      ) {
        throw new Error(
          "Ask OpenClaw needs a required device worker with worker-local inference to answer setup questions.",
        );
      }
      const preparing = (target ??= (async () => {
        const { prepareInternalSessionEffectsSession } =
          await import("../agents/internal-session-effects.js");
        return prepareInternalSessionEffectsSession({
          agentId: SYSTEM_AGENT_ID,
          runId: randomUUID(),
          storePath: resolveIncognitoOpenClawAgentSqlitePath({ agentId: SYSTEM_AGENT_ID }),
          commitGuard: assertRequestActive,
        });
      })());
      const { sessionId, sessionKey, sessionFile, agentId, storePath } = await preparing.catch(
        (error: unknown) => {
          if (target === preparing) {
            target = undefined;
          }
          throw error;
        },
      );
      return {
        target: {
          sessionId,
          sessionKey,
          sessionFile,
          agentId,
          sessionTarget: { sessionId, sessionKey, agentId, storePath },
        },
        assertCanStart() {
          assertRequestActive();
          const workers = context.getRuntimeConfig().cloudWorkers;
          if (
            workers?.requiredProfile !== profile ||
            !isDeepStrictEqual(workers.profiles?.[profile], profileConfig)
          ) {
            throw new Error(
              "The required worker profile changed. Start a new Ask OpenClaw session.",
            );
          }
        },
        signal,
      };
    },
    async dispose() {
      disposed = true;
      const created = await target?.catch(() => undefined);
      if (created) {
        await deleteIncognitoSession(context, created);
        target = undefined;
      }
    },
  };
}
