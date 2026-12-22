import type { WorkerExecApprovalParams } from "../../../packages/gateway-protocol/src/schema/worker-exec-approval.js";
import { createExecAutoReviewId } from "../../agents/bash-tools.exec-auto-review-state.js";
import { publishExecReview } from "../../agents/tool-attempt-events.js";
import { withGatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context.js";
import {
  callAgentToolGatewayRequest,
  withAgentToolGatewayRuntimeIdentity,
} from "../../agents/tools/in-process-gateway.js";
import type { WorkerConnectionIdentity } from "./connection-identity.js";
import {
  getWorkerTurnExecApproval,
  assertWorkerTurnInputAdmitted,
} from "./placement-turn-claim-events.js";
import type { WorkerApprovalTurnSource } from "./worker-exec-approval-contract.js";
import type { WorkerTurnRpcOptions } from "./worker-turn-rpc.types.js";

export function createWorkerExecApprovalRpc(
  options: Pick<WorkerTurnRpcOptions, "placementStore" | "resolveGatewayContext">,
  validate: (
    identity: WorkerConnectionIdentity,
    epoch: number,
    request: { kind: "session-tool" },
  ) => { ok: boolean },
) {
  return async (
    identity: WorkerConnectionIdentity,
    request: WorkerExecApprovalParams,
    signal?: AbortSignal,
  ) => {
    const source = identity.turnClaim
      ? options.placementStore?.getExecutionIdentityCapability?.(identity.turnClaim)
      : undefined;
    const execOwner = getWorkerTurnExecApproval(identity);
    const assertCurrent = () => {
      signal?.throwIfAborted();
      const current = validate(identity, identity.ownerEpoch, {
        kind: "session-tool",
      });
      if (
        !current.ok ||
        !source ||
        !execOwner ||
        getWorkerTurnExecApproval(identity) !== execOwner ||
        !identity.turnClaim ||
        !options.placementStore?.isWorkerTurnToolAuthorized(identity.turnClaim, "exec")
      ) {
        throw new Error("Worker exec approval ended with its turn. Start a new turn.");
      }
      source.receiptAuthority();
      assertWorkerTurnInputAdmitted(identity);
    };
    assertCurrent();
    if (!source || !execOwner) {
      throw new Error("Worker exec approval owner is unavailable");
    }
    const result = await source.run((owner) =>
      withGatewayToolCallerIdentity(
        {
          ...owner,
          gatewayContextResolver: options.resolveGatewayContext,
          approvalAuthority: owner.delegatedAuthority,
          receiptAuthority: assertCurrent,
          workerTurnClaim: owner.turnClaim,
          workerTurnExecutionIdentityCapability: source,
          ...(signal ? { approvalSignals: [signal] } : {}),
        },
        () =>
          execOwner(request, {
            assertCurrent,
            signal,
            environmentId: identity.environmentId,
            call: async <T>(
              method: "exec.approval.request" | "exec.approval.waitDecision",
              params: Record<string, unknown>,
              turnSource: WorkerApprovalTurnSource | undefined,
            ) => {
              assertCurrent();
              if (!options.resolveGatewayContext?.()) {
                throw new Error("Owning Gateway is unavailable");
              }
              const response = await callAgentToolGatewayRequest<T>(
                withAgentToolGatewayRuntimeIdentity(
                  {
                    method,
                    params,
                    timeoutMs: null,
                    expectFinal: method !== "exec.approval.request",
                    signal,
                    assertDispatchCurrent: assertCurrent,
                  },
                  {
                    ...turnSource,
                    kind: "agentRuntime",
                    agentId: owner.agentId,
                    sessionKey: owner.sessionKey,
                    operationalRunInstance: owner.operationalRunInstance,
                    delegatedAuthority: {
                      kind: "worker",
                      ...owner.delegatedAuthority,
                      turnClaim: owner.turnClaim,
                    },
                    executionIdentity: owner.executionIdentityToken,
                  },
                ),
              );
              assertCurrent();
              return response;
            },
          }),
      ),
    );
    assertCurrent();
    if (request.operation === "review" && result.operation === "review") {
      publishExecReview(
        identity,
        request.toolCallId,
        request.reviewId ?? createExecAutoReviewId(request.toolCallId, false),
        request.review.reason,
        result.decision.decision,
      );
    }
    return { ok: true as const, result };
  };
}
