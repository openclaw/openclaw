import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:http";
import path from "node:path";
import { text as readBody } from "node:stream/consumers";
import { Command } from "commander";
import { afterEach, expect, it, vi } from "vitest";
import { GatewayClientRequestError } from "../../packages/gateway-client/src/request-error.js";
import { createDeferred } from "../../test/helpers/promise.js";
import {
  operatorMcpOAuthIdentity,
  requesterMcpOAuthIdentity,
} from "../agents/mcp-oauth-identity.js";
import { readMcpOAuthPendingAuthorization } from "../agents/mcp-oauth-store.js";
import { readMcpOAuthCredentialsStatus } from "../agents/mcp-oauth.js";
import { seedMcpOAuthStoreForTest } from "../agents/mcp-oauth.test-support.js";
import { withTempHome } from "../config/home-env.test-harness.js";
import { resolveStateDir } from "../config/paths.js";
import * as gatewayCall from "../gateway/call.js";
import * as gatewayLock from "../infra/gateway-lock.js";
import { captureGatewayStateOwner } from "../infra/gateway-state-owner.js";
import { enableConsoleCapture } from "../logging/console.js";
import { flushLogger, setLoggerOverride } from "../logging/logger.js";
import { loggingState } from "../logging/state.js";
import {
  captureConsoleSnapshot,
  restoreConsoleSnapshot,
} from "../logging/test-helpers/console-snapshot.js";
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

async function startOAuthFixture({
  rejectRegistration = false,
  grantedScope,
}: { rejectRegistration?: boolean; grantedScope?: string } = {}) {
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
        token_endpoint_auth_methods_supported: ["none"],
        code_challenge_methods_supported: ["S256"],
        authorization_response_iss_parameter_supported: true,
      });
    }
    if (url.pathname === "/register" && request.method === "POST") {
      if (rejectRegistration) {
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
      return reply({
        ...oauthTokens("fixture-access-token", "fixture-refresh-token"),
        scope: grantedScope,
      });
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
  };
}

afterEach(async () => {
  await closeOpenClawStateDatabaseAsync();
  closeOpenClawStateDatabaseForTest();
  vi.restoreAllMocks();
});

function captureCliLoginOutput(onLine?: (line: string) => void) {
  const snapshot = captureConsoleSnapshot();
  const { consolePatched, rawConsole } = loggingState;
  const logFile = path.join(resolveStateDir(), "cli-sign-in.log");
  setLoggerOverride({ level: "info", consoleStyle: "pretty", file: logFile });
  loggingState.consolePatched = false;
  const output: string[] = [];
  vi.spyOn(console, "log").mockImplementation((line) => {
    output.push(String(line));
    onLine?.(String(line));
  });
  const error = vi.spyOn(console, "error").mockImplementation((line) => {
    output.push(String(line));
  });
  enableConsoleCapture();
  return {
    error,
    output,
    async logs() {
      await flushLogger();
      return readFile(logFile, "utf8");
    },
    [Symbol.dispose]() {
      restoreConsoleSnapshot(snapshot);
      Object.assign(loggingState, { consolePatched, rawConsole });
      setLoggerOverride(null);
    },
  };
}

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

