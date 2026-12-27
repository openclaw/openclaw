import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  operatorMcpOAuthIdentity,
  requesterMcpOAuthStoreKeyPrefix,
} from "../agents/mcp-oauth-identity.js";
import { McpOAuthClientConfigError } from "../agents/mcp-oauth-provider.js";
import { McpOAuthTransportError } from "../agents/mcp-oauth-transport-error.js";
import { replaceSessionEntry } from "../config/sessions/session-accessor.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.sqlite-entry.js";
import { memorySessionActorOwners } from "../config/sessions/session-actor-memory-owner.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { SecretRef } from "../config/types.secrets.js";
import { isIncognitoSessionKey } from "../routing/session-key.js";
import { sessionChanges } from "../sessions/session-row-changes.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";

const mocks = vi.hoisted(() => ({
  cancel: vi.fn(),
  complete: vi.fn(),
  readPending: vi.fn(),
  readStore: vi.fn(),
}));

// mock-isolation: settlement needs the real state store, which this file replaces.
vi.mock("../agents/mcp-oauth.js", () => ({
  cancelMcpOAuthAuthorization: mocks.cancel,
  completeOAuthCallback: mocks.complete,
}));
vi.mock("../agents/mcp-oauth-store.js", () => ({
  readMcpOAuthPendingAuthorization: mocks.readPending,
  readMcpOAuthStore: mocks.readStore,
}));

import { handleMcpOAuthCallback } from "./mcp-oauth-callback.js";
import { createRequest, createResponse } from "./server-http.test-harness.js";
import { bindSessionRowProjection } from "./session-row-projection-access.js";
import { createSessionRowProjection, type SessionRowProjection } from "./session-row-projection.js";

const SERVER_URL = "https://calendar.example.com/mcp";
const STORE_KEY = `${requesterMcpOAuthStoreKeyPrefix("calendar", SERVER_URL)}fedcba9876543210`;
const SHARED_STORE_KEY = operatorMcpOAuthIdentity("calendar", SERVER_URL).storeKey;
const AUTHORIZATION_URL =
  "https://accounts.example.com/authorize?state=state-1234567890&client_id=openclaw";
const SHARED_PENDING = {
  lastAuthorizationUrl: AUTHORIZATION_URL,
  redirectUrl: "http://127.0.0.1:18790/oauth/mcp/callback",
};
const session = { agentId: "main", sessionKey: "agent:main:owner-chat" };
const SESSION_PENDING = {
  ...SHARED_PENDING,
  authorizationSession: { ...session, state: "state-1234567890" },
};
const gatewayLog = { warn: vi.fn() };
const gateway = bindSessionRowProjection({ logGateway: gatewayLog }, () => projection);
let projection: SessionRowProjection | undefined;
const server = {
  url: SERVER_URL,
  transport: "streamable-http",
  auth: "oauth",
  oauth: { identity: "per-requester" },
} as const;

function callbackConfig(serverName = "calendar"): OpenClawConfig {
  return { mcp: { servers: { [serverName]: server } } };
}

function sharedCallbackConfig(clientSecret?: SecretRef): OpenClawConfig {
  return {
    secrets: {
      providers: {
        private_vault: { source: "file", path: "/synthetic/private-secret", mode: "singleValue" },
      },
    },
    mcp: {
      servers: {
        calendar: {
          ...(clientSecret ? { enabled: false } : {}),
          url: SERVER_URL,
          transport: "streamable-http",
          auth: "oauth",
          oauth: {
            clientId: "synthetic-client",
            issuer: "https://accounts.example.com",
            ...(clientSecret ? { clientSecret } : {}),
          },
        },
      },
    },
  };
}

async function dispatch(
  path = "/oauth/mcp/callback?code=authorization-code&state=state-1234567890",
  options?: { config?: OpenClawConfig; method?: string },
) {
  const response = createResponse();
  const warn = vi.fn();
  const handled = await handleMcpOAuthCallback(
    createRequest({ path, method: options?.method }),
    response.res,
    {
      config: options?.config ?? callbackConfig(),
      log: { warn },
      getGatewayRequestContext: () => gateway,
    },
  );
  return { handled, response, warn };
}

