import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import * as logger from "../logger.js";
import { createDeferredCore } from "../shared/deferred.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
} from "../state/openclaw-state-db.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { createSessionMcpCatalogStore } from "./agent-bundle-mcp-manager-catalog.js";
import { materializeBundleMcpToolsForRun } from "./agent-bundle-mcp-materialize.js";
import type { ServerMcpCatalogs } from "./agent-bundle-mcp-runtime-shared.js";
import { createSessionMcpRuntime } from "./agent-bundle-mcp-runtime.js";
import { resolveMcpBearerBundleConfig } from "./mcp-auth-profile.js";
import { McpConnectionAuthorityError } from "./mcp-connection-authority-error.js";
import { peekMcpCodeModeGuestResult } from "./mcp-content.js";
import { reportsMcpOAuthAuthorizationLoss } from "./mcp-error.js";
import { buildMcpHttpFetch } from "./mcp-http-fetch.js";
import { captureMcpOAuthAuthorization } from "./mcp-oauth-authorization.js";
import { withMcpOAuthBearer } from "./mcp-oauth-fetch.js";
import {
  operatorMcpOAuthIdentity,
  requesterMcpOAuthIdentity,
  type McpOAuthIdentity,
} from "./mcp-oauth-identity.js";
import { completeOperatorMcpOAuthLink, startOperatorMcpOAuthLink } from "./mcp-oauth-link.js";
import { confirmMcpOAuthGrantedScope, McpOAuthScopeLimitError } from "./mcp-oauth-scope-limit.js";
import * as oauthStore from "./mcp-oauth-store.js";
import {
  readMcpOAuthPendingAuthorization,
  readMcpOAuthStoreReadOnly,
  type McpOAuthStore,
} from "./mcp-oauth-store.js";
import {
  scopedMcpServerConfig,
  startScopedMcpServer,
  type ScopedMcpOAuthConfig,
} from "./mcp-oauth-strict-scope.test-support.js";
import {
  clearMcpOAuthCredentials,
  completeMcpOAuthAuthorization,
  countMcpOAuthPrincipals,
  readMcpOAuthCredentialsStatus,
  readMcpOAuthCredentialsStatuses,
  recordMcpOAuthAuthorizationRequired,
  resolveMcpOAuthAccessToken,
  startMcpOAuthAuthorization,
} from "./mcp-oauth.js";
import { seedMcpOAuthStoreForTest, withMcpOAuthProviderForTest } from "./mcp-oauth.test-support.js";

const READ_ONLY = { scope: "docs.read", strictScope: true };
const READ_WRITE = { scope: "docs.read docs.write", strictScope: true };
const UNREQUESTED_WRITE =
  'The sign-in service for MCP server "docs" granted OAuth scope "docs.write", which OpenClaw did not ask for in this request. The new token was not saved. Sign in again to ask for every allowed scope.';
const redirectUrl = "http://127.0.0.1:18789/oauth/mcp/callback";
let state: OpenClawTestState;
let fixture: Awaited<ReturnType<typeof startScopedMcpServer>>;

beforeAll(async () => {
  state = await createOpenClawTestState({ label: "mcp-oauth-strict-scope" });
});
afterAll(async () => {
  await state.cleanup();
});
beforeEach(async () => {
  fixture = await startScopedMcpServer();
});
afterEach(async () => {
  await fixture.close();
});

const operator = () => operatorMcpOAuthIdentity("docs", fixture.url);
const requester = (requesterSenderId: string) =>
  requesterMcpOAuthIdentity("docs", fixture.url, {
    messageChannel: "telegram",
    agentAccountId: "bot",
    requesterSenderId,
  });
const configFor = (oauth: ScopedMcpOAuthConfig) =>
  scopedMcpServerConfig(fixture.url, oauth).resolved;
const readStore = (identity = operator()) => readMcpOAuthStoreReadOnly(identity.storeKey);
const statusOf = async (oauth: ScopedMcpOAuthConfig, identity = operator()) =>
  (await readMcpOAuthCredentialsStatus({ ...identity, oauth })).state;
const refreshScopesRequested = () =>
  fixture.refreshRequests.map((body) => new URLSearchParams(body).get("scope"));
const permissionsSent = () => fixture.bearers.map((bearer) => fixture.permissionsOf(bearer));
const accessToken = (oauth: ScopedMcpOAuthConfig, identity = operator()) =>
  resolveMcpOAuthAccessToken({ identity, config: oauth });

const projectBearer = (oauth: ScopedMcpOAuthConfig) =>
  resolveMcpBearerBundleConfig({
    config: { mcpServers: { docs: scopedMcpServerConfig(fixture.url, oauth).server } },
    tokenProjection: "literal",
    omitUnavailableOAuthServers: true,
  });

async function startSignIn(oauth: ScopedMcpOAuthConfig, identity = operator()) {
  const started = await startMcpOAuthAuthorization(identity, configFor(oauth), { redirectUrl });
  if (started.status !== "redirect") {
    throw new Error("Expected a sign-in address");
  }
  const authorization = new URL(started.authorizationUrl).searchParams;
  fixture.authorize(authorization.get("scope") ?? "");
  return authorization;
}
const finishSignIn = (oauth: ScopedMcpOAuthConfig, identity = operator()) =>
  completeMcpOAuthAuthorization(identity, configFor(oauth), { code: "fixture-code" });
async function signIn(oauth: ScopedMcpOAuthConfig, identity?: McpOAuthIdentity) {
  await startSignIn(oauth, identity);
  await finishSignIn(oauth, identity);
}

function seedGrant(
  scope: string | undefined,
  extra: Partial<McpOAuthStore> = {},
  identity = operator(),
  originalScope = scope ?? "docs.read",
) {
  fixture.allow("fixture-saved", scope ?? "docs.read");
  fixture.allowRefresh("fixture-saved-refresh", originalScope);
  seedMcpOAuthStoreForTest(identity.storeKey, {
    clientInformation: { client_id: "fixture-client", issuer: fixture.origin },
    tokens: {
      access_token: "fixture-saved",
      refresh_token: "fixture-saved-refresh",
      token_type: "Bearer",
      issuer: fixture.origin,
      ...(scope === undefined ? {} : { scope }),
    },
    tokenExpiresAt: Date.now() + 3_600_000,
    tokensAuthorizationServerUrl: fixture.origin,
    ...extra,
  });
}

function openSession(oauth: ScopedMcpOAuthConfig, serverCatalogs?: ServerMcpCatalogs) {
  const cfg = {
    plugins: { enabled: false },
    mcp: { servers: { docs: scopedMcpServerConfig(fixture.url, oauth).server } },
  };
  const runtime = createSessionMcpRuntime({
    sessionId: "strict-scope",
    workspaceDir: process.cwd(),
    manifestRegistry: { plugins: [] },
    cfg,
    serverCatalogs,
  });
  return {
    call: (tool: string) => runtime.callTool("docs", tool, {}),
    ownerChat: async () => {
      const { tools } = await materializeBundleMcpToolsForRun({
        runtime,
        operatorConnect: { cfg, senderIsOwner: true, chatType: "direct" },
      });
      return (name: string, signal?: AbortSignal) => {
        const tool = tools.find((candidate) => candidate.name === `docs__${name}`);
        if (!tool) {
          throw new Error(`Expected the docs tool ${name}`);
        }
        return tool.execute("owner-call", {}, signal);
      };
    },
    [Symbol.asyncDispose]: () => runtime.dispose(),
  };
}

