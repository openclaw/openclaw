import fs from "node:fs";
import path from "node:path";
import type { GroupMetadata } from "baileys";
import * as sqliteRuntimeTesting from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  EXPECTED_WHATSAPP_GROUP_METADATA_CACHE_MAX_ENTRIES,
  nextMessageId,
  inboundMessage,
  groupMetadata,
  createBaileysCacheSupport,
  startInboxMonitorWithBaileysCache,
  expectCachedGroupMetadata,
  installStreamsInboundMessageHooks,
} from "./monitor-inbox.streams-inbound-messages.test-support.js";
import {
  buildNotifyMessageUpsert,
  getSock,
  settleInboundWork,
  startInboxMonitor,
  waitForInboundWorkDrained,
  waitForMessageCalls,
  type InboxMonitorOptions,
  type InboxOnMessage,
} from "./monitor-inbox.test-harness.js";
import { getWhatsAppRuntime } from "./runtime.js";

describe("web monitor inbox metadata cache", () => {
  installStreamsInboundMessageHooks();

  function emitText(sock: ReturnType<typeof getSock>, id: string, group = true, text = "ping") {
    const upsert = buildNotifyMessageUpsert({
      id,
      remoteJid: group ? "123@g.us" : "999@s.whatsapp.net",
      text,
      participant: group ? "444@s.whatsapp.net" : undefined,
      timestamp: 1_700_000_000,
      pushName: group ? undefined : "Tester",
    });
    sock.ev.emit("messages.upsert", upsert);
  }

  function expectGroupSend(text: string, mentions?: string[], call = 1) {
    expect(getSock().sendMessage).toHaveBeenNthCalledWith(
      call,
      "123@g.us",
      mentions ? { text, mentions } : { text },
      expect.objectContaining({ messageId: expect.any(String) }),
    );
  }

  const phoneGroup = (subject: string) =>
    groupMetadata({ subject, participants: ["15551234567@s.whatsapp.net"] });
  const expectCacheMiss = (cache: ReturnType<typeof createBaileysCacheSupport>) =>
    expect(cache.socketOptions.cachedGroupMetadata("123@g.us")).resolves.toBeUndefined();

  it("group metadata cache omits group context when no group facts exist", async () => {
    const sock = getSock();
    sock.groupFetchAllParticipating.mockRejectedValueOnce(new Error("no groups"));
    const onMessage = vi.fn(async () => {});
    const { listener } = await startInboxMonitor(onMessage as InboxOnMessage);
    sock.groupMetadata.mockRejectedValueOnce(new Error("group metadata unavailable"));

    try {
      emitText(sock, nextMessageId("group-no-facts"));
      await waitForInboundWorkDrained();

      expect(onMessage).toHaveBeenCalledTimes(1);
      const inbound = inboundMessage(onMessage);
      expect(inbound.admission?.conversation.kind).toBe("group");
      expect(inbound.group).toBeUndefined();
    } finally {
      await listener.close();
    }
  });

  it("bounds hydrated group metadata and serves reconnects after live fetch failures", async () => {
    const groupMetadataCache: NonNullable<InboxMonitorOptions["groupMetadataCache"]> = new Map();
    const onMessage = vi.fn(async (_msg: Parameters<InboxOnMessage>[0]) => {});

    const firstSock = getSock();
    firstSock.groupFetchAllParticipating.mockResolvedValueOnce({
      ...Object.fromEntries(
        Array.from(
          { length: EXPECTED_WHATSAPP_GROUP_METADATA_CACHE_MAX_ENTRIES + 1 },
          (_, index) => {
            const id = `${1000 + index}@g.us`;
            return [id, { id, subject: "Hydrated group", owner: undefined, participants: [] }];
          },
        ),
      ),
      "123@g.us": groupMetadata({
        subject: "Recovered Group",
        participants: ["444@s.whatsapp.net"],
      }),
    });
    const first = await startInboxMonitor(onMessage as InboxOnMessage, { groupMetadataCache });
    await vi.waitFor(() =>
      expect(groupMetadataCache.get("123@g.us")?.subject).toBe("Recovered Group"),
    );
    expect(groupMetadataCache.size).toBe(EXPECTED_WHATSAPP_GROUP_METADATA_CACHE_MAX_ENTRIES);
    expect(groupMetadataCache.has("1000@g.us")).toBe(false);
    expect(
      (groupMetadataCache.get("123@g.us") as Record<string, unknown>)?.participants,
    ).toBeUndefined();
    await first.listener.close();

    const second = await startInboxMonitor(onMessage as InboxOnMessage, { groupMetadataCache });
    second.sock.groupMetadata.mockRejectedValueOnce(new Error("408 timed out"));
    emitText(second.sock, nextMessageId("group-reconnect-cache"));

    await waitForMessageCalls(onMessage, 1);
    const inbound = inboundMessage(onMessage);
    expect(inbound.payload.body).toBe("ping");
    expect(inbound.admission?.conversation.id).toBe("123@g.us");
    expect(inbound.group?.subject).toBe("Recovered Group");
    expect(inbound.platform.senderE164).toBe("+444");
    expect(inbound.admission?.conversation.kind).toBe("group");
    expect(inbound.group?.participants).toBeUndefined();

    await second.listener.close();
  });

  it("group metadata cache refreshes provider snapshots that omit participant identities", async () => {
    const sock = getSock();
    sock.groupFetchAllParticipating.mockResolvedValueOnce({
      "123@g.us": groupMetadata({ subject: "Incomplete Group", participants: [] }),
    });
    sock.groupMetadata.mockResolvedValueOnce(phoneGroup("Complete Group"));

    const { listener, baileysCache } = await startInboxMonitorWithBaileysCache();
    try {
      await vi.waitFor(() => {
        expect(baileysCache.baileysGroupMetaCache.get("123@g.us")?.value.participants).toEqual([]);
      });

      await listener.sendMessage("123@g.us", "recovered @15551234567");

      expect(sock.groupMetadata).toHaveBeenCalledOnce();
      expectGroupSend("recovered @15551234567", ["15551234567@s.whatsapp.net"]);
      await expectCachedGroupMetadata(baileysCache, {
        id: "123@g.us",
        subject: "Complete Group",
        participants: [{ id: "15551234567@s.whatsapp.net" }],
      });
    } finally {
      await listener.close();
    }
  });
  it("group metadata cache never extends hydrated participant identities beyond their provider expiry", async () => {
    const elapsedClock = vi.spyOn(performance, "now").mockReturnValue(0);
    const sock = getSock();
    sock.groupFetchAllParticipating.mockResolvedValueOnce({
      "123@g.us": phoneGroup("Expiring Group"),
    });
    sock.groupMetadata.mockRejectedValue(new Error("408 timed out"));

    const { listener, baileysCache } = await startInboxMonitorWithBaileysCache();
    try {
      await vi.waitFor(() => {
        expect(baileysCache.baileysGroupMetaCache.get("123@g.us")?.expiresAt).toBe(300_000);
      });

      elapsedClock.mockReturnValue(299_000);
      await listener.sendMessage("123@g.us", "fresh @15551234567");

      elapsedClock.mockReturnValue(300_001);
      await listener.sendMessage("123@g.us", "expired @15551234567");

      expectGroupSend("fresh @15551234567", ["15551234567@s.whatsapp.net"]);
      expectGroupSend("expired @15551234567", undefined, 2);
      expect(sock.groupMetadata).toHaveBeenCalledTimes(1);
      expect(baileysCache.baileysGroupMetaCache.has("123@g.us")).toBe(false);
    } finally {
      elapsedClock.mockRestore();
      await listener.close();
    }
  });

  it("group metadata cache drops hydrated local participants when membership changes", async () => {
    const sock = getSock();
    sock.groupFetchAllParticipating.mockResolvedValueOnce({
      "123@g.us": phoneGroup("Changing Group"),
    });
    const { listener, baileysCache } = await startInboxMonitorWithBaileysCache();
    try {
      await vi.waitFor(() => expect(baileysCache.baileysGroupMetaCache.has("123@g.us")).toBe(true));
      await listener.sendMessage("123@g.us", "before @15551234567");
      sock.groupMetadata.mockRejectedValue(new Error("408 timed out"));

      sock.ev.emit("group-participants.update", { id: "123@g.us" });
      await listener.sendMessage("123@g.us", "after @15551234567");

      expectGroupSend("before @15551234567", ["15551234567@s.whatsapp.net"]);
      expectGroupSend("after @15551234567", undefined, 2);
      expect(sock.groupMetadata).toHaveBeenCalledTimes(1);
      expect(baileysCache.baileysGroupMetaCache.has("123@g.us")).toBe(false);
    } finally {
      await listener.close();
    }
  });

  it.each(["lookup", "identity mapping"])(
    "does not republish sender-key recipients invalidated during %s",
    async (stage) => {
      const sock = getSock();
      const entered = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const former = groupMetadata({
        subject: "Former Group",
        participants: ["277038292303944@lid"],
      });
      sock.groupMetadata.mockImplementationOnce(async () => {
        if (stage === "lookup") {
          entered.resolve();
          await resume.promise;
        }
        return former;
      });
      sock.signalRepository.lidMapping.getPNForLID.mockImplementationOnce(async () => {
        if (stage === "identity mapping") {
          entered.resolve();
          await resume.promise;
        }
        return "15551234567@s.whatsapp.net";
      });
      const { listener, baileysCache } = await startInboxMonitorWithBaileysCache();
      try {
        const sending = listener.sendMessage("123@g.us", "hello @15551234567");
        await entered.promise;
        sock.ev.emit("group-participants.update", { id: "123@g.us" });
        resume.resolve();
        await sending;
        await expectCacheMiss(baileysCache);
      } finally {
        resume.resolve();
        await listener.close();
      }
    },
  );

  it("does not republish sender-key recipients from invalidated startup hydration", async () => {
    const sock = getSock();
    const hydration = Promise.withResolvers<Record<string, GroupMetadata>>();
    sock.groupFetchAllParticipating.mockReturnValueOnce(hydration.promise);
    const { listener, baileysCache } = await startInboxMonitorWithBaileysCache();
    try {
      sock.ev.emit("group-participants.update", { id: "123@g.us" });
      hydration.resolve({
        "123@g.us": groupMetadata({ subject: "Former Group" }),
      });
      await settleInboundWork();
      await expectCacheMiss(baileysCache);
    } finally {
      await listener.close();
    }
  });

  it("group metadata cache never republishes a live fetch after its owner closes", async () => {
    const groupMetadataCache: NonNullable<InboxMonitorOptions["groupMetadataCache"]> = new Map();
    const sock = getSock();
    const metadata = Promise.withResolvers<GroupMetadata>();
    sock.groupMetadata.mockReturnValueOnce(metadata.promise);

    const { listener, baileysCache } = await startInboxMonitorWithBaileysCache({
      groupMetadataCache,
    });
    const sending = listener.sendMessage("123@g.us", "closed @15551234567").catch(() => undefined);
    await vi.waitFor(() => expect(sock.groupMetadata).toHaveBeenCalledOnce());

    await listener.close();
    metadata.resolve(phoneGroup("Closed Group"));
    await sending;

    expect(groupMetadataCache.has("123@g.us")).toBe(false);
    await expectCacheMiss(baileysCache);
  });

  it("group metadata cache invalidates partial group and participant updates", async () => {
    const groupMetadataCache: NonNullable<InboxMonitorOptions["groupMetadataCache"]> = new Map();
    const { listener, sock, baileysCache } = await startInboxMonitorWithBaileysCache({
      groupMetadataCache,
    });
    sock.ev.emit("groups.update", [
      groupMetadata({
        subject: "Fresh Group",
      }),
    ]);
    await expectCachedGroupMetadata(baileysCache, {
      id: "123@g.us",
      subject: "Fresh Group",
      participants: [{ id: "555@s.whatsapp.net" }],
    });
    expect(groupMetadataCache.has("123@g.us")).toBe(true);

    sock.ev.emit("groups.update", [{ id: "123@g.us" }]);
    expect(groupMetadataCache.has("123@g.us")).toBe(false);
    await expect(
      baileysCache.socketOptions.cachedGroupMetadata("123@g.us"),
    ).resolves.toBeUndefined();
    sock.ev.emit("groups.update", [
      groupMetadata({
        subject: "Fresh Again",
      }),
    ]);
    expect(groupMetadataCache.has("123@g.us")).toBe(true);
    sock.ev.emit("group-participants.update", { id: "123@g.us" });
    expect(groupMetadataCache.has("123@g.us")).toBe(false);
    await expect(
      baileysCache.socketOptions.cachedGroupMetadata("123@g.us"),
    ).resolves.toBeUndefined();

    await listener.close();
  });

  it("group metadata cache expires Baileys retry and metadata entries", async () => {
    const elapsedClock = vi.spyOn(performance, "now").mockReturnValue(0);
    const wallClock = vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
    const baileysCache = createBaileysCacheSupport();
    const onMessage = vi.fn(async (_msg: Parameters<InboxOnMessage>[0]) => {});
    const { listener, sock } = await startInboxMonitor(onMessage as InboxOnMessage, {
      recentMessageKeys: baileysCache.recentMessageKeys,
      baileysGroupMetaCache: baileysCache.baileysGroupMetaCache,
    });
    const peerMessageId = nextMessageId("baileys-peer");
    const messageId = nextMessageId("baileys-expiry");
    const peerKey = { id: peerMessageId, remoteJid: "999@s.whatsapp.net" };
    const key = { id: messageId, remoteJid: "999@s.whatsapp.net" };
    try {
      emitText(sock, peerMessageId, false, "someone else wrote this");
      sock.ev.emit("groups.update", [groupMetadata({ subject: "Expiring Group" })]);
      await waitForMessageCalls(onMessage, 1);
      const ownUpsert = buildNotifyMessageUpsert({
        id: messageId,
        remoteJid: "999@s.whatsapp.net",
        text: "retry me",
        timestamp: 1_700_000_000,
      });
      sock.ev.emit("messages.upsert", {
        ...ownUpsert,
        messages: ownUpsert.messages.map((msg) => ({ ...msg, key: { ...msg.key, fromMe: true } })),
      });
      await waitForInboundWorkDrained();

      // Retry receipts resend only this account's own messages, never another sender's.
      await expect(baileysCache.socketOptions.getMessage(peerKey)).resolves.toBeUndefined();
      await expect(baileysCache.socketOptions.getMessage(key)).resolves.toEqual({
        conversation: "retry me",
      });
      await expectCachedGroupMetadata(baileysCache, {
        id: "123@g.us",
        subject: "Expiring Group",
        participants: [{ id: "555@s.whatsapp.net" }],
      });

      wallClock.mockReturnValue(1_700_000_000_000 - 600_000);
      elapsedClock.mockReturnValue(5 * 60 * 1000 + 1);
      await expectCacheMiss(baileysCache);

      elapsedClock.mockReturnValue(10 * 60 * 1000 + 1);
      await expect(baileysCache.socketOptions.getMessage(key)).resolves.toBeUndefined();
    } finally {
      elapsedClock.mockRestore();
      wallClock.mockRestore();
      await listener.close();
    }
  });

  it("group metadata cache detaches Baileys listeners on close", async () => {
    const baileysCache = createBaileysCacheSupport();
    const { listener, sock } = await startInboxMonitor(vi.fn(async () => {}) as InboxOnMessage, {
      recentMessageKeys: baileysCache.recentMessageKeys,
      baileysGroupMetaCache: baileysCache.baileysGroupMetaCache,
    });

    const events = ["groups.upsert", "groups.update", "group-participants.update"];
    expect(events.map((event) => sock.ev.listenerCount(event))).toEqual([1, 1, 1]);

    await listener.close();

    expect(events.map((event) => sock.ev.listenerCount(event))).toEqual([0, 0, 0]);
  });

  it("group metadata cache does not block inbound listeners during hydration", async () => {
    const sock = getSock();
    const hydration = Promise.withResolvers<Record<string, never>>();
    sock.groupFetchAllParticipating.mockReturnValueOnce(hydration.promise);
    const onMessage = vi.fn(async () => {});

    const { listener } = await startInboxMonitor(onMessage as InboxOnMessage);
    emitText(sock, nextMessageId("pending-hydration"), false);
    await waitForMessageCalls(onMessage, 1);

    hydration.resolve({});
    await listener.close();
  });
});

