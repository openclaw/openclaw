import type { WorkerToolAdmissionParams } from "../../../packages/gateway-protocol/src/schema/worker-tool-admission.js";
import { normalizeToolPolicyName } from "../../agents/tool-policy.js";
import { withGatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context.js";
import type { WorkerConnectionIdentity } from "./connection-identity.js";
import {
  assertWorkerTurnInputAdmitted,
  getWorkerTurnToolAdmission,
} from "./placement-turn-claim-events.js";
import type { WorkerTurnRpcOptions } from "./worker-turn-rpc.types.js";

export function createWorkerToolAdmissionRpc(
  options: Pick<WorkerTurnRpcOptions, "placementStore" | "resolveGatewayContext">,
  validate: (identity: WorkerConnectionIdentity, request: WorkerToolAdmissionParams) => boolean,
) {
  return async (
    identity: WorkerConnectionIdentity,
    request: WorkerToolAdmissionParams,
    signal?: AbortSignal,
  ) => {
    const source = identity.turnClaim
      ? options.placementStore?.getExecutionIdentityCapability?.(identity.turnClaim)
      : undefined;
    const toolAdmission = getWorkerTurnToolAdmission(identity);
    const normalizedToolName = normalizeToolPolicyName(request.toolName);
    const assertCurrent = () => {
      signal?.throwIfAborted();
      if (
        !validate(identity, request) ||
        !source ||
        !toolAdmission ||
        getWorkerTurnToolAdmission(identity) !== toolAdmission ||
        !identity.turnClaim ||
        !options.placementStore?.isWorkerTurnToolAuthorized(identity.turnClaim, normalizedToolName)
      ) {
        throw new Error("Worker tool admission ended with its turn. Start a new turn.");
      }
      source.receiptAuthority();
      assertWorkerTurnInputAdmitted(identity);
    };
    assertCurrent();
    if (!source || !toolAdmission) {
      throw new Error("Worker tool admission owner is unavailable");
    }
    const result = await toolAdmission.admit(request, {
      runWithCaller: (turnSource, run) =>
        source.run((owner) =>
          withGatewayToolCallerIdentity(
            {
              ...owner,
              ...turnSource,
              gatewayContextResolver: options.resolveGatewayContext,
              approvalAuthority: owner.delegatedAuthority,
              receiptAuthority: assertCurrent,
              workerTurnClaim: owner.turnClaim,
              workerTurnExecutionIdentityCapability: source,
              ...(signal ? { approvalSignals: [signal] } : {}),
            },
            () => run(owner.operationalRunInstance),
          ),
        ),
      assertCurrent,
      signal,
    });
    assertCurrent();
    return { ok: true as const, result };
  };
}
