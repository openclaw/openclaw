// @vitest-environment node
import { gatewayCredentialScope } from "@openclaw/gateway-client/browser";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setAvatarGatewayOrigin } from "../lib/identity-avatar-context.ts";
import {
  loadDeviceAuthToken,
  loadOrCreateDeviceIdentity,
  storeDeviceAuthToken,
} from "../lib/nodes/index.ts";
import { sessionPlacementRecoveryScopeStoragePrefix } from "../lib/sessions/session-placement-recovery-storage-scope.ts";
import { clearStoredChatSnapshots } from "../pages/chat/session-snapshot-invalidation.ts";
import { SessionSnapshotStore } from "../pages/chat/session-snapshot-store.ts";
import { writeSnapshotFixture } from "../pages/chat/session-snapshot.test-support.ts";
import { createStorageMock } from "../test-helpers/storage.ts";
import {
  createGatewayStoreTestStore as createStore,
  GATEWAY_STORE_TEST_HELLO,
  stubGatewayStoreTestGlobals,
} from "./gateway-store.test-support.ts";
import { loadSettings, persistSessionToken } from "./settings.ts";

const DEVICE_ID = "device-1";
const OTHER_GATEWAY = "wss://other-remote.example.test";
const IDENTITY_KEY = "openclaw-device-identity-v1";

