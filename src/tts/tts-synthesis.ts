import { resolveChannelTtsVoiceDelivery } from "../channels/plugins/tts-capabilities.js";
import type { OpenClawConfig } from "../config/types.js";
import { logVerbose } from "../globals.js";
import { transcodeAudioBuffer } from "../media/audio-transcode.js";
import { withCommandProcessScope } from "../process/exec-spawn.js";
import { assertSecretOwnerAvailable } from "../secrets/runtime-degraded-state.js";
import { runWithTrackedCancellation } from "../shared/async-work-resources.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { truncateUtf16Safe } from "../utils.js";
import { assertSpeechRuntimeAvailable } from "./runtime-availability.js";
import { normalizeSpeechText } from "./speech-text.js";
import { resolveTtsSynthesisTarget, shouldDeliverTtsAsVoice } from "./tts-delivery.js";
import type { TtsDirectiveOverrides, TtsResult, TtsSynthesisResult } from "./tts-runtime-types.js";
import { resolveTtsConfig } from "./tts-settings.js";
import {
  executeTtsProviderAttempts,
  sanitizeTtsErrorForLog,
  withOwnedTtsRequest,
  type TtsFallbackApiKeyResolver,
} from "./tts-synthesis-support.js";
import { resolveVoiceModelRefs } from "./voice-models.js";

export type TtsAudioPersistence = (params: {
  audioBuffer: Buffer;
  cfg: OpenClawConfig;
  fileExtension: string;
  outputFormat?: string;
  signal?: AbortSignal;
}) => Promise<string>;

export async function textToSpeechCore(
  params: SpeechSynthesisParams,
  persistTtsAudio: TtsAudioPersistence,
  resolveFallbackApiKey?: TtsFallbackApiKeyResolver,
): Promise<TtsResult> {
  const synthesis = await synthesizeSpeechRequest(params, resolveFallbackApiKey);
  params.signal?.throwIfAborted();
  if (!synthesis.success || !synthesis.audioBuffer || !synthesis.fileExtension) {
    return {
      success: false,
      error: synthesis.error ?? "TTS conversion failed",
      persona: synthesis.persona,
      attemptedProviders: synthesis.attemptedProviders,
      attempts: synthesis.attempts,
    };
  }

  const transcodeChannel = params.channel;
  let audioBuffer = synthesis.audioBuffer;
  let fileExtension = synthesis.fileExtension;
  let outputFormat = synthesis.outputFormat;
  if (synthesis.target === "audio-file") {
    const delivery = resolveChannelTtsVoiceDelivery(transcodeChannel);
    const preferred = delivery?.preferAudioFileFormat?.trim().toLowerCase();
    if (preferred) {
      const sourceExt = fileExtension.trim().toLowerCase().replace(/^\./, "");
      if (sourceExt !== preferred) {
        const convert = () =>
          transcodeAudioBuffer({
            audioBuffer,
            sourceExtension: sourceExt,
            targetExtension: preferred,
          });
        const outcome = await (params.signal
          ? withCommandProcessScope(convert, params.signal)
          : convert());
        params.signal?.throwIfAborted();
        if (outcome.ok) {
          audioBuffer = outcome.buffer;
          fileExtension = `.${preferred}`;
          outputFormat = preferred;
        } else if (outcome.reason === "transcoder-failed") {
          logVerbose(
            `TTS: pre-transcode ${sourceExt}->${preferred} for channel=${transcodeChannel ?? "?"} failed: ${outcome.detail ?? "unknown"}`,
          );
        }
      }
    }
  }
  const metadata = {
    latencyMs: synthesis.latencyMs,
    provider: synthesis.provider,
    persona: synthesis.persona,
    fallbackFrom: synthesis.fallbackFrom,
    attemptedProviders: synthesis.attemptedProviders,
    attempts: synthesis.attempts,
  };

  let audioPath: string;
  params.signal?.throwIfAborted();
  try {
    audioPath = await persistTtsAudio({
      audioBuffer,
      cfg: params.cfg,
      fileExtension,
      outputFormat,
      signal: params.signal,
    });
  } catch (err) {
    params.signal?.throwIfAborted();
    logVerbose(`TTS: audio persistence failed: ${sanitizeTtsErrorForLog(err)}`);
    return {
      success: false,
      error: "TTS audio persistence failed",
      ...metadata,
    };
  }

  params.signal?.throwIfAborted();
  return {
    success: true,
    audioPath,
    ...metadata,
    outputFormat,
    voiceCompatible: synthesis.voiceCompatible,
    audioAsVoice: shouldDeliverTtsAsVoice({
      channel: params.channel,
      target: synthesis.target,
      voiceCompatible: synthesis.voiceCompatible,
      fileExtension,
      outputFormat,
    }),
    target: synthesis.target,
  };
}

