import { inspect } from "node:util";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { formatErrorMessage } from "../infra/errors.js";
import * as logger from "../logger.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
} from "../state/openclaw-state-db.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { createSessionMcpCatalogStore } from "./agent-bundle-mcp-manager-catalog.js";
import { materializeBundleMcpToolsForRun } from "./agent-bundle-mcp-materialize.js";
import type { ServerMcpCatalogs } from "./agent-bundle-mcp-runtime-shared.js";
import { createSessionMcpRuntime } from "./agent-bundle-mcp-runtime.js";
import type { SessionMcpRequesterScope } from "./agent-bundle-mcp-types.js";
import { buildCodexUserMcpServersThreadConfigPatchForRuntime } from "./cli-runner/bundle-mcp-codex.js";
import { bindCodexMcpOAuth } from "./codex-mcp-oauth.js";
import { resolveMcpBearerBundleConfig } from "./mcp-auth-profile.js";
import { McpConnectionAuthorityError } from "./mcp-connection-authority-error.js";
import { buildMcpHttpFetch } from "./mcp-http-fetch.js";
import { captureMcpOAuthAuthorization } from "./mcp-oauth-authorization.js";
import { withMcpOAuthBearer } from "./mcp-oauth-fetch.js";
import {
  operatorMcpOAuthIdentity,
  requesterMcpOAuthIdentity,
  type McpOAuthIdentity,
} from "./mcp-oauth-identity.js";
import { completeOperatorMcpOAuthLink, startOperatorMcpOAuthLink } from "./mcp-oauth-link.js";
import type { McpOAuthLoginLifecycle } from "./mcp-oauth-provider.js";
import { confirmMcpOAuthGrantedScope, McpOAuthScopeLimitError } from "./mcp-oauth-scope-limit.js";
import * as oauthStore from "./mcp-oauth-store.js";
import { readMcpOAuthStoreReadOnly, type McpOAuthStore } from "./mcp-oauth-store.js";
import { parseMcpOAuthStoreJson } from "./mcp-oauth-store.kernel.js";
import { applyMcpOAuthMutation } from "./mcp-oauth-store.mutations.js";
import {
  scopedMcpServerConfig,
  startScopedMcpServer,
  type ScopedMcpOAuthConfig,
} from "./mcp-oauth-strict-scope.test-support.js";
import {
  cancelMcpOAuthAuthorization,
  clearMcpOAuthCredentials,
  completeMcpOAuthAuthorization,
  completeOAuthCallback,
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
const REFUSED_SCOPE =
  'MCP server "docs" asked for an OAuth scope that `oauth.strictScope` does not allow. The saved sign-in was not changed.';
const UNREQUESTED_WRITE =
  'The sign-in service for MCP server "docs" granted an OAuth scope that OpenClaw did not ask for in this request. The new token was not saved. An operator needs to sign in again to ask for every allowed scope.';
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
const requesterScope = (requesterSenderId: string): SessionMcpRequesterScope => ({
  messageChannel: "telegram",
  agentAccountId: "bot",
  requesterSenderId,
});
const requester = (requesterSenderId: string) =>
  requesterMcpOAuthIdentity("docs", fixture.url, requesterScope(requesterSenderId));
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

function openSession(
  oauth: ScopedMcpOAuthConfig,
  serverCatalogs?: ServerMcpCatalogs,
  requesterSenderId?: string,
) {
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
    ...(requesterSenderId ? { requesterScope: requesterScope(requesterSenderId) } : {}),
  });
  return {
    call: (tool: string) => runtime.callTool("docs", tool, {}),
    catalog: () => runtime.getCatalog(),
    ownerTurn: async () => {
      const { tools } = await materializeBundleMcpToolsForRun({
        runtime,
        operatorConnect: { cfg, senderIsOwner: true, chatType: "direct" },
      });
      return new Map(tools.map((tool) => [tool.name, () => tool.execute("owner-call", {})]));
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
    await expect(session.call("read_page")).resolves.toMatchObject({
      content: [{ text: "page text" }],
    });
    for (let attempt = 0; attempt < 4; attempt++) {
      await expect(session.call("write_page")).rejects.toThrow(REFUSED_SCOPE);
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

it("asks for a first sign-in when a 401 supplies an ordinary scope hint", async () => {
  fixture.control.unauthorizedScope = "docs.read";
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
    stored: "docs.read",
  },
  {
    name: "ignores an out-of-limit scope that only the first response named",
    oauth: { scope: "docs.read docs.write", strictScope: true },
    unauthorizedScope: "docs.admin",
    error: "requires additional OAuth authorization",
    status: "requires-authorization",
    stored: "docs.admin",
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
  ).rejects.toThrow(REFUSED_SCOPE);
  expect(permissionsSent()).toEqual([undefined, "docs.read"]);
  await expect.poll(() => fixture.openRefusals.size).toBe(0);
});

async function openCodexRelay(oauth: ScopedMcpOAuthConfig) {
  const client = new AbortController();
  const binding = await bindCodexMcpOAuth(
    { signal: client.signal, bindingKey: "strict-scope" },
    operator(),
    configFor(oauth),
  );
  return {
    call: (name: string) =>
      fetch(binding.url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${binding.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: {} },
        }),
      }),
    [Symbol.dispose]: () => client.abort(),
  };
}

