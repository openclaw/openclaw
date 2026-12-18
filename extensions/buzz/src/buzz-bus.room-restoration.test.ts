import { randomUUID } from "node:crypto";
import {
  buildChannelInboundEventContext,
  runPreparedInboundReply,
} from "openclaw/plugin-sdk/channel-inbound";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/channel-test-helpers";
import { createDeferred } from "openclaw/plugin-sdk/concurrency-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { markChannelSourceEffectsCommitted } from "openclaw/plugin-sdk/host-runtime";
import type { HistoryEntry } from "openclaw/plugin-sdk/reply-history";
import { beforeEach, expect, it, vi } from "vitest";
import { createBuzzRelayFixture, useBuzzRelayTestHarness } from "./buzz-relay.test-harness.js";
import { handleBuzzInbound } from "./inbound.js";
import { setBuzzRuntime } from "./runtime.js";
import type { ResolvedBuzzAccount } from "./types.js";

const replayGuardCalls = vi.hoisted(
  () => [] as Array<{ eventId: string; options: unknown; kind: string }>,
);

vi.mock("openclaw/plugin-sdk/persistent-dedupe", async (importOriginal) => {
  type PersistentDedupe = typeof import("openclaw/plugin-sdk/persistent-dedupe");
  type Guard = ReturnType<PersistentDedupe["createChannelReplayGuard"]>;
  const actual = await importOriginal<PersistentDedupe>();
  return {
    ...actual,
    createChannelReplayGuard: (
      params: Parameters<PersistentDedupe["createChannelReplayGuard"]>[0],
    ) => {
      const guard = actual.createChannelReplayGuard(params);
      const processGuarded = guard.processGuarded.bind(guard);
      return Object.assign(guard, {
        processGuarded: async (
          event: { id: string },
          process: () => Promise<unknown>,
          options?: Parameters<Guard["processGuarded"]>[2],
        ) => {
          const call = { eventId: event.id, options, kind: "pending" };
          replayGuardCalls.push(call);
          try {
            const result = await processGuarded(event, process, options);
            call.kind = result.kind;
            return result;
          } catch (error) {
            call.kind = "failed";
            throw error;
          }
        },
      });
    },
  };
});

type BuzzRelayFixture = Awaited<ReturnType<typeof createBuzzRelayFixture>>;
let fixture: BuzzRelayFixture;
let skipped: ReturnType<typeof seedSkippedRoom>;
const { messages, fatal, startBus } = useBuzzRelayTestHarness((relay) => {
  fixture = relay;
  skipped = seedSkippedRoom();
  return { channelIds: [skipped.roomId, fixture.roomId] };
});

beforeEach(() => {
  replayGuardCalls.length = 0;
});

function seedSkippedRoom() {
  const roomId = randomUUID();
  const createdAt = Math.floor(Date.now() / 1000);
  fixture.events.push(
    fixture.signRelay({
      kind: 39000,
      created_at: createdAt,
      content: "",
      tags: [
        ["d", roomId],
        ["name", "Skipped room"],
        ["t", "stream"],
      ],
    }),
  );
  publishBotRole(roomId, "member", createdAt);
  return { roomId, createdAt };
}

function roomRoster(
  roomId: string,
  role: "bot" | "member",
  createdAt: number,
  includeSender = true,
  ...otherMembers: string[]
) {
  return fixture.signRelay({
    kind: 39002,
    created_at: createdAt,
    content: "",
    tags: [
      ["d", roomId],
      ["p", fixture.botPublicKey, "", role],
      ...(includeSender ? [["p", fixture.senderPublicKey, "", "member"]] : []),
      ...otherMembers.map((key) => ["p", key, "", "member"]),
    ],
  });
}
function publishBotRole(...params: Parameters<typeof roomRoster>) {
  fixture.broadcast(roomRoster(...params));
}

function publishArchive(roomId: string, offset = 1) {
  const edit = { created_at: skipped.createdAt + offset, content: "" };
  fixture.broadcast(
    fixture.signRelay({
      ...edit,
      kind: 39000,
      tags: [
        ["d", roomId],
        ["archived", "true"],
      ],
    }),
  );
  fixture.broadcast(fixture.signRelay({ ...edit, kind: 9002, tags: [["h", roomId]] }));
}

function stageRestoredRoom(roomId: string, offset = 2) {
  fixture.events.push(
    fixture.signRelay({
      kind: 39000,
      created_at: skipped.createdAt + offset,
      content: "",
      tags: [["d", roomId]],
    }),
  );
}

async function restoreDirectoryRoom(
  bus: Awaited<ReturnType<typeof startBus>>,
  roomId: string,
  offset?: number,
) {
  stageRestoredRoom(roomId, offset);
  await bus.refreshDirectory();
}

function notifyBotMembership(roomId: string, kind: 44100 | 44101, createdAt: number) {
  const event = fixture.signRelay({
    kind,
    created_at: createdAt,
    content: JSON.stringify({
      type: kind === 44100 ? "member_added" : "member_removed",
      channel_id: roomId,
    }),
    tags: [
      ["p", fixture.botPublicKey],
      ["h", roomId],
    ],
  });
  fixture.broadcast(event);
  return event;
}

function roomSubscriptionIds(roomId: string) {
  return fixture.requests
    .filter(
      ({ filters }) =>
        filters.some((filter) => filter.kinds?.includes(9) && filter["#h"]?.includes(roomId)) &&
        filters.some((filter) => filter.kinds?.includes(39002)),
    )
    .map(({ id }) => id);
}

function hasSender(bus: Awaited<ReturnType<typeof startBus>>) {
  return bus.directory
    .listGroupMembers({ groupId: skipped.roomId })
    .some((member) => member.id === fixture.senderPublicKey);
}

