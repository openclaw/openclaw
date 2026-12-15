import { resolvePinnedMainDmOwnerFromAllowlist } from "openclaw/plugin-sdk/security-runtime";
import { normalizeSlackAllowOwnerEntry, resolveSlackUserAllowListForTeam } from "./allow-list.js";
// Pairing grants DM access, not ownership of the main delivery route.
export function resolveSlackMainDmOwner(
  allowList: Array<string | number> | undefined,
  teamId: string | undefined,
  dmScope?: string,
) {
  return resolvePinnedMainDmOwnerFromAllowlist({
    dmScope,
    allowFrom: resolveSlackUserAllowListForTeam({ allowList, teamId }),
    normalizeEntry: normalizeSlackAllowOwnerEntry,
  });
}
