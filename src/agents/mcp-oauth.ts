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
import { McpConnectionAuthorityError } from "./mcp-connection-authority-error.js";
import { buildMcpOAuthAuthorizationFetch, buildMcpOAuthHttpFetch } from "./mcp-http-fetch.js";
import { hasStoredMcpOAuthCallbackRelay } from "./mcp-oauth-callback-relay.js";
import {
  McpOAuthDiagnosticError,
  requesterMcpOAuthStoreKeyPrefix,
  type McpOAuthIdentity,
} from "./mcp-oauth-identity.js";
import {
  createMcpOAuthClientProvider,
  McpOAuthReplacementClientRequiredError,
  type McpOAuthConfig,
  type McpOAuthLoginLifecycle,
  withMcpOAuthLeaseSignal,
} from "./mcp-oauth-provider.js";
import { createMcpOAuthRefreshBoundary } from "./mcp-oauth-refresh-boundary.js";
import {
  applyMcpOAuthScopeLimit,
  assertMcpOAuthScopeChallengeAllowed,
  coversMcpOAuthScopeLimit,
  isWithinMcpOAuthScopeLimit,
  McpOAuthScopeLimitError,
  resolveMcpOAuthScopeLimit,
  withMcpOAuthRegistrationScope,
} from "./mcp-oauth-scope-limit.js";
import { logMcpOAuthScopeRefusal } from "./mcp-oauth-sign-in-failure.js";
import {
  hasMcpOAuthIssuer,
  isStoredMcpOAuthAccessTokenUsable,
  projectMcpOAuthCredentialsStatus,
  type McpOAuthPrincipalStatus,
} from "./mcp-oauth-status.js";
import {
  mcpOAuthAuthorizationRequiredError,
  observeMcpOAuthStartupAuthorization,
} from "./mcp-oauth-store.authorization.js";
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

async function withMcpOAuthCredentialLease<T>(
  storeKey: string,
  run: (lease: OpenClawStateAsyncLeaseContext, context: OpenClawStateWorkerContext) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  try {
    return await withMcpOAuthLease(storeKey, run, signal);
  } catch (error) {
    logMcpOAuthScopeRefusal(error);
    throw error;
  }
}

type ResolveMcpOAuthAccessTokenParams = {
  identity: McpOAuthIdentity;
  expectedAuthorizationId?: string;
  config?: McpOAuthConfig;
  fetchFn?: FetchLike;
  acceptUnknownExpiry?: boolean;
  rejectedAccessToken?: string;
  resourceMetadataUrl?: URL;
  scope?: string;
  allowMissingToken?: boolean;
  authorizationChallenge?: boolean;
  interactiveAuthorizationRequired?: boolean;
  onGrantedScope?: (scope: string | undefined) => void;
  signal?: AbortSignal;
};

