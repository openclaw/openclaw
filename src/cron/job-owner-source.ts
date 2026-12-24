import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveIdentityOperatorScopes } from "../gateway/operator-identity-scopes.js";
import { operatorScopeSatisfied } from "../shared/operator-scope-compat.js";
import type { CronStoredJob } from "./types.js";

type OperatorSnapshot = NonNullable<CronStoredJob["operatorSource"]>["source"]["snapshot"];
export type JobOwnerSource = "verified" | "unverified";

export function resolveJobOwnerSource(
  snapshot: OperatorSnapshot | undefined,
  ownerProfileId: string | undefined,
  cfg: OpenClawConfig,
): JobOwnerSource | undefined {
  if (
    !snapshot ||
    !ownerProfileId ||
    snapshot.profileId !== ownerProfileId ||
    snapshot.participationCeiling
  ) {
    return undefined;
  }
  const { authMethod, verifiedIdentity } = snapshot.authPolicy ?? {};
  if (
    snapshot.openclawIdPrincipal ||
    (!verifiedIdentity && authMethod !== "trusted-proxy" && authMethod !== "tailscale")
  ) {
    return "verified";
  }
  const granted = verifiedIdentity
    ? resolveIdentityOperatorScopes(verifiedIdentity, cfg.gateway?.auth?.identityScopes)
    : [];
  return operatorScopeSatisfied("operator.admin", granted) ? "verified" : "unverified";
}
