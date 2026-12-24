export const DEFAULT_ANTHROPIC_BASE_URL = "https://api.anthropic.com";

export function resolveAnthropicBaseUrl(baseUrl?: string): string {
  return baseUrl?.trim() || process.env.ANTHROPIC_BASE_URL?.trim() || DEFAULT_ANTHROPIC_BASE_URL;
}

export function isOfficialAnthropicMessagesEndpoint(baseUrl?: string): boolean {
  return (
    URL.parse(resolveAnthropicMessagesUrl(baseUrl))?.href ===
    DEFAULT_ANTHROPIC_BASE_URL + "/v1/messages"
  );
}

export function resolveAnthropicMessagesUrl(baseUrl?: string): string {
  const normalized = resolveAnthropicBaseUrl(baseUrl).replace(/\/+$/, "");
  return normalized.endsWith("/v1") ? `${normalized}/messages` : `${normalized}/v1/messages`;
}
