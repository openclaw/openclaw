import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  closeWaSocket,
  createSocketWithTransportEmitter,
  createTestController,
  mocks,
} from "./connection-controller.test-helpers.js";
import { DEFAULT_WHATSAPP_SOCKET_TIMING } from "./socket-timing.js";

describe("WhatsAppConnectionController open behavior", () => {
  let controller: ReturnType<typeof createTestController>;
  beforeEach(() => {
    controller = createTestController();
    return () => controller.shutdown();
  });

  it("closes the socket when open fails before listener creation", async () => {
    const sock = createSocketWithTransportEmitter();
    const createListener = vi.fn();

    mocks.createWaSocket.mockResolvedValueOnce(sock as never);
    mocks.waitForWaConnection.mockRejectedValueOnce(new Error("handshake failed"));

    await expect(
      controller.openConnection({
        connectionId: "conn-1",
        createListener,
      }),
    ).rejects.toThrow("handshake failed");

    expect(mocks.createWaSocket).toHaveBeenCalledBefore(mocks.waitForWaConnection);
    expect(mocks.waitForWaConnection).toHaveBeenCalledWith(sock, {
      timeoutMs: DEFAULT_WHATSAPP_SOCKET_TIMING.connectTimeoutMs,
    });
    expect(createListener).not.toHaveBeenCalled();
    expect(sock.end).toHaveBeenCalledOnce();
    const closeError = sock.end.mock.calls[0]?.[0] as Error | undefined;
    expect(closeError).toBeInstanceOf(Error);
    expect(closeError?.message).toBe("OpenClaw WhatsApp socket close");
    expect(sock.ws.close).not.toHaveBeenCalled();
    expect(controller.socketRef.current).toBeNull();
    expect(controller.getActiveListener()).toBeNull();
  });

  it.each([
    undefined,
    () => {
      throw new Error("end failed");
    },
  ])("falls back to raw websocket close when Baileys end is unavailable or throws (%#)", (end) => {
    const sock = { end, ws: { close: vi.fn() } };

    closeWaSocket(sock);

    expect(sock.ws.close).toHaveBeenCalledOnce();
  });

  it("keeps asynchronous fallback close failures best-effort", async () => {
    const sock = {
      end: vi.fn().mockRejectedValue(new Error("end failed")),
      ws: { close: vi.fn(() => Promise.reject(new Error("websocket close failed"))) },
    };

    closeWaSocket(sock);
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });

    expect(sock.end).toHaveBeenCalledOnce();
    expect(sock.ws.close).toHaveBeenCalledOnce();
  });
});