it.each([
  {
    oauth: { scope: "docs.read" },
    requested: "docs.read offline_access",
    prompt: "consent",
  },
  { oauth: READ_ONLY, requested: "docs.read", prompt: null },
  {
    oauth: { scope: " docs.read\n offline_access docs.read ", strictScope: true },
    requested: "docs.read offline_access",
    prompt: "consent",
  },
])("requests $requested for $oauth", async ({ oauth, requested, prompt }) => {
  const authorization = await startSignIn(oauth);
  expect(authorization.get("scope")).toBe(requested);
  expect(authorization.get("prompt")).toBe(prompt);
  expect(fixture.registrations).toMatchObject([
    { scope: requested, grant_types: ["authorization_code", "refresh_token"] },
  ]);
});

it.each([403, 401])(
  "refuses a wider scope named by a %i while reads keep working across sessions and restarts",
  async (writeStatus) => {
    Object.assign(fixture.control, { codeScope: "docs.read", writeStatus });
    await signIn(READ_ONLY);
    const saved = await readStore();
    await using session = openSession(READ_ONLY);
    const refusal =
      /MCP server "docs" asked for OAuth scope "docs\.write", which `oauth\.strictScope` does not allow/;
    await expect(session.call("read_page")).resolves.toMatchObject({
      content: [{ text: "page text" }],
    });
    for (let attempt = 0; attempt < 4; attempt++) {
      await expect(session.call("write_page")).rejects.toThrow(refusal);
    }
    await expect(session.call("read_page")).resolves.toMatchObject({
      content: [{ text: "page text" }],
    });
    expect(await readStore()).toEqual(saved);
    expect(fixture.refreshRequests).toEqual([]);

    await closeOpenClawStateDatabaseAsync();
    closeOpenClawStateDatabaseForTest();
    await using restarted = openSession(READ_ONLY);
    await expect(restarted.call("read_page")).resolves.toMatchObject({
      content: [{ text: "page text" }],
    });
    expect(await statusOf(READ_ONLY)).toBe("authorized");
  },
);

it("treats a 401 scope refusal as a rejected token without strictScope", async () => {
  seedGrant("docs.read");
  Object.assign(fixture.control, { writeStatus: 401, refreshScope: "docs.read" });
  await using session = openSession({ scope: "docs.read" });
  await expect(session.call("write_page")).rejects.toThrow();
  expect(fixture.refreshRequests).toHaveLength(1);
  expect(await statusOf({ scope: "docs.read" })).toBe("requires-authorization");
});

it("asks for a sign-in when a 401 names a scope before any token was sent", async () => {
  Object.assign(fixture.control, {
    unauthorizedError: "insufficient_scope",
    unauthorizedScope: "docs.write",
  });
  seedMcpOAuthStoreForTest(operator().storeKey, {});
  const fetchFn = withMcpOAuthBearer({
    fetchFn: fetch,
    authFetchFn: fetch,
    identity: operator(),
    config: READ_ONLY,
  });
  await expect(
    fetchFn(fixture.url, { method: "POST", body: JSON.stringify({ method: "tools/list" }) }),
  ).rejects.toThrow("requires OAuth authorization");
  expect(fixture.bearers).toEqual([""]);
});

it("does not ask for a sign-in that would grant the same scopes again", async () => {
  fixture.control.codeScope = "docs.read";
  fixture.control.writeChallenge = 'error="insufficient_scope"';
  await signIn(READ_ONLY);
  await using session = openSession(READ_ONLY);
  await expect(session.call("write_page")).rejects.toThrow(/signing in again would not/i);
  expect(await statusOf(READ_ONLY)).toBe("authorized");
});

it.each([403, 401])(
  "offers a new sign-in when a %i names an allowed scope that the grant lacks",
  async (writeStatus) => {
    const oauth = { scope: "docs.read docs.write", strictScope: true };
    Object.assign(fixture.control, { codeScope: "docs.read", writeStatus });
    await signIn(oauth);
    expect(await statusOf(oauth)).toBe("authorized");
    await using session = openSession(oauth);
    await expect(session.call("write_page")).rejects.toThrow(
      "requires additional OAuth authorization",
    );
    expect(fixture.refreshRequests).toEqual([]);
    expect(await statusOf(oauth)).toBe("requires-authorization");
    expect((await startSignIn(oauth)).get("scope")).toBe("docs.read docs.write");
  },
);

it("does not count a missing offline_access as a reason to sign in again", async () => {
  const oauth = { scope: "docs.read offline_access", strictScope: true };
  seedGrant("docs.read");
  fixture.control.writeChallenge = 'error="insufficient_scope"';
  await using session = openSession(oauth);
  await expect(session.call("write_page")).rejects.toThrow(/signing in again would not/i);
  await expect(session.call("read_page")).resolves.toMatchObject({
    content: [{ text: "page text" }],
  });
});

it.each([
  {
    name: "asks for a sign-in when an allowed scope is missing",
    oauth: { scope: "docs.read docs.write", strictScope: true },
    unauthorizedScope: "docs.read",
    error: "requires additional OAuth authorization",
    status: "requires-authorization",
    stored: "docs.read docs.write",
  },
  {
    name: "ignores an out-of-limit scope that only the first response named",
    oauth: { scope: "docs.read docs.write", strictScope: true },
    unauthorizedScope: "docs.admin",
    error: "requires additional OAuth authorization",
    status: "requires-authorization",
    stored: "docs.read docs.write",
  },
  {
    name: "keeps the sign-in when no allowed scope is missing",
    oauth: READ_ONLY,
    unauthorizedScope: "docs.read docs.write",
    error: /signing in again would not/i,
    status: "authorized",
    stored: undefined,
  },
  {
    name: "keeps the sign-in when the refusal is a second 401",
    oauth: READ_ONLY,
    unauthorizedScope: "docs.read",
    writeStatus: 401,
    error: /signing in again would not/i,
    status: "authorized",
    stored: undefined,
  },
  {
    name: "remembers the first response's scope without strictScope",
    oauth: { scope: "docs.read docs.write" },
    unauthorizedScope: "docs.read",
    error: "requires additional OAuth authorization",
    status: "requires-authorization",
    stored: "docs.read",
  },
])(
  "after a 401 and a scope refusal that names no scope: $name",
  async ({ oauth, unauthorizedScope, writeStatus = 403, error, status, stored }) => {
    seedGrant("docs.read");
    fixture.revoke("fixture-saved");
    Object.assign(fixture.control, {
      unauthorizedScope,
      refreshScope: "docs.read",
      writeStatus,
      writeChallenge: 'error="insufficient_scope"',
    });
    const fetchFn = withMcpOAuthBearer({
      fetchFn: fetch,
      authFetchFn: fetch,
      identity: operator(),
      config: oauth,
    });
    const refused = async () => {
      await fetchFn(fixture.url, {
        method: "POST",
        body: JSON.stringify({ id: 1, method: "tools/call", params: { name: "write_page" } }),
      });
      await accessToken(oauth);
    };
    await expect(refused()).rejects.toThrow(error);
    expect(permissionsSent()).toEqual([undefined, "docs.read"]);
    expect(await statusOf(oauth)).toBe(status);
    expect((await readStore()).pendingAuthorizationChallenge?.scope).toBe(stored);
  },
);

