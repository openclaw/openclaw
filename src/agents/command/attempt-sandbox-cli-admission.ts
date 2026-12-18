import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { isSubagentSessionKey } from "../../routing/session-key.js";
import { AgentHarnessPreflightError } from "../harness/errors.js";
import { resolveSandboxRuntimeStatus } from "../sandbox/runtime-status.js";

export function assertSandboxedDelegatedChildNotCli(params: {
  useCliExecution: boolean;
  cliExecutionProvider: string;
  cfg: OpenClawConfig;
  sessionKey: string | undefined;
  sessionAgentId: string;
  sessionEntry: SessionEntry | undefined;
}): void {
  if (!params.useCliExecution) {
    return;
  }
  const delegatedChild =
    isSubagentSessionKey(params.sessionKey) || Boolean(params.sessionEntry?.spawnedBy?.trim());
  if (!delegatedChild) {
    return;
  }
  const placement = resolveSandboxRuntimeStatus({
    cfg: params.cfg,
    sessionKey: params.sessionKey,
    agentId: params.sessionAgentId,
    preparedSessionEntry: params.sessionEntry ?? null,
  });
  if (!placement.sandboxed && !placement.sandboxRequired) {
    return;
  }
  throw new AgentHarnessPreflightError(
    `This delegated run belongs to a sandboxed session, but resolved execution provider ${params.cliExecutionProvider} runs on the host and cannot honor the sandbox. Override agents.entries.<id>.subagents.model, agents.defaults.subagents.model, or the spawn model with an API-backed provider (and clear any pinned CLI runtime override), or change the agent's sandbox policy explicitly.`,
    {
      failurePresentation: {
        title: "The selected model cannot run in this sandbox.",
        description: "Choose an API-backed model that supports the sandbox.",
        recoveries: ["choose_model"],
      },
    },
  );
}
