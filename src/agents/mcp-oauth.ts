import type { FetchLike } from "@modelcontextprotocol/client";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { racePromiseWithAbortSignal } from "../../packages/retry/src/index.js";
import type { OpenClawStateLeaseWorkerAuthority } from "../state/openclaw-state-lease-worker-owner.js";
import {
  type OpenClawStateAsyncLeaseContext,
  withOpenClawStateLeaseAsync,
} from "../state/openclaw-state-lease.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import type { OpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.types.js";
import { buildMcpOAuthAuthorizationFetch, buildMcpOAuthHttpFetch } from "./mcp-http-fetch.js";
import {
  readMcpOAuthAttemptSession,
  readMcpOAuthAuthorizationState,
} from "./mcp-oauth-authorization-facts.js";
import { hasStoredMcpOAuthCallbackRelay } from "./mcp-oauth-callback-relay.js";
import {
  McpOAuthDiagnosticError,
  mcpOAuthLoginCommand,
  requesterMcpOAuthStoreKeyPrefix,
  type McpOAuthIdentity,
} from "./mcp-oauth-identity.js";
import {
  configuredMcpOAuthClient,
  createMcpOAuthClientProvider,
  isMcpOAuthDiscoveryStateForClient,
  McpOAuthAttemptMissingError,
  McpOAuthClientConfigError,
  type McpOAuthConfig,
  type McpOAuthLoginLifecycle,
  withConfiguredMcpOAuthAuthorizationServer,
  withMcpOAuthLeaseSignal,
} from "./mcp-oauth-provider.js";
import { createMcpOAuthRefreshBoundary } from "./mcp-oauth-refresh-boundary.js";
import {
  hasMcpOAuthIssuer,
  isMcpOAuthStoreBoundToClient,
  isMcpOAuthTokenBoundToClient,
  isStoredMcpOAuthAccessTokenUsable,
  projectMcpOAuthCredentialsStatus,
  type McpOAuthPrincipalStatus,
} from "./mcp-oauth-status.js";
import { mcpOAuthAuthorizationRequiredError } from "./mcp-oauth-store.authorization.js";
import {
  clearMcpOAuthStore,
  consumeOAuthState,
  deleteMcpOAuthPendingAuthorization,
  deleteMcpOAuthPendingAuthorizationsByPrefix,
  listMcpOAuthStoreKeysByPrefix,
  countMcpOAuthStorePrincipals,
  readMcpOAuthStore,
  readMcpOAuthStoreReadOnly,
  readMcpOAuthStoreStatuses,
  mutateMcpOAuthStore,
  writeMcpOAuthPendingAuthorization,
  type McpOAuthStore,
} from "./mcp-oauth-store.js";
import { MCP_OAUTH_DEFAULT_REDIRECT_URL } from "./mcp-oauth-store.mutations.js";
import type { McpOAuthSession } from "./mcp-oauth-store.types.js";
import type { ResolvedHttpMcpTransportConfig } from "./mcp-transport-config.js";

export type { McpOAuthPrincipalStatus } from "./mcp-oauth-status.js";
export type { McpOAuthConfig } from "./mcp-oauth-provider.js";

type McpOAuthAuthorizationStartResult =
  | { status: "authorized" }
  | {
      status: "redirect";
      authorizationUrl: string;
      redirectUrl: string;
      state: string;
      callbackRelayUrl?: string;
    };

const LOCALHOST_REDIRECT_URL = "http://localhost:8989/oauth/callback";
const MCP_OAUTH_LEASE_MS = 60_000;
const MCP_OAUTH_LEASE_WAIT_MS = 30_000;

function isMcpOAuthRedirectRegistrationError(error: unknown): boolean {
  return /invalid_client_metadata|redirect_uri/i.test(String(error));
}

async function withMcpOAuthLease<T>(
  storeKey: string,
  run: (lease: OpenClawStateAsyncLeaseContext, context: OpenClawStateWorkerContext) => Promise<T>,
  signal?: AbortSignal,
  context: OpenClawStateWorkerContext = captureOpenClawStateWorkerContext(),
): Promise<T> {
  context.admission.assertCurrent();
  return await withOpenClawStateLeaseAsync(
    {
      scope: "core:mcp-oauth",
      key: storeKey,
      leaseMs: MCP_OAUTH_LEASE_MS,
      waitMs: MCP_OAUTH_LEASE_WAIT_MS,
      ...(signal ? { signal } : {}),
    },
    context,
    (lease) => run(lease, context),
  );
}

