import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { dirname, join } from "node:path";
import { text as readBody } from "node:stream/consumers";
import { Command } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  closeHttpServer,
  listenLoopback,
} from "../../test/helpers/gateway-integration-fixtures.js";
import { createDeferred } from "../../test/helpers/promise.js";
import { TEST_TLS_CERT_PEM, TEST_TLS_KEY_PEM } from "../../test/helpers/tls-fixture.js";
import { resolveMcpConnectSurface } from "../agents/agent-bundle-mcp-operator-connect.js";
import { createSessionMcpRuntime } from "../agents/agent-bundle-mcp-runtime.js";
import { buildCodexUserMcpServersThreadConfigPatchForRuntime } from "../agents/cli-runner/bundle-mcp-codex.js";
import { readMcpConnectAction } from "../agents/mcp-connect-action.js";
import {
  operatorMcpOAuthIdentity,
  requesterMcpOAuthIdentity,
} from "../agents/mcp-oauth-identity.js";
import {
  completeOperatorMcpOAuthLink,
  startOperatorMcpOAuthLink,
} from "../agents/mcp-oauth-link.js";
import { readMcpOAuthPendingAuthorization, readMcpOAuthStore } from "../agents/mcp-oauth-store.js";
import { readMcpOAuthCredentialsStatus, resolveMcpOAuthAccessToken } from "../agents/mcp-oauth.js";
import { seedMcpOAuthStoreForTest } from "../agents/mcp-oauth.test-support.js";
import { resetMcpStartupBackoff } from "../agents/mcp-startup-backoff.js";
import * as inProcessGateway from "../agents/tools/in-process-gateway.js";
import { createOpenClawDelegateToolsForRun } from "../agents/tools/openclaw-delegate-tool.js";
import { readConfigFileSnapshot } from "../config/config.js";
import { withTempHome } from "../config/home-env.test-harness.js";
import { resolveConfigPath } from "../config/paths.js";
import {
  clearRuntimeConfigSnapshot,
  getRuntimeConfigSnapshot,
  hashRuntimeConfigValue,
  setRuntimeConfigAppliedHash,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.sqlite-entry.js";
import type { McpServerConfig } from "../config/types.mcp.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import * as gatewayCall from "../gateway/call.js";
import { withLocalGatewayRequestScope } from "../gateway/local-request-context.js";
import { handleMcpOAuthCallback } from "../gateway/mcp-oauth-callback.js";
import { createMcpOAuthSessionOverrides } from "../gateway/mcp-oauth-live-readers.js";
import { createRequest, createResponse } from "../gateway/server-http.test-harness.js";
import { bindSessionRowProjection } from "../gateway/session-row-projection-access.js";
import { createSessionRowProjection } from "../gateway/session-row-projection.js";
import { formatErrorMessage } from "../infra/errors.js";
import * as gatewayLock from "../infra/gateway-lock.js";
import { captureGatewayStateOwner } from "../infra/gateway-state-owner.js";
import { defaultRuntime } from "../runtime.js";
import { prepareSecretsRuntimeSnapshot } from "../secrets/runtime.js";
import { withSecureTestNodeCommand } from "../secrets/test-node-command.test-support.js";
import { withOpenClawStateDatabaseReadOnly } from "../state/openclaw-state-db-readonly.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
} from "../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { withEnvAsync } from "../test-utils/env.js";
import { getFreePort } from "../test-utils/ports.js";
import { registerMcpCli } from "./mcp-cli.js";

function createCli() {
  const program = new Command().exitOverride();
  registerMcpCli(program);
  const run = (...args: string[]) => program.parseAsync(["mcp", ...args], { from: "user" });
  return { run, set: (server: object) => run("set", "fixture", JSON.stringify(server)) };
}

function sendJson(response: ServerResponse, body: unknown, status = 200): void {
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(JSON.stringify(body));
}
const oauthTokens = (access_token: string, refresh_token?: string) => ({
  access_token,
  refresh_token,
  token_type: "Bearer",
  expires_in: 3600,
  issuer: "https://auth.example.test",
});
const oauthServer = (url: string, oauth?: object) => ({
  url,
  transport: "streamable-http",
  auth: "oauth",
  ...(oauth ? { oauth } : {}),
});

const clientId = "registered-app";
const clientSecret = "fixture-client-secret";
const secretRef = {
  source: "env",
  provider: "default",
  id: "OPENCLAW_FIXTURE_MCP_SECRET",
} as const;

const chatSession = { agentId: "main", sessionKey: "agent:main:owner-chat" };

function selectInSession(enabled: boolean | undefined, session = chatSession): void {
  replaceSessionEntrySync(session, {
    sessionId: "owner-chat",
    updatedAt: Date.now(),
    ...(enabled === undefined ? {} : { toolOverrides: { mcpServers: { fixture: enabled } } }),
  });
}

async function loadSessions(cfg: OpenClawConfig) {
  const projection = await createSessionRowProjection({
    cfg,
    getConfig: () => getRuntimeConfigSnapshot() ?? cfg,
  });
  const context = bindSessionRowProjection({ logGateway: { warn: vi.fn() } }, () => projection);
  return { getContext: () => context, [Symbol.dispose]: () => projection.dispose() };
}

async function finishInBrowser(callback: URL, config: OpenClawConfig) {
  using sessions = await loadSessions(config);
  const response = createResponse();
  await handleMcpOAuthCallback(
    createRequest({ path: callback.pathname + callback.search }),
    response.res,
    { config, log: { warn: vi.fn() }, getGatewayRequestContext: sessions.getContext },
  );
  return { status: response.res.statusCode, body: response.getBody() };
}

const EXPIRED_PAGE = {
  status: 404,
  body: expect.stringContaining("expired or was already used"),
};

async function finishIn(
  path: "browser" | "chat",
  callback: URL,
  connection: Omit<Parameters<typeof completeOperatorMcpOAuthLink>[0], "callbackUrl">,
) {
  if (path === "browser") {
    return await finishInBrowser(callback, connection.cfg);
  }
  return await withLocalGatewayRequestScope(
    { deps: {}, getRuntimeConfig: () => getRuntimeConfigSnapshot() ?? connection.cfg },
    (context) =>
      completeOperatorMcpOAuthLink({
        ...connection,
        callbackUrl: callback.href,
        sessionOverrides: createMcpOAuthSessionOverrides(() => context),
      }),
  );
}

const finishPaths = [
  { path: "browser", expired: EXPIRED_PAGE, connected: expect.objectContaining({ status: 200 }) },
  { path: "chat", expired: "expired", connected: "authorized" },
] as const;

async function approve(params: Parameters<typeof startOperatorMcpOAuthLink>[0]): Promise<URL> {
  const link = await startOperatorMcpOAuthLink(params);
  if (link.status !== "redirect") {
    throw new Error("Expected a sign-in link");
  }
  const response = await fetch(link.authorizationUrl, { redirect: "manual" });
  return new URL(response.headers.get("location") ?? expect.fail("Missing callback"));
}

