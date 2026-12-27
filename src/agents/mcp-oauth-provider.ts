import { randomUUID } from "node:crypto";
import type {
  OAuthClientProvider,
  OAuthClientMetadata,
  OAuthTokens,
  FetchLike,
} from "@modelcontextprotocol/client";
import { OAuthProtectedResourceMetadataSchema } from "@modelcontextprotocol/core";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { coerceSecretRef } from "../config/types.secrets.js";
import { registerSecretValueForRedaction } from "../logging/secret-redaction-registry.js";
import { secretRefKey } from "../secrets/ref-contract.js";
import { appendConfigPathSegment } from "../shared/dot-path.js";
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
  hasMcpOAuthIssuer,
  isMcpOAuthStoreBoundToClient,
  isMcpOAuthTokenBoundToClient,
  type McpOAuthClientBinding,
  projectMcpOAuthCredentialsStatus,
} from "./mcp-oauth-status.js";
import { mcpOAuthAuthorizationRequiredError } from "./mcp-oauth-store.authorization.js";
import { readMcpOAuthStore, mutateMcpOAuthStore, type McpOAuthStore } from "./mcp-oauth-store.js";
import { MCP_OAUTH_DEFAULT_REDIRECT_URL } from "./mcp-oauth-store.mutations.js";
import type { McpOAuthMutation, McpOAuthSession } from "./mcp-oauth-store.types.js";

export type McpOAuthConfig = {
  scope?: unknown;
  redirectUrl?: unknown;
  clientMetadataUrl?: unknown;
  clientId?: unknown;
  issuer?: unknown;
  clientSecret?: unknown;
};

export class McpOAuthClientConfigError extends Error {
  override name = "McpOAuthClientConfigError";

  constructor(
    message: string,
    readonly reason?: "secret-unavailable",
  ) {
    super(message);
  }
}

export class McpOAuthAttemptMissingError extends Error {
  override name = "McpOAuthAttemptMissingError";
}

export function withConfiguredMcpOAuthAuthorizationServer(
  fetchFn: FetchLike,
  config: McpOAuthConfig | undefined,
): FetchLike {
  const client = configuredMcpOAuthClient(config);
  if (!client) {
    return fetchFn;
  }
  return async (input, init) => {
    const response = await fetchFn(input, init);
    const method = init?.method?.toUpperCase() ?? (input instanceof Request ? input.method : "GET");
    if (method !== "GET" || !response.ok) {
      return response;
    }
    let document: unknown;
    try {
      document = await response.clone().json();
    } catch {
      return response;
    }
    const parsed = OAuthProtectedResourceMetadataSchema.safeParse(document);
    const advertised = parsed.success ? parsed.data.authorization_servers : undefined;
    if (!advertised) {
      return response;
    }
    const selected = advertised.includes(client.issuer)
      ? client.issuer
      : advertised.find((url) => isMcpOAuthIssuerUrl(url, client.issuer));
    if (selected === undefined || selected === advertised[0]) {
      return response;
    }
    const headers = new Headers(response.headers);
    headers.delete("content-encoding");
    headers.delete("content-length");
    return new Response(
      JSON.stringify({
        ...parsed.data,
        authorization_servers: [selected, ...advertised.filter((url) => url !== selected)],
      }),
      {
        status: response.status,
        statusText: response.statusText,
        headers,
      },
    );
  };
}

export function configuredMcpOAuthClient(
  config: McpOAuthConfig | undefined,
): McpOAuthClientBinding | undefined {
  const clientId = normalizeOptionalString(config?.clientId);
  if (!clientId) {
    return undefined;
  }
  const issuer = normalizeOptionalString(config?.issuer);
  if (!issuer) {
    throw new McpOAuthClientConfigError("oauth.clientId requires oauth.issuer");
  }
  return { client_id: clientId, issuer };
}

function resolveConfiguredClientSecret(serverName: string, secret: unknown): string | undefined {
  if (secret === undefined) {
    return undefined;
  }
  if (typeof secret === "string" && secret.length > 0) {
    registerSecretValueForRedaction(secret);
    return secret;
  }
  const ref = coerceSecretRef(secret);
  const path = `${appendConfigPathSegment("mcp.servers", serverName)}.oauth.clientSecret`;
  throw new McpOAuthClientConfigError(
    `MCP server "${serverName}": ${path}${ref ? ` (${secretRefKey(ref)})` : ""} is not resolved. ` +
      "Make the secret available, then run openclaw secrets reload or restart the Gateway.",
    "secret-unavailable",
  );
}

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

