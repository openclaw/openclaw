import { isConfiguredCommandOwner } from "../auto-reply/command-auth.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { OpenClawIdTunnelPrincipal } from "../gateway/openclaw-id/tunnel-principal.js";
import { resolveCreatorSandbox } from "../gateway/operator-role-policy.js";
import { readCanonicalUserChannelIdentityProfileId } from "../state/user-channel-identity-operations.js";
import { cronExecutionActor } from "./human-owner.js";
import type { CronStoredJob } from "./types.js";

/** Resolve a cron creator's current sandbox policy without changing recorded attribution. */
export async function resolveCronCreatorSandbox(
  cfg: OpenClawConfig,
  job: Pick<CronStoredJob, "ownerProfileId" | "createdActor" | "toolsAllowProvenance">,
  openclawIdPrincipal?: OpenClawIdTunnelPrincipal,
): Promise<"required" | undefined> {
  const actor = cronExecutionActor(job);
  const roles = cfg.gateway?.roles;
  const defaultRole = roles?.default;
  if (
    openclawIdPrincipal?.kind === "member" ||
    actor?.type !== "human" ||
    actor.source !== "channel" ||
    defaultRole === undefined
  ) {
    return resolveCreatorSandbox(cfg, { actor, openclawIdPrincipal });
  }
  const requester = job.toolsAllowProvenance?.channelRequester;
  if (requester) {
    const { channel, accountId, senderId } = requester;
    if (isConfiguredCommandOwner(cfg, { channel, accountId, senderId })) {
      return undefined;
    }
    const id = await readCanonicalUserChannelIdentityProfileId({
      channelId: channel,
      accountId,
      senderId,
    });
    if (id) {
      return resolveCreatorSandbox(cfg, { actor: { type: "human", source: "profile", id } });
    }
  }
  return roles?.definitions[defaultRole]?.sandbox === "required" ? "required" : undefined;
}
