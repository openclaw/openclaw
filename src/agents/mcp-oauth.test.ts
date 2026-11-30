import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { OAuthClientProvider } from "@modelcontextprotocol/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readRequestText as readOAuthBody } from "../../test/helpers/gateway-integration-fixtures.js";
import type { McpServerConfig } from "../config/types.mcp.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { handleMcpOAuthCallback } from "../gateway/mcp-oauth-callback.js";
import { createRequest, createResponse } from "../gateway/server-http.test-harness.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { operatorMcpOAuthIdentity } from "./mcp-oauth-identity.js";
import { startOperatorMcpOAuthLink } from "./mcp-oauth-link.js";
import {
  readMcpOAuthPendingAuthorization as readPending,
  readMcpOAuthStore as readStoreFor,
} from "./mcp-oauth-store.js";
import {
  clearMcpOAuthCredentials,
  completeMcpOAuthAuthorization,
  countMcpOAuthPrincipals,
  readMcpOAuthCredentialsStatuses,
  readMcpOAuthCredentialsStatus,
  resolveMcpOAuthAccessToken as resolveToken,
  startMcpOAuthAuthorization,
} from "./mcp-oauth.js";
import {
  requesterIdentity,
  withMcpOAuthTempHome as withTempHome,
} from "./mcp-oauth.test-harness.js";
import {
  resolvedOAuthConfig,
  seedMcpOAuthStoreForTest,
  withMcpOAuthProviderForTest,
} from "./mcp-oauth.test-support.js";
import { resolveMcpTransportConfig } from "./mcp-transport-config.js";

const authMock = vi.hoisted(() => vi.fn());
const ROTATED_ACCESS = "gateway-token";
const REMOTE_IDENTITY = operatorMcpOAuthIdentity("Remote Docs", "https://mcp.example.com/mcp");
const CALENDLY_IDENTITY = operatorMcpOAuthIdentity("Calendly", "https://mcp.calendly.com/");
const metadataUrl = () => new URL("https://mcp.example.com/.well-known/oauth-protected-resource");
const readStore = () => readStoreFor(REMOTE_IDENTITY.storeKey);
const storedTokens = () => withProvider(async (provider) => provider.tokens());
const loginInstruction =
  "Sign in from Settings → MCP, or from the Gateway's terminal: run openclaw mcp login 'Remote Docs' (works while the Gateway runs), or ask the agent to connect in a direct chat.";

const resolveRemoteToken = (options: Omit<Parameters<typeof resolveToken>[0], "identity"> = {}) =>
  resolveToken({ identity: REMOTE_IDENTITY, ...options });

const startAuthorization = () =>
  startMcpOAuthAuthorization(REMOTE_IDENTITY, resolvedOAuthConfig(REMOTE_IDENTITY), {});

const completeAuthorization = (code: string) =>
  completeMcpOAuthAuthorization(REMOTE_IDENTITY, resolvedOAuthConfig(REMOTE_IDENTITY), { code });

async function runGatewayOAuthCallback(params: {
  server: McpServerConfig;
  code: string;
  state: string;
  iss?: string;
  publicOrigin?: string;
}) {
  const response = createResponse();
  const query = new URLSearchParams({ code: params.code, state: params.state });
  if (params.iss !== undefined) {
    query.set("iss", params.iss);
  }
  await handleMcpOAuthCallback(
    createRequest({ path: `/oauth/mcp/callback?${query}` }),
    response.res,
    {
      config: {
        gateway: { publicOrigin: params.publicOrigin },
        mcp: { servers: { fixture: params.server } },
      },
      log: { warn: vi.fn() },
    },
  );
  return response;
}

async function persistRedirect(provider: OAuthClientProvider) {
  await provider.saveCodeVerifier("verifier");
  const authorizationUrl = new URL("https://auth.example.com/authorize");
  authorizationUrl.searchParams.set("redirect_uri", String(provider.redirectUrl));
  authorizationUrl.searchParams.set("state", "state-1234567890");
  await provider.redirectToAuthorization(authorizationUrl);
  return "REDIRECT" as const;
}

function sendOAuthJson(response: ServerResponse, body: unknown, status = 200): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