it("reports a saved grant outside strictScope as needing sign-in", async () => {
  await withTempHome(`openclaw-mcp-strict-status-${randomUUID()}-`, async () => {
    const json: unknown[] = [];
    vi.spyOn(defaultRuntime, "writeJson").mockImplementation((value) => json.push(value));
    vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
    const url = "https://mcp.example.com/rpc";
    const oauth = { scope: "docs.read", strictScope: true };
    const { run, set } = createCli();
    await set(oauthServer(url, oauth));
    const seed = (scope: string) =>
      seedMcpOAuthStoreForTest(operatorMcpOAuthIdentity("fixture", url).storeKey, {
        tokens: { ...oauthTokens("fixture-access"), scope },
      });
    seed("docs.read docs.write");
    await run("status", "--json");
    expect(json.at(-1)).toMatchObject({
      servers: [
        {
          authStatus: {
            hasTokens: true,
            requiresAuthorization: true,
            state: "requires-authorization",
          },
        },
      ],
    });
    await run("doctor", "--json");
    expect(json.at(-1)).toMatchObject({
      servers: [
        {
          issues: [
            {
              message: expect.stringContaining(
                "OAuth credentials require additional authorization",
              ),
            },
          ],
        },
      ],
    });
    seed("docs.read");
    await run("status", "--json");
    expect(json.at(-1)).toMatchObject({ servers: [{ authStatus: { state: "authorized" } }] });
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
      .mockResolvedValueOnce({ serverName: "fixture" })
      .mockResolvedValueOnce({
        status: "redirect",
        serverName: "fixture",
        authorizationUrl: "https://accounts.example.com/authorize?state=agent-state",
        redirectUrl: "http://127.0.0.1:18789/oauth/mcp/callback",
        usesPublicOrigin: true,
      })
      .mockRejectedValueOnce(
        new GatewayClientRequestError({
          code: "INVALID_REQUEST",
          message: "The sign-in service refused the scope.",
          details: { mcpOAuthScopeNames: '"acme-tenant-4711.docs.write"' },
        }),
      );
    const log = vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
    const { run } = createCli();
    await withEnvAsync({ OPENCLAW_SHELL: undefined }, () => run("login", "fixture"));
    const agentHint = expect.stringContaining('connectMcpServer "fixture"');
    expect(log).not.toHaveBeenCalledWith(agentHint);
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
    await withEnvAsync({ OPENCLAW_SHELL: "exec" }, () => run("login", "fixture"));
    expect(log).toHaveBeenCalledWith(agentHint);

    using capture = captureCliLoginOutput();
    console.log("CLI capture marker");
    await expect(run("login", "fixture", "--callback-url", callbackUrl)).rejects.toMatchObject({
      code: 1,
    });
    expect(capture.error).toHaveBeenCalledExactlyOnceWith(
      'The sign-in service refused the scope. Scope names: "acme-tenant-4711.docs.write".',
    );
    const captured = await capture.logs();
    expect(captured).toContain("CLI capture marker");
    expect(captured).not.toContain("acme-tenant-4711");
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

it.each(["browser return", "--code"] as const)(
  "names the refused scope when a sign-in finished by %s is granted more than strictScope allows",
  async (finish) => {
    await withTempHome(`openclaw-mcp-strict-login-${randomUUID()}-`, async () => {
      const fixture = await startOAuthFixture({
        grantedScope: "docs.read acme-tenant-4711.docs.write",
      });
      try {
        const authorizationUrl = createDeferred<string>();
        using capture = captureCliLoginOutput((line) => {
          if (line.startsWith(`${fixture.issuer}/authorize`)) {
            authorizationUrl.resolve(line);
          }
        });
        const redirectUrl =
          finish === "--code"
            ? "https://gateway.example.com/oauth/callback"
            : `http://127.0.0.1:${await getFreePort()}/oauth/callback`;
        const { run, set } = createCli();
        await set(
          oauthServer(`${fixture.issuer}/mcp`, {
            scope: "docs.read",
            strictScope: true,
            redirectUrl,
          }),
        );

        const started = run("login", "fixture");
        let finished = started;
        if (finish === "--code") {
          await started;
          const approval = await fetch(await authorizationUrl.promise, { redirect: "manual" });
          const callback = new URL(approval.headers.get("location") ?? "").searchParams;
          finished = run(
            "login",
            "fixture",
            "--code",
            callback.get("code") ?? "",
            "--issuer",
            callback.get("iss") ?? "",
          );
        } else {
          void authorizationUrl.promise.then((url) => fetch(url));
        }

        await expect(finished).rejects.toMatchObject({ code: 1 });
        expect(capture.error).toHaveBeenCalledExactlyOnceWith(
          'The sign-in service for MCP server "fixture" granted an OAuth scope that `oauth.strictScope` does not allow. The new token was not saved. An operator can add the scope to `oauth.scope`, or limit what the service grants, and then sign in again. Scope names: "acme-tenant-4711.docs.write".',
        );
        await expect(
          readMcpOAuthCredentialsStatus(
            operatorMcpOAuthIdentity("fixture", `${fixture.issuer}/mcp`),
          ),
        ).resolves.toMatchObject({ state: "unauthenticated" });
        const { tokenVerifier } = fixture.exchange();
        expect(tokenVerifier).toEqual(expect.any(String));
        const log = await capture.logs();
        expect(
          log.split("\n").filter((line) => line.includes("OAuth scope limit: The sign-in service")),
        ).toHaveLength(1);
        expect(log).not.toMatch(/acme-tenant-4711|Scope names:|\/authorize\?/);
        for (const secret of [
          "fixture-code",
          "fixture-access-token",
          "fixture-refresh-token",
          tokenVerifier,
        ]) {
          expect(capture.output.join("\n") + log).not.toContain(secret);
        }
      } finally {
        await fixture.close();
      }
    });
  },
);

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
