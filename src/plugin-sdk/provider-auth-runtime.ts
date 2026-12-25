import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { extractErrorCode } from "@openclaw/normalization-core/error-coercion";
import { resolveTimerTimeoutMs } from "@openclaw/normalization-core/number-coercion";
import {
  ensureAuthProfileStore,
  ensureAuthProfileStoreAsync,
} from "../agents/auth-profiles/store-runtime.js";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import type { OpenClawConfig } from "../config/config.js";
import {
  startOAuthLoopbackCallbackServer,
  waitForOAuthRedirect,
  type OAuthLoopbackCallbackServer,
} from "../infra/oauth-loopback-callback.js";
import {
  ProviderAuthFailure,
  providerAuthFailureFromOAuthError,
  type ProviderAuthFailureReason,
} from "../plugins/provider-auth-failure.js";
import { warnPluginSdkDeprecation } from "../plugins/sdk-deprecation.js";
import { renderOAuthPage } from "../shared/oauth-page.js";
import { parseOAuthAuthorizationInput } from "./provider-oauth-runtime.js";

export { resolveEnvApiKey } from "../agents/model-auth-env.js";
export { resolveAutomaticAuthProfileId } from "../agents/auth-profiles/quota-reserve-refresh.js";
export { withPersonalAuthProfileStore } from "../agents/auth-profiles/personal-store.js";
export { withAuthProfileStoreAtEffect } from "../agents/auth-profiles/store-runtime.js";
export { isUserModelAuthProfileId } from "../state/user-model-account-id.js";
export { removeProviderAuthProfilesWithLock } from "../agents/auth-profiles/profiles.js";
export { removeAuthProfileConfig } from "../plugins/provider-auth-helpers.js";
export {
  collectProviderApiKeysForExecution,
  executeWithApiKeyRotation,
} from "../agents/api-key-rotation.js";
export { NON_ENV_SECRETREF_MARKER } from "../secrets/provider-credential-values.js";
export {
  isProviderAuthError,
  requireApiKey,
  resolveAwsSdkEnvVarName,
  type ResolvedProviderAuth,
} from "../agents/model-auth-runtime-shared.js";
export type { ProviderPreparedRuntimeAuth } from "../plugins/types.js";
export type { ResolvedProviderRuntimeAuth } from "../plugins/runtime/model-auth-types.js";

export type OAuthCallbackResult = {
  code: string;
  state: string;
};

export async function startProviderOAuthLoopbackCallbackServer(
  params: Parameters<typeof startOAuthLoopbackCallbackServer>[0],
): Promise<OAuthLoopbackCallbackServer> {
  return await startOAuthLoopbackCallbackServer(params);
}

export { waitForOAuthRedirect };

export type ProviderAuthProfileMetadata = {
  profileId?: string;
  accountId?: string;
};

/** @deprecated Use resolveProviderAuthProfileMetadataAsync. Final compatibility day: 2026-12-31. Removal in the first January 2027 stable release. */
export function resolveProviderAuthProfileMetadata(params: {
  provider: string;
  cfg?: OpenClawConfig;
  profileId?: string;
  agentDir?: string;
}): ProviderAuthProfileMetadata {
  warnPluginSdkDeprecation({
    family: "auth-profiles",
    method: "resolveProviderAuthProfileMetadata",
    replacement: "resolveProviderAuthProfileMetadataAsync",
  });
  const store = ensureAuthProfileStore(params.agentDir, {
    config: params.cfg,
    readOnly: true,
  });
  return selectProviderAuthProfileMetadata(params, store);
}

export async function resolveProviderAuthProfileMetadataAsync(
  params: Parameters<typeof resolveProviderAuthProfileMetadata>[0],
): Promise<ProviderAuthProfileMetadata> {
  const store = await ensureAuthProfileStoreAsync(params.agentDir, {
    config: params.cfg,
    readOnly: true,
  });
  return selectProviderAuthProfileMetadata(params, store);
}

function selectProviderAuthProfileMetadata(
  params: Parameters<typeof resolveProviderAuthProfileMetadata>[0],
  store: AuthProfileStore,
): ProviderAuthProfileMetadata {
  const normalizedProvider = normalizeProviderId(params.provider);
  const entry = params.profileId
    ? ([params.profileId, store.profiles[params.profileId]] as const)
    : Object.entries(store.profiles).find(
        ([, profile]) => normalizeProviderId(profile.provider) === normalizedProvider,
      );
  const [profileId, profile] = entry ?? [];
  if (!profile) {
    return {};
  }
  return {
    profileId,
    ...(profile.type === "oauth" && profile.accountId ? { accountId: profile.accountId } : {}),
  };
}

export function buildOAuthCallbackOriginResolver(
  allowedHosts: readonly string[] | undefined,
): (originHeader: string | string[] | undefined) => string | undefined {
  if (!allowedHosts || allowedHosts.length === 0) {
    return () => undefined;
  }
  const normalized = new Set(
    allowedHosts.map((host) => host.trim().toLowerCase()).filter((host) => host.length > 0),
  );
  if (normalized.size === 0) {
    return () => undefined;
  }
  return (originHeader) => {
    const value = Array.isArray(originHeader) ? originHeader[0] : originHeader;
    if (!value) {
      return undefined;
    }
    const parsed = URL.parse(value);
    return parsed?.protocol === "https:" && normalized.has(parsed.host.toLowerCase())
      ? parsed.origin
      : undefined;
  };
}

