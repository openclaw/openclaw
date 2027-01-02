import type { ProviderModelRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import {
  clampPositiveTimerTimeoutMs,
  MAX_TIMER_TIMEOUT_MS,
  resolveTimerTimeoutMs,
} from "@openclaw/normalization-core/number-coercion";
import { err, ok, type Result } from "@openclaw/normalization-core/result";
import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { normalizeMediaExecutionProviderId } from "../../packages/media-understanding-common/src/provider-id.js";
import {
  mergeProviderRequestHeaders,
  normalizeBaseUrl,
  resolveConfiguredBearerToken,
  sanitizeConfiguredProviderRequest,
} from "../agents/provider-request-config.js";
import type { MsgContext } from "../auto-reply/templating.js";
import { normalizeChatType } from "../channels/chat-type.js";
import type { OpenClawConfig } from "../config/types.js";
import { assertSecretInputResolved } from "../config/types.secrets.js";
import type {
  MediaUnderstandingConfig,
  MediaUnderstandingModelConfig,
  MediaUnderstandingScopeConfig,
} from "../config/types.tools.js";
import { logVerbose, shouldLogVerbose } from "../globals.js";
import { toAgentRequestSessionKey } from "../routing/session-key.js";
import { runtimeMediaModelSecretOwnerId } from "../secrets/runtime-media-secret-owner.js";
import { DEFAULT_MEDIA_CONCURRENCY, MEDIA_CAPABILITY_DEFAULTS } from "./defaults.constants.js";
import {
  mediaModelMatchRank,
  preferredMediaModelRank,
  resolveConfiguredMediaEntryCapabilities,
  resolveEffectiveMediaEntryCapabilities,
} from "./entry-capabilities.js";
import type { MediaUnderstandingCapability } from "./types.js";

export type ResolvedMediaModelEntry = {
  entry: MediaUnderstandingModelConfig;
  configuredModelIndex?: number;
  secretOwnerId?: string;
};

class MediaCliModelUnavailableError extends Error {
  constructor(
    readonly reason: "cli-missing-command" | "cli-missing-attachment-arg",
    message: string,
  ) {
    super(`${reason}; ${message}`);
  }
}

export function resolveCliModelEntry(
  entry: MediaUnderstandingModelConfig,
): Result<{ command: string; args: string[] }, MediaCliModelUnavailableError> {
  const command = normalizeOptionalString(entry.command);
  if (!command) {
    return err(
      new MediaCliModelUnavailableError(
        "cli-missing-command",
        'Set command to the media executable and args to pass the attachment, for example ["{{AttachmentPath}}"].',
      ),
    );
  }
  const args = entry.args;
  if (!Array.isArray(args) || args.length === 0) {
    return err(
      new MediaCliModelUnavailableError(
        "cli-missing-attachment-arg",
        'Set args to pass the attachment, for example ["{{AttachmentPath}}"]. CLI stdin is not supplied.',
      ),
    );
  }
  return ok({ command, args });
}

const DEFAULT_MEDIA_RUNTIME_TIMEOUT_MS = 30_000;
const MIN_MEDIA_TIMEOUT_MS = 1000;

/**
 * True when nothing requests a separate video description. Skipping the description and giving the
 * newest video the budget first both depend on this, so they cannot disagree. An entry without
 * capabilities might describe videos and therefore counts as a request.
 */
export function usesDefaultVideoUnderstanding(
  cfg: OpenClawConfig | undefined,
  config: MediaUnderstandingConfig | undefined = cfg?.tools?.media?.video,
): boolean {
  return (
    !Object.values(config ?? {}).some((value) => value !== undefined) &&
    !(cfg?.tools?.media?.models ?? []).some(
      (entry) => resolveConfiguredMediaEntryCapabilities(entry)?.includes("video") ?? true,
    )
  );
}

export function resolveTimeoutMs(seconds: number | undefined, fallbackSeconds: number): number {
  const value = typeof seconds === "number" && Number.isFinite(seconds) ? seconds : fallbackSeconds;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return MIN_MEDIA_TIMEOUT_MS;
  }
  const timeoutMs = Math.floor(value * 1000);
  return resolveTimerTimeoutMs(
    Number.isFinite(timeoutMs) ? timeoutMs : MAX_TIMER_TIMEOUT_MS,
    MIN_MEDIA_TIMEOUT_MS,
    MIN_MEDIA_TIMEOUT_MS,
  );
}

export function resolveMediaRuntimeTimeoutMs(timeoutMs: number | undefined): number {
  return resolveTimerTimeoutMs(timeoutMs, DEFAULT_MEDIA_RUNTIME_TIMEOUT_MS);
}

type MediaEntryRunParams = {
  capability: MediaUnderstandingCapability;
  entry: MediaUnderstandingModelConfig;
  cfg: OpenClawConfig;
  config?: MediaUnderstandingConfig;
  request?: { timeoutMs?: number; prompt?: string };
};

