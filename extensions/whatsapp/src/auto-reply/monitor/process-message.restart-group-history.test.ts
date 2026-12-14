import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildChannelInboundEventContext } from "openclaw/plugin-sdk/channel-inbound";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { HistoryEntry } from "openclaw/plugin-sdk/reply-history";
import { getChildLogger } from "openclaw/plugin-sdk/runtime-env";
import { closeOpenClawAgentDatabasesAsync } from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createWhatsAppDurableInboundQueue,
  type WhatsAppDurableInboundQueue,
} from "../../inbound/durable-receive.js";
import {
  buildNotifyMessageUpsert,
  installWebMonitorInboxUnitTestHooks,
  mockLoadConfig,
  startInboxMonitor,
  waitForInboundWorkDrained,
} from "../../monitor-inbox.test-harness.js";
import { lookupInboundMessageMeta } from "../../quoted-message.js";
import { getWhatsAppRuntime } from "../../runtime.js";
import {
  recordGroupHistory,
  restoreGroupHistory,
  snapshotGroupHistory,
  type GroupHistoryEntry,
} from "./inbound-context.js";
import { createWebOnMessageHandler } from "./on-message.js";

installWebMonitorInboxUnitTestHooks();

let prevStateDir: string | undefined;
let tempStateDir: string | undefined;

beforeEach(() => {
  prevStateDir = process.env.OPENCLAW_STATE_DIR;
  tempStateDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-wa-restart-history-"));
  process.env.OPENCLAW_STATE_DIR = tempStateDir;
});

afterEach(async () => {
  if (prevStateDir === undefined) {
    delete process.env.OPENCLAW_STATE_DIR;
  } else {
    process.env.OPENCLAW_STATE_DIR = prevStateDir;
  }
  if (tempStateDir) {
    await closeOpenClawAgentDatabasesAsync(tempStateDir);
    fs.rmSync(tempStateDir, { recursive: true, force: true });
    tempStateDir = undefined;
  }
});

const GROUP_JID = "501@g.us";
const SENDER_JID = "222@s.whatsapp.net";
const OTHER_SENDER_JID = "111@s.whatsapp.net";
const SELF_JID = "123@s.whatsapp.net";
const NO_REPLY = { queuedFinal: false, counts: { final: 0, block: 0, tool: 0 } };

type Dispatch = NonNullable<
  Parameters<typeof createWebOnMessageHandler>[0]["dispatchReplyFromConfig"]
>;
type Monitor = Awaited<ReturnType<typeof startMonitor>>;
type Recovered = { body: string; history?: string[] };

function createTestDurableInboundQueue(): WhatsAppDurableInboundQueue {
  using resolveStateDir = vi.spyOn(getWhatsAppRuntime().state, "resolveStateDir");
  resolveStateDir.mockReturnValue(tempStateDir!);
  return createWhatsAppDurableInboundQueue(randomUUID());
}

function tieReceiptTimes(
  queue: WhatsAppDurableInboundQueue,
  receivedAt = Date.now(),
): WhatsAppDurableInboundQueue {
  return {
    ...queue,
    enqueue: (id, payload, options) => queue.enqueue(id, payload, { ...options, receivedAt }),
    enqueueAndClaim: (id, payload, options) =>
      queue.enqueueAndClaim!(id, payload, { ...options, receivedAt }),
  };
}

let connectionCount = 0;

function makeGroupConfig(
  overrides: {
    groupHistoryLimit?: number;
    contextVisibility?: "all" | "allowlist" | "allowlist_quote";
    groupAllowFrom?: string[];
  } = {},
): OpenClawConfig {
  return {
    session: { store: path.join(tempStateDir!, "sessions.json") },
    channels: {
      whatsapp: {
        groupPolicy: "allowlist",
        groupAllowFrom: overrides.groupAllowFrom ?? ["+123", "+111", "+222"],
        historyLimit: overrides.groupHistoryLimit ?? 10,
        ...(overrides.contextVisibility ? { contextVisibility: overrides.contextVisibility } : {}),
        groups: { "*": { requireMention: true } },
      },
    },
  };
}

async function startMonitor(
  cfg: OpenClawConfig,
  queue: WhatsAppDurableInboundQueue,
  dispatch: Dispatch,
  options: {
    groupHistoryLimit?: number;
    debounceMs?: number;
    groupHistories?: Parameters<typeof createWebOnMessageHandler>[0]["groupHistories"];
  } = {},
) {
  mockLoadConfig.mockReturnValue(cfg);
  const backgroundTasks = new Set<Promise<unknown>>();
  const onMessage = createWebOnMessageHandler({
    cfg,
    buildContext: buildChannelInboundEventContext,
    replyLogger: getChildLogger({ module: "restart-group-history" }),
    verbose: false,
    connectionId: `conn-${++connectionCount}`,
    maxMediaBytes: 1024 * 1024,
    groupHistoryLimit: options.groupHistoryLimit ?? 10,
    groupHistories: options.groupHistories ?? new Map(),
    groupMemberNames: new Map(),
    backgroundTasks,
    replyResolver: vi.fn(async () => undefined),
    dispatchReplyFromConfig: vi.fn(dispatch),
  });
  const inbox = await startInboxMonitor(onMessage, {
    cfg,
    debounceMs: options.debounceMs ?? 0,
    durableInboundQueue: queue,
  });
  return {
    sock: inbox.sock,
    listener: {
      ...inbox.listener,
      close: async () => {
        await inbox.listener.close();
        await Promise.allSettled(backgroundTasks);
      },
    },
  };
}

function deferTurns(seen: Array<string[] | undefined>, retain = true): Dispatch {
  return async ({ ctx, replyOptions }) => {
    seen.push(ctx.InboundHistory?.map((entry) => entry.body));
    const lifecycle = replyOptions?.turnAdoptionLifecycle;
    lifecycle?.onDeferred?.();
    if (retain) {
      replyOptions?.pendingGroupHistory?.retainQueuedRows?.(
        () => ctx.InboundHistory ?? [],
        lifecycle!.abortSignal!,
      );
    }
    lifecycle?.abortSignal?.addEventListener("abort", () => void lifecycle.onAbandoned?.(), {
      once: true,
    });
    return NO_REPLY;
  };
}

async function sendNote(
  monitor: Monitor,
  id: string,
  text: string,
  timestamp: number,
  participant = SENDER_JID,
) {
  emitNote(monitor, id, text, timestamp, participant);
  await waitForInboundWorkDrained();
}

function emitNote(
  monitor: Monitor,
  id: string,
  text: string,
  timestamp: number,
  participant = SENDER_JID,
) {
  monitor.sock.ev.emit(
    "messages.upsert",
    buildNotifyMessageUpsert({ id, remoteJid: GROUP_JID, participant, text, timestamp }),
  );
}

async function waitForClaims(queue: WhatsAppDurableInboundQueue, count: number) {
  await vi.waitFor(async () => expect(await queue.listClaims()).toHaveLength(count), {
    timeout: 5_000,
  });
}

function sendQuestion(monitor: Monitor, id: string, text: string, timestamp: number) {
  monitor.sock.ev.emit("messages.upsert", {
    type: "notify",
    messages: [
      {
        ...buildNotifyMessageUpsert({
          id,
          remoteJid: GROUP_JID,
          participant: SENDER_JID,
          text: "",
          timestamp,
        }).messages[0]!,
        message: {
          extendedTextMessage: { text, contextInfo: { mentionedJid: [SELF_JID] } },
        },
      },
    ],
  });
}

