import type { FetchLike } from "@modelcontextprotocol/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawStateDatabaseReadAdmission } from "../state/openclaw-state-db-async-lifecycle.js";
import { withMcpOAuthBearer } from "./mcp-oauth-fetch.js";
import { operatorMcpOAuthIdentity, requesterMcpOAuthIdentity } from "./mcp-oauth-identity.js";
import {
  canReuseMcpOAuthRequest,
  confirmMcpOAuthGrantedScope,
  McpOAuthScopeLimitError,
} from "./mcp-oauth-scope-limit.js";
import { retainMcpOAuthAuthorizationState } from "./mcp-oauth-store.authorization.js";
import type { McpOAuthStore } from "./mcp-oauth-store.types.js";
import { resolveMcpOAuthAccessToken } from "./mcp-oauth.js";
import { createMcpStartupBackoff, resetMcpStartupBackoff } from "./mcp-startup-backoff.js";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  finish: vi.fn(),
  readStore: vi.fn(),
  mutateStore: vi.fn(),
  warn: vi.fn(),
}));

vi.mock("@modelcontextprotocol/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@modelcontextprotocol/client")>()),
  auth: mocks.auth,
}));
// mock-isolation: keep credential storage and leases entirely in memory.
vi.mock("./mcp-oauth-store.js", () => ({
  readMcpOAuthStore: mocks.readStore,
  readMcpOAuthStoreReadOnly: mocks.readStore,
  mutateMcpOAuthStore: mocks.mutateStore,
}));
// mock-isolation: the credential observation needs only synthetic database admission.
vi.mock("../state/openclaw-state-worker-context.js", () => ({
  captureOpenClawStateWorkerContext: () => ({ admission }),
}));
// mock-isolation: exercise startup credential resolution without acquiring a lease.
vi.mock("../state/openclaw-state-lease.js", () => ({
  withOpenClawStateLeaseAsync: async (
    _options: unknown,
    _context: unknown,
    run: (lease: { assertOwned: () => Promise<void>; signal: AbortSignal }) => Promise<unknown>,
  ) => await run({ assertOwned: async () => {}, signal: new AbortController().signal }),
}));
vi.mock("./mcp-oauth-provider.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./mcp-oauth-provider.js")>()),
  createMcpOAuthClientProvider: vi.fn(),
}));
// mock-isolation: supply renewal or settlement outcomes without making token requests.
vi.mock("./mcp-oauth-refresh-boundary.js", () => ({
  createMcpOAuthRefreshBoundary: () => ({
    wrap: (fetchFn: FetchLike) => fetchFn,
    finish: mocks.finish,
  }),
}));
vi.mock("../logger.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../logger.js")>()),
  logWarn: mocks.warn,
}));

const serverUrl = "https://mcp.invalid/resource";
const discoveryUrl = "https://mcp.invalid/discovery";
const operator = operatorMcpOAuthIdentity("docs", serverUrl);
const firstRequester = { requesterSenderId: "fixture-one" };
const secondRequester = { requesterSenderId: "fixture-two" };
const first = requesterMcpOAuthIdentity("docs", serverUrl, firstRequester);
const second = requesterMcpOAuthIdentity("docs", serverUrl, secondRequester);
const policy = { strictScope: true, scope: "docs.read" };
const tokens = {
  access_token: "fixture-access",
  refresh_token: "fixture-refresh",
  token_type: "Bearer",
  issuer: "https://issuer.invalid",
  scope: "docs.read",
};
const admission: OpenClawStateDatabaseReadAdmission = {
  databasePath: "/fixture/state.sqlite",
  coordinationKey: "fixture-database",
  identity: { key: "fixture-database", canonicalPath: "/fixture/state.sqlite" },
  assertCurrent: () => {},
  isCurrent: () => true,
};

beforeEach(() => {
  mocks.auth.mockReset();
  mocks.finish.mockReset();
  mocks.readStore.mockReset().mockResolvedValue({});
  mocks.mutateStore.mockReset();
  mocks.warn.mockClear();
});

afterEach(() => resetMcpStartupBackoff());

async function requestWithChallenge(challenge: string, strictScope: boolean, scope = policy.scope) {
  const fetchFn = vi.fn<FetchLike>().mockResolvedValue(
    new Response(null, {
      status: 401,
      headers: { "www-authenticate": `Bearer ${challenge}, resource_metadata="${discoveryUrl}"` },
    }),
  );
  const request = withMcpOAuthBearer({
    fetchFn,
    authFetchFn: fetchFn,
    identity: operator,
    config: { scope, strictScope },
  });
  await request(serverUrl);
}

