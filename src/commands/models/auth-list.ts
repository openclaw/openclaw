import { timestampMsToIsoString } from "@openclaw/normalization-core/number-coercion";
import { terminalText } from "../../../packages/terminal-core/src/safe-text.js";
import {
  ensureAuthProfileStoreAsync,
  externalCliDiscoveryForProviderAuth,
  resolveAuthProfileDisplayLabel,
  resolveAuthStatePathForDisplayAsync,
} from "../../agents/auth-profiles.js";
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

function buildAuthProfileSummaryRecord(
  base: {
    id: string;
    provider: string;
    type: string;
    label: string;
    status?: string;
    source?: string;
    email?: string;
    displayName?: string;
    expiresAt?: string;
    recoveryHint?: string;
  },
  state: {
    blockedUntil?: string;
    blockedReason?: string;
    blockedSource?: string;
    blockedScope?: "model" | "profile";
    blockedModel?: string;
    cooldownUntil?: string;
    disabledUntil?: string;
    cooldownReason?: string;
    cooldownClassification?: string;
    disabledReason?: string;
  },
) {
  const { blockedUntil, cooldownUntil, disabledUntil } = state;
  return {
    id: base.id,
    provider: base.provider,
    type: base.type,
    label: base.label,
    ...(base.status !== undefined ? { status: base.status } : {}),
    ...(base.source ? { source: base.source } : {}),
    ...(base.email ? { email: base.email } : {}),
    ...(base.displayName ? { displayName: base.displayName } : {}),
    ...(base.expiresAt ? { expiresAt: base.expiresAt } : {}),
    ...(blockedUntil
      ? {
          blockedUntil,
          ...(state.blockedReason ? { blockedReason: state.blockedReason } : {}),
          ...(state.blockedSource ? { blockedSource: state.blockedSource } : {}),
          blockedScope: state.blockedScope ?? (state.blockedModel ? "model" : "profile"),
          ...(state.blockedModel ? { blockedModel: state.blockedModel } : {}),
        }
      : {}),
    ...(cooldownUntil ? { cooldownUntil } : {}),
    ...(disabledUntil ? { disabledUntil } : {}),
    ...(cooldownUntil && state.cooldownReason ? { cooldownReason: state.cooldownReason } : {}),
    ...(cooldownUntil && state.cooldownClassification
      ? { cooldownClassification: state.cooldownClassification }
      : {}),
    ...(disabledUntil && state.disabledReason ? { disabledReason: state.disabledReason } : {}),
    ...(base.recoveryHint ? { recoveryHint: base.recoveryHint } : {}),
  };
}

type AuthProfileSummary = ReturnType<typeof buildAuthProfileSummaryRecord>;

