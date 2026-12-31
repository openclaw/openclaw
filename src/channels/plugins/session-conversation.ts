import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { normalizeUniqueSingleOrTrimmedStringList } from "@openclaw/normalization-core/string-normalization";
import { getRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { tryLoadActivatedBundledPluginPublicSurfaceModuleSync } from "../../plugin-sdk/facade-runtime.js";
import {
  parseRawSessionConversationRef,
  parseThreadSessionSuffix,
  type ParsedThreadSessionSuffix,
} from "../../sessions/session-key-utils.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../../utils/message-channel-constants.js";
import { normalizeChatChannelId } from "../registry.js";
import { getLoadedChannelPlugin, normalizeChannelId as normalizeAnyChannelId } from "./registry.js";
import type { ChannelMessagingAdapter } from "./types.core.js";

type ResolvedSessionConversation = {
  id: string;
  threadId: string | undefined;
  baseConversationId: string;
  parentConversationCandidates: string[];
};

type ResolvedSessionConversationRef = ResolvedSessionConversation & {
  channel: string;
  kind: "group" | "channel";
  rawId: string;
  baseSessionKey: string;
};

type SessionConversationHookResult = ReturnType<
  NonNullable<ChannelMessagingAdapter["resolveSessionConversation"]>
>;

type BundledSessionKeyModule = Pick<ChannelMessagingAdapter, "resolveSessionConversation">;

const SESSION_KEY_API_ARTIFACT_BASENAME = "session-key-api.js";
type SessionConversationResolutionOptions = {
  bundledFallback?: boolean;
};

type NormalizedSessionConversationResolution = ResolvedSessionConversation & {
  hasExplicitParentConversationCandidates: boolean;
};

function normalizeResolvedChannel(channel: string): string {
  return (
    normalizeAnyChannelId(channel) ??
    normalizeChatChannelId(channel) ??
    normalizeOptionalLowercaseString(channel) ??
    ""
  );
}

function buildGenericConversationResolution(rawId: string): ResolvedSessionConversation | null {
  const parsed = parseThreadSessionSuffix(rawId);
  const id = (parsed.baseSessionKey ?? rawId).trim();
  if (!id) {
    return null;
  }

  return {
    id,
    threadId: parsed.threadId,
    baseConversationId: id,
    parentConversationCandidates: parsed.threadId ? [id] : [],
  };
}

function normalizeSessionConversationResolution(
  resolved: SessionConversationHookResult | null | undefined,
): NormalizedSessionConversationResolution | null {
  const id = resolved?.id?.trim();
  if (!resolved || !id) {
    return null;
  }

  const parentConversationCandidates = normalizeUniqueSingleOrTrimmedStringList(
    resolved.parentConversationCandidates ?? [],
  );
  return {
    id,
    threadId: normalizeOptionalString(resolved.threadId),
    baseConversationId:
      normalizeOptionalString(resolved.baseConversationId) ??
      parentConversationCandidates.at(-1) ??
      id,
    parentConversationCandidates,
    hasExplicitParentConversationCandidates: Object.hasOwn(
      resolved,
      "parentConversationCandidates",
    ),
  };
}

function resolveBundledSessionConversationFallback(params: {
  channel: string;
  kind: "group" | "channel";
  rawId: string;
}): NormalizedSessionConversationResolution | null {
  if (isBundledSessionConversationFallbackDisabled(params.channel)) {
    return null;
  }
  const dirName = normalizeResolvedChannel(params.channel);
  let loaded: BundledSessionKeyModule | null;
  try {
    loaded = tryLoadActivatedBundledPluginPublicSurfaceModuleSync<BundledSessionKeyModule>({
      dirName,
      artifactBasename: SESSION_KEY_API_ARTIFACT_BASENAME,
    });
  } catch {
    return null;
  }
  const resolveSessionConversationLocal = loaded?.resolveSessionConversation;
  if (typeof resolveSessionConversationLocal !== "function") {
    return null;
  }

  return normalizeSessionConversationResolution(
    resolveSessionConversationLocal({
      kind: params.kind,
      rawId: params.rawId,
    }),
  );
}

function isBundledSessionConversationFallbackDisabled(channel: string): boolean {
  const snapshot = getRuntimeConfigSnapshot();
  if (!snapshot?.plugins) {
    return false;
  }
  if (snapshot.plugins.enabled === false) {
    return true;
  }
  const entry = snapshot.plugins.entries?.[normalizeResolvedChannel(channel)];
  return Boolean(entry) && typeof entry === "object" && entry.enabled === false;
}

export function resolveSessionConversation(params: {
  channel: string;
  kind: "group" | "channel";
  rawId: string;
  bundledFallback?: boolean;
}): ResolvedSessionConversation | null {
  const rawId = params.rawId.trim();
  if (!rawId) {
    return null;
  }

  const channel = normalizeResolvedChannel(params.channel);
  const channelPlugin = getLoadedChannelPlugin(channel);
  const messaging = channelPlugin?.messaging;
  const pluginResolved = normalizeSessionConversationResolution(
    messaging?.resolveSessionConversation?.({
      kind: params.kind,
      rawId,
    }),
  );
  const shouldTryBundledFallback =
    params.bundledFallback !== false &&
    channel !== INTERNAL_MESSAGE_CHANNEL &&
    !channelPlugin &&
    rawId.includes(":");
  const resolved =
    pluginResolved ??
    (shouldTryBundledFallback
      ? resolveBundledSessionConversationFallback({
          channel: params.channel,
          kind: params.kind,
          rawId,
        })
      : null) ??
    buildGenericConversationResolution(rawId);
  if (!resolved) {
    return null;
  }

  if (!pluginResolved?.hasExplicitParentConversationCandidates) {
    const legacyParents = messaging?.resolveParentConversationCandidates?.({
      kind: params.kind,
      rawId,
    });
    if (legacyParents != null) {
      resolved.parentConversationCandidates =
        normalizeUniqueSingleOrTrimmedStringList(legacyParents);
    }
  }
  resolved.baseConversationId =
    resolved.parentConversationCandidates.at(-1) ?? resolved.baseConversationId;
  return resolved;
}

export function resolveSessionConversationRef(
  sessionKey: string | undefined | null,
  opts: SessionConversationResolutionOptions = {},
): ResolvedSessionConversationRef | null {
  const raw = parseRawSessionConversationRef(sessionKey);
  if (!raw) {
    return null;
  }

  const resolved = resolveSessionConversation({
    ...raw,
    bundledFallback: opts.bundledFallback,
  });
  if (!resolved) {
    return null;
  }

  return {
    channel: normalizeResolvedChannel(raw.channel),
    kind: raw.kind,
    rawId: raw.rawId,
    id: resolved.id,
    threadId: resolved.threadId,
    baseSessionKey: `${raw.prefix}:${resolved.id}`,
    baseConversationId: resolved.baseConversationId,
    parentConversationCandidates: resolved.parentConversationCandidates,
  };
}

export function resolveSessionThreadInfo(
  sessionKey: string | undefined | null,
): ParsedThreadSessionSuffix {
  const resolved = resolveSessionConversationRef(sessionKey);
  if (!resolved) {
    return parseThreadSessionSuffix(sessionKey);
  }

  return {
    baseSessionKey: resolved.threadId
      ? resolved.baseSessionKey
      : normalizeOptionalString(sessionKey),
    threadId: resolved.threadId,
  };
}

export function resolveSessionParentSessionKey(
  sessionKey: string | undefined | null,
): string | null {
  const { baseSessionKey, threadId } = resolveSessionThreadInfo(sessionKey);
  if (!threadId) {
    return null;
  }
  return baseSessionKey ?? null;
}

export function resolveBaseConversationId(
  channel: string | undefined,
  rawId: string,
  plugin?: { messaging?: ChannelMessagingAdapter },
): string {
  const trimmed = rawId.trim();
  if (!channel) {
    return trimmed;
  }
  const owner = plugin ?? getLoadedChannelPlugin(normalizeResolvedChannel(channel));
  const adapter = owner?.messaging;
  if (adapter?.resolveSessionConversation) {
    return (
      normalizeSessionConversationResolution(
        adapter.resolveSessionConversation({ kind: "group", rawId: trimmed }),
      )?.baseConversationId || trimmed
    );
  }
  if (adapter?.numericTopicShorthand) {
    return /^(-?\d+):\d+$/.exec(trimmed)?.[1] ?? trimmed;
  }
  return owner
    ? trimmed
    : resolveSessionConversation({ channel, kind: "group", rawId: trimmed })?.baseConversationId ||
        trimmed;
}
