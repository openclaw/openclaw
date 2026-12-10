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
import { resolveEffectiveMediaEntryCapabilities } from "./entry-capabilities.js";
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

/** Resolve executable CLI inputs without making invalid media config startup-fatal. */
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
  // No stdin is supplied, so empty args cannot carry the attachment. Nonempty
  // literal/custom argv is a shipped command contract; interpolation is optional.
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

/** Converts configured timeout seconds into a timer-safe millisecond deadline. */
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

/** Clamps an already-millisecond runtime timeout to the shared timer bounds. */
export function resolveMediaRuntimeTimeoutMs(timeoutMs: number | undefined): number {
  return resolveTimerTimeoutMs(timeoutMs, DEFAULT_MEDIA_RUNTIME_TIMEOUT_MS);
}

type MediaEntryRunParams = {
  capability: MediaUnderstandingCapability;
  entry: MediaUnderstandingModelConfig;
  cfg: OpenClawConfig;
  config?: MediaUnderstandingConfig;
  request?: { timeoutMs?: number };
};

export type ResolveImageModelRequest = (
  entry: MediaUnderstandingModelConfig,
  headerNames: string[],
  useBearer: boolean,
) => Promise<MediaUnderstandingModelConfig["request"]>;

export async function resolveImageRequestEndpoint(
  config: MediaUnderstandingConfig | undefined,
  entry: MediaUnderstandingModelConfig | undefined,
  resolveModelRequest?: ResolveImageModelRequest,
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
  return { baseUrl, headers };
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
  hasConfiguredPrompt: boolean;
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
    prompt:
      maxChars && capability !== "audio"
        ? `${basePrompt} Respond in at most ${maxChars} characters.`
        : basePrompt,
    hasConfiguredPrompt: Boolean(configuredPrompt),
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
    // Rules are first-match-wins so operators can place specific denials before
    // broader default allow rules.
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
  defaultAudioModel?: string;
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
  const preferred = config?.preferredModel;
  if (preferred) {
    entries.sort(
      (left, right) =>
        preferredMediaModelRank(right.entry, preferred) -
        preferredMediaModelRank(left.entry, preferred),
    );
  }
  if (params.modelOverride) {
    // An explicit model is a pin (docs/cli/infer.md): it is the only attempt, and it reuses a
    // configured descriptor (credential owner, transport) only for the same provider/model.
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
    if (capability === "audio" && params.defaultAudioModel === model) {
      const implicit = candidates.find(({ entry }) => !entry.model?.trim());
      if (implicit) {
        return [{ ...implicit, entry: { ...implicit.entry, model } }];
      }
    }
    return [{ entry: { provider, model } }];
  }
  return entries;
}

function preferredMediaModelRank(entry: MediaUnderstandingModelConfig, preferred: string): number {
  if (entry.type === "cli" || entry.command) {
    return preferred === `cli:${entry.command ?? ""}` ? 2 : 0;
  }
  const model = entry.model?.trim();
  if (!model) {
    return preferred === `provider:${entry.provider?.trim() ?? ""}` ? 2 : 0;
  }
  if (preferred === `${entry.provider?.trim() ?? ""}/${model}`) {
    return 2;
  }
  return preferred === model ? 1 : 0;
}

export function resolveConcurrency(cfg: OpenClawConfig): number {
  return cfg.tools?.media?.concurrency ?? DEFAULT_MEDIA_CONCURRENCY;
}