function renderAuthProfileLines(runtime: RuntimeEnv, profiles: AuthProfileSummary[]): boolean {
  if (profiles.length === 0) {
    runtime.log("Profiles: (none)");
    return false;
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
  return true;
}

export async function modelsAuthListCommand(
  opts: { provider?: string; agent?: string; json?: boolean },
  runtime: RuntimeEnv,
) {
  const cfg = await loadModelsConfig({ commandName: "models auth list", runtime });
  const { agentId, agentDir } = resolveModelsTargetAgent(cfg, opts.agent, { kind: "read" });
  const provider = opts.provider?.trim()
    ? resolveProviderIdForAuth(opts.provider, { config: cfg })
    : undefined;
  const store = await ensureAuthProfileStoreAsync(
    agentDir,
    provider ? { externalCli: externalCliDiscoveryForProviderAuth({ cfg, provider }) } : undefined,
  );
  const summaries = Object.entries(store.profiles).map(([profileId, profile]) => {
    const usage = readAuthProfileUsageStats(store, profileId);
    const now = Date.now();
    const blockedUntil = isActiveUnusableWindow(usage?.blockedUntil, now)
      ? timestampMsToIsoString(usage?.blockedUntil)
      : undefined;
    const blockedModel = usage?.blockedScope === "model" ? usage.blockedModel : undefined;
    const cooldownUntil = isActiveUnusableWindow(usage?.cooldownUntil, now)
      ? timestampMsToIsoString(usage?.cooldownUntil)
      : undefined;
    const disabledUntil = isActiveUnusableWindow(usage?.disabledUntil, now)
      ? timestampMsToIsoString(usage?.disabledUntil)
      : undefined;
    const recoveryHint =
      disabledUntil || cooldownUntil
        ? buildAuthProfileUnusableHint({
            kind: disabledUntil ? "disabled" : "cooldown",
            reason: disabledUntil ? usage?.disabledReason : usage?.cooldownReason,
            provider: profile.provider,
            profileId,
          })
        : undefined;
    return buildAuthProfileSummaryRecord(
      {
        id: profileId,
        provider: resolveProviderIdForAuth(profile.provider, {
          config: cfg,
          storedCredential: true,
        }),
        type: profile.type,
        label: resolveAuthProfileDisplayLabel({ cfg, store, profileId }),
        email: profile.email,
        displayName: profile.displayName,
        expiresAt: profile.type === "api_key" ? undefined : timestampMsToIsoString(profile.expires),
        recoveryHint,
      },
      {
        ...usage,
        blockedUntil,
        blockedScope: blockedModel ? "model" : "profile",
        blockedModel,
        cooldownUntil,
        disabledUntil,
      },
    );
  });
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
  renderAuthProfileLines(runtime, profiles);
}

export function renderGatewayModelsAuthList(
  status: ModelAuthStatusResult,
  opts: { provider?: string; agent?: string; json?: boolean },
  runtime: RuntimeEnv,
): void {
  if (status.unavailable) {
    throw new Error(status.unavailable.message);
  }
  const provider = opts.provider?.trim() ? resolveProviderIdForAuth(opts.provider) : undefined;
  const matchingProviders = status.providers.filter(
    (entry) =>
      !provider ||
      resolveProviderIdForAuth(entry.provider) === provider ||
      resolveProviderIdForAuth(entry.authProvider ?? entry.provider) === provider,
  );
  const profiles = matchingProviders
    .flatMap((entry) => {
      const normalizedProvider = resolveProviderIdForAuth(entry.authProvider ?? entry.provider);
      return entry.profiles.map((profile) =>
        buildAuthProfileSummaryRecord(
          {
            ...profile,
            id: profile.profileId,
            provider: normalizedProvider,
            label: profile.displayName
              ? `${profile.profileId} (${profile.displayName})`
              : profile.email
                ? `${profile.profileId} (${profile.email})`
                : profile.profileId,
            expiresAt:
              profile.type === "api_key" ? undefined : timestampMsToIsoString(profile.expiry?.at),
          },
          {
            ...profile,
            blockedUntil: timestampMsToIsoString(profile.blockedUntil),
            cooldownUntil: timestampMsToIsoString(profile.cooldownUntil),
            disabledUntil: timestampMsToIsoString(profile.disabledUntil),
          },
        ),
      );
    })
    .toSorted((a, b) => a.provider.localeCompare(b.provider) || a.id.localeCompare(b.id));

  const shadowedEnvKeys = matchingProviders.flatMap((entry) => {
    if (entry.apiKey?.source !== "env" || entry.apiKey.shadowedByProfiles !== true) {
      return [];
    }
    const shadowedBy =
      entry.effectiveProfileOrder && entry.effectiveProfileOrder.length > 0
        ? entry.effectiveProfileOrder
        : entry.profiles.map((profile) => profile.profileId);
    if (shadowedBy.length === 0) {
      return [];
    }
    return [
      {
        provider: resolveProviderIdForAuth(entry.authProvider ?? entry.provider),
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
  if (!renderAuthProfileLines(runtime, profiles)) {
    return;
  }
  for (const shadowed of shadowedEnvKeys) {
    const envLabel = shadowed.envVar ? `env ${shadowed.envVar}` : "env API key";
    runtime.log(
      terminalText`Note: ${envLabel} for ${shadowed.provider} is shadowed by saved profile(s): ${shadowed.shadowedBy.join(", ")}`,
    );
  }
}
