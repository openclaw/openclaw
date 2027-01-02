import type { OAuthClientProvider } from "@modelcontextprotocol/client";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { OpenClawStateAsyncLeaseContext } from "../state/openclaw-state-lease-context.js";
import type { OpenClawStateLeaseWorkerAuthority } from "../state/openclaw-state-lease-worker-owner.js";
import type { OpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.types.js";
import { withMcpOAuthBearer } from "./mcp-oauth-fetch.js";
import { operatorMcpOAuthIdentity, requesterMcpOAuthIdentity } from "./mcp-oauth-identity.js";
import { McpOAuthScopeLimitError } from "./mcp-oauth-scope-limit.js";
import { retainMcpOAuthAuthorizationState } from "./mcp-oauth-store.authorization.js";
import { applyMcpOAuthMutation } from "./mcp-oauth-store.mutations.js";
import type { McpOAuthMutation, McpOAuthStore } from "./mcp-oauth-store.types.js";
import {
  completeMcpOAuthAuthorization,
  completeOAuthCallback,
  readMcpOAuthCredentialsStatus,
  resolveMcpOAuthAccessToken,
} from "./mcp-oauth.js";
import { createMcpStartupBackoff } from "./mcp-startup-backoff.js";
import type { ResolvedHttpMcpTransportConfig } from "./mcp-transport-config.js";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  consume: vi.fn(),
  deletePending: vi.fn(),
  fetch: vi.fn(async () => {
    throw new Error("Unexpected OAuth fetch");
  }),
  mutate: vi.fn(),
  read: vi.fn(),
  withLease: vi.fn(),
}));

vi.mock("@modelcontextprotocol/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@modelcontextprotocol/client")>()),
  auth: mocks.auth,
}));
// mock-isolation: the synthetic store never opens an OpenClaw database.
vi.mock("./mcp-oauth-store.js", () => ({
  readMcpOAuthStore: mocks.read,
  readMcpOAuthStoreReadOnly: mocks.read,
  mutateMcpOAuthStore: mocks.mutate,
  consumeOAuthState: mocks.consume,
  deleteMcpOAuthPendingAuthorization: mocks.deletePending,
}));
// mock-isolation: all reads and writes use synthetic admission and lease ownership.
vi.mock("../state/openclaw-state-lease.js", () => ({
  withOpenClawStateLeaseAsync: mocks.withLease,
}));
vi.mock("../state/openclaw-state-worker-context.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../state/openclaw-state-worker-context.js")>()),
  captureOpenClawStateWorkerContext: () => context,
}));
vi.mock("./mcp-http-fetch.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./mcp-http-fetch.js")>()),
  buildMcpOAuthAuthorizationFetch: () => mocks.fetch,
  buildMcpOAuthHttpFetch: () => mocks.fetch,
}));