type ResolveMcpOAuthAccessTokenParams = {
  identity: McpOAuthIdentity;
  config?: McpOAuthConfig;
  resolveExchangeConfig?: () => Promise<McpOAuthConfig | undefined>;
  fetchFn?: FetchLike;
  acceptUnknownExpiry?: boolean;
  rejectedAccessToken?: string;
  resourceMetadataUrl?: URL;
  scope?: string;
  allowMissingToken?: boolean;
  authorizationChallenge?: boolean;
  interactiveAuthorizationRequired?: boolean;
  signal?: AbortSignal;
};

export function resolveMcpOAuthAccessToken(
  params: ResolveMcpOAuthAccessTokenParams & { allowMissingToken: true },
): Promise<string | undefined>;
export function resolveMcpOAuthAccessToken(
  params: ResolveMcpOAuthAccessTokenParams,
): Promise<string>;
export async function resolveMcpOAuthAccessToken(
  params: ResolveMcpOAuthAccessTokenParams,
): Promise<string | undefined> {
  const storeKey = params.identity.storeKey;
  const client = configuredMcpOAuthClient(params.config);
  const caller = params.signal;
  caller?.throwIfAborted();
  if (params.authorizationChallenge !== true) {
    const store = await readMcpOAuthStoreReadOnly(storeKey);
    caller?.throwIfAborted();
    if (
      store.pendingAuthorizationChallenge?.requiresAuthorization !== true &&
      !store.refreshClaim &&
      isMcpOAuthTokenBoundToClient(store, client) &&
      isStoredMcpOAuthAccessTokenUsable(store, params)
    ) {
      return store.tokens?.access_token;
    }
  }
  const waiting = new AbortController();
  const detached = new AbortController();
  let admitted = false;
  const onAbort = () => (admitted ? detached : waiting).abort(caller?.reason);
  caller?.addEventListener("abort", onAbort, { once: true });
  const work = withMcpOAuthLease(
    storeKey,
    async (lease, context) => {
      admitted = true;
      const store = await readMcpOAuthStore(storeKey, context);
      await lease.assertOwned();
      // Unstamped tokens are treated as missing: they require a new sign-in.
      const tokens =
        hasMcpOAuthIssuer(store.tokens) && isMcpOAuthTokenBoundToClient(store, client)
          ? store.tokens
          : undefined;
      const rejectedCurrentToken = params.rejectedAccessToken === tokens?.access_token;
      const challengeAppliesToCurrentState = !tokens?.access_token || rejectedCurrentToken;
      if (params.authorizationChallenge === true && challengeAppliesToCurrentState) {
        const resourceMetadataUrl = params.resourceMetadataUrl?.toString();
        const scope = normalizeOptionalString(params.scope);
        if (resourceMetadataUrl || scope || params.interactiveAuthorizationRequired === true) {
          await mutateMcpOAuthStore(
            { storeKey, lease, context },
            {
              kind: "authorizationChallenge",
              resourceMetadataUrl,
              scope,
              ...(params.interactiveAuthorizationRequired === true
                ? { requiresAuthorization: true }
                : {}),
            },
          );
        }
      }
      if (
        params.authorizationChallenge === true &&
        params.interactiveAuthorizationRequired === true &&
        challengeAppliesToCurrentState
      ) {
        throw mcpOAuthAuthorizationRequiredError(params.identity, context.admission, "additional");
      }
      if (store.pendingAuthorizationChallenge?.requiresAuthorization === true) {
        throw mcpOAuthAuthorizationRequiredError(params.identity, context.admission, "additional");
      }
      if (store.refreshClaim) {
        throw mcpOAuthAuthorizationRequiredError(
          params.identity,
          context.admission,
          "uncertainRefresh",
        );
      }
      if (!tokens?.access_token) {
        if (params.allowMissingToken === true) {
          return undefined;
        }
        throw mcpOAuthAuthorizationRequiredError(params.identity, context.admission);
      }

      if (isStoredMcpOAuthAccessTokenUsable(store, params)) {
        return tokens.access_token;
      }
      if (!tokens.refresh_token) {
        throw new McpOAuthDiagnosticError(params.identity, "has expired OAuth credentials.");
      }

      const config = params.resolveExchangeConfig
        ? await racePromiseWithAbortSignal(params.resolveExchangeConfig, lease.signal)
        : params.config;
      const { auth } = await import("@modelcontextprotocol/client");
      await lease.assertOwned();
      const pendingChallenge = store.pendingAuthorizationChallenge;
      await mutateMcpOAuthStore({ storeKey, lease, context }, { kind: "bindTokensIssuer" });
      const boundary = createMcpOAuthRefreshBoundary({ storeKey, lease, context });
      const provider = await createMcpOAuthClientProvider({
        identity: params.identity,
        config,
        lease,
        storeContext: context,
        refreshBoundary: boundary,
      });
      const fetchFn =
        params.fetchFn ??
        buildMcpOAuthHttpFetch({
          resourceUrl: params.identity.serverUrl,
          oauth: params.config,
        });
      const discoveryFetchFn = withConfiguredMcpOAuthAuthorizationServer(fetchFn, config);
      let result: Awaited<ReturnType<typeof auth>>;
      try {
        result = await auth(provider, {
          serverUrl: params.identity.serverUrl,
          resourceMetadataUrl:
            params.resourceMetadataUrl ??
            (pendingChallenge?.resourceMetadataUrl
              ? new URL(pendingChallenge.resourceMetadataUrl)
              : undefined),
          scope:
            params.scope ??
            normalizeOptionalString(pendingChallenge?.scope) ??
            normalizeOptionalString(config?.scope),
          fetchFn: boundary.wrap(withMcpOAuthLeaseSignal(discoveryFetchFn, lease.signal)),
        });
      } finally {
        await boundary.finish();
      }
      await lease.assertOwned();
      const refreshedTokens = await provider.tokens();
      if (result !== "AUTHORIZED" || !refreshedTokens?.access_token) {
        throw new McpOAuthDiagnosticError(params.identity, "could not refresh OAuth credentials.");
      }
      return refreshedTokens.access_token;
    },
    waiting.signal,
  );
  try {
    return await racePromiseWithAbortSignal(work, detached.signal);
  } finally {
    caller?.removeEventListener("abort", onAbort);
  }
}

