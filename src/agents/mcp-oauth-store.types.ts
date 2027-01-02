import type {
  OAuthDiscoveryState,
  OAuthClientInformationMixed,
  OAuthTokens,
} from "@modelcontextprotocol/client";

export const MCP_OAUTH_PENDING_STATE_TTL_MS = 10 * 60 * 1000;

export type McpOAuthStore = {
  authorizationId?: string;
  credentialState?: "uninitialized" | "cleared";
  clientInformation?: OAuthClientInformationMixed;
  tokens?: OAuthTokens;
  refreshClaim?: string;
  tokenExpiresAt?: number;
  tokensAuthorizationServerUrl?: string;
  codeVerifier?: string;
  discoveryState?: OAuthDiscoveryState;
  lastAuthorizationUrl?: string;
  redirectUrl?: string;
  pendingAuthorizationChallenge?: {
    resourceMetadataUrl?: string;
    scope?: string;
    requiresAuthorization?: true;
  };
};

export type McpOAuthMutation =
  | { kind: "clientInformation"; clientInformation: OAuthClientInformationMixed }
  | {
      kind: "tokens";
      tokens: OAuthTokens;
      tokenExpiresAt: number | undefined;
      replaceAuthorization?: boolean;
      refreshClaim?: string;
    }
  | { kind: "beginRefresh"; claim: string; refreshToken: string }
  | { kind: "restoreRefresh"; claim: string }
  | { kind: "ensureAuthorization" }
  | {
      kind: "authorizationRedirect";
      authorizationUrl: string;
      redirectUrl?: string;
      codeVerifier?: string;
    }
  | { kind: "discoveryState"; discoveryState: OAuthDiscoveryState }
  | {
      kind: "invalidate";
      scope: "all" | "client" | "tokens" | "verifier" | "discovery";
      suppressStoredTokens: boolean;
    }
  | { kind: "bindTokensIssuer" }
  | {
      kind: "authorizationChallenge";
      resourceMetadataUrl?: string;
      scope?: string;
      requiresAuthorization?: true;
      rejectedAccessToken?: string;
    }
  | { kind: "completeAuthorization" };