type SpeechSynthesisParams = {
  text: string;
  cfg: OpenClawConfig;
  prefsPath?: string;
  channel?: string;
  overrides?: TtsDirectiveOverrides;
  disableFallback?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  agentId?: string;
  accountId?: string;
};

export async function synthesizeSpeech(params: SpeechSynthesisParams): Promise<TtsSynthesisResult> {
  return synthesizeSpeechRequest(params);
}

async function synthesizeSpeechRequest(
  params: SpeechSynthesisParams,
  resolveFallbackApiKey?: TtsFallbackApiKeyResolver,
): Promise<TtsSynthesisResult> {
  params.signal?.throwIfAborted();
  assertSpeechRuntimeAvailable();
  return synthesizeSpeechInternal(
    params,
    params.text,
    normalizeSpeechText(params.text),
    false,
    resolveFallbackApiKey,
  );
}

export async function synthesizeTalkSpeech(
  params: SpeechSynthesisParams,
): Promise<TtsSynthesisResult> {
  assertSecretOwnerAvailable("capability", "talk:speech");
  const { maxTextLength } = resolveTtsConfig(params.cfg, {
    agentId: params.agentId,
    channelId: params.channel,
    accountId: params.accountId,
  });
  const spoken = normalizeSpeechText(params.text);
  const text =
    spoken.length > maxTextLength ? `${truncateUtf16Safe(spoken, maxTextLength - 3)}...` : spoken;
  return synthesizeSpeechInternal(params, text, text, true);
}

async function synthesizeSpeechInternal(
  params: SpeechSynthesisParams,
  requestText: string,
  synthesisText: string,
  isTalk = false,
  resolveFallbackApiKey?: TtsFallbackApiKeyResolver,
): Promise<TtsSynthesisResult> {
  return await withOwnedTtsRequest(
    {
      text: requestText,
      cfg: params.cfg,
      prefsPath: params.prefsPath,
      providerOverride: params.overrides?.provider,
      additionalProviderIds:
        resolveFallbackApiKey && !params.disableFallback
          ? resolveVoiceModelRefs(params.cfg.agents?.defaults?.voiceModel).map(
              (ref) => ref.provider,
            )
          : undefined,
      disableFallback: params.disableFallback,
      isTalk,
      agentId: params.agentId,
      channelId: params.channel,
      accountId: params.accountId,
    },
    async (setup) => {
      if ("error" in setup) {
        return { success: false, error: setup.error };
      }

      const target = resolveTtsSynthesisTarget(params.channel);
      const run = (signal?: AbortSignal): Promise<TtsSynthesisResult> =>
        executeTtsProviderAttempts({
          ...setup,
          isTalk,
          resolveFallbackApiKey,
          synthesisText,
          providerOverrides: params.overrides?.providerOverrides,
          timeoutMs: params.timeoutMs,
          signal,
          target,
          logLabel: "TTS",
          selectOperation: ({ resolvedProvider }) => ({
            kind: "ready",
            synthesize: (request) => resolvedProvider.provider.synthesize(request),
          }),
          buildSuccess: ({ synthesis, ...metadata }) => ({
            success: true,
            ...metadata,
            audioBuffer: synthesis.audioBuffer,
            outputFormat: synthesis.outputFormat,
            voiceCompatible: synthesis.voiceCompatible,
            fileExtension: synthesis.fileExtension,
            target,
          }),
        });
      const signal = params.signal;
      return await (signal
        ? withCommandProcessScope(async () => {
            const work = new AsyncWorkScope();
            try {
              return await work.track(() => runWithTrackedCancellation(signal, run));
            } finally {
              await AsyncWorkScope.runWhenAllIdle(
                () => [work],
                () => work.drain(),
              );
            }
          })
        : run());
    },
  );
}