describe("MCP OAuth challenge policy", () => {
  it.each([false, true])(
    "refuses an explicit scope challenge with saved credentials %s",
    async (saved) => {
      mocks.readStore.mockResolvedValue(saved ? ({ tokens } satisfies McpOAuthStore) : {});
      await expect(
        requestWithChallenge('error="insufficient_scope", scope="docs.write"', true),
      ).rejects.toBeInstanceOf(McpOAuthScopeLimitError);
      if (saved) {
        expect(mocks.mutateStore).not.toHaveBeenCalled();
      } else {
        expect(mocks.mutateStore).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
          kind: "authorizationChallenge",
          resourceMetadataUrl: discoveryUrl,
        });
      }
      expect(mocks.auth).not.toHaveBeenCalled();
      expect(mocks.warn).toHaveBeenCalledOnce();
      expect(mocks.warn.mock.calls[0]?.[0]).not.toContain("docs.write");
    },
  );

  it("keeps first sign-in available for an unnamed challenge with only offline_access allowed", async () => {
    await expect(
      requestWithChallenge('error="insufficient_scope"', true, "offline_access"),
    ).rejects.toThrow("requires additional OAuth authorization");
    expect(mocks.mutateStore).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
      kind: "authorizationChallenge",
      resourceMetadataUrl: discoveryUrl,
      scope: undefined,
      requiresAuthorization: true,
    });
    expect(mocks.auth).not.toHaveBeenCalled();
  });

  it("reports that the saved sign-in already covers an unnamed challenge with a confirmed grant", async () => {
    mocks.readStore.mockResolvedValue({
      tokens: { ...tokens, scope: "offline_access" },
    } satisfies McpOAuthStore);
    await expect(
      requestWithChallenge('error="insufficient_scope"', true, "offline_access"),
    ).rejects.toThrow("The saved sign-in already has every scope it can get");
    expect(mocks.mutateStore).not.toHaveBeenCalled();
    expect(mocks.auth).not.toHaveBeenCalled();
  });

  it.each([
    {
      strictScope: false,
      challenge: 'error="insufficient_scope", scope="docs.write"',
      scope: "docs.write",
    },
    {
      strictScope: true,
      challenge: 'error="invalid_token", scope="docs.read"',
      scope: "docs.read",
    },
  ])(
    "offers ordinary first sign-in for $challenge with strictScope=$strictScope",
    async ({ strictScope, challenge, scope }) => {
      await expect(requestWithChallenge(challenge, strictScope)).rejects.toThrow(
        "requires OAuth authorization",
      );
      expect(mocks.mutateStore).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
        kind: "authorizationChallenge",
        resourceMetadataUrl: discoveryUrl,
        scope,
      });
      expect(mocks.auth).not.toHaveBeenCalled();
    },
  );
});

it("returns no optional bearer and requires sign-in for a saved grant without recorded scope", async () => {
  mocks.readStore.mockResolvedValue({
    tokens: { ...tokens, scope: undefined },
  } satisfies McpOAuthStore);
  const fetchFn = vi.fn<FetchLike>();
  const params = { identity: operator, config: policy, fetchFn };

  await expect(resolveMcpOAuthAccessToken(params)).rejects.toThrow("requires a new sign-in");
  await expect(
    resolveMcpOAuthAccessToken({ ...params, allowMissingToken: true }),
  ).resolves.toBeUndefined();
  expect(fetchFn).not.toHaveBeenCalled();
  expect(mocks.auth).not.toHaveBeenCalled();
  expect(mocks.mutateStore).not.toHaveBeenCalled();
});

