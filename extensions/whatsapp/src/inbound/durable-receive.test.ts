import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { WAMessage } from "baileys";
import { createChannelIngressQueueForTests } from "openclaw/plugin-sdk/channel-ingress-test-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  deserializeWhatsAppDurableInboundMessage,
  serializeWhatsAppDurableInboundMessage,
  WhatsAppIngressPermanentError,
} from "./durable-payload.js";
import {
  createWhatsAppIngressMonitor,
  type WhatsAppIngressAdmission,
  type WhatsAppIngressMetadata,
} from "./durable-receive.js";
import { resolveWhatsAppIngressLifecycle } from "./ingress-lifecycle.js";
import { createWhatsAppInboundMessageDebouncer } from "./message-debounce.js";
import { createTestWebInboundMessage } from "./test-message.test-helper.js";

type Payload = Omit<WhatsAppIngressAdmission, "message"> & {
  message: ReturnType<typeof serializeWhatsAppDurableInboundMessage>;
};
const JID = "1@s.whatsapp.net";
const message = (id: string): WAMessage => ({
  key: { remoteJid: JID, id, fromMe: false },
  message: { conversation: "hi" },
});
const eventId = (id: string) => createHash("sha256").update(`${JID}\n${id}`).digest("hex");
const payload = (id: string): Payload => ({
  message: serializeWhatsAppDurableInboundMessage(message(id)),
  receivedAt: 1,
});
let stateDir: string;
let currentTime: number | undefined;
let queue: ReturnType<typeof createQueue>;
const monitors: ReturnType<typeof createWhatsAppIngressMonitor>[] = [];
const releaseHeldDispatches: Array<() => void> = [];
function createQueue() {
  return createChannelIngressQueueForTests<Payload, WhatsAppIngressMetadata>({
    channelId: "whatsapp",
    accountId: "acct",
    stateDir,
    now: () => currentTime ?? Date.now(),
  });
}
function monitor(dispatch: Parameters<typeof createWhatsAppIngressMonitor>[0]["dispatch"]) {
  const result = createWhatsAppIngressMonitor({ queue, pollIntervalMs: 10, dispatch });
  monitors.push(result);
  result.start();
  return result;
}
async function enqueue(id: string, receivedAt?: number) {
  await queue.enqueue(eventId(id), payload(id), { laneKey: JID, receivedAt });
}
async function completed(ids: string[]) {
  for (const id of ids) {
    await expect(queue.enqueue(eventId(id), payload(id))).resolves.toMatchObject({
      kind: "completed",
    });
  }
}
const transportId = (inbound: WhatsAppIngressAdmission) => {
  const id = inbound.message.key.id;
  if (!id) {
    throw new Error("expected transport id");
  }
  return id;
};
beforeEach(async () => {
  currentTime = undefined;
  stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-whatsapp-durable-"));
  queue = createQueue();
});
afterEach(async () => {
  for (const release of releaseHeldDispatches.splice(0)) {
    release();
  }
  for (const active of monitors.splice(0)) {
    await active.stop();
  }
  await fs.rm(stateDir, { recursive: true, force: true });
});

