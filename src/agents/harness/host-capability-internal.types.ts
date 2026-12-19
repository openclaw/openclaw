import type { EmbeddedRunAttemptInternalParams } from "../embedded-agent-runner/run/internal-params.js";

export type AgentHarnessHostAttempt = Partial<EmbeddedRunAttemptInternalParams> &
  Pick<EmbeddedRunAttemptInternalParams, "admittedRunContext" | "runId">;

export type AgentHarnessHostCapabilityParams = {
  attempt: AgentHarnessHostAttempt;
  harnessId?: string;
  pluginId: string;
  inputAudio?: boolean;
  readAudio?: boolean;
  requiredNodeCommands?: readonly string[];
  nativeModelPolicySupport?: "exact";
  nativeTools?: readonly string[];
  toolCalls?: "deny";
};
