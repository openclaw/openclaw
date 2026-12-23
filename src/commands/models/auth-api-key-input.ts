import {
  findNormalizedProviderKey,
  normalizeProviderId,
} from "@openclaw/model-catalog-core/provider-id";
import { resolveNativeModelPrimary } from "../../agents/agent-scope-config.js";
import { resolveAgentModelFallbacksOverride } from "../../agents/agent-scope.js";
import { isSharedAuthProfileWrite } from "../../agents/auth-profiles/shared-store-bootstrap.js";
import { prepareAuthProfileWriteEnvironment } from "../../agents/auth-profiles/sqlite.js";
import { getScopedAuthProfileEnv } from "../../agents/auth-profiles/store.js";
import { DEFAULT_PROVIDER } from "../../agents/defaults.js";
import { isNonSecretApiKeyMarker } from "../../agents/model-auth-markers.js";
import {
  resolveProviderConfigSecretInput,
  shouldPreferExplicitConfigApiKeyAuth,
} from "../../agents/model-auth-provider-config.js";
import { splitTrailingAuthProfile } from "../../agents/model-ref-profile.js";
import { resolveConfiguredModelFallbacks } from "../../agents/model-selection-config.js";
import { resolveConfiguredModelRef } from "../../agents/model-selection.js";
import { formatRecoveryCommand } from "../../cli/command-format.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { appendConfigPathSegment } from "../../shared/dot-path.js";
import { shellEscape } from "../../shared/shell-quote.js";

type ApiKeyPasteTarget = {
  config: OpenClawConfig;
  provider: string;
  profileId?: string;
  agentId: string;
  agentDir: string;
};

export function needsApiKeyPastePreflight(params: ApiKeyPasteTarget): boolean {
  const connectionId = findNormalizedProviderKey(params.config.models?.providers, params.provider);
  return Boolean(
    !params.profileId &&
    connectionId &&
    shouldPreferExplicitConfigApiKeyAuth(params.config, connectionId) &&
    !isSharedAuthProfileWrite({
      agentDir: params.agentDir,
      allowExplicitMain: true,
      env: prepareAuthProfileWriteEnvironment({ env: getScopedAuthProfileEnv() }),
    }),
  );
}

export function assertApiKeyPasteAllowed(
  params: ApiKeyPasteTarget & {
    profileIds: readonly string[];
    reservedProfileIds?: readonly string[];
  },
): void {
  if (!needsApiKeyPastePreflight(params)) {
    return;
  }
  const { providerConfig, ref } = resolveProviderConfigSecretInput(params.config, params.provider);
  const configuredKey =
    typeof providerConfig?.apiKey === "string" ? providerConfig.apiKey.trim() : "";
  if (
    !ref &&
    !isNonSecretApiKeyMarker(configuredKey) &&
    params.profileIds.includes(configuredKey)
  ) {
    return;
  }
  const ids = new Set([
    ...params.profileIds,
    ...(params.reservedProfileIds ?? []),
    ...Object.keys(params.config.auth?.profiles ?? {}),
  ]);
  const baseId = `${params.provider}:${params.agentId}-private`;
  let profileId = baseId;
  for (let suffix = 2; ids.has(profileId); suffix++) {
    profileId = `${baseId}-${suffix}`;
  }
  const agent = shellEscape(params.agentId);
  const provider = shellEscape(params.provider);
  const paste = formatRecoveryCommand(
    `openclaw models auth paste-api-key --agent ${agent} --provider ${provider} --profile-id ${shellEscape(profileId)}`,
  );
  const primary = resolveNativeModelPrimary(params.config, params.agentId);
  const selected = primary
    ? resolveConfiguredModelRef({
        cfg: params.config,
        agentId: params.agentId,
        defaultProvider: DEFAULT_PROVIDER,
      })
    : undefined;
  const keepModel =
    primary && selected && normalizeProviderId(selected.provider) === params.provider;
  const model = primary && keepModel ? splitTrailingAuthProfile(primary).model : "<provider/model>";
  const modelPath = `${appendConfigPathSegment("agents.entries", params.agentId)}.model`;
  const value = `${model}@${profileId}`;
  const fallbacks = resolveConfiguredModelFallbacks({
    cfg: params.config,
    agentId: params.agentId,
  });
  const select = formatRecoveryCommand(
    resolveAgentModelFallbacksOverride(params.config, params.agentId) === undefined &&
      fallbacks.length > 0
      ? `openclaw config set --batch-json ${shellEscape(
          JSON.stringify([
            { path: `${modelPath}.primary`, value },
            { path: `${modelPath}.fallbacks`, value: fallbacks },
          ]),
        )}`
      : `openclaw config set ${shellEscape(`${modelPath}.primary`)} ${shellEscape(value)}`,
  );
  throw new Error(
    [
      `Provider ${JSON.stringify(params.provider)} is set to use a shared key from config. Pasting without --profile-id cannot select a private key for agent ${JSON.stringify(params.agentId)}. No API key was saved.`,
      `Create a new private profile (the suggested id is currently unused):\n${paste}`,
      ...(keepModel
        ? []
        : [
            `Choose a model for this provider with:\n${formatRecoveryCommand(`openclaw models list --agent ${agent} --provider ${provider} --plain`)}\nReplace <provider/model> below with a full model key from that list, including the provider. This changes this agent's primary model.`,
          ]),
      `Then select that profile for ${keepModel ? "this agent's current model" : "the chosen model"}:\n${select}`,
      "These steps keep the shared provider key and main's key unchanged, and preserve this agent's current fallbacks. Pasting may also add this provider to allowed models, as reported by the command.",
    ].join("\n\n"),
  );
}
