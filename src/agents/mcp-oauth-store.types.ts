import type {
  OAuthDiscoveryState,
  OAuthClientInformationMixed,
  OAuthTokens,
} from "@modelcontextprotocol/client";

export type McpOAuthStore = {
  /** Non-secret authorization incarnation; token refresh preserves it, reauthorization does not. */
  authorizationId?: string;
  /** Provenance for token-less rows that Doctor must interpret during legacy import. */
  credentialState?: "uninitialized" | "cleared";
  clientInformation?: OAuthClientInformationMixed;
  /** The operator supplied the registration. Older SDK-managed rows omit this field. */
  preRegisteredClient?: true;
  tokens?: OAuthTokens;
  /** A possibly consumed rotating grant cannot be replayed after owner exit. */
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
  | {
      kind: "clientInformation";
      clientInformation: OAuthClientInformationMixed;
      preRegisteredClient?: true;
    }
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
