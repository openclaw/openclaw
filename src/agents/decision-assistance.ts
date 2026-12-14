import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveDecisionModelSetting } from "./decision-model-setting.js";

export function isDecisionAssistanceEligible(config: OpenClawConfig, agentId: string): boolean {
  return (
    config.agents?.defaults?.experimental?.decisionAssistance === true &&
    resolveDecisionModelSetting(config, agentId) !== undefined
  );
}
