import { raceWithTimeout, sleepWithAbort } from "@openclaw/retry";
import { fetchControlUiResource } from "../../../app/browser-http.ts";
import { configuredUiTimeoutMs, resolveUiTimeoutMs } from "../../../lib/ui-timeouts.ts";

export type ChatMediaPlaybackMode = "native" | "transcode";

const CHAT_MEDIA_PLAYBACK_RETRY_DELAYS_MS = [
  2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 20_000,
] as const;
const CHAT_MEDIA_PLAYBACK_REQUEST_TIMEOUT_MS = 30_000;
const CHAT_MEDIA_PLAYBACK_MAX_WAIT_MS = 120_000;

type ChatMediaPlaybackReadiness = "ready" | "unavailable" | "aborted";

export function appendChatMediaPlaybackParam(source: string): string {
  const trimmed = source.trim();
  if (!trimmed) {
    return trimmed;
  }
  const hashIndex = trimmed.indexOf("#");
  const hash = hashIndex === -1 ? "" : trimmed.slice(hashIndex);
  const withoutHash = hashIndex === -1 ? trimmed : trimmed.slice(0, hashIndex);
  const queryIndex = withoutHash.indexOf("?");
  const path = queryIndex === -1 ? withoutHash : withoutHash.slice(0, queryIndex);
  const params = new URLSearchParams(queryIndex === -1 ? "" : withoutHash.slice(queryIndex + 1));
  params.set("playback", "1");
  return `${path}?${params.toString()}${hash}`;
}

export function buildChatMediaFetchHeaders(authToken: string | null | undefined): Headers {
  const headers = new Headers();
  const token = authToken?.trim();
  if (token) {
    headers.set("Authorization", `Bearer ${token}`);
  }
  return headers;
}

export async function waitForChatMediaPlayback(params: {
  source: string;
  authToken?: string | null;
  signal: AbortSignal;
  onPending?: () => void;
}): Promise<ChatMediaPlaybackReadiness> {
  const headers = buildChatMediaFetchHeaders(params.authToken);
  headers.set("Accept", "audio/*, video/*");
  const waitMs = configuredUiTimeoutMs("ui.chat.media-playback-wait");
  const deadline = Date.now() + (waitMs ?? CHAT_MEDIA_PLAYBACK_MAX_WAIT_MS);
  const requestMs = resolveUiTimeoutMs(
    "ui.chat.media-playback-request",
    CHAT_MEDIA_PLAYBACK_REQUEST_TIMEOUT_MS,
  );

  for (let attempt = 0; ; attempt += 1) {
    if (params.signal.aborted) {
      return "aborted";
    }
    try {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        return "unavailable";
      }
      const playbackSource = params.source;
      const playbackHeaders = headers;
      const playbackSignal = params.signal;
      const playbackTimeoutMs = Math.min(requestMs, remainingMs);
      const controller = new AbortController();
      const response = await raceWithTimeout(
        () =>
          fetchControlUiResource(playbackSource, {
            method: "HEAD",
            headers: playbackHeaders,
            credentials: "same-origin",
            signal: controller.signal,
          }),
        playbackTimeoutMs,
        () => {
          const error = new DOMException("playback readiness request timed out", "TimeoutError");
          controller.abort(error);
          throw error;
        },
        {
          signal: playbackSignal,
          onAbort: (signal) => {
            const error =
              signal.reason instanceof Error
                ? signal.reason
                : new DOMException("playback preparation aborted", "AbortError");
            controller.abort(error);
            throw error;
          },
        },
      );
      if (response.status !== 202) {
        return response.ok ? "ready" : "unavailable";
      }
      params.onPending?.();
      const retryDelay =
        CHAT_MEDIA_PLAYBACK_RETRY_DELAYS_MS[attempt] ??
        (waitMs === undefined ? undefined : CHAT_MEDIA_PLAYBACK_RETRY_DELAYS_MS.at(-1));
      if (retryDelay === undefined) {
        return "unavailable";
      }
      const remainingAfterResponseMs = deadline - Date.now();
      if (remainingAfterResponseMs <= 0) {
        return "unavailable";
      }
      await sleepWithAbort(Math.min(retryDelay, remainingAfterResponseMs), params.signal);
    } catch {
      return params.signal.aborted ? "aborted" : "unavailable";
    }
  }
}