it("delivers a running reply when another Buzz room is archived", async () => {
  const healthy = randomUUID();
  const archived = fixture.roomId;
  publishBotRole(healthy, "bot", skipped.createdAt);
  const running = createDeferred();
  const stopped = createDeferred();
  const delivered = createDeferred();
  const bus = await startBus({
    channelIds: [healthy, archived],
    onMessage: async (message, activeBus, signal) => {
      messages.push(message.text);
      if (messages.length === 2) {
        running.resolve();
      }
      if (message.channelId === archived) {
        signal.addEventListener("abort", () => stopped.resolve(), { once: true });
        await stopped.promise;
        return;
      }
      await stopped.promise;
      signal.throwIfAborted();
      await activeBus.sendText({ channelId: message.channelId, text: `reply: ${message.text}` });
      delivered.resolve();
    },
    onMessageError: delivered.reject,
  });
  const [original] = roomSubscriptionIds(healthy);
  const [retired] = roomSubscriptionIds(archived);
  expect(fixture.hasSubscription(retired!)).toBe(true);
  fixture.sendMessage("in progress", undefined, healthy);
  fixture.sendMessage("also running");
  await running.promise;
  const metadata = fixture.pauseNextRoomMetadata();
  publishArchive(archived);
  await metadata.started;
  metadata.close("rate-limited: retry after 100ms");
  await delivered.promise;
  expect(fixture.received.filter((event) => event.kind === 9)).toMatchObject([
    { content: "reply: in progress", tags: expect.arrayContaining([["h", healthy]]) },
  ]);
  expect(bus.directory.activeRoomIds()).toEqual([healthy]);
  expect(fixture.hasSubscription(original!)).toBe(true);
  expect(fixture.hasSubscription(retired!)).toBe(false);
  expect(fatal).toEqual([]);
});

it.each(["cancelled", "committed"] as const)(
  "recovers once after a %s admission and tolerates a late Bot grant",
  async (outcome) => {
    const { roomId } = fixture;
    const started = createDeferred();
    const release = createDeferred();
    const replayed = createDeferred();
    const bus = await startBus({
      since: () => skipped.createdAt,
      onMessage: async (message, _bus, _signal, assertCurrent) => {
        if (message.text === "marker") {
          replayed.resolve();
          return;
        }
        started.resolve();
        await release.promise;
        if (outcome === "cancelled") {
          assertCurrent();
        }
        messages.push(message.text);
      },
    });
    try {
      fixture.sendMessage("question", skipped.createdAt + 1);
      await started.promise;
      publishArchive(roomId);
      await bus.refreshDirectory();
      fixture.sendMessage("marker", skipped.createdAt);
      await restoreDirectoryRoom(bus, roomId);
      await replayed.promise;
    } finally {
      release.resolve();
    }
    await vi.waitFor(() => expect(messages).toEqual(["question"]));
    notifyBotMembership(roomId, 44100, skipped.createdAt + 3);
    await bus.refreshDirectory();
    expect(fatal).toEqual([]);
  },
);

it("retires an archived room while another room is still loading history", async () => {
  const other = randomUUID();
  publishBotRole(other, "bot", skipped.createdAt);
  const history = fixture.pauseNextRoomHistory();
  const started = createDeferred<AbortSignal>();
  const changed = createDeferred();
  fixture.sendMessage("retained", skipped.createdAt);
  const starting = startBus({
    channelIds: [other, fixture.roomId],
    since: () => skipped.createdAt,
    onMessage: async (_message, _bus, signal) => {
      started.resolve(signal);
    },
    onRoomDirectoryChanged: () => changed.resolve(),
  });
  await history.started;
  const signal = await started.promise;
  publishArchive(fixture.roomId);
  await changed.promise;
  const retiredBeforeEose = signal.aborted;
  history.release();
  const bus = await starting;
  expect(retiredBeforeEose).toBe(true);
  expect(bus.directory.activeRoomIds()).toEqual([other]);
  expect(fatal).toEqual([]);
});

it("restores a skipped room without replacing healthy subscriptions", async () => {
  const unavailable = vi.fn<(error: Error) => void>();
  const replies: string[] = [];
  let restoredTurnSignal: AbortSignal | undefined;
  const bus = await startBus({
    onRoomUnavailable: unavailable,
    onMessage: async (message, activeBus, signal) => {
      messages.push(message.text);
      if (message.channelId === skipped.roomId) {
        restoredTurnSignal = signal;
      }
      await activeBus.sendText({ channelId: message.channelId, text: `reply: ${message.text}` });
      replies.push(message.text);
    },
  });
  const healthySubscriptions = roomSubscriptionIds(fixture.roomId);
  expect(healthySubscriptions).toHaveLength(1);
  expect(roomSubscriptionIds(skipped.roomId)).toEqual([]);
  expect(unavailable).toHaveBeenCalledOnce();
  expect(unavailable).toHaveBeenCalledWith(
    expect.objectContaining({ message: expect.stringContaining(skipped.roomId) }),
  );
  expect(unavailable.mock.calls[0]?.[0].message).toContain("does not have the Bot role");
  fixture.sendMessage("healthy before restoration");
  await vi.waitFor(() => expect(replies).toContain("healthy before restoration"));

  fixture.sendMessage("restored short history", undefined, skipped.roomId);
  const history = fixture.pauseNextRoomHistory();
  fixture.broadcast(
    fixture.signRelay({
      kind: 40099,
      created_at: skipped.createdAt + 1,
      content: JSON.stringify({ type: "member_joined", target: fixture.botPublicKey }),
      tags: [["h", skipped.roomId]],
    }),
  );
  publishBotRole(skipped.roomId, "bot", skipped.createdAt + 1);
  const grant = notifyBotMembership(skipped.roomId, 44100, skipped.createdAt + 1);
  await vi.waitFor(() => {
    expect(fatal).toEqual([]);
    expect(roomSubscriptionIds(skipped.roomId)).toHaveLength(1);
  });
  await history.started;
  fixture.sendMessage("healthy while restoration waits");
  await vi.waitFor(() => expect(replies).toContain("healthy while restoration waits"));
  expect(roomSubscriptionIds(fixture.roomId)).toEqual(healthySubscriptions);
  history.release();
  await bus.sendText({ channelId: fixture.roomId, text: "restored history ordering barrier" });
  fixture.broadcast(grant);
  fixture.sendMessage("restored room message", undefined, skipped.roomId);
  await vi.waitFor(() => {
    expect(replies).toContain("restored short history");
    expect(replies).toContain("restored room message");
  });
  expect(fixture.received).toContainEqual(
    expect.objectContaining({
      content: "reply: restored room message",
      tags: expect.arrayContaining([["h", skipped.roomId]]),
    }),
  );
  expect(messages.toSorted()).toEqual([
    "healthy before restoration",
    "healthy while restoration waits",
    "restored room message",
    "restored short history",
  ]);
  expect(roomSubscriptionIds(skipped.roomId)).toHaveLength(1);
  expect(roomSubscriptionIds(fixture.roomId)).toEqual(healthySubscriptions);
  expect(fixture.authenticatedSessions()).toBe(1);
  expect(fatal).toEqual([]);

  publishBotRole(skipped.roomId, "member", skipped.createdAt + 2);
  await vi.waitFor(() => expect(fatal).toHaveLength(1));
  expect(restoredTurnSignal?.aborted).toBe(true);
  await expect(
    bus.sendText({ channelId: skipped.roomId, text: "retired restored-room reply" }),
  ).rejects.toThrow("no longer has the Bot role");
});

