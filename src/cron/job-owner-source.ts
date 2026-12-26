import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveIdentityOperatorScopes } from "../gateway/operator-identity-scopes.js";
import { operatorScopeSatisfied } from "../shared/operator-scope-compat.js";
import type { CronStoredJob } from "./types.js";

type OperatorSnapshot = NonNullable<CronStoredJob["operatorSource"]>["source"]["snapshot"];

export function isJobOwnerSource(
  snapshot: OperatorSnapshot | undefined,
  ownerProfileId: string | undefined,
  cfg: OpenClawConfig,
): boolean {
  if (
    !snapshot ||
    !ownerProfileId ||
    snapshot.profileId !== ownerProfileId ||
    snapshot.participationCeiling
  ) {
    return false;
  }
  const { authMethod, verifiedIdentity } = snapshot.authPolicy ?? {};
  if (
    snapshot.openclawIdPrincipal ||
    (!verifiedIdentity && authMethod !== "trusted-proxy" && authMethod !== "tailscale")
  ) {
    return true;
  }
  const granted = verifiedIdentity
    ? resolveIdentityOperatorScopes(verifiedIdentity, cfg.gateway?.auth?.identityScopes)
    : [];
  return operatorScopeSatisfied("operator.admin", granted);
}
