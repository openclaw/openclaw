import { AgentHarnessModelRequestPolicyError } from "../agents/harness/errors.js";
import {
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
import { truncateUtf16Safe } from "../utils.js";
import { normalizeMessageChannel } from "../utils/message-channel-core.js";
import { parseTtsDirectives, resolveTtsDirectiveFacts } from "./directives.js";
import { canonicalizeSpeechProviderId, getSpeechProvider } from "./provider-registry.js";
import { assertSpeechRuntimeAvailable, isSpeechRuntimeAvailable } from "./runtime-availability.js";
import { isCodeHeavySpeechText, normalizeSpeechText } from "./speech-text.js";
import { buildTalkTtsConfig, resolveLocalTalkVoiceConfig } from "./talk-config.js";
import { summarizeText } from "./tts-core.js";
import { prepareTtsPreferences, type PreparedTtsPreferences } from "./tts-preferences.js";
import {
  getResolvedSpeechProviderConfig,
  mergeProviderConfigWithPersona,
  resolveSpeechProviderTimeoutMs,
  resolveTtsProviderAsync,
} from "./tts-provider-resolution.js";
import type { SpeechVoiceOption, TtsStatusEntry } from "./tts-runtime-types.js";
import {
  readTtsPrefsAsync,
  resolveTtsPersonaFromPrefs,
  resolveTtsPrefsPathAsync,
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
  talk?: boolean;
  config?: ResolvedTtsConfig;
  apiKey?: string;
  baseUrl?: string;
}): Promise<SpeechVoiceOption[]> {
  const runtime = params.cfg ? selectLiveRuntimeConfig(params.cfg) : undefined;
  const provider = canonicalizeSpeechProviderId(params.provider, runtime);
  if (!provider) {
    throw new Error("speech provider id is required");
  }
  const resolvedProvider = getSpeechProvider(provider, runtime);
  if (!resolvedProvider) {
    throw new Error(`speech provider ${provider} is not registered`);
  }
  if (!resolvedProvider.listVoices) {
    throw new Error(`speech provider ${provider} does not support voice listing`);
  }
  if (params.talk && runtime && resolvedProvider.localVoiceCatalog) {
    const config = resolveTtsConfig(runtime);
    const timeoutMs = resolveSpeechProviderTimeoutMs({ config, provider: resolvedProvider });
    const providerConfig = resolveLocalTalkVoiceConfig(runtime, resolvedProvider, timeoutMs);
    const prefs = await readTtsPrefsAsync(await resolveTtsPrefsPathAsync(config));
    const merged = mergeProviderConfigWithPersona({
      providerConfig,
      provider: resolvedProvider,
      persona: resolveTtsPersonaFromPrefs(config, prefs),
    });
    const { model, modelId, baseUrl } = merged.providerConfig;
    return await resolvedProvider.listVoices({
      providerConfig: { model, modelId, baseUrl },
      timeoutMs,
    });
  }
  assertSpeechRuntimeAvailable();
  const talk = params.talk && runtime ? buildTalkTtsConfig(runtime) : undefined;
  if (talk && "error" in talk) {
    throw new Error(talk.error);
  }
  if (params.talk && talk?.provider !== provider) {
    throw new Error("Talk voice listing requires the active Talk provider and configuration");
  }
  const cfg = talk?.cfg ?? runtime;
  const config = talk
    ? resolveTtsConfig(talk.cfg)
    : (params.config ?? (cfg ? resolveTtsConfig(cfg) : undefined));
  if (!config) {
    throw new Error(`speech provider ${provider} requires cfg or resolved config`);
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
  if (!explicitTts && (autoMode === "off" || ttsMetadata?.commandReply)) {
    return params.payload;
  }
  const activeProvider = await resolveTtsProviderAsync(config, prefsPath);

  const reply = resolveSendableOutboundReplyParts(params.payload);
  const text = reply.text;
  const directiveOptions = {
    cfg,
    providerConfigs: config.providerConfigs,
    preferredProviderId: activeProvider,
  };
  const directives =
    ttsMetadata?.tts || ttsMetadata?.ttsDirectivesParsed
      ? {
          cleanedText: text,
          ...resolveTtsDirectiveFacts(ttsMetadata.tts, config.modelOverrides, directiveOptions),
        }
      : parseTtsDirectives(text, config.modelOverrides, directiveOptions);
  if (directives.warnings.length > 0) {
    logVerbose(`TTS: ignored ${directives.warnings.length} directive override(s)`);
  }

  const visibleText = directives.cleanedText.trim();
  const explicitTtsText = directives.ttsText?.trim() || "";
  const ttsText = explicitTtsText || visibleText;

  const nextPayload =
    visibleText === text.trim()
      ? params.payload
      : {
          ...params.payload,
          text: visibleText.length > 0 ? visibleText : undefined,
        };

  if (!explicitTts && autoMode === "tagged" && !directives.hasDirective) {
    return nextPayload;
  }
  if (!explicitTts && autoMode === "inbound" && params.inboundAudio !== true) {
    return nextPayload;
  }

  const mode = config.mode;
  if (mode === "final" && params.kind && params.kind !== "final") {
    return nextPayload;
  }

  if (!ttsText) {
    return nextPayload;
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
