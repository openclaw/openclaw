const REMOTE_MEDIA_URL_RE = /^(?:https?|mxc|buffer):\/\//i;

export function isPassThroughRemoteMediaSource(value: string | null | undefined): boolean {
  const normalized = value?.trim() ?? "";
  return REMOTE_MEDIA_URL_RE.test(normalized);
}