describe("MCP OAuth startup renewal observation", () => {
  it.each(["renewal", "settlement"] as const)(
    "keeps the typed %s refusal until the same credential is replaced",
    async (stage) => {
      const refusal = new McpOAuthScopeLimitError("Synthetic renewal refusal.");
      const unrelated = new Error("Synthetic unrelated failure.");
      mocks.readStore.mockResolvedValue({
        tokens,
        tokenExpiresAt: 0,
        authorizationId: "fixture-original",
      } satisfies McpOAuthStore);
      if (stage === "renewal") {
        mocks.auth.mockRejectedValueOnce(refusal);
      } else {
        mocks.auth.mockResolvedValueOnce("AUTHORIZED");
        mocks.finish.mockRejectedValueOnce(refusal);
      }
      mocks.auth.mockRejectedValueOnce(unrelated);
      const signal = new AbortController().signal;
      const startup = (workspace: string) =>
        createMcpStartupBackoff({
          identity: [workspace, undefined, firstRequester, "docs", "fixture-policy"],
          signal,
          recoveryRetryMs: 1_000,
          runScoped: false,
        });
      const connect = async () => {
        const fetchFn = vi.fn<FetchLike>().mockRejectedValue(new Error("Unexpected request"));
        await resolveMcpOAuthAccessToken({ identity: first, config: policy, fetchFn });
      };
      const forRefusal = startup("workspace-one");
      const forUnrelated = startup("workspace-two");
      const affectedOwner = retainMcpOAuthAuthorizationState(admission, first.storeKey);
      const otherOwner = retainMcpOAuthAuthorizationState(admission, second.storeKey);
      try {
        await expect(forRefusal.connect(connect)).rejects.toMatchObject({
          scopeLimitError: refusal,
        });
        const startupRefusal = forRefusal.get();
        expect(startupRefusal?.scopeLimitError).toBe(refusal);
        await expect(forUnrelated.connect(connect)).rejects.toThrow(unrelated.message);

        affectedOwner.fence()(true, { authorizationId: "fixture-original" });
        otherOwner.fence()(true, { authorizationId: "fixture-other" });
        expect(forRefusal.get()?.scopeLimitError).toBe(refusal);

        affectedOwner.fence()(true, { authorizationId: "fixture-replacement" });
        expect(startupRefusal?.scopeRefusalIsCurrent?.()).toBe(false);
        expect(forRefusal.get()).toBeUndefined();
        expect(forUnrelated.get()?.message).toContain(unrelated.message);
      } finally {
        affectedOwner.release();
        otherOwner.release();
      }
    },
  );
});

describe("MCP OAuth pending sign-in and grant policy", () => {
  it.each([
    { limit: undefined, state: "fixture-state", scope: "docs.read", reuse: true },
    { limit: undefined, state: "strict-fixture-state", scope: "docs.read", reuse: false },
    { limit: ["docs.read"], state: "fixture-state", scope: "docs.read", reuse: false },
    {
      limit: ["docs.read", "docs.search"],
      state: "strict-fixture-state",
      scope: "docs.search docs.read docs.read",
      reuse: true,
    },
    {
      limit: ["docs.read", "docs.search"],
      state: "strict-fixture-state",
      scope: "docs.read",
      reuse: false,
    },
    {
      limit: ["docs.read"],
      state: "strict-fixture-state",
      scope: "docs.read docs.search",
      reuse: false,
    },
  ])(
    "allows pending reuse=$reuse for $state and $scope with limit $limit",
    ({ limit, state, scope, reuse }) => {
      expect(canReuseMcpOAuthRequest(limit, new URLSearchParams({ state, scope }))).toBe(reuse);
    },
  );

  it.each([
    {
      identity: operator,
      source: "browser",
      scope: undefined,
      advice: "An operator should check whether the provider reports granted scopes.",
    },
    { identity: first, source: "browser", scope: " \t", advice: "Contact your operator." },
    {
      identity: operator,
      source: "refresh",
      scope: "",
      advice: "An operator needs to sign in again.",
    },
    { identity: first, source: "refresh", scope: "", advice: "Sign in again." },
  ] as const)(
    "gives the $identity.principal the right advice for an unconfirmed $source grant",
    ({ identity, source, scope, advice }) => {
      expect(() =>
        confirmMcpOAuthGrantedScope(identity, ["docs.read"], "docs.read", scope, source),
      ).toThrow(
        new McpOAuthScopeLimitError(
          `The scope granted for MCP server "docs" could not be confirmed, which \`oauth.strictScope\` requires. The new token was not saved. ${advice}`,
        ),
      );
    },
  );

  it("accepts a confirmed narrower browser grant", () => {
    expect(
      confirmMcpOAuthGrantedScope(
        first,
        ["docs.read", "docs.search"],
        "docs.read docs.search",
        "docs.read",
      ),
    ).toBe("docs.read");
  });
});
