import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { timestampMsToIsoString } from "@openclaw/normalization-core/number-coercion";
import { terminalText } from "../../../packages/terminal-core/src/safe-text.js";
import { resolveAgentWorkspaceDir } from "../../agents/agent-scope-config.js";
import {
  ensureAuthProfileStoreAsync,
  externalCliDiscoveryForProviderAuth,
  resolveAuthProfileDisplayLabel,
  resolveAuthStatePathForDisplayAsync,
} from "../../agents/auth-profiles.js";
import { resolveAuthProfileDisplayName } from "../../agents/auth-profiles/identity.js";
import { buildAuthProfileUnusableHint } from "../../agents/auth-profiles/oauth-refresh-failure.js";
import {
  isActiveUnusableWindow,
  readAuthProfileUsageStats,
} from "../../agents/auth-profiles/usage-state.js";
import { resolveProviderIdForAuth } from "../../agents/provider-auth-aliases.js";
import type { ModelAuthStatusResult } from "../../gateway/server-methods/models-auth-status.types.js";
import { type RuntimeEnv, writeRuntimeJson } from "../../runtime.js";
import { shortenHomePath } from "../../utils.js";
import { loadModelsConfig } from "./load-config.js";
import { resolveModelsTargetAgent } from "./shared.js";

export async function modelsAuthListCommand(
  opts: { provider?: string; agent?: string; json?: boolean },
  runtime: RuntimeEnv,
) {
  const cfg = await loadModelsConfig({ commandName: "models auth list", runtime });
  const { agentId, agentDir } = resolveModelsTargetAgent(cfg, opts.agent, { kind: "read" });
  const authAliasLookup = { config: cfg, workspaceDir: resolveAgentWorkspaceDir(cfg, agentId) };
  const provider = opts.provider?.trim()
    ? resolveProviderIdForAuth(opts.provider, authAliasLookup)
    : undefined;
  const store = await ensureAuthProfileStoreAsync(
    agentDir,
    provider
      ? {
          externalCli: externalCliDiscoveryForProviderAuth({
            cfg,
            provider,
          }),
        }
      : undefined,
  );
  const summaries = [];
  for (const [profileId, profile] of Object.entries(store.profiles)) {
    const usage = readAuthProfileUsageStats(store, profileId);
    const expiresAt =
      profile.type === "api_key" ? undefined : timestampMsToIsoString(profile.expires);
    const now = Date.now();
    const blockedActive = isActiveUnusableWindow(usage?.blockedUntil, now);
    const blockedUntil = blockedActive ? timestampMsToIsoString(usage?.blockedUntil) : undefined;
    const blockedModel = usage?.blockedScope === "model" ? usage.blockedModel : undefined;
    const cooldownUntil = isActiveUnusableWindow(usage?.cooldownUntil, now)
      ? timestampMsToIsoString(usage?.cooldownUntil)
      : undefined;
    const disabledUntil = isActiveUnusableWindow(usage?.disabledUntil, now)
      ? timestampMsToIsoString(usage?.disabledUntil)
      : undefined;
    const disabledActive = Boolean(disabledUntil);
    const reason = disabledActive
      ? usage?.disabledReason
      : cooldownUntil
        ? usage?.cooldownReason
        : undefined;
    const recoveryHint =
      disabledUntil || cooldownUntil
        ? buildAuthProfileUnusableHint({
            kind: disabledActive ? "disabled" : "cooldown",
            reason,
            provider: profile.provider,
            profileId,
          })
        : undefined;
    const displayName = resolveAuthProfileDisplayName({ cfg, store, profileId });
    summaries.push({
      id: profileId,
      provider: resolveProviderIdForAuth(profile.provider, {
        ...authAliasLookup,
        storedCredential: true,
      }),
      type: profile.type,
      label: resolveAuthProfileDisplayLabel({ cfg, store, profileId }),
      ...(profile.email ? { email: profile.email } : {}),
      ...(displayName ? { displayName } : {}),
      ...(expiresAt ? { expiresAt } : {}),
      ...(blockedUntil
        ? {
            blockedUntil,
            ...(usage?.blockedReason ? { blockedReason: usage.blockedReason } : {}),
            ...(usage?.blockedSource ? { blockedSource: usage.blockedSource } : {}),
            blockedScope: blockedModel ? "model" : "profile",
            ...(blockedModel ? { blockedModel } : {}),
          }
        : {}),
      ...(cooldownUntil ? { cooldownUntil } : {}),
      ...(disabledUntil ? { disabledUntil } : {}),
      ...(cooldownUntil && usage?.cooldownReason ? { cooldownReason: usage.cooldownReason } : {}),
      ...(cooldownUntil && usage?.cooldownClassification
        ? { cooldownClassification: usage.cooldownClassification }
        : {}),
      ...(disabledUntil && usage?.disabledReason ? { disabledReason: usage.disabledReason } : {}),
      ...(recoveryHint ? { recoveryHint } : {}),
    });
  }
  const profiles = summaries
    .filter((profile) => !provider || profile.provider === provider)
    .toSorted((a, b) => a.provider.localeCompare(b.provider) || a.id.localeCompare(b.id));

  if (opts.json) {
    writeRuntimeJson(runtime, {
      agentId,
      agentDir: shortenHomePath(agentDir),
      authStatePath: shortenHomePath(await resolveAuthStatePathForDisplayAsync(agentDir)),
      provider: provider || null,
      profiles,
    });
    return;
  }

  runtime.log(terminalText`Agent: ${agentId}`);
  runtime.log(
    terminalText`Auth state store: ${shortenHomePath(await resolveAuthStatePathForDisplayAsync(agentDir))}`,
  );
  if (provider) {
    runtime.log(terminalText`Provider: ${provider}`);
  }
  if (profiles.length === 0) {
    runtime.log("Profiles: (none)");
    return;
  }
  runtime.log("Profiles:");
  for (const profile of profiles) {
    const details = [`${profile.provider}/${profile.type}`];
    if (profile.expiresAt) {
      details.push(`expires ${profile.expiresAt}`);
    }
    if (profile.blockedUntil) {
      const reason = profile.blockedReason ? `:${profile.blockedReason}` : "";
      const source = profile.blockedSource ? ` via ${profile.blockedSource}` : "";
      const scope =
        profile.blockedScope === "model"
          ? ` for model${profile.blockedModel ? ` ${profile.blockedModel}` : ""}`
          : " for profile";
      details.push(`blocked${reason}${source}${scope} until ${profile.blockedUntil}`);
    }
    if (profile.cooldownUntil) {
      const diagnostic = profile.cooldownClassification ?? profile.cooldownReason;
      details.push(`cooldown${diagnostic ? `:${diagnostic}` : ""} until ${profile.cooldownUntil}`);
    }
    if (profile.disabledUntil) {
      details.push(
        `disabled${profile.disabledReason ? `:${profile.disabledReason}` : ""} until ${profile.disabledUntil}`,
      );
    }
    runtime.log(
      terminalText`- ${profile.label} [${details.join("; ")}]${profile.recoveryHint ? ` — ${profile.recoveryHint}` : ""}`,
    );
  }
}

