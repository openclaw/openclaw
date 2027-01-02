import { isDeepStrictEqual } from "node:util";
import { asDateTimestampMs } from "@openclaw/normalization-core/number-coercion";
import { omitUndefinedFields } from "@openclaw/normalization-core/record-coerce";
import type { ProviderExternalAuthProfile } from "../../plugins/provider-external-auth.types.js";
import { cloneAuthProfileStore } from "./clone.js";
import { hasUsableOAuthCredential } from "./credential-state.js";
import {
  hasOAuthIdentity,
  isSafeToCopyOAuthIdentity,
  type OAuthIdentity,
} from "./oauth-identity.js";
import { isFailedOAuthRefreshFence, isPendingOAuthRefreshFence } from "./oauth-refresh-marker.js";
import type { AuthProfileStore, OAuthCredential, RuntimeAuthProfileStore } from "./types.js";

export { hasOAuthIdentity } from "./oauth-identity.js";

export type RuntimeExternalOAuthProfile = ProviderExternalAuthProfile;

export function areOAuthCredentialsEquivalent(
  a: OAuthCredential | undefined,
  b: OAuthCredential,
): boolean {
  if (!a || a.type !== "oauth") {
    return false;
  }
  return (
    a.provider === b.provider &&
    a.access === b.access &&
    a.refresh === b.refresh &&
    a.expires === b.expires &&
    a.email === b.email &&
    a.enterpriseUrl === b.enterpriseUrl &&
    a.projectId === b.projectId &&
    a.accountId === b.accountId &&
    a.idToken === b.idToken
  );
}

export function hasMatchingOAuthIdentity(
  existing: OAuthIdentity,
  incoming: OAuthIdentity,
): boolean {
  return hasOAuthIdentity(existing) && isSafeToCopyOAuthIdentity(existing, incoming);
}

export type OAuthRenewal = "pending" | "settled";

function oauthAccountFacts(credential: OAuthCredential, claimed: boolean) {
  const {
    access: _access,
    refresh: _refresh,
    expires: _expires,
    refreshExpiresAt: _refreshExpiresAt,
    idToken: _idToken,
    dpop: _dpop,
    copyToAgents,
    oauthRef,
    ...account
  } = credential;
  return claimed ? account : { ...account, copyToAgents, oauthRef };
}

export function resolveOAuthRenewal(
  previous: AuthProfileStore["profiles"],
  next: AuthProfileStore["profiles"],
): OAuthRenewal | undefined {
  const profileIds = Object.keys(next);
  if (Object.keys(previous).length !== profileIds.length) {
    return undefined;
  }
  let renewal: OAuthRenewal | undefined;
  for (const profileId of profileIds) {
    const before = previous[profileId];
    const after = next[profileId];
    if (isDeepStrictEqual(before, after)) {
      continue;
    }
    if (before?.type !== "oauth" || after?.type !== "oauth") {
      return undefined;
    }
    const claimed = isPendingOAuthRefreshFence(before) || isPendingOAuthRefreshFence(after);
    if (
      isFailedOAuthRefreshFence(before) ||
      isFailedOAuthRefreshFence(after) ||
      !isDeepStrictEqual(oauthAccountFacts(before, claimed), oauthAccountFacts(after, claimed)) ||
      !hasMatchingOAuthIdentity(before, after)
    ) {
      return undefined;
    }
    if (!isPendingOAuthRefreshFence(after)) {
      renewal = "settled";
    }
    renewal ??= "pending";
  }
  return renewal;
}

export function isSafeOAuthOwnerRefreshResult(
  claimed: OAuthCredential,
  refreshed: OAuthCredential,
): boolean {
  return claimed.provider === refreshed.provider && isSafeToCopyOAuthIdentity(claimed, refreshed);
}

export function isSafeOAuthPostClaimSettlement(
  claimedGeneration: OAuthCredential,
  candidate: OAuthCredential | undefined,
): candidate is OAuthCredential {
  return (
    candidate?.type === "oauth" &&
    candidate.provider === claimedGeneration.provider &&
    hasUsableOAuthCredential(candidate) &&
    hasMatchingOAuthIdentity(claimedGeneration, candidate)
  );
}

export function isSafeToAdoptBootstrapOAuthIdentity(
  existing: OAuthCredential | undefined,
  incoming: OAuthCredential,
): boolean {
  return (
    !existing || existing.type !== "oauth" || isSafeOAuthOwnerRefreshResult(existing, incoming)
  );
}

export function isSafeToAdoptMainStoreOAuthIdentity(
  existing: OAuthCredential | undefined,
  incoming: OAuthCredential,
): boolean {
  return existing?.type === "oauth" && isSafeOAuthOwnerRefreshResult(existing, incoming);
}

export function selectNewerMainOAuthCredential(
  local: OAuthCredential,
  main: OAuthCredential,
): OAuthCredential | null {
  const localExpires = asDateTimestampMs(local.expires);
  return hasUsableOAuthCredential(main) &&
    (localExpires === undefined || main.expires > localExpires) &&
    isSafeToAdoptMainStoreOAuthIdentity(local, main)
    ? main
    : null;
}

export function overlayRuntimeExternalOAuthProfiles(
  store: AuthProfileStore,
  profiles: Iterable<RuntimeExternalOAuthProfile>,
  options?: { runtimeExternalProfileIdsAuthoritative?: boolean },
): AuthProfileStore {
  const externalProfiles = Array.from(profiles);
  const next: RuntimeAuthProfileStore = cloneAuthProfileStore(store);
  const overlaidProfileIds = new Set(externalProfiles.map((profile) => profile.profileId));
  for (const profile of externalProfiles) {
    next.profiles[profile.profileId] = profile.credential;
    delete next.runtimeCredentialSources?.[profile.profileId];
  }
  next.runtimePersistedProfileIds = store.runtimePersistedProfileIds
    ?.filter((profileId) => next.profiles[profileId] && !overlaidProfileIds.has(profileId))
    .toSorted();
  if (next.runtimePersistedProfileIds?.length === 0) {
    next.runtimePersistedProfileIds = undefined;
  }
  const runtimeOnlyProfileIds = new Set(
    externalProfiles
      .filter((profile) => profile.persistence !== "persisted")
      .map((profile) => profile.profileId),
  );
  for (const profileId of store.runtimeExternalProfileIds ?? []) {
    if (next.profiles[profileId]) {
      runtimeOnlyProfileIds.add(profileId);
    }
  }
  next.runtimeExternalProfileIds =
    runtimeOnlyProfileIds.size > 0 || options?.runtimeExternalProfileIdsAuthoritative === true
      ? [...runtimeOnlyProfileIds].toSorted()
      : undefined;
  next.runtimeExternalProfileIdsAuthoritative =
    options?.runtimeExternalProfileIdsAuthoritative === true ? true : undefined;
  return omitUndefinedFields(next);
}

export function shouldPersistRuntimeExternalOAuthProfile(params: {
  profileId: string;
  credential: OAuthCredential;
  profiles: Iterable<RuntimeExternalOAuthProfile>;
}): boolean {
  for (const profile of params.profiles) {
    if (profile.profileId !== params.profileId) {
      continue;
    }
    if (profile.persistence === "persisted") {
      return true;
    }
    return !areOAuthCredentialsEquivalent(profile.credential, params.credential);
  }
  return true;
}
