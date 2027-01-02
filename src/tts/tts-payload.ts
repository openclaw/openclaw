import { AgentHarnessModelRequestPolicyError } from "../agents/harness/errors.js";
import {
  copyReplyPayloadMetadata,
  getReplyPayloadMetadata,
  markReplyPayloadAsTtsSupplement,
  type ReplyPayload,
  setReplyPayloadMetadata,
} from "../auto-reply/reply-payload.js";
import { getChannelPlugin } from "../channels/plugins/registry.js";
import { selectLiveRuntimeConfig } from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.js";
import { logVerbose } from "../globals.js";
import { resolveSendableOutboundReplyParts } from "../infra/outbound/reply-payload-parts.js";
import { hasReplyPayloadContent } from "../interactive/payload.js";
import { trimTextPreservingCode } from "../shared/text/trim-code-text.js";
import { truncateUtf16Safe } from "../utils.js";
import { normalizeMessageChannel } from "../utils/message-channel-core.js";
import { extractTtsDirectiveFacts } from "./directive-facts.js";
import { resolveTtsDirectiveFacts } from "./directives.js";
import {
  applySpeechOffVisibleFallback,
  splitReplyPayloadResponsePrefix,
  stripTtsDirectivesForTextDelivery,
} from "./payload-directives.js";
import { canonicalizeSpeechProviderId, getSpeechProvider } from "./provider-registry.js";
import { assertSpeechRuntimeAvailable, isSpeechRuntimeAvailable } from "./runtime-availability.js";
import { isCodeHeavySpeechText, normalizeSpeechText } from "./speech-text.js";
import { summarizeText } from "./tts-core.js";
import { prepareTtsPreferences, type PreparedTtsPreferences } from "./tts-preferences.js";
import {
  getResolvedSpeechProviderConfig,
  resolveSpeechProviderTimeoutMs,
  resolveTtsProviderAsync,
} from "./tts-provider-resolution.js";
import type { SpeechVoiceOption, TtsStatusEntry } from "./tts-runtime-types.js";
import {
  resolveTtsConfig,
  resolveTtsSettingsSnapshotAsync,
  type ResolvedTtsConfig,
} from "./tts-settings.js";
import { textToSpeechCore, type TtsAudioPersistence } from "./tts-synthesis.js";

let lastTtsAttempt: TtsStatusEntry | undefined;

export function getLastTtsAttempt(): TtsStatusEntry | undefined {
  return lastTtsAttempt;
}

export function setLastTtsAttempt(entry: TtsStatusEntry | undefined): void {
  lastTtsAttempt = entry;
}

export async function listSpeechVoices(params: {
  provider: string;
  cfg?: OpenClawConfig;
  config?: ResolvedTtsConfig;
  apiKey?: string;
  baseUrl?: string;
}): Promise<SpeechVoiceOption[]> {
  assertSpeechRuntimeAvailable();
  const cfg = params.cfg ? selectLiveRuntimeConfig(params.cfg) : undefined;
  const provider = canonicalizeSpeechProviderId(params.provider, cfg);
  if (!provider) {
    throw new Error("speech provider id is required");
  }
  const config = params.config ?? (cfg ? resolveTtsConfig(cfg) : undefined);
  if (!config) {
    throw new Error(`speech provider ${provider} requires cfg or resolved config`);
  }
  const resolvedProvider = getSpeechProvider(provider, cfg);
  if (!resolvedProvider) {
    throw new Error(`speech provider ${provider} is not registered`);
  }
  if (!resolvedProvider.listVoices) {
    throw new Error(`speech provider ${provider} does not support voice listing`);
  }
  const timeoutMs = resolveSpeechProviderTimeoutMs({
    config,
    provider: resolvedProvider,
  });
  return await resolvedProvider.listVoices({
    cfg,
    providerConfig: getResolvedSpeechProviderConfig(config, resolvedProvider.id, cfg),
    apiKey: params.apiKey,
    baseUrl: params.baseUrl,
    timeoutMs,
  });
}

function hasLegacyFinalMediaDirective(text: string): boolean {
  return /(?:^|\n)\s*MEDIA\s*:/i.test(text);
}

