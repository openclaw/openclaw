/* @vitest-environment jsdom */

import { afterEach, expect, it, vi } from "vitest";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import {
  createApplicationGateway,
  createApplicationGatewaySnapshot,
} from "../test-helpers/application-context-fixtures.ts";
import { restorePropertyDescriptor } from "../test-helpers/property-descriptor.ts";
import { createStorageMock } from "../test-helpers/storage.ts";
import { promptOnForegroundSend } from "./notifications-auto-prompt.test-support.ts";
import {
  createWebPushCapabilityRuntime,
  getExistingSubscription,
  subscribeToWebPush,
  unsubscribeFromWebPush,
} from "./web-push.runtime.ts";

const originalServiceWorkerDescriptor = Object.getOwnPropertyDescriptor(
  Navigator.prototype,
  "serviceWorker",
);

function installServiceWorker(
  ready: Promise<ServiceWorkerRegistration>,
  getRegistration: () => Promise<ServiceWorkerRegistration | undefined> = () => ready,
): void {
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: { ready, getRegistration },
  });
}

const vapidBytes = [4, 1, 2, 3];
function existingSubscription(): PushSubscription {
  return {
    endpoint: "https://push.example.test/subscription",
    options: {
      applicationServerKey: Uint8Array.from(vapidBytes).buffer,
      userVisibleOnly: true,
    },
    toJSON: () => ({
      endpoint: "https://push.example.test/subscription",
      keys: { p256dh: "p256dh", auth: "auth" },
    }),
  } as unknown as PushSubscription;
}

function gatewayClient() {
  const request = vi.fn(async (method: string) =>
    method === "push.web.vapidPublicKey"
      ? { vapidPublicKey: Buffer.from(vapidBytes).toString("base64url") }
      : {},
  );
  return { client: { request } as unknown as GatewayBrowserClient, request };
}

function grantPermission() {
  vi.stubGlobal("Notification", { requestPermission: vi.fn().mockResolvedValue("granted") });
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  restorePropertyDescriptor(navigator, "serviceWorker", originalServiceWorkerDescriptor);
});

it("returns no subscription without waiting for an unregistered service worker", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  installServiceWorker(new Promise<ServiceWorkerRegistration>(() => {}), async () => undefined);

  const result = expect(getExistingSubscription()).resolves.toBeNull();
  await Promise.all([result, vi.advanceTimersByTimeAsync(10_000)]);
});

it("treats a registration without PushManager as unsupported instead of throwing", async () => {
  installServiceWorker(Promise.resolve({} as ServiceWorkerRegistration));
  await expect(getExistingSubscription()).resolves.toBeNull();
});

it("reports notification setup timeout before contacting the Gateway", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  installServiceWorker(new Promise<ServiceWorkerRegistration>(() => {}));
  grantPermission();

  const { client, request } = gatewayClient();
  const subscription = subscribeToWebPush(client, () => {});
  const rejection = expect(subscription).rejects.toMatchObject({
    message: "Notification setup timed out. Try enabling notifications again.",
  });
  await Promise.all([rejection, vi.advanceTimersByTimeAsync(10_000)]);

  expect(request).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it("unsubscribes locally without waiting for activation when the Gateway no longer owns the subscription row", async () => {
  const subscription = existingSubscription();
  const unsubscribe = vi.fn().mockResolvedValue(true);
  subscription.unsubscribe = unsubscribe;
  installServiceWorker(new Promise<ServiceWorkerRegistration>(() => {}), async () =>
    registration(subscription),
  );
  const request = vi.fn().mockRejectedValue(new Error("FORBIDDEN"));

  await expect(
    unsubscribeFromWebPush({ request } as unknown as GatewayBrowserClient),
  ).resolves.toBeUndefined();

  expect(request).toHaveBeenCalledWith("push.web.unsubscribe", {
    endpoint: subscription.endpoint,
  });
  expect(unsubscribe).toHaveBeenCalledOnce();
});
it("reuses a matching VAPID subscription and clears each readiness timeout", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const subscription = existingSubscription();
  const subscribe = vi
    .fn()
    .mockRejectedValue(new DOMException("Options differ", "InvalidStateError"));
  installServiceWorker(Promise.resolve(registration(subscription, subscribe)));
  grantPermission();
  const { client, request } = gatewayClient();

  await expect(subscribeToWebPush(client, () => {})).resolves.toEqual({
    state: "registered",
    subscription,
  });
  expect(vi.getTimerCount()).toBe(0);
  expect(request).toHaveBeenNthCalledWith(1, "push.web.vapidPublicKey", {});
  expect(request).toHaveBeenNthCalledWith(2, "push.web.subscribe", {
    endpoint: subscription.endpoint,
    keys: { p256dh: "p256dh", auth: "auth" },
  });
  expect(subscribe).not.toHaveBeenCalled();
});

