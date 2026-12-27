import { ConnectionError } from "matrix-js-sdk/lib/http-api/index.js";
import { MatrixEvent } from "matrix-js-sdk/lib/matrix.js";
import { expect, it } from "vitest";
import { MatrixSendScheduler } from "./send-scheduler.js";

function message() {
  return new MatrixEvent({
    room_id: "!first:example.org",
    type: "m.room.message",
    content: { msgtype: "m.text", body: "hello" },
  });
}

it("does not retry a send when the connection drops", async () => {
  const scheduler = new MatrixSendScheduler(() => false);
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
  const scheduler = new MatrixSendScheduler(() => false);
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
