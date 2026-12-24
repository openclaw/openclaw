import { inheritLegacyDefaultAgentId } from "../../../config/legacy.default-agent-owner.js";
import { copyConfigResolutionFactsThroughRewrite } from "../../../config/resolution-facts.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";

export type DoctorConfigMutationState = {
  cfg: OpenClawConfig;
  candidate: OpenClawConfig;
  pendingChanges: boolean;
  fixHints: string[];
};

export type DoctorConfigMutationResult = {
  config: OpenClawConfig;
  changes: string[];
};

export function applyDoctorConfigMutation(params: {
  state: DoctorConfigMutationState;
  mutation: DoctorConfigMutationResult;
  shouldRepair: boolean;
  fixHint?: string;
}): DoctorConfigMutationState {
  const { state, mutation, shouldRepair, fixHint } = params;
  if (mutation.changes.length === 0) {
    return state;
  }
  const config = inheritLegacyDefaultAgentId(state.candidate, mutation.config);
  copyConfigResolutionFactsThroughRewrite(state.candidate, config);

  return {
    cfg: shouldRepair ? config : state.cfg,
    candidate: config,
    pendingChanges: true,
    fixHints: !shouldRepair && fixHint ? [...state.fixHints, fixHint] : state.fixHints,
  };
}
