import {
  describeInterpreterInlineEval,
  type InterpreterInlineEvalHit,
} from "../infra/command-analysis/inline-eval.js";
import {
  detectInlineEvalInSegments,
  detectOpaqueInterpreterProgram,
} from "../infra/command-analysis/risks.js";
import type { ExecAllowlistAnalysis } from "../infra/exec-approvals-allowlist.js";
import type { ExecAsk, ExecSecurity } from "../infra/exec-approvals-core.js";
import { prepareSystemRunMutableFileBinding } from "../infra/system-run-approval-binding.js";
import type { ProcessGatewayAllowlistParams } from "./bash-tools.exec-host-gateway.types.js";

export function inlineEvalFact(
  params: ProcessGatewayAllowlistParams,
  analysis: ExecAllowlistAnalysis,
): InterpreterInlineEvalHit | null {
  const hit =
    params.strictInlineEval === true ? detectInlineEvalInSegments(analysis.segments) : null;
  if (hit) {
    params.warnings.push(
      `Warning: strict inline-eval mode requires reviewer or explicit approval for ${describeInterpreterInlineEval(hit)}.`,
    );
  }
  return hit;
}

export async function opaqueProgramAsk(
  params: ProcessGatewayAllowlistParams,
  analysis: ExecAllowlistAnalysis,
  security: ExecSecurity,
  ask: ExecAsk,
): Promise<boolean> {
  if (
    security !== "allowlist" ||
    ask !== "on-miss" ||
    !analysis.analysisOk ||
    (params.nonInteractiveApproval === true && params.autoReview !== true) ||
    !detectOpaqueInterpreterProgram(params.command, analysis.segments).opaque
  ) {
    return false;
  }
  const binding = await prepareSystemRunMutableFileBinding({
    command: { kind: "segments", segments: analysis.segments },
    cwd: params.workdir,
    env: params.env,
  });
  return binding.ok || binding.requiresReview === true;
}