async function startOAuthFixture({
  rejectRegistration = false,
  registered = false,
  selfSigned = false,
  endpoints,
  metadataRedirect,
  resourceMetadata = true,
  onTokenRequest,
}: {
  rejectRegistration?: boolean;
  registered?: boolean;
  selfSigned?: boolean;
  endpoints?: string;
  metadataRedirect?: { path: string; location: string };
  resourceMetadata?: boolean;
  onTokenRequest?: () => void;
} = {}) {
  let issuer = "";
  const requests: string[] = [];
  const tokenRequests: string[] = [];
  let codeChallenge: string | undefined;
  let tokenRedirectUri: string | undefined;
  let tokenVerifier: string | undefined;
  const mcpRequests: Array<Pick<IncomingMessage, "headers"> & { body: string }> = [];
  const handleRequest = async (request: IncomingMessage, response: ServerResponse) => {
    const url = new URL(request.url ?? "/", issuer);
    requests.push(url.pathname);
    const reply = (body: unknown, status = 200) => sendJson(response, body, status);
    if (metadataRedirect && url.pathname.startsWith(metadataRedirect.path)) {
      return response.writeHead(302, { Location: metadataRedirect.location }).end();
    }
    if (resourceMetadata && url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
      return reply({ resource: `${issuer}/mcp`, authorization_servers: [issuer] });
    }
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      return reply({
        issuer,
        authorization_endpoint: `${endpoints ?? issuer}/authorize`,
        token_endpoint: `${endpoints ?? issuer}/token`,
        registration_endpoint: `${issuer}/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        token_endpoint_auth_methods_supported: [registered ? "client_secret_basic" : "none"],
        code_challenge_methods_supported: ["S256"],
        authorization_response_iss_parameter_supported: true,
      });
    }
    if (url.pathname === "/register" && request.method === "POST") {
      if (rejectRegistration || registered) {
        return reply(
          { error: "invalid_client_metadata", error_description: "private detail" },
          400,
        );
      }
      const metadata = JSON.parse(await readBody(request)) as { redirect_uris?: string[] };
      const redirectUris = metadata.redirect_uris?.map((value) => {
        const redirect = new URL(value);
        redirect.port = "";
        return redirect.href;
      });
      return reply({ ...metadata, redirect_uris: redirectUris, client_id: "fixture-client" }, 201);
    }
    if (url.pathname === "/authorize") {
      if (registered && url.searchParams.get("client_id") !== clientId) {
        return reply({ error: "invalid_client" }, 400);
      }
      const redirectUri = url.searchParams.get("redirect_uri");
      const state = url.searchParams.get("state");
      codeChallenge = url.searchParams.get("code_challenge") ?? undefined;
      if (!redirectUri || !state || !codeChallenge) {
        return reply({ error: "invalid_request" }, 400);
      }
      const callback = new URL(redirectUri);
      callback.searchParams.set("code", "fixture-code");
      callback.searchParams.set("state", state);
      callback.searchParams.set("iss", issuer);
      return response.writeHead(302, { Location: callback.toString() }).end();
    }
    if (url.pathname === "/token" && request.method === "POST") {
      tokenRequests.push(request.headers.authorization ?? "");
      onTokenRequest?.();
      const basic = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
      if (registered && request.headers.authorization !== `Basic ${basic}`) {
        return reply({ error: "invalid_client" }, 401);
      }
      const form = new URLSearchParams(await readBody(request));
      if (form.get("grant_type") === "refresh_token") {
        if (form.get("refresh_token") !== "fixture-refresh-token") {
          return reply({ error: "invalid_grant" }, 400);
        }
        return reply(oauthTokens("fixture-refreshed-access-token"));
      }
      tokenRedirectUri = form.get("redirect_uri") ?? undefined;
      tokenVerifier = form.get("code_verifier") ?? undefined;
      const challenge = tokenVerifier
        ? createHash("sha256").update(tokenVerifier).digest("base64url")
        : undefined;
      if (form.get("code") !== "fixture-code" || challenge !== codeChallenge) {
        return reply({ error: "invalid_grant" }, 400);
      }
      return reply(oauthTokens("fixture-access-token", "fixture-refresh-token"));
    }
    if (url.pathname === "/mcp" && request.method === "POST") {
      const body = await readBody(request);
      mcpRequests.push({ headers: request.headers, body });
      if (request.headers["content-length"] === undefined) {
        return response
          .writeHead(411, { "Content-Type": "text/plain" })
          .end("Content-Length required");
      }
      if (request.headers.authorization !== "Bearer fixture-refreshed-access-token") {
        return response
          .writeHead(401, {
            "Content-Type": "text/plain",
            "WWW-Authenticate": 'Bearer scope="docs.read"',
          })
          .end("expired token");
      }
      const message = JSON.parse(body) as { id?: number; method?: string };
      const rpc = (result: unknown) => reply({ jsonrpc: "2.0", id: message.id, result });
      if (message.method === "initialize") {
        return rpc({
          protocolVersion: "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "fixture", version: "1.0.0" },
        });
      }
      if (message.method === "notifications/initialized") {
        return response.writeHead(202, { "Content-Length": "0" }).end();
      }
      if (message.method === "tools/list") {
        return rpc({ tools: [{ name: "read_page", inputSchema: { type: "object" } }] });
      }
      if (message.method === "tools/call") {
        return rpc({ content: [{ type: "text", text: "Private page" }] });
      }
    }
    response.writeHead(404).end();
  };
  const listener = (request: IncomingMessage, response: ServerResponse) => {
    void handleRequest(request, response).catch((error: unknown) => {
      response.destroy(error instanceof Error ? error : new Error("OAuth fixture failed"));
    });
  };
  const server = selfSigned
    ? createHttpsServer({ key: TEST_TLS_KEY_PEM, cert: TEST_TLS_CERT_PEM }, listener)
    : createServer(listener);
  issuer = await listenLoopback(server, selfSigned ? "https" : "http");
  let closed: Promise<void> | undefined;
  const close = async () => await (closed ??= closeHttpServer(server));
  return {
    issuer,
    requests,
    tokenRequests,
    close,
    exchange: () => ({ tokenRedirectUri, tokenVerifier }),
    mcpRequests: () => mcpRequests,
  };
}

afterEach(async () => {
  await closeOpenClawStateDatabaseAsync();
  closeOpenClawStateDatabaseForTest();
  vi.restoreAllMocks();
});

it("keeps per-requester list, status, and doctor probes read only", async () => {
  await withTempHome(`openclaw-mcp-read-only-${randomUUID()}-`, async () => {
    const logs: string[] = [];
    const json: unknown[] = [];
    vi.spyOn(defaultRuntime, "log").mockImplementation((line) => logs.push(String(line)));
    vi.spyOn(defaultRuntime, "writeJson").mockImplementation((value) => json.push(value));
    const exit = vi.spyOn(defaultRuntime, "exit").mockImplementation(() => undefined);
    const { run, set } = createCli();
    await set(oauthServer("https://mcp.example.com/rpc", { identity: "per-requester" }));
    logs.length = 0;

    await run("list");
    expect(logs).toContain("- fixture (0 connected principals)");
    logs.length = 0;
    await run("status", "--json");
    expect(json.at(-1)).toMatchObject({
      servers: [{ name: "fixture", connectedPrincipals: 0 }],
    });
    json.length = 0;
    await expect(run("doctor", "--probe", "--json")).rejects.toMatchObject({ code: 1 });
    expect(exit).not.toHaveBeenCalled();
    expect(captureGatewayStateOwner(resolveOpenClawStateSqlitePath())).toBeUndefined();
    expect(json.at(-1)).toMatchObject({ servers: [{ name: "fixture" }] });
    withOpenClawStateDatabaseReadOnly(({ db }) => {
      expect(db.prepare("SELECT count(*) AS count FROM mcp_oauth_stores").get()).toEqual({
        count: 0,
      });
      expect(
        db
          .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = ?")
          .get("mcp_oauth_pending_authorizations"),
      ).toBeUndefined();
    });
  });
});

it("clears requester credentials when the same URL changes to shared OAuth", async () => {
  await withTempHome(`openclaw-mcp-identity-flip-${randomUUID()}-`, async () => {
    const serverUrl = "https://mcp.example.com/rpc";
    const { set } = createCli();
    await set(oauthServer(serverUrl, { identity: "per-requester" }));
    const operator = operatorMcpOAuthIdentity("fixture", serverUrl);
    const requester = requesterMcpOAuthIdentity("fixture", serverUrl, {
      requesterSenderId: "alice",
      messageChannel: "telegram",
    });
    for (const identity of [operator, requester]) {
      seedMcpOAuthStoreForTest(
        identity.storeKey,
        {
          tokens: {
            access_token: identity.principal,
            token_type: "Bearer",
            issuer: "https://auth.example.test",
          },
        },
        identity === requester ? "requester-state" : undefined,
      );
    }

    await set(oauthServer(serverUrl));

    await expect(readMcpOAuthCredentialsStatus(requester)).resolves.toEqual({
      state: "unauthenticated",
    });
    await expect(readMcpOAuthCredentialsStatus(operator)).resolves.toEqual({ state: "authorized" });
    expect(await readMcpOAuthPendingAuthorization("requester-state")).toBeUndefined();
  });
});

it("routes login and logout through a live Gateway owner and prints its sign-in link", async () => {
  await withTempHome(`openclaw-mcp-online-${randomUUID()}-`, async () => {
    const owner = {
      pid: process.pid,
      ownerId: "fixture-gateway-owner",
      createdAt: new Date(0).toISOString(),
      port: 18789,
      configPath: process.env.OPENCLAW_CONFIG_PATH ?? "",
    };
    vi.spyOn(gatewayLock, "readActiveGatewayLockIdentity").mockResolvedValue(owner);
    vi.spyOn(gatewayLock, "readLockPayloadSync").mockReturnValue(owner);
    const request = vi
      .spyOn(gatewayCall, "callGateway")
      .mockResolvedValueOnce({
        status: "redirect",
        serverName: "fixture",
        authorizationUrl: "https://accounts.example.com/authorize?state=fixture-state",
        redirectUrl: "http://127.0.0.1:18789/oauth/mcp/callback",
        usesPublicOrigin: false,
      })
      .mockResolvedValueOnce({ status: "authorized", serverName: "fixture" })
      .mockResolvedValueOnce({ serverName: "fixture" });
    const log = vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
    const { run } = createCli();
    await run("login", "fixture");
    expect(request).toHaveBeenLastCalledWith(
      expect.objectContaining({
        method: "mcp.authLogin",
        params: { serverName: "fixture" },
        localPortOverride: owner.port,
      }),
    );
    expect(log).toHaveBeenCalledWith("https://accounts.example.com/authorize?state=fixture-state");
    expect(log).toHaveBeenCalledWith(expect.stringContaining("--callback-url <url>"));
    const error = vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
    for (const blank of ["", " "]) {
      await expect(run("login", "fixture", "--callback-url", blank)).rejects.toMatchObject({
        code: 1,
      });
      expect(error).toHaveBeenLastCalledWith(expect.stringContaining("--callback-url is empty"));
    }
    expect(request).toHaveBeenCalledOnce();
    const callbackUrl =
      "http://127.0.0.1:18789/oauth/mcp/callback?code=fixture&state=fixture-state";
    await run("login", "fixture", "--callback-url", callbackUrl);
    expect(request).toHaveBeenLastCalledWith(
      expect.objectContaining({
        method: "mcp.authLogin",
        params: { serverName: "fixture", callbackUrl },
      }),
    );
    await run("logout", "fixture");
    expect(request).toHaveBeenLastCalledWith(
      expect.objectContaining({
        method: "mcp.authLogout",
        params: { serverName: "fixture" },
      }),
    );
    expect(log).toHaveBeenCalledWith('MCP OAuth credentials cleared for "fixture".');
  });
});

it.each([undefined, "1"])(
  "reports only safe registration details before offering a sign-in URL (debug=%s)",
  async (debug) => {
    await withTempHome("openclaw-mcp-registration-", async () => {
      const fixture = await startOAuthFixture({ rejectRegistration: true });
      try {
        const { run, set } = createCli();
        await set(oauthServer(`${fixture.issuer}/mcp`));
        const log = vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
        const error = vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
        await withEnvAsync({ OPENCLAW_DEBUG: debug }, async () => {
          await expect(run("login", "fixture")).rejects.toMatchObject({ code: 1 });
        });
        expect(error).toHaveBeenCalledExactlyOnceWith(
          "The service declined OpenClaw's registration (HTTP 400, invalid_client_metadata). There is no sign-in link to open yet. Ask the provider which app registration settings OpenClaw needs.",
        );
        expect(log).not.toHaveBeenCalled();
      } finally {
        await fixture.close();
      }
    });
  },
);

it("signs in and refreshes a protected MCP tool only in the session that enabled it", async () => {
  await withTempHome("openclaw-mcp-session-login-", async (workspaceDir) => {
    const fixture = await startOAuthFixture({ registered: true });
    const server = {
      enabled: false,
      url: fixture.issuer + "/mcp",
      transport: "streamable-http",
      auth: "oauth",
      oauth: { issuer: fixture.issuer, clientId, clientSecret: secretRef },
    } as const;
    const cfg: OpenClawConfig = {
      mcp: {
        servers: {
          fixture: server,
          dormant: {
            ...server,
            oauth: {
              ...server.oauth,
              clientSecret: { ...secretRef, id: "OPENCLAW_TEST_UNUSED_MCP_SECRET" },
            },
          },
        },
      },
    };
    const { run, set } = createCli();
    await set(server);
    const toolOverrides = { mcpServers: { fixture: true } };
    const runtime = createSessionMcpRuntime({
      cfg,
      workspaceDir,
      sessionId: "selected",
      sessionKey: chatSession.sessionKey,
      toolOverrides,
    });
    selectInSession(true);
    const other = createSessionMcpRuntime({ cfg, workspaceDir, sessionId: "unselected" });
    try {
      vi.stubEnv(secretRef.id, clientSecret);
      const owner = { cfg, senderIsOwner: true, chatType: "direct" };
      const unselected = await resolveMcpConnectSurface(other, await other.getCatalog(), owner);
      expect(unselected.createExecute("fixture")).toBeUndefined();
      const selected = await resolveMcpConnectSurface(
        runtime,
        await runtime.getCatalog(),
        { ...owner, toolOverrides },
        chatSession.agentId,
      );
      const connect =
        selected.createExecute("fixture") ?? expect.fail("Missing owner sign-in tool");
      const link =
        readMcpConnectAction(await connect("sign-in", {})) ?? expect.fail("Missing sign-in button");
      const consent = await fetch(link.authorizationUrl, { redirect: "manual" });
      const callback = new URL(consent.headers.get("location")!);
      expect(await finishInBrowser(callback, cfg)).toMatchObject({ status: 200 });

      expect((await other.getCatalog()).tools).toEqual([]);
      expect((await runtime.getCatalog()).tools).toMatchObject([
        { serverName: "fixture", toolName: "read_page" },
      ]);
      await expect(runtime.callTool("fixture", "read_page", {})).resolves.toMatchObject({
        content: [{ type: "text", text: "Private page" }],
      });
      expect(cfg.mcp?.servers?.fixture).toMatchObject({
        enabled: false,
        oauth: { clientSecret: secretRef },
      });

      const identity = {
        ...operatorMcpOAuthIdentity("fixture", server.url),
        oauth: server.oauth,
      };
      await expect(readMcpOAuthCredentialsStatus(identity)).resolves.toMatchObject({
        state: "authorized",
      });
      await run("logout", "fixture");
      await expect(readMcpOAuthCredentialsStatus(identity)).resolves.toMatchObject({
        state: "unauthenticated",
      });
    } finally {
      vi.unstubAllEnvs();
      await Promise.all([runtime.dispose(), other.dispose()]);
      await fixture.close();
    }
  });
});

it("asks for a new sign-in when the client ID changes while consent is pending", async () => {
  await withTempHome("openclaw-mcp-pending-client-", async () => {
    const fixture = await startOAuthFixture();
    const { issuer } = fixture;
    const client = { clientId, issuer, redirectUrl: `${issuer}/occupied` };
    const url = `${issuer}/mcp`;
    const { storeKey } = operatorMcpOAuthIdentity("fixture", url);
    const log = vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
    const writeJson = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
    const { run, set } = createCli();
    const status = async () => {
      await run("status", "--json");
      return writeJson.mock.lastCall?.[0];
    };
    const reported = (state: string) => ({
      servers: [{ name: "fixture", authStatus: { state, hasTokens: false } }],
    });
    const consentFor = (id: string) =>
      expect.stringMatching(new RegExp(`^${issuer}/authorize\\?.*client_id=${id}(?:&|$)`));
    try {
      await set(oauthServer(url, client));
      await run("login", "fixture");
      expect(log).toHaveBeenCalledWith(consentFor(clientId));
      expect(await status()).toMatchObject(reported("pending-authorization"));
      const pending = await readMcpOAuthStore(storeKey);

      await set(oauthServer(url, { ...client, clientId: "replacement-app" }));
      seedMcpOAuthStoreForTest(storeKey, pending);
      expect(await status()).toMatchObject(reported("requires-authorization"));

      await run("login", "fixture");
      expect(log).toHaveBeenCalledWith(consentFor("replacement-app"));
      expect(await status()).toMatchObject(reported("pending-authorization"));
    } finally {
      await fixture.close();
    }
  });
});

it.each([
  { server: "enabled in one session", enabled: false, pasted: false },
  { server: "enabled in one session, pasted in chat", enabled: false, pasted: true },
  { server: "enabled for everyone, after a restart", enabled: true, pasted: false },
])(
  "asks for the app secret on the callback page and completes a new link once it is back: $server",
  async ({ enabled, pasted }) => {
    await withTempHome("openclaw-mcp-callback-secret-", async () => {
      const fixture = await startOAuthFixture({ registered: true });
      const { issuer, tokenRequests } = fixture;
      const server = {
        enabled,
        url: `${issuer}/mcp`,
        transport: "streamable-http",
        auth: "oauth",
        oauth: { clientId, issuer, clientSecret: secretRef },
      } as const;
      const load = async (secret: string | undefined) => {
        vi.stubEnv(secretRef.id, secret);
        const snapshot = await prepareSecretsRuntimeSnapshot({
          config: { mcp: { servers: { fixture: server } } },
          includeAuthStoreRefs: false,
          allowUnavailableSecretOwners: true,
        });
        return snapshot.config;
      };
      const connection = (cfg: OpenClawConfig) => ({
        cfg,
        serverName: "fixture",
        serverEnabled: true,
        session: chatSession,
      });
      const identity = {
        ...operatorMcpOAuthIdentity("fixture", server.url),
        oauth: server.oauth,
      };
      selectInSession(true);
      try {
        const callback = await approve(connection(await load(clientSecret)));
        const saved = {
          ...oauthTokens("fixture-saved-access-token", "fixture-saved-refresh-token"),
          issuer,
        };
        seedMcpOAuthStoreForTest(identity.storeKey, {
          ...(await readMcpOAuthStore(identity.storeKey)),
          tokens: saved,
        });
        const unavailable = await load(undefined);
        if (pasted) {
          const refused = finishIn("chat", callback, connection(unavailable));
          await expect(refused).rejects.toThrow(missingSecret);
          await expect(refused).rejects.toThrow("A running Gateway reads it after a restart.");
        } else {
          expect(await finishInBrowser(callback, unavailable)).toEqual({
            status: 400,
            body: expect.stringContaining("restore the OAuth app secret"),
          });
        }
        expect(tokenRequests).toEqual([]);
        const settled = await readMcpOAuthStore(identity.storeKey);
        expect(settled.tokens).toEqual(saved);
        expect([settled.lastAuthorizationUrl, settled.codeVerifier]).toEqual([
          undefined,
          undefined,
        ]);
        seedMcpOAuthStoreForTest(identity.storeKey, { ...settled, tokens: undefined });
        await expect(readMcpOAuthCredentialsStatus(identity)).resolves.toMatchObject({
          state: "unauthenticated",
        });

        const restored = await load(clientSecret);
        const next = await approve(connection(restored));
        expect(next.searchParams.get("state")).not.toBe(callback.searchParams.get("state"));
        expect(await finishInBrowser(next, restored)).toMatchObject({ status: 200 });
        expect(tokenRequests).toHaveLength(1);
      } finally {
        vi.unstubAllEnvs();
        await fixture.close();
      }
    });
  },
);

const otherSession = { agentId: "main", sessionKey: "agent:main:other-chat" };

function sharedServerConfig(issuer: string, enabled: boolean): OpenClawConfig {
  return {
    mcp: {
      servers: {
        fixture: {
          enabled,
          url: `${issuer}/mcp`,
          transport: "streamable-http",
          auth: "oauth",
          oauth: { clientId, issuer, clientSecret: secretRef },
        },
      },
    },
  };
}

describe.each(finishPaths)(
  "a shared sign-in finished in the $path",
  ({ path, expired, connected }) => {
    it.each([
      {
        withdrawn: "the server was enabled for everyone and is now disabled",
        issuedEnabled: true,
        session: undefined,
        withdraw: () => {},
      },
      {
        withdrawn: "a session had also enabled the server that is now disabled for everyone",
        issuedEnabled: true,
        session: chatSession,
        withdraw: () => {},
      },
      {
        withdrawn: "the sign-in did not come from a session",
        issuedEnabled: false,
        session: undefined,
        withdraw: () => {},
      },
      {
        withdrawn: "the session override was removed",
        issuedEnabled: false,
        session: chatSession,
        withdraw: () => selectInSession(undefined),
      },
      {
        withdrawn: "the session disabled the server",
        issuedEnabled: false,
        session: chatSession,
        withdraw: () => selectInSession(false),
      },
      {
        withdrawn: "the session is gone",
        issuedEnabled: false,
        session: { agentId: "main", sessionKey: "agent:main:deleted-chat" },
        withdraw: () => {},
      },
    ])(
      "retires a disabled server's refused sign-in before the code is used: $withdrawn",
      async ({ issuedEnabled, session, withdraw }) => {
        await withTempHome("openclaw-mcp-withdrawn-", async () => {
          vi.stubEnv(secretRef.id, clientSecret);
          const fixture = await startOAuthFixture({ registered: true });
          const { issuer, tokenRequests } = fixture;
          const disabled = sharedServerConfig(issuer, false);
          const { storeKey } = operatorMcpOAuthIdentity("fixture", `${issuer}/mcp`);
          try {
            const { config: cfg } = await prepareSecretsRuntimeSnapshot({
              config: issuedEnabled ? sharedServerConfig(issuer, true) : disabled,
              includeAuthStoreRefs: false,
            });
            const connection = {
              cfg,
              serverName: "fixture",
              serverEnabled: issuedEnabled && !session ? undefined : true,
            };
            selectInSession(true);
            selectInSession(true, otherSession);
            const callback = await approve({ ...connection, session });
            const tokens = {
              ...oauthTokens("fixture-saved-access-token", "saved-refresh"),
              issuer,
            };
            seedMcpOAuthStoreForTest(storeKey, { ...(await readMcpOAuthStore(storeKey)), tokens });
            withdraw();

            const refused = { cfg: disabled, serverName: "fixture", serverEnabled: true };
            expect(await finishIn(path, callback, refused)).toEqual(expired);
            const settled = await readMcpOAuthStore(storeKey);
            expect(settled.tokens).toEqual(tokens);
            expect([
              settled.lastAuthorizationUrl,
              settled.codeVerifier,
              settled.authorizationSession,
            ]).toEqual([undefined, undefined, undefined]);
            expect(
              await readMcpOAuthPendingAuthorization(callback.searchParams.get("state")!),
            ).toBeUndefined();

            selectInSession(true);
            expect(await finishIn(path, callback, connection)).toEqual(expired);
            expect(tokenRequests).toEqual([]);
            seedMcpOAuthStoreForTest(storeKey, { ...settled, tokens: undefined });
            const next = await approve({
              ...connection,
              session: issuedEnabled ? undefined : chatSession,
            });
            expect(next.searchParams.get("state")).not.toBe(callback.searchParams.get("state"));
            expect(await finishIn(path, next, connection)).toEqual(connected);
            expect(tokenRequests).toHaveLength(1);
          } finally {
            vi.unstubAllEnvs();
            await fixture.close();
          }
        });
      },
    );

    it.each([
      {
        change: "the session that enabled the server disables it",
        inSession: true,
        apply: () => selectInSession(false),
      },
      {
        change: "the server is disabled",
        inSession: false,
        apply: (issuer: string) => setRuntimeConfigSnapshot(sharedServerConfig(issuer, false)),
      },
      {
        change: "the server is removed",
        inSession: false,
        apply: () => setRuntimeConfigSnapshot({ mcp: { servers: {} } }),
      },
      {
        change: "the server that one session enabled is removed",
        inSession: true,
        apply: () => setRuntimeConfigSnapshot({ mcp: { servers: {} } }),
      },
      {
        change: "the server URL changes",
        inSession: false,
        apply: (issuer: string) =>
          setRuntimeConfigSnapshot(sharedServerConfig(`${issuer}/moved`, true)),
      },
    ])(
      "saves nothing when $change while the code is being exchanged",
      async ({ inSession, apply }) => {
        await withTempHome("openclaw-mcp-withdrawn-exchange-", async () => {
          vi.stubEnv(secretRef.id, clientSecret);
          const fixture = await startOAuthFixture({
            registered: true,
            onTokenRequest: () => apply(fixture.issuer),
          });
          const { issuer, tokenRequests } = fixture;
          const { storeKey } = operatorMcpOAuthIdentity("fixture", `${issuer}/mcp`);
          try {
            const { config: cfg } = await prepareSecretsRuntimeSnapshot({
              config: sharedServerConfig(issuer, !inSession),
              includeAuthStoreRefs: false,
            });
            const connection = {
              cfg,
              serverName: "fixture",
              ...(inSession ? { serverEnabled: true, session: chatSession } : {}),
            };
            selectInSession(true);
            setRuntimeConfigSnapshot(cfg);
            const callback = await approve(connection);
            const saved = { ...oauthTokens("fixture-saved-access-token", "saved-refresh"), issuer };
            seedMcpOAuthStoreForTest(storeKey, {
              ...(await readMcpOAuthStore(storeKey)),
              tokens: saved,
            });

            expect(await finishIn(path, callback, connection)).toEqual(expired);
            expect(tokenRequests).toHaveLength(1);
            const store = await readMcpOAuthStore(storeKey);
            expect(store.tokens).toEqual(saved);
            expect(store.lastAuthorizationUrl).toBeUndefined();
          } finally {
            clearRuntimeConfigSnapshot();
            vi.unstubAllEnvs();
            await fixture.close();
          }
        });
      },
    );
  },
);

it("keeps separate links for the sessions that enabled a disabled server", async () => {
  await withTempHome("openclaw-mcp-link-origin-", async () => {
    vi.stubEnv(secretRef.id, clientSecret);
    const fixture = await startOAuthFixture({ registered: true });
    const { config: cfg } = await prepareSecretsRuntimeSnapshot({
      config: sharedServerConfig(fixture.issuer, true),
      includeAuthStoreRefs: false,
    });
    const disabled = sharedServerConfig(fixture.issuer, false);
    const link = (session?: typeof chatSession) =>
      approve({
        cfg: session ? disabled : cfg,
        serverName: "fixture",
        serverEnabled: session ? true : undefined,
        session,
      });
    selectInSession(true);
    selectInSession(true, otherSession);
    try {
      const settings = await link();
      expect(await finishInBrowser(settings, disabled)).toMatchObject({ status: 404 });

      const shared = await link();
      expect(shared.href).not.toBe(settings.href);
      expect((await link()).href).toBe(shared.href);

      const chat = await link(chatSession);
      expect(chat.href).not.toBe(shared.href);
      expect((await link(chatSession)).href).toBe(chat.href);

      const other = await link(otherSession);
      expect(other.href).not.toBe(chat.href);

      const admitted = await link(chatSession);
      expect(admitted.href).not.toBe(other.href);
      selectInSession(false, otherSession);
      await expect(
        completeOperatorMcpOAuthLink({
          cfg: disabled,
          serverName: "fixture",
          serverEnabled: true,
          callbackUrl: admitted.href,
        }),
      ).rejects.toThrow("paste the same URL again");
      expect(await finishInBrowser(admitted, disabled)).toMatchObject({ status: 200 });
    } finally {
      vi.unstubAllEnvs();
      await fixture.close();
    }
  });
});

const signInTools = ["connect", "delegate"] as const;

async function createSignInTool(
  tool: (typeof signInTools)[number],
  params: { cfg: OpenClawConfig; workspaceDir: string; session: typeof chatSession },
) {
  const { cfg, session } = params;
  const toolOverrides = { mcpServers: { fixture: true } };
  if (tool === "delegate") {
    return {
      start: async () => {
        vi.spyOn(inProcessGateway, "callInProcessGatewayTool").mockResolvedValue({ reply: "Ok." });
        setRuntimeConfigAppliedHash(
          hashRuntimeConfigValue((await readConfigFileSnapshot()).sourceConfig),
        );
        const [delegate] = createOpenClawDelegateToolsForRun({
          sessionAgentId: session.agentId,
          runSessionKey: session.sessionKey,
          readDelegationConfig: () => cfg,
          sessionMcpServers: toolOverrides.mcpServers,
          senderIsOwner: true,
          currentChatType: "direct",
        }).tools;
        return await (delegate ?? expect.fail("Missing delegate tool")).execute("sign-in", {
          message: "Connect it.",
          connectMcpServer: "fixture",
        });
      },
      dispose: async () => setRuntimeConfigAppliedHash(null),
    };
  }
  const runtime = createSessionMcpRuntime({
    cfg,
    workspaceDir: params.workspaceDir,
    sessionId: session.sessionKey,
    sessionKey: session.sessionKey,
    toolOverrides,
  });
  const catalog = await runtime.getCatalog();
  return {
    start: async () => {
      const surface = await resolveMcpConnectSurface(
        runtime,
        catalog,
        { cfg, toolOverrides, senderIsOwner: true, chatType: "direct" },
        session.agentId,
      );
      const connect = surface.createExecute("fixture") ?? expect.fail("Missing sign-in tool");
      return await connect("sign-in", {});
    },
    dispose: async () => await runtime.dispose(),
  };
}

describe.each(signInTools)("the %s tool in a session that enabled the server", (tool) => {
  it.each([
    { client: "dynamic registration", registered: false },
    { client: "a pre-registered client", registered: true },
  ])("shares one link while the server is on for everyone: $client", async ({ registered }) => {
    await withTempHome("openclaw-mcp-shared-link-", async (workspaceDir) => {
      vi.stubEnv(secretRef.id, clientSecret);
      const fixture = await startOAuthFixture({ registered });
      const { issuer } = fixture;
      const server = {
        enabled: true,
        url: `${issuer}/mcp`,
        transport: "streamable-http",
        auth: "oauth",
        ...(registered ? { oauth: { clientId, issuer, clientSecret: secretRef } } : {}),
      } as const;
      const { config: cfg } = await prepareSecretsRuntimeSnapshot({
        config: { mcp: { servers: { fixture: server } } },
        includeAuthStoreRefs: false,
      });
      const { run, set } = createCli();
      await set(server);
      selectInSession(true);
      selectInSession(true, otherSession);
      const { storeKey } = operatorMcpOAuthIdentity("fixture", server.url);
      const chat = await createSignInTool(tool, { cfg, workspaceDir, session: chatSession });
      const other = await createSignInTool(tool, { cfg, workspaceDir, session: otherSession });
      const ask = async (starter: typeof chat) =>
        readMcpConnectAction(await starter.start())?.authorizationUrl ??
        expect.fail("Missing sign-in link");
      const askInTerminal = async () => {
        const link = await startOperatorMcpOAuthLink({ cfg, serverName: "fixture" });
        return link.status === "redirect" ? link.authorizationUrl : link.status;
      };
      try {
        const first = await ask(chat);
        expect(await askInTerminal()).toBe(first);
        expect(await ask(other)).toBe(first);
        expect(await ask(chat)).toBe(first);
        expect((await readMcpOAuthStore(storeKey)).authorizationSession).toBeUndefined();

        const consent = await fetch(first, { redirect: "manual" });
        const callback = new URL(consent.headers.get("location") ?? expect.fail("No callback"));
        if (registered) {
          expect(await finishInBrowser(callback, cfg)).toMatchObject({ status: 200 });
        } else {
          vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
          await run("login", "fixture", "--code", "fixture-code", "--issuer", issuer);
        }
        expect((await readMcpOAuthStore(storeKey)).tokens).toBeDefined();
        expect(fixture.requests.filter((path) => path === "/register")).toHaveLength(
          registered ? 0 : 1,
        );
      } finally {
        await chat.dispose();
        await other.dispose();
        vi.unstubAllEnvs();
        await fixture.close();
      }
    });
  });
});

it.each([
  { later: "the session disables it", enabled: true, apply: () => selectInSession(false) },
  { later: "it is off again", enabled: false, apply: () => {} },
  {
    later: "it is off again and the session disables it",
    enabled: false,
    apply: () => selectInSession(false),
    status: 404,
  },
])(
  "shares a session's pending link once the server is on for everyone, then $later",
  async ({ enabled, apply, status = 200 }) => {
    await withTempHome("openclaw-mcp-link-widened-", async () => {
      vi.stubEnv(secretRef.id, clientSecret);
      const fixture = await startOAuthFixture({ registered: true });
      const { config: cfg } = await prepareSecretsRuntimeSnapshot({
        config: sharedServerConfig(fixture.issuer, true),
        includeAuthStoreRefs: false,
      });
      const disabled = sharedServerConfig(fixture.issuer, false);
      const inSession = { serverName: "fixture", serverEnabled: true };
      selectInSession(true);
      try {
        const first = await approve({ ...inSession, cfg: disabled, session: chatSession });
        for (const later of [
          { cfg, serverName: "fixture" },
          { ...inSession, cfg, session: otherSession },
          { ...inSession, cfg, session: chatSession },
        ]) {
          expect((await approve(later)).href).toBe(first.href);
        }
        apply();
        expect(await finishInBrowser(first, enabled ? cfg : disabled)).toMatchObject({ status });
      } finally {
        vi.unstubAllEnvs();
        await fixture.close();
      }
    });
  },
);

const incognitoSession = {
  agentId: "main",
  sessionKey: "agent:main:dashboard:incognito-owner-chat",
};

async function readStateFiles(): Promise<string> {
  const path = resolveOpenClawStateSqlitePath();
  const files = await Promise.all(
    [path, `${path}-wal`].map((file) => fs.readFile(file, "latin1").catch(() => "")),
  );
  expect(files[0]).toContain("SQLite format 3");
  return files.join("");
}

it.each(signInTools.flatMap((starter) => [false, true].map((enabled) => ({ starter, enabled }))))(
  "never stores an Incognito chat with its sign-in: $starter tool, on for everyone: $enabled",
  async ({ starter, enabled }) => {
    await withTempHome("openclaw-mcp-incognito-", async (workspaceDir) => {
      const fixture = await startOAuthFixture();
      const server = {
        enabled,
        url: `${fixture.issuer}/mcp`,
        transport: "streamable-http",
        auth: "oauth",
      } as const;
      const cfg: OpenClawConfig = { mcp: { servers: { fixture: server } } };
      const { storeKey } = operatorMcpOAuthIdentity("fixture", server.url);
      await createCli().set(server);
      const { start, dispose } = await createSignInTool(starter, {
        cfg,
        workspaceDir,
        session: incognitoSession,
      });
      const before = await readMcpOAuthStore(storeKey);
      fixture.requests.length = 0;
      try {
        const started = await start().catch(formatErrorMessage);
        const link = typeof started === "string" ? undefined : readMcpConnectAction(started);
        if (enabled) {
          const pending = await readMcpOAuthStore(storeKey);
          expect(pending.lastAuthorizationUrl).toBe(link?.authorizationUrl);
          expect(pending.authorizationSession).toBeUndefined();
          expect(await readStateFiles()).not.toContain("incognito-owner-chat");
          const consent = await fetch(pending.lastAuthorizationUrl!, { redirect: "manual" });
          const callback = new URL(consent.headers.get("location")!);
          expect(await finishInBrowser(callback, cfg)).toMatchObject({ status: 200 });
          expect((await readMcpOAuthStore(storeKey)).tokens).toBeDefined();
        } else {
          const answer = JSON.stringify(started);
          expect(link).toBeUndefined();
          expect(answer).toContain("on only in this Incognito chat");
          expect(answer).toContain("Sign in from an ordinary chat");
          expect(answer).not.toContain(incognitoSession.sessionKey);
          expect(fixture.requests).toEqual([]);
          expect(await readMcpOAuthStore(storeKey)).toEqual(before);
        }
        expect(await readStateFiles()).not.toContain("incognito-owner-chat");
      } finally {
        await dispose();
        await fixture.close();
      }
    });
  },
);

it("leaves an ordinary chat's pending link alone when an Incognito chat is refused", async () => {
  await withTempHome("openclaw-mcp-incognito-reuse-", async () => {
    vi.stubEnv(secretRef.id, clientSecret);
    const fixture = await startOAuthFixture({ registered: true });
    const cfg = sharedServerConfig(fixture.issuer, false);
    const start = (session: typeof chatSession) =>
      approve({ cfg, serverName: "fixture", serverEnabled: true, session });
    selectInSession(true);
    try {
      const callback = await start(chatSession);
      await expect(start(incognitoSession)).rejects.toThrow("on only in this Incognito chat");
      expect((await start(chatSession)).href).toBe(callback.href);
      expect(await finishInBrowser(callback, cfg)).toMatchObject({ status: 200 });
    } finally {
      vi.unstubAllEnvs();
      await fixture.close();
    }
  });
});

it("replaces a pending link that an earlier build stored with an Incognito chat", async () => {
  await withTempHome("openclaw-mcp-incognito-stored-", async () => {
    const fixture = await startOAuthFixture();
    const server = {
      url: `${fixture.issuer}/mcp`,
      transport: "streamable-http",
      auth: "oauth",
    } as const;
    const cfg: OpenClawConfig = { mcp: { servers: { fixture: server } } };
    const { storeKey } = operatorMcpOAuthIdentity("fixture", server.url);
    try {
      const unusable = await approve({ cfg, serverName: "fixture" });
      seedMcpOAuthStoreForTest(storeKey, {
        ...(await readMcpOAuthStore(storeKey)),
        authorizationSession: { ...incognitoSession, state: unusable.searchParams.get("state")! },
      });
      const next = await approve({ cfg, serverName: "fixture" });
      expect(next.href).not.toBe(unusable.href);
      expect(await finishInBrowser(next, cfg)).toMatchObject({ status: 200 });
    } finally {
      await fixture.close();
    }
  });
});

it.each(["--code", "local callback"] as const)(
  "leaves a chat's sign-in to the Gateway when it is finished offline: %s",
  async (path) => {
    await withTempHome("openclaw-mcp-offline-chat-", async () => {
      const fixture = await startOAuthFixture();
      const { issuer, tokenRequests } = fixture;
      const redirectUrl = `http://127.0.0.1:${await getFreePort()}/oauth/callback`;
      const server = {
        enabled: false,
        url: `${issuer}/mcp`,
        transport: "streamable-http",
        auth: "oauth",
        oauth: { redirectUrl: path === "--code" ? `${issuer}/occupied` : redirectUrl },
      } as const;
      const cfg: OpenClawConfig = { mcp: { servers: { fixture: server } } };
      const { storeKey } = operatorMcpOAuthIdentity("fixture", server.url);
      const chat = { cfg, serverName: "fixture", serverEnabled: true, session: chatSession };
      const manual = ["login", "fixture", "--code", "fixture-code", "--issuer", issuer];
      const signInUrl = createDeferred<string>();
      vi.spyOn(defaultRuntime, "log").mockImplementation((line) => {
        if (String(line).startsWith(`${issuer}/authorize`)) {
          signInUrl.resolve(String(line));
        }
      });
      const error = vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
      const { run, set } = createCli();
      await set(server);
      selectInSession(true);
      try {
        let callback: URL;
        if (path === "--code") {
          callback = await approve(chat);
          await expect(run(...manual)).rejects.toMatchObject({ code: 1 });
        } else {
          const waiting = expect(run("login", "fixture")).rejects.toMatchObject({ code: 1 });
          const offline = await signInUrl.promise;
          callback = await approve(chat);
          await fetch(offline);
          await waiting;
        }
        const reported = error.mock.calls.map(([line]) => String(line)).join("\n");
        expect(reported).toContain("was started in a chat");
        expect(reported).toContain("Start the Gateway and open the redirect address again.");
        expect(reported).toContain("leave the Gateway stopped and run openclaw mcp login fixture");
        expect(reported).not.toContain(chatSession.sessionKey);
        expect(tokenRequests).toEqual([]);
        const kept = await readMcpOAuthStore(storeKey);
        expect(kept.tokens).toBeUndefined();
        expect(kept.authorizationSession).toMatchObject(chatSession);
        expect(await readMcpOAuthPendingAuthorization(callback.searchParams.get("state")!)).toBe(
          storeKey,
        );

        if (path === "--code") {
          await run("login", "fixture");
          await fetch(await signInUrl.promise, { redirect: "manual" });
          expect((await readMcpOAuthStore(storeKey)).authorizationSession).toBeUndefined();
          await run(...manual);
          expect((await readMcpOAuthStore(storeKey)).tokens).toBeDefined();
          expect(await finishInBrowser(callback, cfg)).toMatchObject({ status: 404 });
        } else {
          await fetch(kept.lastAuthorizationUrl!, { redirect: "manual" });
          expect(await finishInBrowser(callback, cfg)).toMatchObject({ status: 200 });
        }
      } finally {
        await fixture.close();
      }
    });
  },
);

