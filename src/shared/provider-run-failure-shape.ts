export const API_KEY_EXPIRED_ERROR_CODE = "api_key_expired";
export const GATEWAY_CREDENTIAL_ERROR_CODE = "gateway_credential_missing";
export const GATEWAY_CREDENTIAL_ERROR_TITLE =
  "The credential gateway couldn't find credentials for this model provider.";
export const GATEWAY_CREDENTIAL_RECOVERY_GUIDANCE =
  "Add or reconnect the provider in your gateway or credential vault, then try again.";
export const GATEWAY_CREDENTIAL_COPY = {
  [GATEWAY_CREDENTIAL_ERROR_CODE]: `${GATEWAY_CREDENTIAL_ERROR_TITLE} ${GATEWAY_CREDENTIAL_RECOVERY_GUIDANCE}`,
  gateway_provider_not_in_session:
    "This provider is connected but isn’t included in the current credential gateway session. Add it to that session, then try again.",
};
const OVERRIDE_CODES = [
  API_KEY_EXPIRED_ERROR_CODE,
  "api_key_rejected",
  "free_tier_client_restricted",
  GATEWAY_CREDENTIAL_ERROR_CODE,
  "gateway_provider_not_in_session",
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
  | "connection";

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
