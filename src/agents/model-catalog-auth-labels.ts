import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { asDateTimestampMs } from "@openclaw/normalization-core/number-coercion";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { resolveMergedModelProviderConfig } from "../config/model-provider-config.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { parseSecretRef } from "../config/types.secrets.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.types.js";
import { maskApiKey } from "../security/secret-mask.js";
import { shortenHomePath } from "../utils.js";
import { formatRemainingShort } from "./auth-health.js";
import { cloneAuthProfileStore } from "./auth-profiles/clone.js";
import { formatAuthProfileOAuthLabel } from "./auth-profiles/display.js";
import {
  isConfiguredAwsSdkAuthProfileForProvider,
  resolveAuthProfileOrder,
} from "./auth-profiles/order.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { resolveProfileUnusableUntilForDisplay } from "./auth-profiles/usage-state.js";
import { resolveEnvApiKey } from "./model-auth-env.js";
import { resolveExplicitProviderNoAuth } from "./model-auth-markers.js";
import { resolveUsableCustomProviderApiKey } from "./model-auth-provider-config.js";
import { findNormalizedProviderValue } from "./model-selection-normalize.js";

function resolveStoredCredentialLabel(params: { value: unknown; refValue: unknown }): string {
  const masked = maskApiKey(typeof params.value === "string" ? params.value : "");
  if (masked !== "missing") {
    return masked;
  }
  if (parseSecretRef(params.refValue)) {
    return "ref";
  }
  return "missing";
}

type ModelCatalogAuthLabel =
  | string
  | {
      provider: string;
      profiles: Record<string, string>;
      fallback: string;
      source: string;
      apiKeyOnly: boolean;
    };

/** Reuses time-dependent ordering against captured facts without reopening auth sources. */
export function formatModelCatalogAuthLabel(
  label: ModelCatalogAuthLabel,
  context: {
    cfg: OpenClawConfig;
    store: AuthProfileStore;
    metadataSnapshot: Pick<PluginMetadataSnapshot, "plugins">;
  },
): string {
  if (typeof label === "string") {
    return label;
  }
  const { cfg, metadataSnapshot } = context;
  const store = cloneAuthProfileStore(context.store);
  const now = Date.now();
  const order = resolveAuthProfileOrder({
    cfg,
    store,
    provider: label.provider,
    authAliasLookupParams: { metadataSnapshot },
  }).filter((id) => {
    if (!label.apiKeyOnly) {
      return true;
    }
    const mode = store.profiles[id]?.type ?? cfg.auth?.profiles?.[id]?.mode;
    return mode !== "oauth" && mode !== "token";
  });
  if (!order.length) {
    return label.fallback;
  }
  const lastGood = findNormalizedProviderValue(store.lastGood, label.provider);
  const profiles = order.map((profileId, index) => {
    const flags: string[] = [];
    if (index === 0) {
      flags.push("next");
    }
    if (lastGood === profileId) {
      flags.push("lastGood");
    }
    const until = resolveProfileUnusableUntilForDisplay(store, profileId);
    if (until && until > now) {
      flags.push(`cooldown ${formatRemainingShort(until - now, { underMinuteLabel: "soon" })}`);
    }
    const profile = store.profiles[profileId];
    const expires =
      profile && profile.type !== "api_key" ? asDateTimestampMs(profile.expires) : undefined;
    if (expires !== undefined && expires > 0) {
      flags.push(
        expires <= now
          ? "expired"
          : ` exp ${formatRemainingShort(expires - now, { underMinuteLabel: "soon" })}`,
      );
    }
    return `${label.profiles[profileId]}${flags.length ? ` (${flags.join(", ")})` : ""}`;
  });
  return `${profiles.join(", ")} (${label.source})`;
}

function captureProfileLabel(
  profileId: string,
  cfg: OpenClawConfig,
  store: AuthProfileStore,
): string {
  const profile = store.profiles[profileId];
  const configProfile = cfg.auth?.profiles?.[profileId];
  if (
    !profile ||
    (configProfile?.provider && configProfile.provider !== profile.provider) ||
    (configProfile?.mode &&
      configProfile.mode !== profile.type &&
      !(configProfile.mode === "oauth" && profile.type === "token"))
  ) {
    return `${profileId}=missing`;
  }
  if (profile.type === "api_key") {
    return `${profileId}=${resolveStoredCredentialLabel({ value: profile.key, refValue: profile.keyRef })}`;
  }
  if (profile.type === "token") {
    return `${profileId}=token:${resolveStoredCredentialLabel({ value: profile.token, refValue: profile.tokenRef })}`;
  }
  return formatAuthProfileOAuthLabel({ cfg, store, profileId });
}