const serverUrl = "https://mcp.example.test/rpc";
const issuer = "https://auth.example.test";
const identity = operatorMcpOAuthIdentity("synthetic", serverUrl);
const config: ResolvedHttpMcpTransportConfig = {
  kind: "http",
  transportType: "streamable-http",
  description: "Synthetic MCP",
  url: serverUrl,
  auth: "oauth",
  oauth: { strictScope: true, scope: "docs.read" },
  connectionTimeoutMs: 1000,
  requestTimeoutMs: 1000,
  supportsParallelToolCalls: false,
};
const databasePath = "/synthetic/mcp/state.sqlite";
const context: OpenClawStateWorkerContext = {
  admission: {
    coordinationKey: databasePath,
    databasePath,
    identity: { key: databasePath, canonicalPath: databasePath },
    isCurrent: () => true,
    assertCurrent() {},
  },
  environment: { OPENCLAW_STATE_DIR: "/synthetic/mcp" },
};
const grant = {
  tokens: { access_token: "previous", token_type: "Bearer", scope: "docs.read", issuer },
  authorizationId: "previous-grant",
};
const pending = {
  codeVerifier: "synthetic-verifier",
  lastAuthorizationUrl: `${issuer}/authorize?state=synthetic-state&scope=docs.read`,
  redirectUrl: "https://callback.example.test/return",
};
const callback = { code: "synthetic-code", state: "synthetic-state" };
let store: McpOAuthStore;
let leaseHeld = false;
let leaseLoss: Error | undefined;
let pendingOwner: string | undefined;
let pendingState: string;
const lease: OpenClawStateAsyncLeaseContext = {
  signal: new AbortController().signal,
  assertCurrent() {
    expect(leaseHeld).toBe(true);
    if (leaseLoss) {
      throw leaseLoss;
    }
  },
  async assertOwned() {
    this.assertCurrent();
  },
  async renew() {
    this.assertCurrent();
  },
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.auth.mockReset();
  store = {};
  leaseLoss = undefined;
  pendingOwner = identity.storeKey;
  pendingState = callback.state;
  mocks.withLease.mockImplementation(
    async (
      options: { key: string },
      admitted: OpenClawStateWorkerContext,
      run: (ownedLease: OpenClawStateAsyncLeaseContext) => Promise<unknown>,
    ) => {
      expect(options.key).toBe(identity.storeKey);
      expect(admitted).toBe(context);
      expect(leaseHeld).toBe(false);
      leaseHeld = true;
      try {
        return await run(lease);
      } finally {
        leaseHeld = false;
      }
    },
  );
  mocks.read.mockImplementation(async (storeKey: string) => {
    expect(storeKey).toBe(identity.storeKey);
    return structuredClone(store);
  });
  const assertWriteTarget = async (
    options: { storeKey: string; lease: unknown; context: unknown },
    authority?: OpenClawStateLeaseWorkerAuthority,
  ) => {
    expect(options).toEqual({ storeKey: identity.storeKey, lease, context });
    authority?.assertCurrent();
    await lease.assertOwned();
    authority?.assertCurrent();
  };
  mocks.consume.mockImplementation(async (options, state: string, authority) => {
    await assertWriteTarget(options, authority);
    if (pendingOwner !== options.storeKey || state !== pendingState) {
      return false;
    }
    pendingOwner = undefined;
    return true;
  });
  mocks.deletePending.mockImplementation(async (options, authority) => {
    await assertWriteTarget(options, authority);
    pendingOwner = undefined;
  });
  mocks.mutate.mockImplementation(async (options, mutation: McpOAuthMutation, authority) => {
    await assertWriteTarget(options, authority);
    const result = applyMcpOAuthMutation(store, mutation);
    store = result.store;
    return structuredClone(result);
  });
});

