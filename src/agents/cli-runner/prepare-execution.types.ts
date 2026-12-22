import type { CliBackendPreparedExecution } from "../../plugins/cli-backend.types.js";
import { type CliSecretInput, type RunCliAgentParams } from "./types.js";

export type PrivateCliBackendPreparedExecution = CliBackendPreparedExecution & {
  isolatedCompletionEnforced?: true;
  secretInput?: CliSecretInput;
};

export type RunCliAgentPrepareParams = RunCliAgentParams & {
  /** Ring-zero tool transport supplied only by the OpenClaw orchestrator. */
  systemAgentTool?: import("../tools/system-agent-tool.js").SystemAgentToolOptions;
};
