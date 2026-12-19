import fs from "node:fs/promises";
import path from "node:path";
import { makeEventBuffer, type WASocket } from "baileys";
import { setLoggerOverride } from "openclaw/plugin-sdk/runtime-env";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WhatsAppConnectionController } from "./connection-controller.js";
import {
  createWhatsAppDurableInboundMessageId,
  createWhatsAppDurableInboundQueue,
} from "./inbound/durable-receive.js";
import { captureStartupUpserts, listenForStartupUpserts } from "./inbound/startup-upserts.js";
import {
  buildNotifyMessageUpsert,
  DEFAULT_ACCOUNT_ID,
  getAuthDir,
  getSock,
  installWebMonitorInboxUnitTestHooks,
  mockLoadConfig,
  waitForMessageCalls,
  type InboxMonitorOptions,
  type InboxOnMessage,
} from "./monitor-inbox.test-harness.js";
import type * as session from "./session.js";
import { DEFAULT_WHATSAPP_SOCKET_TIMING } from "./socket-timing.js";

vi.mock(import("./connection-owner.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  acquireWhatsAppGatewayConnectionOwner: async () => ({ release: async () => {} }),
}));

function upsert(id: string) {
  return {
    ...buildNotifyMessageUpsert({
      id,
      remoteJid: "999@s.whatsapp.net",
      text: id,
      timestamp: 1_700_000_000,
    }),
    type: "notify" as const,
  };
}

