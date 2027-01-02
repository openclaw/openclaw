import type {
  OAuthDiscoveryState,
  OAuthClientInformationMixed,
  OAuthTokens,
} from "@modelcontextprotocol/client";

export type McpOAuthScopeLimit = readonly string[];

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
  pendingClientInformation?: OAuthClientInformationMixed;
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
      clientInformation?: OAuthClientInformationMixed;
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
