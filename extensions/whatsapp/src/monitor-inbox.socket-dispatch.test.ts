import { PlatformMessageNotDispatchedError } from "openclaw/plugin-sdk/error-runtime";
import { expect, it } from "vitest";
import {
  createSocketRef,
  fastReconnectPolicy,
  installStreamsInboundMessageHooks,
} from "./monitor-inbox.streams-inbound-messages.test-support.js";
import { startInboxMonitor } from "./monitor-inbox.test-harness.js";

installStreamsInboundMessageHooks();

it("reports a disconnect before the readiness check as an unsent message", async () => {
  const socketRef = createSocketRef();
  const { listener, sock } = await startInboxMonitor(async () => {}, { socketRef });
  try {
    sock.ev.emit("connection.update", { connection: "close" });
    const readiness = listener.assertSendReady("+1555");
    await expect(readiness).rejects.toBeInstanceOf(PlatformMessageNotDispatchedError);
    await expect(readiness).rejects.toMatchObject({ retryWhenConnected: true });
    expect(sock.sendMessage).not.toHaveBeenCalled();
  } finally {
    await listener.close();
  }
});

it("reports an unsent message when reconnect retries expire before the first send", async () => {
  const socketRef = createSocketRef();
  const { listener, sock } = await startInboxMonitor(async () => {}, {
    socketRef,
    shouldRetryDisconnect: () => true,
    disconnectRetryPolicy: fastReconnectPolicy(2),
  });
  try {
    await listener.assertSendReady("+1555");
    sock.ev.emit("connection.update", { connection: "close" });
    const send = listener.sendMessage("+1555", "hello");
    await expect(send).rejects.toBeInstanceOf(PlatformMessageNotDispatchedError);
    await expect(send).rejects.toMatchObject({ retryWhenConnected: true });
    expect(sock.sendMessage).not.toHaveBeenCalled();
  } finally {
    await listener.close();
  }
});

it.each([false, true])(
  "keeps dispatch evidence when the socket closes before a provider call (earlier call: %s)",
  async (earlierCall) => {
    const socketRef = createSocketRef();
    const { listener, sock } = await startInboxMonitor(async () => {}, {
      socketRef,
      shouldRetryDisconnect: () => true,
      disconnectRetryPolicy: fastReconnectPolicy(2),
    });
    if (earlierCall) {
      sock.fetchAccountReachoutTimelock.mockResolvedValueOnce({ isActive: false });
      sock.sendMessage.mockRejectedValueOnce(new Error("operation timed out"));
    }
    sock.fetchAccountReachoutTimelock.mockImplementationOnce(async () => {
      sock.ev.emit("connection.update", { connection: "close" });
      return { isActive: false };
    });
    try {
      const send = listener.sendMessage("+1555", "hello");
      if (earlierCall) {
        await expect(send).rejects.not.toBeInstanceOf(PlatformMessageNotDispatchedError);
      } else {
        await expect(send).rejects.toBeInstanceOf(PlatformMessageNotDispatchedError);
        await expect(send).rejects.toMatchObject({ retryWhenConnected: true });
      }
      expect(socketRef.current).toBeNull();
      expect(sock.sendMessage).toHaveBeenCalledTimes(earlierCall ? 1 : 0);
    } finally {
      await listener.close();
    }
  },
);
