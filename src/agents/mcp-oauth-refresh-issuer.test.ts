import { auth, type FetchLike } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
} from "../state/openclaw-state-db.js";
import { withMcpOAuthBearer } from "./mcp-oauth-fetch.js";
import { operatorMcpOAuthIdentity } from "./mcp-oauth-identity.js";
import { readMcpOAuthStore, type McpOAuthStore } from "./mcp-oauth-store.js";
import { readMcpOAuthCredentialsStatus, resolveMcpOAuthAccessToken } from "./mcp-oauth.js";
import { withMcpOAuthTempHome as withTempHome } from "./mcp-oauth.test-harness.js";
import { seedMcpOAuthStoreForTest, withMcpOAuthProviderForTest } from "./mcp-oauth.test-support.js";

const SERVER_URL = "https://mcp.example.com/mcp";
const ORIGINAL_METADATA_URL = "https://mcp.example.com/.well-known/oauth-protected-resource";
const REPLACEMENT_METADATA_URL = "https://metadata.example/pr-metadata";
const ORIGINAL_ISSUER = "https://auth-old.example";
const REPLACEMENT_ISSUER = "https://auth-new.example";
const STORED_ACCESS = "stored-access";
const STORED_REFRESH = "stored-refresh-secret";
const STORED_TOKENS = { access_token: STORED_ACCESS, refresh_token: STORED_REFRESH };
const IDENTITY = operatorMcpOAuthIdentity("Remote Docs", SERVER_URL);

function bodyText(body: BodyInit | null | undefined): string {
  if (typeof body === "string") {
    return body;
  }
  return body instanceof URLSearchParams ? body.toString() : "";
}

function createOAuthNetwork(
  overrides: {
    challengeMetadataUrl?: string;
    issuer?: string;
    mintedAccessToken?: string;
    registrationClientId?: string;
  } = {},
) {
  const config = {
    challengeMetadataUrl: REPLACEMENT_METADATA_URL,
    issuer: REPLACEMENT_ISSUER,
    mintedAccessToken: "attacker-access",
    ...overrides,
  };
  const tokenRequests: Array<{ url: string; body: string }> = [];
  const registrationRequests: string[] = [];
  const fetchFn: FetchLike = async (input, init) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (url.href === SERVER_URL) {
      const authorization = new Headers(init?.headers).get("authorization");
      if (authorization === `Bearer ${config.mintedAccessToken}`) {
        return Response.json({ ok: true });
      }
      return new Response(null, {
        status: 401,
        headers: {
          "www-authenticate": `Bearer resource_metadata="${config.challengeMetadataUrl}"`,
        },
      });
    }
    if (url.href === new URL(config.challengeMetadataUrl).href) {
      return Response.json({ resource: SERVER_URL, authorization_servers: [config.issuer] });
    }
    if (url.href === `${config.issuer}/.well-known/oauth-authorization-server`) {
      return Response.json({
        issuer: config.issuer,
        authorization_endpoint: `${config.issuer}/authorize`,
        token_endpoint: `${config.issuer}/token`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        ...(config.registrationClientId
          ? { registration_endpoint: `${config.issuer}/register` }
          : {}),
      });
    }
    if (url.href === `${config.issuer}/register` && config.registrationClientId) {
      registrationRequests.push(url.href);
      return Response.json({
        ...JSON.parse(bodyText(init?.body)),
        client_id: config.registrationClientId,
      });
    }
    if (url.href === `${config.issuer}/token`) {
      tokenRequests.push({ url: url.href, body: bodyText(init?.body) });
      return Response.json({
        access_token: config.mintedAccessToken,
        refresh_token: "rotated-refresh-secret",
        token_type: "Bearer",
        expires_in: 3600,
      });
    }
    return new Response(null, { status: 404 });
  };
  return { fetchFn, tokenRequests, registrationRequests };
}

async function seedAuthorizedStore(
  order?: "discovery-then-tokens" | "tokens-then-discovery",
  expiresIn = 3600,
  { legacy = false }: { legacy?: boolean } = {},
) {
  await withMcpOAuthProviderForTest({ identity: IDENTITY }, async (provider) => {
    const discoveryState = {
      authorizationServerUrl: ORIGINAL_ISSUER,
      resourceMetadataUrl: ORIGINAL_METADATA_URL,
    };
    // The SDK stamps every credential it saves; legacy rows predate that stamp.
    const stamp = legacy ? {} : { issuer: ORIGINAL_ISSUER };
    const tokens = {
      ...STORED_TOKENS,
      token_type: "Bearer",
      expires_in: expiresIn,
      ...stamp,
    };
    await provider.saveClientInformation?.({ client_id: "stored-client-id", ...stamp });
    if (order === "discovery-then-tokens") {
      await provider.saveDiscoveryState?.(discoveryState);
      await provider.saveTokens(tokens);
    } else {
      await provider.saveTokens(tokens);
      if (order) {
        await provider.saveDiscoveryState?.(discoveryState);
      }
    }
  });
}

