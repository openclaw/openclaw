import { afterEach, describe, expect, it, vi } from "vitest";
import { storageArea } from "./browser.test-support.js";
import { deriveRelayAuthKeyId } from "./relay-auth-v3-crypto.js";
import {
  createPairingConfigStore,
  parsePairingString,
  reconnectDelayMs,
  directLoopbackRelayPort,
} from "./relay-core.js";

afterEach(() => vi.unstubAllGlobals());

const RELAY_SECRET = "a".repeat(64);
const localPairing = { relayUrl: "ws://127.0.0.1:18797/extension", token: RELAY_SECRET };
const pairingKeys = [
  "relayUrl",
  "gatewayUrl",
  "token",
  "authVersion",
  "listener",
  "pairingSchemaVersion",
  "owner",
  "browserProfile",
  "keyId",
  "localRelayPort",
];

function pairingStore(stored: Record<string, unknown> = {}) {
  const storage = storageArea(stored);
  vi.stubGlobal("chrome", { storage: { local: storage } });
  return { stored: storage.values, ...storage, store: createPairingConfigStore() };
}

describe("relay migration recovery", () => {
  it.each(["clear", "replace"] as const)(
    "requires new rollback consent after %s",
    async (action) => {
      const modern = { ...localPairing, authVersion: 3 as const, listener: "relay:18797" as const };
      const { store, stored } = pairingStore();
      await store.save(modern, "blue", "selected");
      await store.allowRollback();
      if (action === "clear") {
        await store.clear();
      } else {
        await store.save(
          { relayUrl: "ws://127.0.0.1:18800/extension", token: "b".repeat(64) },
          "blue",
          "selected",
        );
      }
      expect(stored.relayProtocolRollbackV1).toBeUndefined();
      await expect(store.save(localPairing, "blue", "selected")).rejects.toThrow(
        "requires Browser Relay Authentication v3",
      );
    },
  );

  it("refreshes only matching HTTPS metadata and retains the v3 requirement after failure", async () => {
    const relayUrl = "wss://gateway.example.com/browser/extension";
    const { store } = pairingStore({ relayUrl, token: RELAY_SECRET, accessMode: "selected" });
    const fetcher = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        schemaVersion: 1,
        authVersion: 3,
        minimumAuthVersion: 2,
        keyId: await deriveRelayAuthKeyId(RELAY_SECRET),
        listener: "gateway:18789",
      }),
    });
    vi.stubGlobal("fetch", fetcher);
    await store.refreshTrustedTls();
    expect(await store.read()).toMatchObject({
      relayUrl,
      authVersion: 3,
      listener: "gateway:18789",
      accessMode: "selected",
    });
    fetcher.mockRejectedValue(new Error("offline"));
    await store.refreshTrustedTls();
    await expect(
      store.save({ relayUrl, token: RELAY_SECRET }, "orange", "selected"),
    ).rejects.toThrow("requires Browser Relay Authentication v3");
  });

  it("keeps the exact tunnel and access mode, scopes rollback, and clears it after v3", async () => {
    const { store, stored } = pairingStore({
      ...localPairing,
      relayUrl: "ws://127.0.0.1:17777/extension",
      accessMode: "selected",
      groupColor: "blue",
    });
    const descriptor = `ws://127.0.0.1:18797/extension?listener=relay%3A18797#${RELAY_SECRET}`;
    await store.refresh(descriptor);
    const current = await store.read();
    expect(current).toMatchObject({
      relayUrl: "ws://127.0.0.1:17777/extension",
      listener: "relay:18797",
      authVersion: 3,
      accessMode: "selected",
      groupColor: "blue",
    });
    const history = { ...(stored.relayProtocolMinimumV1 as Record<string, unknown>) };
    await store.allowRollback();
    expect(await store.read()).toMatchObject({
      authVersion: 2,
      rollbackAllowed: true,
      accessMode: "selected",
    });
    expect(stored.relayProtocolMinimumV1).toEqual(history);
    await expect(
      store.save(
        { ...localPairing, relayUrl: current.relayUrl, token: "b".repeat(64) },
        "blue",
        "selected",
      ),
    ).rejects.toThrow("requires Browser Relay Authentication v3");
    await store.refresh(descriptor);
    expect(await store.confirmAuthenticated({ ...current, authVersion: 3 })).toBe(true);
    expect(stored.relayProtocolRollbackV1).toBeUndefined();
    await expect(
      store.save({ ...localPairing, relayUrl: current.relayUrl }, "blue", "selected"),
    ).rejects.toThrow("requires Browser Relay Authentication v3");
  });
});