export async function recordMcpOAuthAuthorizationRequired(params: {
  identity: McpOAuthIdentity;
  rejectedAccessToken: string;
  resourceMetadataUrl?: URL;
  scope?: string;
  signal?: AbortSignal;
}): Promise<boolean> {
  const storeKey = params.identity.storeKey;
  return await withMcpOAuthLease(
    storeKey,
    async (lease, context) => {
      const store = await readMcpOAuthStore(storeKey, context);
      await lease.assertOwned();
      if (store.tokens?.access_token !== params.rejectedAccessToken) {
        return false;
      }
      const result = await mutateMcpOAuthStore(
        { storeKey, lease, context },
        {
          kind: "authorizationChallenge",
          rejectedAccessToken: params.rejectedAccessToken,
          resourceMetadataUrl: params.resourceMetadataUrl?.toString(),
          scope: normalizeOptionalString(params.scope),
          requiresAuthorization: true,
        },
      );
      return result.applied;
    },
    params.signal,
  );
}

export async function clearMcpOAuthCredentials(
  identity: McpOAuthIdentity,
  authority?: OpenClawStateLeaseWorkerAuthority,
): Promise<void> {
  await clearMcpOAuthStoreKey(identity.storeKey, captureOpenClawStateWorkerContext(), authority);
}

async function clearMcpOAuthStoreKey(
  storeKey: string,
  context: OpenClawStateWorkerContext,
  authority?: OpenClawStateLeaseWorkerAuthority,
): Promise<void> {
  authority?.assertCurrent();
  await withMcpOAuthLease(
    storeKey,
    async (lease) => {
      await clearMcpOAuthStore({ storeKey, lease, context }, authority);
    },
    authority?.signal,
    context,
  );
}

export async function clearMcpOAuthServer(
  identity: McpOAuthIdentity,
  authority?: OpenClawStateLeaseWorkerAuthority,
): Promise<void> {
  const context = captureOpenClawStateWorkerContext();
  await clearMcpOAuthStoreKey(identity.storeKey, context, authority);
  await clearMcpOAuthRequesters(identity, context, authority);
}