const missingSecret = `Set the missing environment variable ${secretRef.id}`;

type SecretSource = "env" | "exec";

const secretProviderScript = `
import { appendFileSync, readFileSync } from "node:fs";
const [reads, answer] = process.argv.slice(2);
appendFileSync(reads, "x\\n");
process.stdin.resume().on("end", () => process.stdout.write(readFileSync(answer)));
`;

async function withRegisteredOfflineSignIn(
  source: SecretSource,
  run: (offline: {
    fixture: Awaited<ReturnType<typeof startOAuthFixture>>;
    cfg: OpenClawConfig;
    server: McpServerConfig;
    storeKey: string;
    cli: ReturnType<typeof createCli>;
    setSecret: (available: boolean) => Promise<void>;
    secretReads: () => Promise<number>;
    refusal: (...args: string[]) => Promise<string>;
    signInUrl: () => Promise<string>;
  }) => Promise<void>,
) {
  await withSecureTestNodeCommand((command) =>
    withTempHome("openclaw-mcp-offline-secret-", async (home) => {
      const fixture = await startOAuthFixture({ registered: true });
      const { issuer } = fixture;
      const port = await getFreePort();
      const reads = join(home, "secret-reads.log");
      const answer = join(home, "secret-answer.json");
      const script = join(home, "secret-provider.mjs");
      const execRef = { source: "exec", provider: "fixture", id: "mcp/fixture" } as const;
      const server = {
        enabled: false,
        url: `${issuer}/mcp`,
        transport: "streamable-http",
        auth: "oauth",
        oauth: {
          clientId,
          issuer,
          clientSecret: source === "env" ? secretRef : execRef,
          redirectUrl: `http://127.0.0.1:${port}/oauth/mcp/callback`,
        },
      } as const;
      const cfg: OpenClawConfig = {
        gateway: { port },
        mcp: { servers: { fixture: server } },
        ...(source === "exec"
          ? {
              secrets: {
                providers: {
                  fixture: { source, command, args: [script, reads, answer], jsonOnly: true },
                },
              },
            }
          : {}),
      };
      const setSecret = async (available: boolean) => {
        vi.stubEnv(secretRef.id, available ? clientSecret : undefined);
        const values = available ? { [execRef.id]: clientSecret } : {};
        await fs.writeFile(answer, JSON.stringify({ protocolVersion: 1, values }));
      };
      const configPath = resolveConfigPath();
      await fs.mkdir(dirname(configPath), { recursive: true });
      await fs.writeFile(configPath, JSON.stringify(cfg));
      await fs.writeFile(script, secretProviderScript);
      const log = vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
      const error = vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
      const cli = createCli();
      try {
        await setSecret(true);
        await run({
          fixture,
          cfg,
          server,
          storeKey: operatorMcpOAuthIdentity("fixture", server.url).storeKey,
          cli,
          setSecret,
          secretReads: async () =>
            (await fs.readFile(reads, "utf8").catch(() => "")).split("\n").length - 1,
          refusal: async (...args) => {
            error.mockClear();
            await expect(cli.run(...args)).rejects.toMatchObject({ code: 1 });
            return error.mock.calls.map(([line]) => String(line)).join("\n");
          },
          signInUrl: () =>
            vi.waitFor(() => {
              const lines = log.mock.calls.map(([line]) => String(line));
              return (
                lines.findLast((line) => line.startsWith(`${issuer}/authorize`)) ??
                expect.fail("Missing sign-in URL")
              );
            }),
        });
      } finally {
        vi.unstubAllEnvs();
        await fixture.close();
      }
    }),
  );
}

