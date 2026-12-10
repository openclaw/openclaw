import { expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { registerInternalHook, unregisterInternalHook } from "../../hooks/internal-hooks.js";
import type { SessionBindingRecord } from "../../infra/outbound/session-binding-service.js";
import {
  conversation,
  createHookHarness,
  createRouteChangeBarrier,
  registerCurrentAdapter,
} from "./dispatch-from-config.route-change.test-support.js";

it("emits the received hook once while a bound plugin handles the message", async () => {
  const started = createDeferred();
  const release = createRouteChangeBarrier();
  const pluginId = "claim-owner";
  const harness = await createHookHarness({
    label: "binding-received-hook",
    messageId: "binding-received-hook",
    pluginId,
    authorizeCommands: true,
    inboundClaim: async () => {
      started.resolve();
      await release.promise;
      return { handled: true };
    },
  });
  const binding: SessionBindingRecord = {
    bindingId: "test-binding",
    boundAt: 1,
    targetKind: "session",
    targetSessionKey: "plugin-binding:claim-owner:test-binding",
    conversation,
    status: "active",
    metadata: { pluginBindingOwner: "plugin", pluginId, pluginRoot: harness.pluginRoot },
  };
  registerCurrentAdapter(() => binding);
  const listener = vi.fn();
  registerInternalHook("message:received", listener);
  onTestFinished(() => unregisterInternalHook("message:received", listener));

  const pending = harness.invoke(await harness.buildContext());
  await started.promise;
  await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(1));
  release.resolve();
  await pending;
  expect(listener).toHaveBeenCalledTimes(1);
});
