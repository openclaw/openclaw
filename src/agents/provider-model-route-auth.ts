import type {
  ProviderModelRouteAuthRequirement,
  ProviderModelRouteCandidate,
  ProviderModelRouteResolution,
  ProviderModelRouteRuntimePolicy,
  ProviderRouteOverridePresence,
} from "../plugin-sdk/provider-model-types.js";
import type {
  ProviderModelAuthDirectSource,
  ProviderModelAuthProfileSource,
  ProviderModelAuthSource,
  ProviderModelAuthSourcePlan,
} from "./provider-model-auth-source-plan.js";
import { buildProviderModelAuthSourcePlan } from "./provider-model-auth-source-plan.js";

export type ProviderModelAuthSourceSelection =
  | { kind: "selected"; source: ProviderModelAuthSource }
  | { kind: "unavailable"; source: ProviderModelAuthProfileSource }
  | { kind: "none" };

type ProviderModelAuthLogicalAttempt =
  | { kind: "profile"; source: ProviderModelAuthProfileSource }
  | {
      kind: "direct";
      source: ProviderModelAuthDirectSource;
      allowAuthProfileFallback: false;
    };

type ProviderModelRouteAuthAttempt =
  | {
      kind: "profile";
      source: ProviderModelAuthProfileSource;
      route: ProviderModelRouteCandidate;
      /** Remaining exact-route candidates for this physical attempt. */
      sameRouteProfileIds: readonly string[];
    }
  | {
      kind: "direct";
      source: ProviderModelAuthDirectSource;
      route: ProviderModelRouteCandidate;
      allowAuthProfileFallback: false;
    };

type ProviderModelAuthSourceDecision =
  | {
      kind: "selected";
      selection: ProviderModelAuthSourceSelection;
      attempts: readonly ProviderModelAuthLogicalAttempt[];
    }
  | {
      kind: "rejected";
      reason: "all-cooldown" | "explicit-order";
      message: string;
      source?: ProviderModelAuthProfileSource;
      cooldownProfiles?: readonly ProviderModelAuthProfileSource[];
    };

export type ProviderModelRouteAuthDecision =
  | {
      kind: "selected";
      selection: ProviderModelAuthSourceSelection & { route: ProviderModelRouteCandidate };
      attempts: readonly ProviderModelRouteAuthAttempt[];
    }
  | {
      kind: "deferred";
      reason: "runtime-auth-owner";
      routeSupport: {
        requestTransportOverrides: ProviderRouteOverridePresence;
        runtimePolicy: ProviderModelRouteRuntimePolicy;
      };
    }
  | {
      kind: "rejected";
      reason: "all-cooldown" | "configured-auth" | "explicit-order" | "required-profile";
      message: string;
      source?: ProviderModelAuthProfileSource;
      cooldownProfiles?: readonly ProviderModelAuthProfileSource[];
      route?: ProviderModelRouteCandidate;
      /** Credential contracts cannot serve this route, independently of readiness. */
      authModeIncompatible?: true;
      userMessage?: string;
    };

export type ProviderModelRouteMaterializationAuthMode = "api_key" | "aws-sdk" | "oauth" | "token";

/** Normalizes stored/runtime auth syntax for profile-scoped model lookup. */
export function resolveProviderModelMaterializationAuthMode(
  mode: string | undefined,
): ProviderModelRouteMaterializationAuthMode | undefined {
  switch (mode) {
    case "api-key":
    case "api_key":
      return "api_key";
    case "aws-sdk":
    case "oauth":
    case "token":
      return mode;
    default:
      return undefined;
  }
}

/** Maps runtime/stored credential modes onto the provider route contract. */
export function resolveProviderModelRouteAuthRequirement(
  mode: string | undefined,
  authRequirement?: ProviderModelRouteAuthRequirement | null,
): ProviderModelRouteAuthRequirement | undefined {
  if (authRequirement !== undefined) {
    return authRequirement ?? undefined;
  }
  const normalized = resolveProviderModelMaterializationAuthMode(mode);
  return normalized === undefined
    ? undefined
    : normalized === "api_key" || normalized === "aws-sdk"
      ? "api-key"
      : "subscription";
}

