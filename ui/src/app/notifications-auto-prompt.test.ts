/* @vitest-environment jsdom */

import { afterEach, expect, it, vi } from "vitest";
import { createApplicationGateway } from "../test-helpers/application-context-fixtures.ts";
import { promptComposerFromClick } from "../test-helpers/notification-prompt.ts";
import { createStorageMock } from "../test-helpers/storage.ts";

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
  } as unknown as Parameters<typeof promptComposerFromClick>[0];
  const chat = (state: string) =>
    publishEvent({
      type: "event",
      event: "chat",
      payload: { sessionKey: "main", runId: "submitted", state },
    });
  return { context, requestPermission, chat };
}

it("asks the Mac app for notifications once the first reply ends, not while it streams", async () => {
  const { context, requestPermission, chat } = nativeContext();

  promptComposerFromClick(
    context,
    true,
  )?.({
    sessionKey: "main",
    runId: "submitted",
  });
  chat("delta");
  promptComposerFromClick(context, true);
  expect(requestPermission).not.toHaveBeenCalled();

  chat("final");
  chat("final");
  await Promise.resolve();
  expect(requestPermission).toHaveBeenCalledOnce();
});
