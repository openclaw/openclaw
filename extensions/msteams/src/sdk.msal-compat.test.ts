import { createRequire } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadMSTeamsSdkWithAuth } from "./sdk.js";

const require = createRequire(import.meta.url);
const tenant = "11111111-1111-1111-1111-111111111111";
const clientId = "22222222-2222-2222-2222-222222222222";
const authority = "https://login.microsoftonline.com/" + tenant;
const metadata = {
  issuer: authority + "/v2.0",
  authorization_endpoint: authority + "/oauth2/v2.0/authorize",
  token_endpoint: authority + "/oauth2/v2.0/token",
  jwks_uri: authority + "/discovery/v2.0/keys",
  end_session_endpoint: authority + "/oauth2/v2.0/logout",
};
const token = [
  Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url"),
  Buffer.from(JSON.stringify({ appid: clientId, tid: tenant, exp: 4102444800 })).toString(
    "base64url",
  ),
  "fixture",
].join(".");

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Teams SDK MSAL compatibility", () => {
  it("resolves the patched MSAL from the Teams SDK dependency edge", () => {
    const teamsRequire = createRequire(require.resolve("@microsoft/teams.apps"));
    expect(teamsRequire("@azure/msal-node/package.json")).toMatchObject({ version: "7.1.2" });
  });

  it("acquires a client-credentials token through the real SDK and MSAL", async () => {
    const requests: URLSearchParams[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const requestUrl = new URL(url);
        expect(requestUrl.hostname).toBe("login.microsoftonline.com");
        if (requestUrl.pathname.endsWith("/openid-configuration")) {
          return Response.json(metadata);
        }
        if (requestUrl.pathname.includes("/discovery/instance")) {
          return Response.json({
            tenant_discovery_endpoint: authority + "/v2.0/.well-known/openid-configuration",
            metadata: [
              {
                preferred_network: requestUrl.hostname,
                preferred_cache: requestUrl.hostname,
                aliases: [requestUrl.hostname],
              },
            ],
          });
        }
        expect(requestUrl.origin + requestUrl.pathname).toBe(metadata.token_endpoint);
        requests.push(new URLSearchParams(typeof init?.body === "string" ? init.body : ""));
        return Response.json({ token_type: "Bearer", access_token: token, expires_in: 3600 });
      }),
    );
    const { app } = await loadMSTeamsSdkWithAuth({
      type: "secret",
      appId: clientId,
      appPassword: "fixture-secret",
      tenantId: tenant,
    });
    const result = await app.tokenProvider.getAppToken("https://graph.microsoft.com/.default");
    expect(String(result)).toBe(token);
    expect(requests.map((form) => form.get("grant_type"))).toEqual(["client_credentials"]);
    expect(requests[0]?.get("client_id")).toBe(clientId);
    expect(requests[0]?.get("client_secret")).toBe("fixture-secret");
  });
});
