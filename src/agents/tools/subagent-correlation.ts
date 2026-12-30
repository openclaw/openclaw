import { resolvePhysicalSessionStorePath } from "../../config/sessions/session-store-path.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { getSystemEventStorePath } from "../../infra/system-event-ownership.js";
import type { SubagentListReadContext } from "../subagents/registry/subagent-list.js";

/** Parent turn facts belong to the requester, even if another controller can list the run. */
export function projectSubagentCorrelation(params: {
  view: SubagentListReadContext["view"];
  sessionKey: string;
  agentId: string;
  config: OpenClawConfig;
  runId: string;
  expectedGeneration?: number;
  expectedRearmGeneration?: number;
}) {
  const { view, sessionKey, agentId } = params;
  const storePath =
    getSystemEventStorePath(sessionKey, agentId) ??
    resolvePhysicalSessionStorePath({ sessionKey, agentId }, params.config);
  const visible = new Map(
    [...view.active, ...view.recent]
      .filter(
        (run) =>
          run.requesterSessionKey === sessionKey &&
          run.requesterAgentId === agentId &&
          run.requesterStorePath === storePath,
      )
      .map((run) => [run.runId, run]),
  );
  const run = visible.get(params.runId);
  if (
    !run ||
    (params.expectedGeneration !== undefined && run.generation !== params.expectedGeneration) ||
    (params.expectedRearmGeneration !== undefined &&
      run.requesterSettleWake?.rearmGeneration !== params.expectedRearmGeneration)
  ) {
    return undefined;
  }
  // A partial batch would imply a different set of completions.
  const visibleBatch = (ids?: string[]) =>
    ids?.includes(run.runId) && ids.every((id) => visible.has(id)) ? ids.slice() : undefined;
  const wake = run.requesterSettleWake;
  const delivery = run.delivery;
  const final = delivery?.requesterVisibleFinal;
  const finalBatch = visibleBatch(final?.batchRunIds);
  return {
    runId: run.runId,
    generation: run.generation,
    requesterTurnRunId: run.requesterTurnRunId,
    wake: wake && {
      requesterRunId: wake.requesterRunId,
      rearmGeneration: wake.rearmGeneration,
      batchRunIds: visibleBatch(wake.batchRunIds),
    },
    delivery: delivery && {
      status: delivery.status,
      requesterDelivery: delivery.requesterDelivery && { state: delivery.requesterDelivery.state },
      requesterVisibleFinal: final &&
        finalBatch && {
          requesterTurnRunId: final.requesterTurnRunId,
          batchRunIds: finalBatch,
        },
    },
  };
}
