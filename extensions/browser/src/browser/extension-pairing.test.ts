import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { parsePairingString } from "../../chrome-extension/modules/relay-core.js";
import { relayTestKey } from "../../chrome-extension/relay-key.test-support.js";
import { resolveRelayAuthRelease } from "../../scripts/relay-auth-release.mjs";
import { relayKeyIdFromHex } from "./extension-relay/auth-v3-crypto.js";

const gateway = vi.hoisted(() => ({
  listenerPort: 19001,
  relayPort: 19197,
  profile: "chrome",
  call: vi.fn(),
}));
vi.mock("openclaw/plugin-sdk/gateway-runtime", async (original) => ({
  ...(await original<typeof import("openclaw/plugin-sdk/gateway-runtime")>()),
  callGatewayFromCli: gateway.call,
}));
vi.mock("openclaw/plugin-sdk/gateway-config-runtime", async (original) => ({
  ...(await original<typeof import("openclaw/plugin-sdk/gateway-config-runtime")>()),
  resolveLocalHostIdentityV1: async () => "a".repeat(64),
  resolveAuthenticatedLocalGatewayTargetV1: async () => ({
    port: gateway.listenerPort,
    url: `ws://127.0.0.1:${gateway.listenerPort}`,
  }),
}));
vi.mock("./extension-relay/relay-auth.js", async (original) => ({
  ...(await original<typeof import("./extension-relay/relay-auth.js")>()),
  ensureExtensionRelayToken: async () => relayTestKey(5),
}));
const RELAY_KEY = relayTestKey(5);
const extensionProfile = (cdpPort: number) => ({ driver: "extension" as const, cdpPort });
let buildPairing: typeof import("./extension-pairing.js").buildBrowserExtensionPairing;
beforeEach(async () => {
  vi.stubGlobal(
    "BROWSER_RELAY_AUTH_RELEASE",
    resolveRelayAuthRelease(
      JSON.stringify({
        phase: "rehearsal",
        effectivePhase: "grace",
        clockAt: "2030-01-01T00:00:00.000Z",
        v2ExpiresAt: "2030-02-01T00:00:00.000Z",
      }),
    ),
  );
  vi.resetModules();
  gateway.listenerPort = 19001;
  gateway.relayPort = 19197;
  gateway.profile = "chrome";
  gateway.call.mockImplementation(async () => ({
    schemaVersion: 1,
    authVersion: 3,
    owner: "a".repeat(64),
    profile: gateway.profile,
    relayPort: gateway.relayPort,
    keyId: relayKeyIdFromHex(RELAY_KEY),
    listener: `gateway:${gateway.listenerPort}`,
    minimumAuthVersion: 2,
  }));
  ({ buildBrowserExtensionPairing: buildPairing } = await import("./extension-pairing.js"));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});
it("preserves the Store 2.3 default pairing shape and selected profile", async () => {
  const cfg = {
    browser: {
      defaultProfile: "work",
      profiles: { first: extensionProfile(19441), work: extensionProfile(19442) },
    },
  };
  const legacy = await buildPairing({ cfg, localTransport: "gateway" });
  expect(legacy.relayPort).toBe(19441);
  expect([...new URL(legacy.pairingString).searchParams.keys()]).toEqual(["gateway"]);
  const selected = await buildPairing({ cfg, profile: "work", localTransport: "gateway" });
  expect(selected.relayPort).toBe(19442);
  expect([...new URL(selected.pairingString).searchParams.keys()].toSorted()).toEqual([
    "gateway",
    "profile",
  ]);
  expect(parsePairingString(selected.pairingString)?.authVersion).toBe(2);
  await expect(buildPairing({ cfg, profile: "missing" })).rejects.toThrow(
    "existing extension profile",
  );
});
it.each(["browser-node", "direct-remote"] as const)(
  "routes explicit-v3 %s pairing to the authenticated host",
  async (topology) => {
    const direct = topology === "direct-remote";
    const relayPort = direct ? 19197 : 19198;
    const gatewayUrl = direct ? "wss://gateway.example.com:9443" : "wss://gateway.example.com:9444";
    const browser = { profiles: { chrome: extensionProfile(relayPort) } };
    const params = direct
      ? { cfg: { browser }, gatewayUrl }
      : { cfg: { browser, gateway: { mode: "remote" as const, remote: { url: gatewayUrl } } } };
    const result = await buildPairing({ ...params, authVersion: 3 });
    expect(result).toMatchObject({ relayPort, topology });
    expect(parsePairingString(result.pairingString)).toEqual({
      relayUrl: direct
        ? "wss://gateway.example.com:9443/browser/extension"
        : "ws://127.0.0.1:19198/extension",
      token: RELAY_KEY,
      gatewayUrl,
      authVersion: 3,
      listener: direct ? "gateway:19001" : "relay:19198",
      pairingSchemaVersion: 1,
      owner: "a".repeat(64),
      browserProfile: "chrome",
      keyId: relayKeyIdFromHex(RELAY_KEY),
      localRelayPort: relayPort,
    });
  },
);
it("binds a different-port Gateway tunnel to the authenticated listening port", async () => {
  gateway.listenerPort = 7024;
  const result = await buildPairing({
    cfg: { gateway: { port: 19001 } },
    gatewayUrl: "ws://127.0.0.1:17777",
    authVersion: 3,
  });
  const url = new URL(result.pairingString);
  expect(url.port).toBe("17777");
  expect(url.searchParams.get("listener")).toBe("gateway:7024");
});
it("requires explicit v3 after grace and a certificate hostname for legacy local TLS", async () => {
  await expect(buildPairing({ cfg: { gateway: { tls: { enabled: true } } } })).rejects.toThrow(
    "--gateway-url wss://<certificate-host>",
  );
  vi.stubGlobal("BROWSER_RELAY_AUTH_RELEASE", resolveRelayAuthRelease());
  vi.resetModules();
  ({ buildBrowserExtensionPairing: buildPairing } = await import("./extension-pairing.js"));
  await expect(buildPairing({ cfg: {} })).rejects.toThrow("v3 is required");
  expect(
    parsePairingString((await buildPairing({ cfg: {}, authVersion: 3 })).pairingString)
      ?.authVersion,
  ).toBe(3);
});
