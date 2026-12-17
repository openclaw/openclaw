export function formatModelTransportDebugUrl(rawUrl: string): string {
  const parsed = URL.parse(rawUrl);
  if (!parsed) {
    return "<invalid-url>";
  }
  parsed.username = "";
  parsed.password = "";
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString();
}

export function formatModelTransportDebugBaseUrl(rawUrl: string | undefined): string {
  return rawUrl ? formatModelTransportDebugUrl(rawUrl) : "default";
}
