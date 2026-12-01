import { DEFAULT_ACCOUNT_ID } from "../routing/account-id.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import { resolveCronScheduledToolPolicy } from "./scheduled-tool-policy.js";
import type { CronStoredJob } from "./types.js";

/** Only a dashboard watch's explicit guild channel is eligible; never a DM or a parent+thread alias. */
export function cronDiscordReadChannel(job: CronStoredJob): string | undefined {
  const delivery = job.delivery;
  if (
    job.payload.kind !== "agentTurn" ||
    delivery?.mode !== "announce" ||
    delivery.channel !== "discord" ||
    delivery.threadId != null ||
    delivery.target === "owner"
  ) {
    return undefined;
  }
  const policy = resolveCronScheduledToolPolicy({
    toolsAllow: job.payload.toolsAllow,
    scheduledToolPolicy: job.scheduledToolPolicy,
    owner: job.owner,
  });
  if (
    policy?.mode !== "account" ||
    policy.ownerAccountId !== DEFAULT_ACCOUNT_ID ||
    !parseAgentSessionKey(policy.ownerSessionKey)?.rest.startsWith("dashboard:")
  ) {
    return undefined;
  }
  return /^(?:channel:)?(\d{15,20})$/.exec(delivery.to?.trim() ?? "")?.[1];
}
