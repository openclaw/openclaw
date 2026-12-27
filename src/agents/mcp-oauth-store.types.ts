import type {
  OAuthDiscoveryState,
  OAuthClientInformationMixed,
  OAuthTokens,
} from "@modelcontextprotocol/client";

type McpOAuthDiscoveryState = OAuthDiscoveryState & { issuerVerified?: true };

export type McpOAuthSession = { agentId: string; sessionKey: string };

export type McpOAuthStore = {
  authorizationId?: string;
  credentialState?: "uninitialized" | "cleared";
  clientInformation?: OAuthClientInformationMixed;
  preRegisteredClient?: true;
  tokens?: OAuthTokens;
  refreshClaim?: string;
  tokenExpiresAt?: number;
  tokensAuthorizationServerUrl?: string;
  codeVerifier?: string;
  discoveryState?: McpOAuthDiscoveryState;
  lastAuthorizationUrl?: string;
  redirectUrl?: string;
  authorizationSession?: McpOAuthSession & { state: string };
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
      session?: McpOAuthSession;
    }
  | { kind: "discoveryState"; discoveryState: McpOAuthDiscoveryState }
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
