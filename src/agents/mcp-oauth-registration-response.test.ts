import { auth, type OAuthClientProvider } from "@modelcontextprotocol/client";
import { describe, expect, it, vi } from "vitest";
import { withMcpRegistrationResponseCompatibility } from "./mcp-oauth-registration-response.js";

const registration = "https://app.holded.com/api/v2/mcp/oauth/register";

describe("Holded registration compatibility", () => {
  it.each([null, "openclaw"])("reaches authorization with software_id=%s", async (softwareId) => {
    let client: Awaited<ReturnType<OAuthClientProvider["clientInformation"]>>;
    const redirect = vi.fn();
    const provider: OAuthClientProvider = {
      redirectUrl: "http://127.0.0.1:8989/callback",
      clientMetadata: { redirect_uris: ["http://127.0.0.1:8989/callback"] },
      clientInformation: () => client,
      saveClientInformation: (value) => {
        client = value;
      },
      tokens: () => undefined,
      saveTokens: () => {
        throw new Error("Unexpected token exchange");
      },
      redirectToAuthorization: redirect,
      saveCodeVerifier: () => {},
      codeVerifier: () => "fixture-verifier",
    };
    const fetchFn = withMcpRegistrationResponseCompatibility(async (input) => {
      const url = String(input);
      if (url.includes("oauth-protected-resource")) {
        return Response.json({
          resource: "https://mcp.holded.com/mcp",
          authorization_servers: ["https://app.holded.com"],
        });
      }
      if (url.includes("oauth-authorization-server")) {
        return Response.json({
          issuer: "https://app.holded.com",
          authorization_endpoint: "https://app.holded.com/api/v2/mcp/oauth/authorize",
          token_endpoint: "https://app.holded.com/api/v2/mcp/oauth/token",
          registration_endpoint: registration,
          response_types_supported: ["code"],
          code_challenge_methods_supported: ["S256"],
        });
      }
      expect(url).toBe(registration);
      // Field shape from Holded's HTTP 201, with synthetic client identifier.
      return Response.json(
        {
          client_id: "fixture-client",
          client_name: "OpenClaw MCP",
          redirect_uris: ["http://127.0.0.1:8989/callback"],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
          software_id: softwareId,
        },
        { status: 201 },
      );
    });
    await expect(
      auth(provider, { serverUrl: "https://mcp.holded.com/mcp", fetchFn }),
    ).resolves.toBe("REDIRECT");
    expect(redirect).toHaveBeenCalledOnce();
    expect(redirect.mock.calls[0][0].searchParams.get("client_id")).toBe("fixture-client");
    expect(client?.software_id).toBe(softwareId ?? undefined);
  });

  it.each([
    [registration, "GET", 201],
    [registration, "POST", 400],
  ] as const)("leaves other paths untouched: %s %s %s", async (url, method, status) => {
    const original = Response.json({ software_id: null }, { status });
    const fetchFn = withMcpRegistrationResponseCompatibility(async () => original);
    expect(await fetchFn(url, { method })).toBe(original);
  });

  it.each(["string", "URL", "Request"])(
    "normalizes registration metadata for %s inputs",
    async (form) => {
      const url = "https://example.test/clients";
      const fetchFn = withMcpRegistrationResponseCompatibility(async () =>
        Response.json(
          { client_id: "example", software_id: null, software_version: null, client_name: null },
          { status: 201 },
        ),
      ) as typeof fetch;
      const input =
        form === "Request"
          ? new Request(url, { method: "POST" })
          : form === "URL"
            ? new URL(url)
            : url;
      const response = await fetchFn(input, form === "Request" ? undefined : { method: "POST" });
      expect(await response.json()).toEqual({ client_id: "example", client_name: null });
    },
  );

  it.each([
    "invalid JSON",
    '{ "software_id": null }',
    '{ "client_id": "x", "software_version": "1" }',
  ])("passes original bytes and headers to the SDK for %s", async (body) => {
    const original = new Response(body, {
      status: 201,
      statusText: "Created",
      headers: { "x-test": "present" },
    });
    const fetchFn = withMcpRegistrationResponseCompatibility(async () => original);
    const response = await fetchFn("https://example.test/clients", { method: "POST" });
    expect(await response.text()).toBe(body);
    expect(response.status).toBe(201);
    expect(response.statusText).toBe("Created");
    expect(response.headers.get("x-test")).toBe("present");
  });
  it("passes through a response larger than the inspection limit", async () => {
    const body = "x".repeat(262_145);
    const original = new Response(body, { status: 201 });
    const fetchFn = withMcpRegistrationResponseCompatibility(async () => original);
    const response = await fetchFn("https://example.test/clients", { method: "POST" });
    expect(response).toBe(original);
    expect(await response.text()).toBe(body);
  });
});