it("discards a grant query superseded by removal and accepts a later signed grant", async () => {
  const bus = await startBus();
  const healthySubscriptions = roomSubscriptionIds(fixture.roomId);
  const staleQuery = fixture.pauseNextMembershipQuery();
  publishBotRole(skipped.roomId, "bot", skipped.createdAt + 1);
  notifyBotMembership(skipped.roomId, 44100, skipped.createdAt + 1);
  await staleQuery.started;
  publishBotRole(skipped.roomId, "member", skipped.createdAt + 2);
  notifyBotMembership(skipped.roomId, 44101, skipped.createdAt + 2);
  staleQuery.release();
  await bus.sendText({ channelId: fixture.roomId, text: "removal query ordering barrier" });
  fixture.sendMessage("healthy after superseded grant");
  await vi.waitFor(() => expect(messages).toEqual(["healthy after superseded grant"]));
  expect(roomSubscriptionIds(skipped.roomId)).toEqual([]);
  expect(fatal).toEqual([]);

  publishBotRole(skipped.roomId, "bot", skipped.createdAt + 3);
  notifyBotMembership(skipped.roomId, 44100, skipped.createdAt + 3);
  await vi.waitFor(() => expect(roomSubscriptionIds(skipped.roomId)).toHaveLength(1));
  fixture.sendMessage("restored after a fresh grant", undefined, skipped.roomId);
  await vi.waitFor(() => expect(messages).toContain("restored after a fresh grant"));
  expect(roomSubscriptionIds(fixture.roomId)).toEqual(healthySubscriptions);
  expect(fixture.authenticatedSessions()).toBe(1);
  expect(fatal).toEqual([]);
});

it("retains a newer non-Bot roster and retries a stale restore without another grant", async () => {
  const bus = await startBus();
  const healthySubscriptions = roomSubscriptionIds(fixture.roomId);
  const newerDenial = roomRoster(skipped.roomId, "member", skipped.createdAt + 3, false);
  fixture.broadcast(newerDenial);
  notifyBotMembership(skipped.roomId, 44101, skipped.createdAt + 3);
  await vi.waitFor(() => expect(hasSender(bus)).toBe(false));
  expect(roomSubscriptionIds(skipped.roomId)).toEqual([]);

  fixture.events.splice(fixture.events.indexOf(newerDenial), 1);
  publishBotRole(skipped.roomId, "bot", skipped.createdAt + 2);
  const staleQuery = fixture.pauseNextMembershipQuery();
  notifyBotMembership(skipped.roomId, 44100, skipped.createdAt + 4);
  await staleQuery.started;
  staleQuery.release();
  await bus.sendText({ channelId: fixture.roomId, text: "stale denial ordering barrier" });
  fixture.sendMessage("healthy after stale Bot roster");
  await vi.waitFor(() => expect(messages).toEqual(["healthy after stale Bot roster"]));
  expect(roomSubscriptionIds(skipped.roomId)).toEqual([]);
  expect(hasSender(bus)).toBe(false);
  expect(fatal).toEqual([]);

  publishArchive(skipped.roomId);
  await bus.refreshDirectory();
  const restoredQuery = fixture.pauseNextMembershipQuery();
  await restoreDirectoryRoom(bus, skipped.roomId);
  await restoredQuery.started;
  restoredQuery.release();
  await bus.sendText({ channelId: fixture.roomId, text: "restored denial ordering barrier" });
  await bus.refreshDirectory();
  expect(roomSubscriptionIds(skipped.roomId)).toEqual([]);
  expect(hasSender(bus)).toBe(false);

  publishBotRole(skipped.roomId, "bot", skipped.createdAt + 5);
  await vi.waitFor(() => expect(roomSubscriptionIds(skipped.roomId)).toHaveLength(1));
  fixture.sendMessage("restored by newer Bot roster", undefined, skipped.roomId);
  await vi.waitFor(() => expect(messages).toContain("restored by newer Bot roster"));
  expect(roomSubscriptionIds(fixture.roomId)).toEqual(healthySubscriptions);
  expect(fatal).toEqual([]);
});

function memberChange(
  type: "member_removed" | "member_joined",
  offset: number,
  target = fixture.senderPublicKey,
) {
  fixture.broadcast(
    fixture.signRelay({
      kind: 40099,
      created_at: skipped.createdAt + offset,
      content: JSON.stringify({ type, target }),
      tags: [["h", fixture.roomId]],
    }),
  );
}

it("keeps a live removal confirmed when the matching roster arrives first", async () => {
  const { roomId, senderPublicKey } = fixture;
  const bus = await startBus();
  const query = fixture.pauseNextMembershipQuery();
  fixture.sendUnchecked(roomRoster(roomId, "bot", skipped.createdAt + 2, false));
  memberChange("member_removed", 2);
  await query.started;

  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    query.release();
    await bus.refreshDirectory();
    for (const delay of [500, 1500, 3000]) {
      await vi.advanceTimersByTimeAsync(delay);
      await bus.refreshDirectory();
    }
  } finally {
    vi.useRealTimers();
  }
  expect(fatal).toEqual([]);
  expect(bus.directory.isMember(roomId, senderPublicKey)).toBe(false);
});

