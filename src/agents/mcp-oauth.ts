/** MCP OAuth credential provider, flow coordinator, and login helpers. */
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
  McpOAuthDiagnosticError,
  requesterMcpOAuthStoreKeyPrefix,
  type McpOAuthIdentity,
} from "./mcp-oauth-identity.js";
import {
  configuredMcpOAuthClient,
  createMcpOAuthClientProvider,
  isMcpOAuthStoreBoundToConfiguredClient,
  McpOAuthClientConfigError,
  type McpOAuthConfig,
  type McpOAuthLoginLifecycle,
  withMcpOAuthLeaseSignal,
} from "./mcp-oauth-provider.js";
import { createMcpOAuthRefreshBoundary } from "./mcp-oauth-refresh-boundary.js";
import {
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
import type { ResolvedHttpMcpTransportConfig } from "./mcp-transport-config.js";

export type { McpOAuthPrincipalStatus } from "./mcp-oauth-status.js";
export type { McpOAuthConfig } from "./mcp-oauth-provider.js";

type McpOAuthAuthorizationStartResult =
  | { status: "authorized" }
  | { status: "redirect"; authorizationUrl: string; redirectUrl: string; state: string };

const LOCALHOST_REDIRECT_URL = "http://localhost:8989/oauth/callback";
const TOKEN_EXPIRY_SKEW_MS = 30_000;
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

function isStoredMcpOAuthAccessTokenUsable(
  store: McpOAuthStore,
  params: ResolveMcpOAuthAccessTokenParams,
): boolean {
  const tokens = store.tokens;
  if (
    !tokens?.access_token ||
    params.rejectedAccessToken === tokens.access_token ||
    !isMcpOAuthStoreBoundToConfiguredClient(store, params.config)
  ) {
    return false;
  }
  const tokenIsFresh =
    store.tokenExpiresAt !== undefined && store.tokenExpiresAt > Date.now() + TOKEN_EXPIRY_SKEW_MS;
  return (
    tokenIsFresh ||
    (store.tokenExpiresAt === undefined &&
      (params.acceptUnknownExpiry === true || !tokens.refresh_token))
  );
}

/** Returns a current MCP-native OAuth token; refreshes run under one cross-process flow lease. */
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
  const caller = params.signal;
  caller?.throwIfAborted();
  // Reusable credentials need no flow lease; mutations still re-read under the lease.
  if (params.authorizationChallenge !== true) {
    const store = await readMcpOAuthStoreReadOnly(storeKey);
    caller?.throwIfAborted();
    if (
      store.pendingAuthorizationChallenge?.requiresAuthorization !== true &&
      !store.refreshClaim &&
      isStoredMcpOAuthAccessTokenUsable(store, params)
    ) {
      return store.tokens?.access_token;
    }
  }
  // Lease waiting follows the caller; once admitted, a caller abort detaches instead of
  // interrupting a possibly rotating exchange that must settle under its lease.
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
      // Tokens issued to another client are signed out for the configured one.
      const tokens = isMcpOAuthStoreBoundToConfiguredClient(store, params.config)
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

      const { auth } = await import("@modelcontextprotocol/client");
      await lease.assertOwned();
      const pendingChallenge = store.pendingAuthorizationChallenge;
      await mutateMcpOAuthStore({ storeKey, lease, context }, { kind: "bindTokensIssuer" });
      const boundary = createMcpOAuthRefreshBoundary({ storeKey, lease, context });
      const provider = await createMcpOAuthClientProvider({
        identity: params.identity,
        config: params.config,
        lease,
        storeContext: context,
        refreshBoundary: boundary,
      });
      const fetchFn =
        params.fetchFn ?? buildMcpOAuthHttpFetch({ resourceUrl: params.identity.serverUrl });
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
            normalizeOptionalString(params.config?.scope),
          fetchFn: boundary.wrap(withMcpOAuthLeaseSignal(fetchFn, lease.signal)),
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

/** Persist a terminal resource rejection without overwriting newer credentials. */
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

/**
 * Deletes one OAuth session without racing an in-flight refresh or login. Callers acting for
 * a requester pass its live authority; the lease wait can outlast that authority.
 */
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

/** Clear operator and requester credentials bound to one configured server URL. */
export async function clearMcpOAuthServer(
  identity: McpOAuthIdentity,
  authority?: OpenClawStateLeaseWorkerAuthority,
): Promise<void> {
  const context = captureOpenClawStateWorkerContext();
  await clearMcpOAuthStoreKey(identity.storeKey, context, authority);
  await clearMcpOAuthRequesters(identity, context, authority);
}

/** Clear requester credentials without changing the operator row for this server URL. */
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

/** Count authorized requester principals for one configured server URL. */
export async function countMcpOAuthPrincipals(identity: McpOAuthIdentity): Promise<number> {
  return countMcpOAuthStorePrincipals(
    requesterMcpOAuthStoreKeyPrefix(identity.serverName, identity.serverUrl),
  );
}

/** Read one ordered principal set within a single current storage lifetime. */
export async function readMcpOAuthCredentialsStatuses(
  identities: readonly (McpOAuthIdentity & { oauth?: McpOAuthConfig })[],
): Promise<McpOAuthPrincipalStatus[]> {
  return readMcpOAuthStoreStatuses(
    identities.map(({ storeKey, oauth }) => ({
      storeKey,
      client: configuredMcpOAuthClient(oauth),
    })),
  );
}

/** Reads stored OAuth credential presence without exposing values or creating state. */
export async function readMcpOAuthCredentialsStatus(
  identity: McpOAuthIdentity,
  oauth?: McpOAuthConfig,
  preparedStore?: McpOAuthStore,
): Promise<McpOAuthPrincipalStatus> {
  const store = preparedStore ?? (await readMcpOAuthStoreReadOnly(identity.storeKey));
  return projectMcpOAuthCredentialsStatus(store, configuredMcpOAuthClient(oauth));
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
    login?: McpOAuthLoginLifecycle;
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
    suppressStoredTokens: params.suppressStoredTokens,
    replaceAuthorization: Boolean(params.authorizationCode) || params.suppressStoredTokens,
    lease,
    login: params.login,
    storeContext: context,
    refreshBoundary: boundary,
  });
  params.login?.assertCurrent();
  let result: Awaited<ReturnType<typeof auth>> | undefined;
  try {
    result = await auth(provider, {
      serverUrl: params.identity.serverUrl,
      authorizationCode: normalizeOptionalString(params.authorizationCode),
      iss: params.iss,
      resourceMetadataUrl: params.resourceMetadataUrl,
      scope: normalizeOptionalString(params.scope) ?? normalizeOptionalString(params.config?.scope),
      fetchFn: boundary.wrap(
        withMcpOAuthLeaseSignal(params.fetchFn, lease.signal, params.login?.assertCurrent),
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

/** A pending authorization uses the same registered callback as a fresh sign-in. */
export function assertMcpOAuthClientRedirect(
  serverName: string,
  oauth: McpOAuthConfig | undefined,
  signInRedirectUrl: string | undefined,
): void {
  const clientRedirectUrl = normalizeOptionalString(oauth?.redirectUrl);
  // A pre-registered client accepts only its registered callback; fail before the provider does.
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
  opts: { redirectUrl?: string; login?: McpOAuthLoginLifecycle },
): Promise<McpOAuthAuthorizationStartResult> {
  const storeKey = identity.storeKey;
  const preRegistered = normalizeOptionalString(config.oauth?.clientId) !== undefined;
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
      // A fenced refresh claim blocks every token use, so only a new sign-in can clear it.
      if (
        opts.login &&
        store.tokens?.access_token &&
        isMcpOAuthStoreBoundToConfiguredClient(store, config.oauth) &&
        !store.refreshClaim &&
        store.pendingAuthorizationChallenge?.requiresAuthorization !== true &&
        (store.tokenExpiresAt === undefined ||
          store.tokenExpiresAt > Date.now() + TOKEN_EXPIRY_SKEW_MS)
      ) {
        return { status: "authorized" };
      }
      const pendingChallenge = store.pendingAuthorizationChallenge;
      const configuredRedirectUrl =
        normalizeOptionalString(opts.redirectUrl) ??
        normalizeOptionalString(config.oauth?.redirectUrl);
      // A pre-registered client uses exactly the configured or default callback, never a
      // callback left by an earlier attempt.
      const redirectUrl =
        configuredRedirectUrl ??
        (preRegistered ? MCP_OAUTH_DEFAULT_REDIRECT_URL : store.redirectUrl);
      const oauthConfig: McpOAuthConfig = {
        ...config.oauth,
        ...(redirectUrl ? { redirectUrl } : {}),
      };
      const attempt = {
        identity,
        config: oauthConfig,
        fetchFn: buildMcpOAuthAuthorizationFetch(config, opts.login?.assertCurrent),
        resourceMetadataUrl: pendingChallenge?.resourceMetadataUrl
          ? new URL(pendingChallenge.resourceMetadataUrl)
          : undefined,
        scope: normalizeOptionalString(pendingChallenge?.scope),
        suppressStoredTokens: pendingChallenge?.requiresAuthorization === true,
        login: opts.login,
      };
      let result: "authorized" | "redirect";
      try {
        result = await runMcpOAuthAuthorizationAttempt(attempt, lease, context);
      } catch (error) {
        opts.login?.assertCurrent();
        // Pre-registered redirects match byte for byte, so never guess another loopback host.
        if (
          !configuredRedirectUrl &&
          !preRegistered &&
          isMcpOAuthRedirectRegistrationError(error)
        ) {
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
      return { status: "redirect", authorizationUrl, redirectUrl: pending.redirectUrl, state };
    },
    opts.login?.signal,
  );
}

export async function completeMcpOAuthAuthorization(
  identity: McpOAuthIdentity,
  config: ResolvedHttpMcpTransportConfig,
  input: { code: string; iss?: string },
): Promise<"authorized"> {
  const storeKey = identity.storeKey;
  return await withMcpOAuthLease<"authorized">(storeKey, async (lease, context) => {
    return await completeMcpOAuthAuthorizationUnderLease(identity, config, input, lease, context);
  });
}

function readMcpOAuthAuthorizationState(authorizationUrl: string | undefined): string | undefined {
  if (!authorizationUrl) {
    return undefined;
  }
  try {
    return normalizeOptionalString(new URL(authorizationUrl).searchParams.get("state"));
  } catch {
    return undefined;
  }
}

async function completeMcpOAuthAuthorizationUnderLease(
  identity: McpOAuthIdentity,
  config: ResolvedHttpMcpTransportConfig,
  input: { code: string; iss?: string },
  lease: OpenClawStateAsyncLeaseContext,
  context: OpenClawStateWorkerContext,
  login?: McpOAuthLoginLifecycle,
): Promise<"authorized"> {
  const authorizationCode = normalizeOptionalString(input.code);
  if (!authorizationCode) {
    throw new Error("Missing MCP OAuth authorization code. Run the login flow again.");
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
    !isMcpOAuthStoreBoundToConfiguredClient(store, config.oauth)
  ) {
    throw new Error("Missing MCP OAuth authorization session. Run the login flow again.");
  }
  assertMcpOAuthClientRedirect(identity.serverName, config.oauth, store.redirectUrl);
  const pendingChallenge = store.pendingAuthorizationChallenge;
  const result = await runMcpOAuthAuthorizationAttempt(
    {
      identity,
      config: { ...config.oauth, redirectUrl: store.redirectUrl },
      fetchFn: buildMcpOAuthAuthorizationFetch(config, login?.assertCurrent),
      authorizationCode,
      iss: input.iss,
      resourceMetadataUrl: pendingChallenge?.resourceMetadataUrl
        ? new URL(pendingChallenge.resourceMetadataUrl)
        : undefined,
      scope: normalizeOptionalString(pendingChallenge?.scope),
      suppressStoredTokens: pendingChallenge?.requiresAuthorization === true,
      login,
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

/** Claims one callback state and completes its exchange under the same store lease. */
export async function completeOAuthCallback(
  identity: McpOAuthIdentity,
  config: ResolvedHttpMcpTransportConfig,
  input: { code: string; state: string; iss?: string },
  login?: McpOAuthLoginLifecycle,
  context: OpenClawStateWorkerContext = captureOpenClawStateWorkerContext(),
): Promise<"authorized" | "expired"> {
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
      const result = await completeMcpOAuthAuthorizationUnderLease(
        identity,
        config,
        input,
        lease,
        context,
        login,
      );
      login?.assertCurrent();
      return result;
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
