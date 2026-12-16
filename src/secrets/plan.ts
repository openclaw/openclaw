/** Validates and normalizes serialized secrets apply plans before config mutation. */
import { isRecord as isObjectRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeStringEntries } from "@openclaw/normalization-core/string-normalization";
import type { SecretProviderConfig, SecretRef } from "../config/types.secrets.js";
import { SecretProviderSchema } from "../config/zod-schema.core.js";
import { isBlockedObjectKey } from "../infra/prototype-keys.js";
import {
  parseConcreteConfigPathTokens,
  type ConcreteConfigPathSegment,
} from "../shared/dot-path.js";
import { isValidSecretProviderAlias, isValidSecretRef } from "./ref-contract.js";
import { resolvePlanTargetAgainstRegistry, type ResolvedPlanTarget } from "./target-registry.js";

/** One planned SecretRef mutation against config or auth-profile storage. */
export type SecretsPlanTarget = {
  type: string;
  /**
   * Dot path in the target config surface for operator readability.
   * Examples:
   * - "models.providers.openai.apiKey"
   * - "profiles.openai.key"
   */
  path: string;
  /**
   * Canonical path segments used for safe mutation.
   * Examples:
   * - ["models", "providers", "openai", "apiKey"]
   * - ["profiles", "openai", "key"]
   */
  pathSegments?: string[];
  ref: SecretRef;
  /**
   * Required for auth-profiles targets so apply can resolve the correct agent store.
   */
  agentId?: string;
  /**
   * For provider targets, used to scrub auth-profile/static residues.
   */
  providerId?: string;
  /** For account-scoped channel targets. */
  accountId?: string;
  /**
   * Optional auth-profile provider value used when creating new auth profile mappings.
   */
  authProfileProvider?: string;
};

/** Serialized plan produced by `openclaw secrets configure` or supplied manually. */
export type SecretsApplyPlan = {
  version: 1;
  protocolVersion: 1;
  generatedAt: string;
  generatedBy: "openclaw secrets configure" | "manual";
  providerUpserts?: Record<string, SecretProviderConfig>;
  providerDeletes?: string[];
  targets: SecretsPlanTarget[];
  options?: {
    scrubEnv?: boolean;
    scrubAuthProfilesForProviderTargets?: boolean;
    scrubLegacyAuthJson?: boolean;
  };
};

/** Resolves a user-supplied plan target through the registry after path safety checks. */
export function resolveValidatedPlanTarget(
  candidate: Partial<Omit<SecretsPlanTarget, "ref">>,
): ResolvedPlanTarget | null {
  if (typeof candidate.type !== "string" || !candidate.type.trim()) {
    return null;
  }
  const path = typeof candidate.path === "string" ? candidate.path.trim() : "";
  if (!path) {
    return null;
  }
  let parsedTokens: ConcreteConfigPathSegment[];
  let segments: string[];
  const hasPathSegments =
    Array.isArray(candidate.pathSegments) && candidate.pathSegments.length > 0;
  try {
    parsedTokens = parseConcreteConfigPathTokens(path);
    segments = hasPathSegments
      ? normalizeStringEntries(candidate.pathSegments)
      : parsedTokens.map(String);
  } catch {
    return null;
  }
  const parsedPathMatches =
    segments.length === parsedTokens.length &&
    segments.every((segment, index) => segment === String(parsedTokens[index]));
  if (
    segments.length === 0 ||
    segments.some(isBlockedObjectKey) ||
    (!parsedPathMatches && path !== segments.join("."))
  ) {
    return null;
  }
  // Registry resolution is the ownership gate; caller-provided paths must map to a known
  // mutable SecretRef target before apply code can write anything.
  return resolvePlanTargetAgainstRegistry({
    type: candidate.type,
    pathSegments: segments,
    pathTokens: parsedPathMatches ? parsedTokens : segments,
    // Only an authored array pattern can disambiguate indices in shipped v1 dotted plans.
    allowLegacyArrayString: path === segments.join("."),
    providerId: candidate.providerId,
    accountId: candidate.accountId,
  });
}

/** Validates the external secrets apply plan shape and every target/provider mutation. */
export function isSecretsApplyPlan(value: unknown): value is SecretsApplyPlan {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const typed = value as Partial<SecretsApplyPlan>;
  if (typed.version !== 1 || typed.protocolVersion !== 1 || !Array.isArray(typed.targets)) {
    return false;
  }
  const optionNames = ["scrubEnv", "scrubAuthProfilesForProviderTargets", "scrubLegacyAuthJson"];
  if (optionNames.some((name) => Object.hasOwn(value, name))) {
    return false;
  }
  if (
    typed.options !== undefined &&
    (!isObjectRecord(typed.options) ||
      Object.entries(typed.options).some(
        ([name, option]) => !optionNames.includes(name) || typeof option !== "boolean",
      ))
  ) {
    return false;
  }
  for (const target of typed.targets) {
    if (!target || typeof target !== "object") {
      return false;
    }
    const candidate = target as Partial<SecretsPlanTarget>;
    const resolved = resolveValidatedPlanTarget(candidate);
    if (
      (candidate.pathSegments !== undefined && !Array.isArray(candidate.pathSegments)) ||
      !resolved ||
      !candidate.ref ||
      !isValidSecretRef(candidate.ref)
    ) {
      return false;
    }
    if (resolved.entry.configFile === "auth-profile-store") {
      if (typeof candidate.agentId !== "string" || candidate.agentId.trim().length === 0) {
        return false;
      }
      if (
        candidate.authProfileProvider !== undefined &&
        (typeof candidate.authProfileProvider !== "string" ||
          candidate.authProfileProvider.trim().length === 0)
      ) {
        return false;
      }
    }
  }
  if (typed.providerUpserts !== undefined) {
    if (!isObjectRecord(typed.providerUpserts)) {
      return false;
    }
    for (const [providerAlias, providerValue] of Object.entries(typed.providerUpserts)) {
      if (!isValidSecretProviderAlias(providerAlias)) {
        return false;
      }
      if (!SecretProviderSchema.safeParse(providerValue).success) {
        return false;
      }
    }
  }
  if (typed.providerDeletes !== undefined) {
    if (
      !Array.isArray(typed.providerDeletes) ||
      typed.providerDeletes.some(
        (providerAlias) =>
          typeof providerAlias !== "string" || !isValidSecretProviderAlias(providerAlias),
      )
    ) {
      return false;
    }
  }
  return true;
}

/** Normalizes omitted plan options to the apply-time defaults. */
export function normalizeSecretsPlanOptions(
  options: SecretsApplyPlan["options"] | undefined,
): Required<NonNullable<SecretsApplyPlan["options"]>> {
  return {
    scrubEnv: options?.scrubEnv ?? true,
    scrubAuthProfilesForProviderTargets: options?.scrubAuthProfilesForProviderTargets ?? true,
    // Deprecated plan input retained for protocol compatibility. Doctor owns
    // legacy auth.json migration; secrets apply never reads or rewrites it.
    scrubLegacyAuthJson: false,
  };
}
