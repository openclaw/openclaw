import type { AgentWaitParams } from "../../../packages/gateway-protocol/src/index.js";
import { getAgentEventLifecycleGeneration } from "../../infra/agent-events.js";
import { getAgentRunContext } from "../../infra/agent-run-registry.js";
import {
  getRpcSourceForGateway,
  getRpcSourceIdentity,
  isEnqueuedRpcSource,
} from "../../sessions/session-controller.rpc-sources.js";
import type { GatewayRequestContext } from "../server-methods/types.js";
import { pendingChatSendDedupeKey } from "../server-shared.js";
import { getSessionRowProjection } from "../session-row-projection-access.js";
import { resolveAgentWaitSource } from "./agent-dedupe.js";
import {
  captureAgentJobSession,
  getAgentJobSession,
  projectAgentJobObservation,
  waitForAgentJob,
} from "./agent-job.js";
import type { AgentJobObservation, AgentJobSession } from "./types.js";

type AgentWaitContext = Pick<GatewayRequestContext, "dedupe"> &
  Partial<Pick<GatewayRequestContext, "resolveGatewayContext" | "sessionRowProjectionOwner">>;

/** How long `agent.wait` waits for a run's result when the caller names no `timeoutMs`. */
export const AGENT_WAIT_DEFAULT_TIMEOUT_MS = 30_000;

/** Turn observation preserves byte-exact protocol run IDs. */
export function prepareExactAgentTurnWait(context: AgentWaitContext, params: AgentWaitParams) {
  return prepareAgentWaitForTurn(context, params, { exactTurnSource: true });
}

/** Capture an agent wait's initial session and defer its terminal or queued result. */
export function prepareAgentWaitForTurn(
  context: AgentWaitContext,
  params: AgentWaitParams,
  options: { exactTurnSource?: boolean } = {},
) {
  const runId = options.exactTurnSource ? params.runId : params.runId.trim();
  const timeoutMs = params.timeoutMs ?? AGENT_WAIT_DEFAULT_TIMEOUT_MS;
  const source = resolveAgentWaitSource(context, runId);
  const lifecycleGeneration = getAgentEventLifecycleGeneration();
  const queuedResult = () => {
    const queued = getRpcSourceForGateway(runId, context.resolveGatewayContext);
    return queued && isEnqueuedRpcSource(queued)
      ? {
          session: captureAgentJobSession({
            ...getRpcSourceIdentity(queued),
            lifecycleGeneration,
          }),
          result: {
            runId,
            status: "pending" as const,
            timeoutPhase: "queue" as const,
            providerStarted: false,
          },
        }
      : undefined;
  };
  const queuedBeforeWait = queuedResult();
  // Compaction updates this registration; a reused run ID must not replace it.
  const runContext = getAgentRunContext(runId);
  const initialSession =
    queuedBeforeWait?.session ??
    getAgentJobSession(runId, source === "chat" ? "chat" : undefined) ??
    captureAgentJobSession(runContext);
  const wait = async (
    canReadRestoredSession?: (session: AgentJobSession) => Promise<boolean>,
    readRestartError?: (
      runId: string,
      lifecycleGeneration: string,
    ) => Promise<AgentJobObservation | undefined>,
  ) => {
    if (queuedBeforeWait) {
      return queuedBeforeWait;
    }
    let queuedDuringWait: ReturnType<typeof queuedResult>;
    const snapshot = await waitForAgentJob({
      runId,
      timeoutMs,
      source,
      canRestoreCompletion: () =>
        canReadRestoredSession !== undefined &&
        !source &&
        !runContext &&
        !getAgentRunContext(runId) &&
        !resolveAgentWaitSource(context, runId) &&
        !context.dedupe.has(pendingChatSendDedupeKey(runId)) &&
        !context.dedupe.has(`chat:${runId}`) &&
        !context.dedupe.has(`agent:${runId}`),
      readRestoredCompletion: async () => {
        const entry = await getSessionRowProjection(context)?.readRestoredCompletion(runId);
        if (!entry) {
          return readRestartError?.(runId, lifecycleGeneration);
        }
        const session = captureAgentJobSession({ ...entry, lifecycleGeneration });
        if (!session || !(await canReadRestoredSession?.(session))) {
          return undefined;
        }
        return { status: "ok", startedAt: entry.startedAt, endedAt: entry.endedAt, session };
      },
      stopWaiting: () => {
        queuedDuringWait = queuedResult();
        return queuedDuringWait !== undefined;
      },
    });
    const queuedAfterWait = queuedDuringWait ?? queuedResult();
    if (queuedAfterWait) {
      return queuedAfterWait;
    }
    if (!snapshot) {
      return {
        result: { runId, status: "timeout" as const },
        session: captureAgentJobSession(runContext) ?? initialSession,
      };
    }
    const { session, ...result } = projectAgentJobObservation(snapshot);
    return { session, result: { runId, ...result } };
  };
  return { session: initialSession, wait };
}
