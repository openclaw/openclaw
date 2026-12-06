/** Separate Gateway credentials from an HTTP reverse proxy's Authorization header. */
export const GATEWAY_HTTP_AUTHORIZATION_HEADER = "X-OpenClaw-Gateway-Authorization";
/** Sent only after the dedicated-header credential itself has been verified. */
export const GATEWAY_HTTP_AUTHORIZATION_ACCEPTED_HEADER =
  "X-OpenClaw-Gateway-Authorization-Accepted";
export const GATEWAY_HTTP_AUTHORIZATION_ACCEPTED_VALUE = "v1";
