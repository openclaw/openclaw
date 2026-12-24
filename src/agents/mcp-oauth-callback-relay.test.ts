import { describe, expect, it, onTestFinished, vi } from "vitest";
import * as guard from "../infra/net/fetch-guard.js";
import { resolveMcpOAuthCallbackRelay } from "./mcp-oauth-callback-relay.js";

const documentUrl = "https://clients.example:8443/oauth/openclaw.json";
const relay = "https://clients.example:8443/oauth/relay/callback";
const gateway = "https://gw.example/oauth/provider/callback";

function serve(response: Response) {
  const release = vi.fn(async () => {});
  const fetch = vi.spyOn(guard, "fetchWithSsrFGuard").mockResolvedValue({
    response,
    release,
    finalUrl: documentUrl,
  });
  return { fetch, release };
}

describe("MCP callback relay selection", () => {
  it.each([
    { direct: gateway, uris: [relay], expected: relay },
    { direct: gateway, uris: [relay, gateway], expected: undefined },
    {
      direct: "http://localhost:19432/oauth/provider/callback",
      uris: [relay, "http://localhost/oauth/provider/callback"],
      expected: undefined,
    },
    { direct: "http://[::1]:19432/oauth/provider/callback", uris: [relay], expected: relay },
    { direct: gateway, uris: [relay + "/"], expected: undefined },
    { direct: gateway, uris: ["https://other.example/oauth/relay/callback"], expected: undefined },
    { direct: gateway, uris: [relay, 42], expected: undefined },
  ])("selects $expected for $direct with $uris", async ({ direct, uris, expected }) => {
    const { fetch, release } = serve(Response.json({ redirect_uris: uris }));
    using mock = fetch;
    await expect(resolveMcpOAuthCallbackRelay(documentUrl, direct)).resolves.toBe(expected);
    expect(mock).toHaveBeenCalledWith(
      expect.objectContaining({ url: documentUrl, requireHttps: true, maxRedirects: 0 }),
    );
    expect(release).toHaveBeenCalledOnce();
  });

  it.each(["http://127.0.0.2", "http://gw.example"])(
    "does not send unsupported Gateway origin %s to the relay",
    async (origin) => {
      using fetch = vi.spyOn(guard, "fetchWithSsrFGuard");
      await expect(
        resolveMcpOAuthCallbackRelay(documentUrl, origin + "/oauth/provider/callback"),
      ).resolves.toBeUndefined();
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it("reaches the client document through the environment proxy", async () => {
    class EnvProxyDispatcher {
      dispatch = vi.fn();
    }
    const dispatchers: unknown[] = [];
    const testGlobal = globalThis as Record<string, unknown>;
    const undiciDepsKey = "__OPENCLAW_TEST_UNDICI_RUNTIME_DEPS__";
    for (const key of ["NO_PROXY", "no_proxy", "OPENCLAW_PROXY_ACTIVE"]) {
      vi.stubEnv(key, "");
    }
    vi.stubEnv("HTTPS_PROXY", "http://proxy.example:8080");
    vi.stubEnv("https_proxy", "http://proxy.example:8080");
    testGlobal[undiciDepsKey] = {
      Agent: vi.fn(),
      EnvHttpProxyAgent: EnvProxyDispatcher,
      ProxyAgent: vi.fn(),
      fetch: async (_url: unknown, init?: { dispatcher?: unknown }) => {
        dispatchers.push(init?.dispatcher);
        return Response.json({ redirect_uris: [relay] });
      },
    };
    onTestFinished(() => {
      vi.unstubAllEnvs();
      delete testGlobal[undiciDepsKey];
    });

    await expect(resolveMcpOAuthCallbackRelay(documentUrl, gateway)).resolves.toBe(relay);
    expect(dispatchers).toEqual([expect.any(EnvProxyDispatcher)]);
  });

  it("ignores an oversized document even if it contains the relay URI", async () => {
    const { fetch, release } = serve(
      Response.json({ redirect_uris: [relay], ignored: "x".repeat(256 * 1024) }),
    );
    using mock = fetch;
    await expect(resolveMcpOAuthCallbackRelay(documentUrl, gateway)).resolves.toBeUndefined();
    expect(mock).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
  });
});