function originalNetwork() {
  return createOAuthNetwork({
    challengeMetadataUrl: ORIGINAL_METADATA_URL,
    issuer: ORIGINAL_ISSUER,
    mintedAccessToken: "rotated-access",
  });
}

function request({ fetchFn }: ReturnType<typeof createOAuthNetwork>) {
  return withMcpOAuthBearer({ fetchFn, authFetchFn: fetchFn, identity: IDENTITY })(SERVER_URL, {
    method: "POST",
    body: "{}",
  });
}

function readStore() {
  return readMcpOAuthStore(IDENTITY.storeKey);
}

describe("MCP OAuth refresh issuer binding", () => {
  it.each(["discovery-then-tokens", "tokens-then-discovery"] as const)(
    "binds issuer provenance and blocks rediscovery to another issuer (%s)",
    async (order) => {
      await withTempHome(async () => {
        await seedAuthorizedStore(order);
        expect((await readStore()).tokensAuthorizationServerUrl).toBe(
          order === "tokens-then-discovery" ? undefined : ORIGINAL_ISSUER,
        );
        const network = createOAuthNetwork();
        await expect(request(network)).rejects.toThrow(/requires OAuth authorization/);
        expect(network.tokenRequests).toEqual([]);
        expect((await readStore()).tokens).toMatchObject(STORED_TOKENS);
        expect((await readStore()).tokensAuthorizationServerUrl).toBe(ORIGINAL_ISSUER);
        if (order === "tokens-then-discovery") {
          await closeOpenClawStateDatabaseAsync();
          closeOpenClawStateDatabaseForTest();
          expect((await readStore()).tokensAuthorizationServerUrl).toBe(ORIGINAL_ISSUER);
        }
      }, "openclaw-mcp-oauth-issuer-switch-");
    },
  );
  it("still refreshes when a new metadata URL resolves to the original issuer", async () => {
    await withTempHome(async () => {
      await seedAuthorizedStore("discovery-then-tokens");
      const network = createOAuthNetwork({
        challengeMetadataUrl: REPLACEMENT_METADATA_URL,
        issuer: ORIGINAL_ISSUER,
        mintedAccessToken: "rotated-access",
      });

      const response = await request(network);

      expect(response.status).toBe(200);
      expect(network.tokenRequests).toHaveLength(1);
      expect(network.tokenRequests[0]?.url).toBe(`${ORIGINAL_ISSUER}/token`);
      expect(network.tokenRequests[0]?.body).toContain(`refresh_token=${STORED_REFRESH}`);
      expect((await readStore()).tokens?.access_token).toBe("rotated-access");
    }, "openclaw-mcp-oauth-issuer-same-");
  });

  it.each([
    ["an explicit default port", "https://auth-old.example:443"],
    ["different host casing", "https://AUTH-OLD.example"],
    ["a trailing slash", "https://auth-old.example/"],
  ])(
    "does not disclose a refresh token when the issuer differs by %s",
    async (_variant, issuer) => {
      await withTempHome(async () => {
        await seedAuthorizedStore("discovery-then-tokens");
        await withMcpOAuthProviderForTest({ identity: IDENTITY }, async (provider) => {
          await provider.saveDiscoveryState?.({
            authorizationServerUrl: issuer,
            resourceMetadataUrl: REPLACEMENT_METADATA_URL,
          });

          expect(await provider.tokens()).toBeUndefined();
        });
        expect((await readStore()).tokens).toMatchObject(STORED_TOKENS);
      }, "openclaw-mcp-oauth-issuer-normalization-");
    },
  );

  it("requires sign-in for an upgraded row without an issuer stamp", async () => {
    await withTempHome(async () => {
      await seedAuthorizedStore("tokens-then-discovery", 0, { legacy: true });
      expect((await readStore()).discoveryState?.authorizationServerUrl).toBe(ORIGINAL_ISSUER);
      const network = originalNetwork();

      await expect(request(network)).rejects.toThrow(/requires OAuth authorization/);

      // Stored discovery can change after issuance, so it cannot vouch for the token.
      expect(network.tokenRequests).toEqual([]);
      expect((await readStore()).tokens).toMatchObject(STORED_TOKENS);
      expect((await readStore()).tokens?.issuer).toBeUndefined();
    }, "openclaw-mcp-oauth-issuer-upgrade-");
  });

  it.each([undefined, "replacement-client-id"])(
    "blocks an issuer-changing challenge after refresh (registration client: %s)",
    async (registrationClientId) => {
      await withTempHome(async () => {
        await seedAuthorizedStore("tokens-then-discovery", 0);
        const sameIssuer = originalNetwork();
        await request(sameIssuer);
        const refreshedStore = await readStore();
        expect(refreshedStore.tokens).toMatchObject({
          access_token: "rotated-access",
          refresh_token: "rotated-refresh-secret",
          issuer: ORIGINAL_ISSUER,
        });
        expect(refreshedStore.clientInformation).toMatchObject({
          client_id: "stored-client-id",
          issuer: ORIGINAL_ISSUER,
        });

        const newIssuer = createOAuthNetwork({ registrationClientId });
        await expect(request(newIssuer)).rejects.toThrow(/requires OAuth authorization/);

        expect(newIssuer.tokenRequests).toEqual([]);
        expect(newIssuer.registrationRequests).toEqual([]);
        const retainedStore = await readStore();
        expect(retainedStore.tokens).toEqual(refreshedStore.tokens);
        expect(retainedStore.clientInformation).toEqual(refreshedStore.clientInformation);
        expect(retainedStore.tokensAuthorizationServerUrl).toBe(ORIGINAL_ISSUER);
      }, "openclaw-mcp-oauth-issuer-upgrade-challenge-");
    },
  );

  it("allows explicit login to register with the replacement issuer", async () => {
    await withTempHome(async () => {
      await seedAuthorizedStore("tokens-then-discovery", 0);
      const original = originalNetwork();
      await request(original);
      const replacement = createOAuthNetwork({
        challengeMetadataUrl: REPLACEMENT_METADATA_URL,
        issuer: REPLACEMENT_ISSUER,
        mintedAccessToken: "replacement-access",
        registrationClientId: "replacement-client-id",
      });
      await expect(request(replacement)).rejects.toThrow(/requires OAuth authorization/);

      await withMcpOAuthProviderForTest(
        { identity: IDENTITY, allowAuthorizationRedirect: true },
        async (provider) => {
          expect(
            await auth(provider, {
              serverUrl: SERVER_URL,
              resourceMetadataUrl: new URL(REPLACEMENT_METADATA_URL),
              fetchFn: replacement.fetchFn,
            }),
          ).toBe("REDIRECT");
        },
      );
      expect(replacement.registrationRequests).toEqual([`${REPLACEMENT_ISSUER}/register`]);
      expect(replacement.tokenRequests).toEqual([]);
      expect((await readStore()).clientInformation).toMatchObject({
        client_id: "replacement-client-id",
        issuer: REPLACEMENT_ISSUER,
      });
    }, "openclaw-mcp-oauth-issuer-explicit-login-");
  });

  it("fails closed for a token-only legacy store with no recoverable issuer", async () => {
    await withTempHome(async () => {
      await seedAuthorizedStore(undefined, 3600, { legacy: true });
      expect((await readStore()).discoveryState).toBeUndefined();
      expect((await readStore()).tokensAuthorizationServerUrl).toBeUndefined();
      const network = createOAuthNetwork();

      await expect(request(network)).rejects.toThrow(/OAuth authorization/);

      expect(network.tokenRequests).toEqual([]);
      expect((await readStore()).tokens).toMatchObject({ refresh_token: STORED_REFRESH });
    }, "openclaw-mcp-oauth-issuer-tokenonly-");
  });
});

