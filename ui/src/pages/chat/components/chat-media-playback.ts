export type ChatMediaPlaybackMode = "native" | "transcode";

export function buildChatMediaFetchHeaders(authToken: string | null | undefined): Headers {
  const headers = new Headers();
  const token = authToken?.trim();
  if (token) {
    headers.set("Authorization", `Bearer ${token}`);
  }
  return headers;
}
