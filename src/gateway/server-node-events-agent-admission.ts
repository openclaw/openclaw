import { agentCommandFromGatewayIngress } from "../commands/agent.js";
import { runWithGatewayIndependentRootWorkContinuation } from "../process/gateway-work-admission.js";
import { defaultRuntime } from "../runtime.js";
import { createDeferredCore } from "../shared/deferred.js";
import { pairingChangedResult } from "./server-node-event-source.js";
import type {
  NodeEventContext,
  NodeEventHandlerOptions,
  NodeEventHandleResult,
} from "./server-node-events-types.js";
import { formatForLog } from "./ws-log.js";

export async function readRepeatedNodeAgentRequest(params: {
  ctx: Pick<NodeEventContext, "dedupe">;
  nodeId: string;
  idempotencyKey?: string;
  isConnectionCurrent?: NodeEventHandlerOptions["isConnectionCurrent"];
}): Promise<NodeEventHandleResult | undefined> {
  if (
    !params.idempotencyKey ||
    !params.ctx.dedupe.has(nodeAgentRequestKey(params.nodeId, params.idempotencyKey))
  ) {
    return undefined;
  }
  return !params.isConnectionCurrent || (await params.isConnectionCurrent())
    ? { ok: true, event: "agent.request", handled: true, reason: "accepted" }
    : pairingChangedResult("agent.request");
}

function nodeAgentRequestKey(nodeId: string, idempotencyKey: string): string {
  return `node-agent:${nodeId}:${idempotencyKey}`;
}

export async function admitNodeAgentRequest(params: {
  ctx: Pick<NodeEventContext, "deps" | "logGateway" | "dedupe">;
  nodeId: string;
  input: Parameters<typeof agentCommandFromGatewayIngress>[0];
  isConnectionCurrent?: NodeEventHandlerOptions["isConnectionCurrent"];
  pending?: Promise<unknown>[];
  idempotencyKey?: string;
  onAdmitted: () => void;
  discardMedia: () => Promise<void>;
}): Promise<NodeEventHandleResult> {
  const admission = createDeferredCore<boolean>();
  const work = runWithGatewayIndependentRootWorkContinuation(async () => {
    if (params.isConnectionCurrent && !(await params.isConnectionCurrent())) {
      admission.resolve(false);
      await params.discardMedia();
      return;
    }
    let settle: (() => void) | undefined;
    if (params.idempotencyKey) {
      const requestKey = nodeAgentRequestKey(params.nodeId, params.idempotencyKey);
      if (params.ctx.dedupe.has(requestKey)) {
        admission.resolve(true);
        await params.discardMedia();
        return;
      }
      params.ctx.dedupe.set(requestKey, { ts: Date.now(), ok: true, retainUntilSettled: true });
      settle = () => params.ctx.dedupe.set(requestKey, { ts: Date.now(), ok: true });
    }
    try {
      params.onAdmitted();
      const agentWork = agentCommandFromGatewayIngress(
        params.input,
        defaultRuntime,
        params.ctx.deps,
      );
      admission.resolve(true);
      await agentWork;
    } finally {
      settle?.();
    }
  }, "node-events:agent-turn").catch((err: unknown) => {
    admission.reject(err);
    params.ctx.logGateway.warn(`agent failed node=${params.nodeId}: ${formatForLog(err)}`);
  });
  params.pending?.push(work);
  return (await admission.promise)
    ? { ok: true, event: "agent.request", handled: true, reason: "accepted" }
    : pairingChangedResult("agent.request");
}