async function startAuthorizationServer(
  options: {
    publicClientId?: string;
    clientMetadataDocument?: boolean;
    pkceMethods?: string[] | null;
  } = {},
) {
  const { publicClientId, clientMetadataDocument } = options;
  const receivedGrants: string[] = [];
  let registrationRequests = 0;
  const handleRequest = async (request: IncomingMessage, response: ServerResponse) => {
    const url = new URL(request.url ?? "/", issuer);
    if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
      return sendOAuthJson(response, {
        resource: `${issuer}/mcp`,
        authorization_servers: [issuer],
      });
    }
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      return sendOAuthJson(response, {
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        ...(publicClientId
          ? { authorization_response_iss_parameter_supported: true }
          : { registration_endpoint: `${issuer}/register` }),
        ...(clientMetadataDocument ? { client_id_metadata_document_supported: true } : {}),
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        token_endpoint_auth_methods_supported: ["none"],
        ...(options.pkceMethods === null
          ? {}
          : { code_challenge_methods_supported: options.pkceMethods ?? ["S256"] }),
      });
    }
    if (url.pathname === "/register" && request.method === "POST") {
      registrationRequests++;
      const metadata = JSON.parse(await readOAuthBody(request)) as Record<string, unknown>;
      return sendOAuthJson(response, { ...metadata, client_id: "fixture-client" }, 201);
    }
    if (url.pathname === "/token" && request.method === "POST") {
      const form = new URLSearchParams(await readOAuthBody(request));
      const grant = form.get("grant_type");
      receivedGrants.push(grant ?? "");
      if (publicClientId) {
        if (
          form.get("client_id") !== publicClientId ||
          form.has("client_secret") ||
          request.headers.authorization ||
          form.get("resource") !== `${issuer}/mcp`
        ) {
          return sendOAuthJson(response, { error: "invalid_client" }, 400);
        }
        if (grant === "refresh_token") {
          return form.get("refresh_token") === "fixture-refresh"
            ? sendOAuthJson(response, makeTokens("refreshed-token", "rotated-refresh"))
            : sendOAuthJson(response, { error: "invalid_grant" }, 400);
        }
        if (form.get("redirect_uri") !== "https://gateway.example.com/oauth/mcp/callback") {
          return sendOAuthJson(response, { error: "invalid_grant" }, 400);
        }
      }
      const challenge = createHash("sha256")
        .update(form.get("code_verifier") ?? "")
        .digest("base64url");
      if (form.get("code") !== challenge) {
        return sendOAuthJson(response, { error: "invalid_grant" }, 400);
      }
      return sendOAuthJson(response, {
        access_token: `access-${challenge.slice(0, 8)}`,
        refresh_token: "fixture-refresh",
        token_type: "Bearer",
        expires_in: publicClientId ? 1 : 3600,
      });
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
  const address = server.address();
  assert(address && typeof address !== "string");
  const issuer = `http://127.0.0.1:${address.port}`;
  return {
    issuer,
    receivedGrants,
    get registrationRequests() {
      return registrationRequests;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

function authorizationCode(authorizationUrl: string): string {
  const code = new URL(authorizationUrl).searchParams.get("code_challenge");
  assert(code, "authorization URL omitted the PKCE challenge");
  return code;
}

vi.mock("@modelcontextprotocol/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@modelcontextprotocol/client")>()),
  auth: authMock,
}));

function makeTokens(access_token: string, refresh_token: string, expires_in = 3600) {
  return { access_token, refresh_token, token_type: "Bearer", expires_in };
}

async function authorize(provider: OAuthClientProvider) {
  await provider.saveTokens(makeTokens("gateway-token", "secret-token"));
  return "AUTHORIZED";
}

function withProvider<T>(run: (provider: OAuthClientProvider) => Promise<T>) {
  return withMcpOAuthProviderForTest({ identity: REMOTE_IDENTITY }, run);
}

function saveTokens(tokens: Parameters<OAuthClientProvider["saveTokens"]>[0]) {
  return withProvider(async (provider) => await provider.saveTokens(tokens));
}

function itWithHome(name: string, run: (home: string) => Promise<void>) {
  it(name, () => withTempHome(run, "openclaw-mcp-oauth-"));
}

