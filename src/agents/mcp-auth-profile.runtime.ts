import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveApiKeyForProfile } from "./auth-profiles/oauth.js";
import { loadAuthProfileStoreForRuntimeAsync } from "./auth-profiles/store-runtime.js";

type ResolveMcpAuthProfileBearerTokenParams = {
  serverName: string;
  profileId: string;
  cfg?: OpenClawConfig;
  agentDir?: string;
  signal?: AbortSignal;
  readOnly?: boolean;
};

export function resolveMcpAuthProfileBearerToken(
  params: ResolveMcpAuthProfileBearerTokenParams & { readOnly: true },
): Promise<string | undefined>;
export function resolveMcpAuthProfileBearerToken(
  params: ResolveMcpAuthProfileBearerTokenParams,
): Promise<string>;
export async function resolveMcpAuthProfileBearerToken(
  params: ResolveMcpAuthProfileBearerTokenParams,
): Promise<string | undefined> {
  const store = await loadAuthProfileStoreForRuntimeAsync(params.agentDir, {
    config: params.cfg,
    externalCliProfileIds: [params.profileId],
    readOnly: true,
    allowKeychainPrompt: false,
  });
  const credential = store.profiles[params.profileId];
  if (!credential) {
    if (params.readOnly) {
      return undefined;
    }
    throw new Error(
      `MCP server "${params.serverName}" references auth profile "${params.profileId}", but that profile was not found.`,
    );
  }
  if (credential.type !== "oauth") {
    if (params.readOnly) {
      return undefined;
    }
    throw new Error(
      `MCP server "${params.serverName}" references auth profile "${params.profileId}", but ${credential.type} profiles are not refreshable. Use a refresh-capable OAuth profile.`,
    );
  }
  const resolved = await resolveApiKeyForProfile({
    cfg: params.cfg,
    store,
    profileId: params.profileId,
    agentDir: params.agentDir,
    signal: params.signal,
    ...(params.readOnly ? { allowRefresh: false } : {}),
  });
  if (!resolved || resolved.profileType !== "oauth" || !resolved.apiKey) {
    if (params.readOnly) {
      return undefined;
    }
    throw new Error(
      `MCP server "${params.serverName}" could not resolve refreshable OAuth auth profile "${params.profileId}". Re-authenticate the profile and retry.`,
    );
  }
  if (
    !resolved.credential ||
    resolved.credential.type !== "oauth" ||
    typeof resolved.credential.access !== "string" ||
    resolved.credential.access.trim().length === 0
  ) {
    if (params.readOnly) {
      return undefined;
    }
    throw new Error(
      `MCP server "${params.serverName}" resolved OAuth auth profile "${params.profileId}", but no raw access token was available for bearer projection.`,
    );
  }
  return resolved.credential.access;
}
