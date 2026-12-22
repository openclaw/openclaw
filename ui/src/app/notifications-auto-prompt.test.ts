/* @vitest-environment jsdom */

import { afterEach, expect, it, vi } from "vitest";
import { createApplicationGateway } from "../test-helpers/application-context-fixtures.ts";
import { gatewayEventFrame } from "../test-helpers/gateway-frames.test-support.ts";
import { createStorageMock } from "../test-helpers/storage.ts";
import { promptOnForegroundSend } from "./notifications-auto-prompt.test-support.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

function nativeContext() {
  vi.stubGlobal("localStorage", createStorageMock());
  const { gateway, publishEvent } = createApplicationGateway();
  const requestPermission = vi.fn();
  const context = {
    gateway,
    nativeNotifications: { snapshot: { permission: "notDetermined" }, requestPermission },
    webPush: { snapshot: { supported: false } },
  } as unknown as Parameters<typeof promptOnForegroundSend>[0];
  const chat = (state: string) =>
    publishEvent(gatewayEventFrame("chat", { sessionKey: "main", runId: "submitted", state }));
  return { context, requestPermission, chat, publishEvent };
}

it("asks the Mac app for notifications once the first reply ends, not while it streams", async () => {
  const { context, requestPermission, chat } = nativeContext();

  promptOnForegroundSend(context)?.({
    sessionKey: "main",
    runId: "submitted",
  });
  chat("delta");
  promptOnForegroundSend(context);
  expect(requestPermission).not.toHaveBeenCalled();

  chat("final");
  chat("final");
  await Promise.resolve();
  expect(requestPermission).toHaveBeenCalledOnce();
});

it("ignores malformed terminal events and still prompts for the submitted run", async () => {
  const { context, requestPermission, chat, publishEvent } = nativeContext();
  promptOnForegroundSend(context)?.({ sessionKey: "main", runId: "submitted" });
  for (const payload of [
    null,
    { state: "final", sessionKey: 42, runId: "submitted" },
    { state: "error", sessionKey: "main", runId: false },
    { state: "aborted", sessionKey: "main", runId: "other" },
  ]) {
    publishEvent(gatewayEventFrame("chat", payload));
  }
  await Promise.resolve();
  expect(requestPermission).not.toHaveBeenCalled();
  chat("aborted");
  await Promise.resolve();
  expect(requestPermission).toHaveBeenCalledOnce();
});
