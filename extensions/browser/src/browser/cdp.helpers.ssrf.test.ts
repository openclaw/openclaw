import * as ssrfRuntime from "openclaw/plugin-sdk/ssrf-runtime";
import { afterEach, expect, it, vi } from "vitest";
import { resolveCdpReachabilityPolicy } from "./cdp-reachability-policy.js";
import {
  assertCdpEndpointAllowed,
  fetchJson,
  scopeCdpPolicyToConfiguredEndpoint,
} from "./cdp.helpers.js";
import { resolveBrowserConfig, resolveProfile } from "./config.js";
import { assertBrowserNavigationAllowed } from "./navigation-guard.js";

const { lookup } = vi.hoisted(() => ({ lookup: vi.fn<ssrfRuntime.LookupFn>() }));
vi.mock("node:dns/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:dns/promises")>();
  return { ...actual, lookup, default: { ...actual, lookup } };
});

const fetchWithSsrFGuard = ssrfRuntime.fetchWithSsrFGuard;

afterEach(() => {
  vi.restoreAllMocks();
});

it.each(["browser.lan", "browser", "browser.example.com"])(
  "connects only the admitted CDP origin at %s",
  async (hostname) => {
    lookup.mockResolvedValue([{ address: "10.0.0.8", family: 4 }]);
    const fetch = vi.fn(async () => new Response(JSON.stringify({ Browser: "fixture" })));
    vi.spyOn(ssrfRuntime, "fetchWithSsrFGuard").mockImplementation((params) =>
      fetchWithSsrFGuard({ ...params, fetchImpl: fetch, lookupFn: lookup }),
    );
    const cdpUrl = `https://${hostname}:9222`;
    const config = resolveBrowserConfig({
      ssrfPolicy: { dangerouslyAllowPrivateNetwork: false, allowedHostnames: [hostname] },
      profiles: { remote: { cdpUrl, color: "#123456" } },
    });
    const profile = resolveProfile(config, "remote");
    if (!profile) {
      throw new Error("Expected remote CDP fixture profile");
    }
    const policy = resolveCdpReachabilityPolicy(profile, config.ssrfPolicy);
    await expect(fetchJson(`${cdpUrl}/json/version`, 1000, undefined, policy)).resolves.toEqual({
      Browser: "fixture",
    });
    await expect(
      assertCdpEndpointAllowed(`wss://${hostname}:9222/devtools/browser/fixture`, policy, {
        source: "discovered",
        configuredUrl: cdpUrl,
      }),
    ).resolves.toMatchObject({ addresses: ["10.0.0.8"] });
    await expect(
      assertCdpEndpointAllowed(
        cdpUrl,
        scopeCdpPolicyToConfiguredEndpoint(cdpUrl, config.ssrfPolicy),
      ),
    ).resolves.toMatchObject({ addresses: ["10.0.0.8"] });
    await expect(
      assertCdpEndpointAllowed(`wss://${hostname}:9443/devtools/browser/fixture`, policy, {
        source: "discovered",
        configuredUrl: cdpUrl,
      }),
    ).rejects.toThrow("browser endpoint blocked by policy");
    await expect(
      assertBrowserNavigationAllowed({ url: cdpUrl, ssrfPolicy: config.ssrfPolicy }),
    ).rejects.toThrow(/private\/internal\/special-use/);
    await expect(
      fetchJson(`https://${hostname}:9443/json/version`, 1000, undefined, policy),
    ).rejects.toThrow("browser endpoint blocked by policy");
    expect(fetch).toHaveBeenCalledOnce();
  },
);

it.each(["169.254.169.254", "127.0.0.1", "0.0.0.0"])(
  "blocks dangerous CDP DNS answer %s despite endpoint trust",
  async (address) => {
    lookup.mockResolvedValue([{ address, family: 4 }]);
    const url = "wss://browser.lan:9222/devtools/browser/fixture";
    await expect(
      assertCdpEndpointAllowed(
        url,
        scopeCdpPolicyToConfiguredEndpoint(url, { allowedHostnames: ["browser.lan"] }),
      ),
    ).rejects.toThrow("browser endpoint blocked by policy");
  },
);
