import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildChannelInboundEventContext } from "openclaw/plugin-sdk/channel-inbound";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-runtime";
import { getChildLogger } from "openclaw/plugin-sdk/runtime-env";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildInboundUserContext } from "../../../../../src/auto-reply/reply/inbound-meta.js";
import { enqueueFollowupRun } from "../../../../../src/auto-reply/reply/queue/enqueue.js";
import { clearFollowupQueue } from "../../../../../src/auto-reply/reply/queue/state.js";
import { bindQueuedGroupHistory } from "../../../../../src/auto-reply/reply/queue/types.js";
import { createReplyOperation } from "../../../../../src/sessions/session-controller.operation.js";
import { createWhatsAppDurableInboundQueue } from "../../inbound/durable-receive.js";
import {
  buildNotifyMessageUpsert,
  DEFAULT_ACCOUNT_ID,
  installWebMonitorInboxUnitTestHooks,
  mockLoadConfig,
  startInboxMonitor,
  waitForInboundWorkDrained,
} from "../../monitor-inbox.test-harness.js";
import type { GroupHistoryEntry } from "./inbound-context.js";
import { createWebOnMessageHandler } from "./on-message.js";

installWebMonitorInboxUnitTestHooks();

let prevStateDir: string | undefined;
let tempStateDir: string | undefined;

beforeEach(() => {
  prevStateDir = process.env.OPENCLAW_STATE_DIR;
  tempStateDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-wa-restart-history-"));
  process.env.OPENCLAW_STATE_DIR = tempStateDir;
});

afterEach(() => {
  if (prevStateDir === undefined) {
    delete process.env.OPENCLAW_STATE_DIR;
  } else {
    process.env.OPENCLAW_STATE_DIR = prevStateDir;
  }
  if (tempStateDir) {
    fs.rmSync(tempStateDir, { recursive: true, force: true });
    tempStateDir = undefined;
  }
});

const GROUP_JID = "501@g.us";
const SENDER_JID = "222@s.whatsapp.net";
const OTHER_SENDER_JID = "111@s.whatsapp.net";
const SELF_JID = "123@s.whatsapp.net";

function makeGroupConfig(
  overrides: {
    groupHistoryLimit?: number;
    contextVisibility?: "all" | "allowlist" | "allowlist_quote";
    groupAllowFrom?: string[];
  } = {},
): OpenClawConfig {
  return {
    channels: {
      whatsapp: {
        groupPolicy: "allowlist",
        groupAllowFrom: overrides.groupAllowFrom ?? ["+123", "+111", "+222"],
        historyLimit: overrides.groupHistoryLimit ?? 10,
        ...(overrides.contextVisibility ? { contextVisibility: overrides.contextVisibility } : {}),
        groups: {
          "*": {
            requireMention: true,
          },
        },
      },
    },
  };
}

function makeMentionedQuestion(id: string, text: string, timestamp: number) {
  return {
    ...buildNotifyMessageUpsert({
      id,
      remoteJid: GROUP_JID,
      participant: SENDER_JID,
      text: "",
      timestamp,
    }).messages[0]!,
    message: {
      extendedTextMessage: {
        text,
        contextInfo: { mentionedJid: [SELF_JID] },
      },
    },
  };
}

async function releasePendingForImmediateReplay(
  queue: ReturnType<typeof createWhatsAppDurableInboundQueue>,
) {
  const pending = await queue.listPending({ limit: "all" });
  for (const row of pending) {
    const claimed = await queue.claim(row.id);
    if (claimed) {
      await queue.release(claimed, { recordAttempt: false });
    }
  }
  return pending;
}

