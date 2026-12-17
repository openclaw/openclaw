import type { ProviderModelRouteAuthRequirement } from "../plugin-sdk/provider-model-types.js";

type ProviderModelAuthReadiness = "ready" | "unknown" | "unavailable";

export type ProviderModelAuthEvidence =
  | "aws-sdk"
  | "environment"
  | "none"
  | "profile"
  | "provider-config"
  | "runtime"
  | "synthetic";

export type ProviderModelAuthProfileSource = {
  kind: "profile";
  profileId: string;
  provider?: string;
  mode?: string;
  authFlow?: string;
  authRequirement?: ProviderModelRouteAuthRequirement | null;
  readiness: ProviderModelAuthReadiness;
  cooldown: "active" | "clear";
};

export type ProviderModelAuthAuthorization = "declared" | "ambient";

export type ProviderModelAuthDirectSource = {
  kind: "direct";
  mode?: string;
  readiness: ProviderModelAuthReadiness;
  evidence: ProviderModelAuthEvidence;
  authorization: ProviderModelAuthAuthorization;
};

export type ProviderModelAuthSource =
  | ProviderModelAuthProfileSource
  | ProviderModelAuthDirectSource;

export type ProviderModelAuthSourceClassification =
  | { kind: "profile" }
  | {
      kind: "direct";
      evidence: ProviderModelAuthEvidence;
      authorization: ProviderModelAuthAuthorization;
    };

export function isConfiguredKeyAuthSource(
  source: ProviderModelAuthSourceClassification | { kind: "none" } | undefined,
): boolean {
  return (
    source?.kind === "direct" &&
    (source.evidence === "synthetic" ||
      source.evidence === "environment" ||
      source.evidence === "provider-config")
  );
}

export function classifyProviderModelAuthSource(
  source: ProviderModelAuthSource,
): ProviderModelAuthSourceClassification {
  return source.kind === "profile"
    ? { kind: "profile" }
    : {
        kind: "direct",
        evidence: source.evidence,
        authorization: source.authorization,
      };
}

type ProviderModelAuthRequiredReason = "configured-auth" | "provider-binding" | "runtime-binding";

type ProviderModelAuthAutomaticProfiles =
  | { kind: "empty"; explicitOrder: boolean }
  | {
      kind: "usable";
      explicitOrder: boolean;
      profiles: readonly ProviderModelAuthProfileSource[];
    }
  | {
      kind: "all-unavailable";
      explicitOrder: boolean;
      first: ProviderModelAuthProfileSource;
    }
  | {
      kind: "all-cooldown";
      explicitOrder: boolean;
      first: ProviderModelAuthProfileSource;
      profiles: readonly ProviderModelAuthProfileSource[];
    };

export type ProviderModelAuthSourcePlan =
  | {
      kind: "required";
      reason: ProviderModelAuthRequiredReason;
      source: ProviderModelAuthSource;
    }
  | {
      kind: "automatic";
      profiles: ProviderModelAuthAutomaticProfiles;
      orderedProfiles: readonly ProviderModelAuthProfileSource[];
      preserveProfilePriority?: boolean;
      allowCooldown: boolean;
      fallback?: ProviderModelAuthDirectSource;
      declaredProfileCount: number;
    };

export function toProviderModelAuthReadiness(
  availability: boolean | undefined,
): ProviderModelAuthReadiness {
  return availability === true ? "ready" : availability === false ? "unavailable" : "unknown";
}

export function fromProviderModelAuthReadiness(
  readiness: ProviderModelAuthReadiness,
): boolean | undefined {
  return readiness === "ready" ? true : readiness === "unavailable" ? false : undefined;
}

export function buildProviderModelAuthDirectSource(params: {
  mode?: string;
  availability?: boolean;
  evidence: ProviderModelAuthEvidence;
  authorization: ProviderModelAuthAuthorization;
}): ProviderModelAuthDirectSource {
  return {
    kind: "direct",
    mode: params.mode,
    readiness: toProviderModelAuthReadiness(params.availability),
    evidence: params.evidence,
    authorization: params.authorization,
  };
}

function reorderPreferredProfile(
  profiles: readonly ProviderModelAuthProfileSource[],
  preferredProfileId: string | undefined,
): ProviderModelAuthProfileSource[] {
  if (!preferredProfileId) {
    return [...profiles];
  }
  const preferred = profiles.find((profile) => profile.profileId === preferredProfileId);
  return preferred
    ? [preferred, ...profiles.filter((profile) => profile.profileId !== preferredProfileId)]
    : [...profiles];
}

export function buildProviderModelAuthSourcePlan(params: {
  ownership?: {
    reason: ProviderModelAuthRequiredReason;
    source: ProviderModelAuthSource;
  };
  profiles: readonly ProviderModelAuthProfileSource[];
  preferredProfileId?: string;
  preserveProfilePriority?: boolean;
  explicitOrder?: boolean;
  fallback?: ProviderModelAuthDirectSource;
  allowCooldown?: boolean;
  declaredProfileCount?: number;
}): ProviderModelAuthSourcePlan {
  if (params.ownership) {
    return { kind: "required", ...params.ownership };
  }
  const explicitOrder = params.explicitOrder === true;
  const ordered = reorderPreferredProfile(params.profiles, params.preferredProfileId);
  let profiles: ProviderModelAuthAutomaticProfiles = { kind: "empty", explicitOrder };
  if (ordered.length > 0) {
    const available = ordered.filter((profile) => profile.readiness !== "unavailable");
    if (available.length === 0) {
      const [firstOrdered] = ordered;
      if (firstOrdered) {
        profiles = { kind: "all-unavailable", explicitOrder, first: firstOrdered };
      }
    } else {
      const outsideCooldown = available.filter((profile) => profile.cooldown === "clear");
      if (outsideCooldown.length > 0) {
        profiles = { kind: "usable", explicitOrder, profiles: outsideCooldown };
      } else if (params.allowCooldown) {
        profiles = { kind: "usable", explicitOrder, profiles: available.slice(0, 1) };
      } else {
        const [firstAvailable] = available;
        if (firstAvailable) {
          profiles = {
            kind: "all-cooldown",
            explicitOrder,
            first: firstAvailable,
            profiles: available,
          };
        }
      }
    }
  }
  return {
    kind: "automatic",
    profiles,
    orderedProfiles: ordered,
    ...(params.preserveProfilePriority ? { preserveProfilePriority: true } : {}),
    allowCooldown: params.allowCooldown === true,
    declaredProfileCount: params.declaredProfileCount ?? ordered.length,
    ...(params.fallback ? { fallback: params.fallback } : {}),
  };
}
