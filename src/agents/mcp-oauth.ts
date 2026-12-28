import type { FetchLike } from "@modelcontextprotocol/client";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { racePromiseWithAbortSignal } from "../../packages/retry/src/index.js";
import { logWarn } from "../logger.js";
import type { OpenClawStateLeaseWorkerAuthority } from "../state/openclaw-state-lease-worker-owner.js";
import {
  type OpenClawStateAsyncLeaseContext,
  withOpenClawStateLeaseAsync,
} from "../state/openclaw-state-lease.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import type { OpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.types.js";
import { buildMcpOAuthAuthorizationFetch, buildMcpOAuthHttpFetch } from "./mcp-http-fetch.js";
import { hasStoredMcpOAuthCallbackRelay } from "./mcp-oauth-callback-relay.js";
import {
  McpOAuthDiagnosticError,
  requesterMcpOAuthStoreKeyPrefix,
  type McpOAuthIdentity,
} from "./mcp-oauth-identity.js";
import {
  createMcpOAuthClientProvider,
  type McpOAuthConfig,
  type McpOAuthLoginLifecycle,
  withMcpOAuthLeaseSignal,
} from "./mcp-oauth-provider.js";
import { createMcpOAuthRefreshBoundary } from "./mcp-oauth-refresh-boundary.js";
import {
  applyMcpOAuthScopeLimit,
  assertMcpOAuthScopeChallengeAllowed,
  isWithinMcpOAuthScopeLimit,
  resolveMcpOAuthScopeLimit,
  withMcpOAuthRegistrationScope,
} from "./mcp-oauth-scope-limit.js";
import {
  hasMcpOAuthIssuer,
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
  readMcpOAuthPendingEntry,
  readMcpOAuthStore,
  readMcpOAuthStoreReadOnly,
  readMcpOAuthStoreStatuses,
  restoreMcpOAuthSession,
  mutateMcpOAuthStore,
  writeMcpOAuthPendingAuthorization,
  type McpOAuthStore,
} from "./mcp-oauth-store.js";
import { MCP_OAUTH_DEFAULT_REDIRECT_URL } from "./mcp-oauth-store.mutations.js";
import type { McpOAuthSessionRestore } from "./mcp-oauth-store.types.js";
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
  const scopeLimit = resolveMcpOAuthScopeLimit(params.config);
  const caller = params.signal;
  caller?.throwIfAborted();
  if (params.authorizationChallenge !== true) {
    const store = applyMcpOAuthScopeLimit(await readMcpOAuthStoreReadOnly(storeKey), scopeLimit);
    caller?.throwIfAborted();
    if (
      store.pendingAuthorizationChallenge?.requiresAuthorization !== true &&
      !store.refreshClaim &&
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
      const store = applyMcpOAuthScopeLimit(await readMcpOAuthStore(storeKey, context), scopeLimit);
      await lease.assertOwned();
      // Unstamped tokens are treated as missing: they require a new sign-in.
      const tokens = hasMcpOAuthIssuer(store.tokens) ? store.tokens : undefined;
      const rejectedCurrentToken = params.rejectedAccessToken === tokens?.access_token;
      const challengeAppliesToCurrentState = !tokens?.access_token || rejectedCurrentToken;
      if (params.interactiveAuthorizationRequired === true) {
        assertMcpOAuthScopeChallengeAllowed({
          identity: params.identity,
          limit: scopeLimit,
          requested: params.scope,
          granted: rejectedCurrentToken ? tokens?.scope : undefined,
        });
      }
      if (params.authorizationChallenge === true && challengeAppliesToCurrentState) {
        const resourceMetadataUrl = params.resourceMetadataUrl?.toString();
        const scope = normalizeOptionalString(params.scope);
        if (resourceMetadataUrl || scope || params.interactiveAuthorizationRequired === true) {
          await mutateMcpOAuthStore(
            { storeKey, lease, context },
            {
              kind: "authorizationChallenge",
              resourceMetadataUrl,
              scope: scopeLimit?.join(" ") ?? scope,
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
  return await withMcpOAuthLease(
    storeKey,
    async (lease, context) => {
      const store = await readMcpOAuthStore(storeKey, context);
      await lease.assertOwned();
      const rejectedCurrentToken = store.tokens?.access_token === params.rejectedAccessToken;
      if (params.insufficientScope === true) {
        assertMcpOAuthScopeChallengeAllowed({
          identity: params.identity,
          limit: scopeLimit,
          requested: params.scope,
          granted: rejectedCurrentToken ? store.tokens?.scope : undefined,
        });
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
          scope:
            scopeLimit?.join(" ") ?? normalizeOptionalString(params.scope ?? params.earlierScope),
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
    allowCallbackRelay?: boolean;
    login?: McpOAuthLoginLifecycle;
    beforeSessionWrite?: (authorizationUrl?: string) => void;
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
    replaceAuthorization: Boolean(params.authorizationCode) || params.suppressStoredTokens,
    lease,
    login: params.login,
    beforeSessionWrite: params.beforeSessionWrite,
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
  } finally {
    await boundary.finish({ redirected: result === "REDIRECT" });
  }
  params.login?.assertCurrent();
  await lease.assertOwned();
  params.login?.assertCurrent();
  return result === "AUTHORIZED" ? "authorized" : "redirect";
}

async function restoreStoppedMcpOAuthSession(
  identity: McpOAuthIdentity,
  restore: McpOAuthSessionRestore,
  context: OpenClawStateWorkerContext,
): Promise<void> {
  const { storeKey } = identity;
  try {
    await withMcpOAuthLease(
      storeKey,
      (lease) => restoreMcpOAuthSession({ storeKey, lease, context }, restore),
      undefined,
      context,
    );
  } catch (error) {
    const { redactMcpDiagnosticError } = await import("./mcp-error.js");
    logWarn(
      `bundle-mcp: could not clean up a stopped sign-in for server "${identity.serverName}": ${redactMcpDiagnosticError(error)}`,
    );
  }
}

export async function startMcpOAuthAuthorization(
  identity: McpOAuthIdentity,
  config: ResolvedHttpMcpTransportConfig,
  opts: { redirectUrl?: string; allowCallbackRelay?: boolean; login?: McpOAuthLoginLifecycle },
): Promise<McpOAuthAuthorizationStartResult> {
  const storeKey = identity.storeKey;
  const storeContext = captureOpenClawStateWorkerContext();
  let restore: McpOAuthSessionRestore | undefined;
  return await withMcpOAuthLease<McpOAuthAuthorizationStartResult>(
    storeKey,
    async (lease, context) => {
      opts.login?.assertCurrent();
      const store = applyMcpOAuthScopeLimit(
        await readMcpOAuthStore(storeKey, context),
        resolveMcpOAuthScopeLimit(config.oauth),
      );
      opts.login?.assertCurrent();
      await lease.assertOwned();
      opts.login?.assertCurrent();
      const tokenUsable = isStoredMcpOAuthAccessTokenUsable(store, { acceptUnknownExpiry: true });
      if (
        opts.login &&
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
      let beforeSessionWrite: ((authorizationUrl?: string) => void) | undefined;
      if (opts.login) {
        const { codeVerifier, lastAuthorizationUrl, clientInformation } = store;
        const earlierState = readMcpOAuthAuthorizationState(lastAuthorizationUrl);
        const earlierPending = earlierState
          ? await readMcpOAuthPendingEntry(earlierState, context)
          : undefined;
        opts.login.assertCurrent();
        const session = lastAuthorizationUrl
          ? {
              codeVerifier,
              lastAuthorizationUrl,
              redirectUrl: store.redirectUrl,
              clientInformation: hasMcpOAuthIssuer(clientInformation)
                ? clientInformation
                : undefined,
            }
          : undefined;
        beforeSessionWrite = (authorizationUrl = lastAuthorizationUrl) => {
          restore = authorizationUrl
            ? { authorizationUrl, session, pending: earlierPending }
            : undefined;
        };
      }
      const attempt = {
        identity,
        config: oauthConfig,
        fetchFn: buildMcpOAuthAuthorizationFetch(config, opts.login?.assertCurrent),
        allowCallbackRelay: opts.allowCallbackRelay,
        resourceMetadataUrl: pendingChallenge?.resourceMetadataUrl
          ? new URL(pendingChallenge.resourceMetadataUrl)
          : undefined,
        scope: normalizeOptionalString(pendingChallenge?.scope),
        suppressStoredTokens:
          pendingChallenge?.requiresAuthorization === true ||
          (store.tokens !== undefined && !store.tokens.refresh_token && !tokenUsable),
        login: opts.login,
        beforeSessionWrite,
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
    storeContext,
  )
    .then((started) => {
      if (started.status === "redirect") {
        opts.login?.assertCurrent();
      }
      return started;
    })
    .catch(async (error: unknown) => {
      if (restore) {
        await restoreStoppedMcpOAuthSession(identity, restore, storeContext);
      }
      throw error;
    });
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
  const store = applyMcpOAuthScopeLimit(
    await readMcpOAuthStore(storeKey, context),
    resolveMcpOAuthScopeLimit(config.oauth),
  );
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