export async function clearMcpOAuthRequesters(
  identity: McpOAuthIdentity,
  context: OpenClawStateWorkerContext = captureOpenClawStateWorkerContext(),
  authority?: OpenClawStateLeaseWorkerAuthority,
): Promise<void> {
  const prefix = requesterMcpOAuthStoreKeyPrefix(identity.serverName, identity.serverUrl);
  const requesterKeys = await listMcpOAuthStoreKeysByPrefix(prefix, context);
  for (const storeKey of requesterKeys) {
    await clearMcpOAuthStoreKey(storeKey, context, authority);
  }
  authority?.assertCurrent();
  await deleteMcpOAuthPendingAuthorizationsByPrefix(prefix, context);
}

export async function countMcpOAuthPrincipals(identity: McpOAuthIdentity): Promise<number> {
  return countMcpOAuthStorePrincipals(
    requesterMcpOAuthStoreKeyPrefix(identity.serverName, identity.serverUrl),
  );
}

type McpOAuthStatusIdentity = McpOAuthIdentity & { oauth?: McpOAuthConfig };

export async function readMcpOAuthCredentialsStatuses(
  identities: readonly McpOAuthStatusIdentity[],
): Promise<McpOAuthPrincipalStatus[]> {
  return readMcpOAuthStoreStatuses(
    identities.map(({ storeKey, oauth }) => ({
      storeKey,
      client: configuredMcpOAuthClient(oauth),
    })),
  );
}

export async function readMcpOAuthCredentialsStatus(
  { storeKey, oauth }: McpOAuthStatusIdentity,
  preparedStore?: McpOAuthStore,
): Promise<McpOAuthPrincipalStatus> {
  const store = preparedStore ?? (await readMcpOAuthStoreReadOnly(storeKey));
  return projectMcpOAuthCredentialsStatus(store, {
    client: configuredMcpOAuthClient(oauth),
  });
}

async function runMcpOAuthAuthorizationAttempt(
  params: {
    identity: McpOAuthIdentity;
    config: McpOAuthConfig;
    fetchFn: FetchLike;
    authorizationCode?: string;
    iss?: string;
    resourceMetadataUrl?: URL;
    scope?: string;
    suppressStoredTokens?: boolean;
    allowCallbackRelay?: boolean;
    login?: McpOAuthLoginLifecycle;
    session?: McpOAuthSession;
    assertAdmitted?: () => void;
  },
  lease: OpenClawStateAsyncLeaseContext,
  context: OpenClawStateWorkerContext,
): Promise<"authorized" | "redirect"> {
  const { auth } = await import("@modelcontextprotocol/client");
  params.login?.assertCurrent();
  const boundary = createMcpOAuthRefreshBoundary(
    { storeKey: params.identity.storeKey, lease, context },
    params.login?.assertCurrent,
  );
  const provider = await createMcpOAuthClientProvider({
    identity: params.identity,
    config: params.config,
    allowAuthorizationRedirect: true,
    allowCallbackRelay: params.allowCallbackRelay,
    suppressStoredTokens: params.suppressStoredTokens,
    replaceAuthorization: Boolean(params.authorizationCode) || params.suppressStoredTokens,
    lease,
    login: params.login,
    session: params.session,
    beforeTokensSaved: params.assertAdmitted,
    storeContext: context,
    refreshBoundary: boundary,
  });
  params.login?.assertCurrent();
  let result: Awaited<ReturnType<typeof auth>> | undefined;
  try {
    const discoveryFetchFn = withConfiguredMcpOAuthAuthorizationServer(
      params.fetchFn,
      params.config,
    );
    result = await auth(provider, {
      serverUrl: params.identity.serverUrl,
      authorizationCode: normalizeOptionalString(params.authorizationCode),
      iss: params.iss,
      resourceMetadataUrl: params.resourceMetadataUrl,
      scope: normalizeOptionalString(params.scope) ?? normalizeOptionalString(params.config?.scope),
      fetchFn: boundary.wrap(
        withMcpOAuthLeaseSignal(
          discoveryFetchFn,
          lease.signal,
          params.login?.assertCurrent ?? params.assertAdmitted,
        ),
      ),
    });
  } finally {
    await boundary.finish({ redirected: result === "REDIRECT" });
  }
  params.login?.assertCurrent();
  await lease.assertOwned();
  params.login?.assertCurrent();
  return result === "AUTHORIZED" ? "authorized" : "redirect";
}

