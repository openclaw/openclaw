import { findNormalizedProviderValue } from "@openclaw/model-catalog-core/provider-id";
import { normalizeNullableString } from "@openclaw/normalization-core/string-coerce";
import { tryResolveAmbientOwnerAgentId } from "../agents/agent-scope-config.js";
import {
  collectProviderApiKeysForExecution,
  executeWithApiKeyRotation,
} from "../agents/api-key-rotation.js";
import { CUSTOM_LOCAL_AUTH_MARKER } from "../agents/model-auth-markers.js";
import {
  mergeModelProviderRequestOverrides,
  mergeProviderRequestHeaders,
  sanitizeConfiguredModelProviderRequest,
  sanitizeConfiguredProviderRequest,
} from "../agents/provider-request-config.js";
import type { OpenClawConfig } from "../config/types.js";
import type { ConfiguredProviderRequest } from "../config/types.provider-request.js";
import { parseSecretRef, type SecretInput } from "../config/types.secrets.js";
import type {
  MediaUnderstandingConfig,
  MediaUnderstandingModelConfig,
} from "../config/types.tools.js";
import { resolveExecutablePath } from "../infra/executable-path.js";
import {
  providerOperationRetryConfig,
  resolveTransientProviderRetryOptions,
} from "../provider-runtime/operation-retry.js";
import { assertSecretOwnerAvailable } from "../secrets/runtime-degraded-state.js";
import { assertRuntimeMediaRequestSecretOwnerAvailable } from "../secrets/runtime-media-secret-owner.js";
import { createLazyRuntimeModule } from "../shared/lazy-runtime.js";
import { resolveOpenAiAudioAuthModelApi } from "./openai-audio-api.js";
import { getMediaUnderstandingProvider, normalizeMediaProviderId } from "./provider-registry.js";
import type { MediaUnderstandingProvider } from "./provider-types.js";
import { resolveCliModelEntry } from "./resolve.js";
import type { AudioTranscriptionRequest, MediaUnderstandingCapability } from "./types.js";

type ProviderRegistry = Map<string, MediaUnderstandingProvider>;

export type ResolveModelBearerToken = (
  token: SecretInput,
  index: number,
) => Promise<SecretInput | { localToken: string }>;

export async function resolveAudioModelBearerEntry(
  entry: MediaUnderstandingModelConfig,
  index: number | undefined,
  resolveToken?: ResolveModelBearerToken,
) {
  const auth = entry.request?.auth;
  if (auth?.mode !== "authorization-bearer" || index === undefined || !resolveToken) {
    return { requestEntry: entry, authEntry: entry };
  }
  const resolved = await resolveToken(auth.token, index);
  const local = typeof resolved === "object" && "localToken" in resolved;
  const requestEntry = {
    ...entry,
    request: { ...entry.request, auth: { ...auth, token: local ? resolved.localToken : resolved } },
  };
  return { requestEntry, authEntry: local ? requestEntry : entry };
}

export function resolveMediaRequestHeaders(
  auth: ConfiguredProviderRequest["auth"],
  ...headerSets: Array<ConfiguredProviderRequest["headers"]>
) {
  const headers = mergeProviderRequestHeaders(...headerSets);
  if (!auth || auth.mode === "provider-default") {
    return headers;
  }
  const authHeaders = new Set(["authorization"]);
  if (auth.mode === "header") {
    authHeaders.add(auth.headerName.trim().toLowerCase());
  }
  return Object.fromEntries(
    Object.entries(headers ?? {}).filter(([name]) => !authHeaders.has(name.toLowerCase())),
  );
}

type ProviderRequestContextParams = {
  cfg: OpenClawConfig;
  entry: MediaUnderstandingModelConfig;
  config?: MediaUnderstandingConfig;
  providerId: string;
};

function resolveProviderRequestBaseUrl(params: ProviderRequestContextParams): string | undefined {
  return (
    params.entry.baseUrl ??
    params.config?.baseUrl ??
    findNormalizedProviderValue(params.cfg.models?.providers, params.providerId)?.baseUrl
  );
}

