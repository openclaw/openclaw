import { beforeEach, expect, it, vi } from "vitest";
import { parsePairingString } from "../../chrome-extension/modules/relay-core.js";
import { relayTestKey } from "../../chrome-extension/relay-key.test-support.js";
import { buildBrowserExtensionPairing as buildPairing } from "./extension-pairing.js";
import { relayKeyIdFromHex } from "./extension-relay/auth-v2-crypto.js";
import { ensureExtensionRelayToken } from "./extension-relay/relay-auth.js";

vi.mock("./extension-relay/relay-auth.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./extension-relay/relay-auth.js")>();
  return { ...actual, ensureExtensionRelayToken: vi.fn(actual.ensureExtensionRelayToken) };
});

const runningGateway = vi.hoisted(() => vi.fn());
vi.mock("openclaw/plugin-sdk/gateway-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/gateway-runtime")>()),
  callGatewayFromCli: runningGateway,
}));
vi.mock("openclaw/plugin-sdk/gateway-config-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/gateway-config-runtime")>()),
  resolveAuthenticatedLocalGatewayTargetV1: async () => ({
    port: 18892,
    url: "ws://127.0.0.1:18892",
  }),
}));

vi.mock("./extension-host-config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./extension-host-config.js")>()),
  readBrowserHostConfig: async () => ({
    browser: { profiles: { work: { driver: "extension", cdpPort: 19442 } } },
  }),
}));

const RELAY_KEY = relayTestKey(5);
const extensionProfile = (cdpPort: number) => ({ driver: "extension" as const, cdpPort });
const gatewayTransport = { localTransport: "gateway" as const };
beforeEach(() => {
  vi.mocked(ensureExtensionRelayToken).mockResolvedValue(RELAY_KEY);
});

it("binds native bootstrap to the selected profile instead of the first extension relay", async () => {
  const cfg = {
    browser: {
      defaultProfile: "work",
      profiles: {
        first: extensionProfile(19441),
        work: extensionProfile(19442),
      },
    },
  };
  const legacy = await buildPairing({ cfg, ...gatewayTransport });
  expect(legacy.relayPort).toBe(19441);
  expect(new URL(legacy.pairingString).searchParams.has("profile")).toBe(false);
  const result = await buildPairing({ cfg, profile: "work", ...gatewayTransport });
  expect(result.relayPort).toBe(19442);
  expect(new URL(result.pairingString).searchParams.get("profile")).toBe("work");
  await expect(buildPairing({ cfg, profile: "missing" })).rejects.toThrow(
    "existing extension profile",
  );
});

it.each(["browser-node", "direct-remote"] as const)(
  "routes %s pairing to the correct host",
  async (topology) => {
    const direct = topology === "direct-remote";
    const relayPort = direct ? 19197 : 19198;
    const gatewayUrl = direct ? "wss://gateway.example.com:9443" : "wss://gateway.example.com:9444";
    const browser = { profiles: { chrome: extensionProfile(relayPort) } };
    const params = direct
      ? { cfg: { browser }, gatewayUrl }
      : {
          cfg: { browser, gateway: { mode: "remote" as const, remote: { url: gatewayUrl } } },
        };
    await expect(buildPairing(params)).resolves.toEqual({
      pairingString: direct
        ? `wss://gateway.example.com:9443/browser/extension?gateway=wss%3A%2F%2Fgateway.example.com%3A9443#${RELAY_KEY}`
        : `ws://127.0.0.1:19198/extension?gateway=wss%3A%2F%2Fgateway.example.com%3A9444#${RELAY_KEY}`,
      relayPort,
      topology,
    });
  },
);

it.each([2, 3] as const)(
  "pairs a local browser node without an unusable v%s Gateway hint",
  async (authVersion) => {
    const browser = { profiles: { chrome: extensionProfile(19199) } };
    const url = "ws://gateway.example.test:8080";
    const result = await buildPairing({
      cfg: { browser, gateway: { mode: "remote", remote: { url } } },
      authVersion,
    });
    expect(result.topology).toBe("browser-node");
    expect(parsePairingString(result.pairingString)).toEqual({
      relayUrl:
        authVersion === 3
          ? "ws://127.0.0.1:19199/extension?profile=chrome"
          : "ws://127.0.0.1:19199/extension",
      token: RELAY_KEY,
      ...(authVersion === 3 ? { listener: "relay:19199" } : {}),
    });
  },
);

it.each([
  ["wss://gateway.example.test:9444", true],
  ["ws://127.0.0.1:18789", true],
  ["wss://gateway.example.test/?debug=1", false],
  ["wss://gateway.example.test/#fragment", false],
] as const)("preserves a browser-node hint only if accepted: %s", async (url, accepted) => {
  const cfg = { gateway: { mode: "remote" as const, remote: { url } } };
  const pairing = parsePairingString((await buildPairing({ cfg })).pairingString);
  expect(pairing).not.toBeNull();
  expect(pairing?.gatewayUrl).toBe(accepted ? url : undefined);
});

it("still rejects a direct plaintext remote Gateway", async () => {
  await expect(buildPairing({ cfg: {}, gatewayUrl: "ws://gateway.example.test" })).rejects.toThrow(
    "must use wss://",
  );
});

it("requires an explicit certificate hostname for local Gateway TLS", async () => {
  await expect(buildPairing({ cfg: { gateway: { tls: { enabled: true } } } })).rejects.toThrow(
    "--gateway-url wss://<certificate-host>",
  );
});

it("requires confirmation from the running Gateway before migrating native pairings", async () => {
  const cfg = { browser: { profiles: { work: extensionProfile(19442) } } };
  const request = () => buildPairing({ cfg, profile: "work", ...gatewayTransport, authVersion: 3 });
  runningGateway.mockRejectedValueOnce(new Error("Descriptor unavailable"));
  await expect(request()).rejects.toThrow("Descriptor unavailable");
  runningGateway.mockResolvedValueOnce({
    defaultProfile: true,
    gatewayPort: 18892,
    relayPort: 19442,
    profile: "work",
    keyId: relayKeyIdFromHex(RELAY_KEY),
  });
  const paired = new URL((await request()).pairingString);
  expect(paired.searchParams.get("defaultProfile")).toBe("1");
  expect(paired.searchParams.get("listener")).toBe("gateway:18892");
  expect(paired.searchParams.get("profile")).toBe("work");
  expect(paired.searchParams.get("relayPort")).toBe("19442");
});

it("uses the existing native format only for an authenticated unsupported descriptor route", async () => {
  const { buildBrowserNativeHostPairing } = await import("./extension-native-host.runtime.js");
  const request = () => buildBrowserNativeHostPairing("work", 3);
  const routeError = (gatewayCode: string) =>
    Object.assign(new Error("Not Found"), {
      name: "GatewayClientRequestError",
      gatewayCode,
      details: { error: "Not Found" },
      retryable: false,
    });
  runningGateway.mockRejectedValueOnce(routeError("INVALID_REQUEST"));
  const pairing = new URL((await request()).pairingString);
  expect(pairing.searchParams.has("listener")).toBe(false);
  expect(pairing.searchParams.get("profile")).toBe("work");
  runningGateway.mockRejectedValueOnce(new Error("Not Found"));
  await expect(request()).rejects.toThrow("Not Found");
  runningGateway.mockRejectedValueOnce(routeError("UNAVAILABLE"));
  await expect(request()).rejects.toThrow("Not Found");
});