beforeEach(stubGatewayStoreTestGlobals);
afterEach(() => {
  setAvatarGatewayOrigin(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function seedIdentity() {
  localStorage.setItem(
    IDENTITY_KEY,
    JSON.stringify({
      version: 1,
      deviceId: DEVICE_ID,
      publicKey: "AA",
      privateKey: "AA",
      createdAtMs: 1,
    }),
  );
}
function credential(gatewayUrl: string) {
  return { deviceId: DEVICE_ID, gatewayUrl, role: "operator" };
}
function seedToken(gatewayUrl: string, token: string) {
  storeDeviceAuthToken({ ...credential(gatewayUrl), token, scopes: ["operator.read"] });
}

describe("createApplicationGateway stored device credential", () => {
  it.each([
    ["unchanged", "account-a"],
    ["rotated", undefined],
    ["removed", undefined],
    ["different gateway", undefined],
    ["different scope", undefined],
    ["access lost", undefined],
    ["protected", undefined],
    ["protected grant", undefined],
    ["legacy grant", undefined],
    ["no confirmed scope", undefined],
    ["no identity evidence", undefined],
  ] as const)("limits replacement recovery without a boot record (%s)", (state, expected) => {
    const { gateway, current } = createStore();
    const { gatewayUrl } = gateway.connection;
    seedIdentity();
    const deviceToken = "synthetic-device";
    storeDeviceAuthToken({
      ...credential(gatewayUrl),
      token: deviceToken,
      scopes: ["operator.read"],
      confirmOnBoot: state === "legacy grant" ? undefined : state === "protected grant",
    });
    gateway.start();
    const previous = current();
    previous.testOptions.offlineRecoveryScope = "account-a";
    const method = state === "protected" ? "trusted-proxy" : "device-token";
    const scope = state === "different scope" ? "account-b" : "account-a";
    previous.testOptions.onHello?.({
      ...GATEWAY_STORE_TEST_HELLO,
      auth: {
        role: "operator",
        scopes: ["operator.read"],
        ...(state === "no identity evidence" ? {} : { method, deviceToken }),
        recoveryScope: state === "no confirmed scope" ? undefined : scope,
      },
    });
    if (state === "rotated") {
      seedToken(gatewayUrl, "synthetic-replacement");
    } else if (state === "removed" || state === "no identity evidence") {
      localStorage.removeItem(IDENTITY_KEY);
    } else if (state === "different gateway") {
      seedToken(OTHER_GATEWAY, deviceToken);
    }
    previous.testOptions.onClose?.({
      code: state === "access lost" ? 4001 : 1006,
      reason: "disconnected",
      willRetry: true,
    });
    gateway.connect({
      sessionKey: gateway.snapshot.sessionKey,
      gatewayUrl: state === "different gateway" ? OTHER_GATEWAY : gatewayUrl,
    });
    expect(current()).not.toBe(previous);
    expect(current().offlineRecoveryScope).toBe(expected);
    if (state === "unchanged") {
      const firstRetry = current();
      gateway.connect({ sessionKey: gateway.snapshot.sessionKey });
      expect(current()).not.toBe(firstRetry);
      expect(current().offlineRecoveryScope).toBe("account-a");
      seedToken(gatewayUrl, "synthetic-replacement");
      gateway.connect({ sessionKey: gateway.snapshot.sessionKey });
      expect(current().offlineRecoveryScope).toBeUndefined();
    }
    gateway.stop();
  });

  it.each([
    { running: true, alias: false },
    { running: true, alias: true },
    { running: false, alias: false },
  ])(
    "forgets only the live credential and its session (running=$running, alias=$alias)",
    ({ running, alias }) => {
      const { gateway, current, clients } = createStore();
      const firstUrl = gateway.connection.gatewayUrl;
      if (running) {
        gateway.start();
        gateway.connect({
          gatewayUrl: OTHER_GATEWAY,
          token: "page-shared-token",
          password: "gate-password",
        });
        expect(gateway.connection.gatewayUrl).toBe(OTHER_GATEWAY);
        expect(current().testOptions.token).toBe("page-shared-token");
      }
      const gatewayUrl = gateway.connection.gatewayUrl;
      const otherUrl = running ? firstUrl : OTHER_GATEWAY;
      seedIdentity();
      seedToken(gatewayUrl, "current-gateway-token");
      seedToken(otherUrl, "other-gateway-token");
      if (alias) {
        const key = Array.from({ length: localStorage.length }, (_, index) =>
          localStorage.key(index),
        ).find(
          (candidate) =>
            candidate?.startsWith("openclaw.device.auth.v1:") &&
            localStorage.getItem(candidate)?.includes("current-gateway-token"),
        );
        if (!key) {
          throw new Error("missing device-auth storage key");
        }
        const stored = JSON.parse(localStorage.getItem(key) ?? "null");
        stored.tokens = { " operator ": stored.tokens.operator };
        localStorage.setItem(key, JSON.stringify(stored));
      }
      persistSessionToken(gatewayUrl, "persisted-shared-token");
      expect(loadSettings().token).toBe("persisted-shared-token");
      expect(gateway.hasStoredDeviceToken?.()).toBe(true);
      const clientsBefore = clients.length;

      expect(gateway.forgetDeviceToken?.()).toBe(true);

      expect(loadDeviceAuthToken(credential(gatewayUrl))).toBeNull();
      expect(loadDeviceAuthToken(credential(otherUrl))?.token).toBe("other-gateway-token");
      expect(localStorage.getItem(IDENTITY_KEY)).not.toBeNull();
      expect(loadSettings().token).toBe("");
      expect(gateway.hasStoredDeviceToken?.()).toBe(false);
      expect(clients.length).toBe(clientsBefore + Number(running));
      if (running) {
        expect(current().testOptions.token).toBeUndefined();
        expect(current().testOptions.bootstrapToken).toBeUndefined();
        expect(current().testOptions.password).toBeUndefined();
        expect(gateway.connection.token).toBe("");
      }
      gateway.stop();
    },
  );

  it.each([
    ["no stored identity", null],
    ["unparsable", "{not json"],
    ["malformed", JSON.stringify({ version: 1 })],
    ["incomplete, with an id", JSON.stringify({ version: 1, deviceId: "stale-device" })],
  ])(
    "finds and forgets a credential kept only for this page when storage rejects writes (%s)",
    async (_, storedIdentity) => {
      const storage = createStorageMock();
      if (storedIdentity !== null) {
        storage.setItem(IDENTITY_KEY, storedIdentity);
      }
      storage.setItem = () => {
        throw new DOMException("quota exceeded", "QuotaExceededError");
      };
      vi.stubGlobal("localStorage", storage);
      const identity = await loadOrCreateDeviceIdentity();
      const { gateway } = createStore();
      const pageCredential = {
        deviceId: identity.deviceId,
        gatewayUrl: gateway.connection.gatewayUrl,
        role: "operator",
      };
      storeDeviceAuthToken({
        ...pageCredential,
        token: "page-only-token",
        scopes: ["operator.read"],
      });
      expect(loadDeviceAuthToken(pageCredential)?.token).toBe("page-only-token");

      expect(gateway.hasStoredDeviceToken?.()).toBe(true);
      expect(gateway.forgetDeviceToken?.()).toBe(true);
      expect(loadDeviceAuthToken(pageCredential)).toBeNull();
      expect(gateway.hasStoredDeviceToken?.()).toBe(false);
    },
  );

  it("skips reconnect when no credential is stored", () => {
    const { gateway, clients } = createStore();
    gateway.start();
    const clientsBefore = clients.length;
    expect(gateway.hasStoredDeviceToken?.()).toBe(false);
    expect(gateway.forgetDeviceToken?.()).toBe(false);
    expect(clients.length).toBe(clientsBefore);
    gateway.stop();
  });

  it.each(["recoveryScope", "offlineRecoveryScope"])(
    "clears only this account's unsent cloud starts when forgetting the browser (%s)",
    async (scopeField) => {
      const { gateway, current } = createStore();
      const { gatewayUrl } = gateway.connection;
      const rowKey = (account: string) =>
        `${sessionPlacementRecoveryScopeStoragePrefix(gatewayUrl, account)}start`;
      gateway.start();
      const { deviceId } = await loadOrCreateDeviceIdentity();
      storeDeviceAuthToken({
        ...credential(gatewayUrl),
        deviceId,
        token: "saved-device-token",
        scopes: ["operator.read"],
      });
      const locks = { request: () => new Promise(() => {}) };
      vi.stubGlobal("navigator", { language: "en-US", locks });
      Object.defineProperty(current(), scopeField, { configurable: true, value: "account-a" });
      localStorage.setItem(rowKey("account-a"), "unsent");
      localStorage.setItem(rowKey("account-b"), "unsent");
      sessionStorage.setItem(rowKey("account-a"), "unsent");

      expect(gateway.forgetDeviceToken?.()).toBe(true);

      expect(localStorage.getItem(rowKey("account-a"))).toBeNull();
      expect(sessionStorage.getItem(rowKey("account-a"))).toBeNull();
      expect(localStorage.getItem(rowKey("account-b"))).toBe("unsent");
      gateway.stop();
    },
  );

  it("clears only this account's persisted chats when forgetting a saved device credential", async () => {
    vi.stubGlobal("indexedDB", new IDBFactory());
    const { gateway, current } = createStore();
    const gatewayUrl = gateway.connection.gatewayUrl;
    const scope = gatewayCredentialScope(gatewayUrl);
    const sessionKey = `scope:${JSON.stringify([scope, "account-a"])}\u0000agent:main:forgotten-device`;
    const peerKey = `scope:${JSON.stringify([scope, "account-b"])}\u0000agent:main:peer`;
    const snapshots = new SessionSnapshotStore();
    writeSnapshotFixture(snapshots, sessionKey, {
      messages: ["private transcript"],
      pagination: { hasMore: false, completeSnapshot: true },
      sessionId: "device-session",
    });
    writeSnapshotFixture(snapshots, peerKey, {
      messages: ["peer transcript"],
      pagination: { hasMore: false, completeSnapshot: true },
      sessionId: "peer-session",
    });
    await snapshots.flush();
    const identity = await loadOrCreateDeviceIdentity();
    storeDeviceAuthToken({
      deviceId: identity.deviceId,
      gatewayUrl,
      role: "operator",
      token: "saved-device-token",
      scopes: ["operator.read"],
    });
    try {
      gateway.start();
      gateway.connect();
      current().testOptions.onHello?.({
        ...GATEWAY_STORE_TEST_HELLO,
        auth: { role: "operator", scopes: [], recoveryScope: "account-a" },
      });
      expect(await new SessionSnapshotStore().read(sessionKey)).not.toBeNull();
      expect(gateway.forgetDeviceToken?.()).toBe(true);
      await vi.waitFor(async () => {
        expect(await new SessionSnapshotStore().read(sessionKey)).toBeNull();
      });
      expect((await new SessionSnapshotStore().read(peerKey))?.messages).toEqual([
        "peer transcript",
      ]);
    } finally {
      gateway.stop();
      await clearStoredChatSnapshots();
    }
  });
});
