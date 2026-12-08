import { proto, WAMessageStubType } from "baileys";
import { observeChannelIngressQueueWrite } from "openclaw/plugin-sdk/channel-ingress-test-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { setLoggerOverride } from "openclaw/plugin-sdk/runtime-env";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { registerWhatsAppApprovalReactionTarget } from "./approval-reactions.js";
import {
  createWhatsAppDurableInboundQueue,
  createWhatsAppDurableInboundMessageId,
  type WhatsAppDurableInboundQueue,
} from "./inbound/durable-receive.js";
import { resolveWhatsAppIngressLifecycle } from "./inbound/ingress-lifecycle.js";
import type { WebInboundMessage } from "./inbound/types.js";
import {
  nextMessageId,
  inboundMessage,
  installStreamsInboundMessageHooks,
} from "./monitor-inbox.streams-inbound-messages.test-support.js";
import {
  buildNotifyMessageUpsert,
  DEFAULT_ACCOUNT_ID,
  mockLoadConfig,
  resetWebInboundDedupeForTests,
  settleInboundWork,
  startInboxMonitor,
  upsertPairingRequestMock,
  waitForMessageCalls,
  waitForInboundWorkDrained,
  type InboxOnMessage,
} from "./monitor-inbox.test-harness.js";

const reactionStores = await vi.hoisted(async () =>
  (await import("./approval-reactions.test-support.js")).createWhatsAppReactionStores(),
);
// mock-isolation: Preserve real exports while collecting only this suite's reaction stores.
vi.mock("openclaw/plugin-sdk/approval-reaction-runtime", reactionStores.mockRuntime);

const approvalResolver = vi.hoisted(() => vi.fn());
const inboundLogRecords = vi.hoisted(() => vi.fn());
vi.mock("openclaw/plugin-sdk/logging-core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/logging-core")>();
  return {
    ...actual,
    getChildLogger: (...args: Parameters<typeof actual.getChildLogger>) => {
      const logger = actual.getChildLogger(...args);
      logger.attachTransport({ format: () => "", write: inboundLogRecords });
      return logger;
    },
  };
});
vi.mock("openclaw/plugin-sdk/approval-gateway-runtime", () => ({
  resolveApprovalOverGateway: approvalResolver,
}));

async function withRetryClock(run: () => Promise<void>) {
  // Drain milestones use real setImmediate; only retry clocks and timers advance virtually.
  vi.useFakeTimers({
    toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
  });
  try {
    await run();
  } finally {
    vi.useRealTimers();
  }
}

function observeRetryRelease(queue: WhatsAppDurableInboundQueue) {
  const persisted = createDeferred<boolean>();
  const release = queue.release.bind(queue);
  const spy = vi.spyOn(queue, "release").mockImplementation(async (claim, options) => {
    const committed = await release(claim, options);
    if (options?.lastError !== undefined) {
      persisted.resolve(committed);
    }
    return committed;
  });
  return { persisted: persisted.promise, restore: () => spy.mockRestore() };
}

async function waitForPersistedRetry(
  queue: WhatsAppDurableInboundQueue,
  persisted: Promise<boolean>,
  lastError: string,
) {
  expect(await persisted).toBe(true);
  await waitForInboundWorkDrained();
  const pending = await queue.listPending({ limit: "all" });
  expect(pending).toHaveLength(1);
  expect(pending[0]).toMatchObject({
    attempts: 1,
    lastAttemptAt: Date.now(),
    lastError: expect.stringContaining(lastError),
  });
}

function requireLifecycle(message: WebInboundMessage) {
  const lifecycle = resolveWhatsAppIngressLifecycle(message);
  if (!lifecycle) {
    throw new Error("expected durable ingress lifecycle");
  }
  return lifecycle;
}

function dmUpsert(id: string, text = "ping", timestamp = 1_700_000_000, withName = true) {
  return buildNotifyMessageUpsert({
    id,
    remoteJid: "999@s.whatsapp.net",
    text,
    timestamp,
    pushName: withName ? "Tester" : undefined,
  });
}

function expectRead(sock: Awaited<ReturnType<typeof startInboxMonitor>>["sock"], id: string) {
  expect(sock.readMessages).toHaveBeenCalledWith([
    { remoteJid: "999@s.whatsapp.net", id, participant: undefined, fromMe: false },
  ]);
}