export type ResolveImageModelRequest = (
  entry: MediaUnderstandingModelConfig,
  headerNames: string[],
  useBearer: boolean,
  useHeader?: boolean,
) => Promise<MediaUnderstandingModelConfig["request"]>;

export async function resolveImageRequestEndpoint(
  config: MediaUnderstandingConfig | undefined,
  entry: MediaUnderstandingModelConfig | undefined,
  resolveModelRequest?: ResolveImageModelRequest,
  authEntry?: MediaUnderstandingModelConfig,
) {
  const imageBaseUrl = normalizeBaseUrl(config?.baseUrl);
  const baseUrl = normalizeBaseUrl(entry?.baseUrl, imageBaseUrl);
  if (!baseUrl) {
    return undefined;
  }
  const image = baseUrl === imageBaseUrl ? config : undefined;
  const overriddenHeaders = new Set<string>();
  const resolveRequest = (
    owner: MediaUnderstandingModelConfig | undefined,
    inheritAuth: boolean,
  ) => {
    if (!owner?.request || !resolveModelRequest) {
      return owner?.request;
    }
    const useBearer = inheritAuth && owner.request.auth?.mode === "authorization-bearer";
    if (useBearer) {
      overriddenHeaders.add("authorization");
    }
    const headerNames = Object.keys(
      mergeProviderRequestHeaders(owner.request.headers) ?? {},
    ).filter((name) => !overriddenHeaders.has(name.toLowerCase()));
    return resolveModelRequest(owner, headerNames, useBearer);
  };
  const request = await resolveRequest(entry, true);
  const modelHeaders = mergeProviderRequestHeaders(entry?.headers, request?.headers);
  for (const name of Object.keys(modelHeaders ?? {})) {
    overriddenHeaders.add(name.toLowerCase());
  }
  const inheritAuth = !request?.auth && !overriddenHeaders.has("authorization");
  const imageRequest = await resolveRequest(image, inheritAuth);
  const auth = inheritAuth ? imageRequest?.auth : request?.auth;
  const selected = mergeProviderRequestHeaders(
    image?.headers,
    imageRequest?.headers,
    modelHeaders,
    auth?.mode === "authorization-bearer"
      ? { Authorization: `Bearer ${resolveConfiguredBearerToken(auth.token)}` }
      : undefined,
  );
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(selected ?? {})) {
    if (typeof value === "string") {
      headers[name] = value;
    } else {
      assertSecretInputResolved({ value, path: `request.headers.${name}` });
    }
  }
  const endpoint = { baseUrl, headers };
  const authOwner = authEntry?.request?.auth ? authEntry : entry?.request?.auth ? entry : image;
  const namedAuth = authOwner?.request?.auth;
  if (
    authOwner &&
    namedAuth?.mode === "header" &&
    !(
      authOwner === image &&
      Object.keys(modelHeaders ?? {}).some(
        (name) => name.toLowerCase() === namedAuth.headerName.trim().toLowerCase(),
      )
    )
  ) {
    Object.defineProperty(endpoint, Symbol.for("openclaw.ollamaImageRequestAuth"), {
      enumerable: true,
      value: async () => {
        const namedRequest = resolveModelRequest
          ? await resolveModelRequest(authOwner, [], false, true)
          : authOwner.request;
        const selectedAuth = sanitizeConfiguredProviderRequest({ auth: namedRequest?.auth })?.auth;
        return selectedAuth?.mode === "header" ? selectedAuth : undefined;
      },
    });
  }
  return endpoint;
}

function resolveMaxChars(params: MediaEntryRunParams): number | undefined {
  const { capability, entry, cfg } = params;
  return (
    entry.maxChars ??
    params.config?.maxChars ??
    cfg.tools?.media?.[capability]?.maxChars ??
    MEDIA_CAPABILITY_DEFAULTS[capability].maxChars
  );
}

export function resolveMaxBytes(params: MediaEntryRunParams): number {
  return (
    params.entry.maxBytes ??
    params.config?.maxBytes ??
    params.cfg.tools?.media?.[params.capability]?.maxBytes ??
    MEDIA_CAPABILITY_DEFAULTS[params.capability].maxBytes
  );
}