export function resolveProviderRequestContext(params: ProviderRequestContextParams) {
  const providerConfig = findNormalizedProviderValue(
    params.cfg.models?.providers,
    params.providerId,
  );
  const baseUrl = resolveProviderRequestBaseUrl(params);
  const mergedHeaders: Record<string, string> = {};
  for (const headers of [providerConfig?.headers, params.config?.headers, params.entry.headers]) {
    for (const [key, value] of Object.entries(headers ?? {})) {
      if (typeof value === "string") {
        mergedHeaders[key] = value;
      }
    }
  }
  const headers = Object.keys(mergedHeaders).length > 0 ? mergedHeaders : undefined;
  const effectiveAuth = params.entry.request?.auth ?? params.config?.request?.auth;
  const modelRequest = sanitizeConfiguredProviderRequest({
    ...params.entry.request,
    headers: undefined,
  });
  const request = mergeModelProviderRequestOverrides(
    sanitizeConfiguredModelProviderRequest(providerConfig?.request),
    sanitizeConfiguredProviderRequest({
      ...params.config?.request,
      headers: resolveMediaRequestHeaders(
        effectiveAuth,
        params.config?.request?.headers,
        params.entry.request?.headers,
      ),
      auth: modelRequest?.auth ?? params.config?.request?.auth,
    }),
    modelRequest,
  );
  return { baseUrl, headers, request };
}

const loadModelAuth = createLazyRuntimeModule(async () => {
  const modelAuth = await import("../agents/model-auth.js");
  return {
    hasAvailableAuthForProvider: modelAuth.hasAvailableAuthForProvider,
    isProviderAuthError: modelAuth.isProviderAuthError,
    requireApiKey: modelAuth.requireApiKey,
    resolveApiKeyForProviderCore: modelAuth.resolveApiKeyForProviderCore,
  };
});

export type ResolveAudioAuthDir = (
  provider: string,
  profile?: string,
) => Promise<string | undefined>;

export function createAudioAuthDirResolver(
  cfg: OpenClawConfig,
  agentDir: string,
): ResolveAudioAuthDir | undefined {
  if (
    cfg.agents?.defaults?.authInheritance?.agentId?.trim() ||
    !tryResolveAmbientOwnerAgentId(cfg)
  ) {
    return undefined;
  }
  return async (provider, profile) => {
    const { resolveAuthProfileEligibility, resolveAuthProfileOrder } =
      await import("../agents/auth-profiles/order.js");
    const { isAuthModeAllowedForModel } = await import("../agents/model-auth-policy.js");
    const { profileTypeToAuthMode } = await import("../agents/model-auth-provider-config.js");
    const { resolveScopedAuthProfileStoreAsync } = await import("../agents/model-auth-provider.js");
    const store = await resolveScopedAuthProfileStoreAsync({ provider, cfg, agentDir });
    const lookup = { cfg, store, provider, includePendingOAuthRefresh: true };
    const eligible = profile
      ? resolveAuthProfileEligibility({ ...lookup, profileId: profile }).eligible
        ? [profile]
        : []
      : resolveAuthProfileOrder(lookup);
    const modelApi = resolveOpenAiAudioAuthModelApi({ capability: "audio", providerId: provider });
    const usable = eligible.some((id) => {
      const login = store.profiles[id];
      const authFlow = login?.type === "oauth" ? login.authFlow : undefined;
      const mode = login && profileTypeToAuthMode(login.type);
      return isAuthModeAllowedForModel({ provider, modelApi, mode, authFlow });
    });
    return usable ? agentDir : undefined;
  };
}

export async function hasProviderAuthAvailable(params: {
  capability: MediaUnderstandingCapability;
  provider: string;
  cfg?: OpenClawConfig;
  agentDir?: string;
  workspaceDir?: string;
}): Promise<boolean> {
  if (
    normalizeNullableString(
      findNormalizedProviderValue(params.cfg?.models?.providers, params.provider)?.apiKey,
    )
  ) {
    return true;
  }
  const { hasAvailableAuthForProvider } = await loadModelAuth();
  return await hasAvailableAuthForProvider({
    ...params,
    modelApi: resolveOpenAiAudioAuthModelApi({
      capability: params.capability,
      providerId: params.provider,
    }),
  });
}

