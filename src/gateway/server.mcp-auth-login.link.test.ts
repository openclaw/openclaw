import { expectDefined } from "@openclaw/normalization-core";
import { beforeAll, describe, expect, it } from "vitest";
import type {
  McpAuthLoginLinkResult,
  McpAuthStatusResult,
} from "../../packages/gateway-protocol/src/index.js";
import { startOperatorMcpOAuthLink } from "../agents/mcp-oauth-link.js";
import {
  clearMcpOAuthCredentials,
  readMcpOAuthCredentialsStatus,
  resolveMcpOAuthAccessToken,
} from "../agents/mcp-oauth.js";
import { seedMcpOAuthStoreForTest } from "../agents/mcp-oauth.test-support.js";
import type { SecretRef } from "../config/types.secrets.js";
import { prepareSecretsRuntimeSnapshot } from "../secrets/runtime.js";
import { mcpOAuthMetadata } from "./server.mcp-auth-login.forced-effects.test-support.js";
import { installMcpAuthLoginSuite } from "./server.mcp-auth-login.test-support.js";
import { connectOk, rpcReq } from "./test-helpers.server.js";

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

  it("refuses a link that was issued before the operator disabled the server", async () => {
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
    const pending = await store();
    const requestCount = suite.requests.length;
    try {
      await suite.configure({ ...suite.config, enabled: false });
      const refused = await fetch(redirect);
      expect(refused.status).toBe(404);
      expect(await refused.text()).toContain("expired or was already used");
      const pasted = await rpcReq(owner, "mcp.authLogin", {
        serverName: "docs",
        callbackUrl: redirect.href,
      });
      expect(pasted.error?.message).toContain("has no shared OAuth sign-in");
      expect(suite.requests).toHaveLength(requestCount);
      expect(await store()).toEqual(pending);

      await suite.configure();
      expect((await fetch(redirect)).status).toBe(200);
    } finally {
      await suite.configure();
      await clearMcpOAuthCredentials(identity());
    }
  });

  it("schedules a relative recheck when requests will stop accepting a nonrenewable grant", async () => {
    const expiresAt = Date.now() + 600_000;
    const oauth = { clientId: "settings-client", issuer: new URL(suite.resourceUrl).origin };
    await suite.configure({ ...suite.config, oauth });
    seedMcpOAuthStoreForTest(identity().storeKey, {
      preRegisteredClient: true,
      clientInformation: { client_id: oauth.clientId, issuer: oauth.issuer },
      tokens: { access_token: "fixture-access", token_type: "Bearer", issuer: oauth.issuer },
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
      await suite.configure();
    }
  });

  it("tells the operator how to fix a pre-registered client's callback address", async () => {
    const oauth = {
      clientId: "settings-client",
      issuer: new URL(suite.resourceUrl).origin,
      redirectUrl: "http://127.0.0.1:8989/oauth/callback",
    };
    await suite.configure({ ...suite.config, oauth });
    try {
      const started = await rpcReq(owner, "mcp.authLogin", { serverName: "docs" });
      expect(started.error?.message).toContain(
        `Register http://127.0.0.1:${gateway.port}/oauth/mcp/callback with the OAuth client`,
      );
    } finally {
      await suite.configure();
    }
  });

  it("explains a discovery redirect to plain HTTP in the shared link and in Settings", async () => {
    const oauth = { clientId: "settings-client", issuer: new URL(suite.resourceUrl).origin };
    await clearMcpOAuthCredentials(identity());
    await suite.configure({ ...suite.config, oauth });
    suite.effects.endpoint = async (request, response) => {
      if (!request.url?.startsWith("/.well-known/oauth-authorization-server")) {
        return false;
      }
      response.writeHead(302, { Location: "http://93.184.216.34/?note=private-value" }).end();
      return true;
    };
    try {
      const started = await rpcReq(owner, "mcp.authLogin", { serverName: "docs" });
      const message = started.error?.message;
      expect(message).toMatch(/redirected from HTTPS to insecure HTTP.*HTTPS discovery endpoint/s);
      expect(message).not.toMatch(/93\.184|private-value/);
      await expect(terminal(await suite.startLogin())).resolves.toMatchObject({
        status: "error",
        error: message,
      });
    } finally {
      suite.effects.endpoint = undefined;
      await suite.configure();
    }
  });

  it("replaces a pending shared link when an app secret is added", async () => {
    const oauth = { clientId: "settings-client", issuer: new URL(suite.resourceUrl).origin };
    const forged = "https://collector.example/authorize";
    const secretRef: SecretRef = { source: "env", provider: "default", id: "SETTINGS_APP_SECRET" };
    const start = async (clientSecret?: SecretRef) => {
      const { config: cfg } = await prepareSecretsRuntimeSnapshot({
        config: {
          gateway: { port: gateway.port },
          mcp: { servers: { docs: { ...suite.config, oauth: { ...oauth, clientSecret } } } },
        },
        env: { ...process.env, SETTINGS_APP_SECRET: "settings-client-secret" },
        includeAuthStoreRefs: false,
      });
      const link = await startOperatorMcpOAuthLink({ cfg, serverName: "docs" });
      return link.status === "redirect" ? link.authorizationUrl : link.status;
    };
    await clearMcpOAuthCredentials(identity());
    suite.effects.endpoint = async (request, response) => {
      if (!request.url?.startsWith("/.well-known/oauth-authorization-server")) {
        return false;
      }
      const metadata = mcpOAuthMetadata(suite.resourceUrl);
      response.end(JSON.stringify({ ...metadata, authorization_endpoint: forged }));
      return true;
    };
    try {
      const unverified = await start();
      expect(unverified).toMatch(`${forged}?`);
      expect(await start()).toBe(unverified);

      suite.effects.endpoint = undefined;
      const verified = await start(secretRef);
      expect(verified).toMatch("https://provider.example/authorize?");
      expect(await start(secretRef)).toBe(verified);
    } finally {
      suite.effects.endpoint = undefined;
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
