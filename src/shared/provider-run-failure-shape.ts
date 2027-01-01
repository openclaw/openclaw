export const CLAUDE_FIVE_HOUR_LIMIT_CODE = "claude_five_hour_limit";
export const API_KEY_EXPIRED_ERROR_CODE = "api_key_expired";
export const OVERRIDE_CODES = [
  "api_key_rejected",
  API_KEY_EXPIRED_ERROR_CODE,
  "free_tier_client_restricted",
  "gateway_credential_missing",
  "gateway_provider_not_in_session",
  "invalid_provider_content_type",
  "item_conflict",
  "persistent_chain_lost",
] as const;

export const REQUEST_REASONS = [
  "auth",
  "auth_permanent",
  "format",
  "rate_limit",
  "overloaded",
  "billing",
  "server_error",
  "route_unavailable",
  "timeout",
  "tls_certificate",
  "context_overflow",
  "model_not_found",
  "session_expired",
  "empty_response",
] as const;

export type RequestFailureId =
  | (typeof REQUEST_REASONS)[number]
  | (typeof OVERRIDE_CODES)[number]
  | "connection"
  | "interrupted";

export const FREE_TIER_INLINE_TITLE =
  "You can use this model’s free tier only in the model provider’s own app.";
export const TLS_CERTIFICATE_INLINE_TITLE = "Couldn't connect securely to the AI service.";

export const PROVIDER_MODELS_TITLES = {
  auth: "Sign-in failed",
  auth_permanent: "Account rejected",
  billing: "Billing problem",
  [API_KEY_EXPIRED_ERROR_CODE]: "API key expired",
  api_key_rejected: "API key rejected",
  free_tier_client_restricted: "Free tier restricted",
} satisfies Partial<Record<RequestFailureId, string>>;
const MODELS_TITLES: Partial<Record<RequestFailureId, string>> = PROVIDER_MODELS_TITLES;

export type RequestFailureFacts = {
  reason?: unknown;
  status?: number;
  code?: unknown;
  providerRuntimeFailureKind?: unknown;
};

export function readStoredRequestFailureId(reason: unknown, code: unknown) {
  return (
    OVERRIDE_CODES.find((candidate) => candidate === code) ??
    REQUEST_REASONS.find((candidate) => candidate === reason)
  );
}

export type ProviderRunFailureCapabilities = {
  openModelsAvailable?: () => boolean;
  chooseModelAvailable?: boolean;
};

export function readProviderModelsTitle(id: RequestFailureId) {
  return MODELS_TITLES[id];
}

export function readTypedProviderInlineTitle(id: RequestFailureId) {
  return id === "tls_certificate" ? TLS_CERTIFICATE_INLINE_TITLE : undefined;
}
