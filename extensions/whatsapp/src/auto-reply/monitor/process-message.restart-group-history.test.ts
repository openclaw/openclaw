import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildChannelInboundEventContext } from "openclaw/plugin-sdk/channel-inbound";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { getChildLogger } from "openclaw/plugin-sdk/runtime-env";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildInboundUserContext } from "../../../../../src/auto-reply/reply/inbound-meta.js";
import { enqueueFollowupRun } from "../../../../../src/auto-reply/reply/queue/enqueue.js";
import { clearFollowupQueue } from "../../../../../src/auto-reply/reply/queue/state.js";
import { bindQueuedGroupHistory } from "../../../../../src/auto-reply/reply/queue/types.js";
import { createReplyOperation } from "../../../../../src/sessions/session-controller.operation.js";
import {
  createWhatsAppDurableInboundQueue,
  type WhatsAppDurableInboundQueue,
} from "../../inbound/durable-receive.js";
import {
  buildNotifyMessageUpsert,
  DEFAULT_ACCOUNT_ID,
  installWebMonitorInboxUnitTestHooks,
  mockLoadConfig,
  startInboxMonitor,
  waitForInboundWorkDrained,
} from "../../monitor-inbox.test-harness.js";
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
const NO_REPLY = { queuedFinal: false, counts: { final: 0, block: 0, tool: 0 } };

type Dispatch = NonNullable<
  Parameters<typeof createWebOnMessageHandler>[0]["dispatchReplyFromConfig"]
>;
type Monitor = Awaited<ReturnType<typeof startInboxMonitor>>;
type Recovered = { body: string; history?: string[] };

let connectionCount = 0;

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
        groups: { "*": { requireMention: true } },
      },
    },
  };
}

async function startMonitor(
  cfg: OpenClawConfig,
  queue: WhatsAppDurableInboundQueue,
  dispatch: Dispatch,
  options: { groupHistoryLimit?: number; debounceMs?: number } = {},
) {
  mockLoadConfig.mockReturnValue(cfg);
  const onMessage = createWebOnMessageHandler({
    cfg,
    buildContext: buildChannelInboundEventContext,
    replyLogger: getChildLogger({ module: "restart-group-history" }),
    verbose: false,
    connectionId: `conn-${++connectionCount}`,
    maxMediaBytes: 1024 * 1024,
    groupHistoryLimit: options.groupHistoryLimit ?? 10,
    groupHistories: new Map(),
    groupMemberNames: new Map(),
    backgroundTasks: new Set(),
    replyResolver: vi.fn(async () => undefined),
    dispatchReplyFromConfig: vi.fn(dispatch),
  });
  return await startInboxMonitor(onMessage, {
    cfg,
    debounceMs: options.debounceMs ?? 0,
    durableInboundQueue: queue,
  });
}

function deferTurns(seen: Array<string[] | undefined>): Dispatch {
  return async ({ ctx, replyOptions }) => {
    seen.push(ctx.InboundHistory?.map((entry) => entry.body));
    const lifecycle = replyOptions?.turnAdoptionLifecycle;
    lifecycle?.onDeferred?.();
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
  monitor.sock.ev.emit(
    "messages.upsert",
    buildNotifyMessageUpsert({ id, remoteJid: GROUP_JID, participant, text, timestamp }),
  );
  await waitForInboundWorkDrained();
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

async function settle() {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 25);
  });
}

async function restartAndRecover(
  cfg: OpenClawConfig,
  queue: WhatsAppDurableInboundQueue,
  expectedDispatches: number,
  options: { groupHistoryLimit?: number; debounceMs?: number } = {},
) {
  const pending = await queue.listPending({ limit: "all" });
  for (const row of pending) {
    const claimed = await queue.claim(row.id);
    if (claimed) {
      await queue.release(claimed, { recordAttempt: false });
    }
  }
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
    await vi.waitFor(() => expect(recovered).toHaveLength(expectedDispatches), {
      timeout: 5_000,
    });
    await waitForInboundWorkDrained();
    expect(await queue.listPending({ limit: "all" })).toEqual([]);
  } finally {
    await monitor.listener.close();
  }
  return { pending, recovered };
}

