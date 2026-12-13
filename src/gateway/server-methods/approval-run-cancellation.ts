import type { AgentRunDelegatedAuthority } from "../../infra/agent-run-registry.js";
import type { ExecApprovalManager, ExecApprovalRecord } from "../exec-approval-manager.js";
import type { OperatorApprovalRecord } from "../operator-approval-store.js";
import {
  sameWorkerSessionTurnClaim,
  type WorkerSessionTurnClaim,
} from "../worker-environments/placement-record.js";

type ApprovalCancellationManager<TPayload> = Pick<
  ExecApprovalManager<TPayload>,
  "listLocalPendingRecords" | "forceDenyDetailed"
>;

function cancelMatchingApprovals<TPayload>(params: {
  reason?: "run-aborted" | "permission-change" | "approval-scope-closed";
  manager: ApprovalCancellationManager<TPayload>;
  matches: (record: ExecApprovalRecord<TPayload>) => boolean;
  publish: (record: OperatorApprovalRecord, liveRecord: ExecApprovalRecord<TPayload>) => void;
}): Promise<number> {
  const operations = params.manager
    .listLocalPendingRecords()
    .filter(params.matches)
    .map((pending) => {
      const resolverId = params.reason && params.reason !== "run-aborted" ? params.reason : null;
      return params.manager
        .forceDenyDetailed(
          pending.id,
          "run-aborted",
          { kind: "system", id: resolverId },
          "cancelled",
          undefined,
          false,
          resolverId,
        )
        .then((result) => {
          if (result.outcome === "denied" && result.liveRecord) {
            params.publish(result.record, result.liveRecord);
            return 1;
          }
          return 0;
        });
    });
  return Promise.all(operations).then((counts) =>
    counts.reduce((sum: number, count) => sum + count, 0),
  );
}

export function cancelAgentRuntimeBoundApprovals<TPayload>(params: {
  authority: AgentRunDelegatedAuthority;
  reason?: "run-aborted" | "permission-change" | "approval-scope-closed";
  manager: ApprovalCancellationManager<TPayload>;
  publish: (record: OperatorApprovalRecord, liveRecord: ExecApprovalRecord<TPayload>) => void;
}): Promise<number> {
  return cancelMatchingApprovals({
    ...params,
    matches: (pending) => {
      const bound = pending.agentRuntimeDelegatedAuthority;
      return (
        bound?.claimId === params.authority.claimId &&
        bound.lifecycleGeneration === params.authority.lifecycleGeneration &&
        bound.operationalRunInstance.instanceId ===
          params.authority.operationalRunInstance.instanceId &&
        bound.operationalRunInstance.runId === params.authority.operationalRunInstance.runId
      );
    },
  });
}

export function cancelWorkerTurnClaimBoundApprovals<TPayload>(params: {
  claim: WorkerSessionTurnClaim;
  manager: ApprovalCancellationManager<TPayload>;
  publish: (record: OperatorApprovalRecord, liveRecord: ExecApprovalRecord<TPayload>) => void;
}): Promise<number> {
  return cancelMatchingApprovals({
    ...params,
    matches: (pending) => {
      const authority = pending.agentRuntimeDelegatedAuthority;
      return (
        authority?.kind === "worker" &&
        params.claim.owner.kind === "worker" &&
        sameWorkerSessionTurnClaim(authority.turnClaim, params.claim)
      );
    },
  });
}

export function cancelUnboundRunApprovals<TPayload extends { runId?: string | null }>(params: {
  runId: string;
  manager: ApprovalCancellationManager<TPayload>;
  publish: (record: OperatorApprovalRecord, liveRecord: ExecApprovalRecord<TPayload>) => void;
}): Promise<number> {
  return cancelMatchingApprovals({
    ...params,
    matches: (pending) =>
      !pending.agentRuntimeDelegatedAuthority && pending.request.runId === params.runId,
  });
}