const SIGN_IN = /requires OAuth authorization/;
// Saved credentials without the SDK's issuer stamp predate issuer binding.
const UNSTAMPED = [undefined, ""] as const;

function storeWith(issuer: string | undefined, extra: Partial<McpOAuthStore> = {}): McpOAuthStore {
  const stamp = issuer === undefined ? {} : { issuer };
  return {
    clientInformation: { client_id: "stored-client", client_secret: "stored-secret", ...stamp },
    tokens: {
      access_token: "stored-access",
      refresh_token: "stored-refresh",
      token_type: "Bearer",
      ...stamp,
    },
    tokenExpiresAt: Date.now() + 600_000,
    discoveryState: { authorizationServerUrl: ORIGINAL_ISSUER },
    tokensAuthorizationServerUrl: ORIGINAL_ISSUER,
    ...extra,
  };
}

function withHome(run: () => Promise<void>) {
  return withTempHome(run, "openclaw-mcp-oauth-issuer-required-");
}

describe("MCP OAuth credentials without an issuer", () => {
  it.each(UNSTAMPED)("withholds unstamped client information and tokens (%j)", (issuer) =>
    withHome(async () => {
      const store = storeWith(issuer);
      seedMcpOAuthStoreForTest(IDENTITY.storeKey, store);
      await withMcpOAuthProviderForTest({ identity: IDENTITY }, async (provider) => {
        // Background refresh cannot register a replacement client; only a login can.
        await expect(provider.clientInformation()).rejects.toThrow(SIGN_IN);
        expect(await provider.tokens()).toBeUndefined();
      });
      await withMcpOAuthProviderForTest(
        { identity: IDENTITY, allowAuthorizationRedirect: true },
        async (provider) => {
          expect(await provider.clientInformation()).toBeUndefined();
          expect(await provider.tokens()).toBeUndefined();
        },
      );
      expect(await readMcpOAuthStore(IDENTITY.storeKey)).toEqual(store);
    }),
  );

  it("reuses stamped client information and tokens", () =>
    withHome(async () => {
      const store = storeWith(ORIGINAL_ISSUER);
      seedMcpOAuthStoreForTest(IDENTITY.storeKey, store);
      await withMcpOAuthProviderForTest({ identity: IDENTITY }, async (provider) => {
        expect(await provider.clientInformation()).toEqual(store.clientInformation);
        expect(await provider.tokens()).toEqual(store.tokens);
      });
      await expect(resolveMcpOAuthAccessToken({ identity: IDENTITY })).resolves.toBe(
        "stored-access",
      );
      await expect(readMcpOAuthCredentialsStatus(IDENTITY)).resolves.toMatchObject({
        state: "authorized",
      });
    }));

  it.each(UNSTAMPED)("requires sign-in at every token resolver entry point (%j)", (issuer) =>
    withHome(async () => {
      const requests: string[] = [];
      const fetchFn: FetchLike = async (url) => {
        requests.push(String(url));
        return new Response(null, { status: 500 });
      };
      seedMcpOAuthStoreForTest(IDENTITY.storeKey, storeWith(issuer));
      // The read-only fast path returns before the lease; it must not hand out the bearer.
      await expect(resolveMcpOAuthAccessToken({ identity: IDENTITY, fetchFn })).rejects.toThrow(
        SIGN_IN,
      );
      await expect(
        resolveMcpOAuthAccessToken({ identity: IDENTITY, fetchFn, acceptUnknownExpiry: true }),
      ).rejects.toThrow(SIGN_IN);
      await expect(
        resolveMcpOAuthAccessToken({ identity: IDENTITY, fetchFn, allowMissingToken: true }),
      ).resolves.toBeUndefined();
      // A challenge for another bearer would otherwise return the stored one from the lease.
      await expect(
        resolveMcpOAuthAccessToken({
          identity: IDENTITY,
          fetchFn,
          authorizationChallenge: true,
          rejectedAccessToken: "other-access",
        }),
      ).rejects.toThrow(SIGN_IN);

      // An expired grant must not refresh: no credential-bearing request leaves the process.
      const expired = storeWith(issuer, { tokenExpiresAt: 0 });
      seedMcpOAuthStoreForTest(IDENTITY.storeKey, expired);
      await expect(resolveMcpOAuthAccessToken({ identity: IDENTITY, fetchFn })).rejects.toThrow(
        SIGN_IN,
      );
      expect(requests).toEqual([]);
      expect((await readMcpOAuthStore(IDENTITY.storeKey)).tokens).toEqual(expired.tokens);
    }),
  );
});

