import { isRuntimeToolAllowed } from "../agents/tool-policy-match.js";
import type { ScheduledReadDestination } from "../channels/scheduled-read-destination.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { prepareChannelOperatorAdmin } from "../gateway/channel-operator-authority.js";
import {
  admitScheduledRequesterGrant,
  decideChannelOwnerPrincipal,
} from "../gateway/operator-admission.js";
import { DEFAULT_ACCOUNT_ID, normalizeOptionalAccountId } from "../routing/account-id.js";
import { resolveFirstBoundAccountId } from "../routing/bound-account-read.js";
import {
  listCanonicalUserChannelIdentities,
  prepareUserChannelIdentityAuthority,
} from "../state/user-channel-identity-operations.js";
import { isInternalMessageChannel } from "../utils/message-channel.js";
import { cronDiscordReadChannel } from "./message-read-target.js";
import type { CronStoredJob } from "./types.js";

/** A dashboard has no Discord account. Admit only the owner's linked account for reading this saved destination. */
export async function admitCronMessageReadDestination(params: {
  cfg: OpenClawConfig;
  agentId: string;
  job: CronStoredJob;
  toolsAllow?: readonly string[];
  /** Already admitted for this same profile, when the run has a requester or operator source. */
  profileOwner?: boolean;
  restoredProfileId?: string;
}): Promise<ScheduledReadDestination | undefined> {
  const { job, cfg, agentId } = params;
  const profileId = job.ownerProfileId;
  const channelId = cronDiscordReadChannel(job);
  if (
    !channelId ||
    !profileId ||
    job.ownerTransferPending ||
    !isRuntimeToolAllowed("message", params.toolsAllow)
  ) {
    return undefined;
  }
  const proof = job.toolsAllowProvenance;
  if (
    proof?.callerOrigin?.kind === "external" &&
    proof.callerOrigin.channel !== "discord" &&
    !isInternalMessageChannel(proof.callerOrigin.channel)
  ) {
    return undefined;
  }
  // An already-restored operator grant binds an older definition to its author. A bare job
  // owner or creation timestamp cannot prove who authorized the current definition.
  if ((proof?.readOwnerProfileId ?? params.restoredProfileId) !== profileId) {
    return undefined;
  }
  const accountId =
    normalizeOptionalAccountId(job.delivery?.accountId) ??
    resolveFirstBoundAccountId({
      cfg,
      agentId,
      channelId: "discord",
      peerId: channelId,
      peerKind: "channel",
    }) ??
    (
      await import("./isolated-agent/delivery-target.runtime.js")
    ).resolveChannelDefaultAccountIdForDelivery({ cfg, agentId, channel: "discord" }) ??
    DEFAULT_ACCOUNT_ID;
  const isOwner =
    params.profileOwner ??
    (await admitScheduledRequesterGrant(cfg, agentId, { kind: "profile", profileId }))?.owner;
  if (!isOwner) {
    return undefined;
  }
  const links = await listCanonicalUserChannelIdentities(profileId);
  for (const { identity } of links) {
    if (identity.channelId !== "discord" || identity.accountId !== accountId) {
      continue;
    }
    const prepared = await prepareUserChannelIdentityAuthority(identity);
    if (
      prepared?.linked.profileId === profileId &&
      (decideChannelOwnerPrincipal(cfg, identity) ||
        (await prepareChannelOperatorAdmin(cfg, { identity, prepared })))
    ) {
      return { channel: "discord", channelId, accountId };
    }
  }
  return undefined;
}
