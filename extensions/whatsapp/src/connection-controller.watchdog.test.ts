import { describe, expect, it, vi } from "vitest";
import {
  createListenerStub,
  createSocketWithTransportEmitter,
  createTestController,
  mocks,
} from "./connection-controller.test-helpers.js";

describe("WhatsApp connection watchdog", () => {
  it("tracks real websocket frame activity in the connection snapshot", async () => {
    vi.useFakeTimers();
    const controller = createTestController({
      keepAlive: true,
      heartbeatSeconds: 1,
    });

    try {
      const sock = createSocketWithTransportEmitter();
      mocks.createWaSocket.mockResolvedValueOnce(sock as never);

      const snapshots: Array<{ lastTransportActivityAt: number }> = [];
      await controller.openConnection({
        connectionId: "conn-frame-activity",
        createListener: async () => createListenerStub() as never,
        onHeartbeat: (snapshot) => snapshots.push(snapshot),
      });

      await vi.advanceTimersByTimeAsync(1_000);
      const firstSnapshot = snapshots.at(-1);
      expect(firstSnapshot?.lastTransportActivityAt).toBeTypeOf("number");

      const firstTransportAt = firstSnapshot?.lastTransportActivityAt ?? 0;
      await vi.advanceTimersByTimeAsync(250);
      sock.ws.emit("frame");
      await vi.advanceTimersByTimeAsync(1_000);

      const lastSnapshot = snapshots.at(-1);
      expect(lastSnapshot?.lastTransportActivityAt).toBeGreaterThan(firstTransportAt);
    } finally {
      await controller.shutdown();
      vi.useRealTimers();
    }
  });

  it.each([
    {
      name: "transport stall before app silence",
      transportTimeoutMs: 30,
      messageTimeoutMs: 3_000,
      watchdogCheckMs: 5,
      beforeMs: 0,
      connectionId: "conn-transport-timeout",
    },
    {
      name: "messageTimeoutMs * 4 on a fresh connection",
      transportTimeoutMs: 10_000,
      messageTimeoutMs: 100,
      watchdogCheckMs: 10,
      beforeMs: 380,
      connectionId: "conn-app-silence",
    },
  ])("forces reconnect for $name", async ({ name: _name, beforeMs, connectionId, ...timing }) => {
    vi.useFakeTimers();
    const controllerLocal = createTestController({
      keepAlive: true,
      heartbeatSeconds: 1,
      ...timing,
    });
    try {
      mocks.createWaSocket.mockResolvedValueOnce(createSocketWithTransportEmitter() as never);
      const timeouts: string[] = [];
      await controllerLocal.openConnection({
        connectionId,
        createListener: async () => createListenerStub() as never,
        onWatchdogTimeout: () => timeouts.push("timeout"),
      });
      if (beforeMs) {
        await vi.advanceTimersByTimeAsync(beforeMs);
        expect(timeouts).toHaveLength(0);
      }
      await vi.advanceTimersByTimeAsync(40);
      expect(timeouts.length).toBeGreaterThanOrEqual(1);
    } finally {
      await controllerLocal.shutdown();
      vi.useRealTimers();
    }
  });
});
