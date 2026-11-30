import type { ModelAuthStatusProfile } from "../../api/types.ts";
import { formatDurationHuman } from "../../lib/format-duration.ts";
import { getLocale, t } from "../../lib/reactive/i18n.ts";

const PROFILE_SOURCE_LABELS: Record<string, string> = {
  config: "modelProviders.profiles.sourceConfig",
  external: "modelProviders.profiles.sourceExternal",
  inherited: "modelProviders.profiles.sourceInherited",
  saved: "modelProviders.profiles.sourceSaved",
};

export function profileMeta(profile: ModelAuthStatusProfile): string {
  const parts: string[] = [];
  const sourceKey = PROFILE_SOURCE_LABELS[profile.source ?? ""];
  if (sourceKey && profile.source !== "saved") {
    parts.push(t(sourceKey));
  }
  if (profile.email && profile.displayName && profile.email !== profile.displayName) {
    parts.push(profile.email);
  }
  if (profile.nameManagedByConfig) {
    parts.push(t("modelProviders.profiles.nameManagedByConfig"));
  }
  if (profile.refreshExpiresAt !== undefined && profile.refreshExpiresAt > Date.now()) {
    const day = new Intl.DateTimeFormat(getLocale(), {
      weekday: "short",
      month: "short",
      day: "numeric",
    }).format(profile.refreshExpiresAt);
    parts.push(t("modelProviders.signInAgainBy", { day }));
  } else if (profile.expiry && profile.refreshExpiresAt === undefined) {
    parts.push(
      t(
        profile.type === "oauth"
          ? profile.status === "expired"
            ? "modelProviders.accessTokenExpired"
            : "modelProviders.accessTokenExpiresIn"
          : "modelProviders.expiresIn",
        { time: profile.expiry.label },
      ),
    );
  }
  if (profile.lastUsedAt) {
    parts.push(
      t("modelProviders.profiles.lastUsed", {
        time: formatDurationHuman(Date.now() - profile.lastUsedAt),
      }),
    );
  }
  return parts.join(" · ");
}
