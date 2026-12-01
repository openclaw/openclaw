import { timestampMsToIsoString } from "@openclaw/normalization-core/number-coercion";
import { terminalText } from "../../../packages/terminal-core/src/safe-text.js";
import {
  ensureAuthProfileStoreAsync,
  externalCliDiscoveryForProviderAuth,
  resolveAuthProfileDisplayLabel,
  resolveAuthStatePathForDisplay,
} from "../../agents/auth-profiles.js";
import { buildAuthProfileUnusableHint } from "../../agents/auth-profiles/oauth-refresh-failure.js";
import {
  isActiveUnusableWindow,
  isCooldownScopedToDifferentModel,
  readAuthProfileUsageStats,
} from "../../agents/auth-profiles/usage-state.js";
import { resolveProviderIdForAuth } from "../../agents/provider-auth-aliases.js";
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
  const provider = opts.provider?.trim() ? resolveProviderIdForAuth(opts.provider) : undefined;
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
    const scalarCooldownUntil = isActiveUnusableWindow(usage?.cooldownUntil, now)
      ? timestampMsToIsoString(usage?.cooldownUntil)
      : undefined;
    const scalarCooldownModel =
      usage && scalarCooldownUntil && isCooldownScopedToDifferentModel(usage, null)
        ? usage.cooldownModel
        : undefined;
    const modelWindows = Object.entries(usage?.modelCooldowns ?? {}).flatMap(([model, until]) => {
      const iso = isActiveUnusableWindow(until, now) ? timestampMsToIsoString(until) : undefined;
      return iso ? [[model, iso, until] as const] : [];
    });
    let latestModelWindow = modelWindows[0];
    for (const window of modelWindows) {
      if (!latestModelWindow || window[2] > latestModelWindow[2]) {
        latestModelWindow = window;
      }
    }
    // Preserve the original JSON fields for scripts that do not read the model map.
    const cooldownUntil = scalarCooldownUntil ?? latestModelWindow?.[1];
    const cooldownReason = scalarCooldownUntil
      ? usage?.cooldownReason
      : latestModelWindow
        ? "rate_limit"
        : undefined;
    const cooldownScope = scalarCooldownUntil
      ? scalarCooldownModel
        ? "model"
        : "profile"
      : latestModelWindow
        ? "model"
        : undefined;
    const cooldownModel = scalarCooldownUntil
      ? scalarCooldownModel
      : modelWindows.length === 1
        ? modelWindows[0]?.[0]
        : undefined;
    const cooldownClassification = scalarCooldownUntil ? usage?.cooldownClassification : undefined;
    const disabledUntil = isActiveUnusableWindow(usage?.disabledUntil, now)
      ? timestampMsToIsoString(usage?.disabledUntil)
      : undefined;
    const recoveryHint =
      disabledUntil || cooldownUntil
        ? buildAuthProfileUnusableHint({
            kind: disabledUntil ? "disabled" : "cooldown",
            reason: disabledUntil ? usage?.disabledReason : cooldownReason,
            provider: profile.provider,
            profileId,
          })
        : undefined;
    const summary = {
      id: profileId,
      provider: resolveProviderIdForAuth(profile.provider),
      type: profile.type,
      label: resolveAuthProfileDisplayLabel({ cfg, store, profileId }),
      ...(profile.email ? { email: profile.email } : {}),
      ...(profile.displayName ? { displayName: profile.displayName } : {}),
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
      ...(cooldownReason ? { cooldownReason } : {}),
      ...(cooldownScope ? { cooldownScope } : {}),
      ...(cooldownModel ? { cooldownModel } : {}),
      ...(cooldownClassification ? { cooldownClassification } : {}),
      ...(modelWindows.length
        ? {
            modelCooldowns: Object.fromEntries(
              modelWindows.map(([model, iso]) => [model, iso] as const),
            ),
          }
        : {}),
      ...(disabledUntil ? { disabledUntil } : {}),
      ...(disabledUntil && usage?.disabledReason ? { disabledReason: usage.disabledReason } : {}),
      ...(recoveryHint ? { recoveryHint } : {}),
    };
    summaries.push({ summary, scalarCooldownUntil });
  }
  const profiles = summaries
    .filter(({ summary }) => !provider || summary.provider === provider)
    .toSorted(
      ({ summary: a }, { summary: b }) =>
        a.provider.localeCompare(b.provider) || a.id.localeCompare(b.id),
    );

  if (opts.json) {
    writeRuntimeJson(runtime, {
      agentId,
      agentDir: shortenHomePath(agentDir),
      authStatePath: shortenHomePath(resolveAuthStatePathForDisplay(agentDir)),
      provider: provider || null,
      profiles: profiles.map(({ summary }) => summary),
    });
    return;
  }

  runtime.log(terminalText`Agent: ${agentId}`);
  runtime.log(
    terminalText`Auth state store: ${shortenHomePath(resolveAuthStatePathForDisplay(agentDir))}`,
  );
  if (provider) {
    runtime.log(terminalText`Provider: ${provider}`);
  }
  if (profiles.length === 0) {
    runtime.log("Profiles: (none)");
    return;
  }
  runtime.log("Profiles:");
  for (const { summary: profile, scalarCooldownUntil } of profiles) {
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
    if (scalarCooldownUntil) {
      const diagnostic = profile.cooldownClassification ?? profile.cooldownReason;
      const model = profile.cooldownModel ? ` for model ${profile.cooldownModel}` : "";
      details.push(
        `cooldown${diagnostic ? `:${diagnostic}` : ""}${model} until ${scalarCooldownUntil}`,
      );
    }
    for (const [model, until] of Object.entries(profile.modelCooldowns ?? {})) {
      details.push(`cooldown:rate_limit for model ${model} until ${until}`);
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