async function restoreToReconciliation(bus: Awaited<ReturnType<typeof startBus>>) {
  const history = fixture.pauseNextRoomHistory();
  await restoreDirectoryRoom(bus, fixture.roomId);
  await history.started;
  const snapshot = fixture.pauseNextMembershipQuery();
  history.release();
  await snapshot.started;
  return snapshot;
}

it.each(["before", "after"] as const)(
  "honors a removal first seen in history when the sender rejoins %s restoration",
  async (rejoin) => {
    const { roomId, senderPublicKey } = fixture;
    const bus = await startBus();
    publishArchive(roomId);
    await bus.refreshDirectory();
    fixture.sendMessage("retained before removal", skipped.createdAt + 1);
    memberChange("member_removed", 2);
    if (rejoin === "before") {
      memberChange("member_joined", 3);
    }

    const snapshot = await restoreToReconciliation(bus);
    const retry = rejoin === "before" ? fixture.pauseNextMembershipQuery() : undefined;
    if (retry) {
      fixture.sendMessage("joined before roster caught up", skipped.createdAt + 4);
    }
    snapshot.release();
    await retry?.started;
    await bus.refreshDirectory();
    expect(bus.directory.isMember(roomId, senderPublicKey)).toBe(false);

    if (rejoin === "after") {
      memberChange("member_joined", 3);
    }
    expect(messages).toEqual([]);
    publishBotRole(roomId, "bot", skipped.createdAt + 3);
    retry?.release();
    await vi.waitFor(() => expect(bus.directory.isMember(roomId, senderPublicKey)).toBe(true), {
      timeout: 6000,
    });
    fixture.sendMessage("after confirmed rejoin", skipped.createdAt + 5);
    const expected = ["after confirmed rejoin"];
    if (retry) {
      expected.push("joined before roster caught up");
    }
    await vi.waitFor(() => expect(messages.toSorted()).toEqual(expected));
    expect(fatal).toEqual([]);
  },
);

function removeStoredRoster(roomId: string) {
  const index = fixture.events.findIndex(
    (row) => row.kind === 39002 && row.tags.some(([key, id]) => key === "d" && id === roomId),
  );
  expect(index).toBeGreaterThanOrEqual(0);
  fixture.events.splice(index, 1);
}

async function exhaustRosterRetries(
  bus: Awaited<ReturnType<typeof startBus>>,
  snapshot: ReturnType<BuzzRelayFixture["pauseNextMembershipQuery"]>,
  final?: "stale" | "limited" | "empty" | "live",
) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  snapshot.release();
  await bus.refreshDirectory();
  for (const [attempt, delay] of [100, 500, 1500, 3000].entries()) {
    expect(fatal).toEqual([]);
    const retry = fixture.pauseNextMembershipQuery();
    await vi.advanceTimersByTimeAsync(delay);
    await retry.started;
    if (final && (attempt < 3 || final === "limited")) {
      retry.close("rate-limited: retry after 250ms");
    } else {
      if (final === "live") {
        publishBotRole(fixture.roomId, "bot", skipped.createdAt + 3);
      }
      retry.release();
    }
    await bus.refreshDirectory();
  }
  vi.useRealTimers();
}

it.each(["delayed grant", "sender removal", "newer live roster", "stale snapshot"] as const)(
  "checks the restored roster after a %s",
  async (scenario) => {
    const { roomId, senderPublicKey } = fixture;
    const unavailable = vi.fn<(error: Error) => void>();
    const healthy = randomUUID();
    publishBotRole(healthy, "bot", skipped.createdAt);
    const delivered = createDeferred();
    const bus = await startBus({
      channelIds: [healthy, roomId],
      onRoomUnavailable: unavailable,
      onMessage: async (message) => {
        messages.push(message.text);
        delivered.resolve();
      },
    });
    publishArchive(roomId);
    await bus.refreshDirectory();
    fixture.sendMessage("held until confirmed", skipped.createdAt + 2);

    const history = fixture.pauseNextRoomHistory();
    await restoreDirectoryRoom(bus, roomId);
    await history.started;
    const restored = roomSubscriptionIds(roomId).at(-1)!;
    if (scenario === "delayed grant") {
      notifyBotMembership(roomId, 44100, skipped.createdAt + 2);
      await bus.refreshDirectory();
      expect(fatal).toEqual([]);
    }
    if (scenario === "stale snapshot") {
      fixture.events.push(roomRoster(roomId, "member", skipped.createdAt - 1));
    }
    removeStoredRoster(roomId);
    let snapshot = fixture.pauseNextMembershipQuery();
    history.release();
    await snapshot.started;
    if (scenario === "sender removal") {
      memberChange("member_removed", 3);
      await bus.refreshDirectory();
      expect(bus.directory.isMember(roomId, senderPublicKey)).toBe(false);
    }
    if (scenario === "newer live roster" || scenario === "stale snapshot") {
      if (scenario === "stale snapshot") {
        const retry = fixture.pauseNextMembershipQuery();
        snapshot.release();
        await Promise.race([retry.started, delivered.promise]);
        expect(messages).toEqual([]);
        snapshot = retry;
      }
      publishBotRole(roomId, "bot", skipped.createdAt + 3);
      removeStoredRoster(roomId);
      unavailable.mockImplementation(delivered.reject);
      snapshot.release();
      await delivered.promise;
      expect(messages).toEqual(["held until confirmed"]);
      expect(fixture.hasSubscription(restored)).toBe(true);
      expect(unavailable).not.toHaveBeenCalled();
      return;
    }
    await exhaustRosterRetries(bus, snapshot);
    expect(fatal).toEqual([]);
    expect(unavailable).toHaveBeenCalledOnce();
    expect(unavailable.mock.calls[0]?.[0].message).toContain(roomId);
    expect(bus.directory.isMember(roomId, senderPublicKey)).toBe(false);
    await bus.sendText({ channelId: healthy, text: "healthy after empty confirmations" });
    expect(fixture.hasSubscription(restored)).toBe(false);
    expect(messages).toEqual([]);

    if (scenario === "sender removal") {
      memberChange("member_joined", 4);
      fixture.sendMessage("after rejoin", skipped.createdAt + 5);
    }
    publishBotRole(roomId, "bot", skipped.createdAt + 4);
    notifyBotMembership(roomId, 44100, skipped.createdAt + 4);
    await delivered.promise;
    const expected = scenario === "sender removal" ? "after rejoin" : "held until confirmed";
    expect(messages).toEqual([expected]);
    expect(fixture.authenticatedSessions()).toBe(1);
  },
);