describe.each(["monitor", "controller"] as const)("%s startup upserts", (entryPoint) => {
  installWebMonitorInboxUnitTestHooks();
  let controller: WhatsAppConnectionController | undefined;
  let waitForWaConnection: typeof session.waitForWaConnection;

  beforeEach(async () => {
    ({ waitForWaConnection } = await import("./session.js"));
  });

  afterEach(async () => {
    await controller?.shutdown();
    controller = undefined;
    vi.restoreAllMocks();
  });

  async function openInbox(options: Partial<InboxMonitorOptions> = {}) {
    const { attachWebInboxToSocket, monitorWebInbox } = await import("./inbound/monitor.js");
    const sock = getSock();
    const inboxOptions: InboxMonitorOptions = {
      cfg: mockLoadConfig() as InboxMonitorOptions["cfg"],
      accountId: DEFAULT_ACCOUNT_ID,
      authDir: getAuthDir(),
      verbose: false,
      onMessage: async () => {},
      debounceMs: 0,
      ...options,
    };
    if (entryPoint === "monitor") {
      return await monitorWebInbox(inboxOptions);
    }
    Object.assign(sock.ws, { isClosed: false });
    sock.end.mockImplementation(() => Object.assign(sock.ws, { isClosed: true }));
    const { WhatsAppConnectionController } = await import("./connection-controller.js");
    controller = new WhatsAppConnectionController({
      accountId: DEFAULT_ACCOUNT_ID,
      authDir: getAuthDir(),
      verbose: false,
      keepAlive: false,
      heartbeatSeconds: 30,
      transportTimeoutMs: 60_000,
      messageTimeoutMs: 60_000,
      watchdogCheckMs: 5_000,
      reconnectPolicy: { initialMs: 250, maxMs: 1_000, factor: 2, jitter: 0, maxAttempts: 5 },
    });
    const connection = await controller.openConnection({
      connectionId: "startup-test",
      createListener: async ({ sock: connectedSock }) =>
        await attachWebInboxToSocket({
          ...inboxOptions,
          sock: connectedSock,
          socketTiming: DEFAULT_WHATSAPP_SOCKET_TIMING,
        }),
    });
    return {
      ...connection.listener,
      close: async () => await controller?.shutdown(),
    };
  }

  function pauseAttachment() {
    const entered = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<void>();
    getSock().sendPresenceUpdate.mockImplementationOnce(() => {
      entered.resolve();
      return pending.promise;
    });
    return { entered: entered.promise, resume: pending.resolve };
  }

  it("delivers handshake, attachment, reentrant and live upserts once in FIFO order", async () => {
    const sock = getSock();
    const gate = pauseAttachment();
    vi.mocked(waitForWaConnection).mockImplementationOnce(async () => {
      sock.ev.emit("messages.upsert", upsert("handshake"));
    });
    const onMessage = vi.fn<InboxOnMessage>(async () => {});
    let reentrant = false;
    const opening = openInbox({
      onMessage,
      onPendingWorkChanged: (count) => {
        if (count > 0 && !reentrant) {
          reentrant = true;
          sock.ev.emit("messages.upsert", upsert("reentrant"));
        }
      },
    });
    await Promise.race([gate.entered, opening]);
    sock.ev.emit("messages.upsert", upsert("attachment"));
    gate.resume();
    const listener = await opening;
    try {
      expect(sock.ev.listenerCount("messages.upsert")).toBe(1);
      sock.ev.emit("messages.upsert", upsert("live"));
      await waitForMessageCalls(onMessage, 4);
    } finally {
      await listener.close?.();
    }
    expect(onMessage.mock.calls.map(([msg]) => msg.event.id)).toEqual([
      "handshake",
      "attachment",
      "reentrant",
      "live",
    ]);
    expect(sock.ev.listenerCount("messages.upsert")).toBe(0);
  });

  it("receives a Baileys event-buffer flush during asynchronous attachment", async () => {
    const sock = getSock();
    const log = vi.fn();
    const logger: Parameters<typeof makeEventBuffer>[0] = {
      level: "silent",
      child: () => logger,
      trace: log,
      debug: log,
      info: log,
      warn: log,
      error: log,
    };
    const events = makeEventBuffer(logger);
    sock.ev = events as unknown as typeof sock.ev;
    const gate = pauseAttachment();
    const onMessage = vi.fn<InboxOnMessage>(async () => {});
    const opening = openInbox({ onMessage });
    await Promise.race([gate.entered, opening]);
    try {
      events.buffer();
      events.emit("messages.upsert", upsert("baileys-flush"));
      expect(events.flush()).toBe(true);
      gate.resume();
      const listener = await opening;
      try {
        await waitForMessageCalls(onMessage, 1);
      } finally {
        await listener.close?.();
      }
      expect(onMessage.mock.calls.map(([msg]) => msg.event.id)).toEqual(["baileys-flush"]);
    } finally {
      gate.resume();
      events.destroy();
    }
  });

  it("detaches startup listeners on a connection error", async () => {
    const sock = getSock();
    vi.mocked(waitForWaConnection).mockImplementationOnce(async () => {
      sock.ev.emit("messages.upsert", upsert("discard"));
      throw new Error("handshake failed");
    });
    await expect(openInbox()).rejects.toThrow("handshake failed");
    expect(sock.ev.listenerCount("messages.upsert")).toBe(0);
    expect(sock.ev.listenerCount("connection.update")).toBe(0);
  });

  it("detaches startup listeners and clears socketRef on an attachment error", async () => {
    const sock = getSock();
    const socketRef: NonNullable<InboxMonitorOptions["socketRef"]> = { current: null };
    vi.mocked(waitForWaConnection).mockImplementationOnce(async () => {
      sock.ev.emit("messages.upsert", upsert("discard"));
    });
    const authStore = await import("./auth-store.js");
    vi.spyOn(authStore, "readWebSelfIdentityForDecision").mockRejectedValueOnce(
      new Error("attachment failed"),
    );
    await expect(openInbox({ socketRef })).rejects.toThrow("attachment failed");
    expect(socketRef.current).toBeNull();
    expect(sock.ev.listenerCount("messages.upsert")).toBe(0);
    expect(sock.ev.listenerCount("connection.update")).toBe(0);
  });

  it("discards queued upserts, detaches immediately, and clears socketRef if the socket closes before startup", async () => {
    const sock = getSock();
    const socketRef: NonNullable<InboxMonitorOptions["socketRef"]> = { current: null };
    const gate = pauseAttachment();
    const onMessage = vi.fn<InboxOnMessage>(async () => {});
    const opening = openInbox({ onMessage, socketRef });
    await Promise.race([gate.entered, opening]);
    sock.ev.emit("messages.upsert", upsert("discard"));
    sock.ev.emit("connection.update", { connection: "close" });
    const listenerCount = sock.ev.listenerCount("messages.upsert");
    gate.resume();
    await expect(
      opening.then(async (listener) => {
        await listener.close?.();
      }),
    ).rejects.toThrow("WhatsApp socket closed before inbox startup");
    expect(listenerCount).toBe(0);
    expect(socketRef.current).toBeNull();
    expect(onMessage).not.toHaveBeenCalled();
    expect(sock.ev.listenerCount("messages.upsert")).toBe(0);
    expect(sock.ev.listenerCount("connection.update")).toBe(0);
  });

  it("preserves FIFO order across consecutive multi-message startup batches", async () => {
    const sock = getSock();
    const gate = pauseAttachment();
    const onMessage = vi.fn<InboxOnMessage>(async () => {});
    const opening = openInbox({ onMessage });
    await Promise.race([gate.entered, opening]);
    const ts = 1_700_000_000;
    const batch1 = buildNotifyMessageUpsert({
      id: "batch1-a",
      remoteJid: "999@s.whatsapp.net",
      text: "batch1-a",
      timestamp: ts,
    });
    const batch1b = buildNotifyMessageUpsert({
      id: "batch1-b",
      remoteJid: "999@s.whatsapp.net",
      text: "batch1-b",
      timestamp: ts,
    });
    sock.ev.emit("messages.upsert", {
      type: "notify",
      messages: [...batch1.messages, ...batch1b.messages],
    });
    sock.ev.emit("messages.upsert", upsert("batch2-c"));
    gate.resume();
    const listener = await opening;
    try {
      await waitForMessageCalls(onMessage, 3);
    } finally {
      await listener.close?.();
    }
    expect(onMessage.mock.calls.map(([msg]) => msg.event.id)).toEqual([
      "batch1-a",
      "batch1-b",
      "batch2-c",
    ]);
  });

  it("preserves the first-link history cutoff if accountSyncCounter increments during handshake", async () => {
    const sock = getSock();
    sock.authState = { creds: { accountSyncCounter: 0 } } as typeof sock.authState;
    const fiveMinutesAgoSeconds = Math.floor(Date.now() / 1000) - 5 * 60;
    vi.mocked(waitForWaConnection).mockImplementationOnce(async () => {
      sock.authState = { creds: { accountSyncCounter: 1 } } as typeof sock.authState;
      sock.ev.emit("messages.upsert", {
        ...buildNotifyMessageUpsert({
          id: "stale-first-link-append",
          remoteJid: "999@s.whatsapp.net",
          text: "stale",
          timestamp: fiveMinutesAgoSeconds,
        }),
        type: "append",
      });
    });
    const onMessage = vi.fn<InboxOnMessage>(async () => {});
    const listener = await openInbox({ onMessage });
    try {
      sock.ev.emit("messages.upsert", upsert("fresh-live"));
      await waitForMessageCalls(onMessage, 1);
    } finally {
      await listener.close?.();
    }
    expect(onMessage.mock.calls.map(([msg]) => msg.event.id)).toEqual(["fresh-live"]);
  });

  it("preserves arrival timestamps for buffered offline appends across attachment delays", async () => {
    const sock = getSock();
    sock.authState = { creds: { accountSyncCounter: 1 } } as typeof sock.authState;
    const gate = pauseAttachment();
    const onMessage = vi.fn<InboxOnMessage>(async () => {});
    const nowSpy = vi.spyOn(Date, "now");
    const baseMs = 1_700_000_000_000;
    nowSpy.mockReturnValue(baseMs);
    const msgTimestampSec = Math.floor((baseMs - (19 * 60 + 55) * 1000) / 1000);
    const opening = openInbox({ onMessage, appendReplyMaxAgeMs: 20 * 60 * 1000 });
    await Promise.race([gate.entered, opening]);
    sock.ev.emit("messages.upsert", {
      ...buildNotifyMessageUpsert({
        id: "offline-within-window",
        remoteJid: "999@s.whatsapp.net",
        text: "offline",
        timestamp: msgTimestampSec,
      }),
      type: "append",
    });
    nowSpy.mockReturnValue(baseMs + 10_000);
    gate.resume();
    const listener = await opening;
    try {
      await waitForMessageCalls(onMessage, 1);
    } finally {
      nowSpy.mockRestore();
      await listener.close?.();
    }
    expect(onMessage.mock.calls.map(([msg]) => msg.event.id)).toEqual(["offline-within-window"]);
  });

  it("rolls back delivery intake and clears socketRef if a later startup step throws", async () => {
    const sock = getSock();
    const socketRef: NonNullable<InboxMonitorOptions["socketRef"]> = { current: null };
    const onMessage = vi.fn<InboxOnMessage>(async () => {});
    vi.mocked(waitForWaConnection).mockImplementationOnce(async () => {
      sock.ev.emit("messages.upsert", upsert("must-not-deliver"));
    });
    const originalOn = sock.ev.on.bind(sock.ev);
    let connectionUpdateOnCalls = 0;
    vi.spyOn(sock.ev, "on").mockImplementation(((
      event: string,
      listener: (...args: unknown[]) => void,
    ) => {
      if (event === "connection.update") {
        connectionUpdateOnCalls += 1;
        if (connectionUpdateOnCalls === 2) {
          throw new Error("socket session start failed");
        }
      }
      return originalOn(event, listener);
    }) as typeof sock.ev.on);
    await expect(openInbox({ socketRef, onMessage })).rejects.toThrow(
      "socket session start failed",
    );
    expect(onMessage).not.toHaveBeenCalled();
    expect(socketRef.current).toBeNull();
    expect(sock.ev.listenerCount("messages.upsert")).toBe(0);
    expect(sock.ev.listenerCount("connection.update")).toBe(0);
  });
});