it.each([
  {
    refusal: "a wider scope",
    requested: "docs.write",
    status: 403,
    message: `${REFUSED_SCOPE} An operator can allow this by adding the scope to \`oauth.scope\` and signing in again.`,
  },
  {
    refusal: "a wider scope",
    requested: "docs.write",
    status: 401,
    message: `${REFUSED_SCOPE} An operator can allow this by adding the scope to \`oauth.scope\` and signing in again.`,
  },
  {
    refusal: "a scope the grant already has",
    requested: "docs.read",
    status: 403,
    message:
      'MCP server "docs" refused this request for insufficient OAuth scope. The saved sign-in already has every scope it can get under `oauth.strictScope`, so signing in again would not change this. An operator can change the allowed scopes in `oauth.scope`.',
  },
])(
  "tells native Codex why strictScope refused $refusal named by a $status",
  async ({ requested, status, message }) => {
    seedGrant("docs.read");
    Object.assign(fixture.control, {
      writeStatus: status,
      writeChallenge: `error="insufficient_scope", scope="${requested}"`,
      keepsRefusalsOpen: true,
    });
    using relay = await openCodexRelay(READ_ONLY);
    const saved = await readStore();
    const warn = vi.spyOn(logger, "logWarn").mockImplementation(() => {});
    try {
      const response = await relay.call("write_page");
      const body = await response.text();
      expect(response.status).toBe(403);
      expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
      expect(response.headers.has("www-authenticate")).toBe(false);
      expect(body).toBe(message);
      expect(warn.mock.calls).toEqual([[`bundle-mcp: OAuth scope limit: ${message}`]]);
      expect(JSON.stringify([...response.headers, body, warn.mock.calls])).not.toContain(requested);
    } finally {
      warn.mockRestore();
    }
    await vi.waitFor(() => expect(fixture.openRefusals.size).toBe(0));
    expect(fixture.bearers).toEqual(["fixture-saved"]);
    expect(await readStore()).toEqual(saved);
    const read = await relay.call("read_page");
    expect(read.status).toBe(200);
    expect(await read.json()).toMatchObject({ result: { content: [{ text: "page text" }] } });
    expect(fixture.bearers).toEqual(["fixture-saved", "fixture-saved"]);
    expect(fixture.refreshRequests).toEqual([]);
  },
);

it.each([
  { rule: "an allowed scope the grant lacks", oauth: READ_WRITE, renewed: undefined },
  {
    rule: "an allowed scope the grant gained during the request",
    oauth: READ_WRITE,
    renewed: READ_WRITE.scope,
  },
  { rule: "a wider scope without strictScope", oauth: { scope: "docs.read" }, renewed: undefined },
])("relays the provider's challenge to native Codex for $rule", async ({ oauth, renewed }) => {
  seedGrant("docs.read");
  using relay = await openCodexRelay(oauth);
  let expected = await readStore();
  if (renewed !== undefined) {
    const { tokens } = expected;
    if (!tokens) {
      throw new Error("Expected a saved grant");
    }
    expected = { ...expected, tokens: { ...tokens, scope: renewed } };
    const next = expected;
    fixture.control.beforeRefusal = () => seedMcpOAuthStoreForTest(operator().storeKey, next);
  }
  const warn = vi.spyOn(logger, "logWarn").mockImplementation(() => {});
  try {
    const response = await relay.call("write_page");
    expect(response.status).toBe(403);
    expect(response.headers.get("www-authenticate")).toBe(
      'Bearer error="insufficient_scope", scope="docs.write"',
    );
    expect(await response.text()).toBe("");
    expect(warn).not.toHaveBeenCalled();
  } finally {
    warn.mockRestore();
  }
  expect(fixture.bearers).toEqual(["fixture-saved"]);
  expect(await readStore()).toEqual(expected);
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
  await expect(session.call("write_page")).rejects.toThrow(REFUSED_SCOPE);
  expect(fixture.bearers.at(-1)).toBe("fixture-access-2");
  expect(await statusOf(READ_ONLY)).toBe("authorized");
  seedMcpOAuthStoreForTest(operator().storeKey, {});
  await expect(session.call("read_page")).rejects.toThrow("requires OAuth authorization");
  expect((await readStore()).pendingAuthorizationChallenge?.scope).toBe("docs.read docs.write");
  expect((await startSignIn(READ_ONLY)).get("scope")).toBe("docs.read");
});

const UNCONFIRMED_SCOPE = "could not be confirmed, which `oauth.strictScope` requires";

describe.each(["shared", "per-requester"] as const)("%s browser grant", (principal) => {
  const identity = () => (principal === "shared" ? operator() : requester("first"));
  const oauth = { ...READ_WRITE, identity: principal };
  const completeBrowserSignIn = async () => {
    const owner = identity();
    const request = await startSignIn(oauth, owner);
    expect(request.get("scope")).toBe("docs.read docs.write");
    return principal === "shared"
      ? finishSignIn(oauth, owner)
      : completeOAuthCallback(owner, configFor(oauth), {
          code: "fixture-code",
          state: request.get("state") ?? "",
        });
  };

  it.each([
    { report: "missing", scope: undefined },
    { report: "blank", scope: " \t" },
  ])("retains the previous credentials when the report is $report", async ({ scope }) => {
    const owner = identity();
    seedGrant(
      "docs.read",
      { pendingAuthorizationChallenge: { requiresAuthorization: true } },
      owner,
    );
    const saved = await readStore(owner);
    fixture.control.codeScope = scope;
    await expect(completeBrowserSignIn()).rejects.toMatchObject({
      name: "McpOAuthScopeLimitError",
      message: expect.stringContaining(UNCONFIRMED_SCOPE),
      operatorDetail: undefined,
    });
    const current = await readStore(owner);
    expect(current.tokens).toEqual(saved.tokens);
    expect(current.authorizationId).toBe(saved.authorizationId);
    expect(current.pendingAuthorizationChallenge).toEqual(saved.pendingAuthorizationChallenge);
    expect(fixture.refreshRequests).toEqual([]);
    expect(await statusOf(oauth, owner)).toBe("requires-authorization");
  });

  it("saves a confirmed narrower grant", async () => {
    const owner = identity();
    fixture.control.codeScope = "docs.read";
    await expect(completeBrowserSignIn()).resolves.toBe("authorized");
    expect((await readStore(owner)).tokens?.scope).toBe("docs.read");
    expect(await accessToken(oauth, owner)).toBe("fixture-access-1");
  });
});

it("accepts a browser grant without reported scope when strictScope is off", async () => {
  const oauth = { scope: "docs.read", strictScope: false };
  await signIn(oauth);
  expect((await readStore()).tokens).not.toHaveProperty("scope");
  expect(await statusOf(oauth)).toBe("authorized");
});

it("does not replace or use a grant when a code exchange returns a wider scope", async () => {
  seedGrant("docs.read docs.write");
  const saved = (await readStore()).tokens;
  fixture.control.codeScope = "docs.read docs.write évil";
  await startSignIn(READ_ONLY);
  await expect(finishSignIn(READ_ONLY)).rejects.toMatchObject({
    message: expect.stringContaining("granted an OAuth scope that `oauth.strictScope`"),
    operatorDetail: '"docs.write", "?vil"',
  });
  expect((await readStore()).tokens).toEqual(saved);
  expect(await statusOf(READ_ONLY)).toBe("requires-authorization");
  await expect(accessToken(READ_ONLY)).rejects.toThrow("requires a new sign-in");
  expect(fixture.bearers).toEqual([]);
});

