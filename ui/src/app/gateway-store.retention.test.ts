// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { ConnectErrorDetailCodes } from "../../../packages/gateway-protocol/src/connect-error-details.js";
import type { GatewayHelloOk } from "../api/gateway.ts";
import { resolveGatewayStatus } from "../lib/gateway-status.ts";
import {
  createGatewayStoreTestStore,
  GATEWAY_STORE_TEST_HELLO,
  stubGatewayStoreTestGlobals,
} from "./gateway-store.test-support.ts";
import { isHomePanelAvailable } from "./panel-availability.ts";

describe("Gateway presentation retention", () => {
  let store: ReturnType<typeof createGatewayStoreTestStore>;
  const hello = (): GatewayHelloOk => ({
    ...GATEWAY_STORE_TEST_HELLO,
    auth: {
      role: "operator",
      scopes: ["operator.admin", "operator.read"],
      recoveryScope: "account-a",
    },
    features: { methods: ["plugins.reload", "chat.history", "chat.send"] },
    controlUiTabs: [{ pluginId: "notes", id: "notes", label: "Notes" }],
  });

  beforeEach(() => {
    vi.useFakeTimers();
    stubGatewayStoreTestGlobals();
    store = createGatewayStoreTestStore();
    store.gateway.start();
    store.current().testOptions.onHello?.(hello());
  });

  afterEach(() => {
    store.gateway.stop();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each(["operator.read", "operator.sessions.read"])("opens Home with %s only", (scope) => {
    const reader = hello();
    reader.auth = { role: "operator", scopes: [scope] };
    reader.features = { methods: ["chat.history"] };
    store.gateway.stop();
    store = createGatewayStoreTestStore();
    store.gateway.start();
    store.current().testOptions.onHello?.(reader);
    expect(isHomePanelAvailable(store.gateway)).toBe(true);
    store.current().testOptions.onClose?.({ code: 1006, reason: "network lost", willRetry: true });
    expect(isHomePanelAvailable(store.gateway)).toBe(true);
    reader.auth = { role: "operator", scopes: [] };
    store.current().testOptions.onHello?.(reader);
    expect(isHomePanelAvailable(store.gateway)).toBe(false);
  });

  it.each([true, false])("retains display facts on transport close (willRetry=%s)", (willRetry) => {
    const accepted = store.gateway.snapshot.hello;
    const capabilities = store.gateway.snapshot.pluginCapabilities;
    expect(capabilities).not.toBeNull();
    store.current().testOptions.onClose?.({ code: 1006, reason: "network lost", willRetry });
    expect(store.gateway.snapshot.phase).toBe(willRetry ? "reconnecting" : "offline");
    expect(store.gateway.snapshot.hello).toBe(accepted);
    expect(store.gateway.snapshot.pluginCapabilities).toBe(capabilities);
    expect(isHomePanelAvailable(store.gateway)).toBe(true);
    expect(resolveGatewayStatus(store.gateway.snapshot)).toBe(
      willRetry ? "reconnecting" : "offline",
    );
    vi.advanceTimersByTime(2_000);
    expect(store.gateway.snapshot.offlineStable).toBe(true);
    expect(store.gateway.snapshot.hello).toBe(accepted);
    expect(store.gateway.snapshot.pluginCapabilities).toBe(capabilities);

    const replacement = hello();
    replacement.features = { methods: ["plugin.notes.read"] };
    replacement.controlUiTabs = [];
    store.current().testOptions.onHello?.(replacement);
    expect(store.gateway.snapshot.phase).toBe("connected");
    expect(store.gateway.snapshot.hello).toBe(replacement);
    expect(store.gateway.snapshot.pluginCapabilities?.methods).toEqual(["plugin.notes.read"]);
    expect(store.gateway.snapshot.hello?.controlUiTabs).toEqual([]);
  });

  it.each(["connected", "reconnecting"])(
    "keeps the client and its display facts when a %s connection is replaced",
    (phase) => {
      const { client, hello: accepted, pluginCapabilities } = store.gateway.snapshot;
      if (phase === "reconnecting") {
        store
          .current()
          .testOptions.onClose?.({ code: 1006, reason: "network lost", willRetry: true });
      }
      store.gateway.connect();
      expect(store.gateway.snapshot).toMatchObject({ client, hello: accepted, pluginCapabilities });
      expect(store.clients).toHaveLength(1);
      expect(store.current().stopped).toBe(0);
      store.gateway.connect({ token: "another-person" });
      expect(store.gateway.snapshot.client).not.toBe(client);
      expect(store.gateway.snapshot.hello).toBeNull();
    },
  );

  it.each([
    { name: "another account", auth: { recoveryScope: "account-b" } },
    { name: "another role", auth: { role: "node" } },
    { name: "fewer rights", auth: { scopes: ["operator.read"] } },
    { name: "a lower session limit", auth: { sessionCap: "view" as const } },
  ])("starts over when the connection returns with $name", ({ auth }) => {
    const { client } = store.gateway.snapshot;
    const retired = store.current();
    const seen: Array<[boolean, unknown]> = [];
    onTestFinished(
      store.gateway.subscribe((next) => seen.push([next.client === client, next.hello])),
    );
    retired.testOptions.onClose?.({ code: 1006, reason: "network lost", willRetry: true });
    seen.length = 0;
    const next = { ...hello(), auth: { ...hello().auth, ...auth } };
    retired.testOptions.onHello?.(next);
    expect(retired.stopped).toBe(1);
    expect(seen).toEqual([[false, null]]);
    store.current().testOptions.onHello?.(next);
    expect(store.clients).toHaveLength(2);
    expect(store.gateway.snapshot).toMatchObject({ phase: "connected", hello: next });
  });

  it.each(["normal", "slow", "failed"])("gives an initial connection grace (%s)", (connection) => {
    store.gateway.stop();
    store = createGatewayStoreTestStore();
    store.gateway.start();
    const status = () => resolveGatewayStatus(store.gateway.snapshot);
    expect(status()).toBeNull();
    vi.advanceTimersByTime(connection === "slow" ? 1_999 : 800);
    expect(status()).toBeNull();
    if (connection === "slow") {
      vi.advanceTimersByTime(1);
      expect(status()).toBe("connecting");
      store.current().testOptions.onConnecting?.();
      expect(status()).toBe("connecting");
    } else if (connection === "failed") {
      store
        .current()
        .testOptions.onClose?.({ code: 1006, reason: "network lost", willRetry: true });
      expect(status()).toBe("connecting");
    }
    store.current().testOptions.onHello?.(hello());
    expect(status()).toBeNull();
    vi.advanceTimersByTime(2_000);
    expect(status()).toBeNull();
  });

  it.each([
    { name: "pairing rejection", code: "PAIRING_REQUIRED" },
    {
      name: "auth rejection",
      code: "INVALID_REQUEST",
      details: { code: ConnectErrorDetailCodes.AUTH_TOKEN_MISMATCH },
    },
    {
      name: "protocol rejection",
      code: "INVALID_REQUEST",
      details: { code: ConnectErrorDetailCodes.PROTOCOL_MISMATCH },
    },
    {
      name: "build mismatch",
      code: "UNAVAILABLE",
      details: {
        code: ConnectErrorDetailCodes.CONTROL_UI_BUILD_MISMATCH,
        gatewayBuildId: "replacement-build",
        reloadRequired: true,
      },
    },
  ])("clears display facts on $name", ({ code, details }) => {
    store.current().testOptions.onClose?.({
      code: 1008,
      reason: "admission rejected",
      willRetry: false,
      error: { code, message: "admission rejected", details },
    });
    expect(store.gateway.snapshot.hello).toBeNull();
    expect(store.gateway.snapshot.pluginCapabilities).toBeNull();
    expect(isHomePanelAvailable(store.gateway)).toBe(false);
  });

  it.each([
    { name: "stop", change: () => store.gateway.stop() },
    {
      name: "token change",
      change: () => store.gateway.connect({ token: "synthetic-replacement" }),
    },
    {
      name: "password change",
      change: () => store.gateway.connect({ password: "synthetic-password" }),
    },
    {
      name: "bootstrap change",
      change: () => store.gateway.connect({ bootstrapToken: "synthetic-bootstrap" }),
    },
    {
      name: "Gateway change",
      change: () => store.gateway.connect({ gatewayUrl: "wss://other.example.test" }),
    },
    { name: "chat change", change: () => store.gateway.connect({ sessionKey: "main" }) },
  ])("clears display facts on $name", ({ change }) => {
    change();
    expect(store.gateway.snapshot.hello).toBeNull();
    expect(store.gateway.snapshot.pluginCapabilities).toBeNull();
    expect(isHomePanelAvailable(store.gateway)).toBe(false);
  });
});
