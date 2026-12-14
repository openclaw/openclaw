import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { getOAuthApiKey, getOAuthProviders, type OAuthCredentials } from "../../llm/oauth.js";
import { withProviderRuntimePlugin } from "../../plugins/provider-hook-runtime.js";
import { OAuthProviderConfiguredUnavailableError } from "../../plugins/provider-runtime.errors.js";
import {
  formatProviderAuthProfileApiKeyWithPlugin,
  resolveProviderOAuthCredentialWithPlugin,
  resolveProviderOAuthRefreshCapabilityWithPlugin,
} from "../../plugins/provider-runtime.runtime.js";
import { captureOAuthRefreshConfigured } from "../auth-health.js";
import type { AuthProfileCredential, OAuthCredential } from "./types.js";

const OAUTH_PROVIDER_IDS = new Set<string>(getOAuthProviders().map((provider) => provider.id));

export async function prepareOAuthRefreshConfigured(
  profiles: Iterable<readonly [string, AuthProfileCredential]>,
  cfg?: OpenClawConfig,
  workspaceDir?: string,
): Promise<Map<string, boolean>> {
  const profilesByProvider = new Map<string, Array<readonly [string, AuthProfileCredential]>>();
  for (const entry of profiles) {
    if (entry[1].type !== "oauth") {
      continue;
    }
    const provider = entry[1].provider;
    const group = profilesByProvider.get(provider);
    if (group) {
      group.push(entry);
    } else {
      profilesByProvider.set(provider, [entry]);
    }
  }
  const configured = new Map<string, boolean>();
  for (const [provider, group] of profilesByProvider) {
    await withProviderRuntimePlugin({ provider, config: cfg, workspaceDir }, async (plugin) => {
      for (const [profileId, value] of captureOAuthRefreshConfigured(
        group,
        cfg,
        () => plugin?.isOAuthRefreshConfigured,
      )) {
        configured.set(profileId, value);
      }
    });
  }
  return configured;
}

export async function refreshOAuthCredential(
  credential: OAuthCredential,
  context: { cfg?: OpenClawConfig } = {},
): Promise<OAuthCredentials | null> {
  const pluginResult = await resolveProviderOAuthCredentialWithPlugin({
    provider: credential.provider,
    config: context.cfg,
    credential,
    refresh: true,
  });
  if (pluginResult.status === "available") {
    return pluginResult.credential;
  }
  if (pluginResult.status === "configured-unavailable") {
    throw new OAuthProviderConfiguredUnavailableError(credential.provider);
  }

  if (!OAUTH_PROVIDER_IDS.has(credential.provider)) {
    return null;
  }
  const result = await getOAuthApiKey(credential.provider, {
    [credential.provider]: credential,
  });
  return result?.newCredentials ?? null;
}

export async function buildOAuthApiKey(
  credential: OAuthCredential,
  cfg?: OpenClawConfig,
): Promise<string> {
  const formatted = await formatProviderAuthProfileApiKeyWithPlugin({
    provider: credential.provider,
    config: cfg,
    context: credential,
  });
  return typeof formatted === "string" && formatted.length > 0 ? formatted : credential.access;
}

export async function canRefreshOAuthCredential(
  provider: string,
  cfg?: OpenClawConfig,
  profile?: Pick<OAuthCredential, "tokenEndpoint">,
): Promise<boolean> {
  const capability = await resolveProviderOAuthRefreshCapabilityWithPlugin({
    provider,
    config: cfg,
    profile,
  });
  if (capability.status === "available") {
    return true;
  }
  if (capability.status === "profile-ineligible") {
    return false;
  }
  if (capability.status === "configured-unavailable") {
    throw new OAuthProviderConfiguredUnavailableError(provider);
  }
  return OAUTH_PROVIDER_IDS.has(provider);
}
