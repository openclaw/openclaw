import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveTimerTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { convertPcmToMulaw8k } from "openclaw/plugin-sdk/realtime-voice";
import type { PluginRuntime } from "openclaw/plugin-sdk/runtime-store";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import type { VoiceCallTtsConfig } from "./config.js";

export type TelephonyTtsRuntime = Pick<
  PluginRuntime["tts"],
  "prepareTtsRequest" | "textToSpeechTelephony"
>;

export type TelephonyTtsProvider = Awaited<ReturnType<typeof createTelephonyTtsProvider>>;

const TELEPHONY_DEFAULT_TTS_TIMEOUT_MS = 8_000;

export function resolveTelephonyTtsTimeoutMs(cfg: OpenClawConfig): number {
  return resolveTimerTimeoutMs(
    cfg.tts?.timeoutMs,
    resolveTimeoutMs("plugin.voice-call.tts.synthesis", TELEPHONY_DEFAULT_TTS_TIMEOUT_MS, cfg),
  );
}

export async function createTelephonyTtsProvider(params: {
  coreConfig: OpenClawConfig;
  ttsOverride?: VoiceCallTtsConfig;
  runtime: TelephonyTtsRuntime;
  logger?: {
    warn?: (message: string) => void;
  };
}) {
  const { coreConfig, ttsOverride, runtime, logger } = params;
  const preparedConfig = await runtime.prepareTtsRequest({
    cfg: coreConfig,
    override: ttsOverride,
    text: "",
  });

  return {
    get synthesisTimeoutMs() {
      return resolveTelephonyTtsTimeoutMs(preparedConfig.cfg);
    },
    synthesizeForTelephony: async (text: string, callTts?: VoiceCallTtsConfig) => {
      const prepared = await runtime.prepareTtsRequest({
        cfg: preparedConfig.cfg,
        override: callTts,
        text,
      });
      const directives = prepared.directives;
      if (directives.warnings.length > 0) {
        logger?.warn?.(
          `[voice-call] Ignored telephony TTS directive overrides (${directives.warnings.join("; ")})`,
        );
      }
      const cleanText = directives.hasDirective
        ? directives.ttsText?.trim() || directives.cleanedText.trim()
        : text;
      const timeoutMs = resolveTelephonyTtsTimeoutMs(prepared.cfg);
      const result = await runtime.textToSpeechTelephony({
        text: cleanText,
        cfg:
          prepared.cfg.tts?.timeoutMs === undefined &&
          timeoutMs !== TELEPHONY_DEFAULT_TTS_TIMEOUT_MS
            ? { ...prepared.cfg, tts: { ...prepared.cfg.tts, timeoutMs } }
            : prepared.cfg,
        overrides: directives.overrides,
      });

      if (!result.success || !result.audioBuffer || !result.sampleRate) {
        throw new Error(result.error ?? "TTS conversion failed");
      }

      if (result.fallbackFrom && result.provider && result.fallbackFrom !== result.provider) {
        const attemptedChain =
          result.attemptedProviders && result.attemptedProviders.length > 0
            ? result.attemptedProviders.join(" -> ")
            : `${result.fallbackFrom} -> ${result.provider}`;
        logger?.warn?.(
          `[voice-call] Telephony TTS fallback used from=${result.fallbackFrom} to=${result.provider} attempts=${attemptedChain}`,
        );
      }

      const format = result.outputFormat?.trim().toLowerCase();
      const isRawMulaw = format === "raw-8khz-8bit-mono-mulaw" || format === "ulaw_8000";
      if (isRawMulaw && result.sampleRate === 8_000) {
        return result.audioBuffer;
      }
      const isPcm =
        !format ||
        format === "pcm" ||
        /^pcm[_-]\d+$/.test(format) ||
        (format.includes("raw") &&
          (format.includes("16bit") || format.includes("16-bit")) &&
          format.includes("pcm"));
      if (isPcm) {
        return convertPcmToMulaw8k(result.audioBuffer, result.sampleRate);
      }
      const outputFormat = result.outputFormat ?? "absent";
      const provider = result.provider ?? "unknown";
      throw Object.assign(
        new Error(
          `Unsupported telephony TTS output format "${outputFormat}" from provider "${provider}"`,
        ),
        { outputFormat, provider, name: "UnsupportedTelephonyTtsOutputFormatError" },
      );
    },
  };
}
