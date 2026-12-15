import { readAgentDatabaseAdmissionRefusal } from "../state/agent-database-admission.js";

type CronAgentAvailabilityFacts = { deletionBlocked: boolean };
export type CronAgentAvailability = (agentId: string, facts: CronAgentAvailabilityFacts) => boolean;

export class CronAgentDeletionBlockedError extends Error {
  constructor(agentId: string) {
    super(describeUnavailableCronAgent(agentId));
    this.name = "CronAgentDeletionBlockedError";
  }
}

export function describeUnavailableCronAgent(agentId: string, env?: NodeJS.ProcessEnv): string {
  const refusal = readAgentDatabaseAdmissionRefusal(agentId, { env });
  return refusal
    ? `${refusal.reason}\n${refusal.repairHint}`
    : `cron job agent is unavailable: ${agentId}`;
}
