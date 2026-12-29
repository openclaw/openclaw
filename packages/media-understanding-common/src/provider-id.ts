const MEDIA_PROVIDER_ALIASES = new Map([
  ["gemini", "google"],
  ["minimax-cn", "minimax"],
  ["minimax-portal-cn", "minimax-portal"],
]);

export function normalizeMediaProviderId(id: string): string {
  const normalized = id.trim().toLowerCase();
  return MEDIA_PROVIDER_ALIASES.get(normalized) ?? normalized;
}

export function normalizeMediaExecutionProviderId(id: string): string {
  const normalized = id.trim().toLowerCase();
  return normalized === "gemini" ? "google" : normalized;
}