describe("WhatsApp queued followup group context across restart", () => {
  it("retains admitted group context for a deferred mentioned question after monitor restart", async () => {
    const cfg = makeGroupConfig({ groupHistoryLimit: 10 });
    mockLoadConfig.mockReturnValue(cfg);
    const queue = createWhatsAppDurableInboundQueue(DEFAULT_ACCOUNT_ID);

    const firstMonitorHistories = new Map<string, GroupHistoryEntry[]>();
    const firstSeenHistory: Array<string[] | undefined> = [];

    const firstOnMessage = createWebOnMessageHandler({
      cfg,
      buildContext: buildChannelInboundEventContext,
      replyLogger: getChildLogger({ module: "restart-group-history-1" }),
      verbose: false,
      connectionId: "conn-1",
      maxMediaBytes: 1024 * 1024,
      groupHistoryLimit: 10,
      groupHistories: firstMonitorHistories,
      groupMemberNames: new Map(),
      backgroundTasks: new Set(),
      replyResolver: vi.fn(async () => undefined),
      dispatchReplyFromConfig: vi.fn(async ({ ctx, replyOptions }) => {
        firstSeenHistory.push(ctx.InboundHistory?.map((entry) => entry.body));
        const lifecycle = replyOptions?.turnAdoptionLifecycle;
        lifecycle?.onDeferred();
        lifecycle?.abortSignal?.addEventListener(
          "abort",
          () => {
            void lifecycle.onAbandoned();
          },
          { once: true },
        );
        return { queuedFinal: false, counts: { final: 0, block: 0, tool: 0 } };
      }),
    });

    const first = await startInboxMonitor(firstOnMessage, {
      cfg,
      debounceMs: 0,
      durableInboundQueue: queue,
    });
    try {
      // 1. Unmentioned delivery note ("Thursday").
      const noteMsg = buildNotifyMessageUpsert({
        id: "msg-note-1",
        remoteJid: GROUP_JID,
        participant: SENDER_JID,
        text: "Delivery note: Thursday",
        timestamp: 1_700_000_001,
      }).messages[0]!;
      first.sock.ev.emit("messages.upsert", { type: "notify", messages: [noteMsg] });
      await waitForInboundWorkDrained();
      expect(firstMonitorHistories.size).toBe(1);

      // 2. Mentioned question while a turn is open -> deferred (not adopted).
      first.sock.ev.emit("messages.upsert", {
        type: "notify",
        messages: [
          makeMentionedQuestion("msg-question-1", "@123 When is the delivery?", 1_700_000_002),
        ],
      });
      await vi.waitFor(() => expect(firstSeenHistory).toHaveLength(1), { timeout: 5_000 });
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 25);
      });

      // 3. Edit to the earlier unmentioned note arrives before restart -> starts no turn.
      first.sock.ev.emit("messages.upsert", {
        type: "notify",
        messages: [
          {
            ...noteMsg,
            key: { ...noteMsg.key, id: "msg-note-1-edit" },
            messageTimestamp: 1_700_000_003,
            message: {
              editedMessage: {
                message: {
                  protocolMessage: {
                    type: 14,
                    key: noteMsg.key,
                    editedMessage: { conversation: "Delivery note: Friday" },
                  },
                },
              },
            },
          },
        ],
      });
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 25);
      });

      expect(firstSeenHistory).toEqual([["Delivery note: Thursday"]]);
    } finally {
      await first.listener.close();
    }

    const pendingAfterRestart = await releasePendingForImmediateReplay(queue);
    expect(pendingAfterRestart).toHaveLength(1);
    expect(pendingAfterRestart[0]?.metadata?.admittedGroupHistory?.map((e) => e.body)).toEqual([
      "Delivery note: Thursday",
    ]);

    const secondMonitorHistories = new Map<string, GroupHistoryEntry[]>();
    const recoveredBodies: string[] = [];
    const recoveredHistories: Array<string[] | undefined> = [];

    const secondOnMessage = createWebOnMessageHandler({
      cfg,
      buildContext: buildChannelInboundEventContext,
      replyLogger: getChildLogger({ module: "restart-group-history-2" }),
      verbose: false,
      connectionId: "conn-2",
      maxMediaBytes: 1024 * 1024,
      groupHistoryLimit: 10,
      groupHistories: secondMonitorHistories,
      groupMemberNames: new Map(),
      backgroundTasks: new Set(),
      replyResolver: vi.fn(async () => undefined),
      dispatchReplyFromConfig: vi.fn(async ({ ctx, replyOptions }) => {
        await replyOptions?.turnAdoptionLifecycle?.onAdopted();
        recoveredBodies.push(ctx.Body ?? "");
        recoveredHistories.push(ctx.InboundHistory?.map((entry) => entry.body));
        return { queuedFinal: false, counts: { final: 0, block: 0, tool: 0 } };
      }),
    });

    const second = await startInboxMonitor(secondOnMessage, {
      cfg,
      debounceMs: 0,
      durableInboundQueue: queue,
    });
    try {
      await vi.waitFor(() => expect(recoveredHistories).toHaveLength(1), { timeout: 5_000 });
      await waitForInboundWorkDrained();

      expect(recoveredHistories).toEqual([["Delivery note: Thursday"]]);
      expect(recoveredBodies[0]).toContain("Delivery note: Thursday");
      expect(await queue.listPending({ limit: "all" })).toEqual([]);
    } finally {
      await second.listener.close();
    }
  });

  it("enforces history limits and context visibility when restoring admitted group context", async () => {
    const initialCfg = makeGroupConfig({ groupHistoryLimit: 10, contextVisibility: "all" });
    mockLoadConfig.mockReturnValue(initialCfg);
    const queue = createWhatsAppDurableInboundQueue(DEFAULT_ACCOUNT_ID);

    const firstSeenHistory: Array<string[] | undefined> = [];
    const firstOnMessage = createWebOnMessageHandler({
      cfg: initialCfg,
      buildContext: buildChannelInboundEventContext,
      replyLogger: getChildLogger({ module: "restart-group-history-vis-1" }),
      verbose: false,
      connectionId: "conn-vis-1",
      maxMediaBytes: 1024 * 1024,
      groupHistoryLimit: 10,
      groupHistories: new Map(),
      groupMemberNames: new Map(),
      backgroundTasks: new Set(),
      replyResolver: vi.fn(async () => undefined),
      dispatchReplyFromConfig: vi.fn(async ({ ctx, replyOptions }) => {
        firstSeenHistory.push(ctx.InboundHistory?.map((entry) => entry.body));
        const lifecycle = replyOptions?.turnAdoptionLifecycle;
        lifecycle?.onDeferred();
        lifecycle?.abortSignal?.addEventListener(
          "abort",
          () => {
            void lifecycle.onAbandoned();
          },
          { once: true },
        );
        return { queuedFinal: false, counts: { final: 0, block: 0, tool: 0 } };
      }),
    });

    const first = await startInboxMonitor(firstOnMessage, {
      cfg: initialCfg,
      debounceMs: 0,
      durableInboundQueue: queue,
    });
    try {
      first.sock.ev.emit(
        "messages.upsert",
        buildNotifyMessageUpsert({
          id: "msg-vis-note-1",
          remoteJid: GROUP_JID,
          participant: SENDER_JID,
          text: "Older allowed note",
          timestamp: 1_700_000_010,
        }),
      );
      await waitForInboundWorkDrained();

      first.sock.ev.emit(
        "messages.upsert",
        buildNotifyMessageUpsert({
          id: "msg-vis-note-2",
          remoteJid: GROUP_JID,
          participant: OTHER_SENDER_JID,
          text: "Revoked sender note",
          timestamp: 1_700_000_011,
        }),
      );
      await waitForInboundWorkDrained();

      first.sock.ev.emit(
        "messages.upsert",
        buildNotifyMessageUpsert({
          id: "msg-vis-note-3",
          remoteJid: GROUP_JID,
          participant: SENDER_JID,
          text: "Latest allowed note",
          timestamp: 1_700_000_012,
        }),
      );
      await waitForInboundWorkDrained();

      first.sock.ev.emit("messages.upsert", {
        type: "notify",
        messages: [makeMentionedQuestion("msg-vis-q-1", "@123 Summarize?", 1_700_000_013)],
      });
      await vi.waitFor(() => expect(firstSeenHistory).toHaveLength(1), { timeout: 5_000 });
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 25);
      });
      expect(firstSeenHistory).toEqual([
        ["Older allowed note", "Revoked sender note", "Latest allowed note"],
      ]);
    } finally {
      await first.listener.close();
    }

    await releasePendingForImmediateReplay(queue);

    // After restart: tighten historyLimit to 2 and revoke +111 under allowlist visibility.
    const tightenedCfg = makeGroupConfig({
      groupHistoryLimit: 2,
      contextVisibility: "allowlist",
      groupAllowFrom: ["+123", "+222"],
    });
    mockLoadConfig.mockReturnValue(tightenedCfg);

    const recoveredHistories: Array<string[] | undefined> = [];
    const secondOnMessage = createWebOnMessageHandler({
      cfg: tightenedCfg,
      buildContext: buildChannelInboundEventContext,
      replyLogger: getChildLogger({ module: "restart-group-history-vis-2" }),
      verbose: false,
      connectionId: "conn-vis-2",
      maxMediaBytes: 1024 * 1024,
      groupHistoryLimit: 2,
      groupHistories: new Map(),
      groupMemberNames: new Map(),
      backgroundTasks: new Set(),
      replyResolver: vi.fn(async () => undefined),
      dispatchReplyFromConfig: vi.fn(async ({ ctx, replyOptions }) => {
        await replyOptions?.turnAdoptionLifecycle?.onAdopted();
        recoveredHistories.push(ctx.InboundHistory?.map((entry) => entry.body));
        return { queuedFinal: false, counts: { final: 0, block: 0, tool: 0 } };
      }),
    });

    const second = await startInboxMonitor(secondOnMessage, {
      cfg: tightenedCfg,
      debounceMs: 0,
      durableInboundQueue: queue,
    });
    try {
      await vi.waitFor(() => expect(recoveredHistories).toHaveLength(1), { timeout: 5_000 });
      await waitForInboundWorkDrained();

      // Limit=2 drops "Older allowed note"; allowlist drops "+111"'s "Revoked sender note".
      expect(recoveredHistories).toEqual([["Latest allowed note"]]);
    } finally {
      await second.listener.close();
    }
  });

  it("does not replay a dropped deferred question after restart", async () => {
    const cfg = makeGroupConfig({ groupHistoryLimit: 10 });
    mockLoadConfig.mockReturnValue(cfg);
    const queue = createWhatsAppDurableInboundQueue(DEFAULT_ACCOUNT_ID);

    let droppedDone = false;
    const firstOnMessage = createWebOnMessageHandler({
      cfg,
      buildContext: buildChannelInboundEventContext,
      replyLogger: getChildLogger({ module: "restart-group-history-drop-1" }),
      verbose: false,
      connectionId: "conn-drop-1",
      maxMediaBytes: 1024 * 1024,
      groupHistoryLimit: 10,
      groupHistories: new Map(),
      groupMemberNames: new Map(),
      backgroundTasks: new Set(),
      replyResolver: vi.fn(async () => undefined),
      dispatchReplyFromConfig: vi.fn(async ({ replyOptions }) => {
        const lifecycle = replyOptions?.turnAdoptionLifecycle;
        lifecycle?.onDeferred();
        await lifecycle?.onDropped?.("queue-cap-old");
        droppedDone = true;
        return { queuedFinal: false, counts: { final: 0, block: 0, tool: 0 } };
      }),
    });

    const first = await startInboxMonitor(firstOnMessage, {
      cfg,
      debounceMs: 0,
      durableInboundQueue: queue,
    });
    try {
      first.sock.ev.emit(
        "messages.upsert",
        buildNotifyMessageUpsert({
          id: "msg-drop-note-1",
          remoteJid: GROUP_JID,
          participant: SENDER_JID,
          text: "Dropped context note",
          timestamp: 1_700_000_020,
        }),
      );
      await waitForInboundWorkDrained();

      first.sock.ev.emit("messages.upsert", {
        type: "notify",
        messages: [makeMentionedQuestion("msg-drop-q-1", "@123 Dropped?", 1_700_000_021)],
      });
      await vi.waitFor(() => expect(droppedDone).toBe(true), { timeout: 5_000 });
      await waitForInboundWorkDrained();
    } finally {
      await first.listener.close();
    }

    expect(await queue.listPending({ limit: "all" })).toEqual([]);
    expect(await queue.listFailed?.({ limit: "all" })).toHaveLength(1);
  });

  it("restores saved group history for broadcast first-round dispatch after restart", async () => {
    const singleRouteCfg = makeGroupConfig({ groupHistoryLimit: 10 });
    mockLoadConfig.mockReturnValue(singleRouteCfg);
    const queue = createWhatsAppDurableInboundQueue(DEFAULT_ACCOUNT_ID);

    // 1. Before restart, admit the Thursday note and defer the mentioned question so its
    //    admittedGroupHistory is persisted in SQLite on the pending durable ingress claim.
    const firstSeenHistory: Array<string[] | undefined> = [];
    const firstOnMessage = createWebOnMessageHandler({
      cfg: singleRouteCfg,
      buildContext: buildChannelInboundEventContext,
      replyLogger: getChildLogger({ module: "restart-group-history-broadcast-1" }),
      verbose: false,
      connectionId: "conn-bcast-1",
      maxMediaBytes: 1024 * 1024,
      groupHistoryLimit: 10,
      groupHistories: new Map(),
      groupMemberNames: new Map(),
      backgroundTasks: new Set(),
      replyResolver: vi.fn(async () => undefined),
      dispatchReplyFromConfig: vi.fn(async ({ ctx, replyOptions }) => {
        firstSeenHistory.push(ctx.InboundHistory?.map((entry) => entry.body));
        const lifecycle = replyOptions?.turnAdoptionLifecycle;
        lifecycle?.onDeferred();
        lifecycle?.abortSignal?.addEventListener(
          "abort",
          () => {
            void lifecycle.onAbandoned();
          },
          { once: true },
        );
        return { queuedFinal: false, counts: { final: 0, block: 0, tool: 0 } };
      }),
    });

    const first = await startInboxMonitor(firstOnMessage, {
      cfg: singleRouteCfg,
      debounceMs: 0,
      durableInboundQueue: queue,
    });
    try {
      first.sock.ev.emit(
        "messages.upsert",
        buildNotifyMessageUpsert({
          id: "msg-bcast-note-1",
          remoteJid: GROUP_JID,
          participant: SENDER_JID,
          text: "Delivery note: Thursday",
          timestamp: 1_700_000_030,
        }),
      );
      await waitForInboundWorkDrained();

      first.sock.ev.emit("messages.upsert", {
        type: "notify",
        messages: [
          makeMentionedQuestion("msg-bcast-q-1", "@123 When is the delivery?", 1_700_000_031),
        ],
      });
      await vi.waitFor(() => expect(firstSeenHistory).toHaveLength(1), { timeout: 5_000 });
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 25);
      });
    } finally {
      await first.listener.close();
    }

    const pending = await releasePendingForImmediateReplay(queue);
    expect(pending).toHaveLength(1);
    expect(pending[0]?.metadata?.admittedGroupHistory).toEqual([
      expect.objectContaining({ body: "Delivery note: Thursday" }),
    ]);

    // 2. After restart with a configured broadcast route and an empty in-memory groupHistories map,
    //    round-1 broadcast dispatches must restore the saved Thursday note.
    const broadcastCfg = {
      ...singleRouteCfg,
      agents: {
        list: [
          { id: "main", default: true, name: "Main" },
          { id: "backup", name: "Backup" },
        ],
      },
      broadcast: {
        strategy: "sequential",
        [GROUP_JID]: ["main", "backup"],
      },
    } as unknown as OpenClawConfig;
    mockLoadConfig.mockReturnValue(broadcastCfg);

    const recoveredDispatches: Array<{ sessionKey?: string; body?: string; history?: string[] }> =
      [];
    const secondOnMessage = createWebOnMessageHandler({
      cfg: broadcastCfg,
      buildContext: buildChannelInboundEventContext,
      replyLogger: getChildLogger({ module: "restart-group-history-broadcast-2" }),
      verbose: false,
      connectionId: "conn-bcast-2",
      maxMediaBytes: 1024 * 1024,
      groupHistoryLimit: 10,
      groupHistories: new Map(),
      groupMemberNames: new Map(),
      backgroundTasks: new Set(),
      replyResolver: vi.fn(async () => undefined),
      dispatchReplyFromConfig: vi.fn(async ({ ctx }) => {
        recoveredDispatches.push({
          sessionKey: ctx.SessionKey,
          body: ctx.Body,
          history: ctx.InboundHistory?.map((entry) => entry.body),
        });
        return { queuedFinal: false, counts: { final: 0, block: 0, tool: 0 } };
      }),
    });

    const second = await startInboxMonitor(secondOnMessage, {
      cfg: broadcastCfg,
      debounceMs: 0,
      durableInboundQueue: queue,
    });
    try {
      await vi.waitFor(() => expect(recoveredDispatches).toHaveLength(2), { timeout: 5_000 });
      await waitForInboundWorkDrained();

      expect(recoveredDispatches.map((entry) => entry.history)).toEqual([
        ["Delivery note: Thursday"],
        ["Delivery note: Thursday"],
      ]);
      for (const entry of recoveredDispatches) {
        expect(entry.body).toContain("Delivery note: Thursday");
        expect(entry.body).toContain("@123 When is the delivery?");
      }
      expect(await queue.listPending({ limit: "all" })).toEqual([]);
    } finally {
      await second.listener.close();
    }
  });

  it("merges saved group histories when multiple deferred questions replay into one debounce batch", async () => {
    const cfg = makeGroupConfig({ groupHistoryLimit: 10 });
    mockLoadConfig.mockReturnValue(cfg);
    const queue = createWhatsAppDurableInboundQueue(DEFAULT_ACCOUNT_ID);

    const firstSeenHistories: Array<string[] | undefined> = [];
    const firstOnMessage = createWebOnMessageHandler({
      cfg,
      buildContext: buildChannelInboundEventContext,
      replyLogger: getChildLogger({ module: "restart-group-history-batch-1" }),
      verbose: false,
      connectionId: "conn-batch-1",
      maxMediaBytes: 1024 * 1024,
      groupHistoryLimit: 10,
      groupHistories: new Map(),
      groupMemberNames: new Map(),
      backgroundTasks: new Set(),
      replyResolver: vi.fn(async () => undefined),
      dispatchReplyFromConfig: vi.fn(async ({ ctx, replyOptions }) => {
        firstSeenHistories.push(ctx.InboundHistory?.map((entry) => entry.body));
        const lifecycle = replyOptions?.turnAdoptionLifecycle;
        lifecycle?.onDeferred();
        lifecycle?.abortSignal?.addEventListener(
          "abort",
          () => {
            void lifecycle.onAbandoned();
          },
          { once: true },
        );
        return { queuedFinal: false, counts: { final: 0, block: 0, tool: 0 } };
      }),
    });

    const first = await startInboxMonitor(firstOnMessage, {
      cfg,
      debounceMs: 0,
      durableInboundQueue: queue,
    });
    try {
      // Window 1: Delivery note -> Question A deferred.
      first.sock.ev.emit(
        "messages.upsert",
        buildNotifyMessageUpsert({
          id: "msg-batch-note-1",
          remoteJid: GROUP_JID,
          participant: SENDER_JID,
          text: "Delivery: Thursday",
          timestamp: 1_700_000_040,
        }),
      );
      await waitForInboundWorkDrained();
      first.sock.ev.emit("messages.upsert", {
        type: "notify",
        messages: [makeMentionedQuestion("msg-batch-q-a", "@123 When is delivery?", 1_700_000_041)],
      });
      await vi.waitFor(() => expect(firstSeenHistories).toHaveLength(1), { timeout: 5_000 });

      // Window 2: Gate code note -> Question B deferred.
      first.sock.ev.emit(
        "messages.upsert",
        buildNotifyMessageUpsert({
          id: "msg-batch-note-2",
          remoteJid: GROUP_JID,
          participant: SENDER_JID,
          text: "Gate code: 4821",
          timestamp: 1_700_000_042,
        }),
      );
      await waitForInboundWorkDrained();
      first.sock.ev.emit("messages.upsert", {
        type: "notify",
        messages: [makeMentionedQuestion("msg-batch-q-b", "@123 What is the code?", 1_700_000_043)],
      });
      await vi.waitFor(() => expect(firstSeenHistories).toHaveLength(2), { timeout: 5_000 });
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 25);
      });
    } finally {
      await first.listener.close();
    }

    const pending = await releasePendingForImmediateReplay(queue);
    expect(pending).toHaveLength(2);

    // After restart with nonzero debounce, both deferred questions replay into one combined batch.
    const recoveredBodies: string[] = [];
    const recoveredHistories: Array<string[] | undefined> = [];
    const secondOnMessage = createWebOnMessageHandler({
      cfg,
      buildContext: buildChannelInboundEventContext,
      replyLogger: getChildLogger({ module: "restart-group-history-batch-2" }),
      verbose: false,
      connectionId: "conn-batch-2",
      maxMediaBytes: 1024 * 1024,
      groupHistoryLimit: 10,
      groupHistories: new Map(),
      groupMemberNames: new Map(),
      backgroundTasks: new Set(),
      replyResolver: vi.fn(async () => undefined),
      dispatchReplyFromConfig: vi.fn(async ({ ctx, replyOptions }) => {
        await replyOptions?.turnAdoptionLifecycle?.onAdopted();
        recoveredBodies.push(ctx.Body ?? "");
        recoveredHistories.push(ctx.InboundHistory?.map((entry) => entry.body));
        return { queuedFinal: false, counts: { final: 0, block: 0, tool: 0 } };
      }),
    });

    const second = await startInboxMonitor(secondOnMessage, {
      cfg,
      debounceMs: 60,
      durableInboundQueue: queue,
    });
    try {
      await vi.waitFor(() => expect(recoveredHistories).toHaveLength(1), { timeout: 5_000 });
      await waitForInboundWorkDrained();

      expect(recoveredHistories).toEqual([["Delivery: Thursday", "Gate code: 4821"]]);
      expect(recoveredBodies[0]).toContain("Delivery: Thursday");
      expect(recoveredBodies[0]).toContain("Gate code: 4821");
      expect(recoveredBodies[0]).toContain("@123 When is delivery?");
      expect(recoveredBodies[0]).toContain("@123 What is the code?");
      expect(await queue.listPending({ limit: "all" })).toEqual([]);
    } finally {
      await second.listener.close();
    }
  });

  it("checkpoints carried history transferred from an evicted question across restart", async () => {
    const cfg = makeGroupConfig({ groupHistoryLimit: 10 });
    mockLoadConfig.mockReturnValue(cfg);
    const queue = createWhatsAppDurableInboundQueue(DEFAULT_ACCOUNT_ID);
    const sessionKey = `agent:main:whatsapp:group:${GROUP_JID}`;
    clearFollowupQueue(sessionKey);

    const activeOperation = createReplyOperation({
      agentId: "main",
      sessionKey,
      sessionId: "active-session-evict",
      resetTriggered: false,
    });
    let deferredCount = 0;
    const firstOnMessage = createWebOnMessageHandler({
      cfg,
      buildContext: buildChannelInboundEventContext,
      replyLogger: getChildLogger({ module: "restart-group-history-evict-1" }),
      verbose: false,
      connectionId: "conn-evict-1",
      maxMediaBytes: 1024 * 1024,
      groupHistoryLimit: 10,
      groupHistories: new Map(),
      groupMemberNames: new Map(),
      backgroundTasks: new Set(),
      replyResolver: vi.fn(async () => undefined),
      dispatchReplyFromConfig: vi.fn(async ({ ctx, replyOptions }) => {
        const { text, pendingGroupHistory } = buildInboundUserContext(
          ctx,
          undefined,
          undefined,
          replyOptions?.pendingGroupHistory,
        );
        const run = {
          prompt: ctx.Body ?? "",
          enqueuedAt: Date.now(),
          originatingChannel: "whatsapp" as const,
          originatingTo: GROUP_JID,
          originatingChatType: "group" as const,
          currentInboundContext: { text },
          turnAdoptionLifecycle: replyOptions?.turnAdoptionLifecycle,
          run: {
            agentId: "main",
            agentDir: tempStateDir!,
            sessionId: "active-session-evict",
            sessionKey,
            messageProvider: "whatsapp" as const,
            sessionFile: path.join(tempStateDir!, "session.jsonl"),
            workspaceDir: tempStateDir!,
            config: cfg,
            provider: "test",
            model: "test-model",
            timeoutMs: 30_000,
            blockReplyBreak: "text_end" as const,
          },
        };
        bindQueuedGroupHistory(run, pendingGroupHistory);
        enqueueFollowupRun(sessionKey, run, {
          mode: "followup",
          cap: 1,
          dropPolicy: "old",
          debounceMs: 0,
        });
        const lifecycle = replyOptions?.turnAdoptionLifecycle;
        lifecycle?.abortSignal?.addEventListener(
          "abort",
          () => {
            void lifecycle.onAbandoned();
          },
          { once: true },
        );
        deferredCount += 1;
        return { queuedFinal: false, counts: { final: 0, block: 0, tool: 0 } };
      }),
    });

    const first = await startInboxMonitor(firstOnMessage, {
      cfg,
      debounceMs: 0,
      durableInboundQueue: queue,
    });
    try {
      // 1. Quiet note -> deferred question A captures "Delivery: Thursday".
      first.sock.ev.emit(
        "messages.upsert",
        buildNotifyMessageUpsert({
          id: "msg-evict-note-1",
          remoteJid: GROUP_JID,
          participant: SENDER_JID,
          text: "Delivery: Thursday",
          timestamp: 1_700_000_050,
        }),
      );
      await waitForInboundWorkDrained();

      first.sock.ev.emit("messages.upsert", {
        type: "notify",
        messages: [makeMentionedQuestion("msg-evict-q-a", "@123 Question A?", 1_700_000_051)],
      });
      await vi.waitFor(() => expect(deferredCount).toBe(1), { timeout: 5_000 });

      // 2. Question B arrives with no new quiet message -> cap=1 evicts A and carries A's history into B.
      first.sock.ev.emit("messages.upsert", {
        type: "notify",
        messages: [makeMentionedQuestion("msg-evict-q-b", "@123 Question B?", 1_700_000_052)],
      });
      await vi.waitFor(() => expect(deferredCount).toBe(2), { timeout: 5_000 });
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 25);
      });
    } finally {
      activeOperation.complete();
      await first.listener.close();
      clearFollowupQueue(sessionKey);
    }

    const pending = await releasePendingForImmediateReplay(queue);
    expect(pending).toHaveLength(1);
    expect(pending[0]?.metadata?.admittedGroupHistory).toEqual([
      expect.objectContaining({ body: "Delivery: Thursday" }),
    ]);

    // 3. After restart with empty groupHistories, survivor B recovers "Delivery: Thursday".
    const recoveredBodies: string[] = [];
    const recoveredHistories: Array<string[] | undefined> = [];
    const secondOnMessage = createWebOnMessageHandler({
      cfg,
      buildContext: buildChannelInboundEventContext,
      replyLogger: getChildLogger({ module: "restart-group-history-evict-2" }),
      verbose: false,
      connectionId: "conn-evict-2",
      maxMediaBytes: 1024 * 1024,
      groupHistoryLimit: 10,
      groupHistories: new Map(),
      groupMemberNames: new Map(),
      backgroundTasks: new Set(),
      replyResolver: vi.fn(async () => undefined),
      dispatchReplyFromConfig: vi.fn(async ({ ctx, replyOptions }) => {
        await replyOptions?.turnAdoptionLifecycle?.onAdopted();
        recoveredBodies.push(ctx.Body ?? "");
        recoveredHistories.push(ctx.InboundHistory?.map((entry) => entry.body));
        return { queuedFinal: false, counts: { final: 0, block: 0, tool: 0 } };
      }),
    });

    const second = await startInboxMonitor(secondOnMessage, {
      cfg,
      debounceMs: 0,
      durableInboundQueue: queue,
    });
    try {
      await vi.waitFor(() => expect(recoveredHistories).toHaveLength(1), { timeout: 5_000 });
      await waitForInboundWorkDrained();

      expect(recoveredHistories).toEqual([["Delivery: Thursday"]]);
      expect(recoveredBodies[0]).toContain("Delivery: Thursday");
      expect(recoveredBodies[0]).toContain("@123 Question B?");
      expect(await queue.listPending({ limit: "all" })).toEqual([]);
    } finally {
      await second.listener.close();
    }
  });
});