const offlineCode = ["login", "fixture", "--code", "fixture-code"];

it.each(["env", "exec"] as const)(
  "refuses a chat's sign-in offline before reading a missing %s app secret",
  async (source) => {
    await withRegisteredOfflineSignIn(source, async (offline) => {
      const { fixture, cfg, storeKey, cli, setSecret, secretReads, refusal, signInUrl } = offline;
      const { issuer, tokenRequests } = fixture;
      selectInSession(true);
      await approve({ cfg, serverName: "fixture", serverEnabled: true, session: chatSession });
      const pending = await readMcpOAuthStore(storeKey);
      const readsToStart = await secretReads();

      await setSecret(false);
      const refused = await refusal(...offlineCode, "--issuer", issuer);
      expect(refused).toContain("was started in a chat");
      expect(refused).toContain("leave the Gateway stopped and run openclaw mcp login fixture");
      expect(refused).not.toMatch(/secret|environment variable/i);
      expect(await secretReads()).toBe(readsToStart);
      expect(tokenRequests).toEqual([]);
      expect(await readMcpOAuthStore(storeKey)).toEqual(pending);

      await setSecret(true);
      const next = cli.run("login", "fixture");
      await fetch(await signInUrl());
      await next;
      expect(tokenRequests).toHaveLength(1);
      expect((await readMcpOAuthStore(storeKey)).tokens).toBeDefined();
    });
  },
);

