import { normalizeAgentId, parseAgentSessionKey } from "../routing/session-key.js";
import type { CronAgentScope } from "./types-shared.js";

export const CRON_AGENT_SELECTION_REQUIRED_MESSAGE =
  "Agent-less cron job has no resolvable owner. Pass --agent <id> when creating or editing the job, or set agents.defaults.systemAgent.agentId.";

export class CronAgentSelectionRequiredError extends Error {
  readonly code = "AGENT_SELECTION_REQUIRED";

  constructor() {
    super(CRON_AGENT_SELECTION_REQUIRED_MESSAGE);
    this.name = "CronAgentSelectionRequiredError";
  }
}

export function tryResolveCronJobEffectiveAgentId(
  job: CronAgentScope,
  configuredDefaultAgentId?: string,
): string | undefined {
  const agentId =
    job.agentId?.trim() ||
    parseAgentSessionKey(job.sessionKey)?.agentId ||
    configuredDefaultAgentId?.trim();
  return agentId ? normalizeAgentId(agentId) : undefined;
}

export function resolveCronJobEffectiveAgentId(
  job: CronAgentScope,
  configuredDefaultAgentId?: string,
): string {
  const agentId = tryResolveCronJobEffectiveAgentId(job, configuredDefaultAgentId);
  if (!agentId) {
    throw new CronAgentSelectionRequiredError();
  }
  return agentId;
}