export type MediaExecutionContext = {
  signal: AbortSignal;
  assertCurrent: () => void;
};

export function assertMediaExecutionCurrent(execution?: MediaExecutionContext): void {
  execution?.signal.throwIfAborted();
  execution?.assertCurrent();
}

type ProviderExecutionAuth =
  | {
      kind: "api-key";
      apiKeys: string[];
      source?: string;
    }
  | {
      kind: "none";
      source: string;
    };

export function executeProviderRequest<T>(
  provider: string,
  auth: ProviderExecutionAuth,
  execute: (auth: Pick<AudioTranscriptionRequest, "apiKey" | "auth">) => Promise<T>,
  execution?: MediaExecutionContext,
): Promise<T> {
  const invoke = (requestAuth: Pick<AudioTranscriptionRequest, "apiKey" | "auth">) => {
    assertMediaExecutionCurrent(execution);
    return execute(requestAuth);
  };
  const retry = resolveTransientProviderRetryOptions(providerOperationRetryConfig("read"));
  return auth.kind === "api-key"
    ? executeWithApiKeyRotation({
        provider,
        apiKeys: auth.apiKeys,
        transientRetry: retry && { ...retry, signal: execution?.signal },
        execute: (apiKey) =>
          invoke({
            apiKey,
            auth: { kind: "api-key", apiKey, source: auth.source },
          }),
      })
    : invoke({
        apiKey: CUSTOM_LOCAL_AUTH_MARKER,
        auth: { kind: "none", source: auth.source ?? `provider:${provider}` },
      });
}

export async function isMediaModelEntryAvailable(params: {
  configuredModelIndex?: number;
  resolveModelBearerToken?: ResolveModelBearerToken;
  capability: MediaUnderstandingCapability;
  cfg: OpenClawConfig;
  agentDir?: string;
  workspaceDir?: string;
  entry: MediaUnderstandingModelConfig;
  secretOwnerId?: string;
  providerRegistry: ProviderRegistry;
}): Promise<boolean> {
  const { capability, entry } = params;
  if ((entry.type ?? (entry.command ? "cli" : "provider")) === "cli") {
    const cli = resolveCliModelEntry(entry);
    return cli.ok && Boolean(resolveExecutablePath(cli.value.command));
  }
  const providerId = normalizeMediaProviderId(entry.provider ?? "");
  const provider = getMediaUnderstandingProvider(providerId, params.providerRegistry);
  const executes =
    capability === "audio"
      ? provider?.transcribeAudio || provider?.transcribeAudioWithContext
      : capability === "video"
        ? provider?.describeVideo
        : provider?.describeImage || provider?.describeImages;
  if (!provider || !executes) {
    return false;
  }
  try {
    assertRuntimeMediaRequestSecretOwnerAvailable({ capability, entry });
    if (params.secretOwnerId) {
      assertSecretOwnerAvailable("capability", params.secretOwnerId);
    }
    if (capability === "audio" && provider.isAudioConfigured) {
      return await provider.isAudioConfigured({
        cfg: params.cfg,
        agentDir: params.agentDir,
        workspaceDir: params.workspaceDir,
        profile: entry.profile,
        preferredProfile: entry.preferredProfile,
        model: entry.model,
        ...resolveProviderRequestContext({
          ...params,
          providerId,
          config: params.cfg.tools?.media?.audio,
        }),
      });
    }
    if (!(capability === "audio" && provider.transcribeAudioWithContext)) {
      await resolveProviderExecutionAuth({ ...params, providerId, provider });
    }
    return true;
  } catch {
    return false;
  }
}

