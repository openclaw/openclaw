import { ConnectionError } from "matrix-js-sdk/lib/http-api/index.js";
import { createClient, MatrixEvent, Room } from "matrix-js-sdk/lib/matrix.js";
import { RustCrypto } from "matrix-js-sdk/lib/rust-crypto/rust-crypto.js";
import { expect, it, vi } from "vitest";
import { MatrixMessageWireDispatchGuards } from "./message-wire-dispatch.js";
import { captureMatrixSendCurrentness, withMatrixSendCurrentness } from "./send-currentness.js";
import { MatrixSendScheduler } from "./send-scheduler.js";

function createScheduler() {
  return new MatrixSendScheduler({}, new MatrixMessageWireDispatchGuards());
}

function message() {
  return new MatrixEvent({
    room_id: "!first:example.org",
    type: "m.room.message",
    content: { msgtype: "m.text", body: "hello" },
  });
}

it("does not retry a send when the connection drops", async () => {
  const scheduler = createScheduler();
  const disconnected = new ConnectionError("connection lost");
  let attempts = 0;
  scheduler.setProcessFunction(async () => {
    if (++attempts === 1) {
      throw disconnected;
    }
    return { event_id: "$retried" };
  });

  await expect(scheduler.queueEvent(message())).rejects.toBe(disconnected);
  expect(attempts).toBe(1);
});

it("keeps a reaction in order across rooms when preparing the first message fails", async () => {
  const scheduler = createScheduler();
  const first = message();
  const reaction = new MatrixEvent({
    room_id: "!second:example.org",
    type: "m.reaction",
    content: { "m.relates_to": { rel_type: "m.annotation", event_id: "$target", key: "ok" } },
  });
  const preparationError = new Error("cannot prepare message");
  const calls: string[] = [];
  scheduler.setProcessFunction(async (event) => {
    calls.push(event.getType());
    if (event === first) {
      throw preparationError;
    }
    return { event_id: "$reaction" };
  });

  const sending = scheduler.queueEvent(first);
  const reacting = scheduler.queueEvent(reaction);
  expect.assert(sending !== null && reacting !== null);
  const queue = scheduler.getQueueForEvent(reaction)?.map((event) => event.getType());
  const results = await Promise.allSettled([sending, reacting]);
  expect(queue).toEqual(["m.room.message", "m.reaction"]);
  expect(calls).toEqual(queue);
  expect(results).toEqual([
    { status: "rejected", reason: preparationError },
    { status: "fulfilled", value: { event_id: "$reaction" } },
  ]);

  const topic = new MatrixEvent({ type: "m.room.topic", state_key: "", content: { topic: "hi" } });
  expect(scheduler.queueEvent(topic)).toBeNull();
});

it.each(["key sharing", "key query", "dispatch", "guarded dispatch"])(
  "sends the next room's message when %s fails for an encrypted event",
  async (reason) => {
    const userId = "@bot:example.org";
    const sent: string[] = [];
    const owner = {};
    const guards = new MatrixMessageWireDispatchGuards();
    let current = true;
    let queries = 0;
    const changed = new Error("live room changed");
    const assertRoom = () => {
      if (!current) {
        throw changed;
      }
    };
    const client = createClient({
      baseUrl: "https://matrix.example.org",
      userId,
      deviceId: "DEVICE",
      accessToken: "test-token",
      scheduler: new MatrixSendScheduler(owner, guards),
      fetchFn: async (url, init) => {
        const href = url instanceof Request ? url.url : url;
        const path = decodeURIComponent(new URL(href).pathname);
        if (path.endsWith("/keys/query")) {
          queries++;
        }
        guards.captureCurrentness(url, init, captureMatrixSendCurrentness(owner))?.();
        if (path.includes("/send/")) {
          sent.push(path);
        }
        return Response.json({ event_id: "$second" });
      },
    });

    try {
      await client.initRustCrypto({ useIndexedDB: false });
      const crypto = client.getCrypto();
      expect.assert(crypto instanceof RustCrypto);
      const room = new Room("!first:example.org", client, userId);
      room.currentState.setStateEvents([
        new MatrixEvent({
          room_id: room.roomId,
          type: "m.room.encryption",
          state_key: "",
          content: { algorithm: "m.megolm.v1.aes-sha2" },
        }),
      ]);
      client.store.storeRoom(room);
      const failure = new ConnectionError("key sharing failed");
      vi.spyOn(crypto, "encryptEvent").mockImplementation(async (event) => {
        if (reason === "key sharing") {
          throw failure;
        }
        current = false;
        if (reason === "key query") {
          // This uses the SDK's outgoing key request processor and its own retry loop.
          await crypto.maybeAcceptKeyBundle(room.roomId, "@peer:example.org");
          return;
        }
        event.makeEncrypted("m.room.encrypted", { ciphertext: "fixture" }, "fixture", "fixture");
      });

      const first = guards.run({
        transactionId: "first",
        guard: reason === "guarded dispatch" ? async () => {} : undefined,
        run: () =>
          withMatrixSendCurrentness(owner, assertRoom, () =>
            client.sendTextMessage(room.roomId, "first", "first"),
          ),
      });
      const results = await Promise.allSettled([
        first,
        client.sendTextMessage("!second:example.org", "second"),
      ]);
      expect(queries).toBe(reason === "key query" ? 1 : 0);
      const expectedError = reason === "key sharing" ? failure : expect.any(ConnectionError);
      expect(results).toEqual([
        { status: "rejected", reason: reason === "key query" ? changed : expectedError },
        { status: "fulfilled", value: { event_id: "$second" } },
      ]);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain("/rooms/!second:example.org/send/m.room.message/");
    } finally {
      client.stopClient();
    }
  },
);