const disabledCallbackConfig = () =>
  sharedCallbackConfig({ source: "env", provider: "default", id: "UNUSED" });

function selectCalendarInSession(enabled = true) {
  replaceSessionEntrySync(session, {
    sessionId: "owner-chat",
    updatedAt: Date.now(),
    toolOverrides: { mcpServers: { calendar: enabled } },
  });
}

async function loadSessions() {
  const cfg = disabledCallbackConfig();
  projection = await createSessionRowProjection({ cfg, getConfig: () => cfg });
  return projection;
}

function admitAroundExchange(exchange: () => unknown) {
  mocks.complete.mockImplementation(
    async (_identity, settlement: { isAdmitted: () => boolean }) => {
      if (!settlement.isAdmitted()) {
        return "expired";
      }
      await exchange();
      return settlement.isAdmitted() ? "authorized" : "expired";
    },
  );
}

function expectPage(
  { handled, response }: Awaited<ReturnType<typeof dispatch>>,
  code = 404,
  text = "expired or was already used",
) {
  expect([handled, response.res.statusCode]).toEqual([true, code]);
  expect(response.getBody()).toContain(text);
}

beforeEach(() => {
  mocks.cancel.mockReset().mockResolvedValue(undefined);
  mocks.complete.mockReset().mockResolvedValue("authorized");
  mocks.readPending.mockReset().mockResolvedValue(STORE_KEY);
  mocks.readStore.mockReset().mockResolvedValue({ lastAuthorizationUrl: AUTHORIZATION_URL });
  gatewayLog.warn.mockReset();
});

afterEach(() => {
  projection?.dispose();
  projection = undefined;
  memorySessionActorOwners.reset();
});

it("completes the requester row selected by exact OAuth state", async () => {
  const result = await dispatch(
    "/oauth/mcp/callback?code=authorization-code&state=state-1234567890&iss=https%3A%2F%2Faccounts.example.com%2Ftenant%2F",
  );

  expectPage(result, 200, "You’re connected");
  expect(result.response.setHeader).toHaveBeenCalledWith("Cache-Control", "no-store");
  const context = mocks.readPending.mock.calls[0]?.[1];
  expect(context).toMatchObject({ admission: { databasePath: resolveOpenClawStateSqlitePath() } });
  expect(mocks.readPending.mock.calls).toEqual([["state-1234567890", context]]);
  expect(mocks.readStore.mock.calls).toEqual([[STORE_KEY, context]]);
  expect(mocks.readStore.mock.calls[0]?.[1]).toBe(context);
  expect(mocks.complete.mock.calls[0]?.[4]).toBe(context);
  expect(mocks.complete).toHaveBeenCalledWith(
    {
      storeKey: STORE_KEY,
      principal: "requester",
      serverName: "calendar",
      serverUrl: SERVER_URL,
    },
    expect.objectContaining({ kind: "http", url: SERVER_URL }),
    {
      code: "authorization-code",
      state: "state-1234567890",
      iss: "https://accounts.example.com/tenant/",
    },
    undefined,
    context,
  );
});

it("rejects ambiguous issuer parameters without consuming authorization", async () => {
  const result = await dispatch(
    "/oauth/mcp/callback?code=authorization-code&state=state-1234567890&iss=https%3A%2F%2Faccounts.example.com&iss=https%3A%2F%2Fother.example",
  );
  expectPage(result, 400, "Ask the bot to connect again.");
  expect(mocks.complete).not.toHaveBeenCalled();
});

it("rejects unknown and replayed states with the same generic page", async () => {
  mocks.readPending.mockResolvedValue(undefined);

  const unknown = await dispatch("/oauth/mcp/callback?code=authorization-code&state=unknown-state");
  const replay = await dispatch();

  for (const result of [unknown, replay]) {
    expectPage(result);
  }
  expect(mocks.readStore).not.toHaveBeenCalled();
  expect(mocks.complete).not.toHaveBeenCalled();
});

