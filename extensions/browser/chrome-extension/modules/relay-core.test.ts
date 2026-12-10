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
  const modern = { ...localPairing, authVersion: 3 as const, listener: "relay:18797" as const };
  const olderHost = vi.fn(async (_pairing: unknown, target: { snapshot: string }) => ({
    snapshot: target.snapshot,
    authVersion: 2 as const,
    supportsV3: false as const,
    instanceId: "E".repeat(22),
  }));
  const setup = (stored: Record<string, unknown> = {}) => {
    const fixture = pairingStore(stored);
    return { ...fixture, store: createPairingConfigStore({ inspectRelayHost: olderHost }) };
  };
  const snapshot = async (store: ReturnType<typeof createPairingConfigStore>) =>
    (await store.read()).rollbackTarget!.snapshot;

  it.each(["clear", "replace"] as const)(
    "requires new rollback consent after %s",
    async (action) => {
      const { store, stored } = setup();
      await store.save(modern, "blue", "selected");
      await store.allowRollback(await snapshot(store));
      if (action === "clear") {
        await store.clear();
      } else {
        await store.save(
          { relayUrl: "ws://127.0.0.1:18800/extension", token: "b".repeat(64) },
          "blue",
          "selected",
        );
      }
      expect(stored.relayProtocolRollbackV1).toBeFalsy();
      await expect(store.save(localPairing, "blue", "selected")).rejects.toThrow(
        "requires Browser Relay Authentication v3",
      );
    },
  );

  it("keeps the exact tunnel and durable minimum while consent expires or is revoked", async () => {
    const { store, stored } = setup({
      ...localPairing,
      relayUrl: "ws://127.0.0.1:17777/extension",
      accessMode: "selected",
      groupColor: "blue",
    });
    const descriptor = "ws://127.0.0.1:18797/extension?listener=relay%3A18797#" + RELAY_SECRET;
    await store.refresh(descriptor);
    const current = await store.read();
    expect(current).toMatchObject({
      relayUrl: "ws://127.0.0.1:17777/extension",
      listener: "relay:18797",
      authVersion: 3,
      accessMode: "selected",
      groupColor: "blue",
    });
    const history = structuredClone(stored.relayProtocolMinimumV1);
    await store.allowRollback(current.rollbackTarget!.snapshot);
    expect(await store.read()).toMatchObject({
      authVersion: 2,
      rollbackAllowed: true,
      accessMode: "selected",
    });
    expect(stored.authVersion).toBe(3);
    expect(stored.relayProtocolMinimumV1).toEqual(history);
    await store.revokeRollback(current.rollbackTarget!.snapshot);
    expect((await store.read()).authVersion).toBe(3);
    await store.allowRollback(current.rollbackTarget!.snapshot);
    const grant = stored.relayProtocolRollbackV1 as { expiresAt: number };
    vi.spyOn(Date, "now").mockReturnValue(grant.expiresAt);
    expect((await store.read()).authVersion).toBe(3);
    vi.restoreAllMocks();
    await expect(
      store.save({ ...localPairing, relayUrl: current.relayUrl }, "blue", "selected"),
    ).rejects.toThrow("requires Browser Relay Authentication v3");
  });

  it("clears rollback consent when the serving owner no longer qualifies", async () => {
    const { store, stored } = setup();
    await store.save(modern, "blue", "selected");
    const target = await snapshot(store);
    await store.allowRollback(target);
    await expect(store.verifyRollback(target)).resolves.toBe("E".repeat(22));
    olderHost.mockRejectedValueOnce(new Error("modern owner"));
    await expect(store.verifyRollback(target)).resolves.toBe(false);
    expect(stored.relayProtocolRollbackV1).toBeNull();
    expect(await store.read()).toMatchObject({ authVersion: 3, accessMode: "selected" });
  });

  it("keeps the credential minimum across Gateway aliases", async () => {
    const { store } = setup();
    await store.save(
      {
        relayUrl: "wss://first.example/browser/extension",
        token: RELAY_SECRET,
        authVersion: 3,
        listener: "gateway:18789",
      },
      "blue",
      "selected",
    );
    await store.clear();
    await expect(
      store.save(
        { relayUrl: "wss://other.example/browser/extension", token: RELAY_SECRET },
        "blue",
        "selected",
      ),
    ).rejects.toThrow("requires Browser Relay Authentication v3");
    await expect(
      store.save(
        { relayUrl: "wss://other.example/browser/extension", token: "b".repeat(64) },
        "blue",
        "selected",
      ),
    ).resolves.toBeUndefined();
  });

  it("rejects stale or missing consent before asking for host proof", async () => {
    olderHost.mockClear();
    const { store } = setup();
    await store.save(modern, "blue");
    const previous = await snapshot(store);
    await store.save({ ...modern, listener: "relay:18798" }, "blue");
    await expect(store.allowRollback(previous)).rejects.toThrow("connection changed");
    await expect(store.allowRollback(undefined as unknown as string)).rejects.toThrow(
      "connection changed",
    );
    expect(olderHost).not.toHaveBeenCalled();
    expect((await store.read()).authVersion).toBe(3);
  });

  it.each([undefined, { authVersion: 3, supportsV3: true }, { authVersion: 2, supportsV3: true }])(
    "rejects missing or v3-capable host evidence %j",
    async (proof) => {
      const fixture = pairingStore();
      const store = createPairingConfigStore({
        inspectRelayHost: vi.fn(async (_pairing, target) => ({
          ...proof,
          snapshot: target.snapshot,
        })),
      });
      await store.save(modern, "blue");
      await expect(store.allowRollback(await snapshot(store))).rejects.toThrow("not verified");
      expect(fixture.stored.relayProtocolRollbackV1).toBeFalsy();
    },
  );

  it("does not partially save a replacement or its minimum when storage fails", async () => {
    const { store, stored, set } = setup({
      ...localPairing,
      authVersion: 2,
      accessMode: "selected",
    });
    await store.read();
    const before = structuredClone(stored);
    set.mockRejectedValueOnce(new Error("storage unavailable"));
    await expect(store.save(modern, "blue")).rejects.toThrow("storage unavailable");
    expect(stored).toEqual(before);
    expect(await store.read()).toMatchObject({ ...localPairing, authVersion: 2 });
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
