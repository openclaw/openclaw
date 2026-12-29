import type { OAuthClientProvider } from "@modelcontextprotocol/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawStateAsyncLeaseContext } from "../state/openclaw-state-lease-context.js";
import type { OpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.types.js";
import { operatorMcpOAuthIdentity } from "./mcp-oauth-identity.js";
import { McpOAuthScopeLimitError } from "./mcp-oauth-scope-limit.js";
import { applyMcpOAuthMutation } from "./mcp-oauth-store.mutations.js";
import type { McpOAuthMutation, McpOAuthStore } from "./mcp-oauth-store.types.js";
import {
  completeMcpOAuthAuthorization,
  completeOAuthCallback,
  readMcpOAuthCredentialsStatus,
  resolveMcpOAuthAccessToken,
} from "./mcp-oauth.js";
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
let pendingOwner: string | undefined;
const lease: OpenClawStateAsyncLeaseContext = {
  signal: new AbortController().signal,
  assertCurrent: () => expect(leaseHeld).toBe(true),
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
  pendingOwner = identity.storeKey;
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
  const assertWriteTarget = (options: { storeKey: string; lease: unknown; context: unknown }) => {
    expect(options).toEqual({ storeKey: identity.storeKey, lease, context });
    lease.assertCurrent();
  };
  mocks.consume.mockImplementation(async (options, state: string) => {
    assertWriteTarget(options);
    if (pendingOwner !== options.storeKey || state !== callback.state) {
      return false;
    }
    pendingOwner = undefined;
    return true;
  });
  mocks.deletePending.mockImplementation(async (options) => {
    assertWriteTarget(options);
    pendingOwner = undefined;
  });
  mocks.mutate.mockImplementation(async (options, mutation: McpOAuthMutation) => {
    assertWriteTarget(options);
    const result = applyMcpOAuthMutation(store, mutation);
    store = result.store;
    return structuredClone(result);
  });
});

describe("consumed MCP OAuth callback settlement", () => {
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

  it.each([{}, grant])("settles a definitive refusal under the credential lease", async (prior) => {
    store = { ...prior, ...pending };
    mockIssuedGrant();

    await expect(completeOAuthCallback(identity, config, callback)).rejects.toBeInstanceOf(
      McpOAuthScopeLimitError,
    );

    expect(store).toEqual(prior);
    expect(pendingOwner).toBeUndefined();
    expect(mocks.mutate).toHaveBeenCalledExactlyOnceWith(
      { storeKey: identity.storeKey, lease, context },
      { kind: "completeAuthorization" },
      undefined,
    );
    expect(mocks.deletePending).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(await readMcpOAuthCredentialsStatus(identity, store)).toEqual({
      state: "tokens" in prior ? "authorized" : "unauthenticated",
    });
  });

  it("preserves a replacement attempt when settling a refusal", async () => {
    store = { ...grant, ...pending };
    const refusal = new McpOAuthScopeLimitError("Synthetic scope refusal");
    const replacement = {
      ...grant,
      ...pending,
      lastAuthorizationUrl: `${issuer}/authorize?state=newer-state&scope=docs.read`,
      codeVerifier: "newer-verifier",
    };
    mocks.auth.mockImplementationOnce(async () => {
      store = replacement;
      throw refusal;
    });

    await expect(completeOAuthCallback(identity, config, callback)).rejects.toBe(refusal);
    expect(store).toEqual(replacement);
    expect(mocks.mutate).not.toHaveBeenCalled();
    expect(mocks.deletePending).not.toHaveBeenCalled();
  });

  it("expires an unrelated attempt without exchanging a grant", async () => {
    pendingOwner = "another-owner";
    store = { ...grant, ...pending };

    await expect(completeOAuthCallback(identity, config, callback)).resolves.toBe("expired");
    expect(store).toEqual({ ...grant, ...pending });
    expect(pendingOwner).toBe("another-owner");
    expect(mocks.auth).not.toHaveBeenCalled();
    expect(mocks.mutate).not.toHaveBeenCalled();
  });

  it("leaves pending fields on a transient callback error", async () => {
    store = { ...grant, ...pending };
    const transient = new Error("Synthetic transient error");
    mocks.auth.mockRejectedValueOnce(transient);

    await expect(completeOAuthCallback(identity, config, callback)).rejects.toBe(transient);
    expect(store).toEqual({ ...grant, ...pending });
    expect(mocks.mutate).not.toHaveBeenCalled();
  });

  it("leaves pending fields for the CLI's direct code completion", async () => {
    store = { ...grant, ...pending };
    mockIssuedGrant();

    await expect(
      completeMcpOAuthAuthorization(identity, config, { code: callback.code }),
    ).rejects.toBeInstanceOf(McpOAuthScopeLimitError);
    expect(store).toEqual({ ...grant, ...pending });
    expect(pendingOwner).toBe(identity.storeKey);
    expect(mocks.consume).not.toHaveBeenCalled();
    expect(mocks.mutate).not.toHaveBeenCalled();
  });

  it("saves a confirmed grant and clears the completed link", async () => {
    store = { ...grant, ...pending };
    mockIssuedGrant("docs.read");

    await expect(completeOAuthCallback(identity, config, callback)).resolves.toBe("authorized");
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
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
});

describe("strict scope discovery bookkeeping", () => {
  const storedGrant = {
    ...grant,
    tokens: { access_token: "legacy", token_type: "Bearer", scope: "docs.read" },
  };
  const resourceMetadataUrl = new URL("https://mcp.example.test/metadata");
  const challenge = {
    identity,
    config: config.oauth,
    authorizationChallenge: true,
    interactiveAuthorizationRequired: true,
    scope: "docs.write",
    resourceMetadataUrl,
    fetchFn: mocks.fetch,
  };

  it.each([{}, storedGrant])(
    "saves only discovery metadata for an absent bearer",
    async (prior) => {
      store = prior;
      await expect(
        resolveMcpOAuthAccessToken({ identity, config: config.oauth, allowMissingToken: true }),
      ).resolves.toBeUndefined();

      await expect(resolveMcpOAuthAccessToken(challenge)).rejects.toBeInstanceOf(
        McpOAuthScopeLimitError,
      );
      expect(store).toMatchObject(prior);
      expect(store.pendingAuthorizationChallenge).toEqual({
        resourceMetadataUrl: resourceMetadataUrl.href,
      });
      expect(mocks.auth).not.toHaveBeenCalled();
      expect(mocks.fetch).not.toHaveBeenCalled();
    },
  );

  it("preserves an existing pending authorization link", async () => {
    store = { ...storedGrant, ...pending };
    await expect(resolveMcpOAuthAccessToken(challenge)).rejects.toBeInstanceOf(
      McpOAuthScopeLimitError,
    );
    expect(store).toEqual({ ...storedGrant, ...pending });
    expect(pendingOwner).toBe(identity.storeKey);
    expect(mocks.mutate).not.toHaveBeenCalled();
  });

  it("preserves the default-mode authorization challenge", async () => {
    store = storedGrant;
    await expect(
      resolveMcpOAuthAccessToken({ ...challenge, config: { scope: "docs.read" } }),
    ).rejects.toThrow("requires additional OAuth authorization");
    expect(store.tokens).toEqual(storedGrant.tokens);
    expect(store.pendingAuthorizationChallenge).toEqual({
      resourceMetadataUrl: resourceMetadataUrl.href,
      scope: "docs.write",
      requiresAuthorization: true,
    });
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
});
