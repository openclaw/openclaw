import { DEFAULT_ACCOUNT_ID } from "../routing/account-id.js";
import type { CronJob } from "./types.js";

export function cronDeclarationOwnedBy(
  job: Pick<CronJob, "owner">,
  owner: { agentId?: string; sessionKey: string; accountId?: string },
): boolean {
  return (
    job.owner?.sessionKey === owner.sessionKey &&
    (owner.agentId === undefined || job.owner.agentId === owner.agentId) &&
    (job.owner.accountId ?? DEFAULT_ACCOUNT_ID) === (owner.accountId ?? DEFAULT_ACCOUNT_ID)
  );
}