it.each(["", " "])("refuses a blank scope %j returned by a refresh", async (refreshScope) => {
  seedGrant("docs.read", { tokenExpiresAt: Date.now() - 1 });
  const saved = (await readStore()).tokens;
  fixture.control.refreshScope = refreshScope;
  await expect(accessToken(READ_ONLY)).rejects.toThrow(UNCONFIRMED_SCOPE);
  expect((await readStore()).tokens).toEqual(saved);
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
  await expect(session.call("write_page")).rejects.toThrow(REFUSED_SCOPE);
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
        reportedScope: undefined,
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

it.each([
  { config: READ_ONLY, recorded: "docs.read docs.write", requested: "docs.read" },
  { config: READ_WRITE, recorded: "docs.read", requested: "docs.read" },
  { config: { scope: "docs.read" }, recorded: "docs.read docs.write", requested: undefined },
])(
  "gives the SDK $requested to renew $recorded under $config",
  async ({ config, recorded, requested }) => {
    const scope = await withMcpOAuthProviderForTest(
      { identity: operator(), config },
      async (provider) =>
        provider.scopeForRefresh?.({
          access_token: "fixture-saved",
          token_type: "Bearer",
          scope: recorded,
        }),
    );
    expect(scope).toBe(requested);
  },
);

it.each([
  {
    change: "leaves no allowed scope before the SDK reads the grant",
    config: READ_ONLY,
    changesDuring: "bindTokensIssuer",
    before: "docs.read",
    after: "docs.write",
    usableAfter: false,
  },
  {
    change: "narrows the grant before the refresh is claimed",
    config: READ_WRITE,
    changesDuring: "beginRefresh",
    before: "docs.read docs.write",
    after: "docs.read",
    usableAfter: true,
  },
])(
  "does not send a refresh when another writer $change",
  async ({ config, changesDuring, before, after, usableAfter }) => {
    const expired = { tokenExpiresAt: Date.now() - 1 };
    seedGrant(before, expired);
    const mutate = oauthStore.mutateMcpOAuthStore;
    using spy = vi.spyOn(oauthStore, "mutateMcpOAuthStore").mockImplementation(async (...args) => {
      if (args[1].kind === changesDuring) {
        spy.mockRestore();
        seedGrant(after, expired);
      }
      return mutate(...args);
    });
    await expect(accessToken(config)).rejects.toMatchObject({
      oauthRefreshOutcome: { phase: "before-dispatch", outcome: "not-attempted" },
    });
    expect(fixture.refreshRequests).toEqual([]);
    const current = await readStore();
    expect(current.refreshClaim).toBeUndefined();
    expect(current.tokens).toMatchObject({ access_token: "fixture-saved", scope: after });
    if (usableAfter) {
      expect(await accessToken(config)).toBe("fixture-access-1");
      expect(refreshScopesRequested()).toEqual([after]);
    } else {
      await expect(accessToken(config)).rejects.toThrow("requires a new sign-in");
      expect(fixture.refreshRequests).toEqual([]);
    }
  },
);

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
    'MCP server "docs" refused to renew the sign-in with the requested OAuth scopes. An operator needs to sign in again.',
  );
  await expect(accessToken(READ_ONLY)).rejects.toThrow("requires sign-in");
  expect(refreshScopesRequested()).toEqual(["docs.read"]);
  expect((await readStore()).tokens).toEqual(saved);
  expect(await statusOf(READ_ONLY)).toBe("requires-authorization");
  fixture.control.codeScope = "docs.read";
  await signIn(READ_ONLY);
  expect(await accessToken(READ_ONLY)).toBe("fixture-access-1");
});

it.each([
  {
    reader: "anyone who uses a shared sign-in",
    identity: operator,
    steps: {
      refused:
        "An operator can allow this by adding the scope to `oauth.scope` and signing in again.",
      covered: "An operator can change the allowed scopes in `oauth.scope`.",
      wider:
        "An operator can add the scope to `oauth.scope`, or limit what the service grants, and then sign in again.",
      unasked: "An operator needs to sign in again to ask for every allowed scope.",
      unconfirmed: "An operator needs to sign in again.",
      rejected:
        "An operator needs to sign in again. If this happens again, they can remove the scopes that the service does not grant from `oauth.scope`.",
      saved: "requires a new sign-in by an operator because its saved sign-in is not confirmed",
    },
  },
  {
    reader: "a person with their own sign-in",
    identity: () => requester("first"),
    steps: {
      refused: "Ask an operator to review this permission.",
      covered: "Ask an operator to review which scopes are allowed.",
      wider: "Ask an operator to review this permission, then sign in again.",
      unasked: "Sign in again to ask for every allowed scope.",
      unconfirmed: "Sign in again.",
      rejected:
        "Sign in again. If this happens again, ask an operator to review the allowed scopes.",
      saved: "requires a new sign-in because its saved sign-in is not confirmed",
    },
  },
])("tells $reader who can act on a refused scope", async ({ identity: identify, steps }) => {
  const identity = identify();
  const reportOf = (attempt: Promise<unknown>) =>
    attempt.then(
      () => "no error",
      (reason: unknown) => String(reason),
    );
  const challenge = (scope?: string) => {
    seedGrant("docs.read", {}, identity);
    return reportOf(
      resolveMcpOAuthAccessToken({
        identity,
        config: READ_ONLY,
        authorizationChallenge: true,
        interactiveAuthorizationRequired: true,
        rejectedAccessToken: "fixture-saved",
        scope,
      }),
    );
  };
  const renew = (oauth: ScopedMcpOAuthConfig, control: Partial<typeof fixture.control>) => {
    seedGrant("docs.read", { tokenExpiresAt: Date.now() - 1 }, identity);
    Object.assign(fixture.control, { rejectsRefreshScope: false }, control);
    return reportOf(accessToken(oauth, identity));
  };
  const useSavedGrant = () => {
    seedGrant("docs.read docs.write", {}, identity);
    return reportOf(accessToken(READ_ONLY, identity));
  };
  const reports = {
    refused: await challenge("docs.write"),
    covered: await challenge(),
    wider: await renew(READ_ONLY, { refreshScope: "docs.write" }),
    unasked: await renew(READ_WRITE, { refreshScope: "docs.write" }),
    unconfirmed: await renew(READ_ONLY, { refreshScope: " " }),
    rejected: await renew(READ_ONLY, { rejectsRefreshScope: true }),
    saved: await useSavedGrant(),
  };
  for (const [refusal, step] of Object.entries(steps)) {
    const report = Object.entries(reports).find(([key]) => key === refusal)?.[1];
    expect(report).toContain('MCP server "docs" ');
    expect(report).toContain(step);
  }
  if (identity.principal === "operator") {
    expect(Object.values(reports).join("\n")).not.toMatch(/\. (?:Sign in again|Add the scope)/);
  }
});

