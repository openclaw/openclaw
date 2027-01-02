import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import * as credentials from "../../infra/client-credential-async.js";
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

it("reads preferences without initializing or waiting for the process identity", async () => {
  vi.stubEnv("OPENCLAW_STATE_DIR", tempDirs.make("openclaw-push-preferences-"));
  const profileId = ensureProfileForEmail("push-owner@example.test").id;
  const endpoint = new URL("/preferences", "https://push.example.test").href;
  await registerWebPushSubscription({
    endpoint,
    keys: { p256dh: ["synthetic", "p256dh"].join("-"), auth: ["synthetic", "auth"].join("-") },
    binding: { deviceId: "browser-device", userProfileId: profileId },
  });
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
  expect(deviceIdentity.getProcessDeviceIdentity()).toBeUndefined();
  const identityWork = createDeferred<never>();
  const operate = credentials.runClientCredentialOperationAsync;
  const worker = vi
    .spyOn(credentials, "runClientCredentialOperationAsync")
    .mockImplementation((env, operation) =>
      operation.kind === "identity.create" ? identityWork.promise : operate(env, operation),
    );
  respond.mockClear();
  const reading = Promise.all([
    pushHandlers["push.web.preferences.get"](readOptions),
    pushHandlers["push.web.preferences.get"]({
      ...readOptions,
      params: { endpoint: endpoint + "/unbound" },
    }),
  ]);
  try {
    await vi.waitFor(() => expect(respond).toHaveBeenCalledTimes(2));
    expect(respond.mock.calls).toEqual(
      expect.arrayContaining([
        [
          true,
          expect.objectContaining({
            gatewayId: undefined,
            user: expect.objectContaining({ detailLevel: "detailed" }),
          }),
          undefined,
        ],
        [false, undefined, expect.objectContaining({ code: "FORBIDDEN" })],
      ]),
    );
    expect(worker.mock.calls.some(([, operation]) => operation.kind === "identity.create")).toBe(
      false,
    );
  } finally {
    identityWork.reject(new Error("Identity worker unavailable"));
    await identityWork.promise.catch(() => {});
    await reading;
    worker.mockRestore();
  }
  const identity = await deviceIdentity.loadOrCreateProcessDeviceIdentityAsync();
  await pushHandlers["push.web.preferences.get"](readOptions);
  expect(respond.mock.calls.at(-1)).toMatchObject([
    true,
    { gatewayId: identity.deviceId },
    undefined,
  ]);
  expect(native).not.toHaveBeenCalled();
});
