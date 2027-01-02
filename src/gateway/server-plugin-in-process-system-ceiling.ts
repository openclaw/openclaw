import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { getGatewayToolCallerIdentity } from "../agents/tools/gateway-caller-context.js";
import { readInProcessAgentRuntimeIdentity } from "./in-process-agent-runtime-identity.js";
import { resolveGatewayOperatorRoleActor } from "./operator-role-policy.js";
import { QUESTIONS_SCOPE, WRITE_SCOPE } from "./operator-scopes.js";
import type { QuestionObservation } from "./question-manager.js";
import type { GatewayClient, GatewayRequestContext } from "./server-methods/types.js";
import type { DispatchGatewayMethodInProcessOptions } from "./server-plugin-in-process-dispatch.types.js";

export function resolveSystemScopeCeiling(
  method: string,
  options: DispatchGatewayMethodInProcessOptions | undefined,
  client: GatewayClient | null | undefined,
  caller: ReturnType<typeof getGatewayToolCallerIdentity>,
  systemQuestion?: { params: unknown; context: GatewayRequestContext },
): { scopes: string[]; question?: QuestionObservation } | undefined {
  if (
    options?.syntheticScopeMode === undefined ||
    resolveGatewayOperatorRoleActor(client)?.kind !== "system"
  ) {
    return undefined;
  }
  const run = caller?.operationalRunInstance;
  if (
    options.syntheticScopeMode === "minimum" &&
    run &&
    client?.connect.scopes?.includes(WRITE_SCOPE) &&
    caller.receiptAuthority &&
    systemQuestion &&
    isRecord(systemQuestion.params)
  ) {
    const { params, context } = systemQuestion;
    if (method === "question.request") {
      const identity = readInProcessAgentRuntimeIdentity(options);
      if (
        identity?.operationalRunInstance.instanceId === run.instanceId &&
        identity.operationalRunInstance.runId === run.runId &&
        identity.sessionKey === caller.sessionKey &&
        identity.agentId === caller.agentId &&
        context.validateAgentRuntimeApprovalAuthority?.(identity) &&
        Array.isArray(params.questions) &&
        params.questions.every((q) => isRecord(q) && !q.isSecret && !q.secretStore && !q.desktop)
      ) {
        return { scopes: [QUESTIONS_SCOPE] };
      }
    } else if (
      typeof params.id === "string" &&
      (method === "question.waitAnswer" ||
        (method === "question.resolve" && params.cancel === true))
    ) {
      const question = context.questionManager?.observe(params.id);
      if (
        question?.ordinary &&
        question.requesterRun?.instanceId === run.instanceId &&
        question.requesterRun.runId === run.runId
      ) {
        return { scopes: [QUESTIONS_SCOPE], question };
      }
    }
  }
  const ownRunExecApproval =
    options.syntheticScopeMode === "minimum" &&
    caller?.operationalRunInstance !== undefined &&
    (method === "exec.approval.request" || method === "exec.approval.waitDecision");
  return ownRunExecApproval ? undefined : { scopes: client?.connect.scopes ?? [] };
}
