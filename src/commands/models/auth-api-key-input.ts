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
import { resolveConfiguredModelRef } from "../../agents/model-selection.js";
import { formatRecoveryCommand } from "../../cli/command-format.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { LEGACY_IMPLICIT_AGENT_ID } from "../../routing/session-key.js";
import { appendConfigPathSegment } from "../../shared/dot-path.js";
import { shellEscape } from "../../shared/shell-quote.js";

type ApiKeyPasteTarget = {
  config: OpenClawConfig;
  provider: string;
  profileId?: string;
  agentId: string;
  agentDir: string;
};

export function isSharedApiKeyTarget(
  params: Pick<ApiKeyPasteTarget, "agentId" | "agentDir">,
): boolean {
  return (
    params.agentId === LEGACY_IMPLICIT_AGENT_ID ||
    isSharedAuthProfileWrite({
      agentDir: params.agentDir,
      allowExplicitMain: true,
      env: prepareAuthProfileWriteEnvironment({ env: getScopedAuthProfileEnv() }),
    })
  );
}

export function needsApiKeyPastePreflight(params: ApiKeyPasteTarget): boolean {
  const connectionId = findNormalizedProviderKey(params.config.models?.providers, params.provider);
  return Boolean(
    !params.profileId &&
    connectionId &&
    shouldPreferExplicitConfigApiKeyAuth(params.config, connectionId) &&
    !isSharedApiKeyTarget(params),
  );
}

export function apiKeyPasteRefusal(
  params: ApiKeyPasteTarget & {
    profileIds: readonly string[];
    reservedProfileIds?: readonly string[];
  },
): string | undefined {
  if (!needsApiKeyPastePreflight(params)) {
    return undefined;
  }
  const { providerConfig, ref } = resolveProviderConfigSecretInput(params.config, params.provider);
  const configuredKey =
    typeof providerConfig?.apiKey === "string" ? providerConfig.apiKey.trim() : "";
  if (
    !ref &&
    !isNonSecretApiKeyMarker(configuredKey) &&
    params.profileIds.includes(configuredKey)
  ) {
    return undefined;
  }
  const profileId = unusedPrivateApiKeyProfileId(params);
  const agent = shellEscape(params.agentId);
  const provider = shellEscape(params.provider);
  const paste = formatRecoveryCommand(
    `openclaw models auth paste-api-key --agent ${agent} --provider ${provider} --profile-id ${shellEscape(profileId)}`,
  );
  const commands = apiKeySelectionCommands(params, profileId);
  return [
    `Your config sets a shared key for ${JSON.stringify(params.provider)}, so nothing was saved. To give ${JSON.stringify(params.agentId)} its own key, run these ${commands.length === 1 ? "two commands:" : "three commands, choosing <provider/model> from the list:"}`,
    paste,
    ...commands,
  ].join("\n\n");
}

function unusedPrivateApiKeyProfileId(params: Parameters<typeof apiKeyPasteRefusal>[0]): string {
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
  return profileId;
}

export function apiKeySelectionCommands(
  params: Pick<ApiKeyPasteTarget, "config" | "provider" | "agentId">,
  profileId: string,
): string[] {
  const agent = shellEscape(params.agentId);
  const provider = shellEscape(params.provider);
  const selectedModel = apiKeySelectionModel(params);
  const keepModel = Boolean(selectedModel);
  const model = selectedModel ?? "<provider/model>";
  const modelPath = `${appendConfigPathSegment("agents.entries", params.agentId)}.model`;
  const value = `${model}@${profileId}`;
  const select = formatRecoveryCommand(
    resolveAgentModelFallbacksOverride(params.config, params.agentId) === undefined
      ? `openclaw config set --batch-json ${shellEscape(
          JSON.stringify([
            { path: `${modelPath}.primary`, value },
            { path: `${modelPath}.fallbacks`, value: "inherit" },
          ]),
        )}`
      : `openclaw config set ${shellEscape(`${modelPath}.primary`)} ${shellEscape(value)}`,
  );
  return [
    ...(keepModel
      ? []
      : [
          formatRecoveryCommand(
            `openclaw models list --agent ${agent} --provider ${provider} --plain`,
          ),
        ]),
    select,
  ];
}

function apiKeySelectionModel(
  params: Pick<ApiKeyPasteTarget, "config" | "provider" | "agentId">,
): string | undefined {
  const primary = resolveNativeModelPrimary(params.config, params.agentId);
  const selected = primary
    ? resolveConfiguredModelRef({
        cfg: params.config,
        agentId: params.agentId,
        defaultProvider: DEFAULT_PROVIDER,
      })
    : undefined;
  return primary && selected && normalizeProviderId(selected.provider) === params.provider
    ? splitTrailingAuthProfile(primary).model
    : undefined;
}

export function assertApiKeyPasteAllowed(params: Parameters<typeof apiKeyPasteRefusal>[0]): void {
  const refusal = apiKeyPasteRefusal(params);
  if (refusal) {
    throw new Error(refusal);
  }
}