export function resolveEntryRunOptions(params: MediaEntryRunParams): {
  maxBytes: number;
  maxChars?: number;
  timeoutMs: number;
  prompt: string;
  hasExplicitPrompt: boolean;
} {
  const { capability, entry, cfg } = params;
  const maxBytes = resolveMaxBytes(params);
  const maxChars = resolveMaxChars(params);
  const timeoutMs =
    clampPositiveTimerTimeoutMs(params.request?.timeoutMs) ??
    resolveTimeoutMs(
      entry.timeoutSeconds ??
        params.config?.timeoutSeconds ??
        cfg.tools?.media?.[capability]?.timeoutSeconds,
      MEDIA_CAPABILITY_DEFAULTS[capability].timeoutSeconds,
    );
  const configuredPrompt = (
    entry.prompt ??
    params.config?.prompt ??
    cfg.tools?.media?.[capability]?.prompt
  )?.trim();
  const basePrompt = configuredPrompt || MEDIA_CAPABILITY_DEFAULTS[capability].prompt;
  return {
    maxBytes,
    maxChars,
    timeoutMs,
    // An explicit request supplies the complete prompt. Output trimming
    // still applies even when we omit the generated length hint.
    prompt:
      params.request?.prompt ??
      (maxChars && capability !== "audio"
        ? `${basePrompt} Respond in at most ${maxChars} characters.`
        : basePrompt),
    hasExplicitPrompt: params.request?.prompt !== undefined || Boolean(configuredPrompt),
  };
}

export function resolveScopeDecision(params: {
  scope?: MediaUnderstandingScopeConfig;
  ctx: MsgContext;
}): "allow" | "deny" {
  const scope = params.scope;
  if (!scope) {
    return "allow";
  }

  const channel = normalizeOptionalLowercaseString(params.ctx.Surface ?? params.ctx.Provider);
  const chatType = normalizeChatType(params.ctx.ChatType);
  const sessionKey = normalizeOptionalLowercaseString(params.ctx.SessionKey) ?? "";

  for (const rule of scope.rules ?? []) {
    const match = rule.match ?? {};
    const matchChannel = normalizeOptionalLowercaseString(match.channel);
    const matchChatType = normalizeChatType(match.chatType);
    const matchPrefix = normalizeOptionalLowercaseString(match.keyPrefix);
    const matchRawPrefix = normalizeOptionalLowercaseString(match.rawKeyPrefix);

    if (matchChannel && matchChannel !== channel) {
      continue;
    }
    if (matchChatType && matchChatType !== chatType) {
      continue;
    }
    if (matchRawPrefix && !sessionKey.startsWith(matchRawPrefix)) {
      continue;
    }
    if (
      matchPrefix &&
      !sessionKey.startsWith(matchPrefix) &&
      !toAgentRequestSessionKey(sessionKey)?.startsWith(matchPrefix)
    ) {
      continue;
    }
    return rule.action;
  }

  return scope.default ?? "allow";
}

export function resolveModelEntries(params: {
  cfg: OpenClawConfig;
  capability: MediaUnderstandingCapability;
  config?: MediaUnderstandingConfig;
  providerRegistry: Map<string, { capabilities?: MediaUnderstandingCapability[] }>;
  modelOverride?: ProviderModelRef;
  defaultModel?: string;
}): ResolvedMediaModelEntry[] {
  const { cfg, capability, config } = params;
  const sharedModels = cfg.tools?.media?.models ?? [];
  const entries: ResolvedMediaModelEntry[] = [];
  sharedModels.forEach((entry, index) => {
    const caps = resolveEffectiveMediaEntryCapabilities({
      entry,
      providerRegistry: params.providerRegistry,
    });
    if (!caps || caps.length === 0) {
      if (shouldLogVerbose()) {
        logVerbose(
          `Skipping shared media model without capabilities: ${entry.provider ?? entry.command ?? "unknown"}`,
        );
      }
      return;
    }
    if (caps.includes(capability)) {
      entries.push({
        entry,
        configuredModelIndex: index,
        secretOwnerId: runtimeMediaModelSecretOwnerId(index),
      });
    }
  });
  const preferred = config?.preferredModel?.trim();
  if (preferred) {
    const pinned = Boolean(params.modelOverride);
    entries.sort(
      (left, right) =>
        preferredMediaModelRank(right.entry, preferred, pinned) -
        preferredMediaModelRank(left.entry, preferred, pinned),
    );
  }
  if (params.modelOverride) {
    const provider = normalizeMediaExecutionProviderId(params.modelOverride.provider);
    const model = params.modelOverride.model.trim();
    const candidates = entries.filter(
      ({ entry }) =>
        (entry.type ?? (entry.command ? "cli" : "provider")) === "provider" &&
        normalizeMediaExecutionProviderId(entry.provider ?? "") === provider,
    );
    const exact = candidates.find(({ entry }) => entry.model?.trim() === model);
    if (exact) {
      return [exact];
    }
    const matching = (rank: number) =>
      candidates.find(({ entry }) => mediaModelMatchRank(provider, entry.model, model) === rank);
    const inherited =
      matching(2) ??
      matching(1) ??
      (mediaModelMatchRank(provider, params.defaultModel, model) > 0
        ? candidates.find(({ entry }) => !entry.model?.trim())
        : undefined);
    return [{ ...inherited, entry: { provider, ...inherited?.entry, model } }];
  }
  return entries;
}

export function resolveConcurrency(cfg: OpenClawConfig): number {
  return cfg.tools?.media?.concurrency ?? DEFAULT_MEDIA_CONCURRENCY;
}