it.each(["consumed", "replaced", "renamed"])("rejects %s OAuth ownership", async (ownership) => {
  if (ownership === "consumed") {
    mocks.complete.mockResolvedValue("expired");
  } else if (ownership === "replaced") {
    mocks.readStore.mockResolvedValue({
      lastAuthorizationUrl: "https://example.com/?state=replaced",
    });
  }
  const config = callbackConfig(ownership === "renamed" ? "renamed" : "calendar");
  expectPage(await dispatch(undefined, { config }));
  if (ownership !== "consumed") {
    expect(mocks.complete).not.toHaveBeenCalled();
  }
});

it.each(["provider", "exchange"])("does not expose %s failures", async (source) => {
  const provider = source === "provider";
  if (!provider) {
    mocks.complete.mockRejectedValue(new Error("invalid_grant for secret-code"));
  }
  const query = provider ? "error=access_denied&error_description=nope" : "code=wrong-code";
  const result = await dispatch(`/oauth/mcp/callback?${query}&state=state-1234567890`);
  expectPage(result, 400, "Ask the bot to connect again.");
  if (provider) {
    expect(result.response.getBody()).not.toContain("nope");
    expect(mocks.complete).not.toHaveBeenCalled();
  } else {
    expect(result.response.getBody()).not.toMatch(/invalid_grant|wrong-code/);
    expect(result.warn).toHaveBeenCalledOnce();
  }
});

it("shows fixed HTTPS recovery when a shared callback's discovery was downgraded", async () => {
  mocks.readPending.mockResolvedValue(SHARED_STORE_KEY);
  mocks.readStore.mockResolvedValue(SHARED_PENDING);
  mocks.complete.mockRejectedValue(
    new McpOAuthTransportError(
      "redirected from https://private.example/discovery to http://private.example (SYNTHETIC_DETAIL)",
      false,
      { reason: "insecure-redirect" },
    ),
  );

  const result = await dispatch(undefined, { config: sharedCallbackConfig() });

  expectPage(result, 400, "redirected from HTTPS to HTTP");
  expect(result.response.getBody()).toContain(
    "Ask the provider administrator to restore HTTPS, then ask the bot to connect again.",
  );
  expect(result.response.getBody()).not.toMatch(
    /private\.example|SYNTHETIC_DETAIL|authorization-code|state-1234567890|calendar|synthetic-client/,
  );
  expect(result.warn).toHaveBeenCalledOnce();
});

it("shows fixed certificate recovery for a validated shared callback", async () => {
  mocks.readPending.mockResolvedValue(SHARED_STORE_KEY);
  mocks.readStore.mockResolvedValue(SHARED_PENDING);
  mocks.complete.mockRejectedValue(
    new McpOAuthTransportError(
      "certificate failure at https://private.example/token (SYNTHETIC_CERT_CODE)",
      false,
      { reason: "tls-certificate" },
    ),
  );

  const result = await dispatch(undefined, { config: sharedCallbackConfig() });

  expectPage(result, 400, "couldn’t verify the sign-in provider’s security certificate");
  expect(result.response.getBody()).toContain("NODE_EXTRA_CA_CERTS");
  expect(result.response.getBody()).not.toMatch(
    /private\.example|SYNTHETIC_CERT_CODE|authorization-code|calendar|synthetic-client/,
  );
  expect(result.warn).toHaveBeenCalledOnce();
});

it.each([undefined, { ...session, state: "an-earlier-attempt" }])(
  "refuses a disabled server's callback without this attempt's session: %j",
  async (authorizationSession) => {
    selectCalendarInSession();
    await loadSessions();
    mocks.readPending.mockResolvedValue(SHARED_STORE_KEY);
    mocks.readStore.mockResolvedValue({ ...SHARED_PENDING, authorizationSession });
    const exchange = vi.fn();
    admitAroundExchange(exchange);

    expectPage(await dispatch(undefined, { config: disabledCallbackConfig() }));
    expect(mocks.complete).toHaveBeenCalledOnce();
    expect(exchange).not.toHaveBeenCalled();
  },
);