describe("WhatsApp queued followup group context across restart", () => {
  it("retains admitted group context for a deferred mentioned question after monitor restart", async () => {
    const cfg = makeGroupConfig();
    const queue = createWhatsAppDurableInboundQueue(DEFAULT_ACCOUNT_ID);
    const seen: Array<string[] | undefined> = [];
    const first = await startMonitor(cfg, queue, deferTurns(seen));
    try {
      await sendNote(first, "msg-note-1", "Delivery note: Thursday", 1_700_000_001);
      sendQuestion(first, "msg-question-1", "@123 When is the delivery?", 1_700_000_002);
      await vi.waitFor(() => expect(seen).toEqual([["Delivery note: Thursday"]]), {
        timeout: 5_000,
      });
      await settle();
    } finally {
      await first.listener.close();
    }

    const { pending, recovered } = await restartAndRecover(cfg, queue, 1);

    expect(pending.map((row) => row.metadata?.admittedGroupHistory?.map((e) => e.body))).toEqual([
      ["Delivery note: Thursday"],
    ]);
    expect(recovered.map((entry) => entry.history)).toEqual([["Delivery note: Thursday"]]);
    expect(recovered[0]?.body).toContain("Delivery note: Thursday");
  });

  it("enforces history limits and context visibility when restoring admitted group context", async () => {
    const queue = createWhatsAppDurableInboundQueue(DEFAULT_ACCOUNT_ID);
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
      await vi.waitFor(() => expect(seen).toHaveLength(1), { timeout: 5_000 });
      await settle();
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
    const queue = createWhatsAppDurableInboundQueue(DEFAULT_ACCOUNT_ID);
    let droppedDone = false;
    const first = await startMonitor(makeGroupConfig(), queue, async ({ replyOptions }) => {
      const lifecycle = replyOptions?.turnAdoptionLifecycle;
      lifecycle?.onDeferred?.();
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
    const queue = createWhatsAppDurableInboundQueue(DEFAULT_ACCOUNT_ID);
    const seen: Array<string[] | undefined> = [];
    const first = await startMonitor(cfg, queue, deferTurns(seen));
    try {
      await sendNote(first, "msg-bcast-note-1", "Delivery note: Thursday", 1_700_000_030);
      sendQuestion(first, "msg-bcast-q-1", "@123 When is the delivery?", 1_700_000_031);
      await vi.waitFor(() => expect(seen).toHaveLength(1), { timeout: 5_000 });
      await settle();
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

  it("merges saved group histories when multiple deferred questions replay into one debounce batch", async () => {
    const cfg = makeGroupConfig();
    const queue = createWhatsAppDurableInboundQueue(DEFAULT_ACCOUNT_ID);
    const seen: Array<string[] | undefined> = [];
    const first = await startMonitor(cfg, queue, deferTurns(seen));
    try {
      await sendNote(first, "msg-batch-note-1", "Delivery: Thursday", 1_700_000_040);
      sendQuestion(first, "msg-batch-q-a", "@123 When is delivery?", 1_700_000_041);
      await vi.waitFor(() => expect(seen).toHaveLength(1), { timeout: 5_000 });
      await sendNote(first, "msg-batch-note-2", "Gate code: 4821", 1_700_000_042);
      sendQuestion(first, "msg-batch-q-b", "@123 What is the code?", 1_700_000_043);
      await vi.waitFor(() => expect(seen).toHaveLength(2), { timeout: 5_000 });
      await settle();
    } finally {
      await first.listener.close();
    }

    const { pending, recovered } = await restartAndRecover(cfg, queue, 1, { debounceMs: 60 });

    expect(pending).toHaveLength(2);
    expect(recovered.map((entry) => entry.history)).toEqual([
      ["Delivery: Thursday", "Gate code: 4821"],
    ]);
    expect(recovered[0]?.body).toContain("@123 When is delivery?");
    expect(recovered[0]?.body).toContain("@123 What is the code?");
  });

  it("checkpoints carried history transferred from an evicted question across restart", async () => {
    const cfg = makeGroupConfig();
    const queue = createWhatsAppDurableInboundQueue(DEFAULT_ACCOUNT_ID);
    const sessionKey = `agent:main:whatsapp:group:${GROUP_JID}`;
    clearFollowupQueue(sessionKey, "reset");
    const activeOperation = createReplyOperation({
      agentId: "main",
      sessionKey,
      sessionId: "active-session-evict",
      resetTriggered: false,
    });
    let deferredCount = 0;
    const first = await startMonitor(cfg, queue, async ({ ctx, replyOptions }) => {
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
      lifecycle?.abortSignal?.addEventListener("abort", () => void lifecycle.onAbandoned?.(), {
        once: true,
      });
      deferredCount += 1;
      return NO_REPLY;
    });
    try {
      await sendNote(first, "msg-evict-note-1", "Delivery: Thursday", 1_700_000_050);
      sendQuestion(first, "msg-evict-q-a", "@123 Question A?", 1_700_000_051);
      await vi.waitFor(() => expect(deferredCount).toBe(1), { timeout: 5_000 });
      sendQuestion(first, "msg-evict-q-b", "@123 Question B?", 1_700_000_052);
      await vi.waitFor(() => expect(deferredCount).toBe(2), { timeout: 5_000 });
      await settle();
    } finally {
      activeOperation.complete();
      await first.listener.close();
      clearFollowupQueue(sessionKey, "reset");
    }

    const { pending, recovered } = await restartAndRecover(cfg, queue, 1);

    expect(pending.map((row) => row.metadata?.admittedGroupHistory?.map((e) => e.body))).toEqual([
      ["Delivery: Thursday"],
    ]);
    expect(recovered.map((entry) => entry.history)).toEqual([["Delivery: Thursday"]]);
    expect(recovered[0]?.body).toContain("@123 Question B?");
  });
});