describe("startup upsert buffer capacity", () => {
  installWebMonitorInboxUnitTestHooks();

  it("drops the oldest startup upserts beyond 256 and warns once", async () => {
    const sock = getSock();
    const logPath = path.join(getAuthDir(), "startup.log");
    setLoggerOverride({ level: "warn", file: logPath });
    const dispose = captureStartupUpserts(sock as unknown as WASocket);
    try {
      for (let index = 0; index < 258; index++) {
        sock.ev.emit("messages.upsert", upsert(`overflow-${index}`));
      }
      const handler = vi.fn();
      const detach = listenForStartupUpserts(sock as unknown as WASocket, handler);
      try {
        expect(handler.mock.calls.map(([event]) => event.messages[0].key.id)).toEqual(
          Array.from({ length: 256 }, (_, index) => `overflow-${index + 2}`),
        );
        expect(sock.ev.listenerCount("messages.upsert")).toBe(1);
        await vi.waitFor(async () => {
          const logs = await fs.readFile(logPath, "utf8");
          expect(
            logs
              .split("\n")
              .filter((line) => line.includes("WhatsApp startup upsert buffer overflow")),
          ).toHaveLength(1);
        });
      } finally {
        detach();
      }
      expect(sock.ev.listenerCount("messages.upsert")).toBe(0);
      expect(sock.ev.listenerCount("connection.update")).toBe(0);
    } finally {
      dispose();
    }
  });

  it("keeps a single upsert subscription across handoff with no transition drop window", () => {
    const sock = getSock();
    const originalOff = sock.ev.off.bind(sock.ev);
    const upsertListenerRemovals: string[] = [];
    vi.spyOn(sock.ev, "off").mockImplementation(((
      event: string,
      listener: (...args: unknown[]) => void,
    ) => {
      if (event === "messages.upsert") {
        upsertListenerRemovals.push(event);
      }
      const result = originalOff(event, listener);
      if (event === "connection.update") {
        sock.ev.emit("messages.upsert", upsert("transition"));
      }
      return result;
    }) as typeof sock.ev.off);

    const dispose = captureStartupUpserts(sock as unknown as WASocket);
    try {
      sock.ev.emit("messages.upsert", upsert("buffered"));
      const delivered: string[] = [];
      const detach = listenForStartupUpserts(sock as unknown as WASocket, (event) => {
        delivered.push(event.messages[0]?.key.id ?? "");
      });
      try {
        expect(upsertListenerRemovals).toEqual([]);
        expect(sock.ev.listenerCount("messages.upsert")).toBe(1);
        expect(sock.ev.listenerCount("connection.update")).toBe(0);
        sock.ev.emit("messages.upsert", upsert("live"));
        expect(delivered).toEqual(["buffered", "transition", "live"]);
      } finally {
        detach();
      }
      expect(upsertListenerRemovals).toEqual(["messages.upsert"]);
      expect(sock.ev.listenerCount("messages.upsert")).toBe(0);
    } finally {
      dispose();
    }
  });

  it("registers queued upsert admissions before close stops durable intake", async () => {
    const sock = getSock();
    const queue = createWhatsAppDurableInboundQueue(DEFAULT_ACCOUNT_ID);
    const firstEnqueueEntered = Promise.withResolvers<void>();
    const releaseFirstEnqueue = Promise.withResolvers<void>();
    const originalEnqueue = queue.enqueue.bind(queue);
    let enqueueCalls = 0;
    const durableInboundQueue = {
      ...queue,
      enqueue: vi.fn<typeof queue.enqueue>(async (...args) => {
        enqueueCalls += 1;
        if (enqueueCalls === 1) {
          firstEnqueueEntered.resolve();
          await releaseFirstEnqueue.promise;
        }
        return await originalEnqueue(...args);
      }),
    };
    const { monitorWebInbox } = await import("./inbound/monitor.js");
    const listener = await monitorWebInbox({
      cfg: mockLoadConfig() as InboxMonitorOptions["cfg"],
      accountId: DEFAULT_ACCOUNT_ID,
      authDir: getAuthDir(),
      verbose: false,
      onMessage: async () => {},
      debounceMs: 0,
      durableInboundQueue,
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      sock.ev.emit("messages.upsert", upsert("first-stalled"));
      sock.ev.emit("messages.upsert", upsert("second-queued"));
      await firstEnqueueEntered.promise;
      const closing = listener.close();
      await vi.advanceTimersByTimeAsync(5_500);
      vi.useRealTimers();
      releaseFirstEnqueue.resolve();
      await closing;
      await vi.waitFor(
        async () => {
          const pending = await queue.listPending({ limit: "all" });
          expect(pending.map((row) => row.id)).toEqual([
            createWhatsAppDurableInboundMessageId({
              remoteJid: "999@s.whatsapp.net",
              id: "first-stalled",
            }),
            createWhatsAppDurableInboundMessageId({
              remoteJid: "999@s.whatsapp.net",
              id: "second-queued",
            }),
          ]);
        },
        { timeout: 5_000 },
      );
    } finally {
      releaseFirstEnqueue.resolve();
      vi.useRealTimers();
    }
  });
});