describe("parsePairingString", () => {
  it("retains and canonicalizes the profile auth binding while stripping the Gateway hint", () => {
    const pairing = `ws://127.0.0.1:18797/extension?profile=work&gateway=${encodeURIComponent("wss://gateway.example.com")}#${RELAY_SECRET}`;
    expect(parsePairingString(pairing)).toEqual({
      relayUrl: "ws://127.0.0.1:18797/extension?profile=work",
      token: RELAY_SECRET,
      authVersion: 2,
      gatewayUrl: "wss://gateway.example.com",
    });
  });

  it("keeps an explicitly paired tunnel listener separate from its connection URL", () => {
    expect(
      parsePairingString(`ws://127.0.0.1:17777/extension?listener=relay%3A18797#${RELAY_SECRET}`),
    ).toEqual({
      relayUrl: "ws://127.0.0.1:17777/extension",
      token: RELAY_SECRET,
      authVersion: 3,
      listener: "relay:18797",
    });
    expect(
      parsePairingString(`ws://127.0.0.1:17777/extension?listener=gateway%3A18797#${RELAY_SECRET}`),
    ).toBeNull();
  });

  it.each(["ws://[::1]:18797/extension", "ws://[::ffff:127.0.0.1]:18797/extension"])(
    "accepts the supported relay transport %s",
    (relayUrl) => {
      expect(parsePairingString(`${relayUrl}#${RELAY_SECRET}`)?.token).toBe(RELAY_SECRET);
    },
  );

  it.each([
    ["an empty string", ""],
    ["an HTTP URL", `http://127.0.0.1/extension#${RELAY_SECRET}`],
    ["a non-loopback plaintext URL", `ws://gateway.example.com/extension#${RELAY_SECRET}`],
    ["a remote relay path", `wss://gateway.example.com/extension#${RELAY_SECRET}`],
    [
      "a proxy-prefixed remote relay path",
      `wss://gateway.example.com/proxy/browser/extension#${RELAY_SECRET}`,
    ],
    [
      "a proxy-prefixed loopback direct-Gateway path",
      `ws://127.0.0.1:18789/proxy/browser/extension#${RELAY_SECRET}`,
    ],
    [
      "a suffixed remote relay path",
      `wss://gateway.example.com/browser/extension/extra#${RELAY_SECRET}`,
    ],
    ["relay credentials", `wss://user:pass@gateway.example.com/extension#${RELAY_SECRET}`],
    ["the wrong path", `ws://127.0.0.1/other#${RELAY_SECRET}`],
    ["a missing secret", "ws://127.0.0.1/extension#"],
    ["a short secret", "ws://127.0.0.1/extension#abc123"],
    ["an uppercase secret", `ws://127.0.0.1/extension#${"A".repeat(64)}`],
    ["an unknown query parameter", `ws://127.0.0.1/extension?token=nope#${RELAY_SECRET}`],
    ["duplicate profiles", `ws://127.0.0.1/extension?profile=one&profile=two#${RELAY_SECRET}`],
    [
      "duplicate Gateway hints",
      `ws://127.0.0.1/extension?gateway=wss%3A%2F%2Fone.example&gateway=wss%3A%2F%2Ftwo.example#${RELAY_SECRET}`,
    ],
    ["an empty Gateway hint", `ws://127.0.0.1/extension?gateway=#${RELAY_SECRET}`],
    [
      "a credentialed Gateway hint",
      `ws://127.0.0.1/extension?gateway=${encodeURIComponent("wss://user:pass@gateway.example.com")}#${RELAY_SECRET}`,
    ],
    [
      "an insecure remote Gateway hint",
      `ws://127.0.0.1/extension?gateway=${encodeURIComponent("ws://gateway.example.com")}#${RELAY_SECRET}`,
    ],
  ])("rejects %s", (_label, pairing) => {
    expect(parsePairingString(pairing)).toBeNull();
  });
});