it.each(["stale", "limited", "empty", "live"] as const)(
  "keeps other rooms connected when the final Bot rejoin check is %s",
  async (last) => {
    const { roomId, botPublicKey } = fixture;
    const unavailable = vi.fn<(error: Error) => void>();
    const healthy = randomUUID();
    publishBotRole(healthy, "bot", skipped.createdAt);
    const bus = await startBus({ channelIds: [healthy, roomId], onRoomUnavailable: unavailable });
    publishArchive(roomId);
    await bus.refreshDirectory();
    memberChange("member_joined", 2, botPublicKey);
    fixture.sendMessage("held", skipped.createdAt + 4);
    const snapshot = await restoreToReconciliation(bus);
    if (last === "empty" || last === "live") {
      removeStoredRoster(roomId);
    }
    await exhaustRosterRetries(bus, snapshot, last);
    expect(fatal).toEqual([]);
    await bus.sendText({ channelId: healthy, text: "still online" });
    expect(fixture.authenticatedSessions()).toBe(1);
    expect(fixture.hasSubscription(roomSubscriptionIds(roomId).at(-1)!)).toBe(last === "live");
    if (last === "live") {
      expect(unavailable).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(messages).toEqual(["held"]));
    } else {
      expect(unavailable).toHaveBeenCalledOnce();
      expect(messages).toEqual([]);
    }
  },
);

it.each(["metadata", "roster", "rejoin", "removal", "subscription"] as const)(
  "honors a %s rate limit without disconnecting other rooms",
  async (step) => {
    const { roomId } = fixture;
    const healthy = randomUUID();
    publishBotRole(healthy, "bot", skipped.createdAt);
    const bus = await startBus({ channelIds: [healthy, roomId] });
    publishArchive(roomId);
    await bus.refreshDirectory();
    if (step !== "removal") {
      fixture.sendMessage("held", skipped.createdAt + 2);
    }
    const pause = {
      metadata: fixture.pauseNextRoomMetadata,
      roster: fixture.pauseNextMembershipQuery,
      rejoin: fixture.pauseNextMembershipQuery,
      removal: fixture.pauseNextMembershipQuery,
      subscription: fixture.pauseNextRoomHistory,
    }[step];
    let snapshot: ReturnType<typeof pause>;
    if (step === "rejoin" || step === "removal") {
      memberChange(step === "removal" ? "member_removed" : "member_joined", 2);
      const confirmation = await restoreToReconciliation(bus);
      snapshot = pause();
      confirmation.release();
      await snapshot.started;
      fixture.events.push(roomRoster(roomId, "bot", skipped.createdAt + 3, step !== "removal"));
    } else if (step === "roster") {
      snapshot = await restoreToReconciliation(bus);
    } else if (step === "metadata") {
      snapshot = pause();
      notifyBotMembership(roomId, 44100, skipped.createdAt + 2);
      await snapshot.started;
      stageRestoredRoom(roomId);
    } else {
      snapshot = pause();
      await restoreDirectoryRoom(bus, roomId);
      await snapshot.started;
    }
    const retry = pause();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    snapshot.close("rate-limited: retry after 750ms");
    await bus.sendText({ channelId: healthy, text: "waiting for retry" });
    expect(fatal).toEqual([]);
    await vi.advanceTimersByTimeAsync(749);
    await bus.sendText({ channelId: healthy, text: "still online" });
    expect(await Promise.race([retry.started, Promise.resolve("waiting")])).toBe("waiting");
    await vi.advanceTimersByTimeAsync(1);
    await retry.started;
    vi.useRealTimers();
    retry.release();
    if (step === "removal") {
      await bus.refreshDirectory();
      expect(bus.directory.isMember(roomId, fixture.senderPublicKey)).toBe(false);
    } else {
      await vi.waitFor(() => expect(messages).toEqual(["held"]));
    }
    expect(fixture.authenticatedSessions()).toBe(1);
  },
);

it("keeps the rejoin cutoff if another archive interrupts the history page", async () => {
  const { roomId } = fixture;
  const bus = await startBus();
  publishArchive(roomId);
  await bus.refreshDirectory();
  fixture.sendMessage("before removal", skipped.createdAt + 1);
  memberChange("member_removed", 2);
  memberChange("member_joined", 3);
  publishBotRole(roomId, "bot", skipped.createdAt + 3);
  fixture.sendMessage("after rejoin", skipped.createdAt + 4);
  const page = fixture.pauseNextHistoryPage();
  await restoreDirectoryRoom(bus, roomId);
  await page.started;
  publishArchive(roomId, 5);
  await bus.refreshDirectory();
  page.release();
  await restoreDirectoryRoom(bus, roomId, 6);
  await vi.waitFor(() => expect(messages).toContain("after rejoin"));
  await bus.refreshDirectory();
  expect(messages).toEqual(["after rejoin"]);
  expect(fatal).toEqual([]);
});

it("admits live messages from a reinstated sender while filtering old history", async () => {
  const { roomId, senderPublicKey } = fixture;
  const { createdAt } = skipped;
  const bus = await startBus();
  publishArchive(roomId);
  await bus.refreshDirectory();
  fixture.sendMessage("before removal", createdAt + 1);
  memberChange("member_removed", 2);
  publishBotRole(roomId, "bot", createdAt + 2, false);
  const snapshot = await restoreToReconciliation(bus);
  const page = fixture.pauseNextHistoryPage();
  snapshot.release();
  await page.started;
  expect(bus.directory.isMember(roomId, senderPublicKey)).toBe(false);
  publishBotRole(roomId, "bot", createdAt + 3);
  await bus.refreshDirectory();
  expect(bus.directory.isMember(roomId, senderPublicKey)).toBe(true);
  fixture.sendMessage("live", createdAt + 4);
  await bus.refreshDirectory();
  page.release();
  await bus.refreshDirectory();
  await vi.waitFor(() => expect(messages).toEqual(["live"]));
  expect(fatal).toEqual([]);
});