export function assertMcpOAuthClientRedirect(
  serverName: string,
  oauth: McpOAuthConfig | undefined,
  signInRedirectUrl: string | undefined,
): void {
  const clientRedirectUrl = normalizeOptionalString(oauth?.redirectUrl);
  if (
    normalizeOptionalString(oauth?.clientId) &&
    clientRedirectUrl &&
    signInRedirectUrl &&
    clientRedirectUrl !== signInRedirectUrl
  ) {
    throw new McpOAuthClientConfigError(
      `MCP server "${serverName}" uses oauth.redirectUrl ${clientRedirectUrl}, but this sign-in returns to ${signInRedirectUrl}. ` +
        `Register ${signInRedirectUrl} with the OAuth client, then remove oauth.redirectUrl or set it to that URL; ` +
        "or sign in from the terminal with the Gateway stopped.",
    );
  }
}

export async function startMcpOAuthAuthorization(
  identity: McpOAuthIdentity,
  config: ResolvedHttpMcpTransportConfig,
  opts: {
    redirectUrl?: string;
    allowCallbackRelay?: boolean;
    login?: McpOAuthLoginLifecycle;
    session?: McpOAuthSession;
  },
): Promise<McpOAuthAuthorizationStartResult> {
  const storeKey = identity.storeKey;
  const client = configuredMcpOAuthClient(config.oauth);
  assertMcpOAuthClientRedirect(
    identity.serverName,
    config.oauth,
    normalizeOptionalString(opts.redirectUrl),
  );
  return await withMcpOAuthLease(
    storeKey,
    async (lease, context) => {
      opts.login?.assertCurrent();
      const store = await readMcpOAuthStore(storeKey, context);
      opts.login?.assertCurrent();
      await lease.assertOwned();
      opts.login?.assertCurrent();
      const tokenUsable =
        isMcpOAuthTokenBoundToClient(store, client) &&
        isStoredMcpOAuthAccessTokenUsable(store, { acceptUnknownExpiry: true });
      if (
        opts.login &&
        !store.refreshClaim &&
        store.pendingAuthorizationChallenge?.requiresAuthorization !== true &&
        tokenUsable
      ) {
        return { status: "authorized" };
      }
      const pendingChallenge = store.pendingAuthorizationChallenge;
      const staleResourceMetadataUrl =
        client &&
        !isMcpOAuthDiscoveryStateForClient(store.discoveryState, client) &&
        store.discoveryState?.resourceMetadataUrl
          ? new URL(store.discoveryState.resourceMetadataUrl)
          : undefined;
      const configuredRedirectUrl =
        normalizeOptionalString(opts.redirectUrl) ??
        normalizeOptionalString(config.oauth?.redirectUrl) ??
        (client ? MCP_OAUTH_DEFAULT_REDIRECT_URL : undefined);
      const redirectUrl =
        configuredRedirectUrl ??
        (hasStoredMcpOAuthCallbackRelay(store)
          ? MCP_OAUTH_DEFAULT_REDIRECT_URL
          : store.redirectUrl);
      const oauthConfig: McpOAuthConfig = {
        ...config.oauth,
        ...(redirectUrl ? { redirectUrl } : {}),
      };
      const attempt = {
        identity,
        config: oauthConfig,
        fetchFn: buildMcpOAuthAuthorizationFetch(config, opts.login?.assertCurrent),
        allowCallbackRelay: opts.allowCallbackRelay,
        resourceMetadataUrl: pendingChallenge?.resourceMetadataUrl
          ? new URL(pendingChallenge.resourceMetadataUrl)
          : staleResourceMetadataUrl,
        scope: normalizeOptionalString(pendingChallenge?.scope),
        suppressStoredTokens:
          pendingChallenge?.requiresAuthorization === true ||
          (store.tokens !== undefined && !store.tokens.refresh_token && !tokenUsable),
        login: opts.login,
        session: opts.session,
      };
      let result: "authorized" | "redirect";
      try {
        result = await runMcpOAuthAuthorizationAttempt(attempt, lease, context);
      } catch (error) {
        opts.login?.assertCurrent();
        if (!configuredRedirectUrl && isMcpOAuthRedirectRegistrationError(error)) {
          result = await runMcpOAuthAuthorizationAttempt(
            {
              ...attempt,
              config: { ...config.oauth, redirectUrl: LOCALHOST_REDIRECT_URL },
            },
            lease,
            context,
          );
        } else {
          throw error;
        }
      }
      opts.login?.assertCurrent();
      if (result === "authorized") {
        return { status: "authorized" };
      }
      const pending = await readMcpOAuthStore(storeKey, context);
      opts.login?.assertCurrent();
      await lease.assertOwned();
      opts.login?.assertCurrent();
      const authorizationUrl = pending.lastAuthorizationUrl;
      const state = authorizationUrl ? new URL(authorizationUrl).searchParams.get("state") : null;
      if (!authorizationUrl || !pending.codeVerifier || !pending.redirectUrl || !state) {
        throw new Error("MCP OAuth authorization session was not persisted.");
      }
      await writeMcpOAuthPendingAuthorization(
        { storeKey, lease, context },
        state,
        opts.login ? { assertCurrent: opts.login.assertCurrent } : undefined,
      );
      opts.login?.assertCurrent();
      return {
        status: "redirect",
        authorizationUrl,
        redirectUrl: pending.redirectUrl,
        state,
        ...(opts.allowCallbackRelay && hasStoredMcpOAuthCallbackRelay(pending)
          ? { callbackRelayUrl: pending.redirectUrl }
          : {}),
      };
    },
    opts.login?.signal,
  );
}

