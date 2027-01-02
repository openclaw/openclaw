import { isDeepStrictEqual } from "node:util";
import type {
  OAuthClientProvider,
  OAuthClientMetadata,
  OAuthTokens,
  FetchLike,
} from "@modelcontextprotocol/client";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { OpenClawStateAsyncLeaseContext } from "../state/openclaw-state-lease.js";
import type { OpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.types.js";
import {
  hasRegisteredOAuthRedirect,
  mcpOAuthMetadataClientId,
  resolveMcpOAuthCallbackRelay,
} from "./mcp-oauth-callback-relay.js";
import type { McpOAuthIdentity } from "./mcp-oauth-identity.js";
import type { McpOAuthRefreshBoundary } from "./mcp-oauth-refresh-boundary.js";
import {
  applyMcpOAuthScopeLimit,
  confirmMcpOAuthGrantedScope,
  createMcpOAuthState,
  registrationCoversMcpOAuthScopeLimit,
  resolveMcpOAuthRefreshScope,
  resolveMcpOAuthScopeLimit,
} from "./mcp-oauth-scope-limit.js";
import { hasMcpOAuthIssuer, projectMcpOAuthCredentialsStatus } from "./mcp-oauth-status.js";
import { mcpOAuthAuthorizationRequiredError } from "./mcp-oauth-store.authorization.js";
import { readMcpOAuthStore, mutateMcpOAuthStore, type McpOAuthStore } from "./mcp-oauth-store.js";
import {
  MCP_OAUTH_DEFAULT_REDIRECT_URL,
  resolveMcpOAuthAttemptClient,
} from "./mcp-oauth-store.mutations.js";
import type { McpOAuthMutation, McpOAuthScopeLimit } from "./mcp-oauth-store.types.js";

export type McpOAuthConfig = {
  scope?: unknown;
  strictScope?: unknown;
  redirectUrl?: unknown;
  clientMetadataUrl?: unknown;
};

export type McpOAuthLoginLifecycle = {
  signal: AbortSignal;
  assertCurrent: () => void;
  onAuthorizationPublished: (state: string) => void;
  beforeTokensSaved: () => void;
  onTokensSaved: () => void;
};

const MAX_AUTHORIZATION_URL_LENGTH = 8_192;

export class McpOAuthCredentialsRetainedError extends Error {
  constructor() {
    super("Existing authentication was retained. Use the CLI sign-in flow.");
    this.name = "McpOAuthCredentialsRetainedError";
  }
}

export class McpOAuthRegistrationUnavailableError extends Error {
  constructor(uncovered: "callback" | "scope") {
    super(
      uncovered === "callback"
        ? "This sign-in uses a different callback address from your existing connection, and the service does not let OpenClaw register it. Your existing connection was kept. Sign in the way you first connected, or ask the provider to support dynamic client registration."
        : "This sign-in asks for permissions that OpenClaw's registration with the service does not cover, and the service does not let OpenClaw register again. Your existing connection was kept. Ask the provider to allow these permissions or to support dynamic client registration.",
    );
    this.name = "McpOAuthRegistrationUnavailableError";
  }
}

export class McpOAuthReplacementClientRequiredError extends Error {
  constructor() {
    super("The saved OAuth client cannot be used for this sign-in.");
    this.name = "McpOAuthReplacementClientRequiredError";
  }
}

function resolveTokenExpiresAt(tokens: OAuthTokens): number | undefined {
  const expiresIn = tokens.expires_in;
  return typeof expiresIn === "number" && Number.isFinite(expiresIn)
    ? Date.now() + expiresIn * 1000
    : undefined;
}

function canReuseStoredTokens(store: McpOAuthStore): boolean {
  const discoveredIssuer = store.discoveryState?.authorizationServerUrl;
  return (
    !store.tokens?.refresh_token ||
    discoveredIssuer === undefined ||
    (store.tokensAuthorizationServerUrl !== undefined &&
      discoveredIssuer === store.tokensAuthorizationServerUrl)
  );
}

function resolveOAuthRedirectUrl(config: McpOAuthConfig, store: McpOAuthStore = {}): string {
  return (
    normalizeOptionalString(config.redirectUrl) ??
    normalizeOptionalString(store.redirectUrl) ??
    MCP_OAUTH_DEFAULT_REDIRECT_URL
  );
}

export function withMcpOAuthLeaseSignal(
  fetchFn: FetchLike | undefined,
  leaseSignal: AbortSignal,
  assertCurrent?: () => void,
): FetchLike {
  const baseFetch: FetchLike = fetchFn ?? ((url, init) => fetch(url, init));
  return async (url, init) => {
    assertCurrent?.();
    const requestSignal = init?.signal;
    const signal = requestSignal ? AbortSignal.any([requestSignal, leaseSignal]) : leaseSignal;
    const response = await baseFetch(url, { ...init, signal });
    assertCurrent?.();
    return response;
  };
}

export async function createMcpOAuthClientProvider(params: {
  identity: McpOAuthIdentity;
  config?: McpOAuthConfig;
  allowAuthorizationRedirect?: boolean;
  allowCallbackRelay?: boolean;
  suppressStoredTokens?: boolean;
  retainStoredCredentials?: boolean;
  forceReauthorization?: boolean;
  replaceAuthorization?: boolean;
  exchangesCode?: boolean;
  lease: OpenClawStateAsyncLeaseContext;
  login?: McpOAuthLoginLifecycle;
  storeContext: OpenClawStateWorkerContext;
  refreshBoundary?: McpOAuthRefreshBoundary;
}): Promise<OAuthClientProvider> {
  const config = params.config ?? {};
  const storeKey = params.identity.storeKey;
  const storeContext = params.storeContext;
  const clientMetadataUrl = normalizeOptionalString(config.clientMetadataUrl);
  const scopeLimit = resolveMcpOAuthScopeLimit(config);
  let selectedMetadataClientId: string | undefined;
  let callbackRelayUrl: string | undefined;
  let preparedVerifier: string | undefined;
  let preparedClient: McpOAuthStore["clientInformation"];
  let consentNeedsNewClient = false;
  const consentLimit =
    params.allowAuthorizationRedirect === true && !params.exchangesCode ? scopeLimit : undefined;
  let prepared: { redirectUrl?: string } | { error: unknown } = {};
  const readStore = async () => {
    params.login?.assertCurrent();
    const store = applyMcpOAuthScopeLimit(
      await readMcpOAuthStore(storeKey, storeContext),
      scopeLimit,
    );
    params.login?.assertCurrent();
    await params.lease.assertOwned();
    params.login?.assertCurrent();
    prepared = { redirectUrl: store.redirectUrl };
    return store;
  };
  await readStore();
  params.login?.assertCurrent();
  const updateStore = async (
    mutation: McpOAuthMutation,
    options: { beforeCommit?: () => void; onAcknowledged?: () => void } = {},
  ) => {
    params.login?.assertCurrent();
    const authority = params.login
      ? { assertCurrent: params.login.assertCurrent, beforeCommit: options.beforeCommit }
      : undefined;
    try {
      const { store } = await mutateMcpOAuthStore(
        { storeKey, lease: params.lease, context: storeContext },
        mutation,
        authority,
      );
      options.onAcknowledged?.();
      params.login?.assertCurrent();
      prepared = { redirectUrl: store.redirectUrl };
      return store;
    } catch (error) {
      prepared = { error };
      throw error;
    }
  };
  const preparedStore = () => {
    if ("error" in prepared) {
      throw prepared.error;
    }
    return prepared;
  };
  const assertAuthorizationRedirectAllowed = () => {
    params.login?.assertCurrent();
    if (params.allowAuthorizationRedirect !== true) {
      throw mcpOAuthAuthorizationRequiredError(params.identity, storeContext.admission);
    }
  };
  const confirmGrantedScope = async (tokens: OAuthTokens, limit: McpOAuthScopeLimit) => {
    const store = await readStore();
    const refresh = params.refreshBoundary?.claim ? params.refreshBoundary : undefined;
    const requested = refresh
      ? refresh.requestedScope
      : (URL.parse(store.lastAuthorizationUrl ?? "")?.searchParams.get("scope") ?? undefined);
    return confirmMcpOAuthGrantedScope(
      params.identity,
      limit,
      requested,
      refresh ? (refresh.reportedScope ?? refresh.requestedScope) : tokens.scope,
      refresh ? "refresh" : "browser",
    );
  };
  return {
    get redirectUrl() {
      const direct = resolveOAuthRedirectUrl(config, preparedStore());
      return callbackRelayUrl ?? direct;
    },
    clientMetadataUrl,
    ...(scopeLimit && !scopeLimit.includes("offline_access")
      ? { skipOfflineAccessConsentPrompt: true }
      : {}),
    ...(scopeLimit
      ? {
          scopeForRefresh: (tokens: OAuthTokens) =>
            resolveMcpOAuthRefreshScope(scopeLimit, tokens.scope),
        }
      : {}),
    get clientMetadata(): OAuthClientMetadata {
      const redirectUrl = resolveOAuthRedirectUrl(config, preparedStore());
      const scope = scopeLimit?.join(" ") ?? normalizeOptionalString(config.scope);
      return {
        client_name: "OpenClaw MCP",
        client_uri: "https://openclaw.ai",
        logo_uri: "https://openclaw.ai/apple-touch-icon.png",
        redirect_uris: [redirectUrl],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        ...(scope ? { scope } : {}),
      };
    },
    async state() {
      assertAuthorizationRedirectAllowed();
      if (params.login && !params.suppressStoredTokens && !params.forceReauthorization) {
        const store = await readStore();
        params.login.assertCurrent();
        if (
          store.tokens?.access_token &&
          hasMcpOAuthIssuer(store.tokens) &&
          (!store.refreshClaim || store.refreshClaim === params.refreshBoundary?.claim) &&
          store.pendingAuthorizationChallenge?.requiresAuthorization !== true &&
          (store.tokenExpiresAt === undefined || store.tokenExpiresAt > Date.now())
        ) {
          throw new Error(
            "Existing authentication could not be refreshed. Use the CLI sign-in flow.",
          );
        }
      }
      if (consentNeedsNewClient) {
        throw new McpOAuthReplacementClientRequiredError();
      }
      if (
        params.allowCallbackRelay &&
        clientMetadataUrl &&
        selectedMetadataClientId === clientMetadataUrl
      ) {
        callbackRelayUrl = await resolveMcpOAuthCallbackRelay(
          clientMetadataUrl,
          resolveOAuthRedirectUrl(config, preparedStore()),
          params.login
            ? AbortSignal.any([params.lease.signal, params.login.signal])
            : params.lease.signal,
        );
        params.lease.assertCurrent();
        params.login?.assertCurrent();
      }
      return createMcpOAuthState(scopeLimit);
    },
    async clientInformation() {
      const store = await readStore();
      params.login?.assertCurrent();
      if (!canReuseStoredTokens(store)) {
        assertAuthorizationRedirectAllowed();
      }
      const clientInformation = params.exchangesCode
        ? resolveMcpOAuthAttemptClient(store)
        : store.clientInformation;
      if (clientInformation && !hasMcpOAuthIssuer(clientInformation)) {
        assertAuthorizationRedirectAllowed();
        return undefined;
      }
      const clientInUse =
        !params.forceReauthorization &&
        store.tokens !== undefined &&
        (params.allowAuthorizationRedirect !== true ||
          projectMcpOAuthCredentialsStatus(store).state === "authorized");
      const registration =
        clientInformation &&
        "redirect_uris" in clientInformation &&
        Array.isArray(clientInformation.redirect_uris)
          ? clientInformation
          : undefined;
      const coversCallback =
        !registration ||
        hasRegisteredOAuthRedirect(
          registration.redirect_uris,
          resolveOAuthRedirectUrl(config, store),
        );
      const coversConsent =
        coversCallback && registrationCoversMcpOAuthScopeLimit(consentLimit, registration?.scope);
      consentNeedsNewClient = consentLimit !== undefined && clientInUse && !coversConsent;
      if (!clientInUse && !coversConsent) {
        const metadata = store.discoveryState?.authorizationServerMetadata;
        if (
          consentLimit &&
          store.tokens &&
          metadata &&
          !metadata.registration_endpoint &&
          !(clientMetadataUrl && metadata.client_id_metadata_document_supported)
        ) {
          throw new McpOAuthRegistrationUnavailableError(coversCallback ? "scope" : "callback");
        }
        return undefined;
      }
      selectedMetadataClientId = mcpOAuthMetadataClientId(clientInformation);
      return clientInformation;
    },
    async saveClientInformation(clientInformation) {
      if (consentLimit && (await readStore()).tokens) {
        preparedClient = clientInformation;
        consentNeedsNewClient = false;
      } else {
        await updateStore({ kind: "clientInformation", clientInformation });
      }
      selectedMetadataClientId = mcpOAuthMetadataClientId(clientInformation);
      params.login?.assertCurrent();
    },
    async tokens() {
      if (params.suppressStoredTokens || preparedClient) {
        params.login?.assertCurrent();
        await params.lease.assertOwned();
        params.login?.assertCurrent();
        return undefined;
      }
      const store = await readStore();
      params.login?.assertCurrent();
      if (store.refreshClaim && store.refreshClaim !== params.refreshBoundary?.claim) {
        if (params.allowAuthorizationRedirect) {
          return undefined;
        }
        throw mcpOAuthAuthorizationRequiredError(
          params.identity,
          storeContext.admission,
          "uncertainRefresh",
        );
      }
      return hasMcpOAuthIssuer(store.tokens) && canReuseStoredTokens(store)
        ? store.tokens
        : undefined;
    },
    async saveTokens(issued) {
      params.refreshBoundary?.assertTokens(issued);
      const tokens = scopeLimit
        ? { ...issued, scope: await confirmGrantedScope(issued, scopeLimit) }
        : issued;
      const mutation: McpOAuthMutation = {
        kind: "tokens",
        tokens,
        tokenExpiresAt: resolveTokenExpiresAt(tokens),
        ...(params.replaceAuthorization ? { replaceAuthorization: true } : {}),
        ...(params.refreshBoundary?.claim ? { refreshClaim: params.refreshBoundary.claim } : {}),
      };
      try {
        await updateStore(mutation, {
          beforeCommit: params.login?.beforeTokensSaved,
          onAcknowledged: params.login?.onTokensSaved,
        });
      } catch (error) {
        if (!mutation.refreshClaim || params.login || mutation.replaceAuthorization) {
          throw error;
        }
        const current = await readStore();
        if (current.refreshClaim === mutation.refreshClaim) {
          await updateStore(mutation);
        } else if (
          current.refreshClaim ||
          current.tokenExpiresAt !== mutation.tokenExpiresAt ||
          !isDeepStrictEqual(current.tokens, tokens) ||
          projectMcpOAuthCredentialsStatus(current).state !== "authorized"
        ) {
          throw error;
        }
      }
      params.refreshBoundary?.tokensSaved();
      params.login?.assertCurrent();
    },
    async redirectToAuthorization(authorizationUrl) {
      assertAuthorizationRedirectAllowed();
      if (scopeLimit) {
        authorizationUrl.searchParams.set("scope", scopeLimit.join(" "));
      }
      if (
        authorizationUrl.href.length > MAX_AUTHORIZATION_URL_LENGTH ||
        /\p{Cc}/u.test(authorizationUrl.href)
      ) {
        throw new Error("MCP OAuth authorization URL is not a safe sign-in address.");
      }
      const state = authorizationUrl.searchParams.get("state");
      if (params.login && (!state || !preparedVerifier)) {
        throw new Error("MCP OAuth authorization preparation is incomplete.");
      }
      await updateStore(
        {
          kind: "authorizationRedirect",
          authorizationUrl: authorizationUrl.toString(),
          redirectUrl: callbackRelayUrl ?? normalizeOptionalString(config.redirectUrl),
          codeVerifier: preparedVerifier,
          clientInformation: preparedClient,
        },
        {
          onAcknowledged: () => {
            preparedVerifier = undefined;
            if (state) {
              params.login?.onAuthorizationPublished(state);
            }
          },
        },
      );
      params.login?.assertCurrent();
    },
    saveCodeVerifier(codeVerifier) {
      assertAuthorizationRedirectAllowed();
      preparedVerifier = codeVerifier;
    },
    async codeVerifier() {
      params.login?.assertCurrent();
      let codeVerifier = preparedVerifier;
      if (codeVerifier !== undefined) {
        await params.lease.assertOwned();
        params.login?.assertCurrent();
      } else {
        const store = await readStore();
        params.login?.assertCurrent();
        codeVerifier = store.codeVerifier;
      }
      if (!codeVerifier) {
        throw new Error("Missing MCP OAuth code verifier. Run the login flow again.");
      }
      return codeVerifier;
    },
    async invalidateCredentials(scope) {
      params.login?.assertCurrent();
      params.refreshBoundary?.assertCanInvalidate();
      if (params.login || params.retainStoredCredentials) {
        throw new McpOAuthCredentialsRetainedError();
      }
      await updateStore({
        kind: "invalidate",
        scope,
        suppressStoredTokens: params.suppressStoredTokens === true,
      });
    },
    async saveDiscoveryState(discoveryState) {
      await updateStore({ kind: "discoveryState", discoveryState });
      params.login?.assertCurrent();
    },
    async discoveryState() {
      const store = await readStore();
      params.login?.assertCurrent();
      return store.discoveryState;
    },
  };
}