it("closes a refused retry whose body stays open", async () => {
  seedGrant("docs.read");
  fixture.revoke("fixture-saved");
  Object.assign(fixture.control, { refreshScope: "docs.read", keepsRefusalsOpen: true });
  const fetchFn = withMcpOAuthBearer({
    fetchFn: buildMcpHttpFetch({ resourceUrl: fixture.url }),
    authFetchFn: fetch,
    identity: operator(),
    config: READ_ONLY,
  });
  await expect(
    fetchFn(fixture.url, {
      method: "POST",
      body: JSON.stringify({ id: 1, method: "tools/call", params: { name: "write_page" } }),
    }),
  ).rejects.toThrow('asked for OAuth scope "docs.write"');
  expect(permissionsSent()).toEqual([undefined, "docs.read"]);
  await expect.poll(() => fixture.openRefusals.size).toBe(0);
});

it("signs in with the configured scopes after a rejected token names a wider scope", async () => {
  seedGrant("docs.read");
  fixture.control.unauthorizedScope = "docs.read docs.write";
  fixture.control.refreshScope = "docs.read";
  fixture.revoke("fixture-saved");
  await using session = openSession(READ_ONLY);
  await expect(session.call("read_page")).resolves.toMatchObject({
    content: [{ text: "page text" }],
  });
  fixture.revoke("fixture-access-1");
  await expect(session.call("write_page")).rejects.toThrow('asked for OAuth scope "docs.write"');
  expect(fixture.bearers.at(-1)).toBe("fixture-access-2");
  expect(await statusOf(READ_ONLY)).toBe("authorized");
  seedMcpOAuthStoreForTest(operator().storeKey, {});
  await expect(session.call("read_page")).rejects.toThrow("requires OAuth authorization");
  expect((await startSignIn(READ_ONLY)).get("scope")).toBe("docs.read");
});

it.each([
  { returned: "docs.read", saved: "docs.read" },
  { returned: undefined, saved: "docs.read docs.write" },
])("saves a code exchange that returns $returned as $saved", async ({ returned, saved }) => {
  const oauth = { scope: "docs.read docs.write", strictScope: true };
  fixture.control.codeScope = returned;
  await signIn(oauth);
  expect((await readStore()).tokens?.scope).toBe(saved);
  expect(await accessToken(oauth)).toBe("fixture-access-1");
});

it("does not replace or use a grant when a code exchange returns a wider scope", async () => {
  seedGrant("docs.read docs.write");
  const saved = (await readStore()).tokens;
  fixture.control.codeScope = "docs.read docs.write évil";
  await startSignIn(READ_ONLY);
  await expect(finishSignIn(READ_ONLY)).rejects.toThrow(
    'granted OAuth scopes "docs.write", "?vil", which `oauth.strictScope` does not allow',
  );
  expect((await readStore()).tokens).toEqual(saved);
  expect(await statusOf(READ_ONLY)).toBe("requires-authorization");
  await expect(accessToken(READ_ONLY)).rejects.toThrow("requires a new sign-in");
  expect(fixture.bearers).toEqual([]);
});

it.each(["code exchange", "refresh"])("refuses a blank scope returned by a %s", async (grant) => {
  seedGrant("docs.read", { tokenExpiresAt: Date.now() - 1 });
  const saved = (await readStore()).tokens;
  Object.assign(fixture.control, { codeScope: " ", refreshScope: " " });
  await expect(grant === "refresh" ? accessToken(READ_ONLY) : replaceSignIn()).rejects.toThrow(
    "could not be confirmed",
  );
  expect((await readStore()).tokens).toEqual(saved);

  async function replaceSignIn() {
    seedGrant("docs.read", { pendingAuthorizationChallenge: { requiresAuthorization: true } });
    await signIn(READ_ONLY);
  }
});

it("judges a missing exchange scope by the request that was sent", async () => {
  await startSignIn({ scope: "docs.read docs.write" });
  await expect(finishSignIn(READ_ONLY)).rejects.toThrow('"docs.write"');
  expect((await readStore()).tokens).toBeUndefined();
});

it("does not save a code exchange that returns an allowed scope its link did not ask for", async () => {
  await startSignIn(READ_ONLY);
  fixture.control.codeScope = "docs.read docs.write";
  await expect(finishSignIn(READ_WRITE)).rejects.toThrow(UNREQUESTED_WRITE);
  expect((await readStore()).tokens).toBeUndefined();
  await signIn(READ_WRITE);
  expect((await readStore()).tokens?.scope).toBe("docs.read docs.write");
});

it.each([
  { granted: "docs.read docs.write", returned: "docs.read", saved: "docs.read" },
  { granted: "docs.read docs.write", returned: undefined, saved: "docs.read docs.write" },
  {
    granted: "docs.read docs.write",
    returned: "docs.write docs.read docs.write",
    saved: "docs.write docs.read",
  },
  { granted: "docs.read", returned: "docs.read", saved: "docs.read" },
  { granted: "docs.read", returned: undefined, saved: "docs.read" },
])(
  "saves a refresh of $granted that returns $returned as $saved",
  async ({ granted, returned, saved }) => {
    seedGrant(granted, { tokenExpiresAt: Date.now() - 1 });
    fixture.control.refreshScope = returned;
    expect(await accessToken(READ_WRITE)).toBe("fixture-access-1");
    expect((await readStore()).tokens?.scope).toBe(saved);
    expect(await statusOf(READ_WRITE)).toBe("authorized");
  },
);

it("renews only the recorded permissions of a wider original grant", async () => {
  seedGrant("docs.read", { tokenExpiresAt: Date.now() - 1 }, operator(), "docs.read docs.write");
  await using session = openSession(READ_ONLY);
  await expect(session.call("read_page")).resolves.toMatchObject({
    content: [{ text: "page text" }],
  });
  await expect(session.call("write_page")).rejects.toThrow('asked for OAuth scope "docs.write"');
  expect(refreshScopesRequested()).toEqual(["docs.read"]);
  expect(new Set(permissionsSent())).toEqual(new Set(["docs.read"]));
  expect((await readStore()).tokens).toMatchObject({
    access_token: "fixture-access-1",
    scope: "docs.read",
  });
});