it("keeps the same 24-hour window through restored subscription and history replay", async () => {
  const { roomId } = fixture;
  const day = 24 * 60 * 60;
  const cutoff = skipped.createdAt + day;
  const bus = await startBus();
  publishArchive(roomId);
  await bus.refreshDirectory();
  fixture.sendMessage("expired", cutoff - 1);
  fixture.sendMessage("at cutoff", cutoff);
  const clock = vi.spyOn(Date, "now").mockReturnValue((cutoff + day) * 1000);
  const snapshot = await restoreToReconciliation(bus);
  clock.mockReturnValue((cutoff + day + 1) * 1000);
  snapshot.release();
  await vi.waitFor(() => expect(messages).toContain("at cutoff"));
  const history = fixture.requests
    .flatMap(({ filters }) => filters)
    .filter((filter) => filter.kinds?.includes(9) && filter["#h"]?.includes(roomId));
  expect(history.slice(-2).map((filter) => filter.since)).toEqual([cutoff, cutoff]);
  expect(messages).toEqual(["at cutoff"]);
  expect(fatal).toEqual([]);
});

it("keeps a restored removal when two delayed rosters disagree about the sender", async () => {
  const { roomId, senderPublicKey, relayPublicKey: peer } = fixture;
  const bus = await startBus();
  publishArchive(roomId);
  await bus.refreshDirectory();
  publishBotRole(roomId, "bot", skipped.createdAt + 1, false);
  memberChange("member_removed", 3);
  const snapshot = await restoreToReconciliation(bus);
  snapshot.release();
  await bus.refreshDirectory();

  publishBotRole(roomId, "bot", skipped.createdAt + 2, true, peer);
  await bus.refreshDirectory();
  expect(bus.directory.isMember(roomId, peer)).toBe(true);
  expect(bus.directory.isMember(roomId, senderPublicKey)).toBe(false);
});

it("replays a confirmed rejoin and stays connected when another removal outlasts retries", async () => {
  const { roomId, senderPublicKey, relayPublicKey: peer } = fixture;
  const { createdAt } = skipped;
  const incomplete = vi.fn<(error: Error) => void>();
  publishBotRole(skipped.roomId, "bot", createdAt + 1);
  const bus = await startBus({ onHistoryError: incomplete });
  publishArchive(roomId);
  await bus.refreshDirectory();
  fixture.sendMessage("before removal", createdAt + 1);
  memberChange("member_removed", 2);
  memberChange("member_joined", 3);
  publishBotRole(roomId, "bot", createdAt + 3, true, peer);
  memberChange("member_removed", 4, peer);
  fixture.sendMessage("after rejoin", createdAt + 5);

  const snapshot = await restoreToReconciliation(bus);
  expect(bus.directory.isMember(roomId, peer)).toBe(false);
  await exhaustRosterRetries(bus, snapshot);
  expect(incomplete).toHaveBeenCalledOnce();
  expect(incomplete.mock.calls[0]?.[0].message).toContain(roomId);
  await bus.sendText({ channelId: skipped.roomId, text: "healthy after retries" });
  await vi.waitFor(() => expect(messages).toEqual(["after rejoin"]));
  expect(bus.directory.isMember(roomId, senderPublicKey)).toBe(true);
  expect(bus.directory.isMember(roomId, peer)).toBe(false);
  publishBotRole(roomId, "bot", createdAt + 6);
  await bus.refreshDirectory();
  expect(bus.directory.isMember(roomId, peer)).toBe(false);
  expect(fixture.authenticatedSessions()).toBe(1);
  expect(fatal).toEqual([]);
});

it("replays the confirmed rejoin across pages and keeps messages sent during confirmation", async () => {
  const { roomId } = fixture;
  const { createdAt } = skipped;
  const bus = await startBus();
  publishArchive(roomId);
  await bus.refreshDirectory();
  fixture.sendMessage("before removal", createdAt + 1);
  memberChange("member_removed", 2);
  memberChange("member_joined", 3);
  publishBotRole(roomId, "bot", createdAt + 3);
  fixture.sendMessage("first after rejoin", createdAt + 3);
  const page = Array.from({ length: 100 }, (_, index) => `recent ${index}`);
  for (const text of page) {
    fixture.sendMessage(text, createdAt + 4);
  }

  const snapshot = await restoreToReconciliation(bus);
  fixture.sendMessage("during confirmation", createdAt + 5);
  await bus.refreshDirectory();
  snapshot.release();
  await vi.waitFor(() => expect(messages).toContain("first after rejoin"), { timeout: 8000 });
  await bus.sendText({ channelId: roomId, text: "after replay" });
  expect(messages.toSorted()).toEqual(
    [...page, "first after rejoin", "during confirmation"].toSorted(),
  );
  expect(fatal).toEqual([]);
});

it.each(["before history", "during reconciliation", "after reconciliation"] as const)(
  "keeps a pending removal denied across archive until a confirmed rejoin %s",
  async (phase) => {
    const { roomId, senderPublicKey } = fixture;
    const healthy = randomUUID();
    publishBotRole(healthy, "bot", skipped.createdAt);
    const bus = await startBus({ channelIds: [healthy, roomId] });
    const rejoin = () => {
      memberChange("member_joined", 3);
      publishBotRole(roomId, "bot", skipped.createdAt + 3);
    };
    const query = fixture.pauseNextMembershipQuery();
    memberChange("member_removed", 1);
    await query.started;
    expect(bus.directory.isMember(roomId, senderPublicKey)).toBe(false);
    publishArchive(roomId);
    await bus.refreshDirectory();
    query.release();

    const expected = ["confirmed rejoin after archive"];
    if (phase === "before history") {
      rejoin();
      const history = fixture.pauseNextRoomHistory();
      await restoreDirectoryRoom(bus, roomId);
      await history.started;
      fixture.sendUnchecked(fixture.sendMessage("live before history", skipped.createdAt + 4));
      await bus.sendText({ channelId: healthy, text: "before stored rejoin" });
      expect(bus.directory.isMember(roomId, senderPublicKey)).toBe(false);
      history.release();
      expected.push("live before history");
    } else {
      const snapshot = await restoreToReconciliation(bus);
      if (phase === "after reconciliation") {
        snapshot.release();
        await bus.refreshDirectory();
      }
      expect(bus.directory.isMember(roomId, senderPublicKey)).toBe(false);
      fixture.sendMessage("removed before rejoin", skipped.createdAt + 2);
      await bus.refreshDirectory();
      rejoin();
      snapshot.release();
    }
    await vi.waitFor(() => expect(bus.directory.isMember(roomId, senderPublicKey)).toBe(true), {
      timeout: 6000,
    });
    fixture.sendMessage("confirmed rejoin after archive", skipped.createdAt + 5);
    await vi.waitFor(() => expect(messages.toSorted()).toEqual(expected));
    await bus.sendText({ channelId: healthy, text: "healthy after rejoin" });
    expect(fixture.authenticatedSessions()).toBe(1);
    expect(fatal).toEqual([]);
  },
);

