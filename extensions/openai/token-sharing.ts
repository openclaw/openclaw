export const TOKEN_SHARING_AUTH_FLOW = "chatgpt-token-sharing";
export const IDENTITY_AUTH_FLOW = "chatgpt-identity";
export const TOKEN_SHARING_RESOURCE = "https://api.openai.com/v1";
export const TOKEN_SHARING_ISSUER = "https://auth.openai.com";
export const TOKEN_SHARING_REDIRECT_URI = "http://localhost:0/auth/callback";
export const TOKEN_SHARING_SCOPE =
  "openid email profile resource.invoke chatgpt.tokens.use.direct offline_access";
export const TOKEN_SHARING_LEGACY_SCOPE =
  "openid resource.invoke chatgpt.tokens.use.direct offline_access";

export const TOKEN_SHARING_CLIENT_ID = "dynamic_agent_client";

export function isSIWCAuthFlow(authFlow: string | undefined): boolean {
  return authFlow === TOKEN_SHARING_AUTH_FLOW || authFlow === IDENTITY_AUTH_FLOW;
}