describe.each([
  {
    caller: "Gateway callback",
    complete: () => completeOAuthCallback(identity, config, callback),
  },
  {
    caller: "local code completion",
    complete: () => completeMcpOAuthAuthorization(identity, config, { code: callback.code }),
  },
])("MCP OAuth settlement through $caller", ({ complete, caller }) => {
  const mockIssuedGrant = (scope?: string) =>
    mocks.auth.mockImplementation(async (provider: OAuthClientProvider) => {
      await provider.saveTokens({
        access_token: "synthetic-issued",
        token_type: "Bearer",
        issuer,
        ...(scope === undefined ? {} : { scope }),
      });
      return "AUTHORIZED";
    });

  it.each([
    { prior: {}, scope: undefined, state: "unauthenticated", detail: undefined },
    {
      prior: grant,
      scope: "docs.write?key=synthetic-private",
      state: "authorized",
      detail: '"docs.write?***"',
    },
  ])("settles a definitive refusal and leaves $state status", async (entry) => {
    store = { ...entry.prior, ...pending };
    mockIssuedGrant(entry.scope);

    const completion = complete();
    await expect(completion).rejects.toMatchObject({
      name: "McpOAuthScopeLimitError",
      message: expect.stringContaining("`oauth.strictScope`"),
      operatorDetail: entry.detail,
    });
    await expect(completion).rejects.not.toThrow("synthetic-private");

    expect(store).toEqual(entry.prior);
    expect(pendingOwner).toBeUndefined();
    expect(mocks.mutate).toHaveBeenCalledExactlyOnceWith(
      { storeKey: identity.storeKey, lease, context },
      { kind: "completeAuthorization" },
      undefined,
    );
    expect(mocks.consume).toHaveBeenCalledExactlyOnceWith(
      { storeKey: identity.storeKey, lease, context },
      callback.state,
      undefined,
    );
    expect(mocks.deletePending).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(await readMcpOAuthCredentialsStatus(identity, store)).toEqual({
      state: entry.state,
    });
  });

  it("preserves the stored attempt when lease ownership is lost during exchange", async () => {
    store = { ...grant, ...pending };
    const lost = new Error("Synthetic credential lease lost");
    mocks.auth.mockImplementationOnce(async () => {
      leaseLoss = lost;
      throw new McpOAuthScopeLimitError("Synthetic scope refusal");
    });

    await expect(complete()).rejects.toBe(lost);
    expect(store).toEqual({ ...grant, ...pending });
    expect(pendingOwner).toBe(caller === "Gateway callback" ? undefined : identity.storeKey);
    expect(mocks.deletePending).not.toHaveBeenCalled();
  });

  it("leaves sign-in fields on a transient error", async () => {
    store = { ...grant, ...pending };
    const transient = new Error("Synthetic transient error");
    mocks.auth.mockRejectedValueOnce(transient);

    await expect(complete()).rejects.toBe(transient);
    expect(store).toEqual({ ...grant, ...pending });
    expect(mocks.mutate).not.toHaveBeenCalled();
    expect(mocks.deletePending).not.toHaveBeenCalled();
    expect(pendingOwner).toBe(caller === "Gateway callback" ? undefined : identity.storeKey);
    if (caller === "local code completion") {
      mockIssuedGrant("docs.read");
      await expect(complete()).resolves.toBe("authorized");
    }
  });

  it("saves a confirmed grant and clears the completed link", async () => {
    store = { ...grant, ...pending };
    mockIssuedGrant("docs.read");

    await expect(complete()).resolves.toBe("authorized");
    expect(store.tokens).toEqual({
      access_token: "synthetic-issued",
      token_type: "Bearer",
      scope: "docs.read",
      issuer,
    });
    expect(store.authorizationId).not.toBe(grant.authorizationId);
    expect(store).not.toHaveProperty("lastAuthorizationUrl");
    expect(store).not.toHaveProperty("codeVerifier");
    expect(store).not.toHaveProperty("redirectUrl");
    expect(pendingOwner).toBeUndefined();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
});

it("expires an unrelated callback without exchanging a grant", async () => {
  pendingOwner = "another-owner";
  store = { ...grant, ...pending };

  await expect(completeOAuthCallback(identity, config, callback)).resolves.toBe("expired");
  expect(store).toEqual({ ...grant, ...pending });
  expect(pendingOwner).toBe("another-owner");
  expect(mocks.auth).not.toHaveBeenCalled();
  expect(mocks.mutate).not.toHaveBeenCalled();
});

it("keeps a different pending state when settling a locally completed attempt", async () => {
  store = { ...grant, ...pending };
  pendingState = "different-state";
  mocks.auth.mockRejectedValueOnce(new McpOAuthScopeLimitError("Synthetic scope refusal"));

  await expect(
    completeMcpOAuthAuthorization(identity, config, { code: callback.code }),
  ).rejects.toBeInstanceOf(McpOAuthScopeLimitError);
  expect(store).toEqual(grant);
  expect(pendingOwner).toBe(identity.storeKey);
  expect(pendingState).toBe("different-state");
});

it("honors login lifecycle loss before settling a refused grant", async () => {
  store = { ...grant, ...pending };
  const lifecycle = new AbortController();
  const inactive = new Error("Synthetic login lifecycle ended");
  mocks.auth.mockImplementationOnce(async () => {
    lifecycle.abort(inactive);
    throw new McpOAuthScopeLimitError("Synthetic scope refusal");
  });

  await expect(
    completeOAuthCallback(identity, config, callback, {
      signal: lifecycle.signal,
      assertCurrent: () => lifecycle.signal.throwIfAborted(),
      onAuthorizationPublished: vi.fn(),
      beforeTokensSaved: vi.fn(),
      onTokensSaved: vi.fn(),
    }),
  ).rejects.toBe(inactive);
  expect(store).toEqual({ ...grant, ...pending });
  expect(mocks.mutate).not.toHaveBeenCalled();
  expect(mocks.deletePending).not.toHaveBeenCalled();
});

const resourceMetadataUrl = "https://mcp.example.test/metadata";
function challengeResponse(status: number, challenge: string) {
  const cancel = vi.fn();
  const response = new Response(new ReadableStream({ cancel }), {
    status,
    headers: { "www-authenticate": `Bearer ${challenge}` },
  });
  return { response, cancel };
}

function scopeRefusalResponse() {
  return challengeResponse(
    403,
    `error="insufficient_scope", scope="docs.write", resource_metadata="${resourceMetadataUrl}"`,
  );
}

function mockResource(oauth = config.oauth) {
  const request = vi.fn<(url: string | URL, init?: RequestInit) => Promise<Response>>(async () => {
    throw new Error("Unexpected synthetic resource request");
  });
  const fetch = withMcpOAuthBearer({
    identity,
    config: oauth,
    authFetchFn: mocks.fetch,
    fetchFn: request,
  });
  return { request, fetch };
}

function observedCatalog() {
  const catalog = createMcpStartupBackoff({
    identity: ["/synthetic", undefined, undefined, identity.serverName, "synthetic-config"],
    signal: new AbortController().signal,
    recoveryRetryMs: 5000,
    runScoped: true,
  });
  const owner = retainMcpOAuthAuthorizationState(context.admission, identity.storeKey);
  onTestFinished(() => {
    catalog.dispose();
    owner.release();
  });
  return { catalog, owner };
}

it.each(["initial", "retried"])(
  "observes a typed refusal on the %s bearer response until a replacement is committed",
  async (path) => {
    const { catalog, owner } = observedCatalog();
    const otherOwner = retainMcpOAuthAuthorizationState(
      context.admission,
      requesterMcpOAuthIdentity(identity.serverName, serverUrl, { requesterSenderId: "other" })
        .storeKey,
    );
    onTestFinished(otherOwner.release);
    const { request, fetch } = mockResource();
    const { response, cancel } = scopeRefusalResponse();
    const replacement = {
      ...grant,
      authorizationId: "replacement",
      tokens: { ...grant.tokens, access_token: "replacement" },
    };
    const first = challengeResponse(401, 'error="invalid_token"');
    store = grant;
    owner.prepareRead()({ authorizationId: grant.authorizationId });
    const expectedBearers = ["Bearer previous"];
    if (path === "retried") {
      request.mockImplementationOnce(async () => {
        store = replacement;
        owner.fence()(true, { authorizationId: replacement.authorizationId });
        return first.response;
      });
      expectedBearers.push("Bearer replacement");
    }
    request.mockResolvedValueOnce(response);

    await expect(catalog.observeCatalog(() => fetch(serverUrl))).rejects.toBeInstanceOf(
      McpOAuthScopeLimitError,
    );
    expect(store).toEqual(path === "retried" ? replacement : grant);
    expect(
      request.mock.calls.map(([, init]) => new Headers(init?.headers).get("authorization")),
    ).toEqual(expectedBearers);
    expect(cancel).toHaveBeenCalledOnce();
    expect(first.cancel).toHaveBeenCalledTimes(path === "retried" ? 1 : 0);
    expect(mocks.mutate).not.toHaveBeenCalled();
    expect(mocks.auth).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();

    otherOwner.fence()(true, { authorizationId: "other-owner-sign-in" });
    expect(catalog.clearReplacedCatalogRefusal()).toBe(false);
    owner.fence()(true, { authorizationId: store.authorizationId ?? null });
    expect(catalog.clearReplacedCatalogRefusal()).toBe(false);
    owner.fence()(true, { authorizationId: null });
    expect(catalog.clearReplacedCatalogRefusal()).toBe(false);
    owner.fence()(true, { authorizationId: "new-sign-in" });
    expect(catalog.clearReplacedCatalogRefusal()).toBe(true);
    expect(catalog.clearReplacedCatalogRefusal()).toBe(false);

    store = { ...replacement, authorizationId: "new-sign-in" };
    const success = new Response("synthetic-success");
    request.mockResolvedValueOnce(success);
    await expect(catalog.observeCatalog(() => fetch(serverUrl))).resolves.toBe(success);
    expect(new Headers(request.mock.lastCall?.[1]?.headers).get("authorization")).toBe(
      "Bearer replacement",
    );
  },
);

describe("strict scope discovery bookkeeping", () => {
  const storedGrant = {
    ...grant,
    tokens: { access_token: "legacy", token_type: "Bearer", scope: "docs.read" },
  };
  const unconfirmedGrant = {
    ...grant,
    tokens: {
      access_token: "stored",
      token_type: "Bearer",
      issuer,
      refresh_token: "synthetic-refresh",
    },
  };

  it.each([
    { saved: "no grant", prior: {} },
    { saved: "an unstamped grant", prior: storedGrant },
    { saved: "a grant without scope evidence", prior: unconfirmedGrant },
  ])("saves only discovery metadata with $saved", async ({ prior }) => {
    store = prior;
    const { request, fetch } = mockResource();
    const { response, cancel } = scopeRefusalResponse();
    const { catalog, owner } = observedCatalog();
    owner.prepareRead()({ authorizationId: store.authorizationId ?? null });
    request.mockResolvedValueOnce(response);

    await expect(catalog.observeCatalog(() => fetch(serverUrl))).rejects.toBeInstanceOf(
      McpOAuthScopeLimitError,
    );
    expect(store).toEqual({
      ...prior,
      ...("tokens" in prior ? {} : { credentialState: "uninitialized" }),
      pendingAuthorizationChallenge: { resourceMetadataUrl },
    });
    expect(request).toHaveBeenCalledOnce();
    expect(new Headers(request.mock.calls[0]?.[1]?.headers).has("authorization")).toBe(false);
    expect(cancel).toHaveBeenCalledOnce();
    expect(catalog.clearReplacedCatalogRefusal()).toBe(false);
    owner.fence()(true, { authorizationId: "new-sign-in" });
    expect(catalog.clearReplacedCatalogRefusal()).toBe(true);
    expect(mocks.auth).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("preserves an existing pending authorization link", async () => {
    const { request, fetch } = mockResource();
    request.mockResolvedValueOnce(scopeRefusalResponse().response);
    store = { ...unconfirmedGrant, ...pending };
    await expect(fetch(serverUrl)).rejects.toBeInstanceOf(McpOAuthScopeLimitError);
    expect(store).toEqual({ ...unconfirmedGrant, ...pending });
    expect(request).toHaveBeenCalledOnce();
    expect(new Headers(request.mock.calls[0]?.[1]?.headers).has("authorization")).toBe(false);
    expect(pendingOwner).toBe(identity.storeKey);
    expect(mocks.mutate).not.toHaveBeenCalled();
  });

  it("learns the discovery URL on a 401 and still requires a confirmed sign-in", async () => {
    const { request, fetch } = mockResource();
    const { response, cancel } = challengeResponse(
      401,
      `error="invalid_token", resource_metadata="${resourceMetadataUrl}"`,
    );
    store = unconfirmedGrant;
    request.mockResolvedValueOnce(response);

    await expect(fetch(serverUrl)).rejects.toThrow("saved sign-in is not confirmed");
    expect(request).toHaveBeenCalledOnce();
    expect(new Headers(request.mock.calls[0]?.[1]?.headers).has("authorization")).toBe(false);
    expect(cancel).toHaveBeenCalledOnce();
    expect(store).toEqual({
      ...unconfirmedGrant,
      pendingAuthorizationChallenge: { resourceMetadataUrl },
    });
    expect(mocks.auth).not.toHaveBeenCalled();
    await expect(resolveMcpOAuthAccessToken({ identity, config: config.oauth })).rejects.toThrow(
      "saved sign-in is not confirmed",
    );
  });

  it.each([
    { block: "an uncertain refresh", extra: { refreshClaim: "synthetic-claim" } },
    {
      block: "an existing authorization requirement",
      extra: { pendingAuthorizationChallenge: { requiresAuthorization: true as const } },
    },
  ])("keeps $block ahead of optional discovery", async ({ extra }) => {
    const { request, fetch } = mockResource();
    store = { ...unconfirmedGrant, ...extra };
    await expect(fetch(serverUrl)).rejects.toThrow("saved sign-in is not confirmed");
    expect(request).not.toHaveBeenCalled();
    expect(mocks.auth).not.toHaveBeenCalled();
    expect(mocks.mutate).not.toHaveBeenCalled();
  });

  it("uses the saved grant without scope evidence when strict scope is off", async () => {
    const { request, fetch } = mockResource({ scope: "docs.read" });
    const response = new Response("synthetic-success");
    store = unconfirmedGrant;
    request.mockResolvedValueOnce(response);

    await expect(fetch(serverUrl)).resolves.toBe(response);
    expect(request).toHaveBeenCalledOnce();
    expect(new Headers(request.mock.calls[0]?.[1]?.headers).get("authorization")).toBe(
      "Bearer stored",
    );
    expect(store).toEqual(unconfirmedGrant);
    expect(mocks.mutate).not.toHaveBeenCalled();
  });

  it("preserves the default-mode authorization challenge", async () => {
    store = storedGrant;
    const { request, fetch } = mockResource({ scope: "docs.read" });
    request.mockResolvedValueOnce(scopeRefusalResponse().response);
    await expect(fetch(serverUrl)).rejects.toThrow("requires additional OAuth authorization");
    expect(store.tokens).toEqual(storedGrant.tokens);
    expect(store.pendingAuthorizationChallenge).toEqual({
      resourceMetadataUrl,
      scope: "docs.write",
      requiresAuthorization: true,
    });
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
});
