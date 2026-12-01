type ModelRoute = {
  provider: string;
  id: string;
  api?: string | null;
  baseUrl?: string | null;
};

// Live-probed API-key route. No Vertex, proxies, plan OAuth, or Gemini Live.
const nativeAudioRoutes: readonly ModelRoute[] = [
  {
    provider: "google",
    id: "gemini-3.1-flash-lite",
    api: "google-interactions",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
  },
  {
    provider: "google",
    id: "gemini-3.1-flash-lite",
    api: "google-interactions",
    baseUrl: "https://generativelanguage.googleapis.com",
  },
];

/** Capability only: callers still have to enforce runtime and credential selection. */
export function routeAdmitsNativeAudio(route: ModelRoute): boolean {
  const baseUrl = route.baseUrl?.trim().replace(/\/+$/, "");
  return nativeAudioRoutes.some(
    (entry) =>
      route.provider === entry.provider &&
      route.id === entry.id &&
      route.api === entry.api &&
      baseUrl === entry.baseUrl,
  );
}

export const NATIVE_AUDIO_MIME_TYPES: ReadonlySet<string> = new Set([
  "audio/mp4",
  "audio/ogg",
  "audio/wav",
  "audio/webm",
]);
