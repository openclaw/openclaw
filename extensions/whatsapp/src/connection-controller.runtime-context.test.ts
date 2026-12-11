import { describe, expect, it, vi } from "vitest";
import {
  createListenerStub,
  createSocketWithTransportEmitter,
  createTestController,
  mocks,
  runtimeContextMocks,
} from "./connection-controller.test-helpers.js";

describe("WhatsApp connection runtime context", () => {
  it("keeps the ready controller published while a different-auth replacement connects", async () => {
    const disposeRuntimeContext = vi.fn();
    runtimeContextMocks.register.mockReturnValueOnce({ dispose: disposeRuntimeContext });
    const liveController = createTestController();
    const liveListener = createListenerStub("live");
    mocks.createWaSocket.mockResolvedValueOnce(createSocketWithTransportEmitter() as never);
    await liveController.openConnection({
      connectionId: "live-conn",
      createListener: async () => liveListener,
    });

    const replacement = createTestController({
      authDir: "/tmp/wa-auth-2",
    });

    try {
      mocks.createWaSocket.mockResolvedValueOnce(createSocketWithTransportEmitter() as never);
      mocks.waitForWaConnection.mockRejectedValueOnce(new Error("replacement failed"));

      await expect(
        replacement.openConnection({
          connectionId: "replacement-conn",
          createListener: async () => liveListener,
        }),
      ).rejects.toThrow("replacement failed");

      expect(runtimeContextMocks.register).toHaveBeenCalledTimes(3);
      expect(runtimeContextMocks.register).toHaveBeenLastCalledWith({
        channelRuntime: runtimeContextMocks.channelRuntime,
        channelId: "whatsapp",
        accountId: "work",
        capability: "connection-owner-pending",
        context: true,
        abortSignal: undefined,
      });
      const activeControllerRegistrations = runtimeContextMocks.register.mock.calls.filter(
        ([registration]) => registration.capability === "connection-controller",
      );
      expect(activeControllerRegistrations).toHaveLength(1);
      expect(activeControllerRegistrations[0]?.[0].context).toBe(liveController);
    } finally {
      await replacement.shutdown();
      await liveController.shutdown();
    }
    expect(disposeRuntimeContext).toHaveBeenCalledOnce();
  });
});
