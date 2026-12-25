// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { formatBrowserWebSocketConstructorError } from "../api/gateway-browser-socket.ts";
import { createNativeGatewayConnectAuth } from "../app/native-gateway-auth.ts";
import { subscribeToWebPush } from "../app/web-push.runtime.ts";
import { i18n } from "../i18n/lib/translate.ts";
import { useMockCleanup } from "../test-helpers/mock-cleanup.ts";
import { formatMissingOperatorReadScopeMessage } from "./gateway-errors.ts";

useMockCleanup({ unstubGlobals: true });

it("localizes permission copy and its feature label", async () => {
  const translate = vi
    .spyOn(i18n, "t")
    .mockImplementation((key) =>
      key === "runtimeErrors.permissionFeatures.logs"
        ? "localized feature"
        : "localized permission",
    );
  expect(await formatMissingOperatorReadScopeMessage("logs", "Gateway denial")).toBe(
    "localized permission",
  );
  expect(translate).toHaveBeenCalledWith("runtimeErrors.permissionDenied", {
    feature: "localized feature",
  });
});

it("localizes browser connection failures while retaining browser diagnostics", () => {
  const translate = vi.spyOn(i18n, "t").mockReturnValue("localized browser failure");
  const error = formatBrowserWebSocketConstructorError(
    new Error("external browser detail"),
    "ws://localhost:18789",
  );
  expect(error.message).toBe("localized browser failure");
  expect(translate).toHaveBeenCalledWith("runtimeErrors.socketCreateFailed", {
    message: "external browser detail",
  });
  expect(error.details).toMatchObject({ browserMessage: "external browser detail" });
});

it("localizes native authentication failures", async () => {
  const translate = vi.spyOn(i18n, "t").mockReturnValue("localized native failure");
  const auth = createNativeGatewayConnectAuth("ws://localhost:18789");
  await expect(
    auth({
      gatewayUrl: "ws://localhost:18789",
      nonce: "test",
      signedAt: Date.now(),
      signal: new AbortController().signal,
    }),
  ).rejects.toThrow("localized native failure");
  expect(translate).toHaveBeenCalledWith("runtimeErrors.nativeUnavailable", undefined);
});

it.for([
  [
    "denied",
    "notificationErrors.permissionDenied",
    undefined,
    "Notifications are blocked. Allow notifications in this site’s browser permissions.",
  ],
  [
    "default",
    "notificationErrors.permission",
    { permission: "default" },
    "Notification permission not granted (default). Try again and allow notifications if prompted.",
  ],
] as const)(
  "explains notification permission outcome %s without starting subscription",
  async ([permission, key, values, message]) => {
    const translate = vi.spyOn(i18n, "t");
    vi.stubGlobal("Notification", { requestPermission: vi.fn().mockResolvedValue(permission) });
    const request = vi.fn();
    await expect(subscribeToWebPush({ request }, () => {})).rejects.toMatchObject({ message });
    expect(translate).toHaveBeenCalledWith(key, values);
    expect(request).not.toHaveBeenCalled();
  },
);
