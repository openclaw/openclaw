import {
  assertOperatorModelAllowed,
  readRunOperatorAuthority,
  resolvePreparedRunAdmission,
} from "../admitted-run-context.js";
import { resolveAllowedModelRefCore } from "../model-selection-resolve.js";
import type { RunCliAgentParams } from "./types.js";

export function prepareCliRunModelAuthority(params: RunCliAgentParams): RunCliAgentParams {
  const operatorAuthority = readRunOperatorAuthority(params);
  const model = params.requesterModel;
  if (params.controlOperation === "web-search") {
    if (!model || !params.config) {
      throw new Error("Native web search requires its selected model and captured configuration.");
    }
    const allowed = resolveAllowedModelRefCore({
      cfg: params.config,
      agentId: params.agentId,
      catalog: [],
      raw: `${model.provider}/${model.model}`,
      defaultProvider: model.provider,
    });
    if ("error" in allowed) {
      throw new Error(allowed.error);
    }
  }
  assertOperatorModelAllowed(operatorAuthority, model);
  if (!operatorAuthority) {
    return params;
  }
  const assertCallerCurrent = params.assertCurrent;
  return {
    ...params,
    assertCurrent: () => {
      assertCallerCurrent?.();
      assertOperatorModelAllowed(operatorAuthority, model);
    },
  };
}

export async function admitCliRunParams(
  candidate: RunCliAgentParams,
  agentId: string,
): Promise<
  RunCliAgentParams & { admittedRunContext: NonNullable<RunCliAgentParams["admittedRunContext"]> }
> {
  const admittedRunContext = await resolvePreparedRunAdmission({
    runId: candidate.runId,
    runtimeKind: "embedded",
    admittedRunContext: candidate.admittedRunContext,
    preparedRunAdmission: candidate.preparedRunAdmission,
  });
  candidate.assertCurrent?.();
  const { preparedRunAdmission: _preparedRunAdmission, ...rest } = candidate;
  return { ...rest, agentId, admittedRunContext };
}
