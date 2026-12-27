import type { OpenClawConfig } from "../config/types.js";
import type { AdmittedRunContext, AdmittedRunOperatorAuthority } from "./admitted-run-context.js";
import type { InternalCodingToolsOptions } from "./agent-tools.options.js";

export type NativeSubagentRequestSource = {
  options: InternalCodingToolsOptions & {
    agentId: string;
    sessionKey: string;
    sessionId: string;
    runId: string;
  };
  prepareCurrentCapabilityProfile?: (
    config: OpenClawConfig,
  ) => Promise<NonNullable<InternalCodingToolsOptions["conversationCapabilityProfile"]>>;
  lifecycleRevision?: string;
  operatorAuthority: AdmittedRunOperatorAuthority;
  assertCurrent: () => void;
  prepareSpawn: (assertCurrent: () => void) => Promise<AdmittedRunContext>;
};
