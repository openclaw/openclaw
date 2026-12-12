import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildChannelInboundEventContext } from "openclaw/plugin-sdk/channel-inbound";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { getChildLogger } from "openclaw/plugin-sdk/runtime-env";
import { closeOpenClawAgentDatabasesAsync } from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WhatsAppDurableInboundQueue } from "../../inbound/durable-receive.js";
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
type DurablePendingRecord = Awaited<ReturnType<WhatsAppDurableInboundQueue["listPending"]>>[number];
type DurableClaimRecord = Awaited<ReturnType<WhatsAppDurableInboundQueue["listClaims"]>>[number];
type DurableFailedRecord = Awaited<
  ReturnType<NonNullable<WhatsAppDurableInboundQueue["listFailed"]>>
>[number];

type StoredRow =
  | ({ status: "pending" } & DurablePendingRecord)
  | ({ status: "claimed" } & DurableClaimRecord)
  | { status: "completed"; id: string; completedAt: number; metadata?: unknown }
  | ({ status: "failed" } & DurableFailedRecord);

function createTestDurableInboundQueue(
  accountId = DEFAULT_ACCOUNT_ID,
): WhatsAppDurableInboundQueue {
  const scope = {
    channelId: "whatsapp",
    accountId,
    queueName: JSON.stringify(["whatsapp", accountId]),
  };
  const rows = new Map<string, StoredRow>();
  const toPending = ({
    status: _status,
    ...row
  }: Extract<StoredRow, { status: "pending" }>): DurablePendingRecord => structuredClone(row);
  const toClaim = ({
    status: _status,
    ...row
  }: Extract<StoredRow, { status: "claimed" }>): DurableClaimRecord => structuredClone(row);
  const compareRows = (
    left: { id: string; receivedAt: number },
    right: { id: string; receivedAt: number },
    orderBy?: "received" | "id",
  ) =>
    (orderBy === "id" ? 0 : left.receivedAt - right.receivedAt) || left.id.localeCompare(right.id);
  const normalizeLimit = (limit?: number | "all") =>
    limit === "all" ? Number.MAX_SAFE_INTEGER : Math.max(1, Math.floor(limit ?? 100));
  const isOwnedClaim = (
    row: StoredRow | undefined,
    claim: { id: string; claim: { token: string } },
  ): row is Extract<StoredRow, { status: "claimed" }> =>
    row?.status === "claimed" && row.claim.token === claim.claim.token;
  const matchesTarget = (
    row: StoredRow | undefined,
    idOrClaim: string | { id: string; claim: { token: string } },
  ): row is Extract<StoredRow, { status: "pending" | "claimed" }> =>
    typeof idOrClaim === "string" ? row?.status === "pending" : isOwnedClaim(row, idOrClaim);

  const queue: WhatsAppDurableInboundQueue = {
    async enqueue(id, payload, options) {
      const now = Date.now();
      const existing = rows.get(id);
      if (existing) {
        if (existing.status === "completed") {
          return {
            kind: "completed",
            duplicate: true,
            record: structuredClone({
              ...scope,
              id,
              completedAt: existing.completedAt,
              ...(existing.metadata === undefined ? {} : { metadata: existing.metadata }),
            }),
          };
        }
        if (existing.status === "failed") {
          return {
            kind: "failed",
            duplicate: true,
            record: {
              ...scope,
              id,
              failedAt: existing.failedAt,
              reason: existing.reason,
              ...(existing.message === undefined ? {} : { message: existing.message }),
            },
          };
        }
        return existing.status === "claimed"
          ? { kind: "claimed", duplicate: true, record: toClaim(existing) }
          : { kind: "pending", duplicate: true, record: toPending(existing) };
      }
      const record: DurablePendingRecord = structuredClone({
        ...scope,
        id,
        payload,
        ...(options?.metadata === undefined ? {} : { metadata: options.metadata }),
        receivedAt: options?.receivedAt ?? now,
        updatedAt: now,
        ...(options?.laneKey === undefined ? {} : { laneKey: options.laneKey }),
        attempts: 0,
      });
      rows.set(id, { status: "pending", ...record });
      return { kind: "accepted", duplicate: false, record: structuredClone(record) };
    },
    async listPending(options) {
      return [...rows.values()]
        .filter((row): row is Extract<StoredRow, { status: "pending" }> => row.status === "pending")
        .toSorted((left, right) => compareRows(left, right, options?.orderBy))
        .slice(0, normalizeLimit(options?.limit))
        .map(toPending);
    },
    async listClaims() {
      return [...rows.values()]
        .filter((row): row is Extract<StoredRow, { status: "claimed" }> => row.status === "claimed")
        .toSorted(
          (left, right) =>
            left.claim.claimedAt - right.claim.claimedAt ||
            left.receivedAt - right.receivedAt ||
            left.id.localeCompare(right.id),
        )
        .map(toClaim);
    },
    async listFailed(options) {
      return [...rows.values()]
        .filter((row): row is Extract<StoredRow, { status: "failed" }> => row.status === "failed")
        .toSorted(
          (left, right) => left.failedAt - right.failedAt || left.id.localeCompare(right.id),
        )
        .slice(0, normalizeLimit(options?.limit))
        .map(({ status: _status, ...row }) => structuredClone(row));
    },
    async claim(id, options) {
      const row = rows.get(id);
      if (row?.status !== "pending") {
        return null;
      }
      const claimedAt = Date.now();
      const { status: _status, ...base } = row;
      const claimed: DurableClaimRecord = {
        ...base,
        ...(options?.laneKey ? { laneKey: options.laneKey } : {}),
        updatedAt: claimedAt,
        claim: {
          token: randomUUID(),
          ownerId: options?.ownerId?.trim() || `${process.pid}`,
          claimedAt,
        },
      };
      rows.set(id, { status: "claimed", ...claimed });
      return structuredClone(claimed);
    },
    async claimNext(options) {
      if (options?.staleMs !== undefined) {
        await queue.recoverStaleClaims({ staleMs: options.staleMs });
      }
      const allowedIds = options?.candidateIds ? new Set(options.candidateIds) : undefined;
      const blocked = new Set<string>(options?.blockedLaneKeys ?? []);
      for (const row of rows.values()) {
        if (row.status === "claimed" && (!allowedIds || allowedIds.has(row.id))) {
          const lane = row.laneKey ?? options?.deriveLaneKey?.(toClaim(row));
          if (lane) {
            blocked.add(lane);
          }
        }
      }
      const pending = await queue.listPending({
        limit: options?.scanLimit ?? "all",
        orderBy: options?.orderBy,
      });
      for (const row of pending) {
        if (allowedIds && !allowedIds.has(row.id)) {
          continue;
        }
        const lane = row.laneKey ?? options?.deriveLaneKey?.(row);
        if (!lane || !blocked.has(lane)) {
          return await queue.claim(row.id, { ownerId: options?.ownerId, laneKey: lane });
        }
      }
      return null;
    },
    async refreshClaim(claim, options) {
      const row = rows.get(claim.id);
      if (!isOwnedClaim(row, claim)) {
        return false;
      }
      const refreshedAt = options?.refreshedAt ?? Date.now();
      row.claim = { ...row.claim, claimedAt: refreshedAt };
      row.updatedAt = refreshedAt;
      return true;
    },
    async updateMetadata(claim, options) {
      const row = rows.get(claim.id);
      if (!isOwnedClaim(row, claim)) {
        return false;
      }
      if (options.metadata === undefined) {
        delete row.metadata;
      } else {
        row.metadata = structuredClone(options.metadata);
      }
      row.updatedAt = options.updatedAt ?? Date.now();
      return true;
    },
    async complete(idOrClaim, options) {
      const id = typeof idOrClaim === "string" ? idOrClaim : idOrClaim.id;
      const row = rows.get(id);
      if (!matchesTarget(row, idOrClaim) && !(typeof idOrClaim === "string" && !row)) {
        return false;
      }
      rows.set(id, {
        status: "completed",
        id,
        completedAt: options?.completedAt ?? Date.now(),
        ...(options?.metadata === undefined ? {} : { metadata: structuredClone(options.metadata) }),
      });
      return true;
    },
    async release(idOrClaim, options) {
      const id = typeof idOrClaim === "string" ? idOrClaim : idOrClaim.id;
      const row = rows.get(id);
      if (!matchesTarget(row, idOrClaim)) {
        return false;
      }
      const releasedAt = options?.releasedAt ?? Date.now();
      const {
        status: _status,
        claim: _claim,
        ...base
      } = row.status === "claimed" ? row : { ...row, claim: undefined };
      rows.set(id, {
        status: "pending",
        ...base,
        ...(options?.recordAttempt === false
          ? {}
          : { attempts: base.attempts + 1, lastAttemptAt: releasedAt }),
        ...(options?.lastError === undefined ? {} : { lastError: options.lastError }),
        updatedAt: releasedAt,
      });
      return true;
    },
    async fail(idOrClaim, options) {
      const id = typeof idOrClaim === "string" ? idOrClaim : idOrClaim.id;
      const row = rows.get(id);
      if (!matchesTarget(row, idOrClaim)) {
        return false;
      }
      const failedAt = options.failedAt ?? Date.now();
      const {
        status: _status,
        claim: _claim,
        lastError: _lastError,
        ...base
      } = row.status === "claimed" ? row : { ...row, claim: undefined };
      rows.set(id, {
        status: "failed",
        ...base,
        ...(options.clearMetadata ? { metadata: undefined } : {}),
        failedAt,
        reason: options.reason,
        ...(options.message === undefined ? {} : { message: options.message }),
        updatedAt: failedAt,
      });
      return true;
    },
    async delete(idOrClaim) {
      const id = typeof idOrClaim === "string" ? idOrClaim : idOrClaim.id;
      const row = rows.get(id);
      const ok =
        typeof idOrClaim !== "string" && "claim" in idOrClaim
          ? isOwnedClaim(row, idOrClaim)
          : row?.status === "pending";
      return ok ? rows.delete(id) : false;
    },
    async recoverStaleClaims(options) {
      const current = options?.now ?? Date.now();
      const cutoff = current - Math.max(0, Math.floor(options?.staleMs ?? 0));
      const candidates = [...rows.values()].filter(
        (row): row is Extract<StoredRow, { status: "claimed" }> =>
          row.status === "claimed" && row.claim.claimedAt <= cutoff,
      );
      let recovered = 0;
      for (const candidate of candidates) {
        const snapshotToken = candidate.claim.token;
        if (options?.shouldRecover && !(await options.shouldRecover(toClaim(candidate)))) {
          continue;
        }
        const live = rows.get(candidate.id);
        if (
          live?.status !== "claimed" ||
          live.claim.token !== snapshotToken ||
          live.claim.claimedAt > cutoff
        ) {
          continue;
        }
        const { status: _status, claim: _claim, ...base } = live;
        rows.set(candidate.id, { status: "pending", ...base, updatedAt: current });
        recovered += 1;
      }
      return recovered;
    },
    async prune() {
      return 0;
    },
  };
  return queue;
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

function sendQuietEdit(monitor: Monitor, target: string, participant: string, day = "Friday") {
  monitor.sock.ev.emit("messages.upsert", {
    type: "notify",
    messages: [
      {
        key: { id: `${target}-update-${day}`, remoteJid: GROUP_JID, fromMe: false, participant },
        messageTimestamp: day === "Friday" ? 1_700_000_047 : 1_700_000_048,
        message: {
          editedMessage: {
            message: {
              protocolMessage: {
                type: 14,
                key: { id: target },
                editedMessage: { conversation: `Delivery: ${day}` },
              },
            },
          },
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
  options: {
    groupHistoryLimit?: number;
    debounceMs?: number;
    duringReplay?: (monitor: Monitor) => void;
  } = {},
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
    options.duringReplay?.(monitor);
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
        await vi.waitFor(() => expect(seen).toEqual([["Delivery note: Thursday"]]), {
          timeout: 5_000,
        });
        await settle();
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
    const queue = createTestDurableInboundQueue();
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

  async function deferQuestionsWithTwoEdits(questionCount: 1 | 2 = 1) {
    const cfg = makeGroupConfig();
    const queue = createTestDurableInboundQueue();
    const seen: Array<string[] | undefined> = [];
    const first = await startMonitor(cfg, queue, deferTurns(seen), { debounceMs: 500 });
    try {
      await sendNote(first, "msg-replay-note", "Delivery: Thursday", 1_700_000_044);
      sendQuestion(first, "msg-replay-q", "@123 When is delivery?", 1_700_000_045);
      await vi.waitFor(async () => expect(await queue.listClaims()).toHaveLength(1), {
        timeout: 5_000,
      });
      if (questionCount === 2) {
        sendQuestion(first, "msg-replay-sibling", "@123 Where is delivery?", 1_700_000_046);
        await vi.waitFor(async () => expect(await queue.listClaims()).toHaveLength(2), {
          timeout: 5_000,
        });
      }
      sendQuietEdit(first, "msg-replay-note", SENDER_JID);
      await waitForInboundWorkDrained();
      expect(seen).toEqual([["Delivery: Friday"]]);
      expect(await queue.listClaims()).toHaveLength(questionCount + 1);
      sendQuietEdit(first, "msg-replay-note", SENDER_JID, "Saturday");
      await waitForInboundWorkDrained();
    } finally {
      await first.listener.close();
    }

    const pending = await queue.listPending({ limit: "all" });
    expect(pending.map((row) => row.metadata?.admittedGroupHistory?.[0]?.body)).toEqual(
      Array.from({ length: questionCount + 1 }, () => "Delivery: Saturday"),
    );
    return { cfg, queue, firstQuestion: pending[0]! };
  }

  it("keeps the latest correction when an earlier quiet edit replays with the question", async () => {
    const { cfg, queue } = await deferQuestionsWithTwoEdits();
    const { recovered } = await restartAndRecover(cfg, queue, 1, { debounceMs: 500 });
    expect(recovered.map((entry) => entry.history)).toEqual([["Delivery: Saturday"]]);
    expect(recovered[0]?.body).toContain("@123 When is delivery?");
  });

  it("keeps the latest correction when the old edit replays separately after another deferral", async () => {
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

  it("keeps Saturday when only the second question defers with the old quiet edit", async () => {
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

  it.each(["combined replay", "split replay", "overlapping dispatch"])(
    "keeps Saturday when a Friday edit traveled with another deferred question (%s)",
    async (scenario) => {
      const cfg = makeGroupConfig();
      const queue = createTestDurableInboundQueue();
      const seen: Array<string[] | undefined> = [];
      const defer = deferTurns(seen);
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
          await vi.waitFor(() => expect(readQueued?.()).toBe("Delivery: Thursday"), {
            timeout: 5_000,
          });
        } else {
          await waitForInboundWorkDrained();
        }
        sendQuestion(first, "msg-cross-b", "@123 Where is delivery?", 1_700_000_046);
        await vi.waitFor(async () => expect(await queue.listClaims()).toHaveLength(2), {
          timeout: 5_000,
        });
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
    const defer = deferTurns([]);
    const first = await startMonitor(cfg, queue, async (params) => {
      readQueued = retainQueuedNote(params);
      return defer(params);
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
      await vi.waitFor(() => expect(seen).toHaveLength(1), { timeout: 5_000 });
      await settle();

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
    ["single-route", false],
    ["sequential broadcast", true],
  ] as const)(
    "preserves admitted group history and sibling context when a debounced batch replays split after restart (%s)",
    async (_label, broadcast) => {
      const cfg = makeGroupConfig();
      const queue = createTestDurableInboundQueue();
      const seen: Array<string[] | undefined> = [];
      const first = await startMonitor(cfg, queue, deferTurns(seen), { debounceMs: 60 });
      try {
        await sendNote(first, "msg-split-note-1", "Delivery: Thursday", 1_700_000_048);
        first.sock.ev.emit(
          "messages.upsert",
          buildNotifyMessageUpsert({
            id: "msg-split-unmentioned",
            remoteJid: GROUP_JID,
            participant: SENDER_JID,
            text: "One more thing",
            timestamp: 1_700_000_049,
          }),
        );
        sendQuestion(first, "msg-split-q-1", "@123 When is delivery?", 1_700_000_050);
        await vi.waitFor(() => expect(seen).toHaveLength(1), { timeout: 5_000 });
        await settle();
      } finally {
        await first.listener.close();
      }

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
      const { recovered } = await restartAndRecover(recoveryCfg, queue, expectedCount, {
        debounceMs: 0,
      });

      expect(recovered.map((entry) => entry.history)).toEqual(
        Array.from({ length: expectedCount }, () => ["Delivery: Thursday", "One more thing"]),
      );
      for (const entry of recovered) {
        expect(entry.body).toContain("@123 When is delivery?");
      }
    },
  );

  it("does not restore a consumed split checkpoint when its sibling defers across another restart", async () => {
    const cfg = makeGroupConfig();
    const queue = createTestDurableInboundQueue();
    const update = queue.updateMetadata!.bind(queue);
    const rejectOnce = new Set(["save", "clear"]);
    queue.updateMetadata = async (claim, options) => {
      if (rejectOnce.delete(options.metadata ? "save" : "clear")) {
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
      await vi.waitFor(() => expect(seen).toHaveLength(1), { timeout: 5_000 });
      await settle();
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

    expect(rejectOnce.size).toBe(0);
    expect(replayed).toEqual([["Delivery: Thursday"], undefined]);
    const { recovered } = await restartAndRecover(cfg, queue, 1);
    expect(recovered[0]?.body).toContain("@123 Second question?");
    expect(recovered[0]?.history).toBeUndefined();
  });

  it("checkpoints carried history transferred via onCarried across restart", async () => {
    const cfg = makeGroupConfig();
    const queue = createTestDurableInboundQueue();
    const carriedEntries: unknown[] = [];
    let deferredCount = 0;
    let triggerCarry: (() => void | Promise<unknown>) | undefined;
    const first = await startMonitor(cfg, queue, async ({ ctx, replyOptions }) => {
      const lifecycle = replyOptions?.turnAdoptionLifecycle;
      lifecycle?.onDeferred?.();
      lifecycle?.abortSignal?.addEventListener("abort", () => void lifecycle.onAbandoned?.(), {
        once: true,
      });
      const pendingHistory = replyOptions?.pendingGroupHistory;
      if (deferredCount === 0) {
        for (const entry of ctx.InboundHistory ?? []) {
          const source = pendingHistory?.entries?.get(entry);
          if (source) {
            carriedEntries.push(source);
          }
        }
      } else {
        triggerCarry = () => pendingHistory?.onCarried?.(carriedEntries);
      }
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
      expect(carriedEntries).toHaveLength(1);
      await triggerCarry?.();
    } finally {
      await first.listener.close();
    }

    const pending = await queue.listPending({ limit: "all" });
    expect(pending.map((row) => row.metadata?.admittedGroupHistory?.map((e) => e.body))).toEqual([
      ["Delivery: Thursday"],
      ["Delivery: Thursday"],
    ]);
    const { recovered } = await restartAndRecover(cfg, queue, 2);
    expect(recovered.map((entry) => entry.history)).toEqual([
      ["Delivery: Thursday"],
      ["Delivery: Thursday"],
    ]);
    expect(recovered[1]?.body).toContain("@123 Question B?");
  });

  it.each(["split", "sole", "independent"])(
    "keeps history for the next mention after a blocked %s replay",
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
        await vi.waitFor(() => expect(seen).toHaveLength(1), { timeout: 5_000 });
        if (replay === "independent") {
          await sendNote(first, "msg-blk-note-2", "Delivery: Friday", 1_700_000_062);
          sendQuestion(first, "msg-blk-q-2", "@123 Allowed question?", 1_700_000_063);
          await vi.waitFor(() => expect(seen).toHaveLength(2), { timeout: 5_000 });
        }
        await settle();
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
        { debounceMs: 0, groupHistoryLimit: 1 },
      );
      try {
        if (replay === "sole") {
          await vi.waitFor(() => expect(recovered).toHaveLength(1), { timeout: 5_000 });
          await waitForInboundWorkDrained();
          sendQuestion(second, "msg-blk-q-2", "@123 Allowed question?", 1_700_000_062);
        }
        await vi.waitFor(() => expect(recovered).toHaveLength(2), { timeout: 5_000 });
        await settle();
      } finally {
        await second.listener.close();
      }

      expect(recovered.map((entry) => entry.history)).toEqual([
        ["Delivery: Thursday"],
        [replay === "independent" ? "Delivery: Friday" : "Delivery: Thursday"],
      ]);
      expect(recovered[0]?.body).toContain("@123 Blocked question?");
      expect(recovered[1]?.body).toContain("@123 Allowed question?");
    },
  );

  it("preserves independent checkpoint identities when replay regroups across batches", async () => {
    const cfg = makeGroupConfig();
    const queueA = createTestDurableInboundQueue();
    const seenA: Array<string[] | undefined> = [];
    const monA = await startMonitor(cfg, queueA, deferTurns(seenA), { debounceMs: 60 });
    try {
      await sendNote(monA, "msg-rg-note-a", "Note A", 1_700_000_070);
      sendQuestion(monA, "msg-rg-qa-1", "@123 Batch A1?", 1_700_000_071);
      sendQuestion(monA, "msg-rg-qa-2", "@123 Batch A2?", 1_700_000_072);
      await vi.waitFor(() => expect(seenA).toHaveLength(1), { timeout: 5_000 });
      await settle();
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
      await vi.waitFor(() => expect(seenB).toHaveLength(1), { timeout: 5_000 });
      await settle();
    } finally {
      await monB.listener.close();
    }

    const [rowA1, rowA2] = await queueA.listPending({ limit: "all" });
    const [rowB1, rowB2] = await queueB.listPending({ limit: "all" });
    expect(rowA1 && rowA2 && rowB1 && rowB2).toBeTruthy();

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

  it("clears recovery-only group history metadata when a deferred turn is dropped on overflow", async () => {
    const cfg = makeGroupConfig();
    const queue = createTestDurableInboundQueue();
    const carriedEntries: unknown[] = [];
    let deferredCount = 0;
    let triggerCarry: (() => Promise<unknown> | void) | undefined;
    let dropFirst: (() => Promise<void> | void) | undefined;
    const first = await startMonitor(cfg, queue, async ({ ctx, replyOptions }) => {
      const lifecycle = replyOptions?.turnAdoptionLifecycle;
      lifecycle?.onDeferred?.();
      lifecycle?.abortSignal?.addEventListener("abort", () => void lifecycle.onAbandoned?.(), {
        once: true,
      });
      const pendingHistory = replyOptions?.pendingGroupHistory;
      if (deferredCount === 0) {
        for (const entry of ctx.InboundHistory ?? []) {
          const source = pendingHistory?.entries?.get(entry);
          if (source) {
            carriedEntries.push(source);
          }
        }
        dropFirst = () => lifecycle?.onDropped?.("queue-cap-old");
      } else {
        triggerCarry = () => pendingHistory?.onCarried?.(carriedEntries);
      }
      deferredCount += 1;
      return NO_REPLY;
    });
    try {
      await sendNote(first, "msg-drop-note-1", "Sensitive note: Thursday", 1_700_000_080);
      sendQuestion(first, "msg-drop-q-a", "@123 Evicted question?", 1_700_000_081);
      await vi.waitFor(() => expect(deferredCount).toBe(1), { timeout: 5_000 });
      sendQuestion(first, "msg-drop-q-b", "@123 Survivor question?", 1_700_000_082);
      await vi.waitFor(() => expect(deferredCount).toBe(2), { timeout: 5_000 });
      await settle();
      await triggerCarry?.();
      await dropFirst?.();
      await settle();
    } finally {
      await first.listener.close();
    }

    const failed = (await queue.listFailed?.({ limit: "all" })) ?? [];
    expect(failed).toHaveLength(1);
    expect(failed[0]?.reason).toBe("queue-cap-old");
    expect(failed[0]?.metadata).toBeUndefined();

    const pending = await queue.listPending({ limit: "all" });
    expect(pending).toHaveLength(1);
    expect(pending[0]?.metadata?.admittedGroupHistory?.map((e) => e.body)).toEqual([
      "Sensitive note: Thursday",
    ]);
  });
});