/**
 * @deprecated Use `generateOAuthState` from `openclaw/plugin-sdk/provider-oauth-runtime`.
 * Kept because published ClawHub plugins import it here (4 at 2026-11-21); the state is opaque.
 */
export { generateOAuthState } from "./provider-oauth-runtime.js";

/**
 * @deprecated Use `parseOAuthAuthorizationInput` from `openclaw/plugin-sdk/provider-oauth-runtime`.
 * Kept because published ClawHub plugins import it here (5 at 2026-11-21). Same rules as the one
 * paste parser, plus the old requirement that a state is present.
 */
export function parseOAuthCallbackInput(
  input: string,
  messages: { missingState?: string; invalidInput?: string } = {},
): OAuthCallbackResult | { error: string } {
  if (!URL.parse(input.trim())) {
    return { error: messages.invalidInput ?? "Paste the full redirect URL, not just the code." };
  }
  try {
    const { code, state } = parseOAuthAuthorizationInput(input, {});
    return state
      ? { code, state }
      : { error: messages.missingState ?? "Missing 'state' parameter in URL" };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

export async function waitForLocalOAuthCallback(params: {
  expectedState: string;
  timeoutMs: number;
  port: number;
  callbackPath: string;
  redirectUri: string;
  successTitle: string;
  progressMessage?: string;
  hostname?: string;
  onProgress?: (message: string, reason?: ProviderAuthFailureReason) => void;
  signal?: AbortSignal;
  corsOriginAllowlist?: readonly string[];
  paste?: (signal: AbortSignal) => Promise<string>;
}): Promise<OAuthCallbackResult> {
  const timeoutMs = resolveTimerTimeoutMs(params.timeoutMs, 1);
  const callbackUrl = new URL(params.redirectUri);
  callbackUrl.port = String(params.port);
  callbackUrl.pathname = params.callbackPath;
  const resolveOAuthCallbackOrigin = buildOAuthCallbackOriginResolver(params.corsOriginAllowlist);
  const hasCorsOriginAllowlist =
    params.corsOriginAllowlist?.some((host) => host.trim().length > 0) ?? false;
  let callback: OAuthLoopbackCallbackServer | undefined;
  let portBusy = false;
  try {
    callback = await startOAuthLoopbackCallbackServer({
      redirectUrl: callbackUrl,
      expectedState: params.expectedState,
      timeoutMs,
      ...(params.hostname ? { bindHostname: params.hostname } : {}),
      ...(params.signal ? { signal: params.signal } : {}),
      ...(params.onProgress
        ? {
            onRefusal: (error) => {
              const failure = providerAuthFailureFromOAuthError(error);
              params.onProgress?.(failure.message, failure.reason);
            },
          }
        : {}),
      resolveCorsOrigin: hasCorsOriginAllowlist
        ? resolveOAuthCallbackOrigin
        : (originHeader) => {
            const value = Array.isArray(originHeader) ? originHeader[0] : originHeader;
            return value && isHttpOrigin(value) ? value : undefined;
          },
      renderSuccess: () => ({
        body: renderOAuthPage({
          title: params.successTitle,
          heading: params.successTitle,
          message: "You can close this window and return to OpenClaw.",
        }),
        contentType: "text/html; charset=utf-8",
      }),
    });
  } catch (error) {
    if (!params.paste || params.signal?.aborted) {
      throw error;
    }
    portBusy = extractErrorCode(error) === "EADDRINUSE";
  }
  try {
    if (callback) {
      params.onProgress?.(
        params.progressMessage ?? `Waiting for OAuth callback on ${params.redirectUri}...`,
      );
    }
    const answer = waitForOAuthRedirect({
      server: callback,
      paste: params.paste,
      expectedState: params.expectedState,
      ...(params.signal ? { signal: params.signal } : {}),
    });
    if (portBusy) {
      const failure = new ProviderAuthFailure("callback_port_busy");
      params.onProgress?.(failure.message, failure.reason);
    }
    const result = await answer;
    if (result.type === "oauth_error") {
      throw providerAuthFailureFromOAuthError(result.error);
    }
    return { code: result.code, state: result.state };
  } finally {
    await callback?.close();
  }
}

function isHttpOrigin(value: string): boolean {
  const url = URL.parse(value);
  return (url?.protocol === "http:" || url?.protocol === "https:") && url.origin === value;
}

type ResolveApiKeyForProvider =
  typeof import("../agents/model-auth-provider.js").resolveApiKeyForProviderCore;
type GetRuntimeAuthForModel =
  typeof import("../plugins/runtime/runtime-model-auth.runtime.js").getRuntimeAuthForModelCore;

export async function resolveApiKeyForProvider(
  params: Parameters<ResolveApiKeyForProvider>[0],
): Promise<Awaited<ReturnType<ResolveApiKeyForProvider>>> {
  params.signal?.throwIfAborted();
  const { resolveApiKeyForProviderCore } = await import("../agents/model-auth-provider.js");
  params.signal?.throwIfAborted();
  return resolveApiKeyForProviderCore(params);
}

export async function getRuntimeAuthForModel(
  params: Parameters<GetRuntimeAuthForModel>[0],
): Promise<Awaited<ReturnType<GetRuntimeAuthForModel>>> {
  const { getRuntimeAuthForModelCore: getRuntimeAuthForModelLocal } =
    await import("../plugins/runtime/runtime-model-auth.runtime.js");
  return getRuntimeAuthForModelLocal(params);
}