function applyExplicitSpeechVisibleFallback(
  payload: ReplyPayload,
  channel?: string,
  explicitText = getReplyPayloadMetadata(payload)?.tts?.text?.trim(),
): ReplyPayload {
  const channelId = explicitText && payload.channelData ? normalizeMessageChannel(channel) : null;
  const hasChannelData = channelId
    ? getChannelPlugin(channelId)?.messaging?.hasStructuredReplyPayload?.({ payload })
    : undefined;
  if (!explicitText || hasReplyPayloadContent(payload, { hasChannelData })) {
    return payload;
  }
  return { ...payload, text: explicitText };
}

export async function maybeApplyTtsToPayloadCore(
  params: {
    payload: ReplyPayload;
    cfg: OpenClawConfig;
    preparedTtsPreferences?: PreparedTtsPreferences;
    channel?: string;
    kind?: "tool" | "block" | "final";
    textOnly?: boolean;
    inboundAudio?: boolean;
    ttsAuto?: string;
    agentId?: string;
    accountId?: string;
  },
  persistTtsAudio: TtsAudioPersistence,
): Promise<ReplyPayload> {
  if (!isSpeechRuntimeAvailable()) {
    return applyExplicitSpeechVisibleFallback(params.payload, params.channel);
  }
  if (params.payload.isCompactionNotice) {
    return params.payload;
  }
  const cfg = selectLiveRuntimeConfig(params.cfg);
  const {
    autoMode,
    config,
    prefsPath,
    maxLength: preferredMaxLength,
    summarize,
  } = await resolveTtsSettingsSnapshotAsync({
    cfg,
    preparedTtsPreferences: params.preparedTtsPreferences ?? (await prepareTtsPreferences()),
    sessionAuto: params.ttsAuto,
    agentId: params.agentId,
    channelId: params.channel,
    accountId: params.accountId,
  });
  const ttsMetadata = getReplyPayloadMetadata(params.payload);
  const explicitTts = ttsMetadata?.ttsExplicit === true;
  if (!explicitTts && ttsMetadata?.commandReply) {
    return params.payload;
  }
  const isLiteralToolReply = !explicitTts && params.kind === "tool";
  if (!explicitTts && autoMode === "off") {
    return stripTtsDirectivesForTextDelivery({
      payload: params.payload,
      channel: params.channel,
      kind: params.kind,
      textOnly: params.textOnly,
    });
  }
  const activeProvider = await resolveTtsProviderAsync(config, prefsPath);

  const reply = resolveSendableOutboundReplyParts(params.payload);
  const text = reply.text;
  const directiveOptions = {
    cfg,
    providerConfigs: config.providerConfigs,
    preferredProviderId: activeProvider,
  };
  const { prefix: responsePrefix, body: unprefixedText } = splitReplyPayloadResponsePrefix(
    params.payload,
    text,
  );
  const extracted =
    isLiteralToolReply || ttsMetadata?.tts || ttsMetadata?.ttsDirectivesParsed
      ? undefined
      : extractTtsDirectiveFacts(unprefixedText);
  const effectiveFacts = isLiteralToolReply
    ? undefined
    : extracted
      ? extracted.facts
      : ttsMetadata?.tts;
  const directives = isLiteralToolReply
    ? {
        cleanedText: unprefixedText,
        hasDirective: false,
        ttsText: undefined,
        overrides: {},
        warnings: [] as string[],
      }
    : {
        cleanedText: extracted ? extracted.cleanedText : unprefixedText,
        ...resolveTtsDirectiveFacts(effectiveFacts, config.modelOverrides, directiveOptions),
      };
  if (directives.warnings.length > 0) {
    logVerbose(`TTS: ignored ${directives.warnings.length} directive override(s)`);
  }

  const visibleBody = extracted?.facts
    ? trimTextPreservingCode(directives.cleanedText, "both")
    : directives.cleanedText.trim();
  const visibleText =
    visibleBody.length > 0
      ? responsePrefix
        ? `${responsePrefix}${visibleBody}`
        : visibleBody
      : "";
  const explicitTtsText = directives.ttsText?.trim() || "";
  const ttsText = explicitTtsText || visibleBody;
  const hadSpeechOnlyText = Boolean(effectiveFacts?.text?.trim());

  const nextPayload =
    isLiteralToolReply || visibleText === text.trim()
      ? params.payload
      : copyReplyPayloadMetadata(params.payload, {
          ...params.payload,
          text: visibleText.length > 0 ? visibleText : undefined,
        });

  if (params.textOnly) {
    return nextPayload;
  }
  if (!explicitTts && autoMode === "tagged" && !directives.hasDirective) {
    return applySpeechOffVisibleFallback({
      payload: nextPayload,
      channel: params.channel,
      kind: params.kind,
      hadSpeechOnlyText,
    });
  }
  if (!explicitTts && autoMode === "inbound" && params.inboundAudio !== true) {
    return applySpeechOffVisibleFallback({
      payload: nextPayload,
      channel: params.channel,
      kind: params.kind,
      hadSpeechOnlyText,
    });
  }

  const mode = config.mode;
  if (mode === "final" && params.kind && params.kind !== "final") {
    return nextPayload;
  }

  if (!ttsText) {
    return applySpeechOffVisibleFallback({
      payload: nextPayload,
      channel: params.channel,
      kind: params.kind,
      hadSpeechOnlyText,
    });
  }
  if (reply.hasMedia || hasLegacyFinalMediaDirective(text)) {
    return nextPayload;
  }
  if (!explicitTtsText && ttsText.length < 10) {
    return nextPayload;
  }

  const maxLength = Math.min(preferredMaxLength, config.maxTextLength);
  let textForAudio = ttsText;
  let wasSummarized = false;

  if (!explicitTtsText && isCodeHeavySpeechText(textForAudio)) {
    return nextPayload;
  }

  if (textForAudio.length > maxLength) {
    if (!summarize) {
      logVerbose(
        `TTS: truncating long text (${textForAudio.length} > ${maxLength}), summarization disabled.`,
      );
      textForAudio = `${truncateUtf16Safe(textForAudio, maxLength - 3)}...`;
    } else {
      try {
        const summary = await summarizeText({
          text: textForAudio,
          targetLength: maxLength,
          cfg,
          config,
          timeoutMs: config.timeoutMs,
          agentId: params.agentId,
        });
        textForAudio = summary.summary;
        wasSummarized = true;
        if (textForAudio.length > config.maxTextLength) {
          logVerbose(
            `TTS: summary exceeded hard limit (${textForAudio.length} > ${config.maxTextLength}); truncating.`,
          );
          textForAudio = `${truncateUtf16Safe(textForAudio, config.maxTextLength - 3)}...`;
        }
      } catch (error) {
        if (error instanceof AgentHarnessModelRequestPolicyError) {
          logVerbose("TTS: a policy blocked this text; skipping audio.");
          const fallback = applyExplicitSpeechVisibleFallback(
            nextPayload,
            params.channel,
            explicitTtsText,
          );
          return fallback === nextPayload
            ? nextPayload
            : setReplyPayloadMetadata(fallback, { ttsTextFallback: true });
        }
        logVerbose("TTS: summarization failed, truncating instead.");
        textForAudio = `${truncateUtf16Safe(textForAudio, maxLength - 3)}...`;
      }
    }
  }

  const normalizedTextForAudio = normalizeSpeechText(textForAudio);
  if (!normalizedTextForAudio) {
    return nextPayload;
  }
  if (!explicitTtsText && normalizedTextForAudio.length < 10) {
    return nextPayload;
  }

  const ttsStart = Date.now();
  const result = await textToSpeechCore(
    {
      text: textForAudio,
      cfg,
      prefsPath,
      channel: params.channel,
      overrides: directives.overrides,
      agentId: params.agentId,
      accountId: params.accountId,
    },
    persistTtsAudio,
  );

  const succeeded = result.success && Boolean(result.audioPath);
  lastTtsAttempt = {
    timestamp: Date.now(),
    success: succeeded,
    textLength: text.length,
    summarized: wasSummarized,
    persona: result.persona,
    attemptedProviders: result.attemptedProviders,
    attempts: result.attempts,
    ...(succeeded
      ? {
          provider: result.provider,
          fallbackFrom: result.fallbackFrom,
          latencyMs: result.latencyMs,
        }
      : { error: result.error }),
  };

  if (result.success && result.audioPath) {
    const payloadWithAudio: ReplyPayload = {
      ...nextPayload,
      mediaUrl: result.audioPath,
      audioAsVoice: result.audioAsVoice || params.payload.audioAsVoice,
      spokenText: textForAudio,
      trustedLocalMedia: true,
    };
    return nextPayload.text?.trim()
      ? markReplyPayloadAsTtsSupplement(payloadWithAudio)
      : payloadWithAudio;
  }

  const latency = Date.now() - ttsStart;
  logVerbose(`TTS: conversion failed after ${latency}ms.`);
  return applyExplicitSpeechVisibleFallback(nextPayload, params.channel, explicitTtsText);
}