it.each(["agent:main:owner-chat", "agent:main:dashboard:incognito-owner-chat"])(
  "follows the Gateway's session while the code is exchanged: %s",
  async (sessionKey) => {
    const chat = { agentId: "main", sessionKey };
    const incognito = isIncognitoSessionKey(sessionKey);
    const select = (calendar: boolean) =>
      (incognito ? replaceSessionEntry : replaceSessionEntrySync)(chat, {
        sessionId: "owner-chat",
        updatedAt: Date.now(),
        ...(incognito ? { incognito } : {}),
        toolOverrides: { mcpServers: { calendar } },
      });
    mocks.readPending.mockResolvedValue(SHARED_STORE_KEY);
    mocks.readStore.mockResolvedValue({
      ...SHARED_PENDING,
      authorizationSession: { ...chat, state: "state-1234567890" },
    });
    const config = disabledCallbackConfig();
    await select(true);
    await loadSessions();
    const exchange = vi.fn();

    admitAroundExchange(exchange);
    expectPage(await dispatch(undefined, { config }), 200, "You’re connected");

    admitAroundExchange(() => select(false));
    expectPage(await dispatch(undefined, { config }));

    admitAroundExchange(exchange);
    expectPage(await dispatch(undefined, { config }));
    expect(exchange).toHaveBeenCalledOnce();
  },
);

it("asks the Gateway's session owner instead of the session database", async () => {
  mocks.readPending.mockResolvedValue(SHARED_STORE_KEY);
  mocks.readStore.mockResolvedValue(SESSION_PENDING);
  admitAroundExchange(() => {});
  selectCalendarInSession();
  const sessions = await loadSessions();
  const target = sessions.sharingTarget({ agentId: session.agentId, key: session.sessionKey });
  vi.spyOn(sessions, "sharingTarget").mockReturnValue(
    target && { ...target, entry: { ...target.entry, toolOverrides: undefined } },
  );

  expectPage(await dispatch(undefined, { config: disabledCallbackConfig() }));
  expect(mocks.complete).toHaveBeenCalledOnce();
});

it("keeps a session's link usable until its Gateway has loaded the session", async () => {
  mocks.readPending.mockResolvedValue(SHARED_STORE_KEY);
  mocks.readStore.mockResolvedValue(SESSION_PENDING);
  admitAroundExchange(() => {});
  selectCalendarInSession();
  const config = disabledCallbackConfig();
  const refused = "/oauth/mcp/callback?error=access_denied&state=state-1234567890";

  for (const path of [undefined, refused]) {
    expectPage(await dispatch(path, { config }), 503, "still loading");
  }
  const sessions = await loadSessions();
  const preparation = vi
    .spyOn(sessions, "withPreparedExactRows")
    .mockRejectedValue(new Error("Sessions are still loading; retry shortly"));
  expectPage(await dispatch(undefined, { config }), 503, "still loading");
  expect(gatewayLog.warn).toHaveBeenCalledOnce();
  expect(mocks.complete).not.toHaveBeenCalled();
  expect(mocks.cancel).not.toHaveBeenCalled();

  preparation.mockRestore();
  const query = { agentId: session.agentId, key: session.sessionKey };
  sessionChanges.emit({ ...session, factsInvalidated: true });
  expect(sessions.sharingTarget(query)).toBeNull();
  expectPage(await dispatch(undefined, { config }), 200, "You’re connected");
});

it("uses up a link whose session was deleted", async () => {
  mocks.readPending.mockResolvedValue(SHARED_STORE_KEY);
  mocks.readStore.mockResolvedValue({
    ...SHARED_PENDING,
    authorizationSession: {
      agentId: "main",
      sessionKey: "agent:main:deleted-chat",
      state: "state-1234567890",
    },
  });
  const exchange = vi.fn();
  admitAroundExchange(exchange);
  selectCalendarInSession();
  await loadSessions();

  expectPage(await dispatch(undefined, { config: disabledCallbackConfig() }));
  expect(mocks.complete).toHaveBeenCalledOnce();
  expect(exchange).not.toHaveBeenCalled();
});

