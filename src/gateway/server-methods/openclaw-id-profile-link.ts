import { normalizeProfileEmail } from "../../state/user-profile-email.kernel.js";
import { classifyTailscaleLogin } from "../../state/user-profiles-tailscale-login.js";
import type { OpenClawIdAccount } from "../openclaw-id/claw-store.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

export function connectionVerifiedEmail(client: GatewayRequestHandlerOptions["client"]) {
  const login = client?.authenticatedUserId;
  if (!login || client.authenticatedUserIsTailscaleProvider) {
    return undefined;
  }
  const classified = classifyTailscaleLogin(login);
  return classified.kind === "email" ? normalizeProfileEmail(classified.email) : undefined;
}

export function matchesConnectionEmail(
  client: GatewayRequestHandlerOptions["client"],
  account: OpenClawIdAccount,
) {
  const own = connectionVerifiedEmail(client);
  return Boolean(
    own &&
    account.emailVerified === true &&
    account.email?.trim() &&
    normalizeProfileEmail(account.email) === own,
  );
}

/** The link either side already has. Anything but "linked" means this account isn't this person's. */
export async function existingProfileLink(profileId: string, accountId: string) {
  const { readOpenClawIdLinkedProfile, readOpenClawIdLinksOfProfile } =
    await import("../../state/user-profile-openclaw-id.js");
  const binding = await readOpenClawIdLinkedProfile(accountId);
  if (binding) {
    return binding.profileId === profileId ? "linked" : "linked_elsewhere";
  }
  return (await readOpenClawIdLinksOfProfile(profileId)).length > 0 ? "profile_linked" : undefined;
}

export async function resolveVerifiedProfileLink(
  opts: GatewayRequestHandlerOptions,
  profileId: string,
  account: OpenClawIdAccount,
  assertCurrent: () => void,
) {
  const existing = await existingProfileLink(profileId, account.sub);
  if (existing) {
    return existing;
  }
  if (!matchesConnectionEmail(opts.client, account)) {
    return "link_approval_required";
  }
  const { linkCanonicalOpenClawIdUserProfile } =
    await import("../../state/user-profile-openclaw-id.js");
  const linked = await linkCanonicalOpenClawIdUserProfile(
    { profileId, accountId: account.sub, email: account.email },
    { assertCurrent },
  );
  return linked.ok ? "linked" : linked.code;
}