it("does not infer the scope of a refresh that was sent without one", async () => {
  seedGrant("docs.read");
  const saved = await readStore();
  const save = withMcpOAuthProviderForTest(
    {
      identity: operator(),
      config: READ_ONLY,
      refreshBoundary: {
        claim: "fixture-claim",
        requestedScope: undefined,
        assertTokens() {},
        assertCanInvalidate() {},
        wrap: (fetchFn) => fetchFn,
        finish: async () => {},
      },
    },
    async (provider) => provider.saveTokens({ access_token: "unconfirmed", token_type: "Bearer" }),
  );
  await expect(save).rejects.toThrow("could not be confirmed");
  expect(await readStore()).toEqual(saved);
});

it("leaves the refresh request unchanged without strictScope", async () => {
  seedGrant("docs.read", { tokenExpiresAt: Date.now() - 1 }, operator(), "docs.read docs.write");
  expect(await accessToken({ scope: "docs.read" })).toBe("fixture-access-1");
  expect(fixture.refreshRequests).toEqual([
    `grant_type=refresh_token&refresh_token=fixture-saved-refresh&resource=${encodeURIComponent(fixture.url)}&client_id=fixture-client`,
  ]);
  expect((await readStore()).tokens).not.toHaveProperty("scope");
  expect(await statusOf(READ_ONLY)).toBe("requires-authorization");
});

it.each([
  { scope: "docs.read offline_access", granted: "docs.read" },
  { scope: "docs.read offline_access", granted: "docs.read offline_access" },
])("renews a sign-in for $granted with those scopes when $scope is allowed", async (entry) => {
  const oauth = { scope: entry.scope, strictScope: true };
  seedGrant(entry.granted, { tokenExpiresAt: Date.now() - 1 });
  Object.assign(fixture.control, { expiresIn: 1, refreshScope: entry.granted });
  expect(await accessToken(oauth)).toBe("fixture-access-1");
  expect(await accessToken(oauth)).toBe("fixture-access-2");
  expect(refreshScopesRequested()).toEqual([entry.granted, entry.granted]);
  expect((await readStore()).tokens?.scope).toBe(entry.granted);
});

it("needs a new sign-in when the provider rotates only for an unreported offline_access", async () => {
  const oauth = { scope: "docs.read offline_access", strictScope: true };
  const original = "docs.read offline_access";
  seedGrant("docs.read", { tokenExpiresAt: Date.now() - 1 }, operator(), original);
  Object.assign(fixture.control, { expiresIn: 1, rotatesOnlyForOfflineAccess: true });
  expect(await accessToken(oauth)).toBe("fixture-access-1");
  await expect(accessToken(oauth)).rejects.toThrow("invalid_grant");
  expect(refreshScopesRequested()).toEqual(["docs.read"]);
  expect(await statusOf(oauth)).toBe("requires-authorization");
});

it("asks for a new sign-in when the provider rejects the scope of a refresh", async () => {
  seedGrant("docs.read", { tokenExpiresAt: Date.now() - 1 });
  const saved = (await readStore()).tokens;
  fixture.control.rejectsRefreshScope = true;
  await expect(accessToken(READ_ONLY)).rejects.toThrow(
    'MCP server "docs" refused to renew the sign-in with OAuth scope "docs.read". Sign in again.',
  );
  await expect(accessToken(READ_ONLY)).rejects.toThrow("requires sign-in");
  expect(refreshScopesRequested()).toEqual(["docs.read"]);
  expect((await readStore()).tokens).toEqual(saved);
  expect(await statusOf(READ_ONLY)).toBe("requires-authorization");
  await signIn(READ_ONLY);
  expect(await accessToken(READ_ONLY)).toBe("fixture-access-1");
});

it.each(["operator", "requester"] as const)(
  "tells the %s what to do about a refused scope",
  async (principal) => {
    const identity = principal === "operator" ? operator() : requester("first");
    const action =
      principal === "operator" ? /`oauth\.scope`/ : /Ask an operator to review this permission/;
    const refused = async (attempt: () => Promise<unknown>) => {
      const error = await attempt().then(
        () => undefined,
        (reason: unknown) => reason,
      );
      expect(error).toBeInstanceOf(McpOAuthScopeLimitError);
      expect(String(error)).toMatch(action);
      expect(String(error).includes("`oauth.scope`")).toBe(principal === "operator");
    };
    seedGrant("docs.read", {}, identity);
    await refused(() =>
      resolveMcpOAuthAccessToken({
        identity,
        config: READ_ONLY,
        authorizationChallenge: true,
        interactiveAuthorizationRequired: true,
        rejectedAccessToken: "fixture-saved",
        scope: "docs.write",
      }),
    );
    const covered = resolveMcpOAuthAccessToken({
      identity,
      config: READ_ONLY,
      authorizationChallenge: true,
      interactiveAuthorizationRequired: true,
      rejectedAccessToken: "fixture-saved",
    });
    await expect(covered).rejects.toThrow(
      principal === "operator"
        ? /would not change this\.$/
        : /would not change this\. Ask an operator to review which scopes are allowed\.$/,
    );
    for (const control of [{ refreshScope: "docs.write" }, { rejectsRefreshScope: true }]) {
      seedGrant("docs.read", { tokenExpiresAt: Date.now() - 1 }, identity);
      Object.assign(fixture.control, control);
      await refused(() => accessToken(READ_ONLY, identity));
    }
    fixture.control.codeScope = "docs.write";
    await refused(() => signIn(READ_ONLY, identity));
    seedGrant("docs.read", { tokenExpiresAt: Date.now() - 1 }, identity);
    Object.assign(fixture.control, { rejectsRefreshScope: false, refreshScope: "docs.write" });
    await expect(accessToken(READ_WRITE, identity)).rejects.toThrow(
      new McpOAuthScopeLimitError(UNREQUESTED_WRITE),
    );
  },
);

it.each([
  {
    bound: "the limit",
    oauth: READ_ONLY,
    refusal: /granted OAuth scope "docs\.write", which `oauth\.strictScope` does not allow/,
  },
  { bound: "the request", oauth: READ_WRITE, refusal: UNREQUESTED_WRITE },
])("neither saves nor uses a refresh with a scope outside $bound", async ({ oauth, refusal }) => {
  seedGrant("docs.read", { tokenExpiresAt: Date.now() - 1 });
  fixture.control.refreshScope = "docs.read docs.write";
  const saved = (await readStore()).tokens;
  await expect(accessToken(oauth)).rejects.toThrow(refusal);
  expect((await readStore()).tokens).toEqual(saved);
  expect(await statusOf(oauth)).toBe("requires-authorization");
  await using session = openSession(oauth);
  await expect(session.call("read_page")).rejects.toThrow("not connected");
  expect(fixture.bearers).toEqual([]);
  expect(refreshScopesRequested()).toEqual(["docs.read"]);
  await signIn(oauth);
  expect(await accessToken(oauth)).toBe("fixture-access-2");
  expect((await readStore()).tokens?.scope).toBe(oauth.scope);
});