function isMcpOAuthIssuerUrl(url: string | undefined, issuer: string): boolean {
  return url === issuer || url === `${issuer}/`;
}

export function isMcpOAuthDiscoveryStateForClient(
  discoveryState: McpOAuthStore["discoveryState"],
  client: McpOAuthClientBinding,
): boolean {
  const discoveredUrl = discoveryState?.authorizationServerUrl;
  return (
    isMcpOAuthIssuerUrl(discoveredUrl, client.issuer) &&
    (discoveryState?.authorizationServerMetadata?.issuer ?? discoveredUrl) === client.issuer
  );
}

export function reusableMcpOAuthDiscoveryState(
  discoveryState: McpOAuthStore["discoveryState"],
  config: McpOAuthConfig | undefined,
): McpOAuthStore["discoveryState"] {
  return !discoveryState || config?.clientSecret === undefined || discoveryState.issuerVerified
    ? discoveryState
    : { ...discoveryState, authorizationServerMetadata: undefined };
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
    try {
      assertCurrent?.();
    } catch (error) {
      void response.body?.cancel().catch(() => undefined);
      throw error;
    }
    return response;
  };
}

export async function createMcpOAuthClientProvider(params: {
  identity: McpOAuthIdentity;
  config?: McpOAuthConfig;
  allowAuthorizationRedirect?: boolean;
  allowCallbackRelay?: boolean;
  suppressStoredTokens?: boolean;
  replaceAuthorization?: boolean;
  lease: OpenClawStateAsyncLeaseContext;
  login?: McpOAuthLoginLifecycle;
  session?: McpOAuthSession;
  beforeTokensSaved?: () => void;
  storeContext: OpenClawStateWorkerContext;
  refreshBoundary?: McpOAuthRefreshBoundary;
}): Promise<OAuthClientProvider> {
  const config = params.config ?? {};
  const configuredClient = configuredMcpOAuthClient(config);
  const clientSecret =
    configuredClient &&
    resolveConfiguredClientSecret(params.identity.serverName, config.clientSecret);
  const storeKey = params.identity.storeKey;
  const storeContext = params.storeContext;
  const clientMetadataUrl = configuredClient
    ? undefined
    : normalizeOptionalString(config.clientMetadataUrl);
  let selectedMetadataClientId: string | undefined;
  let callbackRelayUrl: string | undefined;
  let preparedVerifier: string | undefined;
  let prepared: { redirectUrl?: string } | { error: unknown } = {};
  const readStore = async () => {
    params.login?.assertCurrent();
    const store = await readMcpOAuthStore(storeKey, storeContext);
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
    const authority =
      params.login || options.beforeCommit
        ? {
            assertCurrent: params.login?.assertCurrent ?? (() => {}),
            beforeCommit: options.beforeCommit,
          }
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
  return {
    get redirectUrl() {
      const direct = resolveOAuthRedirectUrl(config, preparedStore());
      return callbackRelayUrl ?? direct;
    },
    clientMetadataUrl,
    get clientMetadata(): OAuthClientMetadata {
      const redirectUrl = resolveOAuthRedirectUrl(config, preparedStore());
      const scope = normalizeOptionalString(config.scope);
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
      if (params.login && !params.suppressStoredTokens) {
        const store = await readStore();
        params.login.assertCurrent();
        if (
          store.tokens?.access_token &&
          hasMcpOAuthIssuer(store.tokens) &&
          isMcpOAuthTokenBoundToClient(store, configuredClient) &&
          (!store.refreshClaim || store.refreshClaim === params.refreshBoundary?.claim) &&
          store.pendingAuthorizationChallenge?.requiresAuthorization !== true &&
          (store.tokenExpiresAt === undefined || store.tokenExpiresAt > Date.now())
        ) {
          throw new Error(
            "Existing authentication could not be refreshed. Use the CLI sign-in flow.",
          );
        }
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
      return randomUUID();
    },
    async clientInformation(ctx) {
      const store = await readStore();
      params.login?.assertCurrent();
      if (!canReuseStoredTokens(store)) {
        assertAuthorizationRedirectAllowed();
      }
      const clientInformation = store.clientInformation;
      if (configuredClient && ctx?.issuer !== configuredClient.issuer) {
        const advice = store.discoveryState?.resourceMetadata?.authorization_servers?.length
          ? "Check oauth.issuer against the client registration."
          : "The server did not provide protected-resource metadata that names its sign-in provider, so OpenClaw could only look at the server's own address. Ask the provider to publish metadata that lists your issuer, or connect through a bridge.";
        throw new McpOAuthClientConfigError(
          `MCP server "${params.identity.serverName}": the discovered issuer does not match the configured OAuth issuer. ${advice}`,
        );
      }
      const bound = isMcpOAuthStoreBoundToClient(store, configuredClient);
      if (!bound && store.tokens) {
        await updateStore({ kind: "invalidate", scope: "tokens", suppressStoredTokens: false });
      }
      if (configuredClient) {
        if (!bound || !store.preRegisteredClient) {
          await updateStore({
            kind: "clientInformation",
            clientInformation: configuredClient,
            preRegisteredClient: true,
          });
        }
        return clientSecret
          ? { ...configuredClient, client_secret: clientSecret }
          : configuredClient;
      }
      if (!bound) {
        return undefined;
      }
      if (clientInformation && !hasMcpOAuthIssuer(clientInformation)) {
        assertAuthorizationRedirectAllowed();
        return undefined;
      }
      const clientInUse =
        store.tokens !== undefined &&
        (params.allowAuthorizationRedirect !== true ||
          projectMcpOAuthCredentialsStatus(store).state === "authorized");
      if (
        !clientInUse &&
        clientInformation &&
        "redirect_uris" in clientInformation &&
        Array.isArray(clientInformation.redirect_uris) &&
        !hasRegisteredOAuthRedirect(
          clientInformation.redirect_uris,
          resolveOAuthRedirectUrl(config, store),
        )
      ) {
        return undefined;
      }
      selectedMetadataClientId = mcpOAuthMetadataClientId(clientInformation);
      return clientInformation;
    },
    saveClientInformation: configuredClient
      ? undefined
      : async (clientInformation) => {
          await updateStore({ kind: "clientInformation", clientInformation });
          selectedMetadataClientId = mcpOAuthMetadataClientId(clientInformation);
          params.login?.assertCurrent();
        },
    async tokens() {
      if (params.suppressStoredTokens) {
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
      return hasMcpOAuthIssuer(store.tokens) &&
        isMcpOAuthTokenBoundToClient(store, configuredClient) &&
        canReuseStoredTokens(store)
        ? store.tokens
        : undefined;
    },
    async saveTokens(tokens) {
      params.refreshBoundary?.assertTokens(tokens);
      await updateStore(
        {
          kind: "tokens",
          tokens,
          tokenExpiresAt: resolveTokenExpiresAt(tokens),
          ...(params.replaceAuthorization ? { replaceAuthorization: true } : {}),
          ...(params.refreshBoundary?.claim ? { refreshClaim: params.refreshBoundary.claim } : {}),
        },
        {
          beforeCommit: params.login?.beforeTokensSaved ?? params.beforeTokensSaved,
          onAcknowledged: params.login?.onTokensSaved,
        },
      );
      params.login?.assertCurrent();
    },
    async redirectToAuthorization(authorizationUrl) {
      assertAuthorizationRedirectAllowed();
      if (configuredClient?.issuer === "https://accounts.google.com") {
        const prompts = new Set(authorizationUrl.searchParams.get("prompt")?.split(" "));
        prompts.add("consent");
        authorizationUrl.searchParams.set("access_type", "offline");
        authorizationUrl.searchParams.set("prompt", [...prompts].join(" "));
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
          session: params.session,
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
      if (params.login) {
        throw new McpOAuthCredentialsRetainedError();
      }
      await updateStore({
        kind: "invalidate",
        scope,
        suppressStoredTokens: params.suppressStoredTokens === true,
      });
    },
    async saveDiscoveryState(discoveryState) {
      await updateStore({
        kind: "discoveryState",
        discoveryState:
          config.clientSecret === undefined
            ? discoveryState
            : { ...discoveryState, issuerVerified: true },
      });
      params.login?.assertCurrent();
    },
    async discoveryState() {
      const store = await readStore();
      params.login?.assertCurrent();
      if (
        configuredClient &&
        !isMcpOAuthDiscoveryStateForClient(store.discoveryState, configuredClient)
      ) {
        return undefined;
      }
      return reusableMcpOAuthDiscoveryState(store.discoveryState, config);
    },
  };
}