function observeMcpOAuthChallengeRefusal(
  params: Parameters<typeof assertMcpOAuthScopeChallengeAllowed>[0],
  context: OpenClawStateWorkerContext,
  authorizationId: string | undefined,
): McpOAuthScopeLimitError | undefined {
  try {
    assertMcpOAuthScopeChallengeAllowed(params);
    return undefined;
  } catch (error) {
    if (!(error instanceof McpOAuthScopeLimitError)) {
      throw error;
    }
    observeMcpOAuthStartupAuthorization(
      params.identity,
      context.admission,
      error,
      "scopeRefused",
      authorizationId,
    );
    return error;
  }
}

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
  const scopeLimit = resolveMcpOAuthScopeLimit(params.config);
  const caller = params.signal;
  const checkGrant = (store: McpOAuthStore) => {
    if (
      params.expectedAuthorizationId !== undefined &&
      store.authorizationId !== params.expectedAuthorizationId
    ) {
      throw new McpConnectionAuthorityError("retired");
    }
  };
  caller?.throwIfAborted();
  if (params.authorizationChallenge !== true) {
    const store = applyMcpOAuthScopeLimit(await readMcpOAuthStoreReadOnly(storeKey), scopeLimit);
    caller?.throwIfAborted();
    checkGrant(store);
    if (
      store.pendingAuthorizationChallenge?.requiresAuthorization !== true &&
      !store.refreshClaim &&
      isStoredMcpOAuthAccessTokenUsable(store, params)
    ) {
      params.onGrantedScope?.(store.tokens?.scope);
      return store.tokens?.access_token;
    }
  }
  const waiting = new AbortController();
  const detached = new AbortController();
  let admitted = false;
  const onAbort = () => (admitted ? detached : waiting).abort(caller?.reason);
  caller?.addEventListener("abort", onAbort, { once: true });
  const work = withMcpOAuthCredentialLease(
    storeKey,
    async (lease, context) => {
      admitted = true;
      const saved = await readMcpOAuthStore(storeKey, context);
      checkGrant(saved);
      await lease.assertOwned();
      const store = applyMcpOAuthScopeLimit(saved, scopeLimit);
      const canDiscoverWithoutGrant =
        scopeLimit !== undefined &&
        saved.tokens !== undefined &&
        normalizeOptionalString(saved.tokens.scope) === undefined &&
        saved.pendingAuthorizationChallenge?.requiresAuthorization !== true &&
        saved.refreshClaim === undefined;
      // Unstamped tokens are treated as missing: they require a new sign-in.
      const tokens = hasMcpOAuthIssuer(store.tokens) ? store.tokens : undefined;
      const rejectedCurrentToken = params.rejectedAccessToken === tokens?.access_token;
      const challengeAppliesToCurrentState = !tokens?.access_token || rejectedCurrentToken;
      const scopeRefusal =
        params.interactiveAuthorizationRequired === true
          ? observeMcpOAuthChallengeRefusal(
              {
                identity: params.identity,
                limit: scopeLimit,
                requested: params.scope,
                granted: rejectedCurrentToken ? tokens?.scope : undefined,
              },
              context,
              store.authorizationId,
            )
          : undefined;
      if (
        params.authorizationChallenge === true &&
        params.resourceMetadataUrl &&
        (canDiscoverWithoutGrant || (scopeRefusal && tokens === undefined)) &&
        !store.codeVerifier &&
        !store.lastAuthorizationUrl
      ) {
        await mutateMcpOAuthStore(
          { storeKey, lease, context },
          {
            kind: "authorizationChallenge",
            resourceMetadataUrl: params.resourceMetadataUrl.toString(),
          },
        );
      }
      if (scopeRefusal) {
        throw scopeRefusal;
      }
      if (
        params.authorizationChallenge === true &&
        !canDiscoverWithoutGrant &&
        challengeAppliesToCurrentState
      ) {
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
        if (params.interactiveAuthorizationRequired === true) {
          throw mcpOAuthAuthorizationRequiredError(
            params.identity,
            context.admission,
            "additional",
          );
        }
      }
      if (store.pendingAuthorizationChallenge?.requiresAuthorization === true) {
        if (
          canDiscoverWithoutGrant &&
          params.authorizationChallenge !== true &&
          params.allowMissingToken === true
        ) {
          return undefined;
        }
        throw mcpOAuthAuthorizationRequiredError(
          params.identity,
          context.admission,
          store.tokens && !isWithinMcpOAuthScopeLimit(scopeLimit, store.tokens.scope)
            ? "scopeLimit"
            : "additional",
        );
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
        params.onGrantedScope?.(tokens.scope);
        return tokens.access_token;
      }
      if (!tokens.refresh_token) {
        throw new McpOAuthDiagnosticError(params.identity, "has expired OAuth credentials.");
      }

      const { auth } = await import("@modelcontextprotocol/client");
      await lease.assertOwned();
      const pendingChallenge = store.pendingAuthorizationChallenge;
      await mutateMcpOAuthStore({ storeKey, lease, context }, { kind: "bindTokensIssuer" });
      const boundary = createMcpOAuthRefreshBoundary(
        { storeKey, lease, context },
        params.identity,
        scopeLimit,
      );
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
            scopeLimit?.join(" ") ??
            params.scope ??
            normalizeOptionalString(pendingChallenge?.scope) ??
            normalizeOptionalString(params.config?.scope),
          fetchFn: boundary.wrap(
            withMcpOAuthRegistrationScope(
              withMcpOAuthLeaseSignal(fetchFn, lease.signal),
              scopeLimit,
            ),
          ),
        }).finally(() => boundary.finish());
      } catch (error) {
        if (scopeLimit && error instanceof McpOAuthScopeLimitError) {
          observeMcpOAuthStartupAuthorization(
            params.identity,
            context.admission,
            error,
            "scopeRefused",
            store.authorizationId,
          );
        }
        throw error;
      }
      await lease.assertOwned();
      const refreshedTokens = await provider.tokens();
      if (result !== "AUTHORIZED" || !refreshedTokens?.access_token) {
        throw new McpOAuthDiagnosticError(params.identity, "could not refresh OAuth credentials.");
      }
      params.onGrantedScope?.(refreshedTokens.scope);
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
  config?: McpOAuthConfig;
  insufficientScope?: boolean;
  rejectedAccessToken: string;
  resourceMetadataUrl?: URL;
  scope?: string;
  earlierScope?: string;
  signal?: AbortSignal;
}): Promise<boolean> {
  const storeKey = params.identity.storeKey;
  const scopeLimit = resolveMcpOAuthScopeLimit(params.config);
  return await withMcpOAuthCredentialLease(
    storeKey,
    async (lease, context) => {
      const store = await readMcpOAuthStore(storeKey, context);
      await lease.assertOwned();
      const rejectedCurrentToken = store.tokens?.access_token === params.rejectedAccessToken;
      if (params.insufficientScope === true) {
        const scopeRefusal = observeMcpOAuthChallengeRefusal(
          {
            identity: params.identity,
            limit: scopeLimit,
            requested: params.scope,
            granted: rejectedCurrentToken ? store.tokens?.scope : undefined,
          },
          context,
          store.authorizationId,
        );
        if (scopeRefusal) {
          throw scopeRefusal;
        }
      }
      if (!rejectedCurrentToken) {
        return false;
      }
      const result = await mutateMcpOAuthStore(
        { storeKey, lease, context },
        {
          kind: "authorizationChallenge",
          rejectedAccessToken: params.rejectedAccessToken,
          resourceMetadataUrl: params.resourceMetadataUrl?.toString(),
          scope: normalizeOptionalString(params.scope ?? params.earlierScope),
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

type McpOAuthStatusIdentity = McpOAuthIdentity & { oauth?: McpOAuthConfig };

export async function countMcpOAuthPrincipals(identity: McpOAuthStatusIdentity): Promise<number> {
  return countMcpOAuthStorePrincipals({
    prefix: requesterMcpOAuthStoreKeyPrefix(identity.serverName, identity.serverUrl),
    scopeLimit: resolveMcpOAuthScopeLimit(identity.oauth),
  });
}

export async function readMcpOAuthCredentialsStatuses(
  identities: readonly McpOAuthStatusIdentity[],
): Promise<McpOAuthPrincipalStatus[]> {
  return readMcpOAuthStoreStatuses(
    identities.map(({ storeKey, oauth }) => ({
      storeKey,
      scopeLimit: resolveMcpOAuthScopeLimit(oauth),
    })),
  );
}

export async function readMcpOAuthCredentialsStatus(
  identity: McpOAuthStatusIdentity,
  preparedStore?: McpOAuthStore,
): Promise<McpOAuthPrincipalStatus> {
  const store = preparedStore ?? (await readMcpOAuthStoreReadOnly(identity.storeKey));
  return projectMcpOAuthCredentialsStatus(
    applyMcpOAuthScopeLimit(store, resolveMcpOAuthScopeLimit(identity.oauth)),
  );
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
    forceReauthorization?: boolean;
    retainStoredCredentials?: boolean;
    allowCallbackRelay?: boolean;
    login?: McpOAuthLoginLifecycle;
  },
  lease: OpenClawStateAsyncLeaseContext,
  context: OpenClawStateWorkerContext,
): Promise<"authorized" | "redirect"> {
  const { auth } = await import("@modelcontextprotocol/client");
  const scopeLimit = resolveMcpOAuthScopeLimit(params.config);
  params.login?.assertCurrent();
  const boundary = createMcpOAuthRefreshBoundary(
    { storeKey: params.identity.storeKey, lease, context },
    params.identity,
    scopeLimit,
    params.login?.assertCurrent,
  );
  const provider = await createMcpOAuthClientProvider({
    identity: params.identity,
    config: params.config,
    allowAuthorizationRedirect: true,
    allowCallbackRelay: params.allowCallbackRelay,
    suppressStoredTokens: params.suppressStoredTokens,
    retainStoredCredentials: params.retainStoredCredentials,
    forceReauthorization: params.forceReauthorization,
    replaceAuthorization: Boolean(params.authorizationCode) || params.suppressStoredTokens,
    exchangesCode: Boolean(params.authorizationCode),
    lease,
    login: params.login,
    storeContext: context,
    refreshBoundary: boundary,
  });
  params.login?.assertCurrent();
  let result: Awaited<ReturnType<typeof auth>> | undefined;
  let needsNewClient = false;
  try {
    result = await auth(provider, {
      serverUrl: params.identity.serverUrl,
      authorizationCode: normalizeOptionalString(params.authorizationCode),
      ...(params.forceReauthorization ? { forceReauthorization: true } : {}),
      iss: params.iss,
      resourceMetadataUrl: params.resourceMetadataUrl,
      scope:
        scopeLimit?.join(" ") ??
        normalizeOptionalString(params.scope) ??
        normalizeOptionalString(params.config?.scope),
      fetchFn: boundary.wrap(
        withMcpOAuthRegistrationScope(
          withMcpOAuthLeaseSignal(params.fetchFn, lease.signal, params.login?.assertCurrent),
          scopeLimit,
        ),
      ),
    });
  } catch (error) {
    needsNewClient = error instanceof McpOAuthReplacementClientRequiredError;
    if (!needsNewClient) {
      throw error;
    }
  } finally {
    await boundary.finish({ redirected: needsNewClient || result === "REDIRECT" });
  }
  if (needsNewClient) {
    return await runMcpOAuthAuthorizationAttempt(
      { ...params, forceReauthorization: true },
      lease,
      context,
    );
  }
  params.login?.assertCurrent();
  await lease.assertOwned();
  params.login?.assertCurrent();
  return result === "AUTHORIZED" ? "authorized" : "redirect";
}

export async function startMcpOAuthAuthorization(
  identity: McpOAuthIdentity,
  config: ResolvedHttpMcpTransportConfig,
  opts: {
    redirectUrl?: string;
    allowCallbackRelay?: boolean;
    requestFullScope?: boolean;
    login?: McpOAuthLoginLifecycle;
  },
): Promise<McpOAuthAuthorizationStartResult> {
  const storeKey = identity.storeKey;
  return await withMcpOAuthLease(
    storeKey,
    async (lease, context) => {
      opts.login?.assertCurrent();
      const scopeLimit = resolveMcpOAuthScopeLimit(config.oauth);
      const store = applyMcpOAuthScopeLimit(await readMcpOAuthStore(storeKey, context), scopeLimit);
      opts.login?.assertCurrent();
      await lease.assertOwned();
      opts.login?.assertCurrent();
      const tokenUsable = isStoredMcpOAuthAccessTokenUsable(store, { acceptUnknownExpiry: true });
      const forceReauthorization =
        opts.requestFullScope === true &&
        scopeLimit !== undefined &&
        projectMcpOAuthCredentialsStatus(store).state === "authorized" &&
        !coversMcpOAuthScopeLimit(scopeLimit, store.tokens?.scope);
      if (
        opts.login &&
        !forceReauthorization &&
        !store.refreshClaim &&
        store.pendingAuthorizationChallenge?.requiresAuthorization !== true &&
        tokenUsable
      ) {
        return { status: "authorized" };
      }
      const pendingChallenge = store.pendingAuthorizationChallenge;
      const configuredRedirectUrl =
        normalizeOptionalString(opts.redirectUrl) ??
        normalizeOptionalString(config.oauth?.redirectUrl);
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
          : undefined,
        scope: normalizeOptionalString(pendingChallenge?.scope),
        forceReauthorization,
        retainStoredCredentials: scopeLimit !== undefined && store.tokens !== undefined,
        suppressStoredTokens:
          pendingChallenge?.requiresAuthorization === true ||
          (store.tokens !== undefined && !store.tokens.refresh_token && !tokenUsable),
        login: opts.login,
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
  input: { code: string; iss?: string; consumedState?: string },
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
  const scopeLimit = resolveMcpOAuthScopeLimit(config.oauth);
  const store = applyMcpOAuthScopeLimit(await readMcpOAuthStore(storeKey, context), scopeLimit);
  login?.assertCurrent();
  await lease.assertOwned();
  login?.assertCurrent();
  if (!store.codeVerifier || !store.redirectUrl) {
    throw new Error("Missing MCP OAuth authorization session. Run the login flow again.");
  }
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
      retainStoredCredentials: scopeLimit !== undefined && store.tokens !== undefined,
      login,
    },
    lease,
    context,
  ).catch((error: unknown) => {
    if (error instanceof McpOAuthScopeLimitError) {
      return error;
    }
    throw error;
  });
  login?.assertCurrent();
  if (result !== "authorized" && !(result instanceof McpOAuthScopeLimitError)) {
    throw new Error("MCP OAuth authorization did not complete. Run the login flow again.");
  }
  const options = { storeKey, lease, context };
  const authority = login ? { assertCurrent: login.assertCurrent } : undefined;
  await mutateMcpOAuthStore(options, { kind: "completeAuthorization" }, authority);
  login?.assertCurrent();
  if (result instanceof McpOAuthScopeLimitError) {
    const state = readMcpOAuthAuthorizationState(store.lastAuthorizationUrl);
    if (state && state !== input.consumedState) {
      await consumeOAuthState(options, state, authority);
      login?.assertCurrent();
    }
    throw result;
  }
  await deleteMcpOAuthPendingAuthorization(options, authority);
  login?.assertCurrent();
  return "authorized";
}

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
      const authorizationUrl = store.lastAuthorizationUrl;
      if (!authorizationUrl || readMcpOAuthAuthorizationState(authorizationUrl) !== input.state) {
        return "expired";
      }
      const result = await completeMcpOAuthAuthorizationUnderLease(
        identity,
        config,
        { code: input.code, iss: input.iss, consumedState: input.state },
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
