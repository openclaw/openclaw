import { createHash, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:http";
import { text as readBody } from "node:stream/consumers";
import { Command } from "commander";
import { afterEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { resolveMcpConnectSurface } from "../agents/agent-bundle-mcp-operator-connect.js";
import { createSessionMcpRuntime } from "../agents/agent-bundle-mcp-runtime.js";
import { buildCodexUserMcpServersThreadConfigPatchForRuntime } from "../agents/cli-runner/bundle-mcp-codex.js";
import { readMcpConnectAction } from "../agents/mcp-connect-action.js";
import {
  operatorMcpOAuthIdentity,
  requesterMcpOAuthIdentity,
} from "../agents/mcp-oauth-identity.js";
import { readMcpOAuthPendingAuthorization, readMcpOAuthStore } from "../agents/mcp-oauth-store.js";
import { readMcpOAuthCredentialsStatus } from "../agents/mcp-oauth.js";
import { seedMcpOAuthStoreForTest } from "../agents/mcp-oauth.test-support.js";
import { resetMcpStartupBackoff } from "../agents/mcp-startup-backoff.js";
import { withTempHome } from "../config/home-env.test-harness.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import * as gatewayCall from "../gateway/call.js";
import { handleMcpOAuthCallback } from "../gateway/mcp-oauth-callback.js";
import { createRequest, createResponse } from "../gateway/server-http.test-harness.js";
import * as gatewayLock from "../infra/gateway-lock.js";
import { captureGatewayStateOwner } from "../infra/gateway-state-owner.js";
import { defaultRuntime } from "../runtime.js";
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

async function startOAuthFixture({ rejectRegistration = false, registered = false } = {}) {
  let issuer = "";
  let codeChallenge: string | undefined;
  let tokenRedirectUri: string | undefined;
  let tokenVerifier: string | undefined;
  const mcpRequests: Array<Pick<IncomingMessage, "headers"> & { body: string }> = [];
  const handleRequest = async (request: IncomingMessage, response: ServerResponse) => {
    const url = new URL(request.url ?? "/", issuer);
    const reply = (body: unknown, status = 200) => sendJson(response, body, status);
    if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
      return reply({ resource: `${issuer}/mcp`, authorization_servers: [issuer] });
    }
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      return reply({
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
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
  const server = createServer((request, response) => {
    void handleRequest(request, response).catch((error: unknown) => {
      response.destroy(error instanceof Error ? error : new Error("OAuth fixture failed"));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const close = () =>
    new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  const address = server.address();
  if (!address || typeof address === "string") {
    await close();
    throw new Error("OAuth fixture did not bind a TCP address");
  }
  issuer = `http://127.0.0.1:${address.port}`;
  return {
    issuer,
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
      toolOverrides,
    });
    const other = createSessionMcpRuntime({ cfg, workspaceDir, sessionId: "unselected" });
    try {
      vi.stubEnv(secretRef.id, clientSecret);
      const owner = { cfg, senderIsOwner: true, chatType: "direct" };
      const unselected = await resolveMcpConnectSurface(other, await other.getCatalog(), owner);
      expect(unselected.createExecute("fixture")).toBeUndefined();
      const selected = await resolveMcpConnectSurface(runtime, await runtime.getCatalog(), {
        ...owner,
        toolOverrides,
      });
      const connect =
        selected.createExecute("fixture") ?? expect.fail("Missing owner sign-in tool");
      const link =
        readMcpConnectAction(await connect("sign-in", {})) ?? expect.fail("Missing sign-in button");
      const consent = await fetch(link.authorizationUrl, { redirect: "manual" });
      const callback = new URL(consent.headers.get("location")!);
      const response = createResponse();
      await handleMcpOAuthCallback(
        createRequest({ path: callback.pathname + callback.search }),
        response.res,
        { config: cfg, log: { warn: vi.fn() } },
      );
      expect(response.res.statusCode).toBe(200);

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

const missingSecret = `Set the missing environment variable ${secretRef.id}`;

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

const validBearer = { expiresInMs: 3_600_000 };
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