describe("persisted pairing storage", () => {
  it("accepts an exact direct relay with its matching trailing-slash Gateway hint", async () => {
    const stored = {
      relayUrl: "wss://gateway.example.com/browser/extension",
      token: RELAY_SECRET,
      gatewayUrl: "wss://gateway.example.com/",
    };
    await expect(pairingStore(stored).store.read()).resolves.toMatchObject(stored);
  });

  it("retains an existing old-host v2 pairing without learning a version from its URL", async () => {
    const { store, set } = pairingStore({ ...localPairing, gatewayUrl: "", groupColor: "orange" });
    expect(await store.read()).toMatchObject({
      ...localPairing,
      authVersion: 2,
      accessMode: "selected",
    });
    expect(set).toHaveBeenCalledWith({ authVersion: 2, accessMode: "selected" });
  });

  it("retains the trusted v3 minimum through unpair, restart and key rotation", async () => {
    const modern = {
      ...localPairing,
      authVersion: 3 as const,
      listener: "relay:18797" as const,
      pairingSchemaVersion: 1 as const,
      owner: "1".repeat(64),
      browserProfile: "chrome",
      keyId: await deriveRelayAuthKeyId(RELAY_SECRET),
      localRelayPort: 18797,
    };
    const { store, stored } = pairingStore({
      ...localPairing,
      accessMode: "selected",
      groupColor: "blue",
    });
    await store.save(modern, "blue", "selected");
    await store.clear();
    const restarted = createPairingConfigStore();
    await expect(restarted.save(localPairing, "blue", "selected")).rejects.toThrow(
      "requires Browser Relay Authentication v3",
    );
    const rotatedToken = "b".repeat(64);
    await restarted.save(
      { ...modern, token: rotatedToken, keyId: await deriveRelayAuthKeyId(rotatedToken) },
      "blue",
      "selected",
    );
    await expect(restarted.save({ ...localPairing, token: rotatedToken }, "blue")).rejects.toThrow(
      "requires Browser Relay Authentication v3",
    );
    await restarted.save(
      { relayUrl: "ws://127.0.0.1:19000/extension", token: "c".repeat(64) },
      "blue",
      "selected",
    );
    expect((await restarted.read()).authVersion).toBe(2);
    expect(stored.relayProtocolMinimumV1).toBeDefined();
  });

  it("defaults a newly saved pairing to all tabs", async () => {
    const { store, stored } = pairingStore();
    await store.save(localPairing, "orange");

    expect(stored.accessMode).toBe("all");
    await expect(store.read()).resolves.toMatchObject({ accessMode: "all" });
  });

  it("persists an explicitly selected-tabs pairing", async () => {
    const { store } = pairingStore();
    await store.save(localPairing, "orange", "selected");
    await expect(store.read()).resolves.toMatchObject({ accessMode: "selected" });
  });

  it("clears the access mode when unpairing", async () => {
    const { store, remove } = pairingStore();
    await store.clear();
    expect(remove).toHaveBeenCalledWith([
      ...pairingKeys,
      "accessMode",
      "pairingStatus",
      "relayProtocolRollbackV1",
    ]);
  });

  it("rejects and clears an unsupported stored auth version", async () => {
    const { store, remove } = pairingStore({ ...localPairing, gatewayUrl: "", authVersion: 1 });
    const config = await store.read();
    expect(config.relayUrl).toBe("");
    expect(remove).toHaveBeenCalledWith([...pairingKeys, "relayProtocolRollbackV1"]);
  });

  it("clears stored proxy-prefixed direct pairing with safe guidance", async () => {
    const storage = pairingStore({
      relayUrl: "ws://127.0.0.1:18789/proxy/browser/extension",
      gatewayUrl: "ws://127.0.0.1:18789/proxy",
      token: RELAY_SECRET,
      authVersion: 2,
    });
    const { store, set, remove } = storage;
    const config = await store.read();

    expect(config).toMatchObject({ relayUrl: "", token: "", authVersion: undefined });
    expect(config.pairingStatusHint).toContain("no path prefix");
    expect(config.pairingStatusHint).not.toContain(RELAY_SECRET);
    expect(remove).toHaveBeenCalledWith([...pairingKeys, "relayProtocolRollbackV1"]);
    expect(set).toHaveBeenCalledWith({ pairingStatus: "proxy-prefix-unsupported" });

    const afterWorkerRestart = await createPairingConfigStore().read();
    expect(afterWorkerRestart.pairingStatusHint).toContain("openclaw browser extension pair");
  });

  it.each([
    [
      "a Gateway URL query",
      {
        relayUrl: "ws://127.0.0.1:18797/extension",
        token: RELAY_SECRET,
        gatewayUrl: "wss://gateway.example.com?token=nope",
      },
    ],
    ["a malformed relay URL", { relayUrl: "not a URL", token: RELAY_SECRET }],
    ["partial state", { relayUrl: "ws://127.0.0.1:18797/extension" }],
    [
      "a mismatched direct Gateway hint",
      {
        relayUrl: "wss://gateway.example.com/browser/extension",
        token: RELAY_SECRET,
        gatewayUrl: "wss://other.example.com",
      },
    ],
  ])("rejects %s", async (_label, stored) => {
    expect((await pairingStore(stored).store.read()).relayUrl).toBe("");
  });
});

