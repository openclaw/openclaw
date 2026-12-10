import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { relayReply } from "./background.lifecycle-test-helpers.js";
import {
  cleanupBackgroundHarnesses,
  loadBackground,
  sendRuntimeMessage,
  TEST_RELAY_KEY,
} from "./background.test-harness.js";
import { deriveRelayAuthKeyId } from "./modules/relay-auth-v3-crypto.js";

beforeEach(() => vi.resetModules());
afterEach(async () => {
  await cleanupBackgroundHarnesses();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function descriptor(overrides: Record<string, string> = {}) {
  const url = new URL("ws://127.0.0.1:18797/extension");
  for (const [key, value] of Object.entries({
    schema: "1",
    auth: "3",
    owner: "1".repeat(64),
    browserProfile: "chrome",
    keyId: await deriveRelayAuthKeyId(TEST_RELAY_KEY),
    relayPort: "18797",
    listener: "relay:18797",
    ...overrides,
  })) {
    url.searchParams.set(key, value);
  }
  return url.toString() + "#" + TEST_RELAY_KEY;
}

describe("pairing replacement recovery", () => {
  it.each(["keyId", "storage"])(
    "keeps the authenticated prior socket after a rejected %s",
    async (failure) => {
      const h = await loadBackground();
      const socket = h.relaySockets[0]!;
      await h.authenticate(socket);
      const originalSet = h.storageSet.getMockImplementation()!;
      if (failure === "storage") {
        h.storageSet.mockImplementation(async (values) => {
          if (Object.hasOwn(values, "relayUrl")) {
            throw new Error("storage unavailable");
          }
          return originalSet(values);
        });
      }
      const result = await sendRuntimeMessage(h, {
        type: "pair",
        pairingString: await descriptor(failure === "keyId" ? { keyId: "z".repeat(22) } : {}),
        accessMode: "selected",
      });
      expect(result).toMatchObject({ ok: false });
      expect(socket.close).not.toHaveBeenCalled();
      expect(h.relaySockets).toHaveLength(1);
      expect(h.storageValues.authVersion).toBe(2);
      expect(await relayReply(socket, { type: "ping" })).toMatchObject({ type: "pong" });
      h.storageSet.mockImplementation(originalSet);
    },
  );

  it("keeps automatic setup disabled after a rejected manual pairing", async () => {
    const h = await loadBackground({ storedConfig: { nativeBootstrapDisabled: true } });
    await expect(
      sendRuntimeMessage(h, {
        type: "pair",
        pairingString: await descriptor({ keyId: "z".repeat(22) }),
      }),
    ).resolves.toMatchObject({ ok: false });
    expect(h.storageValues.nativeBootstrapDisabled).toBe(true);
    expect(h.relaySockets).toHaveLength(0);
  });

  it("settles a committed replacement before a later invalid Pair request", async () => {
    const h = await loadBackground();
    await h.authenticate(h.relaySockets[0]!);
    const release = h.deferNextStorageSet();
    const first = sendRuntimeMessage(h, {
      type: "pair",
      pairingString: await descriptor(),
      accessMode: "selected",
    });
    await vi.waitFor(() =>
      expect(h.storageSet).toHaveBeenCalledWith(expect.objectContaining({ authVersion: 3 })),
    );
    await expect(
      sendRuntimeMessage(h, { type: "pair", pairingString: "invalid" }),
    ).resolves.toMatchObject({ ok: false });
    release();
    await expect(first).resolves.toMatchObject({ ok: true });
    await h.authenticate(h.relaySockets.at(-1)!);
    expect(await sendRuntimeMessage(h, { type: "getStatus" })).toMatchObject({
      state: "on",
      authVersion: 3,
      accessMode: "selected",
    });
  });

  it("rejects a stale rollback confirmation without closing the replacement", async () => {
    const h = await loadBackground();
    expect(
      await sendRuntimeMessage(h, { type: "pair", pairingString: await descriptor() }),
    ).toMatchObject({ ok: true });
    const first = await sendRuntimeMessage(h, { type: "getStatus" });
    const target = first.rollbackTarget as { snapshot: string };
    const replacement = "ws://127.0.0.1:18798/extension?listener=relay%3A18798#" + "b".repeat(64);
    expect(await sendRuntimeMessage(h, { type: "pair", pairingString: replacement })).toMatchObject(
      { ok: true },
    );
    const socket = h.relaySockets.at(-1)!;
    expect(
      await sendRuntimeMessage(h, {
        type: "allowRelayRollback",
        confirmed: true,
        expectedSnapshot: target.snapshot,
      }),
    ).toMatchObject({ ok: false, error: expect.stringContaining("connection changed") });
    expect(socket.close).not.toHaveBeenCalled();
    expect(h.storageValues.authVersion).toBe(3);
  });

  it("never fetches public HTTPS metadata while connecting or watching", async () => {
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    const h = await loadBackground({
      storedConfig: {
        relayUrl: "wss://gateway.example.com/browser/extension",
        token: TEST_RELAY_KEY,
        authVersion: 2,
        accessMode: "selected",
      },
    });
    h.alarmListener({ name: "openclaw-relay-watchdog" });
    await sendRuntimeMessage(h, { type: "getStatus" });
    expect(fetcher).not.toHaveBeenCalled();
  });
});