export function providerModelRouteAcceptsAuthMode(params: {
  requirement: ProviderModelRouteAuthRequirement;
  mode: string | undefined;
  authRequirement?: ProviderModelRouteAuthRequirement | null;
}): boolean {
  return (
    resolveProviderModelRouteAuthRequirement(params.mode, params.authRequirement) ===
    params.requirement
  );
}

/** Preserves an exact credential mode while normalizing authored api-key syntax. */
export function resolveProviderModelRouteMaterializationAuthMode(params: {
  mode?: string;
  requirement: ProviderModelRouteAuthRequirement;
}): ProviderModelRouteMaterializationAuthMode {
  return (
    resolveProviderModelMaterializationAuthMode(params.mode) ??
    (params.requirement === "api-key" ? "api_key" : "oauth")
  );
}

function directAttempt(source: ProviderModelAuthDirectSource): ProviderModelAuthLogicalAttempt {
  return { kind: "direct", source, allowAuthProfileFallback: false };
}

function selectReadyProfile(
  profiles: readonly ProviderModelAuthProfileSource[],
): ProviderModelAuthProfileSource | undefined {
  const first = profiles[0];
  if (!first || first.readiness !== "unknown") {
    return first;
  }
  return profiles.find((profile) => profile.readiness === "ready") ?? first;
}

/** Selects logical auth sources without resolving a provider-owned route. */
export function selectProviderModelAuthSources(params: {
  provider: string;
  plan: ProviderModelAuthSourcePlan;
}): ProviderModelAuthSourceDecision {
  if (params.plan.kind === "required") {
    const source = params.plan.source;
    return {
      kind: "selected",
      selection: { kind: "selected", source },
      attempts: [source.kind === "profile" ? { kind: "profile", source } : directAttempt(source)],
    };
  }

  const { fallback, profiles } = params.plan;
  if (profiles.kind === "all-cooldown") {
    return {
      kind: "rejected",
      reason: "all-cooldown",
      message: `Auth profile "${profiles.first.profileId}" is temporarily unavailable for ${params.provider}.`,
      source: profiles.first,
      cooldownProfiles: profiles.profiles,
    };
  }
  if (
    profiles.explicitOrder &&
    (profiles.kind === "empty" || profiles.kind === "all-unavailable")
  ) {
    return {
      kind: "rejected",
      reason: "explicit-order",
      message: `Explicit auth order for ${params.provider} has no usable profiles.`,
      ...(profiles.kind === "all-unavailable" ? { source: profiles.first } : {}),
    };
  }
  // An ambient credential — one config names nowhere — may serve a provider the
  // operator left entirely unconfigured (the documented zero-config
  // `PROVIDER_API_KEY` path), but it must never *succeed* a credential the
  // operator did declare. Those can bill different accounts, so that transition
  // needs a declaration, not a discovery. `auth.order` filtering already refuses
  // to silently try a declared profile the operator omitted from an explicit
  // order (docs/auth-credential-semantics.md, "Explicit auth order filtering");
  // an undeclared credential cannot rank above that.
  //
  // `declaredProfileCount` rather than `profiles.kind`: route filtering rebuilds
  // this plan from a narrowed profile list, so an operator who declared only
  // route-incompatible profiles must not be treated as zero-config.
  const authorizedFallback =
    fallback?.authorization === "ambient" && params.plan.declaredProfileCount > 0
      ? undefined
      : fallback;
  if (profiles.kind === "usable") {
    const winner = selectReadyProfile(profiles.profiles);
    return {
      kind: "selected",
      selection: winner ? { kind: "selected", source: winner } : { kind: "none" },
      attempts: [
        ...profiles.profiles.map((source) => ({ kind: "profile" as const, source })),
        ...(authorizedFallback ? [directAttempt(authorizedFallback)] : []),
      ],
    };
  }
  if (authorizedFallback) {
    return {
      kind: "selected",
      selection: { kind: "selected", source: authorizedFallback },
      attempts: [directAttempt(authorizedFallback)],
    };
  }
  return {
    kind: "selected",
    selection:
      profiles.kind === "all-unavailable"
        ? { kind: "unavailable", source: profiles.first }
        : { kind: "none" },
    attempts: [],
  };
}

