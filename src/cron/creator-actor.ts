import type { SessionCreatedActor } from "../config/sessions/session-entry-provenance.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { decideChannelOwnerPrincipal } from "../gateway/operator-admission.js";
import { readCanonicalUserChannelIdentityProfileId } from "../state/user-channel-identity-operations.js";
import type { CronStoredJob } from "./types.js";

/** A channel creator's role is what that sender gets now: owner, linked profile, else unlinked. */
export async function resolveCronCreatorActor(
  cfg: OpenClawConfig,
  job: Pick<CronStoredJob, "toolsAllowProvenance">,
  actor: SessionCreatedActor | undefined,
): Promise<SessionCreatedActor | undefined> {
  const requester =
    actor?.type === "human" && actor.source === "channel"
      ? job.toolsAllowProvenance?.channelRequester
      : undefined;
  if (!requester) {
    return actor;
  }
  const sender = {
    channelId: requester.channel,
    accountId: requester.accountId,
    senderId: requester.senderId,
  };
  if (decideChannelOwnerPrincipal(cfg, sender)) {
    return undefined;
  }
  const profileId = await readCanonicalUserChannelIdentityProfileId(sender);
  return profileId ? { type: "human", source: "profile", id: profileId } : actor;
}
