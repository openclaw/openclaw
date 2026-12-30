import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-operator-authority.types.js";
import { participationAllowsTool } from "../agents/participation-ceiling.js";
import { AUTOMATIONS_TOOL_NAME } from "../agents/tools/automations-tool-name.js";

export function resolvePersonalCronProfileId(authority: AdmittedRunOperatorAuthority | undefined) {
  const id = authority?.canonicalIdentity?.profileId;
  if (!id || authority.grant.automations === "none") {
    return undefined;
  }
  const ceiling = authority.participationCeiling;
  return !ceiling ||
    (ceiling.profileId === id && participationAllowsTool(ceiling, AUTOMATIONS_TOOL_NAME))
    ? id
    : undefined;
}

export function readPersonalScopes(
  profileId: string | undefined,
  authority: AdmittedRunOperatorAuthority | undefined,
) {
  return profileId && authority?.canonicalIdentity?.profileId === profileId
    ? authority.scopes
    : undefined;
}