it("saves a refresh with an unrequested scope without strictScope", async () => {
  seedGrant("docs.read", { tokenExpiresAt: Date.now() - 1 });
  fixture.control.refreshScope = "docs.read docs.write";
  expect(await accessToken({ scope: "docs.read" })).toBe("fixture-access-1");
  expect((await readStore()).tokens?.scope).toBe("docs.read docs.write");
});

it.each([
  { name: "no recorded scope", scope: undefined },
  { name: "a wider scope", scope: "docs.read docs.write" },
  { name: "an unlisted offline_access", scope: "docs.read offline_access" },
  { name: "a differently cased scope", scope: "Docs.Read" },
])("requires sign-in for a saved grant with $name", async ({ scope }) => {
  seedGrant(scope);
  const saved = await readStore();
  await expect(accessToken(READ_ONLY)).rejects.toThrow("requires a new sign-in");
  const unused = resolveMcpOAuthAccessToken({
    identity: operator(),
    config: READ_ONLY,
    allowMissingToken: true,
  });
  await expect(unused).rejects.toThrow("requires a new sign-in");
  expect(await statusOf(READ_ONLY)).toBe("requires-authorization");
  expect(await readMcpOAuthCredentialsStatuses([{ ...operator(), oauth: READ_ONLY }])).toEqual([
    { state: "requires-authorization" },
  ]);
  expect(await readStore()).toEqual(saved);

  expect(await statusOf({ scope: "docs.read" })).toBe("authorized");
  expect(await accessToken({ scope: "docs.read" })).toBe("fixture-saved");
  expect((await startSignIn(READ_ONLY)).get("scope")).toBe("docs.read");
  expect((await readStore()).tokens).toEqual(saved.tokens);
});

it("keeps a refusal that was stored before strictScope was enabled", async () => {
  const refusal = { scope: "docs.read docs.write", requiresAuthorization: true as const };
  seedGrant("docs.read", { pendingAuthorizationChallenge: refusal });
  const saved = await readStore();
  for (const oauth of [{ scope: "docs.read" }, READ_ONLY]) {
    expect(await statusOf(oauth)).toBe("requires-authorization");
    expect(await readMcpOAuthCredentialsStatuses([{ ...operator(), oauth }])).toEqual([
      { state: "requires-authorization" },
    ]);
    await expect(accessToken(oauth)).rejects.toThrow("requires additional OAuth authorization");
    await expect(
      captureMcpOAuthAuthorization({ identity: operator(), config: oauth, assertCurrent() {} }),
    ).rejects.toThrow(new McpConnectionAuthorityError("retired"));
    expect((await projectBearer(oauth)).config.mcpServers).toEqual({});
  }
  await using session = openSession(READ_ONLY);
  await expect(session.call("read_page")).rejects.toThrow("not connected");
  expect(fixture.bearers).toEqual([]);
  expect(fixture.refreshRequests).toEqual([]);
  expect(await readStore()).toEqual(saved);

  fixture.control.codeScope = "docs.read";
  expect((await startSignIn(READ_ONLY)).get("scope")).toBe("docs.read");
  expect((await readStore()).tokens).toEqual(saved.tokens);
  await finishSignIn(READ_ONLY);
  expect(await accessToken(READ_ONLY)).toBe("fixture-access-1");
  expect((await readStore()).pendingAuthorizationChallenge).toBeUndefined();
});

it("does not widen a refresh or a sign-in because of an older challenge", async () => {
  const pendingAuthorizationChallenge = { scope: "docs.read docs.write" };
  seedGrant("docs.read", { pendingAuthorizationChallenge, tokenExpiresAt: Date.now() - 1 });
  expect(await accessToken(READ_ONLY)).toBe("fixture-access-1");
  expect(refreshScopesRequested()).toEqual(["docs.read"]);
  seedMcpOAuthStoreForTest(operator().storeKey, { pendingAuthorizationChallenge });
  expect((await startSignIn(READ_ONLY)).get("scope")).toBe("docs.read");
});

const retired = new McpConnectionAuthorityError("retired");
async function captureEvents(resources: DisposableStack, config: ScopedMcpOAuthConfig) {
  const authority = await captureMcpOAuthAuthorization({
    identity: operator(),
    config,
    assertCurrent() {},
  });
  return resources.adopt(authority, (handle) => handle.dispose());
}

it("keeps an event scope refusal local to the connection with the narrower limit", async () => {
  using resources = new DisposableStack();
  seedGrant("docs.read docs.write");
  const saved = await readStore();
  await expect(captureEvents(resources, READ_ONLY)).rejects.toThrow(retired);
  expect(await readStore()).toEqual(saved);

  const wide = await captureEvents(resources, READ_WRITE);
  await expect(captureEvents(resources, READ_ONLY)).rejects.toThrow(retired);
  expect(wide.assertCurrent).not.toThrow();
  await wide.revalidate();
  expect(await accessToken(READ_WRITE)).toBe("fixture-saved");

  const { authorizationId } = wide;
  seedGrant("docs.read", { authorizationId });
  const narrow = await captureEvents(resources, READ_ONLY);
  seedGrant("docs.read docs.write", { authorizationId });
  await expect(narrow.revalidate()).rejects.toThrow(retired);
  expect(narrow.assertCurrent).toThrow(retired);
  await wide.revalidate();
  expect(wide.assertCurrent).not.toThrow();
  seedGrant("docs.read", { authorizationId });
  await expect(narrow.revalidate()).rejects.toThrow(retired);
});

it.each([
  { event: "a sign-out", retire: () => clearMcpOAuthCredentials(operator()) },
  {
    event: "a replaced sign-in",
    retire: () =>
      withMcpOAuthProviderForTest(
        { identity: operator(), replaceAuthorization: true },
        async (provider) =>
          provider.saveTokens({ access_token: "fixture-new", token_type: "Bearer" }),
      ),
  },
  {
    event: "a rejected token",
    retire: () =>
      recordMcpOAuthAuthorizationRequired({
        identity: operator(),
        rejectedAccessToken: "fixture-saved",
      }),
  },
])("retires every event connection after $event", async ({ retire }) => {
  using resources = new DisposableStack();
  seedGrant("docs.read");
  const connections = [
    await captureEvents(resources, READ_ONLY),
    await captureEvents(resources, READ_WRITE),
    await captureEvents(resources, { scope: "docs.read" }),
  ];
  await retire();
  for (const connection of connections) {
    expect(connection.assertCurrent).toThrow(retired);
  }
});

it("checks each requester's grant separately", async () => {
  const oauth = { ...READ_ONLY, identity: "per-requester" as const };
  const [first, second] = [requester("first"), requester("second")];
  seedGrant("docs.read docs.write", {}, first);
  fixture.control.codeScope = "docs.read";
  await signIn(oauth, second);
  expect(await statusOf(oauth, first)).toBe("requires-authorization");
  expect(await statusOf(oauth, second)).toBe("authorized");
  expect(await countMcpOAuthPrincipals({ ...operator(), oauth })).toBe(1);
  expect(await countMcpOAuthPrincipals(operator())).toBe(2);
  await expect(accessToken(oauth, first)).rejects.toThrow("requires a new sign-in");
  expect(await accessToken(oauth, second)).toBe("fixture-access-1");
});