export async function resolveProviderExecutionAuth(params: {
  configuredModelIndex?: number;
  resolveModelBearerToken?: ResolveModelBearerToken;
  capability: MediaUnderstandingCapability;
  cfg: OpenClawConfig;
  entry: MediaUnderstandingModelConfig;
  agentDir?: string;
  workspaceDir?: string;
  providerId: string;
  provider?: MediaUnderstandingProvider;
}): Promise<ProviderExecutionAuth> {
  const apiKeyAuth = (apiKey: string, source?: string): ProviderExecutionAuth => ({
    kind: "api-key",
    apiKeys: params.entry.profile
      ? [apiKey]
      : collectProviderApiKeysForExecution({
          provider: params.providerId,
          primaryApiKey: apiKey,
        }),
    source,
  });
  const providerConfig = findNormalizedProviderValue(
    params.cfg.models?.providers,
    params.providerId,
  );
  const literalApiKey = normalizeNullableString(
    params.cfg.models?.providers?.[params.providerId]?.apiKey,
  );
  if (literalApiKey && !params.entry.profile) {
    return apiKeyAuth(literalApiKey, `models.providers.${params.providerId}.apiKey`);
  }
  const { isProviderAuthError, requireApiKey, resolveApiKeyForProviderCore } =
    await loadModelAuth();
  try {
    const auth = await resolveApiKeyForProviderCore({
      provider: params.providerId,
      capability: params.capability,
      cfg: params.cfg,
      profileId: params.entry.profile,
      preferredProfile: params.entry.preferredProfile,
      agentDir: params.agentDir,
      workspaceDir: params.workspaceDir,
      modelApi: resolveOpenAiAudioAuthModelApi({
        capability: params.capability,
        providerId: params.providerId,
      }),
    });
    return apiKeyAuth(requireApiKey(auth, params.providerId), auth.source);
  } catch (err) {
    if (
      !isProviderAuthError(err, "missing-provider-auth") &&
      !isProviderAuthError(err, "missing-api-key")
    ) {
      throw err;
    }
    if (
      params.providerId === "deepgram" &&
      params.capability === "audio" &&
      !params.entry.profile &&
      params.entry.baseUrl?.trim() &&
      params.entry.request?.auth?.mode === "authorization-bearer"
    ) {
      const { authEntry } = await resolveAudioModelBearerEntry(
        params.entry,
        params.configuredModelIndex,
        params.resolveModelBearerToken,
      );
      const auth = authEntry.request?.auth;
      const bearer =
        auth?.mode === "authorization-bearer" ? normalizeNullableString(auth.token) : null;
      if (bearer && !parseSecretRef(bearer)) {
        const { headers } = resolveProviderRequestContext({
          ...params,
          entry: authEntry,
          config: params.cfg.tools?.media?.audio,
        });
        const authorization = new Headers(mergeProviderRequestHeaders(headers)).get(
          "authorization",
        );
        if (authorization === null || /^Bearer +(.+)$/i.exec(authorization)?.[1] === bearer) {
          return { kind: "none", source: "request.auth" };
        }
      }
    }
    const baseUrl = params.provider?.resolveAuth
      ? resolveProviderRequestBaseUrl({
          cfg: params.cfg,
          entry: params.entry,
          config: params.cfg.tools?.media?.[params.capability],
          providerId: params.providerId,
        })
      : undefined;
    const effectiveProviderConfig =
      baseUrl && baseUrl !== providerConfig?.baseUrl
        ? { models: [], ...providerConfig, baseUrl }
        : providerConfig;
    const context = {
      config: params.cfg,
      provider: params.providerId,
      providerConfig: effectiveProviderConfig,
    };
    const providerAuth = params.provider?.resolveAuth?.(context);
    if (providerAuth?.kind === "none") {
      return providerAuth;
    }
    const keyAuth = providerAuth ?? params.provider?.resolveSyntheticAuth?.(context);
    const apiKey = keyAuth?.apiKey.trim();
    if (apiKey) {
      return apiKeyAuth(apiKey, keyAuth?.source);
    }
    throw err;
  }
}
