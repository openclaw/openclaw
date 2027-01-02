import { readFile } from "node:fs/promises";
import path from "node:path";
import { text } from "node:stream/consumers";
import { expectDefined } from "@openclaw/normalization-core";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { beforeAll, describe, expect, it } from "vitest";
import { GATEWAY_CLIENT_CAPS } from "../../packages/gateway-protocol/src/client-info.js";
import type {
  McpAuthLoginLinkResult,
  McpAuthStatusResult,
} from "../../packages/gateway-protocol/src/index.js";
import {
  clearMcpOAuthCredentials,
  readMcpOAuthCredentialsStatus,
  resolveMcpOAuthAccessToken,
} from "../agents/mcp-oauth.js";
import { seedMcpOAuthStoreForTest } from "../agents/mcp-oauth.test-support.js";
import { resolveStateDir } from "../config/paths.js";
import { isVerbose, setVerbose } from "../global-state.js";
import { flushLogger, setLoggerOverride } from "../logging/logger.js";
import { installMcpAuthLoginSuite } from "./server.mcp-auth-login.test-support.js";
import { connectOk, rpcReq } from "./test-helpers.server.js";
import { getGatewayWsLogStyle, setGatewayWsLogStyle } from "./ws-logging.js";

const publishedStatusSchema = Type.Object(
  {
    servers: Type.Array(
      Type.Object(
        {
          serverName: Type.String({ minLength: 1 }),
          state: Type.Union([
            Type.Literal("authorized"),
            Type.Literal("requires-authorization"),
            Type.Literal("pending-authorization"),
            Type.Literal("unauthenticated"),
          ]),
        },
        { additionalProperties: false },
      ),
    ),
    recheckAfterMs: Type.Optional(Type.Integer({ minimum: 1 })),
  },
  { additionalProperties: false },
);

