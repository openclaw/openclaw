import { canonicalizeBase64 } from "@openclaw/media-core/base64";
import { detectMime, extensionForMime } from "@openclaw/media-core/mime";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  downloadGeneratedMediaAsset,
  readGeneratedMediaBuffer,
  type GeneratedMediaResponseHandle,
} from "../media-generation/provider-assets.js";
import type { ProviderOperationDeadline } from "../media-understanding/shared.js";
import type { GeneratedMusicAsset } from "./types.js";

type GeneratedMusicFileCandidate = {
  url: string;
  mimeType?: string;
  fileName?: string;
};

type GeneratedMusicResponseHandle = GeneratedMediaResponseHandle & {
  mimeType?: string;
};

function normalizeSpecificAudioMimeType(value: unknown): string | undefined {
  const mimeType = normalizeOptionalString(value)?.split(";")[0]?.trim().toLowerCase();
  if (!mimeType || mimeType === "application/octet-stream" || mimeType === "binary/octet-stream") {
    return undefined;
  }
  return mimeType;
}

export function extractGeneratedMusicFileCandidates(
  payload: unknown,
  keys: readonly string[] = ["audio", "audio_file"],
): GeneratedMusicFileCandidate[] {
  if (!isRecord(payload)) {
    return [];
  }
  const candidates: GeneratedMusicFileCandidate[] = [];
  for (const key of keys) {
    const value = payload[key];
    if (typeof value === "string") {
      const url = normalizeOptionalString(value);
      if (url) {
        candidates.push({ url });
      }
      continue;
    }
    if (!isRecord(value)) {
      continue;
    }
    const url = normalizeOptionalString(value.url);
    if (!url) {
      continue;
    }
    const mimeType = normalizeOptionalString(value.content_type);
    const fileName = normalizeOptionalString(value.file_name);
    candidates.push({
      url,
      ...(mimeType ? { mimeType } : {}),
      ...(fileName ? { fileName } : {}),
    });
  }
  return candidates;
}

export function generatedMusicAssetFromBase64(params: {
  base64: string;
  mimeType: string;
  index?: number;
  fileName?: string;
}): GeneratedMusicAsset {
  const canonicalAudio = canonicalizeBase64(params.base64);
  if (!canonicalAudio) {
    throw new Error("Generated music asset contains malformed base64 audio data");
  }
  const ext = extensionForMime(params.mimeType)?.replace(/^\./u, "") || "mp3";
  return {
    buffer: Buffer.from(canonicalAudio, "base64"),
    mimeType: params.mimeType,
    fileName: params.fileName ?? `track-${(params.index ?? 0) + 1}.${ext}`,
  };
}

export async function downloadGeneratedMusicAsset(params: {
  candidate: GeneratedMusicFileCandidate;
  timeoutMs: number;
  fetchFn: typeof fetch;
  provider: string;
  requestFailedMessage: string;
  index?: number;
  maxBytes?: number;
  validateBinaryResponse?: boolean;
  chunkTimeoutMs?: number;
  includeSourceUrl?: boolean;
  fetchResponse?: (params: {
    deadline: ProviderOperationDeadline;
    timeoutMs: () => number;
  }) => Promise<GeneratedMusicResponseHandle>;
}): Promise<GeneratedMusicAsset> {
  const label = `${params.provider} generated music download`;
  return await downloadGeneratedMediaAsset({
    url: params.candidate.url,
    timeoutMs: params.timeoutMs,
    defaultTimeoutMs: params.timeoutMs,
    fetchFn: params.fetchFn,
    provider: params.provider,
    label,
    requestFailedMessage: params.requestFailedMessage,
    fetchResponse: params.fetchResponse,
    readAsset: async ({ handle, deadline, timeoutMs }) => {
      const declared =
        ("mimeType" in handle ? handle.mimeType : undefined) ??
        normalizeSpecificAudioMimeType(handle.response.headers.get("content-type")) ??
        normalizeSpecificAudioMimeType(params.candidate.mimeType);
      const buffer = await readGeneratedMediaBuffer(handle.response, {
        kind: "audio",
        label: deadline.label,
        maxBytes: params.maxBytes,
        validateBinaryResponse: params.validateBinaryResponse,
        readOptions: {
          chunkTimeoutMs: params.chunkTimeoutMs,
          timeoutMs,
          onTimeout: ({ timeoutMs: bodyTimeoutMs }) =>
            new Error(`${label} timed out after ${deadline.timeoutMs ?? bodyTimeoutMs}ms`),
        },
      });
      const detected = declared === undefined ? await detectMime({ buffer }) : undefined;
      const mimeType = declared ?? (detected?.startsWith("audio/") ? detected : "audio/mpeg");
      const ext = extensionForMime(mimeType)?.replace(/^\./u, "") || "mp3";
      return {
        buffer,
        mimeType,
        fileName: params.candidate.fileName ?? `track-${(params.index ?? 0) + 1}.${ext}`,
        ...(params.includeSourceUrl === false ? {} : { metadata: { url: params.candidate.url } }),
      };
    },
  });
}