export async function completeMcpOAuthAuthorization(
  identity: McpOAuthIdentity,
  config: ResolvedHttpMcpTransportConfig,
  input: { code: string; iss?: string },
  resolveConfig?: () => Promise<ResolvedHttpMcpTransportConfig>,
): Promise<"authorized"> {
  const storeKey = identity.storeKey;
  return await withMcpOAuthLease<"authorized">(storeKey, async (lease, context) => {
    return await completeMcpOAuthAuthorizationUnderLease(identity, config, input, lease, context, {
      login: undefined,
      assertAdmitted: undefined,
      resolveConfig,
    });
  });
}

type McpOAuthCompletionAuthority = {
  login: McpOAuthLoginLifecycle | undefined;
  assertAdmitted: (() => void) | undefined;
  resolveConfig?: () => Promise<ResolvedHttpMcpTransportConfig>;
};

async function completeMcpOAuthAuthorizationUnderLease(
  identity: McpOAuthIdentity,
  config: ResolvedHttpMcpTransportConfig,
  input: { code: string; iss?: string },
  lease: OpenClawStateAsyncLeaseContext,
  context: OpenClawStateWorkerContext,
  { login, assertAdmitted, resolveConfig }: McpOAuthCompletionAuthority,
): Promise<"authorized"> {
  const authorizationCode = normalizeOptionalString(input.code);
  if (!authorizationCode) {
    throw new McpOAuthAttemptMissingError(
      "Missing MCP OAuth authorization code. Run the login flow again.",
    );
  }
  const storeKey = identity.storeKey;
  login?.assertCurrent();
  const store = await readMcpOAuthStore(storeKey, context);
  login?.assertCurrent();
  await lease.assertOwned();
  login?.assertCurrent();
  if (
    !store.codeVerifier ||
    !store.redirectUrl ||
    !isMcpOAuthStoreBoundToClient(store, configuredMcpOAuthClient(config.oauth))
  ) {
    throw new McpOAuthAttemptMissingError(
      "Missing MCP OAuth authorization session. Run the login flow again.",
    );
  }
  if (!assertAdmitted && readMcpOAuthAttemptSession(store)) {
    const command = mcpOAuthLoginCommand(identity.serverName);
    throw new McpOAuthClientConfigError(
      `This sign-in to MCP server "${identity.serverName}" was started in a chat, so only a running Gateway can finish it. ` +
        `Start the Gateway and open the redirect address again. Or leave the Gateway stopped and run ${command} to start a new sign-in.`,
    );
  }
  assertMcpOAuthClientRedirect(identity.serverName, config.oauth, store.redirectUrl);
  let resolved = config;
  if (resolveConfig) {
    resolved = await racePromiseWithAbortSignal(resolveConfig, lease.signal);
    await lease.assertOwned();
  }
  const pendingChallenge = store.pendingAuthorizationChallenge;
  const result = await runMcpOAuthAuthorizationAttempt(
    {
      identity,
      config: { ...resolved.oauth, redirectUrl: store.redirectUrl },
      fetchFn: buildMcpOAuthAuthorizationFetch(resolved, login?.assertCurrent),
      authorizationCode,
      iss: input.iss,
      resourceMetadataUrl: pendingChallenge?.resourceMetadataUrl
        ? new URL(pendingChallenge.resourceMetadataUrl)
        : undefined,
      scope: normalizeOptionalString(pendingChallenge?.scope),
      suppressStoredTokens: pendingChallenge?.requiresAuthorization === true,
      login,
      assertAdmitted,
    },
    lease,
    context,
  );
  login?.assertCurrent();
  if (result !== "authorized") {
    throw new Error("MCP OAuth authorization did not complete. Run the login flow again.");
  }
  const options = { storeKey, lease, context };
  const authority = login ? { assertCurrent: login.assertCurrent } : undefined;
  await mutateMcpOAuthStore(options, { kind: "completeAuthorization" }, authority);
  login?.assertCurrent();
  await deleteMcpOAuthPendingAuthorization(options, authority);
  login?.assertCurrent();
  return "authorized";
}