describe("web monitor inbox delivery and dedupe", () => {
  installStreamsInboundMessageHooks();
  beforeEach(() => {
    reactionStores.forEach((store) => store.clearForTest());
    approvalResolver.mockReset();
  });

  it.each([
    { domain: "lid", phone: "999" },
    { domain: "hosted.lid", phone: "999" },
    { domain: "lid", phone: "888" },
    { domain: "hosted.lid", phone: "888" },
  ])("retries unresolved @$domain DMs and authorizes mapped +$phone", ({ domain, phone }) =>
    withRetryClock(async () => {
      mockLoadConfig.mockReturnValue({
        channels: { whatsapp: { dmPolicy: "allowlist", allowFrom: ["+999"] } },
      });
      const onMessage = vi.fn();
      const queue = createWhatsAppDurableInboundQueue(DEFAULT_ACCOUNT_ID);
      const { listener, sock } = await startInboxMonitor(onMessage, { durableInboundQueue: queue });
      const mapping = sock.signalRepository.lidMapping.getPNForLID;
      const upsert = buildNotifyMessageUpsert({
        id: nextMessageId("unresolved-lid"),
        remoteJid: `12345@${domain}`,
        text: "late identity",
        timestamp: 1_700_000_000,
      });
      try {
        sock.ev.emit("messages.upsert", upsert);
        await waitForInboundWorkDrained();
        expect(await queue.listPending({ limit: "all" })).toMatchObject([{ attempts: 1 }]);
        expect(onMessage).not.toHaveBeenCalled();
        expect(sock.readMessages).not.toHaveBeenCalled();
        expect(upsertPairingRequestMock).not.toHaveBeenCalled();

        mapping.mockResolvedValue(`${phone}@s.whatsapp.net`);
        await vi.advanceTimersByTimeAsync(1_000);
        await waitForInboundWorkDrained();
        expect(await queue.listPending({ limit: "all" })).toEqual([]);
        expect(onMessage.mock.calls.map(([msg]) => msg.payload.body)).toEqual(
          phone === "999" ? ["late identity"] : [],
        );
        if (phone === "999") {
          expect(inboundMessage(onMessage).admission?.conversation.id).toBe("+999");
        }

        // A completed redelivery with a lost mapping must not abort its batch sibling.
        mapping.mockResolvedValue(null);
        sock.ev.emit("messages.upsert", {
          type: "notify",
          messages: [
            ...upsert.messages,
            ...dmUpsert(nextMessageId("lid-sibling"), "sibling").messages,
          ],
        });
        await waitForInboundWorkDrained();
        expect(onMessage.mock.calls.map(([msg]) => msg.payload.body)).toEqual(
          phone === "999" ? ["late identity", "sibling"] : ["sibling"],
        );
        expect(await queue.listPending({ limit: "all" })).toEqual([]);
        expect(upsertPairingRequestMock).not.toHaveBeenCalled();
      } finally {
        await listener.close();
      }
    }),
  );

  it("dead-letters permanently unresolved LID DMs across monitor restarts", () =>
    withRetryClock(async () => {
      const onMessage = vi.fn();
      const queue = createWhatsAppDurableInboundQueue(DEFAULT_ACCOUNT_ID);
      let { listener, sock } = await startInboxMonitor(onMessage, { durableInboundQueue: queue });
      const receivedAt = Date.now();
      try {
        sock.ev.emit(
          "messages.upsert",
          buildNotifyMessageUpsert({
            id: nextMessageId("permanent-lid"),
            remoteJid: "12345@hosted.lid",
            text: "unmapped",
            timestamp: 1_700_000_000,
          }),
        );
        await waitForInboundWorkDrained();
        expect(await queue.listPending({ limit: "all" })).toMatchObject([{ attempts: 1 }]);
        for (let attempt = 2; attempt <= 8; attempt += 1) {
          // Closing joins worker settlement before the next monitor recovers the row.
          await listener.close();
          await vi.advanceTimersByTimeAsync(3 * 60_000);
          ({ listener, sock } = await startInboxMonitor(onMessage, { durableInboundQueue: queue }));
          await waitForInboundWorkDrained();
          expect(await queue.listPending({ limit: "all" })).toMatchObject([{ attempts: attempt }]);
        }
        await listener.close();
        vi.setSystemTime(receivedAt + 24 * 60 * 60_000);
        ({ listener, sock } = await startInboxMonitor(onMessage, { durableInboundQueue: queue }));
        await waitForInboundWorkDrained();
        expect(await queue.listPending({ limit: "all" })).toEqual([]);
        expect(await queue.listFailed?.()).toMatchObject([{ reason: "retry-limit-exceeded" }]);
        expect(onMessage).not.toHaveBeenCalled();
        expect(sock.readMessages).not.toHaveBeenCalled();
        expect(upsertPairingRequestMock).not.toHaveBeenCalled();
      } finally {
        await listener.close();
      }
    }));

  it("replays approval reactions after Gateway loss without losing batch siblings", () =>
    withRetryClock(async () => {
      await registerWhatsAppApprovalReactionTarget({
        accountId: DEFAULT_ACCOUNT_ID,
        remoteJid: "15551230000@s.whatsapp.net",
        messageId: "approval-message",
        approvalId: "exec-replay",
        approvalKind: "exec",
        allowedDecisions: ["allow-once", "deny"],
      });
      const replayStarted = createDeferred<void>();
      const finishReplay = createDeferred<void>();
      approvalResolver
        .mockRejectedValueOnce(new Error("gateway 503"))
        .mockRejectedValueOnce(new Error("gateway still unavailable"))
        .mockImplementationOnce(async () => {
          replayStarted.resolve();
          await finishReplay.promise;
          return { applied: true, approval: { status: "allowed", decision: "allow-once" } };
        });
      const onMessage = vi.fn();
      const queue = createWhatsAppDurableInboundQueue(DEFAULT_ACCOUNT_ID);
      const release = observeRetryRelease(queue);
      let listener: Awaited<ReturnType<typeof startInboxMonitor>>["listener"] | undefined;
      try {
        const started = await startInboxMonitor(onMessage as InboxOnMessage, {
          durableInboundQueue: queue,
        });
        listener = started.listener;
        const { sock } = started;
        sock.ev.emit("messages.upsert", {
          type: "notify",
          messages: [
            {
              key: {
                id: "reaction-replay",
                remoteJid: "15551230000@s.whatsapp.net",
                fromMe: false,
              },
              message: {
                reactionMessage: {
                  text: "👍",
                  key: { id: "approval-message", remoteJid: "15551230000@s.whatsapp.net" },
                },
              },
              messageTimestamp: 1_700_000_000,
            },
            ...buildNotifyMessageUpsert({
              id: "batch-survivor",
              remoteJid: "999@s.whatsapp.net",
              text: "batch survivor",
              timestamp: 1_700_000_001,
            }).messages,
          ],
        });
        await waitForPersistedRetry(queue, release.persisted, "gateway still unavailable");
        expect(approvalResolver).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(1_000);
        await replayStarted.promise;
        const claim = (await queue.listClaims()).find((entry) => entry.attempts === 1);
        expect(claim).toBeDefined();
        if (!claim) {
          throw new Error("expected the replayed approval claim");
        }
        const completed = observeChannelIngressQueueWrite(queue, "complete", claim.id);
        finishReplay.resolve();
        expect(await completed).toBe(true);
        await waitForInboundWorkDrained();
        expect(approvalResolver).toHaveBeenCalledTimes(3);
        expect(approvalResolver.mock.calls[1]).toEqual(approvalResolver.mock.calls[0]);
        expect(approvalResolver.mock.calls[2]).toEqual(approvalResolver.mock.calls[0]);
        expect(onMessage).toHaveBeenCalledTimes(1);
        expect(inboundMessage(onMessage).payload.body).toBe("batch survivor");
        expect(await queue.listClaims()).toEqual([]);
        expect(await queue.listPending({ limit: "all" })).toEqual([]);
        await expect(
          queue.enqueue(claim.id, claim.payload, { laneKey: claim.laneKey }),
        ).resolves.toMatchObject({ kind: "completed" });
      } finally {
        finishReplay.resolve();
        try {
          await listener?.close();
        } finally {
          release.restore();
        }
      }
    }));

  it("does not treat a Gateway-sent reaction echo as the account holder's approval", async () => {
    const remoteJid = "120363000000000001@g.us";
    await registerWhatsAppApprovalReactionTarget({
      accountId: DEFAULT_ACCOUNT_ID,
      remoteJid,
      messageId: "approval-prompt",
      approvalId: "exec-echo",
      approvalKind: "exec",
      allowedDecisions: ["allow-once", "deny"],
    });
    approvalResolver.mockResolvedValue({
      applied: true,
      approval: { status: "allowed", decision: "allow-once" },
    });
    // Baileys' own-send echo carries no key participant; a linked phone's group reaction does.
    const ownReaction = (id: string, participant?: string) => ({
      key: { id, remoteJid, fromMe: true, participant },
      message: { reactionMessage: { text: "👍", key: { id: "approval-prompt", remoteJid } } },
      messageTimestamp: 1_700_000_000,
    });
    const onMessage = vi.fn();
    const { listener, sock } = await startInboxMonitor(onMessage as InboxOnMessage);
    try {
      sock.sendMessage.mockResolvedValueOnce({ key: { id: "agent-reaction" } });
      await listener.sendReaction(remoteJid, "approval-prompt", "👍", true);
      sock.ev.emit("messages.upsert", {
        type: "append",
        messages: [
          ownReaction("agent-reaction"),
          ...buildNotifyMessageUpsert({
            id: nextMessageId("echo-batch-survivor"),
            remoteJid: "999@s.whatsapp.net",
            text: "batch survivor",
            timestamp: Math.floor(Date.now() / 1000),
          }).messages,
        ],
      });
      // The batch is handled in order, so the sibling arrives after the echo was classified.
      await waitForMessageCalls(onMessage, 1);
      await waitForInboundWorkDrained();
      expect(approvalResolver).not.toHaveBeenCalled();

      // A reaction from the account holder's phone has an id this Gateway did not send.
      sock.ev.emit("messages.upsert", {
        type: "notify",
        messages: [ownReaction("owner-phone-reaction", "123@s.whatsapp.net")],
      });
      await vi.waitFor(() => {
        expect(approvalResolver).toHaveBeenCalledTimes(1);
      });
      expect(approvalResolver.mock.calls[0]?.[0]).toMatchObject({
        approvalId: "exec-echo",
        decision: "allow-once",
        senderId: "+123",
      });
    } finally {
      await listener.close();
    }
  });

  it("delivers inbound text without copying it into diagnostics", async () => {
    setLoggerOverride({ level: "trace" });
    inboundLogRecords.mockClear();
    const onMessage = vi.fn();
    const { listener, sock } = await startInboxMonitor(onMessage as InboxOnMessage);
    const body = "private WhatsApp message containing confidential account details";
    try {
      sock.ev.emit("messages.upsert", dmUpsert(nextMessageId("private-inbound"), body));
      await waitForInboundWorkDrained();

      expect(inboundMessage(onMessage).payload.body).toBe(body);
      expect(inboundLogRecords).toHaveBeenCalled();
      expect(JSON.stringify(inboundLogRecords.mock.calls)).toContain(`"textLength":${body.length}`);
      expect(JSON.stringify(inboundLogRecords.mock.calls)).not.toContain(body);
    } finally {
      await listener.close();
    }
  });

  it("delivery coordinator delays read receipts until inbound handlers complete", async () => {
    const handlerGate = createDeferred<void>();
    const onMessage = vi.fn(async () => {
      await handlerGate.promise;
    });

    const { listener, sock } = await startInboxMonitor(onMessage as InboxOnMessage);
    const messageId = nextMessageId("delayed-read");

    sock.ev.emit("messages.upsert", dmUpsert(messageId));
    await waitForMessageCalls(onMessage, 1);

    expect(sock.readMessages).not.toHaveBeenCalled();
    handlerGate.resolve();
    await vi.waitFor(() => {
      expectRead(sock, messageId);
    });

    await listener.close();
  });

  it("delivery coordinator keeps the first durable delivery when a duplicate arrives", async () => {
    const onMessage = vi.fn(async () => undefined);
    const { listener, sock } = await startInboxMonitor(onMessage as InboxOnMessage);
    const messageId = nextMessageId("dup-prepared");
    const upsert = dmUpsert(messageId, "first");

    sock.ev.emit("messages.upsert", upsert);
    // Duplicate delivery of the same message id stays pending behind the first claim.
    sock.ev.emit("messages.upsert", upsert);
    await waitForMessageCalls(onMessage, 1);
    await settleInboundWork();

    expect(onMessage).toHaveBeenCalledTimes(1);
    expect(inboundMessage(onMessage).payload.body).toBe("first");
    await listener.close();
  });

  it("delivery coordinator retries a transient persistence failure through the drain", async () => {
    const onMessage = vi.fn(async () => undefined);
    const queue = createWhatsAppDurableInboundQueue(DEFAULT_ACCOUNT_ID);
    const durableInboundQueue = {
      ...queue,
      enqueue: vi.fn(queue.enqueue.bind(queue)).mockRejectedValueOnce(new Error("SQLITE_FULL")),
    };

    const { listener, sock } = await startInboxMonitor(onMessage as InboxOnMessage, {
      durableInboundQueue,
    });
    const messageId = nextMessageId("durable-fallback");

    sock.ev.emit("messages.upsert", dmUpsert(messageId));
    await waitForMessageCalls(onMessage, 1);

    expect(inboundMessage(onMessage).payload.body).toBe("ping");
    await vi.waitFor(() => {
      expectRead(sock, messageId);
    });

    await listener.close();
  });

  it("delivery coordinator does not dispatch duplicates with pending durable delivery", async () => {
    const handlerGate = createDeferred<void>();
    const onMessage = vi.fn(async () => {
      await handlerGate.promise;
    });

    const { listener, sock } = await startInboxMonitor(onMessage as InboxOnMessage);
    const messageId = nextMessageId("durable-pending");
    const upsert = dmUpsert(messageId);

    sock.ev.emit("messages.upsert", upsert);
    await waitForMessageCalls(onMessage, 1);

    resetWebInboundDedupeForTests();
    sock.ev.emit("messages.upsert", upsert);
    await settleInboundWork();
    expect(onMessage).toHaveBeenCalledTimes(1);

    handlerGate.resolve();
    await listener.close();
  });

  it("delivery coordinator does not redispatch a completed transport-key duplicate", async () => {
    const onMessage = vi.fn(async () => undefined);
    const { listener, sock } = await startInboxMonitor(onMessage as InboxOnMessage);
    const upsert = dmUpsert(nextMessageId("durable-completed"));

    sock.ev.emit("messages.upsert", upsert);
    await waitForMessageCalls(onMessage, 1);
    await vi.waitFor(() => expect(sock.readMessages).toHaveBeenCalledTimes(1));
    sock.readMessages.mockClear();

    sock.ev.emit("messages.upsert", upsert);
    await vi.waitFor(() => expect(sock.readMessages).toHaveBeenCalledTimes(1));

    expect(onMessage).toHaveBeenCalledTimes(1);
    await listener.close();
  });

  it("delivery coordinator delivers a decrypted message after its ciphertext stub", async () => {
    const onMessage = vi.fn(async () => undefined);
    const { listener, sock } = await startInboxMonitor(onMessage as InboxOnMessage);
    const messageId = nextMessageId("ciphertext-stub");
    const upsert = dmUpsert(messageId, "decrypted");

    sock.ev.emit("messages.upsert", {
      type: "notify",
      messages: [
        {
          key: { id: messageId, fromMe: false, remoteJid: "999@s.whatsapp.net" },
          messageStubType: WAMessageStubType.CIPHERTEXT,
          messageTimestamp: 1_700_000_000,
        },
      ],
    });
    await settleInboundWork();

    sock.ev.emit("messages.upsert", upsert);
    await waitForMessageCalls(onMessage, 1);

    sock.ev.emit("messages.upsert", upsert);
    await settleInboundWork();

    expect(onMessage).toHaveBeenCalledTimes(1);
    expect(inboundMessage(onMessage).payload.body).toBe("decrypted");
    await listener.close();
  });

  it("delivery coordinator lets a later same-key flush steer during an active turn", async () => {
    const firstTurn = createDeferred<void>();
    const onMessage = vi.fn(async (message: WebInboundMessage) => {
      const lifecycle = requireLifecycle(message);
      await lifecycle.onAdopted();
      if (onMessage.mock.calls.length === 1) {
        await firstTurn.promise;
      }
    });
    const { listener, sock } = await startInboxMonitor(onMessage as InboxOnMessage, {
      debounceMs: 20,
    });
    sock.ev.emit("messages.upsert", dmUpsert(nextMessageId("debounce-steer-1"), "first"));
    await waitForMessageCalls(onMessage, 1);
    expect(inboundMessage(onMessage).payload.body).toBe("first");

    sock.ev.emit(
      "messages.upsert",
      dmUpsert(nextMessageId("debounce-steer-2"), "steer", 1_700_000_001),
    );
    await waitForMessageCalls(onMessage, 2);
    expect(inboundMessage(onMessage, 1).payload.body).toBe("steer");

    firstTurn.resolve();
    await listener.close();
  });

  it.each(["same window", "separate windows"] as const)(
    "delivery coordinator drains admitted same-lane turns before close completes: %s",
    async (timing) => {
      const firstId = nextMessageId("debounce-close-1");
      const secondId = nextMessageId("debounce-close-2");
      const thirdId = nextMessageId("debounce-close-3");
      const first = dmUpsert(firstId, "first");
      const second = dmUpsert(secondId, "second", 1_700_000_001);
      const third = dmUpsert(thirdId, "third", 1_700_000_002);
      const thirdDurableId = createWhatsAppDurableInboundMessageId({
        remoteJid: "999@s.whatsapp.net",
        id: thirdId,
      });
      const firstAdopted = createDeferred<void>();
      const releaseFirst = createDeferred<void>();
      const secondBuffered = createDeferred<void>();
      const thirdBuffered = createDeferred<void>();
      const releaseThird = createDeferred<void>();
      const secondAdopted = createDeferred<void>();
      const finalAdopted = createDeferred<void>();
      const queue = createWhatsAppDurableInboundQueue(DEFAULT_ACCOUNT_ID);
      const enqueue = queue.enqueue.bind(queue);
      const enqueueSpy = vi.spyOn(queue, "enqueue").mockImplementation(async (...args) => {
        if (args[0] === thirdDurableId) {
          await releaseThird.promise;
        }
        return enqueue(...args);
      });
      const onMessage = vi.fn(async (message: WebInboundMessage) => {
        const lifecycle = requireLifecycle(message);
        await lifecycle.onAdopted();
        if (message.payload.body === "first") {
          firstAdopted.resolve();
          await releaseFirst.promise;
        } else if (message.payload.body === "second") {
          secondAdopted.resolve();
        } else {
          finalAdopted.resolve();
        }
      });
      const { listener, sock } = await startInboxMonitor(onMessage as InboxOnMessage, {
        durableInboundQueue: queue,
        debounceMs: 20,
        shouldDebounce: (message) => {
          if (message.payload.body === "second") {
            secondBuffered.resolve();
          } else if (message.payload.body === "third") {
            thirdBuffered.resolve();
          }
          return message.payload.body !== "first";
        },
      });
      let closePromise: Promise<void> | undefined;
      let closed = false;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
      try {
        sock.ev.emit("messages.upsert", first);
        await firstAdopted.promise;
        sock.ev.emit("messages.upsert", {
          type: "notify",
          messages: [...second.messages, ...third.messages],
        });
        closePromise = listener.close().then(() => {
          closed = true;
        });
        await secondBuffered.promise;
        if (timing === "separate windows") {
          // One upsert can cross debounce windows while its next durable append is pending.
          await vi.advanceTimersByTimeAsync(20);
          await secondAdopted.promise;
        }
        releaseThird.resolve();
        await thirdBuffered.promise;
        await vi.advanceTimersByTimeAsync(20);
        await finalAdopted.promise;
        expect(closed).toBe(false);
        expect(sock.end).not.toHaveBeenCalled();
        expect(onMessage.mock.calls.map(([message]) => message.payload.body)).toEqual(
          timing === "same window" ? ["first", "second\nthird"] : ["first", "second", "third"],
        );
      } finally {
        releaseThird.resolve();
        releaseFirst.resolve();
        try {
          await (closePromise ?? listener.close());
        } finally {
          enqueueSpy.mockRestore();
          vi.useRealTimers();
        }
      }
      expect(closed).toBe(true);
      expect(await queue.listClaims()).toEqual([]);
      expect(await queue.listPending({ limit: "all" })).toEqual([]);
      expect(sock.readMessages).toHaveBeenCalledTimes(3);
      for (const id of [firstId, secondId, thirdId]) {
        expectRead(sock, id);
      }
      expect(sock.end).toHaveBeenCalledTimes(1);
      expect(Math.max(...sock.readMessages.mock.invocationCallOrder)).toBeLessThan(
        sock.end.mock.invocationCallOrder[0],
      );
    },
  );

  it("delivery coordinator keeps a reused debounce key pending across turns", async () => {
    const firstTurn = createDeferred<void>();
    const firstFinished = createDeferred<void>();
    const onMessage = vi.fn(async (message: WebInboundMessage) => {
      const lifecycle = requireLifecycle(message);
      await lifecycle.onAdopted();
      if (onMessage.mock.calls.length === 1) {
        await firstTurn.promise;
        firstFinished.resolve();
      }
    });
    const { listener, sock } = await startInboxMonitor(onMessage as InboxOnMessage, {
      debounceMs: 60_000,
      shouldDebounce: (message) => message.payload.body !== "first",
    });
    sock.ev.emit("messages.upsert", dmUpsert(nextMessageId("debounce-reused-key-1"), "first"));
    await waitForMessageCalls(onMessage, 1);

    sock.ev.emit(
      "messages.upsert",
      dmUpsert(nextMessageId("debounce-reused-key-2"), "second", 1_700_000_001),
    );
    await settleInboundWork();
    expect(onMessage).toHaveBeenCalledTimes(1);

    firstTurn.resolve();
    await firstFinished.promise;
    await settleInboundWork();

    const closeStarted = Date.now();
    await listener.close();
    expect(Date.now() - closeStarted).toBeLessThan(5_000);
    expect(onMessage).toHaveBeenCalledTimes(2);
    expect(inboundMessage(onMessage, 1).payload.body).toBe("second");
  });

  it("delivery coordinator drains serialized same-lane replies before socket close", () =>
    withRetryClock(async () => {
      const firstBuffered = createDeferred<void>();
      const firstTurn = createDeferred<void>();
      const onMessage = vi.fn(async (msg) => {
        await msg.platform.reply("pong");
        await msg.platform.sendMedia({ text: "media" });
        if (onMessage.mock.calls.length === 1) {
          await firstTurn.promise;
        }
      });
      const { listener, sock } = await startInboxMonitor(onMessage as InboxOnMessage, {
        debounceMs: 50,
        shouldDebounce: () => {
          firstBuffered.resolve();
          return true;
        },
      });
      sock.ev.emit("messages.upsert", dmUpsert(nextMessageId("debounce-close-reply-1"), "first"));
      // Durable admission can complete after the virtual clock has already advanced.
      await firstBuffered.promise;
      await vi.advanceTimersByTimeAsync(50);
      await waitForMessageCalls(onMessage, 1);
      expect(inboundMessage(onMessage).payload.body).toBe("first");

      sock.ev.emit(
        "messages.upsert",
        dmUpsert(nextMessageId("debounce-close-reply-2"), "second", 1_700_000_001),
      );

      const closePromise = listener.close();
      expect(onMessage).toHaveBeenCalledTimes(1);
      expect(sock.end).not.toHaveBeenCalled();

      firstTurn.resolve();
      await closePromise;

      expect(onMessage).toHaveBeenCalledTimes(2);
      expect(inboundMessage(onMessage, 1).payload.body).toBe("second");
      const expectSend = (nth: number, text: string) =>
        expect(sock.sendMessage).toHaveBeenNthCalledWith(
          nth,
          "999@s.whatsapp.net",
          { text },
          expect.objectContaining({ messageId: expect.any(String) }),
        );
      expectSend(1, "pong");
      expectSend(2, "media");
      expectSend(3, "pong");
      expectSend(4, "media");
      expect(sock.end).toHaveBeenCalledTimes(1);
      expect(sock.sendMessage.mock.invocationCallOrder.at(-1)).toBeLessThan(
        sock.end.mock.invocationCallOrder.at(0),
      );
    }));

  it("delivery coordinator dispatches same-content messages with distinct ids in order", async () => {
    const onMessage = vi.fn(async (_message: WebInboundMessage) => {});
    const { listener, sock } = await startInboxMonitor(onMessage as InboxOnMessage);

    for (const [index, id] of ["in-2", "in-3"].entries()) {
      sock.ev.emit("messages.upsert", dmUpsert(id, "Done.", 1_700_000_000 + index));
      await waitForMessageCalls(onMessage, index + 1);
    }

    expect(onMessage.mock.calls.map(([message]) => message.event.id)).toEqual(["in-2", "in-3"]);
    await listener.close();
  });
  it.each([
    { reason: "an explicit retryable failure", error: "retry me", id: "retryable-dedupe" },
    {
      reason: "reply session conflicts",
      error: "reply session initialization conflicted for agent:main:whatsapp:direct:+15551234567",
      id: "session-init-conflict",
    },
  ])("delivery coordinator automatically retries after $reason", ({ error, id }) =>
    withRetryClock(async () => {
      const retried = createDeferred<void>();
      const onMessage = vi.fn(async () => {
        if (onMessage.mock.calls.length === 1) {
          throw new Error(error);
        }
        retried.resolve();
      });
      const queue = createWhatsAppDurableInboundQueue(DEFAULT_ACCOUNT_ID);
      const release = observeRetryRelease(queue);
      let listener: Awaited<ReturnType<typeof startInboxMonitor>>["listener"] | undefined;
      try {
        const started = await startInboxMonitor(onMessage as InboxOnMessage, {
          durableInboundQueue: queue,
        });
        listener = started.listener;
        const { sock } = started;
        sock.ev.emit("messages.upsert", dmUpsert(nextMessageId(id)));
        await waitForPersistedRetry(queue, release.persisted, "turn-abandoned");
        expect(onMessage).toHaveBeenCalledTimes(1);
        expect(sock.readMessages).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1_000);
        await retried.promise;
        await waitForInboundWorkDrained();
        expect(onMessage).toHaveBeenCalledTimes(2);
        expect(sock.readMessages).toHaveBeenCalledTimes(1);
      } finally {
        try {
          await listener?.close();
        } finally {
          release.restore();
        }
      }
    }),
  );

  it.each([
    { label: "group", remoteJid: "120363000000000002@g.us", fromMe: false, delivered: true },
    { label: "DM", remoteJid: "999@s.whatsapp.net", fromMe: false, delivered: false },
    { label: "own group", remoteJid: "120363000000000002@g.us", fromMe: true, delivered: false },
  ])(
    "MESSAGE_EDIT unwrap admits only peer group edits ($label)",
    async ({ remoteJid, fromMe, delivered }) => {
      const onMessage = vi.fn(async () => undefined);
      const { listener, sock } = await startInboxMonitor(onMessage as InboxOnMessage);
      const editUpsert = {
        type: "notify",
        messages: [
          {
            key: { id: "edit-event-1", remoteJid, fromMe, participant: "555@s.whatsapp.net" },
            message: {
              protocolMessage: {
                key: { id: "orig-1", remoteJid },
                type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT,
                editedMessage: { conversation: "hey @openclaw please help" },
              },
            },
            messageTimestamp: 1_700_000_000,
          },
        ],
      };
      try {
        sock.ev.emit("messages.upsert", editUpsert);
        if (!delivered) {
          await waitForInboundWorkDrained();
          expect(onMessage).not.toHaveBeenCalled();
          return;
        }
        await waitForMessageCalls(onMessage, 1);
        const admitted = inboundMessage(onMessage);
        expect(admitted.payload.body).toBe("hey @openclaw please help");
        expect(admitted.event.id).toBe("edit-event-1");
        expect(admitted.event.editTargetId).toBe("orig-1");
        sock.ev.emit("messages.upsert", editUpsert);
        await settleInboundWork();
        expect(onMessage).toHaveBeenCalledTimes(1);
      } finally {
        await listener.close();
      }
    },
  );

  it("delivery coordinator keeps a pending batch intact when an edit arrives", async () => {
    const onMessage = vi.fn(async () => undefined);
    const { listener, sock } = await startInboxMonitor(onMessage as InboxOnMessage, {
      debounceMs: 60_000,
    });
    const groupJid = "120363000000000002@g.us";
    try {
      sock.ev.emit(
        "messages.upsert",
        buildNotifyMessageUpsert({
          id: "batch-new-1",
          remoteJid: groupJid,
          text: "plain group note",
          timestamp: 1_700_000_000,
          participant: "555@s.whatsapp.net",
        }),
      );
      await settleInboundWork();
      expect(onMessage).not.toHaveBeenCalled();

      sock.ev.emit("messages.upsert", {
        type: "notify",
        messages: [
          {
            key: {
              id: "batch-edit-1",
              remoteJid: groupJid,
              fromMe: false,
              participant: "555@s.whatsapp.net",
            },
            message: {
              protocolMessage: {
                key: { id: "batch-new-1", remoteJid: groupJid },
                type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT,
                editedMessage: { conversation: "hey @openclaw please help" },
              },
            },
            messageTimestamp: 1_700_000_001,
          },
        ],
      });
      await waitForMessageCalls(onMessage, 2);
      const batched = inboundMessage(onMessage, 0);
      expect(batched.payload.body).toBe("plain group note");
      expect(batched.event.id).toBe("batch-new-1");
      expect(batched.event.editTargetId).toBeUndefined();
      const edit = inboundMessage(onMessage, 1);
      expect(edit.payload.body).toBe("hey @openclaw please help");
      expect(edit.event.editTargetId).toBe("batch-new-1");
    } finally {
      await listener.close();
    }
  });

  it("delivery coordinator keeps a pending batch intact when an edit targets an already-delivered message", async () => {
    const onMessage = vi.fn(async () => undefined);
    const { listener, sock } = await startInboxMonitor(onMessage as InboxOnMessage, {
      debounceMs: 60_000,
    });
    const groupJid = "120363000000000002@g.us";
    try {
      sock.ev.emit(
        "messages.upsert",
        buildNotifyMessageUpsert({
          id: "seen-1",
          remoteJid: groupJid,
          text: "@openclaw already answered",
          timestamp: 1_700_000_000,
          participant: "555@s.whatsapp.net",
        }),
      );
      await settleInboundWork();
      expect(onMessage).not.toHaveBeenCalled();

      sock.ev.emit(
        "messages.upsert",
        buildNotifyMessageUpsert({
          id: "batch-new-2",
          remoteJid: groupJid,
          text: "@openclaw fresh request",
          timestamp: 1_700_000_001,
          participant: "666@s.whatsapp.net",
        }),
      );
      await waitForMessageCalls(onMessage, 1);
      expect(inboundMessage(onMessage, 0).event.id).toBe("seen-1");

      sock.ev.emit("messages.upsert", {
        type: "notify",
        messages: [
          {
            key: {
              id: "batch-edit-2",
              remoteJid: groupJid,
              fromMe: false,
              participant: "555@s.whatsapp.net",
            },
            message: {
              protocolMessage: {
                key: { id: "seen-1", remoteJid: groupJid },
                type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT,
                editedMessage: { conversation: "@openclaw revised old message" },
              },
            },
            messageTimestamp: 1_700_000_002,
          },
        ],
      });
      await waitForMessageCalls(onMessage, 3);
      const batched = inboundMessage(onMessage, 1);
      expect(batched.payload.body).toBe("@openclaw fresh request");
      expect(batched.event.id).toBe("batch-new-2");
      expect(batched.event.editTargetId).toBeUndefined();
      const edit = inboundMessage(onMessage, 2);
      expect(edit.payload.body).toBe("@openclaw revised old message");
      expect(edit.event.editTargetId).toBe("seen-1");
    } finally {
      await listener.close();
    }
  });

  it("delivery coordinator admits same-lane follow-up without settling the first deferred claim", async () => {
    let adoptFirst: (() => void | Promise<void>) | undefined;
    const onMessage = vi.fn(async (message: WebInboundMessage) => {
      if (!adoptFirst) {
        const lifecycle = requireLifecycle(message);
        lifecycle.onDeferred();
        adoptFirst = lifecycle.onAdopted;
      }
    });

    const queue = createWhatsAppDurableInboundQueue(DEFAULT_ACCOUNT_ID);
    const { listener, sock } = await startInboxMonitor(onMessage as InboxOnMessage, {
      durableInboundQueue: queue,
    });
    sock.ev.emit("messages.upsert", dmUpsert("abc1", "ping", 1_700_000_000, false));
    await waitForInboundWorkDrained();
    expect(onMessage).toHaveBeenCalledTimes(1);

    sock.ev.emit("messages.upsert", dmUpsert("abc2", "pong", 1_700_000_001, false));
    await waitForInboundWorkDrained();
    expect(onMessage.mock.calls.map(([message]) => message.payload.body)).toEqual(["ping", "pong"]);
    expect(await queue.listClaims()).toHaveLength(1);
    expect(await queue.listPending({ limit: "all" })).toEqual([]);

    if (!adoptFirst) {
      throw new Error("expected first adoption callback");
    }
    await adoptFirst();
    expect(await queue.listClaims()).toEqual([]);
    expect(onMessage).toHaveBeenCalledTimes(2);
    await listener.close();
  });
});