function sendQuietEdit(monitor: Monitor, target: string, participant: string, day = "Friday") {
  sendGroupEdit(
    monitor,
    target,
    participant,
    { conversation: `Delivery: ${day}` },
    day === "Friday" ? 1_700_000_047 : 1_700_000_048,
  );
}

function sendGroupEdit(
  monitor: Monitor,
  target: string,
  participant: string,
  editedMessage:
    | { conversation: string }
    | { extendedTextMessage: { text: string; contextInfo: { mentionedJid: string[] } } },
  timestamp: number,
) {
  monitor.sock.ev.emit("messages.upsert", {
    type: "notify",
    messages: [
      {
        key: {
          id: `${target}-update-${timestamp}`,
          remoteJid: GROUP_JID,
          fromMe: false,
          participant,
        },
        messageTimestamp: timestamp,
        message: {
          editedMessage: {
            message: {
              protocolMessage: {
                type: 14,
                key: { id: target },
                editedMessage,
              },
            },
          },
        },
      },
    ],
  });
}

async function restartAndRecover(
  cfg: OpenClawConfig,
  queue: WhatsAppDurableInboundQueue,
  expectedDispatches: number,
  options: {
    groupHistoryLimit?: number;
    debounceMs?: number;
    duringReplay?: (monitor: Monitor) => void;
    afterReplay?: (monitor: Monitor) => void | Promise<void>;
  } = {},
) {
  const pending = await queue.listPending({ limit: "all" });
  const recovered: Recovered[] = [];
  const monitor = await startMonitor(
    cfg,
    queue,
    async ({ ctx, replyOptions }) => {
      await replyOptions?.turnAdoptionLifecycle?.onAdopted?.();
      recovered.push({
        body: ctx.Body ?? "",
        history: ctx.InboundHistory?.map((entry) => entry.body),
      });
      return NO_REPLY;
    },
    options,
  );
  try {
    options.duringReplay?.(monitor);
    await vi.waitFor(() => expect(recovered).toHaveLength(expectedDispatches), {
      timeout: 5_000,
    });
    await waitForInboundWorkDrained();
    if (options.afterReplay) {
      await options.afterReplay(monitor);
      await vi.waitFor(() => expect(recovered).toHaveLength(expectedDispatches + 1), {
        timeout: 5_000,
      });
      await waitForInboundWorkDrained();
    }
    expect(await queue.listPending({ limit: "all" })).toEqual([]);
  } finally {
    await monitor.listener.close();
  }
  return { pending, recovered };
}