type McpOAuthCallbackSettlement = {
  resolveConfig: () => Promise<ResolvedHttpMcpTransportConfig>;
  isAdmitted: () => boolean;
};

export async function completeOAuthCallback(
  identity: McpOAuthIdentity,
  config: ResolvedHttpMcpTransportConfig | McpOAuthCallbackSettlement,
  input: { code: string; state: string; iss?: string },
  login?: McpOAuthLoginLifecycle,
  context: OpenClawStateWorkerContext = captureOpenClawStateWorkerContext(),
): Promise<"authorized" | "expired"> {
  const settlement = "resolveConfig" in config ? config : undefined;
  const assertAdmitted = settlement
    ? () => {
        if (!settlement.isAdmitted()) {
          throw new Error("This MCP sign-in is no longer allowed.");
        }
      }
    : undefined;
  return await withMcpOAuthLease(
    identity.storeKey,
    async (lease) => {
      login?.assertCurrent();
      const consumed = await consumeOAuthState(
        { storeKey: identity.storeKey, lease, context },
        input.state,
        login ? { assertCurrent: login.assertCurrent } : undefined,
      );
      login?.assertCurrent();
      if (!consumed) {
        return "expired";
      }
      const store = await readMcpOAuthStore(identity.storeKey, context);
      login?.assertCurrent();
      await lease.assertOwned();
      login?.assertCurrent();
      if (readMcpOAuthAuthorizationState(store.lastAuthorizationUrl) !== input.state) {
        return "expired";
      }
      try {
        assertAdmitted?.();
        const resolved =
          "resolveConfig" in config
            ? await racePromiseWithAbortSignal(config.resolveConfig, lease.signal)
            : config;
        const result = await completeMcpOAuthAuthorizationUnderLease(
          identity,
          resolved,
          input,
          lease,
          context,
          { login, assertAdmitted },
        );
        login?.assertCurrent();
        return result;
      } catch (error) {
        if (login?.signal.aborted) {
          throw error;
        }
        try {
          const current = await readMcpOAuthStore(identity.storeKey, context);
          login?.assertCurrent();
          await lease.assertOwned();
          login?.assertCurrent();
          if (readMcpOAuthAuthorizationState(current.lastAuthorizationUrl) === input.state) {
            await mutateMcpOAuthStore(
              { storeKey: identity.storeKey, lease, context },
              { kind: "completeAuthorization" },
              login ? { assertCurrent: login.assertCurrent } : undefined,
            );
            login?.assertCurrent();
          }
        } catch (cleanupError) {
          if (cleanupError !== error) {
            throw new AggregateError(
              [error, cleanupError],
              "MCP OAuth callback failure cleanup failed",
              { cause: cleanupError },
            );
          }
        }
        if (settlement?.isAdmitted() === false) {
          return "expired";
        }
        throw error;
      }
    },
    login?.signal,
    context,
  );
}

export async function cancelMcpOAuthAuthorization(
  identity: McpOAuthIdentity,
  state: string,
): Promise<void> {
  await withMcpOAuthLease(identity.storeKey, async (lease, context) => {
    const current = await readMcpOAuthStore(identity.storeKey, context);
    await lease.assertOwned();
    if (readMcpOAuthAuthorizationState(current.lastAuthorizationUrl) !== state) {
      return;
    }
    const options = { storeKey: identity.storeKey, lease, context };
    await mutateMcpOAuthStore(options, { kind: "completeAuthorization" });
    await deleteMcpOAuthPendingAuthorization(options);
  });
}
