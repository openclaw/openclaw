export const DEFAULT_ELEVENLABS_BASE_URL = "https://api.elevenlabs.io";

export function isValidElevenLabsVoiceId(voiceId: string): boolean {
  return /^[a-zA-Z0-9]{10,40}$/.test(voiceId);
}

function normalizeElevenLabsBaseUrlWithProtocols(
  baseUrl: string | undefined,
  allowedProtocols: readonly string[],
): string {
  const trimmed = baseUrl?.trim();
  if (!trimmed) {
    return DEFAULT_ELEVENLABS_BASE_URL;
  }
  const normalized = trimmed.replace(/\/+$/, "");
  const parsed = URL.parse(normalized);
  if (!parsed) {
    throw new Error("Invalid ElevenLabs baseUrl: value is not a valid URL");
  }
  if (!allowedProtocols.includes(parsed.protocol)) {
    throw new Error(
      `Invalid ElevenLabs baseUrl: unsupported scheme "${parsed.protocol}" (expected ${allowedProtocols.join(" or ")})`,
    );
  }
  return normalized;
}

export function normalizeElevenLabsBaseUrl(baseUrl?: string): string {
  return normalizeElevenLabsBaseUrlWithProtocols(baseUrl, ["http:", "https:"]);
}

export function normalizeElevenLabsRealtimeBaseUrl(baseUrl?: string): string {
  const url = new URL(
    normalizeElevenLabsBaseUrlWithProtocols(baseUrl, ["http:", "https:", "ws:", "wss:"]),
  );
  if (url.protocol === "http:" || url.protocol === "https:") {
    url.protocol = url.protocol === "http:" ? "ws:" : "wss:";
  }
  return url.toString().replace(/\/+$/, "");
}
