import type { AgentWaitParams } from "../../../packages/gateway-protocol/src/index.js";
import { getAgentEventLifecycleGeneration } from "../../infra/agent-events.js";
import { getAgentRunContext } from "../../infra/agent-run-registry.js";
import {
  getRpcSourceForGateway,
  getRpcSourceIdentity,
  getRpcSourceLifecycleGeneration,
  type RpcSourceRef,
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
import type { AgentJobSession } from "./types.js";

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
  const sourceSession = (rpc: RpcSourceRef) =>
    captureAgentJobSession(
      {
        ...getRpcSourceIdentity(rpc),
        lifecycleGeneration: getRpcSourceLifecycleGeneration(rpc) ?? lifecycleGeneration,
      },
      rpc.adapter.subagentRunOwner,
    );
  const queuedResult = () => {
    const queued = getRpcSourceForGateway(runId, context.resolveGatewayContext);
    return queued && isEnqueuedRpcSource(queued)
      ? {
          session: sourceSession(queued),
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
    owned?: Pick<
      Parameters<typeof waitForAgentJob>[0],
      "acceptsLiveSession" | "readRestoredCompletion" | "subscribeRestoredCompletion"
    >,
  ) => {
    const selectedQueue = (queue: ReturnType<typeof queuedResult>) =>
      queue && (!owned?.acceptsLiveSession || owned.acceptsLiveSession(queue.session))
        ? queue
        : undefined;
    const initialQueue = selectedQueue(queuedBeforeWait);
    if (initialQueue) {
      return initialQueue;
    }
    let queuedDuringWait: ReturnType<typeof queuedResult>;
    const snapshot = await waitForAgentJob({
      runId,
      timeoutMs,
      source: owned?.acceptsLiveSession ? "agent" : source,
      canRestoreCompletion: () => {
        if (!canReadRestoredSession) {
          return false;
        }
        if (owned?.acceptsLiveSession) {
          // Only the selected child's live RPC can hold its publication barrier.
          const rpc = getRpcSourceForGateway(runId, context.resolveGatewayContext);
          return !rpc || !owned.acceptsLiveSession(sourceSession(rpc));
        }
        return (
          !source &&
          !runContext &&
          !getAgentRunContext(runId) &&
          !resolveAgentWaitSource(context, runId) &&
          !context.dedupe.has(pendingChatSendDedupeKey(runId)) &&
          !context.dedupe.has(`chat:${runId}`) &&
          !context.dedupe.has(`agent:${runId}`)
        );
      },
      readRestoredCompletion: () =>
        getSessionRowProjection(context)
          ?.readRestoredCompletion(runId)
          ?.then(async (entry) => {
            const session = entry && captureAgentJobSession({ ...entry, lifecycleGeneration });
            if (!session || !(await canReadRestoredSession?.(session))) {
              return undefined;
            }
            return {
              status: "ok" as const,
              startedAt: entry.startedAt,
              endedAt: entry.endedAt,
              session,
            };
          }),
      ...owned,
      stopWaiting: () => {
        queuedDuringWait = selectedQueue(queuedResult());
        return queuedDuringWait !== undefined;
      },
    });
    const queuedAfterWait = queuedDuringWait ?? selectedQueue(queuedResult());
    if (queuedAfterWait) {
      return queuedAfterWait;
    }
    if (!snapshot) {
      return {
        result: { runId, status: "timeout" as const },
        session: owned?.acceptsLiveSession
          ? undefined
          : (captureAgentJobSession(runContext) ?? initialSession),
      };
    }
    const { session, ...result } = projectAgentJobObservation(snapshot);
    return { session, result: { runId, ...result } };
  };
  return { session: initialSession, wait };
}