describe("WhatsApp queued followup group context across restart", () => {
  it.each([
    { editSender: undefined, expected: "Delivery note: Thursday" },
    { editSender: SENDER_JID, expected: "Delivery: Friday" },
    { editSender: OTHER_SENDER_JID, expected: "Delivery note: Thursday" },
  ])(
    "renders a deferred question once after restart with edit sender $editSender",
    async ({ editSender, expected }) => {
      const cfg = makeGroupConfig();
      const queue = createTestDurableInboundQueue();
      const seen: Array<string[] | undefined> = [];
      const first = await startMonitor(cfg, queue, deferTurns(seen));
      try {
        await sendNote(first, "msg-note-1", "Delivery note: Thursday", 1_700_000_001);
        sendQuestion(first, "msg-question-1", "@123 When is the delivery?", 1_700_000_002);
        await waitForInboundWorkDrained();
        expect(seen).toEqual([["Delivery note: Thursday"]]);
      } finally {
        await first.listener.close();
      }

      const { pending, recovered } = await restartAndRecover(
        cfg,
        queue,
        1,
        editSender
          ? {
              debounceMs: 500,
              duringReplay: (monitor) => sendQuietEdit(monitor, "msg-note-1", editSender),
            }
          : {},
      );

      expect(pending.map((row) => row.metadata?.admittedGroupHistory?.map((e) => e.body))).toEqual([
        ["Delivery note: Thursday"],
      ]);
      expect(recovered.map((entry) => entry.history)).toEqual([[expected]]);
      expect(recovered[0]?.body).toContain(expected);
      expect(recovered[0]?.body).toContain("@123 When is the delivery?");
    },
  );

  it.each([
    { note: "Delivery Thursday", draft: "draft", buffered: false },
    { note: undefined, draft: "draft", buffered: false },
    { note: "Delivery Thursday", draft: "draft-1", buffered: true },
    { note: undefined, draft: "draft-2", buffered: true },
  ])(
    "replays only the deferred native mention edit for $draft with prior note $note",
    async ({ note, draft, buffered }) => {
      const cfg = makeGroupConfig();
      const queue = createTestDurableInboundQueue();
      const seen: Array<string[] | undefined> = [];
      const first = await startMonitor(
        cfg,
        buffered ? tieReceiptTimes(queue) : queue,
        deferTurns(seen),
        { debounceMs: buffered ? 500 : 0 },
      );
      const question = {
        extendedTextMessage: {
          text: "@123 When is delivery?",
          contextInfo: { mentionedJid: [SELF_JID] },
        },
      };
      try {
        if (note) {
          await sendNote(first, "note", note, 1_700_000_001);
        }
        if (buffered) {
          emitNote(first, draft, "Draft", 1_700_000_002);
          await waitForClaims(queue, 1);
        } else {
          await sendNote(first, draft, "Draft", 1_700_000_002);
        }
        sendGroupEdit(first, draft, SENDER_JID, question, 1_700_000_003);
        await waitForInboundWorkDrained();
        expect(seen).toEqual([note ? [note] : undefined]);
      } finally {
        await first.listener.close();
      }
      {
        using now = vi.spyOn(Date, "now");
        now.mockReturnValue(Date.now() + 60 * 60 * 1000);
        expect(lookupInboundMessageMeta("default", GROUP_JID, draft)).toBeUndefined();
      }
      const { pending, recovered } = await restartAndRecover(cfg, queue, 1, {
        duringReplay: (monitor) =>
          sendGroupEdit(
            monitor,
            "missing",
            SENDER_JID,
            { extendedTextMessage: { ...question.extendedTextMessage, text: "@123 Ignore me" } },
            1_700_000_004,
          ),
      });
      expect(lookupInboundMessageMeta("default", GROUP_JID, draft)).toMatchObject({
        body: question.extendedTextMessage.text,
        participant: SENDER_JID,
      });
      expect(lookupInboundMessageMeta("default", GROUP_JID, "missing")).toBeUndefined();
      expect(pending).toHaveLength(1);
      expect(pending[0]?.metadata?.admittedGroupHistory?.map((row) => row.body)).toEqual(
        note ? [note] : [],
      );
      expect(recovered[0]?.history).toEqual(seen[0]);
      expect(recovered[0]?.body).toContain("@123 When is delivery?");
      expect(recovered[0]?.body).not.toContain("Draft");
    },
  );

  it.each([1, 2])(
    "keeps a delayed note within limit %i during overlapping replay",
    async (groupHistoryLimit) => {
      const sibling = groupHistoryLimit === 2;
      const cfg = makeGroupConfig({ groupHistoryLimit });
      const queue = createTestDurableInboundQueue();
      const seen: Array<string[] | undefined> = [];
      const first = await startMonitor(cfg, queue, deferTurns(seen), {
        groupHistoryLimit,
        debounceMs: sibling ? 500 : 0,
      });
      try {
        await sendNote(first, "first-note", "Thursday", 1_700_000_020);
        sendQuestion(first, "first-question", "@123 Day?", 1_700_000_021);
        await waitForInboundWorkDrained();
        await sendNote(first, "late-note", "Friday", 1_700_000_010);
        if (sibling) {
          emitNote(first, "sibling", "One more thing", 1_700_000_021);
          await waitForClaims(queue, 2);
        }
        sendQuestion(first, "next-question", "@123 Which day?", 1_700_000_022);
        await waitForInboundWorkDrained();
        expect(seen).toEqual([["Thursday"], ["Friday"]]);
      } finally {
        await first.listener.close();
      }
      const replayed: Array<string[] | undefined> = [];
      const defer = deferTurns(replayed);
      const resume = Promise.withResolvers<void>();
      const second = await startMonitor(
        cfg,
        queue,
        async (params) => {
          const result = await defer(params);
          if (replayed.length === 1) {
            await resume.promise;
          }
          return result;
        },
        { groupHistoryLimit },
      );
      try {
        await vi.waitFor(() => expect(replayed).toHaveLength(2), { timeout: 5000 });
        resume.resolve();
        await waitForInboundWorkDrained();
        const expected = sibling ? [["Thursday"], ["Friday", "One more thing"]] : seen;
        expect(replayed).toEqual(expected);
        expect(
          (await queue.listClaims()).map((claim) =>
            claim.metadata?.admittedGroupHistory?.map((entry) => entry.body),
          ),
        ).toEqual(expected);
      } finally {
        resume.resolve();
        await second.listener.close();
      }
    },
  );

  it("enforces history limits and context visibility when restoring admitted group context", async () => {
    const queue = createTestDurableInboundQueue();
    const seen: Array<string[] | undefined> = [];
    const first = await startMonitor(
      makeGroupConfig({ contextVisibility: "all" }),
      queue,
      deferTurns(seen),
    );
    try {
      await sendNote(first, "msg-vis-note-1", "Older allowed note", 1_700_000_010);
      await sendNote(
        first,
        "msg-vis-note-2",
        "Revoked sender note",
        1_700_000_011,
        OTHER_SENDER_JID,
      );
      await sendNote(first, "msg-vis-note-3", "Latest allowed note", 1_700_000_012);
      sendQuestion(first, "msg-vis-q-1", "@123 Summarize?", 1_700_000_013);
      await waitForInboundWorkDrained();
      expect(seen).toEqual([["Older allowed note", "Revoked sender note", "Latest allowed note"]]);
    } finally {
      await first.listener.close();
    }

    const tightenedCfg = makeGroupConfig({
      groupHistoryLimit: 2,
      contextVisibility: "allowlist",
      groupAllowFrom: ["+123", "+222"],
    });
    const { recovered } = await restartAndRecover(tightenedCfg, queue, 1, {
      groupHistoryLimit: 2,
    });

    expect(recovered.map((entry) => entry.history)).toEqual([["Latest allowed note"]]);
  });

  it("does not replay a dropped deferred question after restart", async () => {
    const queue = createTestDurableInboundQueue();
    let droppedDone = false;
    const first = await startMonitor(makeGroupConfig(), queue, async ({ replyOptions }) => {
      const lifecycle = replyOptions?.turnAdoptionLifecycle;
      lifecycle?.onDeferred?.();
      lifecycle?.abortSignal?.addEventListener("abort", () => void lifecycle.onAbandoned?.(), {
        once: true,
      });
      await lifecycle?.onDropped?.("queue-cap-old");
      droppedDone = true;
      return NO_REPLY;
    });
    try {
      await sendNote(first, "msg-drop-note-1", "Dropped context note", 1_700_000_020);
      sendQuestion(first, "msg-drop-q-1", "@123 Dropped?", 1_700_000_021);
      await vi.waitFor(() => expect(droppedDone).toBe(true), { timeout: 5_000 });
      await waitForInboundWorkDrained();
    } finally {
      await first.listener.close();
    }

    expect(await queue.listPending({ limit: "all" })).toEqual([]);
    expect(await queue.listFailed?.({ limit: "all" })).toHaveLength(1);
  });

  it("restores saved group history for broadcast first-round dispatch after restart", async () => {
    const cfg = makeGroupConfig();
    const queue = createTestDurableInboundQueue();
    const seen: Array<string[] | undefined> = [];
    const first = await startMonitor(cfg, queue, deferTurns(seen));
    try {
      await sendNote(first, "msg-bcast-note-1", "Delivery note: Thursday", 1_700_000_030);
      sendQuestion(first, "msg-bcast-q-1", "@123 When is the delivery?", 1_700_000_031);
      await waitForInboundWorkDrained();
      expect(seen).toHaveLength(1);
    } finally {
      await first.listener.close();
    }

    const broadcastCfg = {
      ...cfg,
      agents: {
        list: [
          { id: "main", default: true, name: "Main" },
          { id: "backup", name: "Backup" },
        ],
      },
      broadcast: { strategy: "sequential", [GROUP_JID]: ["main", "backup"] },
    } as OpenClawConfig;
    const { recovered } = await restartAndRecover(broadcastCfg, queue, 2);

    expect(recovered.map((entry) => entry.history)).toEqual([
      ["Delivery note: Thursday"],
      ["Delivery note: Thursday"],
    ]);
    for (const entry of recovered) {
      expect(entry.body).toContain("@123 When is the delivery?");
    }
  });

  async function deferSeparateQuestions() {
    const cfg = makeGroupConfig();
    const queue = createTestDurableInboundQueue();
    const seen: Array<string[] | undefined> = [];
    const first = await startMonitor(cfg, queue, deferTurns(seen));
    try {
      await sendNote(first, "msg-batch-note-1", "Delivery: Thursday", 1_700_000_040);
      sendQuestion(first, "msg-batch-q-a", "@123 When is delivery?", 1_700_000_041);
      await waitForInboundWorkDrained();
      expect(seen).toHaveLength(1);
      await sendNote(first, "msg-batch-note-2", "Gate code: 4821", 1_700_000_042);
      sendQuestion(first, "msg-batch-q-b", "@123 What is the code?", 1_700_000_043);
      await waitForInboundWorkDrained();
      expect(seen).toHaveLength(2);
    } finally {
      await first.listener.close();
    }

    return { cfg, queue };
  }

  it.each([false, true])(
    "keeps only unexpired history when questions regroup and defer again (both expired=%s)",
    async (bothExpired) => {
      const { cfg, queue: source } = await deferSeparateQuestions();
      const queue = createTestDurableInboundQueue();
      const cutoff = Date.now() - 7 * 86_400_000;
      const saved = await source.listPending({ limit: "all" });
      expect(saved).toHaveLength(2);
      const second = bothExpired ? cutoff - 300_000 : cutoff + 600_000;
      for (const [index, row] of saved.entries()) {
        await queue.enqueue(row.id, row.payload, {
          laneKey: row.laneKey,
          metadata: row.metadata,
          receivedAt: index === 0 ? cutoff - 600_000 : second,
        });
      }
      const expected = bothExpired ? undefined : ["Gate code: 4821"];
      const seen: Array<string[] | undefined> = [];
      const monitor = await startMonitor(cfg, queue, deferTurns(seen), { debounceMs: 100 });
      try {
        await waitForInboundWorkDrained();
        expect(seen).toEqual([expected]);
      } finally {
        await monitor.listener.close();
      }

      const { pending, recovered } = await restartAndRecover(cfg, queue, 1, { debounceMs: 100 });
      expect(pending).toHaveLength(2);
      expect(pending[0]?.metadata?.admittedGroupHistory).toEqual([]);
      expect(pending[1]?.metadata?.admittedGroupHistory?.map((row) => row.body)).toEqual(
        expected ?? [],
      );
      expect(recovered.map((entry) => entry.history)).toEqual([expected]);
      expect(recovered[0]?.body).toContain("@123 When is delivery?");
      expect(recovered[0]?.body).toContain("@123 What is the code?");
    },
  );

  it("merges saved group histories when multiple deferred questions replay into one debounce batch", async () => {
    const { cfg, queue } = await deferSeparateQuestions();
    const clear = queue.updateMetadata!.bind(queue);
    let rejectClear = true;
    queue.updateMetadata = async (claim, options) => {
      if (!options.metadata && rejectClear) {
        rejectClear = false;
        throw new Error("transient checkpoint clear failure");
      }
      return clear(claim, options);
    };
    const regrouped: Array<string[] | undefined> = [];
    const second = await startMonitor(cfg, queue, deferTurns(regrouped), { debounceMs: 60 });
    try {
      await vi.waitFor(
        () => expect(regrouped).toEqual([["Delivery: Thursday", "Gate code: 4821"]]),
        { timeout: 5_000 },
      );
      await waitForInboundWorkDrained();
    } finally {
      await second.listener.close();
    }
    expect(rejectClear).toBe(false);
    const { pending, recovered } = await restartAndRecover(cfg, queue, 1, { debounceMs: 60 });
    expect(pending).toHaveLength(2);
    expect(pending[0]?.metadata?.admittedGroupHistory).toHaveLength(2);
    expect(pending[1]?.metadata).toBeUndefined();
    expect(recovered.map((entry) => entry.history)).toEqual([
      ["Delivery: Thursday", "Gate code: 4821"],
    ]);
    expect(recovered[0]?.body).toContain("@123 When is delivery?");
    expect(recovered[0]?.body).toContain("@123 What is the code?");
  });

  async function deferQuestionsWithTwoEdits(questionCount: 1 | 2 = 1) {
    const cfg = makeGroupConfig();
    const queue = createTestDurableInboundQueue();
    const seen: Array<string[] | undefined> = [];
    const first = await startMonitor(cfg, queue, deferTurns(seen), { debounceMs: 500 });
    try {
      await sendNote(first, "msg-replay-note", "Delivery: Thursday", 1_700_000_044);
      sendQuestion(first, "msg-replay-q", "@123 When is delivery?", 1_700_000_045);
      await waitForClaims(queue, 1);
      if (questionCount === 2) {
        sendQuestion(first, "msg-replay-sibling", "@123 Where is delivery?", 1_700_000_044);
        await waitForClaims(queue, 2);
      }
      sendQuietEdit(first, "msg-replay-note", SENDER_JID);
      await waitForInboundWorkDrained();
      expect(seen).toEqual([["Delivery: Friday"]]);
      expect(await queue.listClaims()).toHaveLength(questionCount);
      sendQuietEdit(first, "msg-replay-note", SENDER_JID, "Saturday");
      await waitForInboundWorkDrained();
    } finally {
      await first.listener.close();
    }

    const pending = await queue.listPending({ limit: "all" });
    expect(pending).toHaveLength(questionCount);
    expect(pending[0]?.metadata?.admittedGroupHistory?.map((row) => row.body)).toEqual([
      "Delivery: Saturday",
    ]);
    expect(pending.slice(1).every((row) => row.metadata === undefined)).toBe(true);
    return { cfg, queue, firstQuestion: pending[0]! };
  }

  it("settles the buffered correction once the deferred question saves it", async () => {
    const { cfg, queue } = await deferQuestionsWithTwoEdits();
    const { recovered } = await restartAndRecover(cfg, queue, 1, { debounceMs: 500 });
    expect(recovered.map((entry) => entry.history)).toEqual([["Delivery: Saturday"]]);
    expect(recovered[0]?.body).toContain("@123 When is delivery?");
  });

  it("keeps the latest correction through a second deferral without the original edit", async () => {
    const { cfg, queue } = await deferQuestionsWithTwoEdits();
    const seen: Array<string[] | undefined> = [];
    const second = await startMonitor(cfg, queue, deferTurns(seen), { debounceMs: 0 });
    try {
      await vi.waitFor(() => expect(seen).toHaveLength(1), { timeout: 5_000 });
      await waitForInboundWorkDrained();
      expect(seen).toEqual([["Delivery: Saturday"]]);
    } finally {
      await second.listener.close();
    }

    const { pending, recovered } = await restartAndRecover(cfg, queue, 1);
    expect(pending).toHaveLength(1);
    expect(recovered.map((entry) => entry.history)).toEqual([["Delivery: Saturday"]]);
    expect(recovered[0]?.body).toContain("@123 When is delivery?");
  });

  it("keeps one corrected copy on the first receipt despite reversed message timestamps", async () => {
    const { cfg, queue, firstQuestion } = await deferQuestionsWithTwoEdits(2);
    const firstSaved = Promise.withResolvers<void>();
    const seen: Array<string[] | undefined> = [];
    const second = await startMonitor(
      cfg,
      {
        ...queue,
        async claim(id, options) {
          if (id !== firstQuestion.id) {
            await firstSaved.promise;
          }
          return queue.claim(id, options);
        },
        async updateMetadata(claim, options) {
          const saved = await queue.updateMetadata!(claim, options);
          firstSaved.resolve();
          return saved;
        },
      },
      deferTurns(seen),
      { debounceMs: 500 },
    );
    try {
      await vi.waitFor(() => expect(seen).toHaveLength(2), { timeout: 5_000 });
      await waitForInboundWorkDrained();
      expect(seen).toEqual([["Delivery: Saturday"], undefined]);
    } finally {
      firstSaved.resolve();
      await second.listener.close();
    }

    const { pending, recovered } = await restartAndRecover(cfg, queue, 1, { debounceMs: 500 });
    expect.soft(pending).toHaveLength(2);
    expect(pending[1]?.metadata).toBeUndefined();
    expect(recovered.map((entry) => entry.history)).toEqual([["Delivery: Saturday"]]);
    expect(recovered[0]?.body).toContain("@123 When is delivery?");
    expect(recovered[0]?.body).toContain("@123 Where is delivery?");
  });

  function retainQueuedNote({ ctx, replyOptions }: Parameters<Dispatch>[0]) {
    const entries = ctx.InboundHistory ?? [];
    const read = replyOptions?.pendingGroupHistory?.retainQueuedRows?.(
      () => entries,
      replyOptions.turnAdoptionLifecycle!.abortSignal!,
    );
    return read && (() => read(entries[0]!));
  }

  it("stops reading a restored note that expires while the question waits in memory", async () => {
    const { cfg, queue } = await deferQuestionsWithTwoEdits();
    let read: (() => string) | undefined;
    const defer = deferTurns([], false);
    const monitor = await startMonitor(cfg, queue, async (params) => {
      await defer(params);
      read = retainQueuedNote(params);
      return NO_REPLY;
    });
    try {
      await vi.waitFor(() => expect(read?.()).toBe("Delivery: Saturday"), { timeout: 5_000 });
      await waitForInboundWorkDrained();
      using clock = vi.spyOn(Date, "now");
      clock.mockReturnValue(Date.now() + 7 * 86_400_000);
      expect(read?.()).toBe("");
    } finally {
      await monitor.listener.close();
    }
  });

  it.each(["record", "restore"])(
    "drops expired history before applying a one-note limit on %s",
    (action) => {
      const histories = new Map<string, GroupHistoryEntry[]>();
      const saved = { sender: "Alice", body: "Thursday", historyReceivedAt: Date.now() };
      const unread = { sender: "Bob", body: "Friday" };
      using now = vi.spyOn(Date, "now");
      if (action === "record") {
        restoreGroupHistory(histories, GROUP_JID, [saved], 1);
        now.mockReturnValue(saved.historyReceivedAt + 7 * 86_400_000);
        recordGroupHistory(histories, GROUP_JID, unread, 1, true);
      } else {
        recordGroupHistory(histories, GROUP_JID, unread, 1);
        now.mockReturnValue(saved.historyReceivedAt + 7 * 86_400_000);
        restoreGroupHistory(histories, GROUP_JID, [saved], 1);
      }
      using snapshot = snapshotGroupHistory(histories, GROUP_JID, true, 1);
      expect(snapshot.entries).toEqual([unread]);
    },
  );

  it("keeps a correction in memory until the queue retains the deferred question", async () => {
    const queue = createTestDurableInboundQueue();
    const defer = deferTurns([], false);
    let question: Parameters<Dispatch>[0] | undefined;
    const monitor = await startMonitor(makeGroupConfig(), queue, (params) => {
      question = params;
      return defer(params);
    });
    try {
      await sendNote(monitor, "note", "Delivery: Thursday", 1_700_000_044);
      sendQuestion(monitor, "waiting", "@123 When is delivery?", 1_700_000_045);
      await waitForInboundWorkDrained();
      sendQuietEdit(monitor, "note", SENDER_JID);
      await waitForInboundWorkDrained();
      expect((await queue.listClaims())[0]?.metadata).toBeUndefined();
      expect(retainQueuedNote(question!)?.()).toBe("Delivery: Friday");
      await vi.waitFor(
        async () => {
          const [claim] = await queue.listClaims();
          expect(claim?.metadata?.admittedGroupHistory?.[0]?.body).toBe("Delivery: Friday");
        },
        { timeout: 5_000 },
      );
    } finally {
      await monitor.listener.close();
    }
  });

  it.each(["combined replay", "split replay", "overlapping dispatch"])(
    "keeps Saturday when a Friday edit traveled with another deferred question (%s)",
    async (scenario) => {
      const cfg = makeGroupConfig();
      const queue = createTestDurableInboundQueue();
      const seen: Array<string[] | undefined> = [];
      const defer = deferTurns(seen, scenario !== "overlapping dispatch");
      const resume = Promise.withResolvers<void>();
      let readQueued: (() => string) | undefined;
      const first = await startMonitor(
        cfg,
        queue,
        async (params) => {
          const result = await defer(params);
          if (scenario === "overlapping dispatch" && seen.length === 1) {
            readQueued = retainQueuedNote(params);
            await resume.promise;
          }
          return result;
        },
        { debounceMs: 500 },
      );
      try {
        await sendNote(first, "msg-cross-note", "Delivery: Thursday", 1_700_000_044);
        sendQuestion(first, "msg-cross-a", "@123 When is delivery?", 1_700_000_045);
        if (scenario === "overlapping dispatch") {
          await vi.waitFor(
            async () => {
              expect(readQueued?.()).toBe("Delivery: Thursday");
              const [claim] = await queue.listClaims();
              expect(claim?.metadata?.admittedGroupHistory?.[0]?.body).toBe("Delivery: Thursday");
            },
            { timeout: 5_000 },
          );
        } else {
          await waitForInboundWorkDrained();
        }
        sendQuestion(first, "msg-cross-b", "@123 Where is delivery?", 1_700_000_046);
        await waitForClaims(queue, 2);
        sendQuietEdit(first, "msg-cross-note", SENDER_JID);
        if (readQueued) {
          await vi.waitFor(() => expect(readQueued?.()).toBe("Delivery: Friday"), {
            timeout: 5_000,
          });
          resume.resolve();
        }
        await waitForInboundWorkDrained();
        expect(seen).toEqual([["Delivery: Thursday"], undefined]);
        expect((await queue.listClaims())[0]?.metadata?.admittedGroupHistory?.[0]?.body).toBe(
          "Delivery: Friday",
        );
        sendQuietEdit(first, "msg-cross-note", SENDER_JID, "Saturday");
        await waitForInboundWorkDrained();
        const claims = await queue.listClaims();
        expect(claims[0]?.metadata?.admittedGroupHistory?.[0]?.body).toBe("Delivery: Saturday");
        expect.soft(claims).toHaveLength(2);
      } finally {
        resume.resolve();
        await first.listener.close();
      }

      if (scenario === "split replay") {
        const deferred: Array<string[] | undefined> = [];
        const second = await startMonitor(cfg, queue, deferTurns(deferred), { debounceMs: 0 });
        try {
          await vi.waitFor(() => expect(deferred).toHaveLength(2), { timeout: 5_000 });
          await waitForInboundWorkDrained();
          expect(deferred).toEqual([["Delivery: Saturday"], undefined]);
        } finally {
          await second.listener.close();
        }
      }

      const { recovered } = await restartAndRecover(cfg, queue, 1, { debounceMs: 500 });
      expect(recovered.map((entry) => entry.history)).toEqual([["Delivery: Saturday"]]);
      expect(recovered[0]?.body).toContain("@123 When is delivery?");
      expect(recovered[0]?.body).toContain("@123 Where is delivery?");
    },
  );

  it("saves a queued edit that arrives while the first checkpoint write is pending", async () => {
    const cfg = makeGroupConfig();
    const queue = createTestDurableInboundQueue();
    const update = queue.updateMetadata!.bind(queue);
    const saving = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    queue.updateMetadata = async (claim, options) => {
      const snapshot = structuredClone(options);
      if (snapshot.metadata?.admittedGroupHistory?.[0]?.body === "Delivery: Thursday") {
        saving.resolve();
        await resume.promise;
      }
      return update(claim, snapshot);
    };
    let readQueued: (() => string) | undefined;
    const defer = deferTurns([], false);
    const first = await startMonitor(cfg, queue, async (params) => {
      const result = await defer(params);
      readQueued = retainQueuedNote(params);
      return result;
    });
    try {
      await sendNote(first, "msg-saving-note", "Delivery: Thursday", 1_700_000_045);
      sendQuestion(first, "msg-saving-q", "@123 When is delivery?", 1_700_000_046);
      await saving.promise;
      sendQuietEdit(first, "msg-saving-note", SENDER_JID);
      await vi.waitFor(() => expect(readQueued?.()).toBe("Delivery: Friday"), { timeout: 5_000 });
      resume.resolve();
      await waitForInboundWorkDrained();
    } finally {
      resume.resolve();
      await first.listener.close();
    }

    const { recovered } = await restartAndRecover(cfg, queue, 1);
    expect(recovered.map((entry) => entry.history)).toEqual([["Delivery: Friday"]]);
  });

  it.each([false, true])(
    "dispatches a matched mention edit even if both history writes fail (stall retry=%s)",
    async (stall) => {
      const queue = createTestDurableInboundQueue();
      const update = queue.updateMetadata!.bind(queue);
      const resume = Promise.withResolvers<void>();
      const text = "@123 Is Friday confirmed?";
      const note = "msg-edit-mention";
      let attempts = 0;
      queue.updateMetadata = async (claim, options) => {
        if (options.metadata?.admittedGroupHistory?.[0]?.body === text) {
          attempts += 1;
          if (stall && attempts === 2) {
            await resume.promise;
          }
          throw new Error("failed to refresh pending history");
        }
        return update(claim, options);
      };
      const bodies: string[] = [];
      const defer = deferTurns([]);
      const monitor = await startMonitor(makeGroupConfig(), queue, async (params) => {
        bodies.push(params.ctx.Body ?? "");
        if (bodies.length === 1) {
          return defer(params);
        }
        await params.replyOptions?.turnAdoptionLifecycle?.onAdopted?.();
        return NO_REPLY;
      });
      try {
        await sendNote(monitor, note, "Delivery: Thursday", 1_700_000_045);
        sendQuestion(monitor, "msg-held-question", "@123 When is delivery?", 1_700_000_046);
        await waitForInboundWorkDrained();
        expect(bodies).toHaveLength(1);
        sendGroupEdit(
          monitor,
          note,
          SENDER_JID,
          { extendedTextMessage: { text, contextInfo: { mentionedJid: [SELF_JID] } } },
          1_700_000_047,
        );
        await vi.waitFor(() => expect(attempts).toBe(2), { timeout: 5_000 });
        await vi.waitFor(() => expect(bodies).toHaveLength(2), { timeout: 5_000 });
        expect(bodies[1]).toContain(text);
        expect(lookupInboundMessageMeta("default", GROUP_JID, note)?.body).toBe(text);
      } finally {
        resume.resolve();
        await monitor.listener.close();
      }
      expect(bodies).toHaveLength(2);
      expect(await queue.listPending({ limit: "all" })).toHaveLength(1);
    },
  );

  it("retries a failed quiet history edit write before restart", async () => {
    const cfg = makeGroupConfig();
    const queue = createTestDurableInboundQueue();
    const update = queue.updateMetadata!.bind(queue);
    let rejectEdit = true;
    queue.updateMetadata = async (claim, options) => {
      if (rejectEdit && options.metadata?.admittedGroupHistory?.[0]?.body === "Delivery: Friday") {
        rejectEdit = false;
        throw new Error("transient edit write failure");
      }
      return update(claim, options);
    };
    const seen: Array<string[] | undefined> = [];
    const first = await startMonitor(cfg, queue, deferTurns(seen));
    try {
      await sendNote(first, "msg-edit-note-1", "Delivery: Thursday", 1_700_000_045);
      sendQuestion(first, "msg-edit-q-1", "@123 When is delivery?", 1_700_000_046);
      await waitForInboundWorkDrained();
      expect(seen).toHaveLength(1);

      sendQuietEdit(first, "msg-edit-note-1", SENDER_JID);
      await waitForInboundWorkDrained();
      expect(rejectEdit).toBe(false);
    } finally {
      await first.listener.close();
    }

    const { pending, recovered } = await restartAndRecover(cfg, queue, 1);

    expect(pending.map((row) => row.metadata?.admittedGroupHistory?.map((e) => e.body))).toEqual([
      ["Delivery: Friday"],
    ]);
    expect(recovered.map((entry) => entry.history)).toEqual([["Delivery: Friday"]]);
    expect(recovered[0]?.body).toContain("@123 When is delivery?");
  });

  it.each([
    ["single-route", false, false, 10],
    ["sequential broadcast", true, false, 10],
    ["same millisecond, quiet sibling first", false, "quiet", 2],
    ["same millisecond, question first", false, "question", 1],
    ["one history slot, quiet sibling first", false, "quiet", 1],
  ] as const)(
    "preserves admitted group history and sibling context when a debounced batch replays split after restart (%s)",
    async (_label, broadcast, tie, groupHistoryLimit) => {
      const cfg = makeGroupConfig({ groupHistoryLimit });
      const queue = createTestDurableInboundQueue();
      const seen: Array<string[] | undefined> = [];
      const receivedAt = Date.now();
      const tiedQueue = tieReceiptTimes(queue, receivedAt);
      const first = await startMonitor(cfg, tie ? tiedQueue : queue, deferTurns(seen), {
        groupHistoryLimit,
        debounceMs: tie ? 500 : 60,
      });
      const [quietId, questionId] =
        tie === "question"
          ? ["msg-split-q-1", "msg-split-unmentioned"]
          : ["msg-split-unmentioned", "msg-split-q-1"];
      try {
        await sendNote(first, "msg-split-note-1", "Delivery: Thursday", 1_700_000_048);
        emitNote(first, quietId, "One more thing", 1_700_000_049);
        if (tie) {
          await waitForClaims(queue, 1);
        }
        sendQuestion(first, questionId, "@123 When is delivery?", 1_700_000_050);
        await waitForInboundWorkDrained();
      } finally {
        await first.listener.close();
      }

      expect(seen).toEqual([["Delivery: Thursday"]]);
      const recoveryCfg = broadcast
        ? ({
            ...cfg,
            agents: {
              list: [
                { id: "main", default: true, name: "Main" },
                { id: "backup", name: "Backup" },
              ],
            },
            broadcast: { strategy: "sequential", [GROUP_JID]: ["main", "backup"] },
          } as OpenClawConfig)
        : cfg;
      const expectedCount = broadcast ? 2 : 1;
      const { pending, recovered } = await restartAndRecover(recoveryCfg, queue, expectedCount, {
        groupHistoryLimit,
        debounceMs: 0,
        afterReplay: tie
          ? (monitor) =>
              sendQuestion(monitor, "msg-split-next", "@123 Anything else?", 1_700_000_051)
          : undefined,
      });

      const original = recovered.slice(0, expectedCount);
      const history =
        groupHistoryLimit === 1 ? ["Delivery: Thursday"] : ["Delivery: Thursday", "One more thing"];
      expect(original.map((entry) => entry.history)).toEqual(
        Array.from({ length: expectedCount }, () => history),
      );
      if (tie) {
        expect(pending.map((row) => row.receivedAt)).toEqual([receivedAt, receivedAt]);
        expect(pending.map((row) => row.metadata?.admittedGroupHistory?.length)).toEqual([
          1,
          undefined,
        ]);
        expect(recovered[1]?.history).toEqual(tie === "question" ? ["One more thing"] : undefined);
      }
      for (const entry of original) {
        expect(entry.body).toContain("@123 When is delivery?");
      }
    },
  );

  it("does not restore a consumed split checkpoint when its sibling defers across another restart", async () => {
    const cfg = makeGroupConfig();
    const queue = createTestDurableInboundQueue();
    const update = queue.updateMetadata!.bind(queue);
    let rejectSave = true;
    queue.updateMetadata = async (claim, options) => {
      if (rejectSave && options.metadata) {
        rejectSave = false;
        throw new Error("transient checkpoint write failure");
      }
      return update(claim, options);
    };
    const seen: Array<string[] | undefined> = [];
    const first = await startMonitor(cfg, queue, deferTurns(seen), { debounceMs: 60 });
    try {
      await sendNote(first, "msg-dup-note-1", "Delivery: Thursday", 1_700_000_055);
      sendQuestion(first, "msg-dup-q-1", "@123 First question?", 1_700_000_056);
      sendQuestion(first, "msg-dup-q-2", "@123 Second question?", 1_700_000_057);
      await waitForInboundWorkDrained();
      expect(seen).toHaveLength(1);
    } finally {
      await first.listener.close();
    }

    const replayed: Array<string[] | undefined> = [];
    const deferSibling = deferTurns(replayed);
    const second = await startMonitor(cfg, queue, async (params) => {
      if (replayed.length > 0) {
        return deferSibling(params);
      }
      replayed.push(params.ctx.InboundHistory?.map((entry) => entry.body));
      await params.replyOptions?.turnAdoptionLifecycle?.onAdopted?.();
      return NO_REPLY;
    });
    try {
      await vi.waitFor(() => expect(replayed).toHaveLength(2), { timeout: 5_000 });
      await waitForInboundWorkDrained();
    } finally {
      await second.listener.close();
    }

    expect(rejectSave).toBe(false);
    expect(replayed).toEqual([["Delivery: Thursday"], undefined]);
    const { recovered } = await restartAndRecover(cfg, queue, 1);
    expect(recovered[0]?.body).toContain("@123 Second question?");
    expect(recovered[0]?.history).toBeUndefined();
  });

  it.each(["new", "waiting"])(
    "checkpoints the %s target window before failure and restores only its note",
    async (target) => {
      const cfg = makeGroupConfig();
      const queue = createTestDurableInboundQueue();
      const seen: Array<string[] | undefined> = [];
      const defer = deferTurns(seen, false);
      const windows: HistoryEntry[][] = [];
      let drop: (() => void | Promise<void>) | undefined;
      const first = await startMonitor(cfg, queue, async (params) => {
        await defer(params);
        const { ctx, replyOptions } = params;
        const life = replyOptions!.turnAdoptionLifecycle!;
        const pending = [...(ctx.InboundHistory ?? [])];
        windows.push(pending);
        replyOptions?.pendingGroupHistory?.retainQueuedRows?.(() => pending, life.abortSignal!);
        if (windows.length === 1) {
          drop = () => life.onDropped?.("queue-cap-old");
        }
        if (windows.length === (target === "new" ? 2 : 3)) {
          windows[1]!.push(...windows[0]!.splice(0));
          await drop?.();
        }
        return NO_REPLY;
      });
      const dispatches = target === "new" ? 1 : 2;
      try {
        await sendNote(first, "msg-quiet", "Delivery: Thursday", 1_700_000_080);
        sendQuestion(first, "msg-a", "@123 Question A?", 1_700_000_081);
        await waitForInboundWorkDrained();
        expect((await queue.listClaims())[0]?.metadata?.admittedGroupHistory).toHaveLength(1);
        sendQuestion(first, "msg-b", "@123 Question B?", 1_700_000_082);
        await waitForInboundWorkDrained();
        expect(windows).toHaveLength(2);
        if (target === "waiting") {
          sendQuestion(first, "msg-c", "@123 Question C?", 1_700_000_083);
          await waitForInboundWorkDrained();
        }
      } finally {
        await first.listener.close();
      }
      const failed = await queue.listFailed?.();
      expect(failed).toHaveLength(1);
      expect(failed?.[0]?.reason).toBe("queue-cap-old");
      expect(failed?.[0]?.metadata).toBeUndefined();
      const { pending, recovered } = await restartAndRecover(cfg, queue, dispatches);
      expect(pending.filter((row) => row.metadata)).toHaveLength(1);
      expect(recovered.map((row) => row.history)).toEqual(
        target === "new" ? [["Delivery: Thursday"]] : [["Delivery: Thursday"], undefined],
      );
      expect(recovered[0]?.body).toContain("@123 Question B?");
    },
  );

  it.each(["after replay", "during replay", "by editing the replay"])(
    "allows a live correction to replace history %s when the question no longer triggers a reply",
    async (timing) => {
      const options = { groupHistoryLimit: 1 };
      const cfg = makeGroupConfig(options);
      const queue = createTestDurableInboundQueue();
      const seen: Array<string[] | undefined> = [];
      const first = await startMonitor(
        { ...cfg, messages: { groupChat: { mentionPatterns: ["@helper"] } } },
        queue,
        deferTurns(seen),
        options,
      );
      try {
        await sendNote(first, "original", "Thursday", 1_700_000_060);
        await sendNote(first, "question", "@helper Which day?", 1_700_000_061);
        expect(seen).toEqual([["Thursday"]]);
      } finally {
        await first.listener.close();
      }
      const { recovered } = await restartAndRecover(cfg, queue, 0, {
        ...options,
        debounceMs: timing === "after replay" ? 0 : 1_000,
        afterReplay: async (monitor) => {
          if (timing !== "after replay") {
            await waitForClaims(queue, 1);
            if (timing === "by editing the replay") {
              sendGroupEdit(
                monitor,
                "question",
                SENDER_JID,
                { conversation: "Friday" },
                1_700_000_062,
              );
            } else {
              emitNote(monitor, "correction", "Friday", 1_700_000_062);
            }
            await waitForClaims(queue, 2);
            await waitForInboundWorkDrained();
          } else {
            await vi.waitFor(
              async () => expect(await queue.listPending({ limit: "all" })).toEqual([]),
              { timeout: 5_000 },
            );
            await waitForClaims(queue, 0);
            await sendNote(monitor, "correction", "Friday", 1_700_000_062);
          }
          sendQuestion(monitor, "fresh", "@123 Which day?", 1_700_000_063);
        },
      });
      expect(recovered[0]?.history).toEqual([
        timing === "during replay" ? "@helper Which day?\nFriday" : "Friday",
      ]);
    },
  );

  it.each(["split", "sole", "independent", "same second", "expired"])(
    "selects eligible history for the next mention after a blocked %s replay",
    async (replay) => {
      const cfg = makeGroupConfig();
      const queue = createTestDurableInboundQueue();
      const seen: Array<string[] | undefined> = [];
      const first = await startMonitor(cfg, queue, deferTurns(seen), {
        debounceMs: replay === "split" ? 60 : 0,
      });
      try {
        await sendNote(first, "msg-blk-note-1", "Delivery: Thursday", 1_700_000_060);
        sendQuestion(first, "msg-blk-q-1", "@123 Blocked question?", 1_700_000_061);
        if (replay === "split") {
          sendQuestion(first, "msg-blk-q-2", "@123 Allowed question?", 1_700_000_062);
        }
        await waitForInboundWorkDrained();
        expect(seen).toHaveLength(1);
        if (replay === "independent" || replay === "same second") {
          await sendNote(
            first,
            "msg-blk-note-2",
            "Delivery: Friday",
            replay === "same second" ? 1_700_000_060 : 1_700_000_062,
          );
          sendQuestion(first, "msg-blk-q-2", "@123 Allowed question?", 1_700_000_063);
          await waitForInboundWorkDrained();
          expect(seen).toHaveLength(2);
        }
      } finally {
        await first.listener.close();
      }

      const recovered: Array<{ body: string; history?: string[] }> = [];
      let attempt = 0;
      const second = await startMonitor(
        cfg,
        queue,
        async ({ ctx, replyOptions }) => {
          recovered.push({
            body: ctx.Body ?? "",
            history: ctx.InboundHistory?.map((entry) => entry.body),
          });
          await replyOptions?.turnAdoptionLifecycle?.onAdopted?.();
          attempt += 1;
          return attempt === 1 ? { ...NO_REPLY, beforeAgentRunBlocked: true } : NO_REPLY;
        },
        {
          debounceMs: 0,
          groupHistoryLimit: replay === "same second" || replay === "expired" ? 2 : 1,
        },
      );
      try {
        using now = vi.spyOn(Date, "now");
        if (replay === "sole" || replay === "expired") {
          await vi.waitFor(() => expect(recovered).toHaveLength(1), { timeout: 5_000 });
          await waitForInboundWorkDrained();
          if (replay === "expired") {
            await sendNote(second, "unread", "Delivery: Friday", 1_700_000_062);
            now.mockReturnValue(Date.now() + 7 * 86_400_000);
          }
          sendQuestion(second, "msg-blk-q-2", "@123 Allowed question?", 1_700_000_062);
        }
        await vi.waitFor(() => expect(recovered).toHaveLength(2), { timeout: 5_000 });
        await waitForInboundWorkDrained();
      } finally {
        await second.listener.close();
      }

      const expected =
        replay === "independent" || replay === "expired"
          ? "Delivery: Friday"
          : "Delivery: Thursday";
      expect(recovered.map((entry) => entry.history)).toEqual([
        ["Delivery: Thursday"],
        replay === "same second" ? ["Delivery: Thursday", "Delivery: Friday"] : [expected],
      ]);
      if (replay === "expired") {
        expect(recovered[1]?.body).not.toContain("Delivery: Thursday");
      }
      expect(recovered[0]?.body).toContain("@123 Blocked question?");
      expect(recovered[1]?.body).toContain("@123 Allowed question?");
    },
  );

  it("keeps each batch history on its first receipt when replay regroups across batches", async () => {
    const cfg = makeGroupConfig();
    const queueA = createTestDurableInboundQueue();
    const seenA: Array<string[] | undefined> = [];
    const monA = await startMonitor(cfg, queueA, deferTurns(seenA), { debounceMs: 60 });
    try {
      await sendNote(monA, "msg-rg-note-a", "Note A", 1_700_000_070);
      sendQuestion(monA, "msg-rg-qa-1", "@123 Batch A1?", 1_700_000_071);
      sendQuestion(monA, "msg-rg-qa-2", "@123 Batch A2?", 1_700_000_072);
      await waitForInboundWorkDrained();
      expect(seenA).toHaveLength(1);
    } finally {
      await monA.listener.close();
    }

    const queueB = createTestDurableInboundQueue();
    const seenB: Array<string[] | undefined> = [];
    const monB = await startMonitor(cfg, queueB, deferTurns(seenB), { debounceMs: 60 });
    try {
      await sendNote(monB, "msg-rg-note-b", "Note B", 1_700_000_075);
      sendQuestion(monB, "msg-rg-qb-1", "@123 Batch B1?", 1_700_000_076);
      sendQuestion(monB, "msg-rg-qb-2", "@123 Batch B2?", 1_700_000_077);
      await waitForInboundWorkDrained();
      expect(seenB).toHaveLength(1);
    } finally {
      await monB.listener.close();
    }

    const [rowA1, rowA2] = await queueA.listPending({ limit: "all" });
    const [rowB1, rowB2] = await queueB.listPending({ limit: "all" });
    expect(rowA1 && rowA2 && rowB1 && rowB2).toBeTruthy();
    expect(rowA2?.metadata).toBeUndefined();
    expect(rowB2?.metadata).toBeUndefined();

    const sharedHistories = new Map();
    const stage1Queue = createTestDurableInboundQueue();
    await stage1Queue.enqueue(rowA1!.id, rowA1!.payload, {
      laneKey: rowA1!.laneKey,
      metadata: rowA1!.metadata,
    });
    const stage1Recovered: Array<{ body: string; history?: string[] }> = [];
    const stage1 = await startMonitor(
      cfg,
      stage1Queue,
      async ({ ctx, replyOptions }) => {
        stage1Recovered.push({
          body: ctx.Body ?? "",
          history: ctx.InboundHistory?.map((entry) => entry.body),
        });
        await replyOptions?.turnAdoptionLifecycle?.onAdopted?.();
        return NO_REPLY;
      },
      { debounceMs: 0, groupHistories: sharedHistories },
    );
    try {
      await vi.waitFor(() => expect(stage1Recovered).toHaveLength(1), { timeout: 5_000 });
    } finally {
      await stage1.listener.close();
    }
    expect(stage1Recovered[0]?.history).toEqual(["Note A"]);

    const stage2Queue = createTestDurableInboundQueue();
    await stage2Queue.enqueue(rowA2!.id, rowA2!.payload, {
      laneKey: rowA2!.laneKey,
      metadata: rowA2!.metadata,
    });
    await stage2Queue.enqueue(rowB1!.id, rowB1!.payload, {
      laneKey: rowB1!.laneKey,
      metadata: rowB1!.metadata,
    });
    const stage2Recovered: Array<{ body: string; history?: string[] }> = [];
    const stage2 = await startMonitor(
      cfg,
      stage2Queue,
      async ({ ctx, replyOptions }) => {
        stage2Recovered.push({
          body: ctx.Body ?? "",
          history: ctx.InboundHistory?.map((entry) => entry.body),
        });
        await replyOptions?.turnAdoptionLifecycle?.onAdopted?.();
        return NO_REPLY;
      },
      { debounceMs: 60, groupHistories: sharedHistories },
    );
    try {
      await vi.waitFor(() => expect(stage2Recovered).toHaveLength(1), { timeout: 5_000 });
    } finally {
      await stage2.listener.close();
    }
    expect(stage2Recovered[0]?.history).toEqual(["Note B"]);

    const stage3Queue = createTestDurableInboundQueue();
    await stage3Queue.enqueue(rowB2!.id, rowB2!.payload, {
      laneKey: rowB2!.laneKey,
      metadata: rowB2!.metadata,
    });
    const stage3Recovered: Array<{ body: string; history?: string[] }> = [];
    const stage3 = await startMonitor(
      cfg,
      stage3Queue,
      async ({ ctx, replyOptions }) => {
        stage3Recovered.push({
          body: ctx.Body ?? "",
          history: ctx.InboundHistory?.map((entry) => entry.body),
        });
        await replyOptions?.turnAdoptionLifecycle?.onAdopted?.();
        return NO_REPLY;
      },
      { debounceMs: 0, groupHistories: sharedHistories },
    );
    try {
      await vi.waitFor(() => expect(stage3Recovered).toHaveLength(1), { timeout: 5_000 });
    } finally {
      await stage3.listener.close();
    }
    expect(stage3Recovered[0]?.history).toBeUndefined();
  });
});
