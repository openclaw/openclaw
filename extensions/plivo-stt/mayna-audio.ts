import type {
  AudioTranscriptionRequest,
  AudioTranscriptionResult,
} from "openclaw/plugin-sdk/media-understanding";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  DEFAULT_MAYNA_MODEL,
  PLIVO_API_HOSTNAME,
  PLIVO_API_ORIGIN,
  applyMaynaLanguageParams,
  normalizeMaynaKeyterms,
  normalizeMaynaLanguage,
  normalizeMaynaLanguageList,
  plivoBasicAuth,
  resolvePlivoCredentialsFromApiKey,
} from "./mayna-shared.js";

// Mayna batch accepts WAV, MP3 and raw linear16/mulaw/alaw. Ogg, WebM, FLAC and MP4 are rejected.
const MAYNA_UNSUPPORTED_MIME = /^(audio|video)\/(ogg|opus|webm|flac|x-flac|mp4|m4a|x-m4a|aac)\b/i;
// Batch upload limit for raw audio in the request body.
export const MAYNA_BATCH_MAX_BYTES = 10_000_000;

/** Joins the per-channel transcripts of a Mayna Transcription object. */
export function readMaynaTranscript(payload: Record<string, unknown>): string | undefined {
  if (!Array.isArray(payload.channels)) {
    return undefined;
  }
  const transcripts: string[] = [];
  for (const rawChannel of payload.channels) {
    const channel = asOptionalRecord(rawChannel);
    if (!channel || typeof channel.transcript !== "string") {
      throw new Error("Audio transcription failed: malformed JSON response");
    }
    transcripts.push(channel.transcript.trim());
  }
  // An empty string is a valid result: the audio had no speech.
  return transcripts.length ? transcripts.filter(Boolean).join("\n\n") : undefined;
}

export async function transcribeMaynaAudio(
  params: AudioTranscriptionRequest,
): Promise<AudioTranscriptionResult> {
  const { assertOkOrThrowHttpError, readProviderJsonObjectResponse, requireTranscriptionText } =
    await import("openclaw/plugin-sdk/provider-http");
  const { fetchWithSsrFGuard } = await import("openclaw/plugin-sdk/ssrf-runtime");

  const mime = params.mime ?? "application/octet-stream";
  if (MAYNA_UNSUPPORTED_MIME.test(mime)) {
    throw new Error(
      `Plivo Mayna can't transcribe ${mime} audio. Convert it to WAV or MP3 first, or pick another transcription provider for this channel.`,
    );
  }
  if (params.buffer.byteLength > MAYNA_BATCH_MAX_BYTES) {
    throw new Error("Plivo Mayna batch transcription accepts up to 10 MB of audio");
  }

  const credentials = resolvePlivoCredentialsFromApiKey(params.apiKey);
  if (!credentials) {
    throw new Error("Plivo auth ID and auth token missing (PLIVO_AUTH_ID, PLIVO_AUTH_TOKEN)");
  }

  const model = params.model?.trim() || DEFAULT_MAYNA_MODEL;
  // The host can pass a base URL, headers and auth inherited from another audio provider's
  // section. Ignore them, so the Plivo credentials and the audio only ever go to Plivo.
  const headers = new Headers({
    authorization: plivoBasicAuth(credentials),
    "content-type": mime,
  });
  const url = new URL(`${PLIVO_API_ORIGIN}/v1/Account/${credentials.authId}/STT/`);
  url.searchParams.set("model", model);
  const query = params.query ?? {};
  applyMaynaLanguageParams(url.searchParams, {
    language: normalizeMaynaLanguage(params.language ?? query.language),
    languages: normalizeMaynaLanguageList(query.languages ?? query.mayna_languages),
    keyterms: normalizeMaynaKeyterms(query.keyterms ?? query.keyterm),
  });

  const { response: res, release } = await fetchWithSsrFGuard({
    url: url.toString(),
    init: { method: "POST", headers, body: new Uint8Array(params.buffer) },
    ...(params.fetchFn ? { fetchImpl: params.fetchFn } : {}),
    timeoutMs: params.timeoutMs,
    signal: params.signal,
    requireHttps: true,
    // Also stops a redirect from carrying the request to another host.
    policy: { hostnameAllowlist: [PLIVO_API_HOSTNAME] },
    auditContext: "plivo.stt",
  });
  try {
    await assertOkOrThrowHttpError(res, "Audio transcription failed", { requestHeaders: headers });
    const payload = await readProviderJsonObjectResponse(res, "Audio transcription failed", {
      requestHeaders: headers,
    });
    const text = requireTranscriptionText(
      readMaynaTranscript(payload),
      "Audio transcription response missing transcript",
    );
    return { text, model };
  } finally {
    await release();
  }
}
