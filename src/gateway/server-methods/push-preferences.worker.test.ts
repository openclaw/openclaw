import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { createEnteredGate } from "../../agents/entered-gate.test-support.js";
import * as deviceIdentity from "../../infra/device-identity-async.js";
import { normalizeWebPushNotificationPreferences } from "../../infra/push-web-preferences.js";
import { registerWebPushSubscription } from "../../infra/push-web.js";
import * as preferences from "../../state/user-preferences.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { closeStateDatabaseForTest } from "../../test-utils/database-cleanup.js";
import { createDirectChatContext } from "../server-chat.agent-events.test-helpers.js";
import { pushHandlers } from "./push.js";
import { holdPushStorage, pushClient } from "./push.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

afterEach(async () => {
  vi.restoreAllMocks();
  await closeStateDatabaseForTest();
  vi.unstubAllEnvs();
});

it("loads preferences off-thread without holding storage for optional identity", async () => {
  vi.stubEnv("OPENCLAW_STATE_DIR", tempDirs.make("openclaw-push-preferences-"));
  const profileId = ensureProfileForEmail("push-owner@example.test").id;
  const endpoint = new URL("/preferences", "https://push.example.test").href;
  await registerWebPushSubscription({
    endpoint,
    keys: { p256dh: ["synthetic", "p256dh"].join("-"), auth: ["synthetic", "auth"].join("-") },
    binding: { deviceId: "browser-device", userProfileId: profileId },
  });
  const identity = await deviceIdentity.loadOrCreateProcessDeviceIdentityAsync();
  const gatewayId = identity.deviceId;
  const native = vi.spyOn(DatabaseSync.prototype, "prepare");
  const order: string[] = [];
  const respond = vi.fn(() => order.push("response"));
  const options: Parameters<(typeof pushHandlers)["push.web.preferences.set"]>[0] = {
    req: { type: "req", id: "preferences", method: "push.web.preferences.set" },
    params: {
      endpoint,
      scope: "user",
      preferences: normalizeWebPushNotificationPreferences({ detailLevel: "detailed" }),
    },
    client: pushClient(
      profileId,
      "preferences-owner",
      new AbortController().signal,
      "browser-device",
      ["operator.read", "operator.write"],
    ),
    respond,
    isWebchatConnect: () => false,
    context: createDirectChatContext({
      getRuntimeConfig: () => ({}),
      broadcastToConnIds: vi.fn(),
    }),
  };
  options.context.getClientConnIds = (predicate) =>
    options.client && (!predicate || predicate(options.client))
      ? new Set(["preferences-owner"])
      : new Set();
  const storage = holdPushStorage();
  const write = preferences.setCanonicalUserPreferences;
  vi.spyOn(preferences, "setCanonicalUserPreferences").mockImplementationOnce(async (...args) => {
    await storage.wait();
    return write(...args);
  });
  const pending = Promise.resolve(pushHandlers["push.web.preferences.set"](options));
  let bindingMutation: Promise<void> | undefined;
  await storage.settle(pending, () => {
    bindingMutation = registerWebPushSubscription({
      endpoint,
      keys: { p256dh: "synthetic-p256dh", auth: "synthetic-auth" },
      binding: { deviceId: "browser-device", userProfileId: profileId },
    }).then(() => {
      order.push("binding mutation");
    });
  });
  await bindingMutation;
  expect(order).toEqual(["response", "binding mutation"]);
  expect(options.context.broadcastToConnIds).toHaveBeenCalledWith(
    "users.prefs.changed",
    { profileId, keys: ["notifications.web.v1"] },
    new Set(["preferences-owner"]),
  );
  expect(respond.mock.calls.at(-1)).toEqual([
    true,
    { scope: "user", preferences: options.params.preferences },
    undefined,
  ]);
  const readOptions: Parameters<(typeof pushHandlers)["push.web.preferences.get"]>[0] = {
    ...options,
    req: { ...options.req, method: "push.web.preferences.get" },
    params: { endpoint },
    client: pushClient(
      profileId,
      "preferences-reader",
      new AbortController().signal,
      "browser-device",
      ["operator.read"],
    ),
  };
  await pushHandlers["push.web.preferences.get"](readOptions);
  expect(respond.mock.calls.at(-1)).toMatchObject([
    true,
    {
      durableIdentity: true,
      gatewayId,
      user: { detailLevel: "detailed" },
    },
    undefined,
  ]);
  vi.spyOn(deviceIdentity, "loadDeviceIdentityIfPresentAsync").mockRejectedValueOnce(
    new Error("Synthetic identity lookup failure"),
  );
  await pushHandlers["push.web.preferences.get"](readOptions);
  expect(respond.mock.calls.at(-1)).toMatchObject([
    true,
    { gatewayId: undefined, user: { detailLevel: "detailed" } },
    undefined,
  ]);
  const gate = createEnteredGate();
  vi.spyOn(deviceIdentity, "loadDeviceIdentityIfPresentAsync").mockImplementationOnce(async () => {
    await gate.hold();
    return identity;
  });
  respond.mockClear();
  const reading = Promise.resolve(
    pushHandlers["push.web.preferences.get"]({
      ...readOptions,
      req: { ...readOptions.req, id: "pending-identity" },
    }),
  );
  let writing: Promise<void> | undefined;
  let written = false;
  try {
    await gate.waitForEntry(reading, "identity preparation not reached");
    writing = registerWebPushSubscription({
      endpoint: "https://push.example.test/independent",
      keys: { p256dh: "synthetic-p256dh", auth: "synthetic-auth" },
      binding: { deviceId: "other-browser", userProfileId: profileId },
    }).then(() => {
      written = true;
    });
    await vi.waitFor(() => expect(written).toBe(true));
    expect(respond).not.toHaveBeenCalled();
  } finally {
    gate.release();
    await Promise.all([reading, writing]);
  }
  expect(respond.mock.calls.at(-1)).toMatchObject([true, { gatewayId }, undefined]);
  expect(native).not.toHaveBeenCalled();
});