describe("registered mcp.authLogin shared links", () => {
  const suite = installMcpAuthLoginSuite();
  const { identity, store, begin, callback, terminal } = suite;
  let gateway: typeof suite.gateway;
  let owner: typeof suite.owner;
  let readOnly: typeof suite.readOnly;
  beforeAll(() => {
    ({ gateway, owner, readOnly } = suite);
  });

  it("authorizes a shared link without a browser and reports only matching saved sign-ins to readers", async () => {
    await clearMcpOAuthCredentials(identity());
    const cli = await gateway.openWs();
    try {
      const hello = await connectOk(cli, { scopes: ["operator.admin"] });
      expect(hello).toMatchObject({
        features: { methods: expect.arrayContaining(["mcp.authLogin"]) },
      });
      expect((await rpcReq(readOnly, "mcp.authLogin", { serverName: "docs" })).ok).toBe(false);
      const started = await rpcReq<McpAuthLoginLinkResult>(cli, "mcp.authLogin", {
        serverName: "docs",
      });
      expect(started.ok, JSON.stringify(started.error)).toBe(true);
      const link = expectDefined(started.payload, "sign-in link result");
      if (link.status !== "redirect") {
        throw new Error("Expected a sign-in link");
      }
      expect(link.redirectUrl).toBe(`http://127.0.0.1:${gateway.port}/oauth/mcp/callback`);
      const authorization = new URL(link.authorizationUrl);
      suite.expectedChallenge = expectDefined(
        authorization.searchParams.get("code_challenge"),
        "PKCE challenge",
      );
      const repeated = await rpcReq<McpAuthLoginLinkResult>(cli, "mcp.authLogin", {
        serverName: "docs",
      });
      expect(repeated.payload).toEqual(link);
      const redirect = new URL(link.redirectUrl);
      redirect.searchParams.set(
        "state",
        expectDefined(authorization.searchParams.get("state"), "OAuth state"),
      );
      redirect.searchParams.set("code", "fixture-code");
      const response = await fetch(redirect);
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("You can close this tab and return to the chat.");
      const saved = await store();
      expect(saved.tokens?.access_token).toBe("fixture-access");
      expect((await fetch(redirect)).status).toBe(404);
      const requestCount = suite.requests.length;
      expect((await rpcReq(readOnly, "mcp.authStatus", {})).payload).toEqual({
        servers: [{ serverName: "docs", state: "authorized" }],
      });
      expect((await rpcReq(readOnly, "mcp.authStatus", { probe: true })).error?.code).toBe(
        "INVALID_REQUEST",
      );
      expect(suite.requests).toHaveLength(requestCount);
    } finally {
      cli.close();
    }
  });

  it("schedules a relative recheck when requests will stop accepting a nonrenewable grant", async () => {
    const expiresAt = Date.now() + 600_000;
    seedMcpOAuthStoreForTest(identity().storeKey, {
      tokens: {
        access_token: "fixture-access",
        token_type: "Bearer",
        issuer: "https://auth.example.test",
      },
      tokenExpiresAt: expiresAt,
    });
    try {
      const before = Date.now();
      const result = await rpcReq<McpAuthStatusResult>(readOnly, "mcp.authStatus", {});
      expect(result.ok, JSON.stringify(result.error)).toBe(true);
      const delay = result.payload?.recheckAfterMs;
      expect(delay).toBeGreaterThanOrEqual(expiresAt - 30_000 - Date.now());
      expect(delay).toBeLessThanOrEqual(expiresAt - 30_000 - before);
    } finally {
      await clearMcpOAuthCredentials(identity());
    }
  });

  it("can sign in again while a nonrenewable bearer is inside the request safety window", async () => {
    const tokens = {
      access_token: "old-access",
      token_type: "Bearer",
      expires_in: 3600,
      issuer: "https://auth.example.test",
    };
    const tokenExpiresAt = Date.now() + 15_000;
    seedMcpOAuthStoreForTest(identity().storeKey, { tokens, tokenExpiresAt });
    await expect(resolveMcpOAuthAccessToken({ identity: identity() })).rejects.toThrow(
      "expired OAuth credentials",
    );
    expect((await rpcReq(readOnly, "mcp.authStatus", {})).payload).toEqual({
      servers: [{ serverName: "docs", state: "requires-authorization" }],
    });
    const started = await begin();
    try {
      expect((await callback(started.state, "error=access_denied")).status).toBe(400);
      const pending = await store();
      expect([pending.tokens, pending.tokenExpiresAt]).toEqual([tokens, tokenExpiresAt]);
      expect((await callback(started.state)).status).toBe(200);
      expect(await terminal(started.sessionId)).toMatchObject({ status: "done" });
      expect((await store()).tokens?.access_token).toBe("fixture-access");
    } finally {
      await rpcReq(owner, "wizard.cancel", { sessionId: started.sessionId });
    }
  });

  it("replaces refreshable credentials saved without an issuer through sign-in", async () => {
    // Saved before the SDK stamped issuers: unexpired and refreshable, but unbound.
    seedMcpOAuthStoreForTest(identity().storeKey, {
      tokens: {
        access_token: "legacy-access",
        refresh_token: "legacy-refresh",
        token_type: "Bearer",
      },
      tokenExpiresAt: Date.now() + 600_000,
      clientInformation: { client_id: "legacy-client" },
    });
    expect((await rpcReq(readOnly, "mcp.authStatus", {})).payload).toEqual({
      servers: [{ serverName: "docs", state: "requires-authorization" }],
    });
    const started = await begin();
    try {
      expect((await callback(started.state)).status).toBe(200);
      expect(await terminal(started.sessionId)).toMatchObject({ status: "done" });
      expect((await store()).tokens).toMatchObject({
        access_token: "fixture-access",
        issuer: expect.any(String),
      });
    } finally {
      await rpcReq(owner, "wizard.cancel", { sessionId: started.sessionId });
    }
  });

  it("completes a shared sign-in from a pasted redirect URL", async () => {
    await clearMcpOAuthCredentials(identity());
    const started = await rpcReq<McpAuthLoginLinkResult>(owner, "mcp.authLogin", {
      serverName: "docs",
    });
    const link = expectDefined(started.payload, "sign-in link result");
    if (link.status !== "redirect") {
      throw new Error("Expected a sign-in link");
    }
    const authorization = new URL(link.authorizationUrl);
    suite.expectedChallenge = expectDefined(
      authorization.searchParams.get("code_challenge"),
      "PKCE challenge",
    );
    const redirect = new URL(link.redirectUrl);
    redirect.searchParams.set(
      "state",
      expectDefined(authorization.searchParams.get("state"), "OAuth state"),
    );
    redirect.searchParams.set("code", "fixture-code");
    const completed = await rpcReq<McpAuthLoginLinkResult>(owner, "mcp.authLogin", {
      serverName: "docs",
      callbackUrl: redirect.href,
    });
    expect(completed).toMatchObject({
      ok: true,
      payload: { status: "authorized", serverName: "docs" },
    });
    expect(await readMcpOAuthCredentialsStatus(identity())).toMatchObject({ state: "authorized" });
  });

  it("enforces strictScope in status, Settings sign-in, and the shared callback", async () => {
    const privateValue = "synthetic-private-value-0123456789";
    await suite.configure({
      ...suite.config,
      oauth: { scope: "docs.read", strictScope: true },
    });
    suite.effects.endpoint = (request, response) => {
      if (request.url !== "/token") {
        return false;
      }
      response.end(
        JSON.stringify({
          access_token: "wide-access",
          token_type: "Bearer",
          scope: `docs.read acme-tenant-4711.docs https://scopes.example/docs.admin?tenant=${privateValue}`,
        }),
      );
      return true;
    };
    seedMcpOAuthStoreForTest(identity().storeKey, {
      tokens: {
        access_token: "saved-access",
        token_type: "Bearer",
        issuer: "https://auth.example.test",
        scope: "docs.read docs.write",
      },
    });
    const logFile = path.join(resolveStateDir(), "scope-refusals.log");
    const priorVerbose = isVerbose();
    const priorStyle = getGatewayWsLogStyle();
    setLoggerOverride({ level: "debug", consoleLevel: "silent", file: logFile });
    try {
      expect((await rpcReq(readOnly, "mcp.authStatus", {})).payload).toEqual({
        servers: [{ serverName: "docs", state: "requires-authorization" }],
      });
      const settings = await begin();
      expect(settings.opened.searchParams.get("scope")).toBe("docs.read");
      expect((await callback(settings.state)).status).toBe(200);
      const refusal =
        'The sign-in service for MCP server "docs" granted an OAuth scope that `oauth.strictScope` does not allow. The new token was not saved. An operator can add the scope to `oauth.scope`, or limit what the service grants, and then sign in again.';
      const operatorRefusal = `${refusal} Scope names: "acme-tenant-4711.docs", "https://scopes.example/docs.admin?***".`;
      expect(await terminal(settings.sessionId)).toMatchObject({
        status: "error",
        error: operatorRefusal,
      });

      const approvedLink = async () => {
        const link = (
          await rpcReq<McpAuthLoginLinkResult>(owner, "mcp.authLogin", { serverName: "docs" })
        ).payload;
        if (link?.status !== "redirect") {
          throw new Error("Expected a sign-in link");
        }
        const authorization = new URL(link.authorizationUrl).searchParams;
        expect(authorization.get("scope")).toBe("docs.read");
        const redirect = new URL(link.redirectUrl);
        redirect.searchParams.set(
          "state",
          expectDefined(authorization.get("state") ?? undefined, "OAuth state"),
        );
        redirect.searchParams.set("code", "fixture-code");
        return redirect.href;
      };
      for (const [verbose, style] of [
        [false, "auto"],
        [true, "auto"],
        [true, "compact"],
        [true, "full"],
      ] as const) {
        setVerbose(verbose);
        setGatewayWsLogStyle(style);
        const pasted = await rpcReq(owner, "mcp.authLogin", {
          serverName: "docs",
          callbackUrl: await approvedLink(),
        });
        expect(pasted.error).toMatchObject({
          message: refusal,
          details: {
            mcpOAuthScopeNames: '"acme-tenant-4711.docs", "https://scopes.example/docs.admin?***"',
          },
        });
      }
      const page = await fetch(await approvedLink());
      expect(page.status).toBe(400);
      const html = await page.text();
      expect(html).toContain("granted an OAuth scope that `oauth.strictScope` does not allow");
      expect(html).not.toMatch(/4711|scopes\.example/);
      expect((await store()).tokens?.access_token).toBe("saved-access");
      await flushLogger();
      const log = await readFile(logFile, "utf8");
      expect(log.match(/MCP sign-in failed for server[^\n]*scope-limit/g)).toHaveLength(1);
      expect(
        log.match(/mcp\.authLogin[^\n]*errorMessage=[^\n]*granted an OAuth scope/g),
      ).toHaveLength(4);
      expect(log).not.toMatch(/4711|scopes\.example|Scope names:/);
    } finally {
      setVerbose(priorVerbose);
      setGatewayWsLogStyle(priorStyle);
      setLoggerOverride({ level: "silent", consoleLevel: "silent" });
      suite.effects.endpoint = undefined;
      await suite.configure();
      await clearMcpOAuthCredentials(identity());
    }
  });

  it("reports a saved grant that lacks an allowed scope only to clients that opted in", async () => {
    await suite.configure({
      ...suite.config,
      oauth: { scope: "docs.read docs.search", strictScope: true },
    });
    let grantedScope = "docs.read";
    suite.effects.endpoint = (request, response) => {
      if (request.url !== "/token") {
        return false;
      }
      response.end(
        JSON.stringify({
          access_token: `access for ${grantedScope}`,
          token_type: "Bearer",
          scope: grantedScope,
        }),
      );
      return true;
    };
    seedMcpOAuthStoreForTest(identity().storeKey, {
      tokens: {
        access_token: "saved-access",
        token_type: "Bearer",
        issuer: "https://auth.example.test",
        scope: "docs.read",
      },
    });
    const optedIn = await gateway.openWs();
    const authorized = { serverName: "docs", state: "authorized" };
    const expectStatus = async (hint: { missingAllowedScopes?: true }) => {
      const published = (await rpcReq(readOnly, "mcp.authStatus", {})).payload;
      expect(published).toEqual({ servers: [authorized] });
      expect(Value.Check(publishedStatusSchema, published)).toBe(true);
      expect((await rpcReq(optedIn, "mcp.authStatus", {})).payload).toEqual({
        servers: [{ ...authorized, ...hint }],
      });
    };
    const partial = { missingAllowedScopes: true } as const;
    const signIn = async () => {
      const prior = (await store()).tokens;
      const settings = await begin();
      expect(settings.opened.searchParams.get("scope")).toBe("docs.read docs.search");
      expect((await store()).tokens).toEqual(prior);
      await expectStatus(partial);
      expect((await callback(settings.state)).status).toBe(200);
      expect(await terminal(settings.sessionId)).toMatchObject({ status: "done" });
      expect((await store()).tokens?.access_token).toBe(`access for ${grantedScope}`);
    };
    try {
      await connectOk(optedIn, {
        scopes: ["operator.read"],
        caps: [GATEWAY_CLIENT_CAPS.MCP_AUTH_MISSING_SCOPES],
      });
      await expectStatus(partial);
      await signIn();
      await expectStatus(partial);
      grantedScope = "docs.read docs.search";
      await signIn();
      await expectStatus({});
    } finally {
      optedIn.close();
      suite.effects.endpoint = undefined;
      await suite.configure();
      await clearMcpOAuthCredentials(identity());
    }
  });

  it("registers the Settings callback for added scopes while the CLI sign-in keeps renewing", async () => {
    const oauth = { scope: "docs.read docs.search", strictScope: true };
    await suite.configure({ ...suite.config, oauth });
    const issuer = new URL(suite.resourceUrl).origin;
    const cliClient = {
      client_id: "cli-client",
      redirect_uris: ["http://127.0.0.1:8989/oauth/callback"],
      issuer,
    };
    const registered = new Map([[cliClient.client_id, cliClient.redirect_uris]]);
    const grants = new Map([["cli-refresh", { client: "cli-client", scope: "docs.read" }]]);
    const codes = new Map<string, { client: string; redirect: string; scope: string }>();
    const renewals: string[] = [];
    suite.effects.endpoint = async (request, response) => {
      const url = new URL(request.url ?? "/", issuer);
      const reply = (value: unknown, status = 200) => {
        response.writeHead(status).end(JSON.stringify(value));
        return true;
      };
      if (url.pathname === "/register") {
        const metadata = JSON.parse(await text(request)) as { redirect_uris: string[] };
        const client_id = `registered-${registered.size}`;
        registered.set(client_id, metadata.redirect_uris);
        return reply({ ...metadata, client_id }, 201);
      }
      if (url.pathname === "/authorize") {
        const client = url.searchParams.get("client_id") ?? "";
        const redirect = url.searchParams.get("redirect_uri") ?? "";
        if (!registered.get(client)?.includes(redirect)) {
          return reply({ error: "invalid_request" }, 400);
        }
        const code = `code-${codes.size + 1}`;
        codes.set(code, { client, redirect, scope: url.searchParams.get("scope") ?? "" });
        const location = new URL(redirect);
        location.searchParams.set("state", url.searchParams.get("state") ?? "");
        location.searchParams.set("code", code);
        response.writeHead(302, { Location: location.href }).end();
        return true;
      }
      if (url.pathname !== "/token") {
        return false;
      }
      const form = new URLSearchParams(await text(request));
      const client = form.get("client_id") ?? "";
      const renewed = form.get("refresh_token") ?? "";
      const code = codes.get(form.get("code") ?? "");
      const grant = form.has("code")
        ? code?.redirect === form.get("redirect_uri")
          ? code
          : undefined
        : grants.get(renewed);
      if (grant?.client !== client) {
        return reply({ error: "invalid_grant" }, 400);
      }
      if (!form.has("code")) {
        renewals.push(client);
        grants.delete(renewed);
      }
      const refresh_token = `refresh-${codes.size}-${renewals.length}`;
      grants.set(refresh_token, { client, scope: grant.scope });
      return reply({
        access_token: `access for ${grant.scope}`,
        refresh_token,
        token_type: "Bearer",
        expires_in: 1,
        scope: grant.scope,
      });
    };
    seedMcpOAuthStoreForTest(identity().storeKey, {
      clientInformation: cliClient,
      tokens: {
        access_token: "saved-access",
        refresh_token: "cli-refresh",
        token_type: "Bearer",
        issuer,
        scope: "docs.read",
      },
      tokenExpiresAt: 1,
      tokensAuthorizationServerUrl: issuer,
    });
    const renew = () => resolveMcpOAuthAccessToken({ identity: identity(), config: oauth });
    const approve = (opened: URL) =>
      fetch(new URL(`/authorize${opened.search}`, issuer), { redirect: "manual" });
    try {
      const abandoned = await begin();
      expect((await approve(abandoned.opened)).status).toBe(302);
      expect(await renew()).toBe("access for docs.read");
      expect((await store()).clientInformation).toEqual(cliClient);
      await rpcReq(owner, "wizard.cancel", { sessionId: abandoned.sessionId });
      await terminal(abandoned.sessionId);
      expect(await renew()).toBe("access for docs.read");
      const kept = await store();
      expect(kept.clientInformation).toEqual(cliClient);
      expect(kept).not.toHaveProperty("pendingClientInformation");

      const settings = await begin();
      const approved = await approve(settings.opened);
      expect(await renew()).toBe("access for docs.read");
      const returned = expectDefined(approved.headers.get("location") ?? undefined, "callback");
      expect((await fetch(returned)).status).toBe(200);
      expect(await terminal(settings.sessionId)).toMatchObject({ status: "done" });
      const replaced = await store();
      expect(replaced.clientInformation).toMatchObject({
        client_id: settings.opened.searchParams.get("client_id"),
        redirect_uris: [settings.opened.searchParams.get("redirect_uri")],
      });
      expect(replaced).not.toHaveProperty("pendingClientInformation");
      expect(await renew()).toBe("access for docs.read docs.search");
      expect(renewals).toEqual(["cli-client", "cli-client", "cli-client", "registered-2"]);
      expect([...registered.keys()]).toEqual(["cli-client", "registered-1", "registered-2"]);
    } finally {
      suite.effects.endpoint = undefined;
      await suite.configure();
      await clearMcpOAuthCredentials(identity());
    }
  });

  it("rejects a browser-bound Settings state at the shared callback", async () => {
    await clearMcpOAuthCredentials(identity());
    const started = await begin();
    try {
      const response = await fetch(
        `http://127.0.0.1:${gateway.port}/oauth/mcp/callback?state=${encodeURIComponent(started.state)}&code=fixture-code`,
      );
      expect(response.status).toBe(404);
      expect((await store()).tokens).toBeUndefined();
      expect((await callback(started.state)).status).toBe(200);
      expect(await terminal(started.sessionId)).toMatchObject({ status: "done" });
    } finally {
      await rpcReq(owner, "wizard.cancel", { sessionId: started.sessionId });
    }
  });
});