describe("web monitor inbox state lifecycle", () => {
  installStreamsInboundMessageHooks();

  const observations: {
    root: string;
    databasePath: string;
    closedDatabasePaths: string[];
    databaseCreated: boolean;
    listenerClosed: boolean;
    deliberateFailure: boolean;
    removals: { databaseClosed: boolean; rootAbsent: boolean }[];
  }[] = [];
  const closeDatabase = sqliteRuntimeTesting.closeOpenClawStateDatabaseByPathAsync;
  const remove = fs.rmSync;
  let restoreObservers: () => void;

  beforeAll(() => {
    // Record this path's fulfilled close; seeing only the call would miss a
    // teardown that removes the root without awaiting its database resources.
    const closeObserver = vi
      .spyOn(sqliteRuntimeTesting, "closeOpenClawStateDatabaseByPathAsync")
      .mockImplementation(async (...args) => {
        const result = await closeDatabase(...args);
        const [databasePath] = args;
        observations
          .find((observation) => observation.databasePath === databasePath)
          ?.closedDatabasePaths.push(databasePath);
        return result;
      });
    const removalObserver = vi.spyOn(fs, "rmSync").mockImplementation((target, options) => {
      const observation = observations.find(({ root }) => root === target);
      const databaseClosed = observation
        ? observation.closedDatabasePaths.includes(observation.databasePath)
        : false;
      remove(target, options);
      observation?.removals.push({ databaseClosed, rootAbsent: !fs.existsSync(observation.root) });
    });
    restoreObservers = () => {
      closeObserver.mockRestore();
      removalObserver.mockRestore();
    };
  });

  async function receiveMessage(fail: boolean) {
    const root = getWhatsAppRuntime().state.resolveStateDir();
    const observation = {
      root,
      databasePath: path.join(root, "state", "openclaw.sqlite"),
      closedDatabasePaths: [] as string[],
      databaseCreated: false,
      listenerClosed: false,
      deliberateFailure: false,
      removals: [] as { databaseClosed: boolean; rootAbsent: boolean }[],
    };
    observations.push(observation);
    const onMessage = vi.fn(async () => {});
    const { listener, sock } = await startInboxMonitor(onMessage as InboxOnMessage);
    try {
      sock.ev.emit(
        "messages.upsert",
        buildNotifyMessageUpsert({
          id: nextMessageId("state-lifecycle"),
          remoteJid: "999@s.whatsapp.net",
          text: "ping",
          timestamp: 1_700_000_000,
        }),
      );
      await waitForMessageCalls(onMessage, 1);
      observation.databaseCreated = fs.existsSync(observation.databasePath);
    } finally {
      await listener.close();
      observation.listenerClosed = true;
    }
    if (fail) {
      observation.deliberateFailure = true;
      throw new Error("deliberate inbox test body failure");
    }
  }

  it("receives a message before successful test teardown", () => receiveMessage(false));
  it.fails("receives a message before failed test teardown", () => receiveMessage(true));

  afterAll(async () => {
    try {
      // Vitest applies it.fails after teardown. Assert here so a cleanup error
      // cannot satisfy the expected body failure or hide a missed interception.
      await settleInboundWork();
      expect(observations).toHaveLength(2);
      expect(new Set(observations.map(({ root }) => root)).size).toBe(2);
      expect(observations.map(({ deliberateFailure }) => deliberateFailure)).toEqual([false, true]);
      for (const observation of observations) {
        expect(observation.databaseCreated).toBe(true);
        expect(observation.listenerClosed).toBe(true);
        expect(observation.removals).toEqual([{ databaseClosed: true, rootAbsent: true }]);
        expect(observation.closedDatabasePaths).toEqual([observation.databasePath]);
        expect(fs.existsSync(observation.root)).toBe(false);
      }
    } finally {
      restoreObservers();
      // Keep negative-control runs bounded without changing the teardown verdict.
      for (const { root, databasePath } of observations) {
        await closeDatabase(databasePath);
        remove(root, { recursive: true, force: true });
      }
    }
  });
});
