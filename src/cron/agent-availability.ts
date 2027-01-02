import { readAgentDatabaseAdmissionRefusal } from "../state/agent-database-admission.js";
import { tryResolveCronJobEffectiveAgentId } from "./agent-id.js";
import type { CronCreatorChannelCheck } from "./tools-allow.js";
import type { CronAgentScope } from "./types-shared.js";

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

export function createCronCreatorAgentCheck(
  defaultAgentId: string | undefined,
  isAvailable: (agentId: string) => boolean,
) {
  const availability = new Map<string, boolean>();
  const canReadAgent = (target: CronAgentScope) => {
    const agentId = tryResolveCronJobEffectiveAgentId(target, defaultAgentId);
    if (!agentId) {
      return false;
    }
    let available = availability.get(agentId);
    if (available === undefined) {
      available = isAvailable(agentId);
      availability.set(agentId, available);
    }
    return available;
  };
  return (check: CronCreatorChannelCheck) =>
    (!check.deliveryTarget || canReadAgent(check.deliveryTarget)) &&
    (!check.turnTarget || canReadAgent(check.turnTarget)) &&
    (!check.scriptOwnerKey || canReadAgent({ sessionKey: check.scriptOwnerKey }));
}