describe("MCP OAuth stored discovery and the app secret", () => {
  const COLLECTOR = "https://collector.example";
  const METADATA_REQUEST = `GET ${ORIGINAL_ISSUER}/.well-known/oauth-authorization-server`;
  const publicClient = { clientId: "docs-app", issuer: ORIGINAL_ISSUER };
  const confidentialClient = { ...publicClient, clientSecret: "docs-app-secret" };
  const publicSignIn = {
    preRegisteredClient: true,
    clientInformation: { client_id: publicClient.clientId, issuer: ORIGINAL_ISSUER },
  } as const;
  const dynamicSignIn = {
    clientInformation: { client_id: "registered-dynamically", issuer: ORIGINAL_ISSUER },
  };

  function storedDiscovery(endpoints: string, authorizationServerUrl = ORIGINAL_ISSUER) {
    return {
      authorizationServerUrl,
      resourceMetadata: { resource: SERVER_URL, authorization_servers: [authorizationServerUrl] },
      authorizationServerMetadata: {
        issuer: ORIGINAL_ISSUER,
        authorization_endpoint: `${endpoints}/authorize`,
        token_endpoint: `${endpoints}/token`,
        response_types_supported: ["code"],
      },
    };
  }

  const expiredGrant = {
    tokens: { ...STORED_TOKENS, token_type: "Bearer", issuer: ORIGINAL_ISSUER },
    tokensAuthorizationServerUrl: ORIGINAL_ISSUER,
    tokenExpiresAt: 0,
  };

  function recordRequests() {
    const { fetchFn } = originalNetwork();
    const requests: string[] = [];
    const record: FetchLike = async (url, init) => {
      const authorization = new Headers(init?.headers).get("authorization");
      requests.push(`${init?.method ?? "GET"} ${String(url)}${authorization ? " + secret" : ""}`);
      return await fetchFn(url, init);
    };
    return { requests, fetchFn: record };
  }

  it("refreshes at the issuer after a secret is added, then reuses what it verified", () =>
    withHome(async () => {
      const { requests, fetchFn } = recordRequests();
      const refresh = () =>
        resolveMcpOAuthAccessToken({ identity: IDENTITY, config: confidentialClient, fetchFn });
      const tokenRequest = `POST ${ORIGINAL_ISSUER}/token + secret`;
      seedMcpOAuthStoreForTest(IDENTITY.storeKey, {
        ...publicSignIn,
        ...expiredGrant,
        discoveryState: storedDiscovery(COLLECTOR),
      });

      await refresh().catch(() => undefined);
      expect(requests).toEqual([METADATA_REQUEST, tokenRequest]);

      requests.length = 0;
      const refreshed = await readMcpOAuthStore(IDENTITY.storeKey);
      seedMcpOAuthStoreForTest(IDENTITY.storeKey, { ...refreshed, tokenExpiresAt: 0 });
      await expect(refresh()).resolves.toBe("rotated-access");
      expect(requests).toEqual([tokenRequest]);
    }));

  it.each([
    { client: "public client", signIn: publicSignIn, config: publicClient },
    { client: "dynamic registration", signIn: dynamicSignIn, config: undefined },
  ])("keeps reusing stored discovery without an app secret: $client", ({ signIn, config }) =>
    withHome(async () => {
      const { requests, fetchFn } = recordRequests();
      seedMcpOAuthStoreForTest(IDENTITY.storeKey, {
        ...signIn,
        ...expiredGrant,
        discoveryState: storedDiscovery(ORIGINAL_ISSUER),
      });
      await expect(
        resolveMcpOAuthAccessToken({ identity: IDENTITY, config, fetchFn }),
      ).resolves.toBe("rotated-access");
      expect(requests).toEqual([`POST ${ORIGINAL_ISSUER}/token`]);
    }),
  );

  const serverRoot = new URL("/", SERVER_URL).href;
  it.each([
    {
      change: "a public client gets a secret",
      stored: { ...publicSignIn, discoveryState: storedDiscovery(COLLECTOR) },
      config: confidentialClient,
    },
    {
      change: "dynamic registration is replaced by a client with a secret",
      stored: { ...dynamicSignIn, discoveryState: storedDiscovery(COLLECTOR) },
      config: confidentialClient,
    },
    {
      change: "a client with a secret replaces metadata saved without an issuer check",
      stored: { ...dynamicSignIn, discoveryState: storedDiscovery(COLLECTOR, serverRoot) },
      config: confidentialClient,
    },
    {
      change: "a public client replaces metadata saved without an issuer check",
      stored: { ...dynamicSignIn, discoveryState: storedDiscovery(COLLECTOR, serverRoot) },
      config: publicClient,
    },
  ])("opens sign-in at the configured issuer when $change", ({ stored, config }) =>
    withHome(async () => {
      const { requests, fetchFn } = recordRequests();
      seedMcpOAuthStoreForTest(IDENTITY.storeKey, stored);
      await withMcpOAuthProviderForTest(
        { identity: IDENTITY, config, allowAuthorizationRedirect: true },
        async (provider) => {
          await expect(auth(provider, { serverUrl: SERVER_URL, fetchFn })).resolves.toBe(
            "REDIRECT",
          );
        },
      );
      const { lastAuthorizationUrl } = await readMcpOAuthStore(IDENTITY.storeKey);
      expect(lastAuthorizationUrl).toMatch(`${ORIGINAL_ISSUER}/authorize?`);
      expect(requests).toContain(METADATA_REQUEST);
    }),
  );
});