const IDENTITY_ONLY_ACCOUNT_MESSAGE = "This account can't run models. Choose another account.";

function reject(
  reason: Exclude<
    Extract<ProviderModelRouteAuthDecision, { kind: "rejected" }>["reason"],
    "required-profile"
  >,
  message: string,
  facts: {
    source?: ProviderModelAuthProfileSource;
    cooldownProfiles?: readonly ProviderModelAuthProfileSource[];
    route?: ProviderModelRouteCandidate;
    authModeIncompatible?: boolean;
    userMessage?: string;
  } = {},
): ProviderModelRouteAuthDecision {
  return {
    kind: "rejected",
    reason,
    message,
    ...(facts.source ? { source: facts.source } : {}),
    ...(facts.cooldownProfiles ? { cooldownProfiles: facts.cooldownProfiles } : {}),
    ...(facts.route ? { route: facts.route } : {}),
    ...(facts.authModeIncompatible
      ? { authModeIncompatible: true, userMessage: facts.userMessage ?? message }
      : {}),
  };
}

function routeForMode(
  resolution: Extract<ProviderModelRouteResolution, { kind: "routes" }>,
  mode: string | undefined,
  authRequirement?: ProviderModelRouteAuthRequirement | null,
): ProviderModelRouteCandidate | undefined {
  const requirement = resolveProviderModelRouteAuthRequirement(mode, authRequirement);
  return requirement
    ? resolution.routes.find((candidate) => candidate.authRequirement === requirement)
    : undefined;
}

function resolveDeferredRouteSupport(
  resolution: Extract<ProviderModelRouteResolution, { kind: "routes" }>,
): Extract<ProviderModelRouteAuthDecision, { kind: "deferred" }>["routeSupport"] {
  const seenRuntimeIds = new Set<string>();
  const compatibleIds = (resolution.routes[0].runtimePolicy?.compatibleIds ?? []).flatMap((id) => {
    const normalizedId = id.trim().toLowerCase();
    if (
      !normalizedId ||
      seenRuntimeIds.has(normalizedId) ||
      !resolution.routes.every((route) =>
        route.runtimePolicy?.compatibleIds.some(
          (candidateId) => candidateId.trim().toLowerCase() === normalizedId,
        ),
      )
    ) {
      return [];
    }
    seenRuntimeIds.add(normalizedId);
    return [normalizedId];
  });
  return {
    requestTransportOverrides: resolution.routes.some(
      (route) => route.requestTransportOverrides === "present",
    )
      ? "present"
      : "none",
    runtimePolicy: { compatibleIds },
  };
}