describe("WhatsApp durable receive", () => {
  it("rejects missing native IDs permanently", async () => {
    const active = monitor(async () => ({ kind: "completed" }));
    const missing = { ...message("unused"), key: { remoteJid: JID, fromMe: false } };
    await expect(
      active.admit({ message: missing, receivedAt: 1 }, { receivedAt: 1 }),
    ).rejects.toMatchObject({
      name: "WhatsAppIngressPermanentError",
      reason: "missing-message-key",
    });
  });
  it("releases claims when dispatch throws before adoption", async () => {
    await enqueue("msg-1");
    const active = monitor(async () => {
      throw new Error("downstream callback rejected");
    });
    await active.waitForIdle();
    expect(
      (await queue.enqueue(eventId("msg-1"), payload("msg-1"), { laneKey: JID })).kind,
    ).not.toBe("completed");
    expect(
      (await queue.listPending({ limit: "all" })).some((row) => row.id === eventId("msg-1")),
    ).toBe(true);
  });
  it("removes saved context on permanent failure but keeps the receipt and diagnostics", async () => {
    const id = eventId("ask");
    const metadata = {
      trace: "keep",
      groupHistory: {
        group: {
          entries: [{ sender: "Alice", senderIds: ["alice"], parts: [{ body: "Thursday" }] }],
        },
      },
      groupHistoryIngressIds: [id],
    };
    await queue.enqueue(id, payload("ask"), { laneKey: JID, metadata });
    await monitor(() => {
      throw new WhatsAppIngressPermanentError("invalid-payload", "bad event");
    }).waitForIdle();
    const [failed] = await queue.listFailed!();
    expect(failed).toMatchObject({ id, payload: payload("ask"), reason: "invalid-payload" });
    expect(failed?.metadata).toEqual({ trace: "keep" });
  });
  it("retains individual same-lane claims until idempotent adoption", async () => {
    const ids = ["msg-4a", "msg-4b"] as const;
    await enqueue(ids[0], 1);
    await enqueue(ids[1], 2);
    const reads = vi.spyOn(queue, "listUnsettled");
    const dispatched: string[] = [];
    const adoptions: Array<() => void | Promise<void>> = [];
    const active = monitor(async (inbound, lifecycle) => {
      dispatched.push(transportId(inbound));
      adoptions.push(lifecycle.onAdopted);
      return { kind: "deferred" };
    });
    await active.waitForIdle();
    expect(dispatched).toEqual(ids);
    expect(reads).not.toHaveBeenCalledWith(expect.objectContaining({ laneKey: JID }));
    expect((await queue.listClaims()).map((row) => row.id).toSorted()).toEqual(
      ids.map(eventId).toSorted(),
    );
    expect(await queue.listPending({ limit: "all" })).toEqual([]);
    expect(adoptions).toHaveLength(2);
    for (const [index, adopt] of adoptions.entries()) {
      await adopt();
      await adopt();
      expect((await queue.listClaims()).map((row) => row.id)).toEqual(
        index === 0 ? [eventId(ids[1])] : [],
      );
      await completed(ids.slice(index, index + 1));
    }
    expect(dispatched).toEqual(ids);
  });
  it("restores an edited quote without replaying ambient history", async () => {
    const snapshot = {
      entries: [],
      replyTarget: { messageId: "note", senderIds: ["111@s.whatsapp.net"], body: "Friday" },
    };
    let abandon: (() => void | Promise<void>) | undefined;
    const active = monitor(async (_inbound, lifecycle) => {
      await lifecycle.groupHistory!.capture("group", snapshot);
      abandon = lifecycle.onAbandoned;
      return { kind: "deferred" };
    });
    await active.admit({
      message: { ...message("ask"), key: { remoteJid: "123@g.us", id: "ask" } },
      receivedAt: Date.now(),
    });
    await active.waitForIdle();
    expect((await queue.listClaims())[0]?.metadata?.groupHistory?.group).toEqual(snapshot);
    expect(abandon).toBeDefined();
    await abandon!();
    await active.stop();
    currentTime = Date.now() + 10_000;
    using clock = vi.spyOn(Date, "now");
    clock.mockReturnValue(currentTime);
    queue = createQueue();
    const recovered: unknown[] = [];
    const replay = monitor(async (_inbound, lifecycle) => {
      recovered.push(lifecycle.groupHistory!.read("group"));
      await lifecycle.onAdopted();
      return { kind: "completed" };
    });
    try {
      await replay.waitForIdle();
      expect(recovered).toEqual([snapshot]);
      expect(await queue.listClaims()).toEqual([]);
    } finally {
      await replay.stop();
    }
  });
  it("orders debounced messages before adopting claims and marking read", async () => {
    const bodies: string[] = [];
    const markRead = vi.fn(async () => {});
    const onError = vi.fn();
    const debouncer = createWhatsAppInboundMessageDebouncer({
      resolveDebounceMs: () => 60_000,
      markRead,
      onError,
      onPendingWorkChanged: () => {},
      onMessage: async (msg) => {
        bodies.push(msg.payload.body);
        await resolveWhatsAppIngressLifecycle(msg)?.onAdopted();
      },
    });
    const active = monitor(async (inbound, lifecycle) => {
      const id = transportId(inbound);
      await debouncer.enqueue({
        ...createTestWebInboundMessage({
          event: { id, timestamp: Number(inbound.message.messageTimestamp) },
          payload: { body: id },
          admission: { conversation: { id: JID } },
        }),
        receiveOrder: inbound.receiveOrder,
        turnAdoptionLifecycle: lifecycle,
        readReceipt: { remoteJid: JID, id },
      });
      return { kind: "deferred" };
    });
    try {
      for (const [id, timestamp, receiveOrder] of [
        ["third", 2, 3],
        ["second", 1, 2],
        ["first", 1, 1],
      ] as const) {
        await active.admit({
          message: { ...message(id), messageTimestamp: timestamp },
          receiveOrder,
          receivedAt: Date.now(),
        });
      }
      await active.waitForIdle();
      expect(bodies).toEqual([]);
      expect(await queue.listClaims()).toHaveLength(3);
      expect(await queue.listPending({ limit: "all" })).toEqual([]);
      expect(markRead).not.toHaveBeenCalled();
      await debouncer.drain();
      await active.waitForIdle();
      expect(bodies).toEqual(["first\nsecond\nthird"]);
      expect(markRead.mock.calls).toEqual(
        ["first", "second", "third"].map((id) => [{ remoteJid: JID, id }]),
      );
      expect(onError).not.toHaveBeenCalled();
      expect(await queue.listClaims()).toEqual([]);
      await completed(["first", "second", "third"]);
    } finally {
      await active.pause();
      await debouncer.drain();
    }
  });
  it.each([0, 60_000])(
    "delivers text during direct audio preflight with %i ms debounce and preserves audio replay",
    async (debounceMs) => {
      const audioStarted = Promise.withResolvers<void>();
      const releaseAudio = Promise.withResolvers<void>();
      const textDelivered = Promise.withResolvers<void>();
      const textEnqueued = Promise.withResolvers<void>();
      releaseHeldDispatches.push(releaseAudio.resolve);
      const started: string[] = [];
      const finished: string[] = [];
      let textBody: string | undefined;
      const onError = vi.fn();
      const debouncer = createWhatsAppInboundMessageDebouncer({
        resolveDebounceMs: () => debounceMs,
        shouldDebounce: (msg) => !msg.payload.media,
        markRead: async () => {},
        onPendingWorkChanged: () => {},
        onError,
        onMessage: async (msg) => {
          const id = msg.event.id;
          if (!id) {
            throw new Error("expected inbound message id");
          }
          started.push(id);
          if (id === "audio-1") {
            audioStarted.resolve();
            await releaseAudio.promise;
          }
          if (id === "text") {
            textBody = msg.payload.body;
          }
          await resolveWhatsAppIngressLifecycle(msg)?.onAdopted();
          finished.push(id);
          if (id === "text") {
            textDelivered.resolve();
          }
        },
      });
      const dispatch: Parameters<typeof monitor>[0] = async (inbound, lifecycle) => {
        const id = transportId(inbound);
        const audio = id.startsWith("audio-");
        await debouncer.enqueue({
          ...createTestWebInboundMessage({
            event: { id },
            payload: {
              body: audio ? "" : id,
              ...(audio
                ? { media: { kind: "audio", type: "audio/ogg", path: "/fixture.ogg" } }
                : {}),
            },
            admission: { conversation: { id: JID, kind: "direct" } },
          }),
          turnAdoptionLifecycle: lifecycle,
        });
        if (id === "text") {
          textEnqueued.resolve();
        }
        return { kind: "deferred" };
      };
      const audioMessage = (id: string): WAMessage => ({
        ...message(id),
        message: { ephemeralMessage: { message: { audioMessage: { ptt: true } } } },
      });
      await enqueue("leading", 1);
      await queue.enqueue(
        eventId("audio-1"),
        {
          message: serializeWhatsAppDurableInboundMessage(audioMessage("audio-1")),
          receivedAt: 2,
        },
        { laneKey: JID, receivedAt: 2 },
      );
      const active = monitor(dispatch);
      try {
        await audioStarted.promise;
        await active.admit({ message: audioMessage("audio-2"), receivedAt: 3 });
        await active.admit({ message: audioMessage("audio-1"), receivedAt: 4 });
        await active.admit({ message: message("text"), receivedAt: 5 });
        await active.waitForPumpIdle();
        expect((await queue.listPending({ limit: "all" })).map((row) => row.id)).not.toContain(
          eventId("text"),
        );
        await textEnqueued.promise;
        const draining = debouncer.drain();
        await textDelivered.promise;
        expect(started.filter((id) => id !== "leading")).toEqual(["audio-1", "text"]);
        expect(textBody).toBe(debounceMs > 0 ? "leading\ntext" : "text");
        expect(finished).not.toContain("audio-1");
        releaseAudio.resolve();
        await draining;
        await active.waitForIdle();
        await debouncer.drain();
        expect(finished.filter((id) => id !== "leading")).toEqual(["text", "audio-1", "audio-2"]);
        expect(onError).not.toHaveBeenCalled();
        await active.stop();
        queue = createQueue();
        const restarted = monitor(dispatch);
        const repeated = await restarted.admit({ message: audioMessage("audio-1"), receivedAt: 6 });
        expect(repeated).toMatchObject({ queueResult: { kind: "completed" } });
        await restarted.waitForIdle();
        expect(started.filter((id) => id !== "leading")).toEqual(["audio-1", "text", "audio-2"]);
        expect(await queue.listClaims()).toEqual([]);
        expect(await queue.listPending({ limit: "all" })).toEqual([]);
      } finally {
        releaseAudio.resolve();
        await active.pause();
        await debouncer.drain();
      }
    },
  );
  it("keeps group text behind an earlier group audio message", async () => {
    const audioStarted = Promise.withResolvers<void>();
    const releaseAudio = Promise.withResolvers<void>();
    releaseHeldDispatches.push(releaseAudio.resolve);
    const group = "123@g.us";
    const started: string[] = [];
    const active = monitor(async (inbound) => {
      const id = transportId(inbound);
      started.push(id);
      if (id === "group-audio") {
        audioStarted.resolve();
        await releaseAudio.promise;
      }
      return { kind: "completed" };
    });
    try {
      await active.admit({
        message: {
          key: { remoteJid: group, id: "group-audio" },
          message: { audioMessage: { ptt: true } },
        },
        receivedAt: 1,
      });
      await audioStarted.promise;
      await active.admit({
        message: { key: { remoteJid: group, id: "group-text" }, message: { conversation: "next" } },
        receivedAt: 2,
      });
      await active.waitForPumpIdle();
      expect(started).toEqual(["group-audio"]);
      expect(await queue.listPending({ limit: "all" })).toHaveLength(1);
      releaseAudio.resolve();
      await active.waitForIdle();
      expect(started).toEqual(["group-audio", "group-text"]);
    } finally {
      releaseAudio.resolve();
    }
  });
  it.each([
    ["older than 30 days", 1],
    ["past 450 entries", 451],
  ] as const)("dispatches records %s", async (_name, count) => {
    const old = Date.now() - 31 * 24 * 60 * 60 * 1_000;
    currentTime = count === 1 ? old : undefined;
    const ids = Array.from(
      { length: count },
      (_, index) => `msg-${String(index).padStart(3, "0")}`,
    );
    for (const [index, id] of ids.entries()) {
      await enqueue(id, count === 1 ? old : index + 1);
    }
    const dispatched: string[] = [];
    await monitor(async (inbound) => {
      dispatched.push(transportId(inbound));
      return { kind: "completed" };
    }).waitForIdle();
    expect(dispatched.toSorted()).toEqual(ids.toSorted());
    expect(await queue.listPending({ limit: "all" })).toEqual([]);
  });
  it("serializes Long-like protobuf timestamps as seconds", () => {
    const timestamp = 1_700_000_000;
    const serialized = serializeWhatsAppDurableInboundMessage({
      ...message("long-timestamp"),
      messageTimestamp: { low: timestamp, high: 0, unsigned: true, valueOf: () => timestamp },
    } as unknown as WAMessage);
    expect(deserializeWhatsAppDurableInboundMessage(serialized).messageTimestamp).toBe(timestamp);
  });
});