function registration(subscription: PushSubscription, subscribe = vi.fn()) {
  return {
    pushManager: { getSubscription: vi.fn().mockResolvedValue(subscription), subscribe },
  } as unknown as ServiceWorkerRegistration;
}

it.each(["loading", "native denied", "storage unavailable"])(
  "does not prompt or mark onboarding when %s",
  (condition) => {
    const storage = createStorageMock();
    vi.stubGlobal("localStorage", storage);
    const browserPermission = vi.fn(async () => "granted");
    const nativePermission = vi.fn();
    const enable = vi.fn(async () => undefined);
    vi.stubGlobal("Notification", { requestPermission: browserPermission });
    if (condition === "storage unavailable") {
      Object.defineProperty(globalThis, "localStorage", {
        configurable: true,
        get() {
          throw new Error("opaque origin");
        },
      });
    }
    const context = {
      nativeNotifications:
        condition === "loading"
          ? null
          : {
              snapshot: { permission: condition === "native denied" ? "denied" : "notDetermined" },
              requestPermission: nativePermission,
            },
      webPush: {
        snapshot: {
          supported: true,
          canManage: true,
          canReadPreferences: true,
          permission: "default",
          subscription: "unknown",
          loading: condition === "loading",
          error: null,
        },
        run: enable,
      },
    } as unknown as Parameters<typeof promptOnForegroundSend>[0];
    expect(() => promptOnForegroundSend(context)).not.toThrow();
    expect([browserPermission.mock.calls, nativePermission.mock.calls, enable.mock.calls]).toEqual([
      [],
      [],
      [],
    ]);
    expect(storage.getItem("openclaw.control.notificationsAutoPrompt.v1")).toBeNull();
  },
);

it.each([
  { enabled: false, embedded: true },
  { enabled: true, embedded: true },
  { enabled: true, embedded: false },
])("preserves off reads and protects enabled ID pages: %o", async ({ enabled, embedded }) => {
  document.documentElement.setAttribute("data-openclaw-id-enabled", String(enabled));
  document.documentElement.setAttribute("data-openclaw-control-ui-base-path", "");
  vi.stubGlobal("__openclawTransport", embedded ? { createWebSocket: vi.fn() } : undefined);
  vi.stubGlobal("Notification", { permission: "default" });
  const getSubscription = vi.fn().mockResolvedValue(null);
  installServiceWorker(
    new Promise<ServiceWorkerRegistration>(() => {}),
    async () => ({ pushManager: { getSubscription } }) as unknown as ServiceWorkerRegistration,
  );
  const { client, request } = gatewayClient();
  const { gateway } = createApplicationGateway(
    createApplicationGatewaySnapshot({
      phase: "connected",
      client,
      hello: { auth: { role: "operator", scopes: ["operator.admin"] } },
    } as unknown as Parameters<typeof createApplicationGatewaySnapshot>[0]),
  );
  let read: Promise<unknown> | undefined;
  let subscription: string | undefined;
  const runtime = createWebPushCapabilityRuntime({
    gateway,
    publish: (patch) => {
      read ??= patch.read;
      subscription = patch.subscription ?? subscription;
    },
  });
  try {
    await Promise.resolve(read).catch(() => undefined);
    expect(getSubscription).toHaveBeenCalledTimes(enabled ? 0 : 1);
    expect(request).not.toHaveBeenCalled();
    expect(subscription).toBe("missing");
  } finally {
    runtime.dispose();
    document.documentElement.removeAttribute("data-openclaw-id-enabled");
    document.documentElement.removeAttribute("data-openclaw-control-ui-base-path");
  }
});
