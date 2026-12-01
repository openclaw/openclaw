import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:http";
import { text as readBody } from "node:stream/consumers";
import { Command } from "commander";
import { afterEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { createMcpProbeFixture } from "../agents/agent-bundle-mcp-probe.test-support.js";
import {
  operatorMcpOAuthIdentity,
  requesterMcpOAuthIdentity,
} from "../agents/mcp-oauth-identity.js";
import { readMcpOAuthPendingAuthorization } from "../agents/mcp-oauth-store.js";
import { readMcpOAuthCredentialsStatus } from "../agents/mcp-oauth.js";
import { seedMcpOAuthStoreForTest } from "../agents/mcp-oauth.test-support.js";
import { withTempHome } from "../config/home-env.test-harness.js";
import * as gatewayCall from "../gateway/call.js";
import * as gatewayLock from "../infra/gateway-lock.js";
import { captureGatewayStateOwner } from "../infra/gateway-state-owner.js";
import { defaultRuntime } from "../runtime.js";
import { withOpenClawStateDatabaseReadOnly } from "../state/openclaw-state-db-readonly.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
} from "../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { getFreePort } from "../test-utils/ports.js";
import { registerMcpCli } from "./mcp-cli.js";
import { runCliWithExitFinalization } from "./one-shot-exit.js";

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
});
const oauthServer = (url: string, oauth?: object) => ({
  url,
  transport: "streamable-http",
  auth: "oauth",
  ...(oauth ? { oauth } : {}),
});

type FixtureTokenRequest = {
  grantType: string | null;
  authorization?: string;
  clientId: string | null;
  clientSecret: string | null;
};