it.each(["live downgrade", "shutdown during reconciliation", "archive before EOSE"] as const)(
  "retires pending restoration on %s without late work",
  async (interruption) => {
    let turnSignal: AbortSignal | undefined;
    const bus = await startBus({
      onMessage: async (message, _bus, signal) => {
        messages.push(message.text);
        turnSignal = signal;
      },
    });
    fixture.sendMessage("retained generation");
    await vi.waitFor(() => expect(turnSignal).toBeDefined());
    fixture.sendMessage("pending restored history", undefined, skipped.roomId);
    const history = fixture.pauseNextRoomHistory();
    publishBotRole(skipped.roomId, "bot", skipped.createdAt + 1);
    notifyBotMembership(skipped.roomId, 44100, skipped.createdAt + 1);
    await history.started;

    if (interruption === "archive before EOSE") {
      const [subscription] = roomSubscriptionIds(skipped.roomId);
      publishArchive(skipped.roomId);
      await bus.refreshDirectory();
      expect(fixture.hasSubscription(subscription!)).toBe(true);
      history.release();
      await bus.sendText({ channelId: fixture.roomId, text: "after archive" });
      await bus.refreshDirectory();
      expect(fixture.hasSubscription(subscription!)).toBe(false);
      expect(turnSignal?.aborted).toBe(false);
      expect(messages).toEqual(["retained generation"]);
      expect(fatal).toEqual([]);
      return;
    }

    let reconciliation: ReturnType<BuzzRelayFixture["pauseNextMembershipQuery"]> | undefined;
    if (interruption === "shutdown during reconciliation") {
      fixture.broadcast(roomRoster(skipped.roomId, "bot", skipped.createdAt + 2, false));
      reconciliation = fixture.pauseNextMembershipQuery();
      history.release();
      await reconciliation.started;
      expect(hasSender(bus)).toBe(true);
    } else {
      fixture.sendUnchecked(roomRoster(skipped.roomId, "member", skipped.createdAt + 2, false));
      await vi.waitFor(() => expect(fatal).toHaveLength(1));
      expect(turnSignal?.aborted).toBe(true);
      await expect(
        bus.sendText({ channelId: skipped.roomId, text: "pre-EOSE retired reply" }),
      ).rejects.toThrow("no longer has the Bot role");
    }

    const membersAtStop = bus.directory.listGroupMembers({ groupId: skipped.roomId });
    const requestsAtStop = fixture.requests.length;
    const stopping = bus.close();
    history.release();
    reconciliation?.release();
    await stopping;
    expect(turnSignal?.aborted).toBe(true);
    expect(messages).toEqual(["retained generation"]);
    expect(fixture.requests).toHaveLength(requestsAtStop);
    expect(bus.directory.listGroupMembers({ groupId: skipped.roomId })).toEqual(membersAtStop);
    expect(fatal).toHaveLength(interruption === "live downgrade" ? 1 : 0);
    await expect(
      bus.sendText({ channelId: skipped.roomId, text: "closed restoration reply" }),
    ).rejects.toThrow(
      interruption === "live downgrade" ? "no longer has the Bot role" : "Buzz bus closed",
    );
  },
);

it.each(["closed", "missing EOSE", "archived without EOSE"] as const)(
  "fails the account when restored room history is %s",
  async (failure) => {
    const bus = await startBus();
    if (failure !== "closed") {
      await bus.sendText({ channelId: fixture.roomId, text: "restoration startup barrier" });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    }
    const history = fixture.pauseNextRoomHistory();
    publishBotRole(skipped.roomId, "bot", skipped.createdAt + 1);
    notifyBotMembership(skipped.roomId, 44100, skipped.createdAt + 1);
    await history.started;
    if (failure === "closed") {
      history.close("fixture room history failed");
      await vi.waitFor(() => expect(fatal).toHaveLength(1), { timeout: 11000 });
      expect(fatal[0]?.message).toContain("closed");
    } else {
      if (failure === "archived without EOSE") {
        publishArchive(skipped.roomId);
        await bus.refreshDirectory();
        expect(bus.directory.activeRoomIds()).toEqual([fixture.roomId]);
        await restoreDirectoryRoom(bus, skipped.roomId);
        await bus.sendText({ channelId: fixture.roomId, text: "healthy during restore" });
        await bus.refreshDirectory();
        expect(roomSubscriptionIds(skipped.roomId)).toHaveLength(1);
      }
      expect(fatal).toEqual([]);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(fatal).toHaveLength(1);
      expect(fatal[0]?.message).toBe(
        `Timed out loading Buzz room membership changes for ${skipped.roomId}`,
      );
    }
    await expect(
      bus.sendText({ channelId: fixture.roomId, text: "failed generation reply" }),
    ).rejects.toThrow(fatal[0]);
  },
  15000,
);

it("fails startup when the bot is only a member in every active configured room", async () => {
  const initial = fixture.events.find((event) => event.kind === 39002)!;
  publishBotRole(fixture.roomId, "member", initial.created_at + 1);
  await expect(startBus({ channelIds: [fixture.roomId] })).rejects.toThrow("Bot role");
  expect(roomSubscriptionIds(fixture.roomId)).toEqual([]);
});

