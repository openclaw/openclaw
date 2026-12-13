import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { generateSecretKey } from "nostr-tools";
import { describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { connectAuthenticatedBuzzRelay } from "./relay-auth.js";

describe("Buzz relay authentication", () => {
  it("fails the attempt when the relay closes after sending its NIP-42 challenge", async () => {
    const relay = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    relay.on("connection", (socket) => {
      socket.send(JSON.stringify(["AUTH", "challenge"]));
      socket.close();
    });
    await once(relay, "listening");
    const { port } = relay.address() as AddressInfo;
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      await expect(
        connectAuthenticatedBuzzRelay({
          relayUrl: `ws://127.0.0.1:${port}`,
          secretKey: generateSecretKey(),
        }),
      ).rejects.toThrow(
        /^(Buzz relay closed before NIP-42 authentication completed|relay connection closed)$/,
      );
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      relay.close();
    }
  });
});