async function startOAuthFixture(
  options: {
    registration?: boolean;
    rejectRegistration?: boolean;
    tokenAuthMethods?: string[];
    client?: { id: string; secret: string };
  } = {},
) {
  let issuer = "";
  const registrations: unknown[] = [];
  const tokenRequests: FixtureTokenRequest[] = [];
  const authorizeRequests: URLSearchParams[] = [];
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
        ...(options.registration === false ? {} : { registration_endpoint: `${issuer}/register` }),
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        token_endpoint_auth_methods_supported: options.tokenAuthMethods ?? ["none"],
        code_challenge_methods_supported: ["S256"],
        authorization_response_iss_parameter_supported: true,
      });
    }
    if (url.pathname === "/register" && request.method === "POST") {
      if (options.rejectRegistration) {
        return reply(
          { error: "invalid_client_metadata", error_description: "private detail" },
          400,
        );
      }
      const metadata = JSON.parse(await readBody(request)) as { redirect_uris?: string[] };
      registrations.push(metadata);
      const redirectUris = metadata.redirect_uris?.map((value) => {
        const redirect = new URL(value);
        redirect.port = "";
        return redirect.href;
      });
      return reply({ ...metadata, redirect_uris: redirectUris, client_id: "fixture-client" }, 201);
    }
    if (url.pathname === "/authorize") {
      authorizeRequests.push(url.searchParams);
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
      const form = new URLSearchParams(await readBody(request));
      tokenRequests.push({
        grantType: form.get("grant_type"),
        authorization: request.headers.authorization,
        clientId: form.get("client_id"),
        clientSecret: form.get("client_secret"),
      });
      const client = options.client;
      if (client) {
        const basic = `Basic ${Buffer.from(`${client.id}:${client.secret}`).toString("base64")}`;
        const authenticated =
          request.headers.authorization === basic ||
          (form.get("client_id") === client.id && form.get("client_secret") === client.secret);
        if (!authenticated) {
          return reply({ error: "invalid_client" }, 401);
        }
      }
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
      if (mcpRequests.length === 1) {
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
    registrations: () => registrations,
    tokenRequests: () => tokenRequests,
    authorizeRequests: () => authorizeRequests,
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
          tokens: { access_token: identity.principal, token_type: "Bearer" },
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

it("reports a rejected client registration before offering a sign-in URL", async () => {
  await withTempHome("openclaw-mcp-registration-", async () => {
    const fixture = await startOAuthFixture({ rejectRegistration: true });
    try {
      const { run, set } = createCli();
      await set(oauthServer(`${fixture.issuer}/mcp`));
      const log = vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
      const error = vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
      await expect(run("login", "fixture")).rejects.toMatchObject({ code: 1 });
      expect(error).toHaveBeenCalledExactlyOnceWith(
        `OAuth server rejected dynamic client registration for "fixture" (HTTP 400): invalid_client_metadata. Check the provider's client registration settings before retrying.`,
      );
      expect(log).not.toHaveBeenCalled();
    } finally {
      await fixture.close();
    }
  });
});

it("logs in and probes through the CLI with a portless loopback registration", async () => {
  await withTempHome(`openclaw-mcp-login-${randomUUID()}-`, async () => {
    const fixture = await startOAuthFixture();
    try {
      const identity = operatorMcpOAuthIdentity("fixture", `${fixture.issuer}/mcp`);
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
      await set(oauthServer(`${fixture.issuer}/mcp`, { redirectUrl }));
      logs.length = 0;

      // Drive the browser from the published URL, not a polling deadline that
      // can abandon login while discovery still owns the temporary state.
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
      // Probes still require offline custody because they may refresh credentials.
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
      await fixture.close();
    }
  });
});

const PRE_REGISTERED_CLIENT = {
  id: "fixture-pre-registered",
  secret: "fixture-client-secret-value",
};
const PRE_REGISTERED_SECRET_ENV = "OPENCLAW_FIXTURE_MCP_CLIENT_SECRET";

function readRawMcpOAuthRows(): string {
  return withOpenClawStateDatabaseReadOnly(({ db }) =>
    JSON.stringify(db.prepare("SELECT * FROM mcp_oauth_stores").all()),
  );
}

it.each([
  { method: "client_secret_post", registration: false },
  // A configured client wins even when the server also offers dynamic registration.
  { method: "client_secret_basic", registration: true },
])(
  "signs in with a pre-registered client ($method, registration endpoint: $registration)",
  async ({ method, registration }) => {
    await withTempHome(`openclaw-mcp-preregistered-${randomUUID()}-`, async () => {
      const fixture = await startOAuthFixture({
        registration,
        tokenAuthMethods: [method],
        client: PRE_REGISTERED_CLIENT,
      });
      vi.stubEnv(PRE_REGISTERED_SECRET_ENV, PRE_REGISTERED_CLIENT.secret);
      try {
        const identity = operatorMcpOAuthIdentity("fixture", `${fixture.issuer}/mcp`);
        const redirectUrl = `http://127.0.0.1:${await getFreePort()}/oauth/callback`;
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
        await set(
          oauthServer(`${fixture.issuer}/mcp`, {
            redirectUrl,
            clientId: PRE_REGISTERED_CLIENT.id,
            issuer: fixture.issuer,
            clientSecret: { source: "env", provider: "default", id: PRE_REGISTERED_SECRET_ENV },
            authorizationParams: { access_type: "offline", prompt: "consent" },
          }),
        );
        logs.length = 0;

        const browser = authorizationUrl.promise.then((url) => fetch(url));
        await Promise.all([browser, run("login", "fixture")]);
        expect(logs).toContain('MCP OAuth credentials saved for "fixture".');
        await expect(readMcpOAuthCredentialsStatus(identity)).resolves.toMatchObject({
          state: "authorized",
        });

        expect(fixture.registrations()).toEqual([]);
        const authorize = fixture.authorizeRequests()[0];
        expect(authorize?.get("client_id")).toBe(PRE_REGISTERED_CLIENT.id);
        expect(authorize?.get("redirect_uri")).toBe(redirectUrl);
        expect(authorize?.get("code_challenge_method")).toBe("S256");
        expect(authorize?.get("code_challenge")).toEqual(expect.any(String));
        expect(authorize?.get("access_type")).toBe("offline");
        expect(authorize?.getAll("prompt")).toEqual(["consent"]);
        const basic = `Basic ${Buffer.from(
          `${PRE_REGISTERED_CLIENT.id}:${PRE_REGISTERED_CLIENT.secret}`,
        ).toString("base64")}`;
        const expectedClientAuth =
          method === "client_secret_basic"
            ? { authorization: basic, clientSecret: null }
            : {
                authorization: undefined,
                clientId: PRE_REGISTERED_CLIENT.id,
                clientSecret: PRE_REGISTERED_CLIENT.secret,
              };
        expect(fixture.tokenRequests()).toEqual([
          expect.objectContaining({ grantType: "authorization_code", ...expectedClientAuth }),
        ]);
        expect(readRawMcpOAuthRows()).toContain(PRE_REGISTERED_CLIENT.id);
        expect(readRawMcpOAuthRows()).not.toContain(PRE_REGISTERED_CLIENT.secret);

        // The fixture rejects the first resource request, forcing a leased refresh.
        logs.length = 0;
        await run("probe", "fixture");
        expect(logs).toContain("- fixture: 1 tools, Codex approval auto");
        expect(fixture.tokenRequests()).toEqual([
          expect.objectContaining({ grantType: "authorization_code", ...expectedClientAuth }),
          expect.objectContaining({ grantType: "refresh_token", ...expectedClientAuth }),
        ]);
        expect(fixture.mcpRequests().at(-1)?.headers.authorization).toBe(
          "Bearer fixture-refreshed-access-token",
        );
        expect(fixture.registrations()).toEqual([]);
        expect(readRawMcpOAuthRows()).not.toContain(PRE_REGISTERED_CLIENT.secret);
        expect(logs.join("\n")).not.toContain(PRE_REGISTERED_CLIENT.secret);
      } finally {
        vi.unstubAllEnvs();
        await fixture.close();
      }
    });
  },
);

it("names the config path when a pre-registered client secret cannot be resolved", async () => {
  await withTempHome(`openclaw-mcp-preregistered-missing-${randomUUID()}-`, async () => {
    const fixture = await startOAuthFixture({
      registration: false,
      tokenAuthMethods: ["client_secret_basic"],
      client: PRE_REGISTERED_CLIENT,
    });
    vi.stubEnv(PRE_REGISTERED_SECRET_ENV, "");
    try {
      const errors: string[] = [];
      vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
      vi.spyOn(defaultRuntime, "error").mockImplementation((line) => errors.push(String(line)));
      const { run, set } = createCli();
      await set(
        oauthServer(`${fixture.issuer}/mcp`, {
          clientId: PRE_REGISTERED_CLIENT.id,
          issuer: fixture.issuer,
          clientSecret: { source: "env", provider: "default", id: PRE_REGISTERED_SECRET_ENV },
        }),
      );
      const failure: unknown = await run("login", "fixture").then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(failure).toBeDefined();
      const output = [...errors, failure instanceof Error ? failure.message : ""].join("\n");
      expect(output).toContain("mcp.servers.fixture.oauth.clientSecret");
      expect(output).toContain(PRE_REGISTERED_SECRET_ENV);
      expect(fixture.authorizeRequests()).toEqual([]);
      expect(fixture.tokenRequests()).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
      await fixture.close();
    }
  });
});

it("still probes healthy servers when one client secret cannot be resolved", async () => {
  await withTempHome(`openclaw-mcp-probe-secret-${randomUUID()}-`, async () => {
    const tempDirs: string[] = [];
    const docs = (await createMcpProbeFixture(tempDirs)).config().mcp?.servers?.healthy;
    vi.stubEnv(PRE_REGISTERED_SECRET_ENV, "");
    try {
      const json: unknown[] = [];
      vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
      vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
      vi.spyOn(defaultRuntime, "writeJson").mockImplementation((value) => json.push(value));
      const { run } = createCli();
      await run("set", "docs", JSON.stringify(docs));
      await run(
        "set",
        "calendar",
        JSON.stringify(
          oauthServer("https://calendar.example.test/mcp", {
            clientId: PRE_REGISTERED_CLIENT.id,
            issuer: "https://auth.example.test",
            clientSecret: { source: "env", provider: "default", id: PRE_REGISTERED_SECRET_ENV },
          }),
        ),
      );

      const invocationExitCode = process.exitCode;
      await runCliWithExitFinalization({
        run: () => run("probe", "--json").then(() => undefined),
        onError: (error) => {
          throw error;
        },
      });
      expect(process.exitCode).toBe(1);
      process.exitCode = invocationExitCode;
      expect(json.at(-1)).toMatchObject({
        servers: { docs: { tools: 1 } },
        tools: ["docs__probe"],
        diagnostics: [
          {
            serverName: "calendar",
            message: expect.stringContaining(
              `mcp.servers.calendar.oauth.clientSecret (env:default:${PRE_REGISTERED_SECRET_ENV})`,
            ),
          },
        ],
      });
      expect(json.at(-1)).not.toHaveProperty("servers.calendar");
    } finally {
      vi.unstubAllEnvs();
      await Promise.all(tempDirs.map((dir) => fs.rm(dir, { recursive: true, force: true })));
    }
  });
});