it.each([
  {
    bound: "the limit",
    oauth: READ_ONLY,
    refusal: "granted an OAuth scope that `oauth.strictScope` does not allow",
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
  fixture.control.codeScope = oauth.scope;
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
  if (scope === undefined) {
    await expect(unused).resolves.toBeUndefined();
  } else {
    await expect(unused).rejects.toThrow("requires a new sign-in");
  }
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

const expiredWithoutRenewal = () => ({
  tokens: {
    access_token: "fixture-saved",
    token_type: "Bearer",
    issuer: fixture.origin,
    scope: "docs.read",
  },
  tokenExpiresAt: Date.now() - 1,
});
it.each([
  {
    name: "a grant without one allowed scope",
    seed: () => seedGrant("docs.read"),
    status: { state: "authorized", missingAllowedScopes: true },
  },
  {
    name: "a renewable expired grant without one allowed scope",
    seed: () => seedGrant("docs.read", { tokenExpiresAt: Date.now() - 1 }),
    status: { state: "authorized", missingAllowedScopes: true },
  },
  {
    name: "an unreported offline_access",
    oauth: { scope: "docs.read offline_access", strictScope: true },
    seed: () => seedGrant("docs.read"),
    status: { state: "authorized", missingAllowedScopes: true },
  },
  {
    name: "a grant with every allowed scope in another order",
    seed: () => seedGrant("docs.write docs.read"),
    status: { state: "authorized" },
  },
  {
    name: "a narrower grant without strictScope",
    oauth: { scope: "docs.read docs.write" },
    seed: () => seedGrant("docs.read"),
    status: { state: "authorized" },
  },
  { name: "no grant", seed: () => {}, status: { state: "unauthenticated" } },
  {
    name: "an expired grant that cannot be renewed",
    seed: () => seedGrant("docs.read", expiredWithoutRenewal()),
    status: { state: "requires-authorization" },
  },
  {
    name: "a grant without recorded scopes",
    seed: () => seedGrant(undefined),
    status: { state: "requires-authorization" },
  },
  {
    name: "a grant with a scope that is not allowed",
    seed: () => seedGrant("docs.read docs.admin"),
    status: { state: "requires-authorization" },
  },
  {
    name: "a grant that the server already refused",
    seed: () =>
      seedGrant("docs.read", { pendingAuthorizationChallenge: { requiresAuthorization: true } }),
    status: { state: "requires-authorization" },
  },
])("reports whether allowed scopes are missing for $name", async ({ oauth, seed, status }) => {
  seed();
  const [current] = await readMcpOAuthCredentialsStatuses([
    { ...operator(), oauth: oauth ?? READ_WRITE },
  ]);
  const { expiresAt: _expiresAt, ...reported } = { expiresAt: undefined, ...current };
  expect(reported).toEqual(status);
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

const RETIRED_SIGN_IN = "MCP authorization was disconnected or replaced";
const WITHHELD_SIGN_IN =
  'MCP server "docs" requires a new sign-in by an operator because its saved sign-in is not confirmed to be within `oauth.scope`, which `oauth.strictScope` requires. Sign in from Settings → MCP';

it.each([
  { grant: "a wider scope", scope: "docs.read docs.write", reason: WITHHELD_SIGN_IN },
  { grant: "no recorded scope", scope: undefined, reason: WITHHELD_SIGN_IN },
  {
    grant: "no sign-in",
    scope: undefined,
    extra: {
      tokens: undefined,
      tokenExpiresAt: undefined,
      tokensAuthorizationServerUrl: undefined,
    },
    reason: RETIRED_SIGN_IN,
  },
  {
    grant: "an expired sign-in",
    scope: "docs.read docs.write",
    extra: {
      tokens: {
        access_token: "fixture-saved",
        token_type: "Bearer",
        scope: "docs.read docs.write",
      },
      tokenExpiresAt: 1,
    },
    reason: RETIRED_SIGN_IN,
  },
  {
    grant: "a rejected sign-in",
    scope: "docs.read docs.write",
    extra: { pendingAuthorizationChallenge: { requiresAuthorization: true as const } },
    reason: RETIRED_SIGN_IN,
  },
])("tells native Codex why a server with $grant is unavailable", async (entry) => {
  using resources = new DisposableStack();
  const client = resources.adopt(new AbortController(), (controller) => controller.abort());
  seedGrant(entry.scope, entry.extra);
  const saved = await readStore();
  const unavailable = vi.fn<(serverName: string, error: unknown) => void>();
  const patch = await buildCodexUserMcpServersThreadConfigPatchForRuntime(
    { mcp: { servers: { docs: scopedMcpServerConfig(fixture.url, READ_ONLY).server } } },
    {
      localCodex: { signal: client.signal, bindingKey: "fixture-thread" },
      onServerUnavailable: unavailable,
    },
  );
  expect(patch).toBeUndefined();
  expect(unavailable.mock.calls.map(([serverName]) => serverName)).toEqual(["docs"]);
  const report = formatErrorMessage(unavailable.mock.calls[0]?.[1]);
  expect(report).toContain(entry.reason);
  expect(report).not.toContain("docs.write");
  expect(fixture.bearers).toEqual([]);
  expect(await readStore()).toEqual(saved);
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
    { scope: "docs.read", reused: false },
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
  fixture.control.codeScope = oauth.scope;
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

const CLI_CALLBACK = "http://127.0.0.1:8989/oauth/callback";
const cliClient = () => ({
  client_id: "cli-client",
  redirect_uris: [CLI_CALLBACK],
  issuer: fixture.origin,
});
const refreshClients = () =>
  fixture.refreshRequests.map((body) => new URLSearchParams(body).get("client_id"));
const askForEveryScope = (callback: string, login?: McpOAuthLoginLifecycle) =>
  startMcpOAuthAuthorization(operator(), configFor(READ_WRITE), {
    redirectUrl: callback,
    requestFullScope: true,
    ...(login ? { login } : {}),
  });

describe("consent for added scopes from another callback", () => {
  it("replaces the client together with the grant after a restart", async () => {
    seedGrant("docs.read", { clientInformation: cliClient(), tokenExpiresAt: 1 });
    await askForEveryScope(redirectUrl);
    const pending = await readStore();
    expect(pending.clientInformation).toEqual(cliClient());
    expect(pending.pendingClientInformation).toMatchObject({
      client_id: "fixture-client",
      redirect_uris: [redirectUrl],
    });
    fixture.control.refreshScope = "docs.read";
    expect(await accessToken(READ_WRITE)).toBe("fixture-access-1");
    expect(refreshClients()).toEqual(["cli-client"]);
    expect((await readStore()).pendingClientInformation).toEqual(pending.pendingClientInformation);

    await closeOpenClawStateDatabaseAsync();
    closeOpenClawStateDatabaseForTest();
    fixture.authorize("docs.read docs.write");
    fixture.control.codeScope = "docs.read docs.write";
    fixture.control.expiresIn = 1;
    await finishSignIn(READ_WRITE);
    const replaced = await readStore();
    expect(replaced.clientInformation).toEqual(pending.pendingClientInformation);
    expect(replaced).not.toHaveProperty("pendingClientInformation");
    fixture.control.refreshScope = "docs.read docs.write";
    expect(await accessToken(READ_WRITE)).toBe("fixture-access-3");
    expect(refreshClients()).toEqual(["cli-client", "fixture-client"]);
  });

  it.each([
    {
      client: "registered for the callback and every scope",
      saved: () => ({ ...cliClient(), scope: "docs.write offline_access docs.read" }),
      callback: CLI_CALLBACK,
    },
    {
      client: "registered for the callback without recorded scopes",
      saved: () => cliClient(),
      callback: CLI_CALLBACK,
    },
    {
      client: "identified by a metadata URL",
      saved: () => ({ client_id: "https://clients.example/openclaw", issuer: fixture.origin }),
      callback: redirectUrl,
    },
  ])("reuses a saved client $client", async ({ saved, callback }) => {
    seedGrant("docs.read", { clientInformation: cliClient() });
    await askForEveryScope("https://gateway.example/oauth/provider/callback");
    const { pendingClientInformation } = await readStore();
    expect(pendingClientInformation).toBeDefined();
    expect(fixture.registrations).toHaveLength(1);
    seedGrant("docs.read", { ...(await readStore()), clientInformation: saved() });

    const started = await askForEveryScope(callback);
    if (started.status !== "redirect") {
      throw new Error("Expected a sign-in address");
    }
    const requested = new URL(started.authorizationUrl).searchParams;
    expect(requested.get("client_id")).toBe(saved().client_id);
    expect(await readStore()).not.toHaveProperty("pendingClientInformation");
    fixture.authorize("docs.read docs.write");
    fixture.control.codeScope = "docs.read docs.write";
    await finishSignIn(READ_WRITE);
    expect((await readStore()).clientInformation).toEqual(saved());
    expect(fixture.registrations).toHaveLength(1);
  });

  it.each([
    {
      gap: "another callback",
      granted: "docs.read",
      client: {},
      oauth: READ_WRITE,
      earlier: READ_WRITE,
      message: "the service does not let OpenClaw register it",
    },
    {
      gap: "another callback for a withheld grant",
      granted: "docs.read docs.write",
      client: {},
      oauth: READ_ONLY,
      earlier: { scope: "docs.read docs.write" },
      message: "the service does not let OpenClaw register it",
    },
    {
      gap: "more scopes than it registered",
      granted: "docs.read",
      client: { redirect_uris: [redirectUrl], scope: "docs.read" },
      oauth: READ_WRITE,
      earlier: READ_WRITE,
      message: "the service does not let OpenClaw register again",
    },
  ])(
    "explains a service without registration and keeps the saved sign-in for $gap",
    async ({ granted, client, oauth, earlier, message }) => {
      fixture.control.refusesRegistration = true;
      fixture.control.refreshScope = granted;
      seedGrant(granted, {
        clientInformation: { ...cliClient(), ...client },
        tokenExpiresAt: 1,
      });
      const { clientInformation, tokens } = await readStore();
      await expect(
        startOperatorMcpOAuthLink({ ...linkParams(oauth), requestFullScope: true }),
      ).rejects.toThrow(message);
      const kept = await readStore();
      expect(kept).toMatchObject({ clientInformation, tokens });
      expect(kept.lastAuthorizationUrl).toBeUndefined();
      expect(await accessToken(earlier)).toBe("fixture-access-1");
      expect(refreshClients()).toEqual(["cli-client"]);
    },
  );

  describe.each([
    {
      reason: "the saved grant has a scope outside the limit",
      granted: "docs.read docs.write",
      client: {},
      oauth: READ_ONLY,
      callback: redirectUrl,
      earlier: { scope: "docs.read docs.write" },
    },
    {
      reason: "the saved grant has no recorded scope",
      granted: undefined,
      client: {},
      oauth: READ_ONLY,
      callback: redirectUrl,
      earlier: { scope: "docs.read" },
    },
    {
      reason: "the saved client is registered for fewer scopes",
      granted: "docs.read",
      client: { scope: "docs.read" },
      oauth: READ_WRITE,
      callback: CLI_CALLBACK,
      earlier: READ_WRITE,
    },
  ])("when $reason", ({ granted, client, oauth, callback, earlier }) => {
    const begin = async () => {
      seedGrant(granted, {
        clientInformation: { ...cliClient(), ...client },
        tokenExpiresAt: 1,
      });
      const { clientInformation, tokens } = await readStore();
      const started = await startMcpOAuthAuthorization(operator(), configFor(oauth), {
        redirectUrl: callback,
        requestFullScope: true,
      });
      if (started.status !== "redirect") {
        throw new Error("Expected a sign-in address");
      }
      const requested = new URL(started.authorizationUrl).searchParams;
      expect(requested.get("client_id")).toBe("fixture-client");
      expect(requested.get("scope")).toBe(oauth.scope);
      const pending = await readStore();
      expect(pending).toMatchObject({
        clientInformation,
        tokens,
        pendingClientInformation: {
          client_id: "fixture-client",
          redirect_uris: [callback],
          scope: oauth.scope,
        },
      });
      fixture.authorize(oauth.scope);
      fixture.control.codeScope = oauth.scope;
      return { saved: { clientInformation, tokens }, pending, state: started.state };
    };

    it.each(["cancelled", "refused by the provider"])(
      "keeps the saved client and grant together after consent is %s",
      async (ending) => {
        const { saved, state: attempt } = await begin();
        if (ending !== "cancelled") {
          fixture.control.refusesCode = true;
          await expect(finishSignIn(oauth)).rejects.toThrow("Existing authentication was retained");
          expect(await readStore()).toMatchObject(saved);
        }
        await cancelMcpOAuthAuthorization(operator(), attempt);
        const kept = await readStore();
        expect(kept).toMatchObject(saved);
        expect(kept).not.toHaveProperty("pendingClientInformation");
        expect(fixture.refreshRequests).toEqual([]);
        fixture.control.refreshScope = granted ?? "docs.read";
        expect(await accessToken(earlier)).toBe("fixture-access-1");
        expect(refreshClients()).toEqual(["cli-client"]);
      },
    );

    it("replaces the saved client and grant together once consent succeeds", async () => {
      const { pending } = await begin();
      fixture.control.expiresIn = 1;
      await finishSignIn(oauth);
      expect(
        fixture.codeRequests.map((body) => new URLSearchParams(body).get("client_id")),
      ).toEqual(["fixture-client"]);
      const replaced = await readStore();
      expect(replaced.clientInformation).toEqual(pending.pendingClientInformation);
      expect(replaced.tokens).toMatchObject({
        access_token: "fixture-access-1",
        scope: oauth.scope,
      });
      expect(replaced).not.toHaveProperty("pendingClientInformation");
      fixture.control.refreshScope = oauth.scope;
      expect(await accessToken(oauth)).toBe("fixture-access-2");
      expect(refreshClients()).toEqual(["fixture-client"]);
    });
  });

  it.each([
    { record: "no issuer", issuer: undefined },
    { record: "another issuer", issuer: "https://other.example.test" },
  ])(
    "asks for consent instead of renewing when the saved client has $record",
    async ({ issuer }) => {
      seedGrant(READ_WRITE.scope, {
        clientInformation: { ...cliClient(), scope: "docs.read", issuer },
        tokenExpiresAt: 1,
      });
      const { clientInformation, tokens } = await readStore();
      expect((await askForEveryScope(redirectUrl)).status).toBe("redirect");
      expect(fixture.registrations).toHaveLength(1);
      expect(fixture.refreshRequests).toEqual([]);
      expect(await readStore()).toMatchObject({
        clientInformation,
        tokens,
        pendingClientInformation: { client_id: "fixture-client" },
      });
    },
  );

  it.each([
    { gap: "another callback", client: {}, callback: redirectUrl },
    { gap: "fewer scopes", client: { scope: "docs.read" }, callback: CLI_CALLBACK },
  ])(
    "renews with a saved client registered for $gap and replaces it only for consent",
    async ({ client, callback }) => {
      const clientInformation = { ...cliClient(), ...client };
      seedGrant(READ_WRITE.scope, { clientInformation, tokenExpiresAt: 1 });
      fixture.control.refreshScope = READ_WRITE.scope;
      expect(await askForEveryScope(callback)).toEqual({ status: "authorized" });
      const renewed = await readStore();
      expect(renewed.clientInformation).toEqual(clientInformation);
      expect(fixture.registrations).toEqual([]);

      fixture.revokeRefresh("fixture-refresh-1");
      seedMcpOAuthStoreForTest(operator().storeKey, { ...renewed, tokenExpiresAt: 1 });
      expect((await askForEveryScope(callback)).status).toBe("redirect");
      expect(refreshClients()).toEqual(["cli-client"]);
      expect(await readStore()).toMatchObject({
        clientInformation,
        tokens: renewed.tokens,
        refreshClaim: expect.any(String),
        pendingClientInformation: {
          client_id: "fixture-client",
          redirect_uris: [callback],
          scope: READ_WRITE.scope,
        },
      });
    },
  );

  it("keeps an earlier attempt's client when a newer one stops after registration", async () => {
    seedGrant("docs.read", { clientInformation: cliClient() });
    await askForEveryScope(redirectUrl);
    const earlier = await readStore();
    await expect(
      askForEveryScope("https://gateway.example/oauth/provider/callback", {
        signal: new AbortController().signal,
        assertCurrent() {
          if (fixture.registrations.length > 1) {
            throw new Error("Synthetic stop");
          }
        },
        onAuthorizationPublished() {},
        beforeTokensSaved() {},
        onTokensSaved() {},
      }),
    ).rejects.toThrow("Synthetic stop");
    expect(fixture.registrations).toHaveLength(2);
    expect(await readStore()).toEqual(earlier);
  });

  it("drops the unused client when the granted scope is refused or the user signs out", async () => {
    seedGrant("docs.read", { clientInformation: cliClient() });
    const saved = await readStore();
    await askForEveryScope(redirectUrl);
    fixture.authorize("docs.read docs.write");
    fixture.control.codeScope = "docs.read docs.admin";
    await expect(finishSignIn(READ_WRITE)).rejects.toThrow(McpOAuthScopeLimitError);
    const { discoveryState: _discovery, ...kept } = await readStore();
    expect(kept).toEqual(saved);

    await askForEveryScope(redirectUrl);
    expect((await readStore()).pendingClientInformation).toBeDefined();
    await clearMcpOAuthCredentials(operator());
    expect(await readStore()).toEqual({ credentialState: "cleared" });
  });

  it("never pairs a leftover client with another attempt or keeps it after invalidation", () => {
    const pendingClientInformation = { client_id: "leftover-client", issuer: fixture.origin };
    const store: McpOAuthStore = {
      clientInformation: cliClient(),
      pendingClientInformation,
      lastAuthorizationUrl: "https://auth.example.test/authorize?client_id=cli-client",
    };
    const tokens = { access_token: "fixture-new", token_type: "Bearer" };
    const exchanged = applyMcpOAuthMutation(store, {
      kind: "tokens",
      tokens,
      tokenExpiresAt: undefined,
      replaceAuthorization: true,
    }).store;
    expect(exchanged.clientInformation).toEqual(cliClient());
    expect(exchanged).not.toHaveProperty("pendingClientInformation");
    for (const scope of ["client", "all"] as const) {
      const cleared = applyMcpOAuthMutation(store, {
        kind: "invalidate",
        scope,
        suppressStoredTokens: false,
      }).store;
      expect(cleared).not.toHaveProperty("clientInformation");
      expect(cleared).not.toHaveProperty("pendingClientInformation");
    }
    expect(() => parseMcpOAuthStoreJson("docs", '{"pendingClientInformation":{}}')).toThrow(
      "pendingClientInformation is invalid",
    );
    expect(parseMcpOAuthStoreJson("docs", JSON.stringify(store))).toEqual(store);
  });
});

const TENANT_SCOPE = "acme-tenant-4711.docs.write";

it.each([
  { status: 401 as const, error: "invalid_token", scope: undefined },
  { status: 403 as const, error: "insufficient_scope", scope: TENANT_SCOPE },
])(
  "recovers sign-in discovery after a fresh $status challenge",
  async ({ status, error, scope }) => {
    const resourceMetadataUrl = `${fixture.origin}/discovery`;
    fixture.control.challengeOnlyDiscovery = true;
    fixture.control.firstChallenge = {
      status,
      header: `error="${error}", resource_metadata="${resourceMetadataUrl}"${scope ? `, scope="${scope}"` : ""}`,
    };
    await using session = openSession(READ_ONLY);
    const tools = await session.ownerTurn();
    expect([...tools.keys()]).toEqual(["docs__connect"]);
    const { diagnostics } = await session.catalog();
    expect(diagnostics?.map(({ message }) => message).join("\n")).toContain(
      status === 403 ? REFUSED_SCOPE : "requires OAuth authorization",
    );
    if (status === 403) {
      await expect(session.call("read_page")).rejects.toMatchObject({
        name: "McpOAuthScopeLimitError",
        message: expect.stringContaining(REFUSED_SCOPE),
      });
    }
    expect(fixture.registrations).toEqual([]);
    expect(await readStore()).toEqual({
      credentialState: "uninitialized",
      pendingAuthorizationChallenge: { resourceMetadataUrl },
    });
    expect(await statusOf(READ_ONLY)).toBe("unauthenticated");
    await expect(
      captureMcpOAuthAuthorization({ identity: operator(), config: READ_ONLY, assertCurrent() {} }),
    ).rejects.toThrow(new McpConnectionAuthorityError("retired"));

    const link = await linkFor(READ_ONLY);
    const authorization = new URL(link.authorizationUrl);
    expect(authorization.origin + authorization.pathname).toBe(`${fixture.origin}/authorize`);
    expect((await readStore()).discoveryState?.authorizationServerUrl).toContain("/sign-in");
    expect(authorization.searchParams.get("scope")).toBe("docs.read");
    fixture.authorize("docs.read");
    const callback = new URL(link.redirectUrl);
    callback.searchParams.set("state", authorization.searchParams.get("state") ?? "");
    callback.searchParams.set("code", "fixture-code");
    fixture.control.codeScope = "docs.read";
    expect(
      await completeOperatorMcpOAuthLink({ ...linkParams(READ_ONLY), callbackUrl: callback.href }),
    ).toBe("authorized");
    await expect(session.call("read_page")).resolves.toMatchObject({
      content: [{ text: "page text" }],
    });
  },
);

it("keeps a requester's startup refusal until that requester successfully signs in", async () => {
  const oauth = { ...READ_ONLY, identity: "per-requester" as const };
  const first = requester("first");
  fixture.control.firstChallenge = {
    status: 403,
    header: 'error="insufficient_scope", scope="docs.write"',
  };
  await using session = openSession(oauth, undefined, "first");
  const refusal = {
    name: "McpOAuthScopeLimitError",
    message: expect.stringContaining(REFUSED_SCOPE),
  };
  await expect(session.call("read_page")).rejects.toMatchObject(refusal);
  const initialRequests = fixture.bearers.length;
  expect(initialRequests).toBeGreaterThan(0);

  await expect(signIn(oauth, first)).rejects.toThrow(UNCONFIRMED_SCOPE);
  await expect(session.call("read_page")).rejects.toMatchObject(refusal);
  expect(fixture.bearers).toHaveLength(initialRequests);

  fixture.control.codeScope = "docs.read";
  await signIn(oauth, requester("second"));
  await expect(session.call("read_page")).rejects.toMatchObject(refusal);
  expect(fixture.bearers).toHaveLength(initialRequests);

  await signIn(oauth, first);
  await expect(session.call("read_page")).resolves.toMatchObject({
    content: [{ text: "page text" }],
  });
});

it.each([
  { situation: "a saved grant", prepare: () => seedGrant("docs.read") },
  { situation: "an expired grant", prepare: () => seedGrant("docs.read", { tokenExpiresAt: 0 }) },
  { situation: "a withheld grant", prepare: () => seedGrant("docs.read docs.write") },
  {
    situation: "a grant that replaced the rejected bearer",
    prepare: () => seedGrant("docs.read"),
    rejected: "earlier-access-token",
  },
  { situation: "an unfinished sign-in", prepare: () => linkFor(READ_ONLY) },
  { situation: "no discovery URL", prepare: () => undefined, withoutUrl: true },
])(
  "leaves the store intact on a scope refusal with $situation",
  async ({ prepare, withoutUrl, rejected }) => {
    await prepare();
    const saved = await readStore();
    await expect(
      resolveMcpOAuthAccessToken({
        identity: operator(),
        config: READ_ONLY,
        authorizationChallenge: true,
        interactiveAuthorizationRequired: true,
        rejectedAccessToken: rejected ?? saved.tokens?.access_token,
        scope: TENANT_SCOPE,
        resourceMetadataUrl: withoutUrl ? undefined : new URL("/discovery", fixture.origin),
      }),
    ).rejects.toThrow(REFUSED_SCOPE);
    expect(await readStore()).toEqual(saved);
  },
);

it.each([
  { reader: "a shared chat", principal: operator, sender: undefined, asOwner: false },
  { reader: "the owner's chat", principal: operator, sender: undefined, asOwner: true },
  {
    reader: "a requester's chat",
    principal: () => requester("first"),
    sender: "first",
    asOwner: false,
  },
])("keeps an opaque scope name out of $reader and all warnings", async (entry) => {
  const warn = vi.spyOn(logger, "logWarn").mockImplementation(() => {});
  try {
    const oauth = entry.sender ? { ...READ_ONLY, identity: "per-requester" as const } : READ_ONLY;
    seedGrant("docs.read", {}, entry.principal());
    fixture.control.writeChallenge = `error="insufficient_scope", scope="${TENANT_SCOPE}"`;
    await using session = openSession(oauth, undefined, entry.sender);
    const attempt = entry.asOwner
      ? (await session.ownerTurn()).get("docs__write_page")?.()
      : session.call("write_page");
    const error: unknown = await attempt?.catch((reason: unknown) => reason);
    expect(error).toMatchObject({ message: expect.stringContaining(REFUSED_SCOPE) });
    const shown = [error, new Error("outer", { cause: error })].flatMap((reason) => [
      String(reason),
      JSON.stringify(reason, Object.getOwnPropertyNames(reason)),
      inspect(reason, { depth: null, showHidden: true }),
      formatErrorMessage(reason),
    ]);
    expect(shown.join("\n") + String(warn.mock.calls)).not.toContain(TENANT_SCOPE);
    expect(warn.mock.calls.filter(([line]) => line.includes("OAuth scope limit"))).toEqual([
      [expect.stringContaining(`bundle-mcp: OAuth scope limit: ${REFUSED_SCOPE}`)],
    ]);
  } finally {
    warn.mockRestore();
  }
});

it.each([
  { writer: "first answer", bareFirst: false },
  { writer: "answer to the retry", bareFirst: true },
])("keeps the server's scope hint from the $writer for a later sign-in", async ({ bareFirst }) => {
  seedGrant("docs.read");
  fixture.control.refreshScope = "docs.read";
  const fetchFn = withMcpOAuthBearer({
    fetchFn: fetch,
    authFetchFn: fetch,
    identity: operator(),
    config: READ_WRITE,
  });
  if (bareFirst) {
    fixture.revoke("fixture-saved");
  }
  await fetchFn(fixture.url, {
    method: "POST",
    body: JSON.stringify({ id: 1, method: "tools/call", params: { name: "write_page" } }),
  }).catch(() => undefined);
  expect(permissionsSent()).toEqual(bareFirst ? [undefined, "docs.read"] : ["docs.read"]);
  expect((await readStore()).pendingAuthorizationChallenge).toEqual({
    scope: "docs.write",
    requiresAuthorization: true,
  });
  const scopeAsked = async (oauth: ScopedMcpOAuthConfig) =>
    new URL((await linkFor(oauth)).authorizationUrl).searchParams.get("scope");
  expect(await scopeAsked(READ_WRITE)).toBe("docs.read docs.write");
  expect(await scopeAsked({ scope: READ_WRITE.scope })).toBe("docs.write offline_access");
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
  let reported: unknown;
  try {
    report();
  } catch (error) {
    reported = error instanceof McpOAuthScopeLimitError ? error.operatorDetail : error;
  }
  expect(String(reported).replace(/^"|"$/gu, "")).toEqual(shown);
});

it("keeps opaque scope names out of renewal warnings while log redaction is off", async () => {
  await state.writeConfig({ logging: { redactSensitive: "off" } });
  const warn = vi.spyOn(logger, "logWarn").mockImplementation(() => {});
  try {
    seedGrant("docs.read");
    await using session = openSession(READ_ONLY);
    const turn = await session.ownerTurn();
    expireGrant();
    fixture.control.refreshScope = `${TENANT_SCOPE} ${URI_SCOPE}?access_token=${PRIVATE_VALUE}`;
    const error = String(
      await turn
        .get("docs__read_page")?.()
        .catch((reason: unknown) => reason),
    );
    expect(warn.mock.calls.filter(([line]) => line.includes("OAuth scope limit"))).toEqual([
      [`bundle-mcp: OAuth scope limit: ${WIDER_RENEWAL}`],
    ]);
    for (const privateText of [TENANT_SCOPE, URI_SCOPE, PRIVATE_VALUE]) {
      expect(String(warn.mock.calls) + error).not.toContain(privateText);
    }
  } finally {
    warn.mockRestore();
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
  'The sign-in service for MCP server "docs" granted an OAuth scope that `oauth.strictScope` does not allow. The new token was not saved. An operator can add the scope to `oauth.scope`, or limit what the service grants, and then sign in again.';

it.each<{ loss: string; oauth: ScopedMcpOAuthConfig; error: string; lose: () => void }>([
  ...[READ_ONLY, { scope: "docs.read" }].flatMap((oauth) => [
    {
      loss: "a saved refusal",
      oauth,
      error: "requires additional OAuth authorization",
      lose: loseSignIn,
    },
    {
      loss: "a revoked refresh token",
      oauth,
      error: "invalid_grant",
      lose: () => {
        expireGrant();
        fixture.revokeRefresh("fixture-saved-refresh");
      },
    },
  ]),
  { loss: "a wider renewal", oauth: READ_ONLY, error: WIDER_RENEWAL, lose: renewWider },
])(
  "returns the error of an owner's call after $loss with $oauth and offers the sign-in in a new chat",
  async ({ oauth, error, lose }) => {
    seedGrant("docs.read");
    const { serverCatalogs } = createSessionMcpCatalogStore(new Map(), Date.now).store;
    await using session = openSession(oauth, serverCatalogs);
    const turn = await session.ownerTurn();
    lose();
    await expect(turn.get("docs__read_page")?.()).rejects.toThrow(error);
    expect(await statusOf(oauth)).toBe("requires-authorization");
    expect((await readStore()).lastAuthorizationUrl).toBeUndefined();
    expect(fixture.registrations).toEqual([]);
    await using later = openSession(oauth, serverCatalogs);
    await expect((await later.ownerTurn()).get("docs__read_page")?.()).rejects.toThrow();
    expect([...(await later.ownerTurn()).keys()]).toEqual(["docs__connect"]);
  },
);

it("explains the refused scope when a new chat cannot connect", async () => {
  seedGrant("docs.read");
  const { serverCatalogs } = createSessionMcpCatalogStore(new Map(), Date.now).store;
  await using first = openSession(READ_ONLY, serverCatalogs);
  await first.ownerTurn();
  renewWider();
  await using second = openSession(READ_ONLY, serverCatalogs);
  const turn = await second.ownerTurn();
  await expect(turn.get("docs__read_page")?.()).rejects.toMatchObject({
    name: "McpOAuthScopeLimitError",
    message: WIDER_RENEWAL,
  });
  expect((await readStore()).tokens?.access_token).toBe("fixture-saved");
  expect((await readStore()).lastAuthorizationUrl).toBeUndefined();
});
