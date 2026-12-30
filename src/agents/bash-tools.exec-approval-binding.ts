import { buildExecApprovalPolicyRuleKey } from "../infra/exec-approval-policy-snapshot.js";
import {
  loadExecApprovalsReadOnlyAsync,
  resolveExecApprovalsFromFile,
} from "../infra/exec-approvals.js";
import {
  revalidateSystemRunMutableFileBinding,
  type SystemRunMutableFileBinding,
} from "../infra/system-run-approval-binding.js";
import {
  APPROVAL_CWD_DRIFT_DENIED_MESSAGE,
  revalidateApprovedCwdSnapshot,
  type ApprovedCwdSnapshot,
} from "../infra/system-run-cwd-binding.js";
import { buildGatewayExecApprovalDeniedToolResult } from "./bash-tools.exec-host-gateway.output.js";
import type { ExecToolDetails } from "./bash-tools.exec-result.types.js";
import type { AgentToolResult } from "./runtime/index.js";

type GatewayExecApprovalContext = {
  agentId?: string;
  receiverRuleKey?: string;
  binding?: SystemRunMutableFileBinding;
  cwdSnapshot?: ApprovedCwdSnapshot;
  cwd: string;
  env: NodeJS.ProcessEnv;
};

export async function resolveGatewayExecApprovalDrift(
  params: GatewayExecApprovalContext,
): Promise<string | undefined> {
  if (params.binding) {
    const current = await revalidateSystemRunMutableFileBinding({
      binding: params.binding,
      cwd: params.cwd,
      env: params.env,
    });
    if (!current.ok) {
      return current.message;
    }
  }
  if (params.cwdSnapshot && !(await revalidateApprovedCwdSnapshot(params.cwdSnapshot))) {
    return APPROVAL_CWD_DRIFT_DENIED_MESSAGE;
  }
  if (params.receiverRuleKey !== undefined) {
    const { allowlist } = resolveExecApprovalsFromFile({
      file: await loadExecApprovalsReadOnlyAsync(),
      agentId: params.agentId,
    });
    if (
      !allowlist.some((rule) => buildExecApprovalPolicyRuleKey(rule) === params.receiverRuleKey)
    ) {
      return "The selected shell permission changed. Review the invocation and request fresh approval.";
    }
  }
  return undefined;
}

export async function revalidateGatewayExecApprovalBinding(
  params: GatewayExecApprovalContext & { command: string; approvalId?: string },
): Promise<AgentToolResult<ExecToolDetails> | undefined> {
  const deniedReason = await resolveGatewayExecApprovalDrift(params);
  return deniedReason
    ? buildGatewayExecApprovalDeniedToolResult({
        approvalId: params.approvalId,
        deniedReason,
        command: params.command,
        cwd: params.cwd,
      })
    : undefined;
}
