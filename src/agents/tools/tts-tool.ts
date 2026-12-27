import { Type } from "typebox";
import { getRuntimeConfig } from "../../config/config.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { runWithGatewayDetachedWorkContinuation } from "../../process/gateway-work-admission.js";
import { runWithAsyncWorkResources } from "../../shared/async-work-resources.js";
import { createPermitPool } from "../../shared/permit-pool.js";
import { textToSpeech } from "../../tts/tts.js";
import type { AnyAgentTool } from "./common.js";
import { readPositiveIntegerParam, readToolStringParam } from "./common.js";
import { markCoreTtsToolResult } from "./tts-tool-result-provenance.js";

const speechWorkPermits = createPermitPool(8);

const TtsToolSchema = Type.Object({
  text: Type.String({ description: "Text to speak." }),
  channel: Type.Optional(Type.String({ description: "Channel id; output-format hint." })),
  timeoutMs: Type.Optional(
    Type.Integer({
      description: "Provider timeout ms.",
      minimum: 1,
    }),
  ),
});

function sanitizeTranscriptForToolContent(text: string): string {
  return text
    .replace(/\[\[/g, "[\u2060[")
    .replace(/^(\s*)(MEDIA:)/gim, "$1\u2060$2")
    .replace(/^([ \t]*)(`)(`{2,})/gm, "$1$2\u2060$3");
}

function runSpeechForTurn(params: Parameters<typeof textToSpeech>[0]) {
  return racePromiseWithAbortSignal(
    () =>
      runWithGatewayDetachedWorkContinuation(
        () =>
          runWithAsyncWorkResources(async (onAcquired) => {
            params.signal?.throwIfAborted();
            const release = speechWorkPermits.tryAcquire();
            if (!release) {
              throw new Error("Speech generation is busy. Use a text reply for now.");
            }
            onAcquired({ release, releaseBeforeResultWhenIdle: true });
            return textToSpeech(params);
          }),
        "tool:tts",
        params.signal,
      ),
    params.signal,
    (signal): unknown => signal.reason,
  );
}

export function createTtsTool(opts?: {
  config?: OpenClawConfig;
  agentChannel?: string;
  agentId?: string;
  agentAccountId?: string;
}): AnyAgentTool {
  return {
    label: "TTS",
    name: "tts",
    displaySummary: "Text to speech audio.",
    description:
      "Convert text to spoken audio (TTS) with the configured voice provider. Only explicit voice/speech/TTS intent or active TTS config; never ordinary text reply. Audio auto-delivered. After success follow reply instructions; no duplicate text/audio.",
    parameters: TtsToolSchema,
    execute: async (_toolCallId, args, signal = new AbortController().signal) => {
      const params = args as Record<string, unknown>;
      const text = readToolStringParam(params, "text", { required: true });
      const channel = readToolStringParam(params, "channel");
      const timeoutMs = readPositiveIntegerParam(params, "timeoutMs", {
        message: "timeoutMs must be a positive integer in milliseconds.",
      });
      const cfg = opts?.config ?? getRuntimeConfig();
      const result = await runSpeechForTurn({
        text,
        cfg,
        channel: channel ?? opts?.agentChannel,
        timeoutMs,
        signal,
        agentId: opts?.agentId,
        accountId: opts?.agentAccountId,
      });
      signal.throwIfAborted();

      if (result.success && result.audioPath) {
        return markCoreTtsToolResult(
          {
            content: [{ type: "text", text: `(spoken) ${sanitizeTranscriptForToolContent(text)}` }],
            details: {
              audioPath: result.audioPath,
              provider: result.provider,
              ...(timeoutMs !== undefined ? { timeoutMs } : {}),
              media: {
                mediaUrl: result.audioPath,
                trustedLocalMedia: true,
                ...(result.audioAsVoice ? { audioAsVoice: true } : {}),
              },
            },
          },
          [result.audioPath],
        );
      }

      throw new Error(result.error ?? "TTS conversion failed");
    },
  };
}