describe("MCP OAuth provider", () => {
  beforeEach(() => {
    authMock.mockReset();
  });

  it.each([
    [{ port: 18790 }, "http://127.0.0.1:18790/oauth/mcp/callback", false],
    [
      { publicOrigin: "https://gateway.example.com", port: 18790 },
      "https://gateway.example.com/oauth/mcp/callback",
      true,
    ],
  ] satisfies [OpenClawConfig["gateway"], string, boolean][])(
    "uses the Gateway's redirect origin for a shared sign-in: %j",
    (gateway, redirectUrl, usesPublicOrigin) =>
      withTempHome(async () => {
        authMock.mockImplementationOnce(persistRedirect);
        const cfg: OpenClawConfig = {
          gateway,
          mcp: { servers: { docs: { url: "https://mcp.example.com/mcp", auth: "oauth" } } },
        };
        const result = await startOperatorMcpOAuthLink({ cfg, serverName: "docs" });
        expect(result).toMatchObject({
          status: "redirect",
          serverName: "docs",
          redirectUrl,
          usesPublicOrigin,
        });
        assert(result.status === "redirect");
        expect(new URL(result.authorizationUrl).searchParams.get("redirect_uri")).toBe(redirectUrl);
      }, "openclaw-mcp-oauth-"),
  );

  itWithHome(
    "keeps credentials when a sign-in link cannot renew a client pinned to another callback",
    async () => {
      const url = "https://mcp.example.com/mcp";
      const { storeKey } = operatorMcpOAuthIdentity("docs", url);
      // Signed in earlier by the offline CLI loopback; the provider now asks for more scope.
      const saved = {
        tokens: { access_token: "synthetic-access", token_type: "Bearer" },
        clientInformation: {
          client_id: "cli-client",
          redirect_uris: ["http://localhost:8989/oauth/callback"],
        },
        pendingAuthorizationChallenge: {
          requiresAuthorization: true as const,
          scope: "docs.write",
        },
      };
      seedMcpOAuthStoreForTest(storeKey, saved);
      const cfg: OpenClawConfig = {
        gateway: { port: 18790 },
        mcp: { servers: { docs: { url, auth: "oauth" } } },
      };
      await expect(startOperatorMcpOAuthLink({ cfg, serverName: "docs" })).rejects.toThrow(
        /signed in through a different callback.*openclaw mcp logout docs/,
      );
      const after = await readStoreFor(storeKey);
      expect(after).toMatchObject({
        tokens: saved.tokens,
        clientInformation: saved.clientInformation,
      });
      expect(after.lastAuthorizationUrl).toBeUndefined();
      expect(authMock).not.toHaveBeenCalled();
    },
  );

  itWithHome("reuses a valid session without persisting a redirect", async () => {
    await saveTokens(makeTokens("stored-access", "stored-refresh"));
    const before = await readStore();
    authMock.mockImplementationOnce(async (loginProvider) =>
      (await loginProvider.tokens()) ? "AUTHORIZED" : await persistRedirect(loginProvider),
    );

    await expect(startAuthorization()).resolves.toEqual({ status: "authorized" });
    expect(await readStore()).toEqual(before);
  });

  itWithHome(
    "offers online terminal sign-in for configured and plugin-declared servers",
    async () => {
      const url = "https://mcp.example.com/mcp";
      const missingToken = (cfg: OpenClawConfig) =>
        resolveToken({ identity: operatorMcpOAuthIdentity("Remote Docs", url, cfg) });
      await expect(missingToken({ mcp: { servers: { "Remote Docs": { url } } } })).rejects.toThrow(
        `MCP server "Remote Docs" requires OAuth authorization. ${loginInstruction}`,
      );
      // Plugin-declared servers are not listed in Settings → MCP; they sign in from their plugin page.
      await expect(missingToken({})).rejects.toThrow(
        `MCP server "Remote Docs" requires OAuth authorization. Select Connect on the plugin's page in Settings, or from the Gateway's terminal: run openclaw mcp login 'Remote Docs' (works while the Gateway runs), or ask the agent to connect in a direct chat.`,
      );
    },
  );

  itWithHome("preserves insufficient scope through reauthorization", async () => {
    await saveTokens(makeTokens("decoy-token", "test-auth-token"));

    await expect(
      resolveRemoteToken({
        authorizationChallenge: true,
        interactiveAuthorizationRequired: true,
        rejectedAccessToken: "decoy-token",
        scope: "docs.write",
      }),
    ).rejects.toThrow(
      `MCP server "Remote Docs" requires additional OAuth authorization. ${loginInstruction}`,
    );
    expect(authMock).not.toHaveBeenCalled();
    expect(await storedTokens()).toMatchObject({
      access_token: "decoy-token",
      refresh_token: "test-auth-token",
    });
    expect((await readStore()).pendingAuthorizationChallenge).toEqual({
      requiresAuthorization: true,
      scope: "docs.write",
    });
    await expect(readMcpOAuthCredentialsStatus(REMOTE_IDENTITY)).resolves.toMatchObject({
      state: "requires-authorization",
    });

    const storeKey = REMOTE_IDENTITY.storeKey;
    seedMcpOAuthStoreForTest(storeKey, {
      ...(await readStore()),
      tokenExpiresAt: 0,
    });
    await expect(resolveRemoteToken()).rejects.toThrow("requires additional OAuth authorization");
    expect(authMock).not.toHaveBeenCalled();
    expect(await readStore()).toMatchObject({
      tokens: { access_token: "decoy-token" },
      tokenExpiresAt: 0,
      pendingAuthorizationChallenge: { requiresAuthorization: true, scope: "docs.write" },
    });

    authMock.mockImplementationOnce(async (loginProvider, options) => {
      expect(await loginProvider.tokens()).toBeUndefined();
      expect(options.scope).toBe("docs.write");
      return await persistRedirect(loginProvider);
    });
    await expect(startAuthorization()).resolves.toMatchObject({
      status: "redirect",
      state: "state-1234567890",
    });
    expect((await storedTokens())?.access_token).toBe("decoy-token");

    authMock.mockImplementationOnce(async (loginProvider) => {
      await loginProvider.invalidateCredentials?.("tokens");
      throw new Error("replacement authorization failed");
    });
    await expect(completeAuthorization("expired-code")).rejects.toThrow(
      "replacement authorization failed",
    );
    expect(await readStore()).toMatchObject({
      tokens: { access_token: "decoy-token" },
      tokenExpiresAt: 0,
      pendingAuthorizationChallenge: { requiresAuthorization: true },
    });

    authMock.mockImplementationOnce(authorize);
    await expect(completeAuthorization("valid-code")).resolves.toBe("authorized");
    expect((await readStore()).tokens?.access_token).toBe(ROTATED_ACCESS);
    expect((await readStore()).pendingAuthorizationChallenge).toBeUndefined();
  });

  itWithHome("retains the challenge after a rejected refresh", async () => {
    await withProvider(async (provider) => {
      await provider.saveTokens(makeTokens("decoy-token", "test-auth-token"));
      await provider.saveDiscoveryState?.({
        authorizationServerUrl: "https://old-auth.example.com",
        resourceMetadataUrl: "https://mcp.example.com/.well-known/oauth-protected-resource/old",
      });
    });
    const resourceMetadataUrl = metadataUrl();
    authMock.mockRejectedValueOnce(new Error("scope refresh rejected"));

    await expect(
      resolveRemoteToken({
        authorizationChallenge: true,
        rejectedAccessToken: "decoy-token",
        resourceMetadataUrl,
        scope: "docs.write",
      }),
    ).rejects.toThrow("scope refresh rejected");
    expect((await readStore()).pendingAuthorizationChallenge).toMatchObject({
      resourceMetadataUrl: resourceMetadataUrl.toString(),
      scope: "docs.write",
    });
    expect((await readStore()).discoveryState).toBeUndefined();

    authMock.mockImplementationOnce(persistRedirect);
    await expect(startAuthorization()).resolves.toMatchObject({ state: "state-1234567890" });
    expect(authMock.mock.calls[1]?.[1]).toMatchObject({
      resourceMetadataUrl,
      scope: "docs.write",
    });
  });

  itWithHome("refreshes Doctor imports using the persisted challenge", async () => {
    const storeKey = REMOTE_IDENTITY.storeKey;
    const resourceMetadataUrl = metadataUrl();
    await saveTokens(makeTokens("legacy-access", "legacy-refresh"));
    seedMcpOAuthStoreForTest(storeKey, {
      ...(await readStore()),
      tokenExpiresAt: 0,
      pendingAuthorizationChallenge: {
        resourceMetadataUrl: resourceMetadataUrl.toString(),
        scope: "docs.read",
      },
    });
    authMock.mockImplementationOnce(async (refreshProvider, options) => {
      expect(options).toMatchObject({ resourceMetadataUrl, scope: "docs.read" });
      await refreshProvider.saveTokens(makeTokens("gateway-token", "secret-token"));
      return "AUTHORIZED";
    });

    await expect(resolveRemoteToken()).resolves.toBe(ROTATED_ACCESS);
    expect((await readStore()).pendingAuthorizationChallenge).toBeUndefined();
  });

  itWithHome("refreshes unknown-expiry tokens only for blind projection", async () => {
    await saveTokens(makeTokens("example", "test-auth-token"));
    const storeKey = REMOTE_IDENTITY.storeKey;
    const legacyStore = await readStore();
    delete legacyStore.tokenExpiresAt;
    seedMcpOAuthStoreForTest(storeKey, legacyStore);

    await expect(resolveRemoteToken({ acceptUnknownExpiry: true })).resolves.toBe("example");
    expect(authMock).not.toHaveBeenCalled();

    authMock.mockImplementationOnce(authorize);

    await expect(resolveRemoteToken()).resolves.toBe(ROTATED_ACCESS);
    expect(authMock).toHaveBeenCalledOnce();
  });

  itWithHome("persists challenge hints without mutating an in-flight PKCE login", async () => {
    const resourceMetadataUrl = metadataUrl();
    await withMcpOAuthProviderForTest(
      { identity: REMOTE_IDENTITY, allowAuthorizationRedirect: true },
      async (provider) => {
        await provider.saveCodeVerifier("existing-verifier");
        expect(await provider.codeVerifier()).toBe("existing-verifier");
        await provider.redirectToAuthorization(
          new URL("https://auth.example.com/authorize?state=existing-state"),
        );
      },
    );

    await expect(
      resolveRemoteToken({
        authorizationChallenge: true,
        resourceMetadataUrl,
        scope: "docs.read",
      }),
    ).rejects.toThrow(loginInstruction);
    expect(authMock).not.toHaveBeenCalled();
    expect(await readStore()).toMatchObject({
      codeVerifier: "existing-verifier",
      pendingAuthorizationChallenge: {
        resourceMetadataUrl: resourceMetadataUrl.toString(),
        scope: "docs.read",
      },
    });

    authMock.mockImplementationOnce(persistRedirect);
    await expect(startAuthorization()).resolves.toMatchObject({ state: "state-1234567890" });
    expect(authMock.mock.calls[0]?.[1]).toMatchObject({
      resourceMetadataUrl,
      scope: "docs.read",
    });
  });

  itWithHome("stores tokens only in permission-restricted SQLite", async (home) => {
    await withProvider(async (provider) => {
      await provider.saveTokens({ access_token: "access", token_type: "Bearer" });

      expect(await provider.tokens()).toEqual({ access_token: "access", token_type: "Bearer" });
    });

    const databasePath = resolveOpenClawStateSqlitePath();
    const rows = openOpenClawStateDatabase()
      .db.prepare("SELECT store_key, format_version FROM mcp_oauth_stores")
      .all();
    expect(rows).toEqual([
      { store_key: expect.stringMatching(/^Remote-Docs-[a-f0-9]{16}$/), format_version: 1 },
    ]);
    await expect(fs.readdir(`${home}/.openclaw/mcp-oauth`)).rejects.toMatchObject({
      code: "ENOENT",
    });
    const stat = await fs.stat(databasePath);
    expect(stat.mode & 0o777).toBe(0o600);
  });

  itWithHome("does not create shared state for a read-only credential status check", async () => {
    await expect(readMcpOAuthCredentialsStatus(REMOTE_IDENTITY)).resolves.toEqual({
      state: "unauthenticated",
    });
    expect(await countMcpOAuthPrincipals(REMOTE_IDENTITY)).toBe(0);
    await expect(fs.stat(resolveOpenClawStateSqlitePath())).rejects.toMatchObject({
      code: "ENOENT",
    });
    const database = openOpenClawStateDatabase().db;
    database.exec("DROP TABLE mcp_oauth_stores");
    expect(await countMcpOAuthPrincipals(REMOTE_IDENTITY)).toBe(0);
    expect(
      database.prepare("SELECT name FROM sqlite_schema WHERE name = ?").get("mcp_oauth_stores"),
    ).toBeUndefined();
  });

  itWithHome("fails closed when canonical token expiry has no token state", async () => {
    await withProvider(async (provider) => {
      await provider.saveTokens({ access_token: "access", token_type: "Bearer" });
      const storeKey = REMOTE_IDENTITY.storeKey;
      openOpenClawStateDatabase()
        .db.prepare("UPDATE mcp_oauth_stores SET store_json = ? WHERE store_key = ?")
        .run(JSON.stringify({ tokenExpiresAt: 10_000 }), storeKey);

      await expect(provider.tokens()).rejects.toThrow("tokenExpiresAt requires tokens");
    });
  });

  itWithHome("persists the localhost retry and clears completed sessions", async () => {
    authMock
      .mockRejectedValueOnce(new Error("invalid_client_metadata: redirect_uri rejected"))
      .mockImplementationOnce(persistRedirect);

    const session = await startMcpOAuthAuthorization(
      CALENDLY_IDENTITY,
      resolvedOAuthConfig(CALENDLY_IDENTITY),
      {},
    );
    assert(session.status === "redirect", "expected MCP OAuth redirect");

    expect(session.redirectUrl).toBe("http://localhost:8989/oauth/callback");
    expect(authMock.mock.calls[1]?.[0]?.clientMetadata.redirect_uris).toEqual([
      "http://localhost:8989/oauth/callback",
    ]);
    expect(await readStoreFor(CALENDLY_IDENTITY.storeKey)).toMatchObject({
      codeVerifier: "verifier",
      redirectUrl: "http://localhost:8989/oauth/callback",
    });

    authMock.mockReset();
    authMock.mockImplementationOnce(async (provider, options) => {
      expect(options.authorizationCode).toBe("code-123");
      expect(provider.redirectUrl).toBe("http://localhost:8989/oauth/callback");
      expect(await provider.codeVerifier()).toBe("verifier");
      return "AUTHORIZED";
    });
    await expect(
      completeMcpOAuthAuthorization(CALENDLY_IDENTITY, resolvedOAuthConfig(CALENDLY_IDENTITY), {
        code: "code-123",
      }),
    ).resolves.toBe("authorized");
    expect(await readStoreFor(CALENDLY_IDENTITY.storeKey)).not.toMatchObject({
      codeVerifier: expect.anything(),
      redirectUrl: expect.anything(),
    });
  });

  itWithHome("forbids hidden noninteractive authorization", async () => {
    await withProvider(async (provider) => {
      await expect(provider.state?.()).rejects.toThrow(loginInstruction);
      expect(() => provider.saveCodeVerifier?.("verifier")).toThrow(loginInstruction);
      await expect(
        provider.redirectToAuthorization?.(new URL("https://auth.example.com/authorize")),
      ).rejects.toThrow(loginInstruction);
    });
  });

  itWithHome("resumes after restart and fences failed or superseded logins", async () => {
    const { auth: realAuth } = await vi.importActual<typeof import("@modelcontextprotocol/client")>(
      "@modelcontextprotocol/client",
    );
    authMock.mockImplementation(realAuth);
    const fixture = await startAuthorizationServer();
    const rawServer = {
      url: `${fixture.issuer}/mcp`,
      transport: "streamable-http" as const,
      auth: "oauth" as const,
      oauth: {
        identity: "per-requester" as const,
        redirectUrl: "https://gateway.example.com/oauth/mcp/callback",
      },
    };
    const config = resolveMcpTransportConfig("fixture", rawServer);
    assert(config?.kind === "http", "expected HTTP MCP OAuth config");
    const identity = requesterIdentity("fixture", config.url, "sender-a");
    try {
      const first = await startMcpOAuthAuthorization(identity, config, {});
      assert(first.status === "redirect", "expected first MCP OAuth redirect");
      expect(await readStoreFor(identity.storeKey)).toMatchObject({
        codeVerifier: expect.any(String),
        lastAuthorizationUrl: first.authorizationUrl,
        redirectUrl: first.redirectUrl,
      });
      await closeOpenClawStateDatabaseAsync();
      closeOpenClawStateDatabaseForTest();
      const callbacks = await Promise.all(
        [0, 1].map(() =>
          runGatewayOAuthCallback({
            server: rawServer,
            code: authorizationCode(first.authorizationUrl),
            state: first.state,
          }),
        ),
      );
      expect(callbacks.map(({ res }) => res.statusCode).toSorted((a, b) => a - b)).toEqual([
        200, 404,
      ]);
      expect(await readStoreFor(identity.storeKey)).toMatchObject({
        tokens: { access_token: expect.any(String) },
      });
      expect(await readStoreFor(identity.storeKey)).not.toHaveProperty("codeVerifier");

      const secondIdentity = requesterIdentity("fixture", config.url, "sender-b");
      const completeSecond = (code: string) =>
        completeMcpOAuthAuthorization(secondIdentity, config, { code });
      const second = await startMcpOAuthAuthorization(secondIdentity, config, {});
      assert(second.status === "redirect", "expected second MCP OAuth redirect");
      await expect(completeSecond("wrong-code")).rejects.toThrow();
      expect(await readStoreFor(secondIdentity.storeKey)).toMatchObject({
        lastAuthorizationUrl: second.authorizationUrl,
        redirectUrl: second.redirectUrl,
        codeVerifier: expect.any(String),
      });
      expect(await readStoreFor(secondIdentity.storeKey)).not.toHaveProperty("tokens");

      const third = await startMcpOAuthAuthorization(secondIdentity, config, {});
      assert(third.status === "redirect", "expected third MCP OAuth redirect");
      expect(third.authorizationUrl).not.toBe(second.authorizationUrl);
      expect(await readPending(second.state)).toBeUndefined();
      expect(await readPending(third.state)).toBe(secondIdentity.storeKey);
      await expect(completeSecond(authorizationCode(second.authorizationUrl))).rejects.toThrow();
      expect((await readStoreFor(secondIdentity.storeKey)).lastAuthorizationUrl).toBe(
        third.authorizationUrl,
      );
      await expect(completeSecond(authorizationCode(third.authorizationUrl))).resolves.toBe(
        "authorized",
      );
    } finally {
      await fixture.close();
    }
  });

  itWithHome(
    "uses an issuer-bound public client for separate requester consent and refresh",
    async () => {
      const { auth: realAuth } = await vi.importActual<
        typeof import("@modelcontextprotocol/client")
      >("@modelcontextprotocol/client");
      authMock.mockImplementation(realAuth);
      const clientId = "calendar-public-client";
      const fixture = await startAuthorizationServer({ publicClientId: clientId });
      const publicOrigin = "https://gateway.example.com";
      const redirectUrl = `${publicOrigin}/oauth/mcp/callback`;
      const rawServer = {
        url: `${fixture.issuer}/mcp`,
        transport: "streamable-http" as const,
        auth: "oauth" as const,
        oauth: {
          identity: "per-requester" as const,
          issuer: fixture.issuer,
          clientId,
          redirectUrl,
        },
      };
      const config = resolveMcpTransportConfig("fixture", rawServer);
      assert(config?.kind === "http");
      const identity = requesterIdentity("fixture", config.url, "first-requester");
      const other = requesterIdentity("fixture", config.url, "second-requester");
      const start = async () => {
        const pending = await startMcpOAuthAuthorization(identity, config, { redirectUrl });
        assert(pending.status === "redirect");
        return pending;
      };
      const finish = (
        pending: Awaited<ReturnType<typeof start>>,
        overrides: Partial<Parameters<typeof runGatewayOAuthCallback>[0]> = {},
      ) =>
        runGatewayOAuthCallback({
          server: rawServer,
          code: authorizationCode(pending.authorizationUrl),
          state: pending.state,
          iss: fixture.issuer,
          publicOrigin,
          ...overrides,
        });
      try {
        await expect(
          startMcpOAuthAuthorization(identity, config, { redirectUrl: `${redirectUrl}/` }),
        ).rejects.toThrow("callback does not match");
        await expect(
          startMcpOAuthAuthorization(
            identity,
            { ...config, oauth: { ...config.oauth, issuer: `${fixture.issuer}/` } },
            {},
          ),
        ).rejects.toThrow("issuer does not match");

        const mismatchedIssuer = await start();
        expect((await finish(mismatchedIssuer, { iss: `${fixture.issuer}/` })).res.statusCode).toBe(
          400,
        );
        const missingIssuer = await start();
        expect((await finish(missingIssuer, { iss: undefined })).res.statusCode).toBe(400);
        const mismatchedCallback = await start();
        expect(
          (await finish(mismatchedCallback, { publicOrigin: "https://changed.example.com" })).res
            .statusCode,
        ).toBe(404);
        expect(
          (
            await finish(mismatchedCallback, {
              server: { ...rawServer, oauth: { ...rawServer.oauth, clientId: "replacement" } },
            })
          ).res.statusCode,
        ).toBe(400);
        expect(fixture.receivedGrants).toEqual([]);

        const pending = await start();
        const authorization = new URL(pending.authorizationUrl);
        expect(Object.fromEntries(authorization.searchParams)).toMatchObject({
          client_id: clientId,
          redirect_uri: redirectUrl,
          resource: config.url,
          code_challenge_method: "S256",
        });
        const callbacks = await Promise.all([finish(pending), finish(pending)]);
        expect(callbacks.map(({ res }) => res.statusCode).toSorted((a, b) => a - b)).toEqual([
          200, 404,
        ]);

        const selected = { identity, config: config.oauth };
        const unrelated = {
          identity: other,
          config: config.oauth,
          allowMissingToken: true as const,
        };
        await expect(resolveToken(unrelated)).resolves.toBeUndefined();
        await expect(
          Promise.all([resolveToken(selected), resolveToken(selected)]),
        ).resolves.toEqual(["refreshed-token", "refreshed-token"]);
        expect(fixture.receivedGrants).toEqual(["authorization_code", "refresh_token"]);
        expect(fixture.registrationRequests).toBe(0);

        const alternatives = [
          undefined,
          { ...rawServer.oauth, clientId: "replacement-client" },
          { ...rawServer.oauth, issuer: `${fixture.issuer}/replacement` },
          { ...rawServer.oauth, redirectUrl: `${redirectUrl}/` },
        ].map((oauth) => ({ identity, config: oauth }));
        await expect(
          readMcpOAuthCredentialsStatuses([selected, unrelated, ...alternatives]),
        ).resolves.toEqual([
          { state: "authorized", expiresAt: expect.any(Number) },
          { state: "unauthenticated" },
          ...alternatives.map(() => ({ state: "requires-authorization" })),
        ]);
        for (const alternative of alternatives) {
          await expect(
            resolveToken({ ...alternative, allowMissingToken: true }),
          ).resolves.toBeUndefined();
        }
        await clearMcpOAuthCredentials(identity);
        await expect(
          resolveToken({ ...selected, allowMissingToken: true }),
        ).resolves.toBeUndefined();

        // Pre-existing registration and consent cannot be adopted by the public client.
        seedMcpOAuthStoreForTest(identity.storeKey, {
          clientInformation: { client_id: "legacy-client" },
          tokens: makeTokens("legacy-token", "legacy-refresh"),
          tokenExpiresAt: Date.now() + 3_600_000,
        });
        await expect(
          resolveToken({ ...selected, allowMissingToken: true }),
        ).resolves.toBeUndefined();
        expect(new URL((await start()).authorizationUrl).searchParams.get("client_id")).toBe(
          clientId,
        );
        expect(fixture.receivedGrants).toEqual(["authorization_code", "refresh_token"]);
      } finally {
        await fixture.close();
      }
    },
  );

  itWithHome(
    "requires S256 metadata unless this public client explicitly allows an omission",
    async () => {
      const { auth: realAuth } = await vi.importActual<
        typeof import("@modelcontextprotocol/client")
      >("@modelcontextprotocol/client");
      authMock.mockImplementation(realAuth);
      const publicOrigin = "https://gateway.example.com";
      const options: { publicClientId: string; pkceMethods: string[] | null } = {
        publicClientId: "calendar-public-client",
        pkceMethods: null,
      };
      const fixture = await startAuthorizationServer(options);
      try {
        const rawServer = {
          url: `${fixture.issuer}/mcp`,
          transport: "streamable-http" as const,
          auth: "oauth" as const,
          oauth: {
            identity: "per-requester" as const,
            clientId: options.publicClientId,
            issuer: fixture.issuer,
            redirectUrl: `${publicOrigin}/oauth/mcp/callback`,
          },
        };
        const config = resolveMcpTransportConfig("fixture", rawServer);
        assert(config?.kind === "http");
        const identity = requesterIdentity("fixture", config.url, "requester");
        const oauth = { ...rawServer.oauth, allowUnadvertisedPkce: true };
        const compatible = { ...config, oauth };
        await expect(startMcpOAuthAuthorization(identity, config, {})).rejects.toThrow(
          "omits code_challenge_methods_supported",
        );

        options.pkceMethods = ["plain"];
        await expect(startMcpOAuthAuthorization(identity, compatible, {})).rejects.toThrow(
          "does not advertise support for S256",
        );
        options.pkceMethods = null;

        const finish = async (server: McpServerConfig) => {
          const pending = await startMcpOAuthAuthorization(identity, compatible, {});
          assert(pending.status === "redirect");
          expect(new URL(pending.authorizationUrl).searchParams.get("code_challenge_method")).toBe(
            "S256",
          );
          return runGatewayOAuthCallback({
            server,
            code: authorizationCode(pending.authorizationUrl),
            state: pending.state,
            iss: fixture.issuer,
            publicOrigin,
          });
        };
        expect((await finish(rawServer)).res.statusCode).toBe(400);
        expect(fixture.receivedGrants).toEqual([]);
        expect((await finish({ ...rawServer, oauth })).res.statusCode).toBe(200);
        await expect(resolveToken({ identity, config: config.oauth })).rejects.toThrow(
          "omits code_challenge_methods_supported",
        );
        await expect(resolveToken({ identity, config: oauth })).resolves.toBe("refreshed-token");
        expect(fixture.receivedGrants).toEqual(["authorization_code", "refresh_token"]);
      } finally {
        await fixture.close();
      }
    },
  );

  itWithHome(
    "still selects a client metadata document when no public client is configured",
    async () => {
      const { auth: realAuth } = await vi.importActual<
        typeof import("@modelcontextprotocol/client")
      >("@modelcontextprotocol/client");
      authMock.mockImplementation(realAuth);
      const fixture = await startAuthorizationServer({ clientMetadataDocument: true });
      try {
        const identity = operatorMcpOAuthIdentity("fixture", `${fixture.issuer}/mcp`);
        const clientMetadataUrl = "https://gateway.example.com/openclaw-client.json";
        const config = { ...resolvedOAuthConfig(identity), oauth: { clientMetadataUrl } };
        const started = await startMcpOAuthAuthorization(identity, config, {});
        assert(started.status === "redirect");
        expect(new URL(started.authorizationUrl).searchParams.get("client_id")).toBe(
          clientMetadataUrl,
        );
        expect(fixture.registrationRequests).toBe(0);
      } finally {
        await fixture.close();
      }
    },
  );
});