export function renderGatewayModelsAuthList(
  status: ModelAuthStatusResult,
  opts: { provider?: string; agent?: string; json?: boolean },
  runtime: RuntimeEnv,
): void {
  if (status.unavailable) {
    throw new Error(status.unavailable.message);
  }
  const requestedProvider = normalizeProviderId(opts.provider ?? "") || undefined;
  const provider = requestedProvider
    ? (status.providers.find((entry) => normalizeProviderId(entry.provider) === requestedProvider)
        ?.authProvider ?? resolveProviderIdForAuth(requestedProvider))
    : undefined;
  const matchingProviders = status.providers.filter((entry) => {
    if (!provider) {
      return true;
    }
    return (
      (entry.authProvider ?? resolveProviderIdForAuth(entry.provider)) === provider ||
      entry.profiles.some((profile) => profile.provider === provider)
    );
  });
  const profiles = matchingProviders
    .flatMap((entry) => {
      const normalizedProvider = entry.authProvider ?? resolveProviderIdForAuth(entry.provider);
      return entry.profiles.map((profile) => {
        const expiresAt =
          profile.type === "api_key" ? undefined : timestampMsToIsoString(profile.expiry?.at);
        const blockedUntil = timestampMsToIsoString(profile.blockedUntil);
        const cooldownUntil = timestampMsToIsoString(profile.cooldownUntil);
        const disabledUntil = timestampMsToIsoString(profile.disabledUntil);
        const label = profile.displayName
          ? `${profile.profileId} (${profile.displayName})`
          : profile.email
            ? `${profile.profileId} (${profile.email})`
            : profile.profileId;
        return {
          id: profile.profileId,
          provider: profile.provider ?? normalizedProvider,
          type: profile.type,
          label,
          status: profile.status,
          ...(profile.source ? { source: profile.source } : {}),
          ...(profile.email ? { email: profile.email } : {}),
          ...(profile.displayName ? { displayName: profile.displayName } : {}),
          ...(expiresAt ? { expiresAt } : {}),
          ...(blockedUntil
            ? {
                blockedUntil,
                ...(profile.blockedReason ? { blockedReason: profile.blockedReason } : {}),
                ...(profile.blockedSource ? { blockedSource: profile.blockedSource } : {}),
                blockedScope: profile.blockedScope ?? (profile.blockedModel ? "model" : "profile"),
                ...(profile.blockedModel ? { blockedModel: profile.blockedModel } : {}),
              }
            : {}),
          ...(cooldownUntil ? { cooldownUntil } : {}),
          ...(disabledUntil ? { disabledUntil } : {}),
          ...(cooldownUntil && profile.cooldownReason
            ? { cooldownReason: profile.cooldownReason }
            : {}),
          ...(cooldownUntil && profile.cooldownClassification
            ? { cooldownClassification: profile.cooldownClassification }
            : {}),
          ...(disabledUntil && profile.disabledReason
            ? { disabledReason: profile.disabledReason }
            : {}),
          ...(profile.recoveryHint ? { recoveryHint: profile.recoveryHint } : {}),
        };
      });
    })
    .filter((profile) => !provider || profile.provider === provider)
    .toSorted((a, b) => a.provider.localeCompare(b.provider) || a.id.localeCompare(b.id));

  const shadowedEnvKeys = matchingProviders.flatMap((entry) => {
    if (entry.apiKey?.source !== "env" || entry.apiKey.shadowedByProfiles !== true) {
      return [];
    }
    const authProvider = entry.authProvider ?? resolveProviderIdForAuth(entry.provider);
    const shadowedBy = (
      entry.effectiveProfileOrder && entry.effectiveProfileOrder.length > 0
        ? entry.effectiveProfileOrder
        : entry.profiles.map((profile) => profile.profileId)
    ).filter((id) =>
      profiles.some((profile) => profile.id === id && profile.provider === authProvider),
    );
    if (shadowedBy.length === 0) {
      return [];
    }
    return [
      {
        provider: authProvider,
        envVar: entry.apiKey.envVar ?? null,
        shadowedBy,
      },
    ];
  });

  if (opts.json) {
    writeRuntimeJson(runtime, {
      agentId: opts.agent ?? null,
      provider: provider || null,
      profiles,
      ...(shadowedEnvKeys.length > 0 ? { shadowedEnvKeys } : {}),
    });
    return;
  }

  if (opts.agent) {
    runtime.log(terminalText`Agent: ${opts.agent}`);
  }
  runtime.log("Auth state store: live Gateway");
  if (provider) {
    runtime.log(terminalText`Provider: ${provider}`);
  }
  if (profiles.length === 0) {
    runtime.log("Profiles: (none)");
    return;
  }
  runtime.log("Profiles:");
  for (const profile of profiles) {
    const details = [`${profile.provider}/${profile.type}`];
    if (profile.source) {
      details.push(profile.source);
    }
    if (profile.status && profile.status !== "ok" && profile.status !== "static") {
      details.push(profile.status);
    }
    if (profile.expiresAt) {
      details.push(`expires ${profile.expiresAt}`);
    }
    if (profile.blockedUntil) {
      const reason = profile.blockedReason ? `:${profile.blockedReason}` : "";
      const source = profile.blockedSource ? ` via ${profile.blockedSource}` : "";
      const scope =
        profile.blockedScope === "model"
          ? ` for model${profile.blockedModel ? ` ${profile.blockedModel}` : ""}`
          : " for profile";
      details.push(`blocked${reason}${source}${scope} until ${profile.blockedUntil}`);
    }
    if (profile.cooldownUntil) {
      const diagnostic = profile.cooldownClassification ?? profile.cooldownReason;
      details.push(`cooldown${diagnostic ? `:${diagnostic}` : ""} until ${profile.cooldownUntil}`);
    }
    if (profile.disabledUntil) {
      details.push(
        `disabled${profile.disabledReason ? `:${profile.disabledReason}` : ""} until ${profile.disabledUntil}`,
      );
    }
    runtime.log(
      terminalText`- ${profile.label} [${details.join("; ")}]${profile.recoveryHint ? ` — ${profile.recoveryHint}` : ""}`,
    );
  }
  for (const shadowed of shadowedEnvKeys) {
    const envLabel = shadowed.envVar ? `env ${shadowed.envVar}` : "env API key";
    runtime.log(
      terminalText`Note: ${envLabel} for ${shadowed.provider} is shadowed by saved profile(s): ${shadowed.shadowedBy.join(", ")}`,
    );
  }
}
