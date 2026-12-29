import { DEFAULT_ACCOUNT_ID } from "../routing/account-id.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import type { CronJob } from "./types.js";

export function cronDeclarationInSession(
  job: Pick<CronJob, "owner">,
  owner: { agentId?: string; sessionKey: string },
): boolean {
  return (
    job.owner?.sessionKey === owner.sessionKey &&
    (ownerAgentId(owner) === undefined || ownerAgentId(job.owner) === ownerAgentId(owner))
  );
}

export function cronDeclarationOwnedBy(
  job: Pick<CronJob, "owner">,
  owner: { agentId?: string; sessionKey: string; accountId?: string },
): boolean {
  return (
    cronDeclarationInSession(job, owner) &&
    (job.owner?.accountId ?? DEFAULT_ACCOUNT_ID) === (owner.accountId ?? DEFAULT_ACCOUNT_ID)
  );
}

function ownerAgentId(owner: { agentId?: string; sessionKey?: string }): string | undefined {
  return owner.agentId ?? parseAgentSessionKey(owner.sessionKey)?.agentId;
}