it("projects a bearer to external runners only for a grant inside the limit", async () => {
  seedGrant("docs.read docs.write");
  expect((await projectBearer(READ_ONLY)).config.mcpServers).toEqual({});
  seedGrant("docs.read");
  expect((await projectBearer(READ_ONLY)).config.mcpServers.docs?.headers).toEqual({
    Authorization: "Bearer fixture-saved",
  });
});

const linkParams = (oauth: ScopedMcpOAuthConfig) => ({
  cfg: { mcp: { servers: { docs: scopedMcpServerConfig(fixture.url, oauth).server } } },
  serverName: "docs",
});
async function linkFor(oauth: ScopedMcpOAuthConfig) {
  const started = await startOperatorMcpOAuthLink(linkParams(oauth));
  if (started.status !== "redirect") {
    throw new Error("Expected a sign-in link");
  }
  return started;
}

it("reuses a pending sign-in link only while it asks for the current list", async () => {
  const steps = [
    { scope: "docs.read docs.write", reused: false },
    { scope: "docs.read docs.write", reused: true },
    { ...READ_ONLY, reused: false },
    { ...READ_ONLY, reused: true },
    { scope: "docs.read docs.write", strictScope: true, reused: false },
    { scope: "docs.write docs.read docs.write", strictScope: true, reused: true },
    { scope: "docs.read docs.write offline_access", strictScope: true, reused: false },
    { scope: "docs.read docs.write offline_access", strictScope: true, reused: true },
    { scope: "docs.read", reused: true },
  ];
  let previous: string | undefined;
  for (const { reused, ...oauth } of steps) {
    const { authorizationUrl } = await linkFor(oauth);
    expect(authorizationUrl === previous).toBe(reused);
    if (!reused && oauth.strictScope) {
      expect(new URL(authorizationUrl).searchParams.get("scope")).toBe(oauth.scope);
    }
    previous = authorizationUrl;
  }
});

it("accepts only the new link after the list grew", async () => {
  const oauth = { scope: "docs.read docs.write", strictScope: true };
  seedGrant("docs.read", { pendingAuthorizationChallenge: { requiresAuthorization: true } });
  const replaced = await linkFor(READ_ONLY);
  const current = await linkFor(oauth);
  const finish = ({ authorizationUrl, redirectUrl: callback }: typeof current) => {
    const requested = new URL(authorizationUrl).searchParams;
    fixture.authorize(requested.get("scope") ?? "");
    const callbackUrl = `${callback}?code=fixture-code&state=${requested.get("state")}`;
    return completeOperatorMcpOAuthLink({ ...linkParams(oauth), callbackUrl });
  };
  const pending = await readStore();
  expect(await finish(replaced)).toBe("expired");
  expect(await readStore()).toEqual(pending);
  expect(await finish(current)).toBe("authorized");
  await using session = openSession(oauth);
  await expect(session.call("write_page")).resolves.toMatchObject({
    content: [{ text: "page text" }],
  });
});

const PRIVATE_VALUE = "synthetic-private-value-0123456789";
const URI_SCOPE = "https://scopes.example/docs.write";
it.each([
  ...[
    "docs.write",
    "User.Read.All",
    "https://www.googleapis.com/auth/drive.readonly",
    "api://app-id/Files.Read",
  ].map((name) => ({ name, shown: name })),
  { name: `${URI_SCOPE}?access_token=${PRIVATE_VALUE}`, shown: `${URI_SCOPE}?***` },
  { name: `${URI_SCOPE}?tenant=${PRIVATE_VALUE}`, shown: `${URI_SCOPE}?***` },
  { name: `${URI_SCOPE}#${PRIVATE_VALUE}`, shown: `${URI_SCOPE}#***` },
  { name: `tenant=${PRIVATE_VALUE}`, shown: "tenant=***" },
  {
    name: `https://reader:${PRIVATE_VALUE}@scopes.example/docs.write`,
    shown: "https://***:***@scopes.example/docs.write",
  },
  {
    name: `api://${PRIVATE_VALUE}@app-id/Files.Read`,
    shown: "api://***@app-id/Files.Read",
  },
  {
    name: `https://${"long-host-".repeat(6)}.example/token/ghp_${"a1B2".repeat(9)}`,
    shown: expect.not.stringContaining("a1B2a1B2"),
  },
])("reports the refused scope $name as $shown", ({ name, shown }) => {
  const report = () => confirmMcpOAuthGrantedScope(operator(), ["docs.read"], "docs.read", name);
  const message = /granted OAuth scope "([^"]*)", which `oauth\.strictScope` does not allow/u;
  let reported: string | undefined;
  try {
    report();
  } catch (error) {
    reported = message.exec(String(error))?.[1];
  }
  expect(reported).toEqual(shown);
});

it("hides private scope values from the tool result while log redaction is off", async () => {
  await state.writeConfig({ logging: { redactSensitive: "off" } });
  try {
    seedGrant("docs.read");
    await using session = openSession(READ_ONLY);
    const call = await session.ownerChat();
    expireGrant();
    fixture.control.refreshScope = `docs.write ${URI_SCOPE}?access_token=${PRIVATE_VALUE}`;
    const result = JSON.stringify(await call("read_page"));
    expect(result).toContain(`docs.write\\", \\"${URI_SCOPE}?***`);
    expect(result).toContain("then sign in again");
    expect(result).not.toContain(PRIVATE_VALUE);
  } finally {
    await state.writeConfig({});
  }
});

const expireGrant = () => seedGrant("docs.read", { tokenExpiresAt: Date.now() - 1 });
const loseSignIn = () =>
  seedGrant("docs.read", { pendingAuthorizationChallenge: { requiresAuthorization: true } });
const renewWider = () => {
  expireGrant();
  fixture.control.refreshScope = "docs.read docs.write";
};
const WIDER_RENEWAL =
  'The sign-in service for MCP server "docs" granted OAuth scope "docs.write", which `oauth.strictScope` does not allow. The new token was not saved. Add the scope to `oauth.scope`, or limit what the service grants, then sign in again.';
const signInResult = (tool: string, refusal?: string) => {
  const content = [
    ...(refusal === undefined ? [] : [{ type: "text", text: refusal }]),
    { type: "text", text: expect.stringMatching(/^Tell the user that anyone .* sign-in button/) },
  ];
  return {
    result: {
      content,
      details: {
        status: "error",
        mcpServer: "docs",
        mcpTool: tool,
        mcpConnect: {
          serverName: "docs",
          authorizationUrl: expect.stringContaining(`${fixture.origin}/authorize?`),
        },
      },
    },
    guest: { content, isError: true },
  };
};

