import { EventType } from "matrix-js-sdk/lib/@types/event.js";
import { MatrixEvent, MatrixScheduler } from "matrix-js-sdk/lib/matrix.js";
import { createDeferred } from "openclaw/plugin-sdk/concurrency-runtime";
import { describe, expect, it, vi } from "vitest";
import { MatrixSendScheduler } from "./send-scheduler.js";

function makeMessageEvent(id: string, roomId: string): MatrixEvent {
  return new MatrixEvent({
    type: EventType.RoomMessage,
    room_id: roomId,
    event_id: id,
    content: { msgtype: "m.text", body: id },
  });
}

describe("MatrixSendScheduler", () => {
  it("dispatches sends across different rooms concurrently while preserving FIFO order within each room", async () => {
    const scheduler = new MatrixSendScheduler(() => false);
    const roomAFirst = createDeferred<{ event_id: string }>();
    const started: string[] = [];
    const finished: string[] = [];

    scheduler.setProcessFunction(async (event) => {
      const id = event.getId() ?? "unknown";
      started.push(id);
      if (id === "a1") {
        const result = await roomAFirst.promise;
        finished.push(id);
        return result;
      }
      finished.push(id);
      return { event_id: `$${id}` };
    });

    const pA1 = scheduler.queueEvent(makeMessageEvent("a1", "!roomA:example.test"));
    const pA2 = scheduler.queueEvent(makeMessageEvent("a2", "!roomA:example.test"));
    const pB1 = scheduler.queueEvent(makeMessageEvent("b1", "!roomB:example.test"));

    await expect(pB1).resolves.toEqual({ event_id: "$b1" });
    expect(started).toEqual(["a1", "b1"]);
    expect(finished).toEqual(["b1"]);

    roomAFirst.resolve({ event_id: "$a1" });
    await expect(pA1).resolves.toEqual({ event_id: "$a1" });
    await expect(pA2).resolves.toEqual({ event_id: "$a2" });
    expect(started).toEqual(["a1", "b1", "a2"]);
    expect(finished).toEqual(["b1", "a1", "a2"]);
  });

  it("releases drained room queues so idle rooms do not accumulate", async () => {
    const scheduler = new MatrixSendScheduler(() => false);
    scheduler.setProcessFunction(async (event) => ({
      event_id: `$${event.getId() ?? "unknown"}`,
    }));

    const roomIds = Array.from({ length: 50 }, (_, index) => `!room-${index}:example.test`);
    await Promise.all(
      roomIds.map((roomId, index) => scheduler.queueEvent(makeMessageEvent(`m${index}`, roomId))),
    );

    for (const roomId of roomIds) {
      expect(scheduler.getQueueForEvent(makeMessageEvent("probe", roomId))).toBeNull();
    }
  });

  it("releases a room queue when its only queued event is removed before processing", () => {
    const scheduler = new MatrixSendScheduler(() => false);
    const event = makeMessageEvent("pending-1", "!removed:example.test");

    expect(scheduler.queueEvent(event)).not.toBeNull();
    expect(scheduler.getQueueForEvent(event)).toHaveLength(1);
    expect(scheduler.removeEventFromQueue(event)).toBe(true);
    expect(scheduler.getQueueForEvent(event)).toBeNull();
  });

  it("checks room idleness in O(1) without calling getQueueForEvent during settlement or removal", async () => {
    const scheduler = new MatrixSendScheduler(() => false);
    const gate = createDeferred<{ event_id: string }>();
    scheduler.setProcessFunction(async (event) => {
      if (event.getId() === "b0") {
        return await gate.promise;
      }
      return { event_id: `$${event.getId() ?? "unknown"}` };
    });

    const getQueueSpy = vi.spyOn(MatrixScheduler.prototype, "getQueueForEvent");
    try {
      const promises = Array.from({ length: 200 }, (_, index) =>
        scheduler.queueEvent(makeMessageEvent(`b${index}`, "!burst:example.test")),
      );
      const removed = makeMessageEvent("b199", "!burst:example.test");
      expect(scheduler.removeEventFromQueue(removed)).toBe(true);

      gate.resolve({ event_id: "$b0" });
      await Promise.all(promises.slice(0, 199));
      expect(getQueueSpy).not.toHaveBeenCalled();
    } finally {
      getQueueSpy.mockRestore();
    }
    expect(scheduler.getQueueForEvent(makeMessageEvent("probe", "!burst:example.test"))).toBeNull();
  });

  it("releases a room queue after Matrix replaces a local event ID before settlement", async () => {
    const scheduler = new MatrixSendScheduler(() => false);
    const event = makeMessageEvent("~!synced:example.test:m1", "!synced:example.test");
    scheduler.setProcessFunction(async (queuedEvent) => {
      queuedEvent.replaceLocalEventId("$server-1");
      return { event_id: "$server-1" };
    });

    const getQueueSpy = vi.spyOn(MatrixScheduler.prototype, "getQueueForEvent");
    try {
      await expect(scheduler.queueEvent(event)).resolves.toEqual({ event_id: "$server-1" });
      expect(event.getId()).toBe("$server-1");
      expect(getQueueSpy).not.toHaveBeenCalled();
    } finally {
      getQueueSpy.mockRestore();
    }
    expect(
      scheduler.getQueueForEvent(makeMessageEvent("probe", "!synced:example.test")),
    ).toBeNull();
  });

  it("releases a room queue when a queued event is removed after its local ID is replaced", () => {
    const scheduler = new MatrixSendScheduler(() => false);
    const event = makeMessageEvent("~!removed:example.test:m1", "!removed-mutated:example.test");

    expect(scheduler.queueEvent(event)).not.toBeNull();
    event.replaceLocalEventId("$server-removed");
    expect(scheduler.removeEventFromQueue(event)).toBe(true);
    expect(
      scheduler.getQueueForEvent(makeMessageEvent("probe", "!removed-mutated:example.test")),
    ).toBeNull();
  });

  it("keeps a room queue alive when removing only one of two queued events sharing an ID", async () => {
    const scheduler = new MatrixSendScheduler(() => false);
    const roomId = "!duplicate-id:example.test";
    const first = makeMessageEvent("dup-1", roomId);
    const second = makeMessageEvent("dup-1", roomId);

    expect(scheduler.queueEvent(first)).not.toBeNull();
    const surviving = scheduler.queueEvent(second);
    expect(surviving).not.toBeNull();
    expect(scheduler.removeEventFromQueue(makeMessageEvent("dup-1", roomId))).toBe(true);
    expect(scheduler.getQueueForEvent(second)).toEqual([second]);

    const processed: MatrixEvent[] = [];
    scheduler.setProcessFunction(async (event) => {
      processed.push(event);
      return { event_id: "$surviving" };
    });

    await expect(surviving).resolves.toEqual({ event_id: "$surviving" });
    expect(processed).toEqual([second]);
    expect(scheduler.getQueueForEvent(makeMessageEvent("probe", roomId))).toBeNull();
  });
});
