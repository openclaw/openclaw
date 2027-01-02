import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import { clearMcpOAuthCredentials } from "../agents/mcp-oauth.js";
import { seedMcpOAuthStoreForTest } from "../agents/mcp-oauth.test-support.js";
import * as guardedFetch from "../infra/net/fetch-guard.js";
import {
  fixtureClientMetadataUrl,
  installMcpAuthLoginSuite,
} from "./server.mcp-auth-login.test-support.js";
import { prepareTailscalePublishedOrigin } from "./tailscale-published-origin.js";
import { rpcReq } from "./test-helpers.server.js";

const gatewayOrigin = "https://gateway.example";
const gatewayCallback = "https://gateway.example/oauth/provider/callback";
const relayCallback = "https://clients.example/oauth/relay/callback";
const relayStart = "https://clients.example/oauth/relay/start";
const providerOrigin = "https://provider.example";
const documentPath = new URL(fixtureClientMetadataUrl).pathname;

describe("Control UI MCP OAuth callbacks", () => {
  const suite = installMcpAuthLoginSuite({
    token: "fixture-gateway",
    browserOrigin: gatewayOrigin,
    clientMetadataUrl: fixtureClientMetadataUrl,
  });
  type ClientFixture = Parameters<typeof suite.useOAuthClient>[0];
  let client: WebSocket;
  let clearOrigin: (() => void) | undefined;
  let activeSession: string | undefined;
  let restoreDocumentFetch: () => void;

  beforeEach(async () => {
    await clearMcpOAuthCredentials(suite.identity());
    suite.requests.length = 0;
    const fetchWithGuard = guardedFetch.fetchWithSsrFGuard;
    const spy = vi.spyOn(guardedFetch, "fetchWithSsrFGuard").mockImplementation(async (options) => {
      if (options.url !== fixtureClientMetadataUrl) {
        return fetchWithGuard(options);
      }
      return {
        response: await fetch(new URL(documentPath, suite.resourceUrl)),
        finalUrl: options.url,
        release: async () => {},
      };
    });
    restoreDocumentFetch = () => spy.mockRestore();
  });

  afterEach(async () => {
    if (activeSession) {
      await rpcReq(client, "wizard.cancel", { sessionId: activeSession });
      activeSession = undefined;
    }
    if (client && client !== suite.owner) {
      client.close();
    }
    clearOrigin?.();
    restoreDocumentFetch();
    await suite.configure(suite.config, gatewayOrigin);
  });

  async function start(fixture: ClientFixture, loopback = false) {
    suite.useOAuthClient(fixture);
    if (!loopback) {
      clearOrigin = prepareTailscalePublishedOrigin({ mode: "serve", origin: gatewayOrigin });
    }
    client = loopback ? suite.owner : await suite.connect(["operator.admin"], gatewayOrigin);
    const opened = await suite.openLogin(client);
    activeSession = opened.sessionId;
    return opened;
  }

  function continuation(state: string, method = "GET") {
    const url = new URL("/oauth/provider/continue", `http://127.0.0.1:${suite.gateway.port}`);
    url.searchParams.set("state", state);
    return fetch(url, { method, redirect: "manual" });
  }

  function authorize(authorization: URL) {
    expect(authorization.origin + authorization.pathname).toBe(providerOrigin + "/authorize");
    return fetch(new URL(authorization.pathname + authorization.search, suite.resourceUrl), {
      redirect: "manual",
    });
  }

  async function finish(authorization: URL, redirectUri: string, fixture: ClientFixture) {
    expect(authorization.searchParams.get("redirect_uri")).toBe(redirectUri);
    const authorized = await authorize(authorization);
    expect(authorized.status).toBe(302);
    const redirect = new URL(
      expectDefined(authorized.headers.get("location"), "provider callback"),
    );
    expect(redirect.origin + redirect.pathname).toBe(redirectUri);
    const callback = new URL("/oauth/provider/callback", `http://127.0.0.1:${suite.gateway.port}`);
    callback.search = redirect.search;
    expect((await fetch(callback)).status).toBe(200);
    expect(
      await suite.terminal(expectDefined(activeSession, "wizard session"), client),
    ).toMatchObject({ status: "done" });
    activeSession = undefined;
    expect(fixture.tokenRedirect).toBe(redirectUri);
    expect((await suite.store()).tokens?.access_token).toBe("fixture-access");
    expect((await rpcReq(suite.readOnly, "mcp.authStatus", {})).payload).toMatchObject({
      servers: [{ serverName: "docs", state: "authorized" }],
    });
  }

  it.each(["fixture-client", fixtureClientMetadataUrl])(
    "uses only the Gateway callback and never fetches the document for DCR client %s",
    async (registrationId) => {
      const fixture: ClientFixture = { mode: "dcr", registrationId, redirectUris: [relayCallback] };
      const { opened } = await start(fixture);
      expect(opened.searchParams.get("client_id")).toBe(registrationId);
      expect(suite.registeredRedirects).toEqual([gatewayCallback]);
      await finish(opened, gatewayCallback, fixture);
      expect(suite.requests).not.toContain(documentPath);
    },
  );

  it("keeps an existing registration even when the server also supports a URL-based client", async () => {
    const fixture: ClientFixture = {
      mode: "both",
      redirectUris: [relayCallback],
      existingRegistration: [gatewayCallback],
    };
    seedMcpOAuthStoreForTest(suite.identity().storeKey, {
      clientInformation: { client_id: "fixture-client", issuer: new URL(suite.resourceUrl).origin },
    });
    const { opened } = await start(fixture);
    expect(opened.searchParams.get("client_id")).toBe("fixture-client");
    await finish(opened, gatewayCallback, fixture);
    expect(suite.requests).not.toContain("/register");
    expect(suite.requests).not.toContain(documentPath);
  });

  it.each([false, true])(
    "prefers the listed Gateway callback over the relay (loopback: %s)",
    async (loopback) => {
      const listedRedirect = loopback
        ? "http://127.0.0.1/oauth/provider/callback"
        : gatewayCallback;
      const fixture: ClientFixture = {
        mode: "cimd",
        redirectUris: [relayCallback, listedRedirect],
      };
      const { opened } = await start(fixture, loopback);
      expect(opened.searchParams.get("client_id")).toBe(fixtureClientMetadataUrl);
      await finish(
        opened,
        loopback
          ? `http://127.0.0.1:${suite.gateway.port}/oauth/provider/callback`
          : gatewayCallback,
        fixture,
      );
      expect(suite.requests).toContain(documentPath);
      expect(suite.requests).not.toContain("/register");
    },
  );

  it.each(["not listed", "malformed", "unavailable"] as const)(
    "keeps the direct callback when a relay cannot be selected (%s)",
    async (reason) => {
      const fixture: ClientFixture = {
        mode: "cimd",
        redirectUris:
          reason === "not listed" ? ["https://other.example/callback"] : [relayCallback],
        documentError: reason === "not listed" ? undefined : reason,
      };
      const { opened } = await start(fixture);
      expect(opened.searchParams.get("client_id")).toBe(fixtureClientMetadataUrl);
      expect(opened.searchParams.get("redirect_uri")).toBe(gatewayCallback);
      expect((await authorize(opened)).status).toBe(400);
      expect(suite.requests).toContain(documentPath);
      expect(suite.requests).not.toContain("/token");
    },
  );

  it.each([
    { mode: "cimd", saved: false },
    { mode: "both", saved: false },
    { mode: "cimd", saved: true },
    { mode: "cimd", saved: "CLI grant" },
  ] as const)(
    "uses the advertised relay through authorization and exchange ($mode, saved: $saved)",
    async ({ mode, saved }) => {
      const issuer = new URL(suite.resourceUrl).origin;
      const fixture: ClientFixture = { mode, redirectUris: [relayCallback] };
      if (saved === "CLI grant") {
        fixture.grantedScope = "docs.read docs.search";
        await suite.configure(
          {
            ...suite.config,
            oauth: { ...suite.config.oauth, scope: fixture.grantedScope, strictScope: true },
          },
          gatewayOrigin,
        );
        seedMcpOAuthStoreForTest(suite.identity().storeKey, {
          clientInformation: {
            client_id: "cli-client",
            redirect_uris: ["http://127.0.0.1:8989/oauth/callback"],
            issuer,
          },
          tokens: {
            access_token: "saved-access",
            token_type: "Bearer",
            scope: "docs.read",
            issuer,
          },
        });
      } else if (saved) {
        seedMcpOAuthStoreForTest(suite.identity().storeKey, {
          clientInformation: { client_id: fixtureClientMetadataUrl, issuer },
        });
      }
      const { opened, state } = await start(fixture);
      expect(opened.origin + opened.pathname).toBe(relayStart);
      expect([...opened.searchParams.keys()].toSorted()).toEqual(["gateway", "state"]);
      expect(opened.searchParams.get("gateway")).toBe(gatewayOrigin);
      expect(state).toMatch(/^[A-Za-z0-9._~-]{1,512}$/u);
      const continued = await continuation(state);
      expect(continued.status).toBe(302);
      expect(continued.headers.get("cache-control")).toBe("no-store");
      expect(continued.headers.get("referrer-policy")).toBe("no-referrer");
      const location = expectDefined(continued.headers.get("location"), "authorization URL");
      const repeated = await continuation(state);
      expect(repeated.status).toBe(302);
      expect(repeated.headers.get("location")).toBe(location);
      const authorization = new URL(location);
      expect(authorization.searchParams.get("state")).toBe(state);
      expect(authorization.searchParams.get("client_id")).toBe(fixtureClientMetadataUrl);
      await finish(authorization, relayCallback, fixture);
      expect((await suite.store()).clientInformation).toEqual({
        client_id: fixtureClientMetadataUrl,
        issuer,
      });
      expect((await continuation(state)).status).toBe(410);
      expect(suite.requests).not.toContain("/register");
      expect(suite.requests.filter((p) => p === documentPath)).toHaveLength(1);
    },
  );

  it("shows the expired-link page for an unknown continuation and rejects non-GET requests", async () => {
    const unknown = await continuation("not-a-pending-state");
    expect(unknown.status).toBe(410);
    expect(await unknown.text()).toContain("This sign-in link expired or was already used.");
    expect(unknown.headers.get("cache-control")).toBe("no-store");
    expect(unknown.headers.get("referrer-policy")).toBe("no-referrer");
    const wrongMethod = await continuation("not-a-pending-state", "POST");
    expect([400, 405]).toContain(wrongMethod.status);
  });
});
