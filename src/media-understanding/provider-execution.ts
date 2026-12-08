// Media provider credentials, availability, and per-attempt execution authority.
import { findNormalizedProviderValue } from "@openclaw/model-catalog-core/provider-id";
import { normalizeNullableString } from "@openclaw/normalization-core/string-coerce";
import {
  collectProviderApiKeysForExecution,
  executeWithApiKeyRotation,
} from "../agents/api-key-rotation.js";
import { CUSTOM_LOCAL_AUTH_MARKER } from "../agents/model-auth-markers.js";
import {
  mergeModelProviderRequestOverrides,
  sanitizeConfiguredModelProviderRequest,
  sanitizeConfiguredProviderRequest,
} from "../agents/provider-request-config.js";
import type { OpenClawConfig } from "../config/types.js";
import type { SecretInput } from "../config/types.secrets.js";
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

export type ResolveAudioBearerToken = (
  token: SecretInput,
  modelIndex?: number,
) => Promise<SecretInput>;

function assertMediaBearerOrigin(sourceBaseUrl: string | undefined, baseUrl: string | undefined) {
  const source = URL.parse(sourceBaseUrl ?? "");
  const target = URL.parse(baseUrl ?? "");
  if (
    !source ||
    !target ||
    !["http:", "https:", "ws:", "wss:"].includes(source.protocol) ||
    source.protocol !== target.protocol ||
    source.origin !== target.origin
  ) {
    throw new Error("Set baseUrl and request.auth together for this media endpoint.");
  }
}

export async function resolveProviderRequestContext(params: {
  cfg: OpenClawConfig;
  entry: MediaUnderstandingModelConfig;
  config?: MediaUnderstandingConfig;
  providerId: string;
  configuredModelIndex?: number;
  resolveAudioBearerToken?: ResolveAudioBearerToken;
}) {
  const providerConfig = findNormalizedProviderValue(
    params.cfg.models?.providers,
    params.providerId,
  );
  const baseUrl = params.entry.baseUrl ?? params.config?.baseUrl ?? providerConfig?.baseUrl;
  const scopes = [providerConfig, params.config, params.entry];
  const mergedHeaders: Record<string, string> = {};
  let callerAuthorization: { value: string; owner: (typeof scopes)[number] } | undefined;
  for (const scope of scopes) {
    for (const [key, value] of Object.entries(scope?.headers ?? {})) {
      // Literal marker-shaped headers are valid here; discovery sanitizes its own headers.
      if (typeof value !== "string") {
        continue;
      }
      if (key.trim().toLowerCase() === "authorization") {
        callerAuthorization = { value, owner: scope };
        mergedHeaders.Authorization = value;
      } else {
        mergedHeaders[key] = value;
      }
    }
  }
  const authOwner = scopes.findLast((scope) => scope?.request?.auth);
  let auth = authOwner?.request?.auth;
  if (callerAuthorization) {
    // Caller Authorization wins at the adapter. Never resolve a shadowed bearer.
    const token = /^Bearer +(.+)$/i.exec(callerAuthorization.value.trim())?.[1];
    if (token && callerAuthorization.owner !== params.entry) {
      assertMediaBearerOrigin(callerAuthorization.owner?.baseUrl, baseUrl);
    }
    if (auth?.mode === "authorization-bearer") {
      auth = token ? { mode: "authorization-bearer", token } : undefined;
    }
  } else if (auth?.mode === "authorization-bearer") {
    if (authOwner !== params.entry) {
      assertMediaBearerOrigin(authOwner?.baseUrl, baseUrl);
    }
    if (params.resolveAudioBearerToken) {
      const modelIndex = authOwner === params.entry ? params.configuredModelIndex : undefined;
      auth = { ...auth, token: await params.resolveAudioBearerToken(auth.token, modelIndex) };
    }
  }
  const headers = Object.keys(mergedHeaders).length > 0 ? mergedHeaders : undefined;
  const request = mergeModelProviderRequestOverrides(
    sanitizeConfiguredModelProviderRequest({ ...providerConfig?.request, auth: undefined }),
    sanitizeConfiguredProviderRequest({ ...params.config?.request, auth: undefined }),
    sanitizeConfiguredProviderRequest({ ...params.entry.request, auth }),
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

export async function hasProviderAuthAvailable(params: {
  capability: MediaUnderstandingCapability;
  provider: string;
  cfg: OpenClawConfig;
  providerRegistry: ProviderRegistry;
  resolveAudioBearerToken?: ResolveAudioBearerToken;
  agentDir?: string;
  workspaceDir?: string;
}): Promise<boolean> {
  if (params.capability === "audio" && params.provider === "deepgram") {
    return isMediaModelEntryAvailable({ ...params, entry: { provider: params.provider } });
  }
  // Literal config keys are cheap to detect; defer loading model-auth until
  // profile/env discovery is actually needed.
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

/** Availability uses the same hooks, secrets, and credential owner as execution. */
export async function isMediaModelEntryAvailable(params: {
  capability: MediaUnderstandingCapability;
  cfg: OpenClawConfig;
  agentDir?: string;
  workspaceDir?: string;
  entry: MediaUnderstandingModelConfig;
  secretOwnerId?: string;
  configuredModelIndex?: number;
  resolveAudioBearerToken?: ResolveAudioBearerToken;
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
    const transport =
      capability === "image"
        ? undefined
        : await resolveProviderRequestContext({
            ...params,
            providerId,
            config: params.cfg.tools?.media?.[capability],
          });
    if (capability === "audio" && provider.isAudioConfigured) {
      return await provider.isAudioConfigured({
        cfg: params.cfg,
        agentDir: params.agentDir,
        workspaceDir: params.workspaceDir,
        profile: entry.profile,
        preferredProfile: entry.preferredProfile,
        model: entry.model,
        ...transport,
      });
    }
    if (!(capability === "audio" && provider.transcribeAudioWithContext)) {
      await resolveProviderExecutionAuth({ ...params, providerId, provider, transport });
    }
    return true;
  } catch {
    return false;
  }
}

export async function resolveProviderExecutionAuth(params: {
  capability: MediaUnderstandingCapability;
  cfg: OpenClawConfig;
  entry: MediaUnderstandingModelConfig;
  agentDir?: string;
  workspaceDir?: string;
  providerId: string;
  provider?: MediaUnderstandingProvider;
  transport?: Awaited<ReturnType<typeof resolveProviderRequestContext>>;
}): Promise<ProviderExecutionAuth> {
  const apiKeyAuth = (apiKey: string, source?: string): ProviderExecutionAuth => ({
    kind: "api-key",
    apiKeys: collectProviderApiKeysForExecution({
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
      params.capability === "audio" &&
      params.providerId === "deepgram" &&
      !params.entry.profile &&
      params.transport?.request?.auth?.mode === "authorization-bearer"
    ) {
      // The adapter handles the bearer and any higher-priority caller Authorization header.
      return { kind: "none", source: "request.auth" };
    }
    const context = {
      config: params.cfg,
      provider: params.providerId,
      providerConfig,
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