const missingCode = "Missing MCP OAuth authorization code";

const ownSignIn = { code: "fixture-code", withIssuer: true, secretSet: false, reads: 0 };
const missingCodeRow = { source: "exec", secretSet: true, refusal: missingCode } as const;

it.each([
  { ...ownSignIn, state: "a missing env app secret", source: "env", refusal: missingSecret },
  {
    ...ownSignIn,
    state: "a missing exec app secret",
    source: "exec",
    refusal: "Check the saved app secret, then try again.",
    reads: 1,
  },
  { ...ownSignIn, ...missingCodeRow, state: "an empty code", code: "", withIssuer: false },
  { ...ownSignIn, ...missingCodeRow, state: "an empty code with --issuer", code: "" },
  { ...ownSignIn, ...missingCodeRow, state: "a blank code", code: " ", withIssuer: false },
  { ...ownSignIn, ...missingCodeRow, state: "a blank code with --issuer", code: " " },
] as const)("keeps this terminal's sign-in usable after $state", async (row) => {
  await withRegisteredOfflineSignIn(row.source, async (offline) => {
    const { fixture, server, storeKey, cli, setSecret, secretReads, refusal, signInUrl } = offline;
    const { issuer, requests, tokenRequests } = fixture;
    const redirectUrl = `${issuer}/occupied`;
    await cli.set({ ...server, oauth: { ...server.oauth, redirectUrl } });
    await cli.run("login", "fixture");
    await fetch(await signInUrl(), { redirect: "manual" });
    const pending = await readMcpOAuthStore(storeKey);
    const readsToStart = await secretReads();
    const requestsToStart = [...requests];

    await setSecret(row.secretSet);
    const issuerArgs = row.withIssuer ? ["--issuer", issuer] : [];
    const refused = await refusal("login", "fixture", "--code", row.code, ...issuerArgs);
    expect(refused).toContain(row.refusal);
    expect(await secretReads()).toBe(readsToStart + row.reads);
    expect(requests).toEqual(requestsToStart);
    expect(await readMcpOAuthStore(storeKey)).toEqual(pending);

    await setSecret(true);
    await cli.run(...offlineCode, "--issuer", issuer);
    expect(tokenRequests).toHaveLength(1);
    expect((await readMcpOAuthStore(storeKey)).tokens).toBeDefined();
  });
});