it("keeps a failed turn's replay claim only after its source committed", async () => {
  const { roomId } = fixture;
  const started = createDeferred();
  const release = createDeferred();
  const bus = await startBus({
    since: () => skipped.createdAt,
    onMessage: async (message, _bus, _signal, assertCurrent) => {
      started.resolve();
      await release.promise;
      assertCurrent();
      messages.push(message.text);
    },
  });
  const question = fixture.sendMessage("question", skipped.createdAt + 1);
  await started.promise;
  publishArchive(roomId);
  await bus.refreshDirectory();
  replayGuardCalls.length = 0;
  try {
    // The replay arrives while the archived turn still holds the event claim.
    await restoreDirectoryRoom(bus, roomId);
    await vi.waitFor(() =>
      expect(replayGuardCalls.map((call) => call.eventId)).toEqual([question.id]),
    );
  } finally {
    release.resolve();
  }
  await vi.waitFor(() => expect(messages).toEqual(["question"]));
  expect(replayGuardCalls.map((call) => [call.eventId, call.kind])).toEqual([
    [question.id, "inflight"],
    [question.id, "processed"],
  ]);
  expect(replayGuardCalls.map((call) => call.options)).toEqual([
    { onError: expect.any(Function) },
    { onError: expect.any(Function) },
  ]);
  expect(fatal).toEqual([]);
});

type InboundTurnPlan = Parameters<
  ReturnType<typeof createPluginRuntimeMock>["channel"]["inbound"]["dispatch"]
>[0];
type InboundTurnResult = {
  queuedFinal: boolean;
  counts: { tool: number; block: number; final: number };
};

// The extension test project cannot run the host reply dispatcher, so a turn is
// a mocked dispatch behind the real Buzz inbound handler.
async function startRestoredTurnBus(turns: (plan: InboundTurnPlan) => Promise<InboundTurnResult>) {
  const runtime = createPluginRuntimeMock();
  setBuzzRuntime(runtime);
  const recordInboundSession = vi.fn(async () => undefined);
  vi.mocked(runtime.channel.inbound.dispatch).mockImplementation(async (plan) =>
    runPreparedInboundReply({
      ...plan,
      routeSessionKey: plan.route.sessionKey,
      storePath: "/unused/buzz-restored-turn",
      recordInboundSession,
      runDispatch: async () => await turns(plan),
    }),
  );
  const account: ResolvedBuzzAccount = {
    accountId: "default",
    name: "OpenClaw",
    enabled: true,
    configured: true,
    relayUrl: fixture.relayUrl,
    privateKey: fixture.botPrivateKey,
    authTag: "",
    publicKey: fixture.botPublicKey,
    config: { groupPolicy: "open", groups: { [fixture.roomId]: { requireMention: false } } },
  };
  const historyMap = new Map<string, HistoryEntry[]>();
  return startBus({
    since: () => skipped.createdAt,
    onMessage: (message, bus, signal, assertCurrent) =>
      handleBuzzInbound({
        account,
        cfg: {} satisfies OpenClawConfig,
        bus,
        message,
        signal,
        assertCurrent,
        historyMap,
        buildContext: buildChannelInboundEventContext,
      }),
  });
}

function botReplies() {
  return fixture.received
    .filter((event) => event.pubkey === fixture.botPublicKey && event.kind === 9)
    .map((event) => event.content);
}

async function restoreAfterReplayWindow(bus: Awaited<ReturnType<typeof startBus>>) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + 21 * 60_000);
  await restoreDirectoryRoom(bus, fixture.roomId);
}

it("answers a question once when archiving interrupts its reply before publication", async () => {
  const { roomId } = fixture;
  const replyQueued = createDeferred();
  const turnSettled = createDeferred();
  let turn = 0;
  const turns = vi.fn(async (plan: InboundTurnPlan): Promise<InboundTurnResult> => {
    turn += 1;
    if (turn === 1) {
      // The final reply waits in the dispatcher. No tool ran and nothing was published.
      replyQueued.resolve();
      await turnSettled.promise;
      return { queuedFinal: true, counts: { tool: 0, block: 0, final: 1 } };
    }
    await plan.delivery.deliver({ text: "answer" }, { kind: "final" });
    return { queuedFinal: true, counts: { tool: 0, block: 0, final: 1 } };
  });
  const bus = await startRestoredTurnBus((plan) => turns(plan));
  const question = fixture.sendMessage("question", skipped.createdAt + 1);
  await replyQueued.promise;
  publishArchive(roomId);
  await bus.refreshDirectory();
  turnSettled.resolve();
  await vi.waitFor(() =>
    expect(replayGuardCalls.map((call) => [call.eventId, call.kind])).toEqual([
      [question.id, "failed"],
    ]),
  );

  await restoreDirectoryRoom(bus, fixture.roomId);
  await vi.waitFor(() =>
    expect(replayGuardCalls.map((call) => call.kind)).toEqual(["failed", "processed"]),
  );
  expect(turns).toHaveBeenCalledTimes(2);
  expect(botReplies()).toEqual(["answer"]);
  expect(fatal).toEqual([]);
});

it("does not replay a turn whose tool ran before an unrelated error during archive", async () => {
  const { roomId } = fixture;
  const toolStarted = createDeferred();
  const turnSettled = createDeferred();
  const turns = vi.fn(async (_plan: InboundTurnPlan): Promise<InboundTurnResult> => {
    toolStarted.resolve();
    await turnSettled.promise;
    // The host dispatcher marks the source once a tool has run. The turn then
    // unwinds with its own error instead of the room's abort reason.
    markChannelSourceEffectsCommitted();
    throw new Error("resolver failed");
  });
  const bus = await startRestoredTurnBus((plan) => turns(plan));
  const question = fixture.sendMessage("question", skipped.createdAt + 1);
  await toolStarted.promise;
  publishArchive(roomId);
  await bus.refreshDirectory();
  turnSettled.resolve();
  await vi.waitFor(() =>
    expect(replayGuardCalls.map((call) => [call.eventId, call.kind])).toEqual([
      [question.id, "failed"],
    ]),
  );

  await restoreAfterReplayWindow(bus);
  await vi.waitFor(() =>
    expect(replayGuardCalls.map((call) => call.kind)).toEqual(["failed", "duplicate"]),
  );
  expect(turns).toHaveBeenCalledOnce();
  expect(botReplies()).toEqual([]);
  expect(fatal).toEqual([]);
});