it.each([
  { callback: "a provider error", query: "error=access_denied" },
  { callback: "no code", query: "" },
  {
    callback: "two issuers",
    query: "code=authorization-code&iss=https://a.test&iss=https://b.test",
  },
])("retires a refused shared attempt when its callback carries $callback", async ({ query }) => {
  const path = `/oauth/mcp/callback?${query}&state=state-1234567890`;
  mocks.readPending.mockResolvedValue(SHARED_STORE_KEY);
  mocks.readStore.mockResolvedValue(SESSION_PENDING);
  selectCalendarInSession();
  await loadSessions();

  expectPage(await dispatch(path, { config: disabledCallbackConfig() }), 400, "didn’t complete");
  expect(mocks.cancel).not.toHaveBeenCalled();

  selectCalendarInSession(false);
  expectPage(await dispatch(path, { config: disabledCallbackConfig() }));
  expect(mocks.cancel).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ storeKey: SHARED_STORE_KEY }),
    "state-1234567890",
  );
  expect(mocks.complete).not.toHaveBeenCalled();
});

it("asks for the app secret when a session's server cannot read it, before using the code", async () => {
  mocks.readPending.mockResolvedValue(SHARED_STORE_KEY);
  selectCalendarInSession();
  await loadSessions();
  mocks.readStore.mockResolvedValue(SESSION_PENDING);
  const exchange = vi.fn();
  mocks.complete.mockImplementation(
    async (_identity, settlement: { resolveConfig: () => Promise<unknown> }) => {
      await settlement.resolveConfig();
      exchange();
      return "authorized";
    },
  );
  const config = sharedCallbackConfig({
    source: "file",
    provider: "private_vault",
    id: "value",
  });

  const result = await dispatch(undefined, { config });

  expectPage(result, 400, "Ask the Gateway administrator to restore the OAuth app secret");
  expect(result.response.getBody()).toContain("ask the bot to connect again");
  expect(result.response.getBody()).not.toMatch(
    /private_vault|private-secret|clientSecret|authorization-code|state-1234567890|calendar|synthetic-client/,
  );
  expect(mocks.complete).toHaveBeenCalledOnce();
  expect(exchange).not.toHaveBeenCalled();
  expect(result.warn).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining("SecretRef is unresolved (file:private_vault:value)"),
  );
});

it("keeps other client configuration failures generic", async () => {
  mocks.readPending.mockResolvedValue(SHARED_STORE_KEY);
  mocks.readStore.mockResolvedValue(SHARED_PENDING);
  mocks.complete.mockRejectedValue(
    new McpOAuthClientConfigError("The discovered issuer does not match for private.example"),
  );

  const result = await dispatch(undefined, { config: sharedCallbackConfig() });

  expectPage(result, 400, "Sign-in didn’t complete");
  expect(result.response.getBody()).not.toMatch(/app secret|issuer|private\.example/);
});

it.each(["tls-certificate", "insecure-redirect"] as const)(
  "keeps %s failures generic for requester callbacks",
  async (reason) => {
    mocks.complete.mockRejectedValue(
      new McpOAuthTransportError("sensitive certificate details", false, { reason }),
    );

    const result = await dispatch();

    expectPage(result, 400, "Ask the bot to connect again.");
    expect(result.response.getBody()).not.toMatch(/certificate|sensitive|HTTPS/i);
  },
);

it("leaves other methods and paths unclaimed", async () => {
  const wrongMethod = await dispatch(undefined, { method: "POST" });
  const wrongPath = await dispatch("/oauth/other?code=authorization-code&state=state-1234567890");

  expect([wrongMethod, wrongPath]).toMatchObject([{ handled: false }, { handled: false }]);
  expect(mocks.readPending).not.toHaveBeenCalled();
});

it("bounds the callback query before reading durable state", async () => {
  const result = await dispatch(
    `/oauth/mcp/callback?code=${"x".repeat(8 * 1024)}&state=state-1234567890`,
  );

  expectPage(result, 400, "Ask the bot to connect again.");
  expect(mocks.readPending).not.toHaveBeenCalled();
  expect(mocks.readStore).not.toHaveBeenCalled();
  expect(mocks.complete).not.toHaveBeenCalled();
});
