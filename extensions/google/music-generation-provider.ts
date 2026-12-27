import { detectMime, extensionForMime, normalizeMimeType } from "openclaw/plugin-sdk/media-mime";
import type {
  GeneratedMusicAsset,
  MusicGenerationProvider,
} from "openclaw/plugin-sdk/music-generation";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import {
  createProviderOperationDeadline,
  resolveProviderOperationTimeoutMs,
} from "openclaw/plugin-sdk/provider-http";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { canonicalizeGoogleProviderBase64 } from "./base64.js";
import type { GoogleGenerateContentResponse } from "./generate-content-response.js";
import { resolveGoogleGenerationApiKey } from "./generation-auth.js";
import {
  createGoogleMusicGenerationProviderMetadata,
  DEFAULT_GOOGLE_MUSIC_MODEL,
  GOOGLE_MAX_INPUT_IMAGES,
  GOOGLE_PRO_MUSIC_MODEL,
  LYRIA_4,
  resolveGoogleMusicSupportedFormats,
} from "./generation-provider-metadata.js";
import { createGoogleGenAI } from "./google-genai-runtime.js";
import { resolveGoogleGenerativeAiSdkHttpOptions } from "./src/google-api-base-url.js";

const DEFAULT_TIMEOUT_MS = 180_000;

function resolveTerminalNoAudioReason(payload: GoogleGenerateContentResponse): string | undefined {
  const blockReason = normalizeOptionalString(payload.promptFeedback?.blockReason);
  if (blockReason && !blockReason.endsWith("_UNSPECIFIED")) {
    return `prompt blocked (${blockReason})`;
  }
  for (const candidate of payload.candidates ?? []) {
    const finishReason = normalizeOptionalString(candidate.finishReason);
    if (finishReason && finishReason !== "STOP" && finishReason !== "FINISH_REASON_UNSPECIFIED") {
      return `generation stopped (${finishReason})`;
    }
  }
  return undefined;
}

export const googleMusicGenerationProvider: MusicGenerationProvider = {
  ...createGoogleMusicGenerationProviderMetadata(),
  async generateMusic(req) {
    const model = normalizeOptionalString(req.model) || DEFAULT_GOOGLE_MUSIC_MODEL;
    if (model === LYRIA_4 && req.inputImages?.length) {
      throw new Error("Lyria 4 does not accept reference images. Choose a Lyria 3 model.");
    }
    if ((req.inputImages?.length ?? 0) > GOOGLE_MAX_INPUT_IMAGES) {
      throw new Error(
        `Google music generation supports at most ${GOOGLE_MAX_INPUT_IMAGES} reference images.`,
      );
    }
    const apiKey = await resolveGoogleGenerationApiKey(req, "music-generation");

    if (req.format) {
      const supportedFormats = resolveGoogleMusicSupportedFormats(model);
      if (!supportedFormats.includes(req.format)) {
        throw new Error(
          `Google music generation model ${model} supports ${supportedFormats.join(", ")} output.`,
        );
      }
    }

    const configured = normalizeOptionalString(req.cfg?.models?.providers?.google?.baseUrl);
    const httpOptions = resolveGoogleGenerativeAiSdkHttpOptions(configured);
    const operationTimeoutMs =
      req.timeoutMs ??
      (model === LYRIA_4
        ? resolveTimeoutMs("plugin.google.lyria-4-music-generation", 300_000, req.cfg)
        : resolveTimeoutMs("plugin.google.music-generation", DEFAULT_TIMEOUT_MS, req.cfg));
    const deadline = createProviderOperationDeadline({
      timeoutMs: operationTimeoutMs,
      label: "Google music generation",
    });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const client = createGoogleGenAI({
        apiKey,
        httpOptions: {
          ...httpOptions,
          timeout: resolveProviderOperationTimeoutMs({
            deadline,
            defaultTimeoutMs: operationTimeoutMs,
          }),
        },
      });
      const parts = [req.prompt.trim()];
      const promptLyrics = normalizeOptionalString(req.lyrics);
      if (req.instrumental === true) {
        parts.push("Instrumental only. No vocals, no sung lyrics, no spoken word.");
      }
      if (promptLyrics) {
        parts.push(`Lyrics:\n${promptLyrics}`);
      }
      const response = (await client.models.generateContent({
        model,
        contents: [
          { text: parts.join("\n\n") },
          ...(req.inputImages ?? []).map((image) => ({
            inlineData: {
              mimeType: normalizeOptionalString(image.mimeType) || "image/png",
              data: image.buffer?.toString("base64") ?? "",
            },
          })),
        ],
        config: {
          responseModalities: ["AUDIO", "TEXT"],
        },
      })) as GoogleGenerateContentResponse;
      const lyrics: string[] = [];
      const tracks: GeneratedMusicAsset[] = [];
      for (const candidate of response.candidates ?? []) {
        for (const part of candidate.content?.parts ?? []) {
          const text = normalizeOptionalString(part.text);
          if (text) {
            lyrics.push(text);
            continue;
          }
          const inline = part.inlineData ?? part.inline_data;
          const data = normalizeOptionalString(inline?.data);
          if (!data) {
            continue;
          }
          const declared =
            normalizeOptionalString(inline?.mimeType) ?? normalizeOptionalString(inline?.mime_type);
          const canonicalAudio = canonicalizeGoogleProviderBase64(data);
          if (!canonicalAudio) {
            throw new Error("Generated music asset contains malformed base64 audio data");
          }
          const buffer = Buffer.from(canonicalAudio, "base64");
          let mimeType = declared ?? "audio/mpeg";
          // The requested format does not identify the audio returned by the model.
          const type = normalizeMimeType(declared);
          if (!type || type === "application/octet-stream" || type === "binary/octet-stream") {
            const detected = await detectMime({ buffer });
            if (detected === "audio/wav" || detected === "audio/mpeg") {
              mimeType = detected;
            }
          }
          const ext =
            extensionForMime(mimeType) ?? (model === GOOGLE_PRO_MUSIC_MODEL ? ".wav" : ".mp3");
          tracks.push({ buffer, mimeType, fileName: `track-${tracks.length + 1}${ext}` });
        }
      }
      if (tracks.length > 0) {
        return {
          tracks,
          ...(lyrics.length > 0 ? { lyrics } : {}),
          model,
          metadata: {
            inputImageCount: req.inputImages?.length ?? 0,
            instrumental: req.instrumental === true,
            ...(normalizeOptionalString(req.lyrics) ? { requestedLyrics: true } : {}),
            ...(req.format ? { requestedFormat: req.format } : {}),
          },
        };
      }
      const terminalReason = resolveTerminalNoAudioReason(response);
      if (terminalReason) {
        throw new Error(`Google music generation returned no audio: ${terminalReason}`);
      }
    }
    throw new Error("Google music generation response missing audio data");
  },
};
