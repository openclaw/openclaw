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
import { attachProviderLocalServiceReadinessHeaders } from "../agents/provider-local-service-readiness.js";
import type { ConfiguredProviderLocalServiceTarget } from "../agents/provider-local-service-target.js";
import {
  mergeProviderRequestHeaders,
  normalizeBaseUrl,
  resolveProviderRequestConfig,
  sanitizeConfiguredProviderRequest,
} from "../agents/provider-request-config.js";
import type { redactProviderResponseErrorText } from "../agents/provider-request-header-redaction.js";
import { createProviderResponseErrorTextRedactor } from "../agents/provider-response-error-redaction.js";
import type { MsgContext } from "../auto-reply/templating.js";
import { normalizeChatType } from "../channels/chat-type.js";
import type { OpenClawConfig } from "../config/types.js";
import { assertSecretInputResolved, type SecretInput } from "../config/types.secrets.js";
import type {
  MediaUnderstandingConfig,
  MediaUnderstandingModelConfig,
  MediaUnderstandingScopeConfig,
} from "../config/types.tools.js";
import { logVerbose, shouldLogVerbose } from "../globals.js";
import { attachCaptureRequestSecretValues } from "../proxy-capture/request-secret-values.js";
import { toAgentRequestSessionKey } from "../routing/session-key.js";
import { runtimeMediaModelSecretOwnerId } from "../secrets/runtime-media-secret-owner.js";
import { DEFAULT_MEDIA_CONCURRENCY, MEDIA_CAPABILITY_DEFAULTS } from "./defaults.constants.js";
import {
  mediaModelMatchRank,
  preferredMediaModelRank,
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

type ImageRequestEndpoint = {
  baseUrl: string;
  headers: Record<string, string>;
  originBoundHeaderNames?: string[];
  redactErrorText?: typeof redactProviderResponseErrorText;
  buildCaptureOptions?: <T extends object>(capture: T) => T;
  buildLocalServiceTarget?: (
    target: ConfiguredProviderLocalServiceTarget,
    createHeaders: (headers?: Record<string, string>) => HeadersInit,
  ) => ConfiguredProviderLocalServiceTarget;
};

export async function resolveImageRequestEndpoint(
  config: MediaUnderstandingConfig | undefined,
  entry: MediaUnderstandingModelConfig | undefined,
  resolveModelRequest?: ResolveImageModelRequest,
  allowHeaderAuth = true,
  authOverlay?: MediaUnderstandingModelConfig,
): Promise<ImageRequestEndpoint | undefined> {
  const imageBaseUrl = normalizeBaseUrl(config?.baseUrl);
  const baseUrl = normalizeBaseUrl(entry?.baseUrl, imageBaseUrl);
  if (!baseUrl) {
    return undefined;
  }
  const image = baseUrl === imageBaseUrl ? config : undefined;
  const overlay =
    allowHeaderAuth && authOverlay !== entry && authOverlay?.request?.auth?.mode === "header"
      ? authOverlay
      : undefined;
  const headerKey = (name: string) => (overlay ? name.trim() : name).toLowerCase();
  const overriddenHeaders = new Set<string>();
  let inheritAuth = true;
  const layers = [overlay, entry, image].map((owner) => {
    const auth = owner?.request?.auth;
    const authHeader =
      allowHeaderAuth && auth?.mode === "header"
        ? auth.headerName.trim().toLowerCase()
        : "authorization";
    const useAuth =
      inheritAuth &&
      !overriddenHeaders.has(authHeader) &&
      (!overlay || owner === overlay || auth?.mode === "authorization-bearer");
    const useBearer = useAuth && auth?.mode === "authorization-bearer";
    const useHeader = allowHeaderAuth && useAuth && auth?.mode === "header";
    if (useBearer || useHeader) {
      overriddenHeaders.add(authHeader);
    }
    const headerNames = Object.keys(
      mergeProviderRequestHeaders(owner?.request?.headers) ?? {},
    ).filter((name) => !overriddenHeaders.has(headerKey(name)));
    for (const name of Object.keys(
      mergeProviderRequestHeaders(owner?.headers, owner?.request?.headers) ?? {},
    )) {
      overriddenHeaders.add(headerKey(name));
    }
    if (owner !== overlay) {
      inheritAuth &&= !auth;
    }
    return { owner, headerNames, useBearer, useHeader };
  });
  let selected: Record<string, SecretInput | null> | undefined;
  let originBoundHeaderNames: string[] | undefined;
  let redactErrorText: typeof redactProviderResponseErrorText | undefined;
  let buildCaptureOptions: ImageRequestEndpoint["buildCaptureOptions"];
  for (const { owner, headerNames, useBearer, useHeader } of layers) {
    if (!owner) {
      continue;
    }
    const request =
      owner.request && resolveModelRequest
        ? await resolveModelRequest(owner, headerNames, useBearer, useHeader)
        : owner.request;
    const auth = sanitizeConfiguredProviderRequest({
      auth: useBearer || useHeader ? request?.auth : undefined,
    })?.auth;
    selected = mergeProviderRequestHeaders<SecretInput | null>(
      owner.headers,
      request?.headers,
      auth
        ? resolveProviderRequestConfig({
            provider: entry?.provider ?? "",
            request: { auth },
          }).headers
        : undefined,
      selected,
    );
    if (auth?.mode === "header") {
      originBoundHeaderNames = [auth.headerName];
      redactErrorText = createProviderResponseErrorTextRedactor([auth.value]);
      buildCaptureOptions = (capture) =>
        attachCaptureRequestSecretValues({ ...capture }, [auth.value]);
    }
  }
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(selected ?? {})) {
    if (typeof value === "string") {
      headers[name] = value;
    } else {
      assertSecretInputResolved({ value, path: `request.headers.${name}` });
    }
  }
  if (!originBoundHeaderNames) {
    return { baseUrl, headers };
  }
  return {
    baseUrl,
    headers,
    originBoundHeaderNames,
    redactErrorText,
    buildCaptureOptions,
    buildLocalServiceTarget: (target, createHeaders) =>
      attachProviderLocalServiceReadinessHeaders(target, async () =>
        createHeaders(
          (await resolveImageRequestEndpoint(config, entry, resolveModelRequest, false))?.headers,
        ),
      ),
  };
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
