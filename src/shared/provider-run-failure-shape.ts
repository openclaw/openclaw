export const API_KEY_EXPIRED_ERROR_CODE = "api_key_expired";
const OVERRIDE_CODES = [
  API_KEY_EXPIRED_ERROR_CODE,
  "api_key_rejected",
  "free_tier_client_restricted",
  "item_conflict",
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

export type RequestFailureId = (typeof REQUEST_REASONS)[number] | (typeof OVERRIDE_CODES)[number];

export const INLINE_PROVIDER_FAILURE_TITLES = {
  auth: "Couldn't sign in to the AI service.",
  auth_permanent: "The AI service isn't accepting your login.",
  rate_limit: "The AI service needs a short break.",
  tls_certificate: "Couldn't connect securely to the AI service.",
  free_tier_client_restricted:
    "You can use this model’s free tier only in the model provider’s own app.",
};

export const PROVIDER_MODELS_TITLES = {
  auth: "Sign-in failed",
  auth_permanent: "Account rejected",
  billing: "Billing problem",
  [API_KEY_EXPIRED_ERROR_CODE]: "API key expired",
  api_key_rejected: "API key rejected",
  free_tier_client_restricted: "Free tier restricted",
} satisfies Partial<Record<RequestFailureId, string>>;
const MODELS_TITLES: Partial<Record<RequestFailureId, string>> = PROVIDER_MODELS_TITLES;

export type RequestFailureFacts = { reason?: unknown; status?: number; code?: unknown };

export function readRequestFailureId({ reason, status, code }: RequestFailureFacts) {
  const classified = reason === "timeout" && (status ?? 0) >= 500 ? "server_error" : reason;
  return (
    OVERRIDE_CODES.find((candidate) => candidate === code) ??
    REQUEST_REASONS.find((candidate) => candidate === classified)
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
  return id === "tls_certificate" ? INLINE_PROVIDER_FAILURE_TITLES[id] : undefined;
}