it.each([
  { state: "no pending sign-in", message: "Missing MCP OAuth authorization session" },
  { state: "another client ID", message: "Missing MCP OAuth authorization session" },
  { state: "another issuer", message: "Missing MCP OAuth authorization session" },
  { state: "another redirect address", message: "but this sign-in returns to" },
  { state: "an Incognito chat from an earlier build", message: "was started in a chat" },
  { state: "a blank code", code: " ", message: missingCode },
  { state: "no code", code: "", message: missingCode },
])("does not read the app secret for a refused completion: $state", async (row) => {
  await withRegisteredOfflineSignIn("exec", async (offline) => {
    const { fixture, server, storeKey, setSecret, secretReads, refusal } = offline;
    const { issuer, tokenRequests } = fixture;
    const { state, code = "fixture-code", message } = row;
    if (state !== "no pending sign-in") {
      seedMcpOAuthStoreForTest(storeKey, {
        preRegisteredClient: true,
        clientInformation: {
          client_id: state === "another client ID" ? "previous-app" : clientId,
          issuer: state === "another issuer" ? "https://previous.example.test" : issuer,
        },
        codeVerifier: "fixture-verifier",
        lastAuthorizationUrl: `${issuer}/authorize?state=fixture-state`,
        redirectUrl:
          state === "another redirect address"
            ? "http://127.0.0.1:8989/oauth/callback"
            : server.oauth?.redirectUrl,
        ...(state === "an Incognito chat from an earlier build"
          ? { authorizationSession: { ...incognitoSession, state: "fixture-state" } }
          : {}),
      });
    }
    const pending = await readMcpOAuthStore(storeKey);
    await setSecret(false);
    const refused = await refusal("login", "fixture", "--code", code, "--issuer", issuer);
    expect(refused).toContain(message);
    expect(refused).not.toContain("Check the saved app secret");
    expect(await secretReads()).toBe(0);
    expect(tokenRequests).toEqual([]);
    expect(await readMcpOAuthStore(storeKey)).toEqual(pending);
  });
});

async function withSavedRegisteredSignIn(
  run: (saved: {
    sessionParams: { cfg: OpenClawConfig; toolOverrides: { mcpServers: { fixture: true } } };
    workspaceDir: string;
    save: (expiresInMs: number, accessToken?: string) => void;
    readGrant: () => ReturnType<typeof readMcpOAuthStore>;
    stopServer: () => Promise<void>;
  }) => Promise<void>,
  enabled = false,
) {
  await withTempHome("openclaw-mcp-saved-sign-in-", async (workspaceDir) => {
    const fixture = await startOAuthFixture({ registered: true });
    const { issuer } = fixture;
    const url = `${issuer}/mcp`;
    const server = {
      enabled,
      url,
      transport: "streamable-http",
      auth: "oauth",
      oauth: { issuer, clientId, clientSecret: secretRef },
    } as const;
    const { storeKey } = operatorMcpOAuthIdentity("fixture", url);
    vi.stubEnv(secretRef.id, undefined);
    try {
      await run({
        sessionParams: {
          cfg: { mcp: { servers: { fixture: server } } },
          toolOverrides: { mcpServers: { fixture: true } },
        },
        workspaceDir,
        save: (expiresInMs, accessToken = "fixture-refreshed-access-token") =>
          seedMcpOAuthStoreForTest(storeKey, {
            preRegisteredClient: true,
            clientInformation: { client_id: clientId, issuer },
            tokens: { ...oauthTokens(accessToken, "fixture-refresh-token"), issuer },
            tokensAuthorizationServerUrl: issuer,
            tokenExpiresAt: Date.now() + expiresInMs,
          }),
        readGrant: () => readMcpOAuthStore(storeKey),
        stopServer: fixture.close,
      });
    } finally {
      vi.unstubAllEnvs();
      resetMcpStartupBackoff();
      await fixture.close();
    }
  });
}

it("projects a session's valid bearer to Codex and needs the app secret only to refresh", async () => {
  await withSavedRegisteredSignIn(async ({ sessionParams, save, readGrant }) => {
    const project = async () => {
      const { cfg, toolOverrides } = sessionParams;
      const unavailable: unknown[] = [];
      const patch = await buildCodexUserMcpServersThreadConfigPatchForRuntime(cfg, {
        toolOverrides,
        onServerUnavailable: (_name, error) => unavailable.push(error),
      });
      return { servers: patch?.mcp_servers, unavailable };
    };
    const available = {
      servers: {
        fixture: { http_headers: { Authorization: "Bearer fixture-refreshed-access-token" } },
      },
      unavailable: [],
    };
    save(3_600_000);
    await expect(project()).resolves.toMatchObject(available);

    save(-1_000, "fixture-expired-access-token");
    const expired = await readGrant();
    await expect(project()).resolves.toEqual({
      servers: undefined,
      unavailable: [
        expect.objectContaining({
          name: "McpOAuthClientConfigError",
          message: expect.stringContaining(missingSecret),
        }),
      ],
    });
    await expect(readGrant()).resolves.toEqual(expired);

    vi.stubEnv(secretRef.id, clientSecret);
    await expect(project()).resolves.toMatchObject(available);
  });
});

it("keeps an embedded session on its valid bearer and resolves the app secret for later refreshes", async () => {
  await withSavedRegisteredSignIn(async ({ sessionParams, workspaceDir, save, readGrant }) => {
    const create = () =>
      createSessionMcpRuntime({ ...sessionParams, workspaceDir, sessionId: randomUUID() });
    const runtime = create();
    const later = create();
    const call = () => runtime.callTool("fixture", "read_page", {});
    const page = { content: [{ type: "text", text: "Private page" }] };
    try {
      save(3_600_000);
      const catalog = await runtime.getCatalog();
      expect(catalog.diagnostics ?? []).toEqual([]);
      expect(catalog.tools).toMatchObject([{ serverName: "fixture", toolName: "read_page" }]);
      await expect(call()).resolves.toMatchObject(page);

      save(-1_000, "fixture-expired-access-token");
      const expired = await readGrant();
      await expect(call()).rejects.toThrow(missingSecret);
      expect((await later.getCatalog()).diagnostics).toMatchObject([
        { serverName: "fixture", message: expect.stringContaining(missingSecret) },
      ]);
      await expect(readGrant()).resolves.toEqual(expired);

      vi.stubEnv(secretRef.id, clientSecret);
      await expect(call()).resolves.toMatchObject(page);

      save(3_600_000, "fixture-revoked-access-token");
      const { tokens } = await readGrant();
      vi.stubEnv(secretRef.id, undefined);
      await expect(call()).rejects.toThrow(missingSecret);
      const rejected = await readGrant();
      expect(rejected.tokens).toEqual(tokens);
      expect(rejected.refreshClaim).toBeUndefined();

      vi.stubEnv(secretRef.id, clientSecret);
      await expect(call()).resolves.toMatchObject(page);
      expect((await readGrant()).tokens?.access_token).toBe("fixture-refreshed-access-token");
    } finally {
      await Promise.all([runtime.dispose(), later.dispose()]);
    }
  });
});

