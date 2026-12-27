import { ConnectionError } from "matrix-js-sdk/lib/http-api/index.js";
import { createClient, MatrixEvent, Room } from "matrix-js-sdk/lib/matrix.js";
import { RustCrypto } from "matrix-js-sdk/lib/rust-crypto/rust-crypto.js";
import { expect, it, vi } from "vitest";
import { MatrixMessageWireDispatchGuards } from "./message-wire-dispatch.js";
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

it("sends the next room's message when sharing encryption keys fails", async () => {
  const userId = "@bot:example.org";
  const sent: string[] = [];
  const client = createClient({
    baseUrl: "https://matrix.example.org",
    userId,
    deviceId: "DEVICE",
    accessToken: "test-token",
    scheduler: createScheduler(),
    fetchFn: async (url) => {
      const href = url instanceof Request ? url.url : url;
      const path = decodeURIComponent(new URL(href).pathname);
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
    vi.spyOn(crypto, "encryptEvent").mockRejectedValue(failure);

    const results = await Promise.allSettled([
      client.sendTextMessage(room.roomId, "first"),
      client.sendTextMessage("!second:example.org", "second"),
    ]);
    expect(results).toEqual([
      { status: "rejected", reason: failure },
      { status: "fulfilled", value: { event_id: "$second" } },
    ]);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("/rooms/!second:example.org/send/m.room.message/");
  } finally {
    client.stopClient();
  }
});