describe("reconnectDelayMs", () => {
  it("backs off exponentially and caps at 30s", () => {
    expect(reconnectDelayMs(0)).toBe(1000);
    expect(reconnectDelayMs(1)).toBe(2000);
    expect(reconnectDelayMs(4)).toBe(16_000);
    expect(reconnectDelayMs(5)).toBe(30_000);
    expect(reconnectDelayMs(50)).toBe(30_000);
  });
});

describe("directLoopbackRelayPort", () => {
  it("accepts the canonical IPv4 listener on the direct /extension path", () => {
    expect(directLoopbackRelayPort("ws://127.0.0.1:18799/extension")).toBe(18799);
    expect(directLoopbackRelayPort("ws://127.0.0.1:20123/extension?profile=work")).toBe(20123);
  });

  it("rejects gateway routes, remote hosts, and malformed values", () => {
    expect(directLoopbackRelayPort("ws://127.0.0.1:18789/browser/extension")).toBeNull();
    expect(directLoopbackRelayPort("wss://gateway.example.com/browser/extension")).toBeNull();
    expect(directLoopbackRelayPort("ws://10.0.0.5:18799/extension")).toBeNull();
    expect(directLoopbackRelayPort("http://127.0.0.1:18799/extension")).toBeNull();
    expect(directLoopbackRelayPort("not a url")).toBeNull();
    expect(directLoopbackRelayPort(undefined)).toBeNull();
  });

  it.each([
    "ws://localhost:18799/extension",
    "ws://user:password@127.0.0.1:18799/extension",
    "ws://127.0.0.1:18799/extension#secret",
    "ws://127.0.0.1:18799/extension?host=remote",
    "ws://127.0.0.1:0/extension",
  ])("rejects noncanonical or unsupported wake-up target %s", (url) => {
    expect(directLoopbackRelayPort(url)).toBeNull();
  });
});