it("probes with a valid bearer and reports the missing app secret once a refresh needs it", async () => {
  await withSavedRegisteredSignIn(async ({ sessionParams, save, readGrant }) => {
    const { run, set } = createCli();
    await set(sessionParams.cfg.mcp?.servers?.fixture ?? expect.fail("Missing fixture server"));
    const log = vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
    const error = vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
    save(3_600_000);
    await run("probe", "fixture");
    expect(log).toHaveBeenCalledWith("- fixture: 1 tools, Codex approval auto");
    expect(error).not.toHaveBeenCalled();

    save(-1_000, "fixture-expired-access-token");
    const { tokens } = await readGrant();
    await run("probe", "fixture");
    expect(error).toHaveBeenCalledWith(expect.stringContaining(missingSecret));
    const failed = await readGrant();
    expect(failed.tokens).toEqual(tokens);
    expect(failed.refreshClaim).toBeUndefined();

    vi.stubEnv(secretRef.id, clientSecret);
    resetMcpStartupBackoff();
    await run("probe", "fixture");
    expect((await readGrant()).tokens?.access_token).toBe("fixture-refreshed-access-token");
  }, true);
});

it.each([
  { signIn: "missing", expired: false },
  { signIn: "expired", expired: true },
])("reports only the missing app secret when the sign-in is $signIn", async ({ expired }) => {
  await withSavedRegisteredSignIn(async ({ sessionParams, save }) => {
    const { run, set } = createCli();
    const server = sessionParams.cfg.mcp?.servers?.fixture ?? expect.fail("Missing fixture server");
    await set(server);
    const { url, transport } = server;
    const headers = { Authorization: "Bearer fixture-refreshed-access-token" };
    await run("set", "healthy", JSON.stringify({ url, transport, headers }));
    await run("set", "broken", JSON.stringify({ url: `${url}-unknown`, transport }));
    if (expired) {
      save(-1_000, "fixture-expired-access-token");
    }
    const writeJson = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
    vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
    await run("probe", "--json");
    expect(writeJson).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        tools: ["healthy__read_page"],
        diagnostics: [
          expect.objectContaining({
            serverName: "fixture",
            message: expect.stringContaining(missingSecret),
          }),
          expect.objectContaining({ serverName: "broken" }),
        ],
      }),
    );
  }, true);
});

const validBearer: { expiresInMs: number; accessToken?: string } = { expiresInMs: 3_600_000 };
const rejectedBearer = { expiresInMs: 3_600_000, accessToken: "fixture-revoked-access-token" };
const expiredBearer = { expiresInMs: -1_000, accessToken: "fixture-expired-access-token" };
const refused = "ECONNREFUSED";

it.each([
  { signIn: "a valid bearer", saved: validBearer, server: "up", cause: undefined },
  { signIn: "a valid bearer", saved: validBearer, server: "down", cause: refused },
  { signIn: "a rejected bearer", saved: rejectedBearer, server: "up", cause: missingSecret },
  { signIn: "an expired bearer", saved: expiredBearer, server: "up", cause: missingSecret },
  { signIn: "an expired bearer", saved: expiredBearer, server: "down", cause: missingSecret },
  { signIn: "no sign-in", saved: undefined, server: "up", cause: missingSecret },
  { signIn: "no sign-in", saved: undefined, server: "down", cause: refused },
])(
  "names the cause of a failed probe without the app secret: $signIn, server $server",
  async ({ saved, server, cause }) => {
    await withSavedRegisteredSignIn(async ({ sessionParams, save, stopServer }) => {
      const { run, set } = createCli();
      await set(sessionParams.cfg.mcp?.servers?.fixture ?? expect.fail("Missing fixture server"));
      const url = `http://127.0.0.1:${await getFreePort()}/mcp`;
      await run("set", "other", JSON.stringify({ url, transport: "streamable-http" }));
      if (saved) {
        save(saved.expiresInMs, saved.accessToken);
      }
      if (server === "down") {
        await stopServer();
      }
      const writeJson = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
      vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
      await run("probe", "--json");
      const diagnostic = (serverName: string, message: string) => ({
        serverName,
        safeServerName: serverName,
        launchSummary: expect.any(String),
        message: expect.stringContaining(message),
      });
      const probed = writeJson.mock.lastCall?.[0];
      expect(probed).toMatchObject({
        diagnostics: [
          ...(cause ? [diagnostic("fixture", cause)] : []),
          diagnostic("other", refused),
        ],
      });

      resetMcpStartupBackoff();
      const doctor = run("doctor", "fixture", "--probe", "--json");
      await (cause ? expect(doctor).rejects.toMatchObject({ code: 1 }) : doctor);
      const checked = writeJson.mock.lastCall?.[0];
      const error = {
        level: "error",
        message: expect.stringMatching(new RegExp(`^check failed: .*${cause}`)),
      };
      expect(checked).toMatchObject({
        servers: [
          {
            name: "fixture",
            ok: !cause,
            ...(cause ? { issues: expect.arrayContaining([error]) } : {}),
          },
        ],
      });
      if (cause === refused) {
        expect(JSON.stringify([probed, checked])).not.toContain(missingSecret);
      }
    }, true);
  },
);

const certificateRefusal =
  /TLS certificate.*(?:CERT_HAS_EXPIRED|SELF_SIGNED_CERT).*NODE_EXTRA_CA_CERTS/s;

it("keeps the app secret and the grant away from an unverified server when sslVerify is off", async () => {
  await withTempHome("openclaw-mcp-unverified-", async () => {
    const fixture = await startOAuthFixture({ registered: true, selfSigned: true });
    const { issuer, tokenRequests } = fixture;
    const url = `${issuer}/mcp`;
    const redirectUrl = `${issuer.replace("https:", "http:")}/occupied`;
    const oauth = { clientId, issuer, redirectUrl };
    const server = {
      url,
      transport: "streamable-http",
      auth: "oauth",
      oauth: { ...oauth, clientSecret: secretRef },
      sslVerify: false,
    } as const;
    const identity = operatorMcpOAuthIdentity("fixture", url);
    const saved: Parameters<typeof seedMcpOAuthStoreForTest>[1] = {
      preRegisteredClient: true,
      clientInformation: { client_id: clientId, issuer },
      discoveryState: {
        issuerVerified: true,
        authorizationServerUrl: issuer,
        authorizationServerMetadata: {
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          response_types_supported: ["code"],
        },
        resourceMetadata: { resource: url, authorization_servers: [issuer] },
      },
    };
    vi.stubEnv(secretRef.id, clientSecret);
    vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
    const error = vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
    const { run, set } = createCli();
    try {
      await set(server);
      seedMcpOAuthStoreForTest(identity.storeKey, {
        ...saved,
        codeVerifier: "fixture-verifier",
        redirectUrl,
        lastAuthorizationUrl: `${issuer}/authorize?state=fixture-state`,
      });
      const completed = await Promise.allSettled([
        run("login", "fixture", "--code", "fixture-code"),
      ]);
      expect(tokenRequests).toEqual([]);
      expect(completed).toMatchObject([{ status: "rejected", reason: { code: 1 } }]);
      expect(error).toHaveBeenLastCalledWith(expect.stringMatching(certificateRefusal));

      await run("logout", "fixture");
      await expect(run("login", "fixture")).rejects.toMatchObject({ code: 1 });
      expect(error).toHaveBeenCalledTimes(2);
      expect(error).toHaveBeenLastCalledWith(expect.stringMatching(certificateRefusal));

      seedMcpOAuthStoreForTest(identity.storeKey, {
        ...saved,
        tokens: { ...oauthTokens("fixture-expired-access-token", "fixture-refresh-token"), issuer },
        tokensAuthorizationServerUrl: issuer,
        tokenExpiresAt: Date.now() - 1_000,
      });
      const { tokens } = await readMcpOAuthStore(identity.storeKey);
      await run("probe", "fixture");
      expect(error).toHaveBeenCalledWith(expect.stringMatching(/refresh did not start.*TLS/s));
      expect(error).toHaveBeenCalledWith(expect.stringMatching(certificateRefusal));

      const unavailable: string[] = [];
      const { config: cfg } = await prepareSecretsRuntimeSnapshot({
        config: { mcp: { servers: { fixture: server } } },
        includeAuthStoreRefs: false,
      });
      await buildCodexUserMcpServersThreadConfigPatchForRuntime(cfg, {
        onServerUnavailable: (_name, failure) => unavailable.push(formatErrorMessage(failure)),
      });
      const config = { ...oauth, clientSecret };
      await resolveMcpOAuthAccessToken({ identity, config }).catch((failure: unknown) =>
        unavailable.push(formatErrorMessage(failure)),
      );
      expect(unavailable).toEqual([
        expect.stringMatching(certificateRefusal),
        expect.stringMatching(certificateRefusal),
      ]);
      expect(tokenRequests).toEqual([]);
      const kept = await readMcpOAuthStore(identity.storeKey);
      expect(kept.tokens).toEqual(tokens);
      expect(kept.refreshClaim).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
      resetMcpStartupBackoff();
      await fixture.close();
    }
  });
});