it.each<{
  loss: string;
  oauth?: ScopedMcpOAuthConfig;
  tool?: string;
  refusal?: string;
  lose: () => void;
}>([
  { loss: "a saved refusal", lose: loseSignIn },
  {
    loss: "an uncertain earlier refresh",
    lose: () => seedGrant("docs.read", { refreshClaim: "x" }),
  },
  {
    loss: "a saved sign-in outside the limit",
    refusal:
      'MCP server "docs" requires a new sign-in because its saved sign-in is not confirmed to be within `oauth.scope`, which `oauth.strictScope` requires.',
    lose: () => seedGrant("docs.read docs.write"),
  },
  {
    loss: "expiry without a refresh token",
    lose: () =>
      seedGrant("docs.read", {
        tokens: {
          access_token: "fixture-saved",
          token_type: "Bearer",
          issuer: fixture.origin,
          scope: "docs.read",
        },
        tokenExpiresAt: Date.now() - 1,
      }),
  },
  {
    loss: "invalid_grant without strictScope",
    oauth: { scope: "docs.read" },
    lose: () => {
      expireGrant();
      fixture.revokeRefresh("fixture-saved-refresh");
    },
  },
  {
    loss: "invalid_scope",
    refusal:
      'The sign-in service for MCP server "docs" refused to renew the sign-in with OAuth scope "docs.read". Sign in again. If this happens again, remove the scopes that the service does not grant from `oauth.scope`.',
    lose: () => {
      expireGrant();
      fixture.control.rejectsRefreshScope = true;
    },
  },
  {
    loss: "an unusable refresh response",
    lose: () => {
      expireGrant();
      fixture.control.expiresIn = 0;
    },
  },
  { loss: "a renewed grant outside the limit", refusal: WIDER_RENEWAL, lose: renewWider },
  {
    loss: "a renewed grant outside the request",
    oauth: READ_WRITE,
    refusal: UNREQUESTED_WRITE,
    lose: renewWider,
  },
  {
    loss: "a renewed grant without a confirmed scope",
    refusal:
      'The scope granted for MCP server "docs" could not be confirmed, which `oauth.strictScope` requires. The new token was not saved. Sign in again.',
    lose: () => {
      expireGrant();
      fixture.control.refreshScope = " ";
    },
  },
  {
    loss: "a second 401",
    lose: () => {
      fixture.control.rejectsBearers = true;
    },
  },
  { loss: "a first 403 for an allowed scope", oauth: READ_WRITE, tool: "write_page", lose() {} },
  {
    loss: "a 401 and then a 403 without a scope",
    oauth: READ_WRITE,
    tool: "write_page",
    lose: () => {
      fixture.revoke("fixture-saved");
      fixture.control.refreshScope = "docs.read";
      fixture.control.writeChallenge = 'error="insufficient_scope"';
    },
  },
])(
  "offers the owner a sign-in when a call fails because of $loss",
  async ({ oauth = READ_ONLY, tool = "read_page", refusal, lose }) => {
    seedGrant("docs.read");
    await using session = openSession(oauth);
    const call = await session.ownerChat();
    lose();
    const result = await call(tool);
    expect({ result, guest: peekMcpCodeModeGuestResult(result) }).toEqual(
      signInResult(tool, refusal),
    );
    expect(await statusOf(oauth)).toBe("requires-authorization");
    expect(fixture.registrations).toEqual([]);
  },
);

it.each(
  [READ_ONLY, { scope: "docs.read" }].flatMap((oauth) =>
    (["discovery", "registration"] as const).map((step) => ({ step, oauth })),
  ),
)("publishes no sign-in when a call is cancelled during $step with $oauth", async (entry) => {
  const { step, oauth } = entry;
  const identity = operator();
  seedGrant("docs.read");
  await using session = openSession(oauth);
  const call = await session.ownerChat();
  loseSignIn();
  let earlier: string | null = null;
  if (step === "registration") {
    seedMcpOAuthStoreForTest(identity.storeKey, {
      ...(await readStore()),
      clientInformation: undefined,
    });
    const started = await startMcpOAuthAuthorization(identity, configFor(oauth), {
      redirectUrl: "http://127.0.0.1:18789/earlier/callback",
    });
    earlier = new URL(
      started.status === "redirect" ? started.authorizationUrl : "",
    ).searchParams.get("state");
  }
  const before = await readStore();
  const reached = createDeferredCore();
  const release = createDeferredCore();
  fixture.control.beforeSetup = async (current) => {
    if (current === step) {
      reached.resolve();
      await release.promise;
    }
  };
  const controller = new AbortController();
  const warnings = vi.spyOn(logger, "logWarn").mockImplementation(() => {});
  try {
    const cancelled = call("read_page", controller.signal);
    await Promise.race([reached.promise, cancelled]);
    controller.abort();
    await expect(cancelled).rejects.toThrow("requires additional OAuth authorization");
    expect(warnings).not.toHaveBeenCalled();
  } finally {
    warnings.mockRestore();
    release.resolve();
  }
  expect(await readStore()).toEqual(before);
  if (earlier !== null) {
    expect(await readMcpOAuthPendingAuthorization(earlier)).toBe(identity.storeKey);
  }

  const result = await call("read_page");
  expect(result).toEqual(signInResult("read_page").result);
  fixture.authorize("docs.read");
  const offered = new URL((await readStore()).lastAuthorizationUrl ?? "").searchParams.get("state");
  await expect(
    completeOperatorMcpOAuthLink({
      ...linkParams(oauth),
      callbackUrl: `${redirectUrl}?code=fixture-code&state=${offered}`,
    }),
  ).resolves.toBe("authorized");
  expect(await accessToken(oauth)).toBe("fixture-access-1");
});

type StoppedWrite = "client registration" | "redirect" | "pending sign-in";
function stopAfter(write: StoppedWrite, stop: () => void) {
  const { mutateMcpOAuthStore: mutate, writeMcpOAuthPendingAuthorization: insert } = oauthStore;
  const kind = write === "redirect" ? "authorizationRedirect" : "clientInformation";
  const inserted: string[] = [];
  const spies = [
    vi.spyOn(oauthStore, "mutateMcpOAuthStore").mockImplementation(async (...args) => {
      const result = await mutate(...args);
      if (write !== "pending sign-in" && args[1].kind === kind) {
        stop();
      }
      return result;
    }),
    vi
      .spyOn(oauthStore, "writeMcpOAuthPendingAuthorization")
      .mockImplementation(async (...args) => {
        await insert(...args);
        inserted.push(args[1]);
        stop();
      }),
  ];
  return { inserted, restore: () => spies.forEach((spy) => spy.mockRestore()) };
}
const EARLIER_ORIGIN = "http://localhost:18789";
async function startEarlierSignIn(oauth: ScopedMcpOAuthConfig) {
  loseSignIn();
  const identity = operator();
  seedMcpOAuthStoreForTest(identity.storeKey, {
    ...(await readStore()),
    clientInformation: undefined,
  });
  const started = await startMcpOAuthAuthorization(identity, configFor(oauth), {
    redirectUrl: `${EARLIER_ORIGIN}/oauth/mcp/callback`,
  });
  if (started.status !== "redirect") {
    throw new Error("Expected an earlier sign-in");
  }
  return started;
}
const pendingEntry = (signInState: string) =>
  oauthStore.readMcpOAuthPendingEntry(signInState, captureOpenClawStateWorkerContext());

