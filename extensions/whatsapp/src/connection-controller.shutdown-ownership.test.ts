import { beforeEach, describe, expect, it } from "vitest";
import {
  connectionOwnerMocks,
  createListenerStub,
  createSocketWithTransportEmitter,
  createTestController,
  mocks,
} from "./connection-controller.test-helpers.js";

describe("WhatsApp connection shutdown ownership", () => {
  let controller: ReturnType<typeof createTestController>;
  beforeEach(() => {
    controller = createTestController();
    return () => controller.shutdown();
  });

  async function open(sock: ReturnType<typeof createSocketWithTransportEmitter>) {
    mocks.createWaSocket.mockResolvedValueOnce(sock as never);
    await controller.openConnection({
      connectionId: "owned-conn",
      createListener: async () => createListenerStub() as never,
    });
  }

  it("releases connection ownership only after the Baileys socket closes", async () => {
    const sock = createSocketWithTransportEmitter();
    await open(sock);
    await controller.shutdown();
    expect(sock.end).toHaveBeenCalledBefore(connectionOwnerMocks.release);
  });

  it.each([
    ["transport", "socket close could not be confirmed", 0],
    ["credentials", "credential persistence did not drain", 0],
    ["release", "owner release failed", 1],
  ] as const)(
    "retains ownership after %s failure until cleanup can retry",
    async (stage, message, releases) => {
      const sock = createSocketWithTransportEmitter();
      if (stage === "transport") {
        sock.end.mockRejectedValueOnce(new Error("end failed"));
        sock.ws.close.mockRejectedValueOnce(new Error("websocket close failed"));
      } else if (stage === "credentials") {
        mocks.waitForCredsSaveQueueWithTimeout
          .mockResolvedValueOnce("timed_out")
          .mockResolvedValueOnce("drained");
      } else {
        connectionOwnerMocks.release
          .mockRejectedValueOnce(new Error("owner release failed"))
          .mockResolvedValueOnce(undefined);
      }
      await open(sock);
      await expect(controller.shutdown()).rejects.toThrow(message);
      expect(connectionOwnerMocks.release).toHaveBeenCalledTimes(releases);
      if (stage !== "transport") {
        expect(controller.getActiveListener()).toBeNull();
        expect(controller.getCurrentSock()).toBeNull();
      }
      if (stage === "credentials") {
        expect(sock.end).toHaveBeenCalledOnce();
      }
      await expect(controller.shutdown()).resolves.toBeUndefined();
      expect(connectionOwnerMocks.release).toHaveBeenCalledTimes(releases + 1);
    },
  );
});
