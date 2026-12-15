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
  type WhatsAppIngressLifecycle,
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
function createQueue() {
  return createChannelIngressQueueForTests<Payload, WhatsAppIngressMetadata>({
    channelId: "whatsapp",
    accountId: "acct",
    stateDir,
    now: () => currentTime ?? Date.now(),
  });
}
function monitor(
  dispatch: Parameters<typeof createWhatsAppIngressMonitor>[0]["dispatch"],
  pollIntervalMs = 10,
) {
  const result = createWhatsAppIngressMonitor({ queue, pollIntervalMs, dispatch });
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
  it("discards only the group checkpoint on permanent failure", async () => {
    const id = eventId("ask");
    const metadata = { trace: "keep", groupHistory: undefined };
    await queue.enqueue(id, payload("ask"), { metadata, receivedAt: 42, laneKey: JID });
    const active = monitor(async (_, { groupHistory }) => {
      await groupHistory!.capture("group", {
        entries: [{ senderIds: ["alice"], sender: "Alice", parts: [{ body: "Thursday" }] }],
      });
      expect((await queue.listClaims())[0]?.metadata?.groupHistoryIngressIds).toEqual([id]);
      throw new WhatsAppIngressPermanentError("invalid-payload", "bad event");
    });
    await active.waitForIdle();
    const [failed] = await queue.listFailed!();
    expect(failed).toMatchObject({
      id,
      payload: payload("ask"),
      laneKey: JID,
      receivedAt: 42,
      reason: "invalid-payload",
      message: "bad event",
    });
    expect(failed?.metadata).toEqual({ trace: "keep" });
  });
  it("adopts deferred turns when the queue lacks refreshClaim", async () => {
    delete queue.refreshClaim;
    const claim = queue.claim.bind(queue);
    queue.claim = function (...args) {
      expect(this).toBe(queue);
      return claim(...args);
    };
    Object.freeze(queue);
    const metadata = { groupHistory: { group: { entries: [] } } };
    await queue.enqueue(eventId("ask"), payload("ask"), { metadata, laneKey: JID });
    let deferred!: WhatsAppIngressLifecycle;
    await monitor((_, lifecycle) => {
      deferred = lifecycle;
      return { kind: "deferred" };
    }).waitForIdle();
    expect(deferred.groupHistory!.read("group")).toEqual(metadata.groupHistory.group);
    await deferred.groupHistory!.capture("other", { entries: [] });
    expect((await queue.listClaims()).map((row) => row.metadata)).toEqual([metadata]);
    await deferred.onAdopted();
    await completed(["ask"]);
  });
  it("retries a failed deferred checkpoint without bypassing FIFO or claim ownership", async () => {
    const failed = new Error("checkpoint write failed");
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const refresh = queue.refreshClaim!.bind(queue);
    const writes: string[] = [];
    const persisted: string[] = [];
    vi.spyOn(queue, "refreshClaim").mockImplementation(async (claim, options) => {
      if (options?.metadata) {
        writes.push(options.metadata.groupHistory!.group!.entries[0]!.parts[0]!.body);
        if (writes.length === 1) {
          throw failed;
        }
        if (writes.length === 2) {
          entered.resolve();
          await release.promise;
        }
      }
      const refreshed = await refresh(claim, options);
      if (options?.metadata && refreshed) {
        persisted.push(
          (await queue.listClaims())[0]!.metadata!.groupHistory!.group!.entries[0]!.parts[0]!.body,
        );
      }
      return refreshed;
    });
    let deferred!: WhatsAppIngressLifecycle;
    await enqueue("ask");
    const active = monitor((_, lifecycle) => {
      deferred = lifecycle;
      return { kind: "deferred" };
    });
    await active.waitForIdle();
    const capture = (body: string) =>
      deferred.groupHistory!.capture("group", {
        entries: [{ senderIds: ["alice"], sender: "Alice", parts: [{ id: "note", body }] }],
      });
    await expect(capture("Thursday")).rejects.toBe(failed);
    await expect(deferred.groupHistory!.settled()).rejects.toBe(failed);
    await expect(deferred.onAdopted()).rejects.toBe(failed);
    expect(await queue.listClaims()).toHaveLength(1);
    expect((await queue.listClaims())[0]!.metadata).toBeUndefined();
    const captures = Promise.all([capture("Friday"), capture("Saturday")]);
    void captures.catch(() => {});
    let adopted = false;
    const adoption = Promise.resolve(deferred.onAdopted()).then(() => {
      adopted = true;
    });
    void adoption.catch(() => {});
    try {
      await Promise.race([entered.promise, captures]);
      expect(writes).toEqual(["Thursday", "Friday"]);
      expect((await queue.listClaims())[0]!.metadata).toBeUndefined();
      expect(adopted).toBe(false);
      release.resolve();
      await captures;
      await adoption;
      expect(writes).toEqual(["Thursday", "Friday", "Saturday"]);
      expect(adopted).toBe(true);
      expect(persisted).toEqual(["Friday", "Saturday"]);
      await completed(["ask"]);
    } finally {
      release.resolve();
    }
    await active.admit({ message: message("revoked"), receivedAt: 2 });
    await active.waitForIdle();
    await capture("latest durable context");
    const [saved] = await queue.listClaims();
    expect(saved!.metadata!.groupHistory!.group!.entries[0]!.parts[0]!.body).toBe(
      "latest durable context",
    );
    await active.pause();
    await expect(queue.release(saved!)).resolves.toBe(true);
    const newOwner = await queue.claim(eventId("revoked"), { ownerId: "replacement" });
    expect(newOwner).not.toBeNull();
    await expect(capture("stale context")).rejects.toThrow("lost its ingress claim");
    await expect(deferred.onAdopted()).rejects.toThrow("lost its ingress claim");
    expect(await queue.listClaims()).toEqual([newOwner]);
  });
  it("retains individual same-lane claims until idempotent adoption", async () => {
    const ids = ["msg-4a", "msg-4b"] as const;
    await enqueue(ids[0], 1);
    await enqueue(ids[1], 2);
    const dispatched: string[] = [];
    const adoptions: Array<() => void | Promise<void>> = [];
    const active = monitor(async (inbound, lifecycle) => {
      dispatched.push(transportId(inbound));
      adoptions.push(lifecycle.onAdopted);
      return { kind: "deferred" };
    });
    await active.waitForIdle();
    expect(dispatched).toEqual(ids);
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
  it.each([false, true])("adopts a whole batch (failed edit: %s)", async (failEdit) => {
    let deferred: WhatsAppIngressLifecycle | undefined;
    const failure = new Error("owner checkpoint rejected");
    let rejectOwner = false;
    const refresh = queue.refreshClaim!.bind(queue);
    vi.spyOn(queue, "refreshClaim").mockImplementation(async (claim, options) => {
      if (rejectOwner && options?.metadata?.groupHistory) {
        throw failure;
      }
      return refresh(claim, options);
    });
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
        const lifecycle = resolveWhatsAppIngressLifecycle(msg)!;
        if (failEdit) {
          deferred = lifecycle;
          await lifecycle.groupHistory!.capture("group", { entries: [] });
          lifecycle.onDeferred();
        } else {
          await lifecycle.onAdopted();
        }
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
      if (failEdit) {
        await active.pause();
        rejectOwner = true;
        await expect(
          deferred!.groupHistory!.capture("group", {
            entries: [{ senderIds: ["alice"], sender: "Alice", parts: [{ body: "Friday" }] }],
          }),
        ).rejects.toBe(failure);
        await expect(deferred!.onAdopted()).rejects.toBe(failure);
        expect((await queue.listPending()).map((row) => row.id).toSorted()).toEqual(
          ["first", "second", "third"].map(eventId).toSorted(),
        );
      } else {
        await completed(["first", "second", "third"]);
      }
      expect(await queue.listClaims()).toEqual([]);
    } finally {
      await active.pause();
      await debouncer.drain();
    }
  });
  const mixedReplay = {
    batches: [["A1", "A2"], ["legacy-2"], ["C2"]],
    uncheckpointed: ["legacy-2", "C2"],
    live: ["A1\nA2", "legacy-2", "C2"],
  };
  it.each([
    {
      scenario: "a replay deadline with long backoff, a terminal member and a new arrival",
      batches: [
        ["A1", "A2"],
        ["B1", "B2"],
      ],
      longBackoff: true,
      terminal: "B2",
      live: ["A1\nA2", "B1\nB2"],
      replay: ["A1\nA2", "B1", "C"],
    },
    {
      scenario: "a failed initial owner checkpoint",
      failOwner: true,
      batches: [["A1", "A2"]],
      live: ["A1\nA2"],
    },
    {
      scenario: "a failed initial owner checkpoint with crossed timestamps",
      failOwner: true,
      batches: [["later", "earlier"]],
      live: ["earlier\nlater"],
    },
    {
      scenario: "a terminal first receipt in a three-part batch",
      terminal: "A1",
      batches: [["A1", "A2", "A3"]],
      live: ["A1\nA2\nA3"],
      replay: ["A2\nA3"],
    },
    {
      scenario: "a failed middle member link",
      failMember: "A2",
      batches: [["A1", "A2", "A3"]],
      live: ["A1\nA2\nA3"],
    },
    {
      scenario: "a saved member in retry backoff",
      batches: [["A1", "A2"]],
      retryBefore: "A2",
      live: ["A1\nA2"],
    },
    {
      scenario: "older complete batch before a newer missing member",
      batches: [
        ["A1", "A2"],
        ["B1", "B2-2"],
      ],
      beforeReceipt: "B2-2",
      live: ["A1\nA2", "B1\nB2-2"],
    },
    {
      scenario: "mentioned correction behind an ordinary receipt",
      batches: [
        ["A1", "B"],
        ["C2", "A2"],
      ],
      uncheckpointed: ["C2", "A2"],
      debounceOnRestart: true,
      mentionedEdit: "A2",
      sameSender: true,
      live: ["A1\nB", "C2", "A2"],
    },
    {
      scenario: "mixed replay with debounce disabled",
      holdBeforeOwner: true,
      batches: mixedReplay.batches,
      uncheckpointed: mixedReplay.uncheckpointed,
      live: mixedReplay.live,
    },
    {
      scenario: "mixed replay with debounce enabled",
      holdBeforeOwner: true,
      batches: mixedReplay.batches,
      uncheckpointed: mixedReplay.uncheckpointed,
      live: mixedReplay.live,
      debounceOnRestart: true,
    },
    {
      scenario: "three interleaved turns at the same millisecond with debounce disabled on restart",
      batches: [["A1", "A2"], ["B"], ["C2"]],
      live: ["A1\nA2", "B", "C2"],
    },
    {
      scenario: "a second restart with a reset listener counter",
      batches: [["A"], ["B"]],
      restartBefore: "B",
      tied: false,
      live: ["A", "B"],
    },
    {
      scenario: "a folded mention after its original receipt completes separately",
      batches: [["part", "B", "revision"]],
      mentionedEdit: "revision",
      completedOriginal: true,
      live: ["revision\nB"],
      replay: ["B"],
    },
    {
      scenario: "a folded edit with ad context and crossed timestamps",
      batches: [["part", "first", "revision"], ["next"]],
      tied: false,
      live: ["revision\nfirst", "next"],
    },
    {
      scenario: "a quiet correction beside an unrelated question",
      batches: [["ask"], ["b", "Friday"], ["Saturday"]],
      tied: false,
      live: ["ask", "Friday", "b", "Saturday"],
      replay: ["ask", "b"],
    },
    {
      scenario: "older payloads without checkpoint metadata",
      batches: [["legacy1", "legacy2"]],
      tied: false,
      checkpoint: false,
      live: ["legacy1\nlegacy2"],
    },
  ])("replays only the queued turns after $scenario", async (scenario) => {
    const { batches, tied = true, checkpoint = true, live, replay = live } = scenario;
    const failure = new Error("initial checkpoint write failed");
    const failingMember = scenario.failMember && eventId(scenario.failMember);
    if (scenario.failOwner || failingMember) {
      const refresh = queue.refreshClaim!.bind(queue);
      vi.spyOn(queue, "refreshClaim").mockImplementation((claim, options) =>
        options?.metadata &&
        (failingMember ? claim.id === failingMember : options.metadata.groupHistory)
          ? Promise.reject(failure)
          : refresh(claim, options),
      );
    }
    const bodies: string[] = [];
    const recoveredIds: string[] = [];
    const recoveredTurns: unknown[] = [];
    const savedTurns: [string | undefined, unknown][] = [];
    let beforeOwner: string[] | undefined;
    let beforeLaterReceipt: string[] | undefined;
    const laterReceipt = Promise.withResolvers<void>();
    const admitLaterReceipt = Promise.withResolvers<void>();
    const beforeOwnerDecision = Promise.withResolvers<void>();
    const ad = {
      label: "WhatsApp external ad reply",
      type: "external_ad_reply",
      source: "whatsapp",
      payload: { title: "Delivery offer" },
    };
    const timestamps = new Map([
      ["later", 2],
      ["earlier", 1],
      ["part", 1],
      ["first", 3],
      ["revision", 4],
      ["next", 2],
    ]);
    const onError = vi.fn();
    let recovering = false;
    let retried = false;
    let replayDeadline = 0;
    const abandoned = Promise.withResolvers<void>();
    const debouncer = createWhatsAppInboundMessageDebouncer({
      resolveDebounceMs: () => (recovering && tied && !scenario.debounceOnRestart ? 0 : 60_000),
      shouldDebounce: (msg) =>
        !recovering ||
        scenario.debounceOnRestart === true ||
        !scenario.uncheckpointed?.includes(msg.event.id ?? ""),
      onPendingWorkChanged: () => {},
      markRead: async () => {},
      onError,
      onMessage: async (msg) => {
        bodies.push(msg.payload.body);
        const lifecycle = resolveWhatsAppIngressLifecycle(msg)!;
        if (recovering) {
          recoveredTurns.push([msg.event.id, lifecycle.groupHistory?.read("group")]);
          if (recoveredIds.at(-1) === "A2") {
            beforeOwnerDecision.resolve();
          }
        }
        if (msg.event.id === "first" || msg.event.id === "next") {
          expect(msg.payload.channelStructuredContext ?? []).toEqual(
            msg.event.id === "first" ? [ad] : [],
          );
        }
        if (!recovering && (!msg.event.isEdit || msg.wasMentioned)) {
          const snapshot =
            checkpoint &&
            !msg.event.isEdit &&
            !scenario.uncheckpointed?.includes(msg.event.id ?? "")
              ? {
                  entries: [
                    {
                      senderIds: ["alice"],
                      sender: "Alice",
                      parts: [{ body: `Context for ${msg.payload.body}` }],
                    },
                  ],
                }
              : undefined;
          lifecycle.onDeferred();
          if (snapshot) {
            const capture = lifecycle.groupHistory!.capture("group", snapshot);
            if (scenario.failOwner) {
              await expect(capture).rejects.toBe(failure);
            } else if (failingMember) {
              await capture.catch((error: unknown) => expect(error).toBe(failure));
            } else {
              await capture;
            }
          }
          savedTurns.push([msg.event.id, snapshot]);
        }
      },
    });
    const dispatch: Parameters<typeof monitor>[0] = async (inbound, lifecycle) => {
      const id = transportId(inbound);
      if (recovering && id === scenario.retryBefore && !retried) {
        retried = true;
        throw new Error("transient member preparation failure");
      }
      if (recovering && id === scenario.terminal) {
        throw new WhatsAppIngressPermanentError("invalid-payload", "terminal saved member");
      }
      if (recovering) {
        recoveredIds.push(id);
        if (scenario.completedOriginal && id === "part") {
          return { kind: "completed" };
        }
        if (scenario.longBackoff && id === "A1") {
          replayDeadline = lifecycle.deferredHeartbeatIntervalMs!;
        }
      }
      if (recovering && scenario.holdBeforeOwner && id === "A2") {
        await vi.advanceTimersByTimeAsync(10);
        await beforeOwnerDecision.promise;
        await vi.advanceTimersByTimeAsync(0);
        beforeOwner = [...bodies];
      }
      if (recovering && id === scenario.beforeReceipt) {
        laterReceipt.resolve();
        await admitLaterReceipt.promise;
      }
      const target =
        id === "revision"
          ? "part"
          : id === "Friday" || id === "Saturday" || id === scenario.mentionedEdit
            ? "note"
            : undefined;
      await debouncer.enqueue({
        ...createTestWebInboundMessage({
          event: {
            id: target ?? id,
            revision: target ? "edit" : undefined,
            isEdit: Boolean(target),
            timestamp: timestamps.get(id) ?? 1,
          },
          payload: { body: id, channelStructuredContext: id === "revision" ? [ad] : undefined },
          platform: {
            sender: {
              jid:
                !scenario.sameSender && scenario.uncheckpointed?.includes(id)
                  ? `${id}@s.whatsapp.net`
                  : "111@s.whatsapp.net",
            },
          },
          wasMentioned: !target || id === scenario.mentionedEdit,
          admission: { conversation: { kind: "group", id: JID } },
        }),
        receiveOrder: inbound.receiveOrder,
        turnAdoptionLifecycle:
          recovering &&
          (scenario.holdBeforeOwner || scenario.retryBefore || scenario.longBackoff) &&
          id === "A1"
            ? {
                ...lifecycle,
                onAbandoned: async () => {
                  await lifecycle.onAbandoned();
                  abandoned.resolve();
                },
                readLaneBacklog: async (options) => {
                  const backlog = await lifecycle.readLaneBacklog!(options);
                  if (
                    scenario.retryBefore ||
                    scenario.longBackoff ||
                    recoveredIds.at(-1) === "A2"
                  ) {
                    beforeOwnerDecision.resolve();
                  }
                  return backlog;
                },
              }
            : lifecycle,
      });
      return { kind: "deferred" };
    };
    let active = monitor(dispatch, scenario.longBackoff ? 1_000 : 10);
    let receiveOrder = scenario.restartBefore ? 60 : 0;
    let receivedAt = scenario.longBackoff ? Date.now() : 1;
    for (const batch of batches) {
      for (const id of batch) {
        if (id === scenario.restartBefore) {
          expect(bodies.splice(0)).toEqual(["A"]);
          await active.stop();
          queue = createQueue();
          active = monitor(dispatch);
          await active.waitForIdle();
          await debouncer.drain();
          receiveOrder = 0;
        }
        await active.admit(
          { message: message(id), receivedAt, receiveOrder: checkpoint ? receiveOrder : undefined },
          { receivedAt },
        );
        receiveOrder++;
        if (!tied) {
          receivedAt++;
        }
      }
      await active.waitForIdle();
      await debouncer.drain();
    }
    expect(bodies.splice(0)).toEqual(live);
    await active.stop();
    queue = createQueue();
    if (!checkpoint) {
      const claims = await queue.listClaims();
      expect(claims).toHaveLength(2);
      for (const row of claims) {
        expect(row.payload.receiveOrder).toBeUndefined();
        expect(row.metadata?.groupHistoryIngressIds).toBeUndefined();
      }
    }
    recovering = true;
    if (scenario.holdBeforeOwner || scenario.retryBefore || scenario.longBackoff) {
      vi.useFakeTimers();
    }
    try {
      if (scenario.longBackoff) {
        const oldClaim = (await queue.listClaims()).find((row) => row.id === eventId("A2"));
        if (oldClaim) {
          await queue.release(oldClaim, { recordAttempt: false });
        }
        for (let attempt = 0; attempt < 9; attempt++) {
          if (attempt > 0) {
            await vi.advanceTimersByTimeAsync(180_000);
          }
          const claim = await queue.claim(eventId("A2"));
          expect(claim).not.toBeNull();
          await queue.release(claim!, { lastError: "transient member preparation failure" });
        }
      }
      active = monitor(dispatch, scenario.longBackoff ? 1_000 : 10);
      if (scenario.beforeReceipt) {
        await laterReceipt.promise;
        beforeLaterReceipt = [...bodies];
        admitLaterReceipt.resolve();
      }
      await active.waitForIdle();
      if (scenario.longBackoff) {
        expect(replayDeadline).toBe(100_000);
        expect(await queue.listPending()).toEqual(
          expect.arrayContaining([expect.objectContaining({ id: eventId("A2"), attempts: 9 })]),
        );
        await vi.advanceTimersByTimeAsync(1_000);
        await beforeOwnerDecision.promise;
        await vi.advanceTimersByTimeAsync(replayDeadline - 1_000);
        await active.waitForIdle();
        await vi.advanceTimersByTimeAsync(0);
        expect(bodies).toEqual([]);
        await abandoned.promise;
        expect(await queue.listPending()).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ id: eventId("A1"), lastError: "turn-abandoned" }),
            expect.objectContaining({ id: eventId("A2"), attempts: 9 }),
          ]),
        );
        await active.admit({ message: message("C"), receivedAt: Date.now(), receiveOrder });
        await active.waitForIdle();
        expect(bodies).toEqual([]);
        await vi.advanceTimersByTimeAsync(180_000 - replayDeadline);
        await active.waitForIdle();
      }
      if (scenario.retryBefore) {
        expect(await queue.listPending()).toEqual([
          expect.objectContaining({
            id: eventId("A2"),
            attempts: 1,
            lastError: "transient member preparation failure",
          }),
        ]);
        await vi.advanceTimersByTimeAsync(10);
        await beforeOwnerDecision.promise;
        await vi.advanceTimersByTimeAsync(0);
        expect(bodies).toEqual([]);
        expect(recoveredIds).toEqual(["A1"]);
        await vi.advanceTimersByTimeAsync(1_000);
        await active.waitForIdle();
      }
      if (scenario.holdBeforeOwner) {
        expect(beforeOwner).toEqual([]);
        expect(bodies[0]).toBe("A1\nA2");
      }
      await debouncer.drain();
      if (scenario.longBackoff) {
        await vi.advanceTimersByTimeAsync(replayDeadline);
        await active.waitForIdle();
        expect(recoveredTurns[0]).toEqual(savedTurns[0]);
        expect(recoveredTurns[1]).toEqual(["B1", savedTurns[1]![1]]);
      }
    } finally {
      admitLaterReceipt.resolve();
      vi.useRealTimers();
    }
    expect(onError).not.toHaveBeenCalled();
    const surviving = batches.flat().filter((id) => id !== scenario.terminal);
    if (scenario.terminal) {
      expect(await queue.listFailed!()).toEqual([
        expect.objectContaining({ id: eventId(scenario.terminal), reason: "invalid-payload" }),
      ]);
    }
    expect(bodies).toEqual(replay);
    if (scenario.beforeReceipt) {
      expect(beforeLaterReceipt).toEqual(["A1\nA2"]);
    }
    if (tied && !scenario.longBackoff) {
      expect(recoveredIds).toEqual(surviving);
    }
    if (scenario.uncheckpointed || failingMember || scenario.completedOriginal) {
      expect(recoveredTurns).toEqual(savedTurns);
    }
    await completed(scenario.longBackoff ? [...surviving, "C"] : surviving);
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
