import { parseModelCatalogRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import type { AuthProfileCredential } from "../agents/auth-profiles/types.js";
import {
  normalizeAgentModelMapForConfig,
  normalizeAgentModelRefForConfig,
} from "../config/model-input.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";

/** Applies a primary model to agent defaults while preserving model fallback metadata. */
export function applyPrimaryModel(
  cfg: OpenClawConfig,
  model: string,
  opts?: { preserveExistingPrimary?: boolean },
): OpenClawConfig {
  const normalizedModel = normalizeAgentModelRefForConfig(model);
  const models = {
    ...normalizeAgentModelMapForConfig(cfg.agents?.defaults?.models ?? {}),
  };
  models[normalizedModel] = models[normalizedModel] ?? {};

  const existingModel = cfg.agents?.defaults?.model;
  const existingPrimary =
    typeof existingModel === "string"
      ? existingModel
      : typeof existingModel === "object"
        ? existingModel?.primary
        : undefined;
  const normalizedExistingPrimary = existingPrimary
    ? normalizeAgentModelRefForConfig(existingPrimary)
    : undefined;
  const existingFallbacks =
    typeof existingModel === "object"
      ? existingModel?.fallbacks?.map(normalizeAgentModelRefForConfig)
      : undefined;
  return {
    ...cfg,
    agents: {
      ...cfg.agents,
      defaults: {
        ...cfg.agents?.defaults,
        models,
        model: {
          ...(existingFallbacks ? { fallbacks: existingFallbacks } : undefined),
          primary:
            opts?.preserveExistingPrimary === true
              ? (normalizedExistingPrimary ?? normalizedModel)
              : normalizedModel,
        },
      },
    },
  };
}

/**
 * Resolves whether an existing primary model still has an account that can authenticate it.
 *
 * Provider auth selection owns this answer: stored profiles must pass auth-profile eligibility
 * and stay outside blocked, cooldown, and disabled windows, while providers without profiles
 * still need runtime env/config auth. A ref that selects one profile authenticates through that
 * profile alone. Credentials a sign-in produced count before they persist, so reconnecting the
 * primary's own provider keeps that primary. A probe that cannot read the auth store proves
 * nothing about the primary, so the primary is kept.
 */
export async function hasUsablePrimaryModelAccount(params: {
  cfg: OpenClawConfig;
  primary: string;
  agentDir?: string;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  pendingProfiles?: readonly { profileId: string; credential: AuthProfileCredential }[];
}): Promise<boolean> {
  const parsed = parseModelCatalogRef(params.primary);
  if (!parsed) {
    // A ref without a provider segment names no account to check.
    return true;
  }
  const now = Date.now();
  const env = params.env ?? process.env;
  try {
    const [
      { resolveScopedAuthProfileStoreAsync },
      { resolveAuthProfileEligibility, resolveAuthProfileOrderWithMetadata },
      { isProfileInCooldown },
      { resolveStoredCredentialReadOnlyAvailability },
      { hasRuntimeAvailableProviderAuth },
      { splitTrailingAuthProfile },
    ] = await Promise.all([
      import("../agents/model-auth-provider.js"),
      import("../agents/auth-profiles/order.js"),
      import("../agents/auth-profiles/usage-state.js"),
      import("../agents/auth-profiles/read-only-availability.js"),
      import("../agents/model-auth-runtime.js"),
      import("../agents/model-ref-profile.js"),
    ]);
    const { model: modelId, profile: pinnedProfileId } = splitTrailingAuthProfile(parsed.modelId);
    const persisted = await resolveScopedAuthProfileStoreAsync({
      agentDir: params.agentDir,
      cfg: params.cfg,
      provider: parsed.provider,
    });
    const store = params.pendingProfiles?.length
      ? {
          ...persisted,
          profiles: {
            ...persisted.profiles,
            ...Object.fromEntries(
              params.pendingProfiles.map((profile) => [profile.profileId, profile.credential]),
            ),
          },
        }
      : persisted;
    const profileIds = pinnedProfileId
      ? [pinnedProfileId].filter((profileId) => {
          const eligibility = resolveAuthProfileEligibility({
            cfg: params.cfg,
            store,
            provider: parsed.provider,
            profileId,
            now,
            includePendingOAuthRefresh: true,
          });
          return eligibility.eligible || eligibility.reasonCode === "unresolved_ref";
        })
      : resolveAuthProfileOrderWithMetadata({
          cfg: params.cfg,
          store,
          provider: parsed.provider,
          forModel: modelId,
          readinessMode: "read-only",
          includePendingOAuthRefresh: true,
        }).profileIds;
    const hasUsableProfile = profileIds.some((profileId) => {
      if (isProfileInCooldown(store, profileId, now, modelId)) {
        return false;
      }
      const credential = store.profiles[profileId];
      return (
        credential === undefined ||
        resolveStoredCredentialReadOnlyAvailability({ credential, cfg: params.cfg, env, now }) !==
          false
      );
    });
    return (
      hasUsableProfile ||
      (!pinnedProfileId &&
        hasRuntimeAvailableProviderAuth({
          provider: parsed.provider,
          cfg: params.cfg,
          env,
          workspaceDir: params.workspaceDir,
          store,
        }))
    );
  } catch {
    return true;
  }
}