it.each(
  [READ_ONLY, { scope: "docs.read" }].flatMap((oauth) =>
    (["client registration", "redirect", "pending sign-in"] as const).map((write) => ({
      write,
      oauth,
    })),
  ),
)(
  "keeps the earlier link when a call is stopped after the $write write with $oauth",
  async (entry) => {
    const { write, oauth } = entry;
    seedGrant("docs.read");
    await using session = openSession(oauth);
    const call = await session.ownerChat();
    const earlier = await startEarlierSignIn(oauth);
    const before = await readStore();
    const pendingBefore = await pendingEntry(earlier.state);
    expect(pendingBefore?.storeKey).toBe(operator().storeKey);

    const controller = new AbortController();
    const stopped = stopAfter(write, () => controller.abort());
    try {
      await expect(call("read_page", controller.signal)).rejects.toThrow(
        "requires additional OAuth authorization",
      );
    } finally {
      stopped.restore();
    }
    expect(controller.signal.aborted).toBe(true);
    expect(fixture.registrations).toHaveLength(2);
    expect(stopped.inserted).toHaveLength(write === "pending sign-in" ? 1 : 0);
    for (const unseen of stopped.inserted) {
      expect(await pendingEntry(unseen)).toBeUndefined();
    }
    expect(await readStore()).toEqual(before);
    expect(await pendingEntry(earlier.state)).toEqual(pendingBefore);

    fixture.authorize("docs.read", "fixture-client");
    await expect(
      completeOperatorMcpOAuthLink({
        ...linkParams(oauth),
        callbackUrl: `${earlier.redirectUrl}?code=fixture-code&state=${earlier.state}`,
      }),
    ).resolves.toBe("authorized");
    await expect(call("read_page")).resolves.toMatchObject({ content: [{ text: "page text" }] });
  },
);

it("leaves a newer sign-in alone when a stopped one is cleaned up", async () => {
  seedGrant("docs.read");
  await using session = openSession(READ_ONLY);
  const call = await session.ownerChat();
  await startEarlierSignIn(READ_ONLY);
  const { storeKey } = operator();
  const newer = {
    ...(await readStore()),
    codeVerifier: "newer-verifier",
    lastAuthorizationUrl: `${fixture.origin}/authorize?state=newer-state`,
    redirectUrl,
  };
  const controller = new AbortController();
  const stopped = stopAfter("redirect", () => {
    seedMcpOAuthStoreForTest(storeKey, newer, "newer-state");
    controller.abort();
  });
  const cleanUp = vi.spyOn(oauthStore, "restoreMcpOAuthSession");
  try {
    await expect(call("read_page", controller.signal)).rejects.toThrow();
    expect(cleanUp).toHaveBeenCalledOnce();
  } finally {
    cleanUp.mockRestore();
    stopped.restore();
  }
  expect(await readStore()).toEqual(newer);
  expect(await readMcpOAuthPendingAuthorization("newer-state")).toBe(storeKey);
});

it("reports a failed clean-up and keeps the reason for the stop", async () => {
  seedGrant("docs.read");
  loseSignIn();
  const controller = new AbortController();
  const reason = new Error("stopped by the owner");
  const assertCurrent = () => controller.signal.throwIfAborted();
  const stopped = stopAfter("redirect", () => controller.abort(reason));
  const cleanUp = vi
    .spyOn(oauthStore, "restoreMcpOAuthSession")
    .mockRejectedValue(new Error(`no space at https://db.example/x?access_token=${PRIVATE_VALUE}`));
  const warnings = vi.spyOn(logger, "logWarn").mockImplementation(() => {});
  try {
    const failure = await startMcpOAuthAuthorization(operator(), configFor(READ_ONLY), {
      redirectUrl,
      login: {
        signal: controller.signal,
        assertCurrent,
        onAuthorizationPublished() {},
        beforeTokensSaved() {},
        onTokensSaved() {},
      },
    }).catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: "OPENCLAW_STATE_LEASE_ABORTED", cause: reason });
    expect(warnings).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(/could not clean up a stopped sign-in for server "docs": no space/),
    );
    expect(String(warnings.mock.calls)).not.toContain(PRIVATE_VALUE);
  } finally {
    warnings.mockRestore();
    cleanUp.mockRestore();
    stopped.restore();
  }
});

it("names the refused scope next to the sign-in when a new chat cannot connect", async () => {
  seedGrant("docs.read");
  const { serverCatalogs } = createSessionMcpCatalogStore(new Map(), Date.now).store;
  await using first = openSession(READ_ONLY, serverCatalogs);
  await first.ownerChat();
  renewWider();
  await using second = openSession(READ_ONLY, serverCatalogs);
  const result = await (await second.ownerChat())("read_page");
  expect({ result, guest: peekMcpCodeModeGuestResult(result) }).toEqual(
    signInResult("read_page", WIDER_RENEWAL),
  );
  expect((await readStore()).tokens?.access_token).toBe("fixture-saved");
});

it.each([
  { kind: "error result", tool: "read_page", text: "page is locked" },
  { kind: "rejection", tool: "read_page", text: "page is locked" },
  { kind: "refused scope", tool: "write_page", text: 'asked for OAuth scope "docs.write"' },
] as const)(
  "keeps the $kind of a tool when the sign-in is lost during the call",
  async ({ kind, tool, text }) => {
    seedGrant("docs.read");
    await using session = openSession(READ_ONLY);
    const call = await session.ownerChat();
    Object.assign(fixture.control, { readFailure: kind, duringCall: loseSignIn });
    const outcome = await call(tool).then(
      (result) => ({ result: JSON.stringify(result) }),
      (error: unknown) => ({ error: String(error) }),
    );
    expect(outcome).toEqual({
      [kind === "error result" ? "result" : "error"]: expect.stringContaining(text),
    });
    expect(JSON.stringify(outcome)).not.toContain("mcpConnect");
    expect(await statusOf(READ_ONLY)).toBe("requires-authorization");
    expect((await readStore()).lastAuthorizationUrl).toBeUndefined();
  },
);

it.each([
  { startup: "needs a sign-in", lost: true, prepare: loseSignIn },
  {
    startup: "gets its refresh refused",
    lost: true,
    prepare: () => {
      expireGrant();
      fixture.control.rejectsRefreshScope = true;
    },
  },
  {
    startup: "finds no server",
    lost: false,
    prepare: async () => {
      seedGrant("docs.read");
      await fixture.close();
      fixture = await startScopedMcpServer();
    },
  },
])("reports authorization loss ($lost) when a connection $startup", async ({ lost, prepare }) => {
  await using session = openSession(READ_ONLY);
  await prepare();
  const error = await session.call("read_page").catch((reason: unknown) => reason);
  expect(String(error)).toContain("is not connected");
  expect(reportsMcpOAuthAuthorizationLoss(error)).toBe(lost);
});
