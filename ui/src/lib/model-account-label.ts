import type { ModelAuthStatusProfile } from "../api/types.ts";
import { registerModelProviderAuthEnglish } from "../i18n/locales/en-model-provider-auth.ts";
import { registerEnglishCatalog, t } from "./reactive/i18n.ts";

registerEnglishCatalog(registerModelProviderAuthEnglish);

const PROFILE_KIND_KEYS = {
  api_key: "modelProviders.profiles.kindApiKey",
  token: "modelProviders.profiles.kindToken",
  oauth: "modelProviders.profiles.kindOauth",
} as const;

export function profileIdentity(
  profile: ModelAuthStatusProfile,
  profiles: readonly ModelAuthStatusProfile[],
  displayName = profile.displayName,
): string {
  const named = displayName || profile.email;
  if (named) {
    const duplicate = profiles.some(
      (other) =>
        other.profileId !== profile.profileId &&
        other.type === profile.type &&
        (other.displayName || other.email) === named,
    );
    return duplicate
      ? `${named} (${profile.profileId.slice(profile.profileId.indexOf(":") + 1)})`
      : named;
  }
  const kind = t(PROFILE_KIND_KEYS[profile.type]);
  const sameKind = profiles.filter(
    (candidate) =>
      candidate.type === profile.type &&
      !candidate.email &&
      !(candidate === profile ? displayName : candidate.displayName),
  );
  return sameKind.length > 1
    ? t("modelProviders.profiles.kindNumbered", {
        kind,
        number: String(sameKind.indexOf(profile) + 1),
      })
    : kind;
}

export function modelAccountLabel(
  profile: ModelAuthStatusProfile,
  profiles: readonly ModelAuthStatusProfile[],
): string {
  if (
    profile.email &&
    !profiles.some(
      (other) => other.profileId !== profile.profileId && other.email === profile.email,
    )
  ) {
    return profile.email;
  }
  return profileIdentity(profile, profiles);
}