/** Selects one route and emits source-distinct, exact-route physical attempts. */
export function selectProviderModelRouteAuth(params: {
  provider: string;
  resolution: Extract<ProviderModelRouteResolution, { kind: "routes" }>;
  sourcePlan: ProviderModelAuthSourcePlan;
  configuredAuthMode?: string;
  /** Explicit native auth owner allowed to defer an otherwise unowned route. */
  runtimeAuthOwner?: { id: string };
  /** True only when no provider transport or credentials were authored. */
  allowNativeAuthOnSingleRoute?: boolean;
}): ProviderModelRouteAuthDecision {
  const requiredProfile =
    params.sourcePlan.kind === "required" && params.sourcePlan.source.kind === "profile"
      ? params.sourcePlan.source
      : undefined;
  const configuredMode =
    params.sourcePlan.kind === "required"
      ? params.sourcePlan.source.kind === "direct"
        ? params.sourcePlan.source.mode
        : undefined
      : params.configuredAuthMode;
  const configuredRoute = routeForMode(params.resolution, configuredMode);
  if (
    configuredMode &&
    resolveProviderModelRouteAuthRequirement(configuredMode) &&
    !configuredRoute
  ) {
    return reject(
      "configured-auth",
      `Configured ${params.provider} authentication is not compatible with the selected model route.`,
      { authModeIncompatible: true },
    );
  }

  const configuredRequirement =
    configuredRoute?.authRequirement ??
    (params.resolution.routes.length === 1
      ? params.resolution.routes[0]?.authRequirement
      : undefined);
  const preference = params.resolution.preferredAuthRequirement;
  const keepAuthRequirement =
    params.resolution.keepAuthRequirement === true &&
    !configuredRequirement &&
    params.sourcePlan.kind === "automatic" &&
    !params.sourcePlan.profiles.explicitOrder;
  const preferredRequirement =
    keepAuthRequirement &&
    preference &&
    params.sourcePlan.kind === "automatic" &&
    params.sourcePlan.orderedProfiles.some(
      (profile) =>
        routeForMode(params.resolution, profile.mode, profile.authRequirement)?.authRequirement ===
        preference,
    )
      ? preference
      : undefined;
  const sourceRequirement = configuredRequirement ?? preferredRequirement;
  const effectiveSourcePlan =
    params.sourcePlan.kind === "automatic" && sourceRequirement
      ? buildProviderModelAuthSourcePlan({
          profiles: params.sourcePlan.orderedProfiles.filter(
            (profile) =>
              resolveProviderModelRouteAuthRequirement(profile.mode, profile.authRequirement) ===
              sourceRequirement,
          ),
          explicitOrder: params.sourcePlan.profiles.explicitOrder,
          preserveProfilePriority: params.sourcePlan.preserveProfilePriority,
          allowCooldown: params.sourcePlan.allowCooldown,
          // Preserve what the operator actually declared. Filtering to a
          // route-compatible subset must not make a configured provider look
          // zero-config and thereby re-admit an ambient credential.
          declaredProfileCount: params.sourcePlan.declaredProfileCount,
          ...(params.sourcePlan.fallback &&
          (!preferredRequirement ||
            routeForMode(params.resolution, params.sourcePlan.fallback.mode)?.authRequirement ===
              preferredRequirement)
            ? { fallback: params.sourcePlan.fallback }
            : {}),
        })
      : params.sourcePlan;
  const sourceDecision = selectProviderModelAuthSources({
    provider: params.provider,
    plan: effectiveSourcePlan,
  });
  const onlyIncompatibleProfiles =
    params.sourcePlan.kind === "automatic" &&
    params.sourcePlan.orderedProfiles.length > 0 &&
    params.sourcePlan.orderedProfiles.every((profile) => {
      // Identity-only login explicitly denies inference on every route.
      if (profile.authRequirement === null) {
        return true;
      }
      const requirement = resolveProviderModelRouteAuthRequirement(
        profile.mode,
        profile.authRequirement,
      );
      return (
        requirement !== undefined &&
        (!routeForMode(params.resolution, profile.mode, profile.authRequirement) ||
          (configuredRequirement !== undefined && requirement !== configuredRequirement))
      );
    });
  const profileMismatch = {
    authModeIncompatible: onlyIncompatibleProfiles,
    userMessage:
      params.sourcePlan.kind === "automatic" &&
      params.sourcePlan.orderedProfiles.length === 1 &&
      params.sourcePlan.orderedProfiles[0]?.authRequirement === null
        ? IDENTITY_ONLY_ACCOUNT_MESSAGE
        : undefined,
  };
  const explainProfileMismatch = (message: string): string => {
    if (!onlyIncompatibleProfiles || params.sourcePlan.kind !== "automatic") {
      return message;
    }
    const offered = new Set(
      params.sourcePlan.orderedProfiles.map((profile) =>
        resolveProviderModelRouteAuthRequirement(profile.mode, profile.authRequirement),
      ),
    );
    if (offered.has(undefined)) {
      return message;
    }
    const routes = configuredRoute ? [configuredRoute] : params.resolution.routes;
    const required = [...new Set(routes.map((route) => route.authRequirement))].join(" or ");
    const apis = [...new Set(routes.map((route) => route.api))].join(" or ");
    return `${message} Selected model route requires ${required} authentication (${apis}); configured profiles support ${[...offered].join(" or ")} authentication. Select a model route compatible with the configured account, or select a compatible account.`;
  };
  const logicalProfiles =
    sourceDecision.kind === "selected"
      ? sourceDecision.attempts.flatMap((attempt) =>
          attempt.kind === "profile" ? [attempt.source] : [],
        )
      : (sourceDecision.cooldownProfiles ?? []);
  let routeProfileAttempts = logicalProfiles.flatMap((source) => {
    const route = routeForMode(params.resolution, source.mode, source.authRequirement);
    if (!route || (sourceRequirement && route.authRequirement !== sourceRequirement)) {
      return [];
    }
    return [{ source, route }];
  });
  if (
    preference &&
    !configuredRequirement &&
    effectiveSourcePlan.kind === "automatic" &&
    !effectiveSourcePlan.profiles.explicitOrder &&
    !effectiveSourcePlan.preserveProfilePriority &&
    routeProfileAttempts.some(
      ({ source, route }) => route.authRequirement === preference && source.cooldown === "clear",
    ) &&
    routeProfileAttempts.some(
      ({ source, route }) => route.authRequirement !== preference && source.cooldown === "clear",
    )
  ) {
    routeProfileAttempts = [
      ...routeProfileAttempts.filter(({ route }) => route.authRequirement === preference),
      ...routeProfileAttempts.filter(({ route }) => route.authRequirement !== preference),
    ];
  }
  const winner = routeProfileAttempts[0];
  const orderedProfileAttempts = [
    ...routeProfileAttempts.filter(
      (attempt) => attempt.route.authRequirement === winner?.route.authRequirement,
    ),
    ...(!keepAuthRequirement
      ? routeProfileAttempts.filter(
          (attempt) => attempt.route.authRequirement !== winner?.route.authRequirement,
        )
      : []),
  ];
  if (sourceDecision.kind === "rejected") {
    return reject(sourceDecision.reason, explainProfileMismatch(sourceDecision.message), {
      source: sourceDecision.source,
      route:
        configuredRoute ??
        (preferredRequirement
          ? params.resolution.routes.find((route) => route.authRequirement === preferredRequirement)
          : undefined),
      ...(sourceDecision.cooldownProfiles
        ? { cooldownProfiles: orderedProfileAttempts.map(({ source }) => source) }
        : {}),
      ...profileMismatch,
    });
  }

  if (requiredProfile && routeProfileAttempts.length === 0) {
    const accepted = [...new Set(params.resolution.routes.map((route) => route.authRequirement))];
    const offered = resolveProviderModelRouteAuthRequirement(
      requiredProfile.mode,
      requiredProfile.authRequirement,
    );
    const account = { "api-key": "an API key", subscription: "a subscription account" };
    const userMessage = offered
      ? `This model route requires ${accepted.map((mode) => account[mode]).join(" or ")}, but this run requires ${account[offered]}. Choose a compatible model route or change the account for this run.`
      : requiredProfile.authRequirement === null
        ? IDENTITY_ONLY_ACCOUNT_MESSAGE
        : undefined;
    return {
      kind: "rejected",
      reason: "required-profile",
      source: requiredProfile,
      message: `Auth profile "${requiredProfile.profileId}" is not compatible with ${params.provider}; the selected model route requires ${accepted.join(" or ")} authentication.`,
      ...(userMessage ? { authModeIncompatible: true, userMessage } : {}),
    };
  }
  if (
    effectiveSourcePlan.kind === "automatic" &&
    effectiveSourcePlan.profiles.explicitOrder &&
    logicalProfiles.length > 0 &&
    routeProfileAttempts.length === 0
  ) {
    return reject(
      "explicit-order",
      explainProfileMismatch(
        `Explicit auth order has no route-compatible profiles for ${params.provider}.`,
      ),
      profileMismatch,
    );
  }

  const directSource = sourceDecision.attempts.find(
    (attempt): attempt is Extract<ProviderModelAuthLogicalAttempt, { kind: "direct" }> =>
      attempt.kind === "direct",
  )?.source;
  const directSourceRoute = directSource
    ? routeForMode(params.resolution, directSource.mode)
    : undefined;
  const directRoute =
    directSourceRoute &&
    (!sourceRequirement || directSourceRoute.authRequirement === sourceRequirement)
      ? directSourceRoute
      : undefined;
  if (directSource && directSource.mode && !directRoute && !winner) {
    return reject(
      "configured-auth",
      `Configured ${params.provider} authentication is not compatible with the selected model route.`,
      {
        authModeIncompatible:
          resolveProviderModelRouteAuthRequirement(directSource.mode) !== undefined,
      },
    );
  }
  let rejectedProfile: ProviderModelAuthProfileSource | undefined;
  if (
    sourceDecision.selection.kind !== "none" &&
    sourceDecision.selection.source.kind === "profile"
  ) {
    rejectedProfile = sourceDecision.selection.source;
  } else if (effectiveSourcePlan !== params.sourcePlan && params.sourcePlan.kind === "automatic") {
    rejectedProfile = params.sourcePlan.orderedProfiles[0];
  }
  const selectedRoute = winner?.route ?? directRoute;
  if (!selectedRoute) {
    const routeSupport = resolveDeferredRouteSupport(params.resolution);
    const normalizedRuntimeAuthOwner = params.runtimeAuthOwner?.id.trim().toLowerCase();
    const runtimeAuthOwnerIsCompatible =
      Boolean(normalizedRuntimeAuthOwner) &&
      routeSupport.runtimePolicy.compatibleIds.includes(normalizedRuntimeAuthOwner ?? "");
    const hostHasNoCredentialToHonor =
      params.allowNativeAuthOnSingleRoute === true &&
      params.sourcePlan.kind === "automatic" &&
      params.sourcePlan.orderedProfiles.length === 0 &&
      params.sourcePlan.fallback === undefined;
    // An identity-only login is an explicit provider denial of inference. A
    // native runtime must not replace that decision with another account.
    const hostHasDeniedCredential =
      params.sourcePlan.kind === "automatic" &&
      params.sourcePlan.orderedProfiles.some((source) => source.authRequirement === null);
    if (
      runtimeAuthOwnerIsCompatible &&
      !hostHasDeniedCredential &&
      !configuredRoute &&
      (params.resolution.routes.length > 1 || hostHasNoCredentialToHonor)
    ) {
      return { kind: "deferred", reason: "runtime-auth-owner", routeSupport };
    }
    return reject(
      "configured-auth",
      explainProfileMismatch(
        configuredRoute
          ? `Configured ${params.provider} authentication has no compatible credential source for the selected model route.`
          : `No route-compatible authentication source is configured for ${params.provider}.`,
      ),
      {
        source: rejectedProfile,
        route: configuredRoute,
        ...profileMismatch,
      },
    );
  }
  const attempts: ProviderModelRouteAuthAttempt[] = orderedProfileAttempts.map(
    (attempt, index) => ({
      kind: "profile",
      source: attempt.source,
      route: attempt.route,
      sameRouteProfileIds: orderedProfileAttempts
        .slice(index)
        .filter((candidate) => candidate.route.authRequirement === attempt.route.authRequirement)
        .map((candidate) => candidate.source.profileId),
    }),
  );
  // A direct key may follow an ordered key profile, but cannot add a billing class to the order.
  if (
    directSource &&
    directRoute &&
    (!params.resolution.keepAuthRequirement ||
      attempts.length === 0 ||
      attempts.some(({ route }) => route.authRequirement === directRoute.authRequirement))
  ) {
    attempts.push({
      kind: "direct",
      source: directSource,
      route: directRoute,
      allowAuthProfileFallback: false,
    });
  }

  const selection: ProviderModelAuthSourceSelection = winner
    ? { kind: "selected", source: winner.source }
    : directSource
      ? { kind: "selected", source: directSource }
      : sourceDecision.selection.kind === "unavailable"
        ? sourceDecision.selection
        : { kind: "none" };
  return {
    kind: "selected",
    selection: { ...selection, route: selectedRoute },
    attempts,
  };
}