function captureFallbackLabel(
  provider: string,
  cfg: OpenClawConfig,
  agentDir: string,
  env: NodeJS.ProcessEnv,
  workspaceDir?: string,
): string {
  // Auth profiles win over environment/config keys because they encode provider order.
  const envKey = resolveEnvApiKey(provider, env, { config: cfg, workspaceDir });
  if (envKey) {
    const isOAuthEnv =
      envKey.source.includes("ANTHROPIC_OAUTH_TOKEN") ||
      normalizeLowercaseStringOrEmpty(envKey.source).includes("oauth");
    const label = isOAuthEnv ? "OAuth (env)" : maskApiKey(envKey.apiKey);
    return envKey.source && envKey.source !== label && envKey.source !== "missing"
      ? `${label} (${envKey.source})`
      : label;
  }
  const customKey = resolveUsableCustomProviderApiKey({ cfg, provider })?.apiKey;
  if (customKey) {
    return `${maskApiKey(customKey)} (models.json: ${shortenHomePath(`${agentDir}/models.json`)})`;
  }
  try {
    if (
      resolveExplicitProviderNoAuth({
        provider,
        providerConfig: resolveMergedModelProviderConfig(cfg, provider),
      })
    ) {
      return `none (models.providers.${provider}.auth)`;
    }
  } catch {
    // Unsupported no-auth adapters stay missing without breaking the status view.
  }
  return "missing";
}

export type ModelCatalogAuthLabels = ReadonlyMap<
  string,
  { all: ModelCatalogAuthLabel; apiKey: ModelCatalogAuthLabel }
>;

type LabelCaptureParams = {
  config: OpenClawConfig;
  agentDir: string;
  workspaceDir?: string;
  env: NodeJS.ProcessEnv;
  store: AuthProfileStore;
  providers: Iterable<string>;
};

/** The full-catalog worker already owns the display path alongside its credential rows. */
export function prepareModelCatalogAuthLabels(
  params: LabelCaptureParams & { authStorePath: string },
): ModelCatalogAuthLabels {
  return captureModelCatalogAuthLabels(params, (capture) => capture(params.authStorePath));
}

/** A profile source is needed only when the captured generation can display a profile. */
export function captureModelCatalogAuthLabels<T>(
  params: LabelCaptureParams,
  withProfileSource: (capture: (path: string) => ModelCatalogAuthLabels) => T,
): ModelCatalogAuthLabels | T {
  const labels = new Map<string, { all: ModelCatalogAuthLabel; apiKey: ModelCatalogAuthLabel }>();
  const providers = new Set([...params.providers].map(normalizeProviderId));
  if (providers.size === 0) {
    return labels;
  }
  const profileIds = new Set([
    ...Object.keys(params.store.profiles),
    ...Object.keys(params.config.auth?.profiles ?? {}),
    ...Object.values(params.store.order ?? {}).flat(),
    ...Object.values(params.config.auth?.order ?? {}).flat(),
  ]);
  const fallback = (provider: string) =>
    captureFallbackLabel(provider, params.config, params.agentDir, params.env, params.workspaceDir);
  if (profileIds.size === 0) {
    for (const provider of providers) {
      const label = fallback(provider);
      labels.set(provider, { all: label, apiKey: label });
    }
    return labels;
  }
  return withProfileSource((pathname) => {
    const profileLabels = [...profileIds].map(
      (id) => [id, captureProfileLabel(id, params.config, params.store)] as const,
    );
    const source = `auth profile store: ${shortenHomePath(pathname)}`;
    for (const provider of providers) {
      const all = {
        provider,
        profiles: Object.fromEntries(
          profileLabels.map(([id, label]) => [
            id,
            !params.store.profiles[id] &&
            isConfiguredAwsSdkAuthProfileForProvider({
              cfg: params.config,
              provider,
              profileId: id,
            })
              ? `${id}=aws-sdk`
              : label,
          ]),
        ),
        source,
        fallback: fallback(provider),
        apiKeyOnly: false,
      };
      labels.set(provider, {
        all,
        apiKey: provider === "openai" ? { ...all, apiKeyOnly: true } : all,
      });
    }
    return labels;
  });
}