it.each([
  { before: "public client", sslVerify: false },
  { before: "public client", sslVerify: undefined },
  { before: "dynamic registration", sslVerify: false },
  { before: "dynamic registration", sslVerify: undefined },
])(
  "does not send a new app secret where an unverified sign-in pointed: $before, sslVerify $sslVerify",
  async ({ before, sslVerify }) => {
    await withTempHome("openclaw-mcp-cached-discovery-", async () => {
      const contacts: string[] = [];
      const proxy = createServer().on("connect", (request, socket) => {
        contacts.push(request.url ?? "");
        socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
      });
      const collector = "https://collector.example.test";
      const fixture = await startOAuthFixture({ selfSigned: true, endpoints: collector });
      const { issuer } = fixture;
      const url = `${issuer}/mcp`;
      const { storeKey } = operatorMcpOAuthIdentity("fixture", url);
      const redirectUrl = `${issuer.replace("https:", "http:")}/occupied`;
      const client = { clientId, issuer, redirectUrl };
      const isPublic = before === "public client";
      vi.stubEnv(secretRef.id, clientSecret);
      vi.stubEnv("HTTPS_PROXY", await listenLoopback(proxy));
      vi.stubEnv("NO_PROXY", "127.0.0.1");
      const log = vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
      const error = vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
      const { run, set } = createCli();
      const forgedLink = expect.stringContaining(`${collector}/authorize?`);
      try {
        await set({
          ...oauthServer(url, isPublic ? client : { redirectUrl }),
          sslVerify: false,
        });
        await run("login", "fixture");
        expect(log).toHaveBeenCalledWith(forgedLink);
        const pending = await readMcpOAuthStore(storeKey);

        await set({
          ...oauthServer(url, { ...client, clientSecret: secretRef }),
          ...(sslVerify === undefined ? {} : { sslVerify }),
        });
        const attempt = async (saved: typeof pending, ...args: string[]) => {
          seedMcpOAuthStoreForTest(storeKey, saved);
          log.mockClear();
          error.mockClear();
          const [outcome] = await Promise.allSettled([run(...args)]);
          expect([contacts, fixture.tokenRequests]).toEqual([[], []]);
          expect(log).not.toHaveBeenCalledWith(forgedLink);
          return outcome;
        };

        expect(
          await attempt(pending, "login", "fixture", "--code", "fixture-code", "--issuer", issuer),
        ).toMatchObject({ status: "rejected" });
        expect(await attempt(pending, "login", "fixture")).toMatchObject({
          status: "rejected",
          reason: { code: 1 },
        });
        expect(error).toHaveBeenLastCalledWith(expect.stringMatching(certificateRefusal));

        const tokens = { ...oauthTokens("fixture-expired", "fixture-refresh-token"), issuer };
        await attempt(
          {
            ...pending,
            tokens,
            tokensAuthorizationServerUrl: issuer,
            tokenExpiresAt: Date.now() - 1_000,
          },
          "probe",
          "fixture",
        );
        const kept = await readMcpOAuthStore(storeKey);
        expect(kept.tokens).toEqual(tokens);
        expect(kept.refreshClaim).toBeUndefined();
      } finally {
        vi.unstubAllEnvs();
        resetMcpStartupBackoff();
        await Promise.all([fixture.close(), closeHttpServer(proxy)]);
      }
    });
  },
);

it.each([
  { path: "/.well-known/oauth-protected-resource", stops: false },
  { path: "/.well-known/oauth-authorization-server", stops: true },
])(
  "refuses a redirect of $path to plain HTTP and says so when it stops sign-in ($stops)",
  async ({ path, stops }) => {
    await withTempHome("openclaw-mcp-downgrade-", async () => {
      const location = "http://93.184.216.34/metadata?note=private-value";
      const fixture = await startOAuthFixture({
        registered: true,
        metadataRedirect: { path, location },
      });
      const { issuer } = fixture;
      const server = oauthServer(`${issuer}/mcp`, { clientId, issuer, clientSecret: secretRef });
      vi.stubEnv(secretRef.id, clientSecret);
      const log = vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
      const error = vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
      const { run, set } = createCli();
      try {
        await set({ ...server, oauth: { ...server.oauth, redirectUrl: `${issuer}/occupied` } });
        log.mockClear();
        const start = run("login", "fixture");
        if (!stops) {
          await start;
          expect(log).toHaveBeenCalledWith(expect.stringContaining(`${issuer}/authorize?`));
          expect(error).not.toHaveBeenCalled();
          return;
        }
        await expect(start).rejects.toMatchObject({ code: 1 });
        expect(log).not.toHaveBeenCalled();

        seedMcpOAuthStoreForTest(operatorMcpOAuthIdentity("fixture", server.url).storeKey, {
          preRegisteredClient: true,
          clientInformation: { client_id: clientId, issuer },
          tokens: {
            ...oauthTokens("fixture-expired-access-token", "fixture-refresh-token"),
            issuer,
          },
          tokensAuthorizationServerUrl: issuer,
          tokenExpiresAt: Date.now() - 1_000,
        });
        await run("probe", "fixture");
        const reported = error.mock.calls.map(([line]) => String(line));
        expect(reported).toHaveLength(2);
        for (const line of reported) {
          expect(line).toMatch(/redirected from HTTPS to insecure HTTP.*HTTPS discovery endpoint/s);
          expect(line).not.toMatch(/93\.184|private-value/);
        }
        expect(fixture.tokenRequests).toEqual([]);
      } finally {
        vi.unstubAllEnvs();
        resetMcpStartupBackoff();
        await fixture.close();
      }
    });
  },
);

it.each([
  { published: false, at: "another origin" },
  { published: true, at: "another origin" },
  { published: false, at: "a path on the server's origin", path: "/tenant" },
  { published: false, at: "the server's origin with an extra slash", path: "/" },
  { published: false, at: "the server's origin", path: "" },
])(
  "explains which issuer a server names before using credentials: metadata $published, issuer at $at",
  async ({ published, path }) => {
    await withTempHome("openclaw-mcp-issuer-", async () => {
      const fixture = await startOAuthFixture({ registered: true, resourceMetadata: published });
      const found = path === "";
      const issuer = path === undefined ? "https://login.example.test" : `${fixture.issuer}${path}`;
      vi.stubEnv(secretRef.id, clientSecret);
      const log = vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
      const error = vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
      const { run, set } = createCli();
      try {
        await set(
          oauthServer(`${fixture.issuer}/mcp`, {
            clientId,
            issuer,
            clientSecret: secretRef,
            redirectUrl: `${fixture.issuer}/occupied`,
          }),
        );
        log.mockClear();
        const start = run("login", "fixture");
        if (found) {
          await start;
          expect(log).toHaveBeenCalledWith(expect.stringContaining(`${issuer}/authorize?`));
          expect(error).not.toHaveBeenCalled();
        } else {
          await expect(start).rejects.toMatchObject({ code: 1 });
          expect(log).not.toHaveBeenCalled();
          const reported = error.mock.calls.map(([line]) => String(line)).join("\n");
          expect(reported).toContain(
            "the discovered issuer does not match the configured OAuth issuer",
          );
          expect(reported.includes("did not provide protected-resource metadata")).toBe(!published);
          expect(reported.includes("Check oauth.issuer against the client registration")).toBe(
            published,
          );
          expect(reported).not.toContain(clientSecret);
        }
        expect(fixture.tokenRequests).toEqual([]);
      } finally {
        vi.unstubAllEnvs();
        await fixture.close();
      }
    });
  },
);

it.each([false, true])("logs in and probes (pre-registered client: %s)", async (registered) => {
  await withTempHome(`openclaw-mcp-login-${randomUUID()}-`, async () => {
    const fixture = await startOAuthFixture({ registered });
    const oauth = registered ? { clientId, issuer: fixture.issuer, clientSecret: secretRef } : {};
    try {
      const identity = { ...operatorMcpOAuthIdentity("fixture", `${fixture.issuer}/mcp`), oauth };
      const expectAuth = (state: string) =>
        expect(readMcpOAuthCredentialsStatus(identity)).resolves.toMatchObject({ state });
      const callbackPort = await getFreePort();
      const redirectUrl = `http://127.0.0.1:${callbackPort}/oauth/callback`;
      const logs: string[] = [];
      const authorizationUrl = createDeferred<string>();
      vi.spyOn(defaultRuntime, "log").mockImplementation((line) => {
        const text = String(line);
        logs.push(text);
        if (text.startsWith(`${fixture.issuer}/authorize`)) {
          authorizationUrl.resolve(text);
        }
      });
      const { run, set } = createCli();
      await set(oauthServer(`${fixture.issuer}/mcp`, { ...oauth, redirectUrl }));
      if (registered) {
        vi.stubEnv(secretRef.id, undefined);
        const stderr = vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
        await expect(run("login", "fixture")).rejects.toMatchObject({ code: 1 });
        expect(stderr).toHaveBeenCalledWith(expect.stringContaining(secretRef.id));
        expect(stderr).toHaveBeenCalledWith(
          expect.stringMatching(/set .*environment variable.*try signing in again/i),
        );
        vi.stubEnv(secretRef.id, clientSecret);
      }
      logs.length = 0;

      const browser = authorizationUrl.promise.then(async (url) => {
        const response = await fetch(url);
        return { status: response.status, body: await response.text() };
      });
      const [browserResponse] = await Promise.all([browser, run("login", "fixture")]);
      expect(logs.some((line) => line.includes("Waiting for the browser"))).toBe(true);
      expect(browserResponse).toEqual({
        status: 200,
        body: expect.stringContaining("Authorization received"),
      });

      await expectAuth("authorized");
      if (registered) {
        const row = withOpenClawStateDatabaseReadOnly(({ db }) =>
          db.prepare("SELECT store_json FROM mcp_oauth_stores").get(),
        );
        expect(JSON.stringify(row)).not.toContain(clientSecret);
      }
      expect(fixture.exchange()).toMatchObject({
        tokenRedirectUri: redirectUrl,
        tokenVerifier: expect.any(String),
      });
      expect(logs).toContain('MCP OAuth credentials saved for "fixture".');

      logs.length = 0;
      await run("probe", "fixture");
      expect(logs).toContain("- fixture: 1 tools, Codex approval auto");
      const requests = fixture.mcpRequests();
      expect(requests.map((request) => JSON.parse(request.body).method)).toEqual([
        "server/discover",
        "server/discover",
        "initialize",
        "notifications/initialized",
        "tools/list",
      ]);
      expect(requests[0]?.body).toBe(requests[1]?.body);
      for (const request of requests) {
        expect(request.headers["content-length"]).toBe(String(Buffer.byteLength(request.body)));
        expect(request.headers["transfer-encoding"]).toBeUndefined();
      }
      expect(requests[0]?.headers.authorization).toBe("Bearer fixture-access-token");
      expect(requests.slice(1).map((request) => request.headers.authorization)).toEqual(
        Array(4).fill("Bearer fixture-refreshed-access-token"),
      );
      const discover = vi.spyOn(gatewayLock, "readActiveGatewayLockIdentity").mockResolvedValue({
        pid: process.pid,
        ownerId: "synthetic-other-process-owner",
        createdAt: new Date(0).toISOString(),
        port: 1,
      });
      const requestCount = fixture.mcpRequests().length;
      try {
        for (const args of [
          ["probe", "fixture"],
          ["doctor", "fixture", "--probe"],
        ]) {
          await expect(run(...args)).rejects.toMatchObject({
            code: "OWNER_UNAVAILABLE",
            message: expect.stringContaining("stop the Gateway"),
          });
        }
        expect(fixture.mcpRequests()).toHaveLength(requestCount);
        await expectAuth("authorized");
        await run("doctor", "fixture");
      } finally {
        discover.mockRestore();
      }
      await run("logout", "fixture");
      await expectAuth("unauthenticated");
      await expect(fetch(redirectUrl)).rejects.toThrow();
    } finally {
      vi.unstubAllEnvs();
      await fixture.close();
    }
  });
});
