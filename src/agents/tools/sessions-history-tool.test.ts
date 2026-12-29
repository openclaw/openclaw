import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Value } from "typebox/value";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  ChatHistoryParamsSchema,
  ChatPendingInputsPageSchema,
} from "../../../packages/gateway-protocol/src/schema/logs-chat.js";
import { replaceSessionEntrySync } from "../../config/sessions/session-accessor.js";
import { resolveChatHistoryPageCursors } from "../../gateway/chat-history-page-cursor.js";
import { prepareChatHistoryResponsePage } from "../../gateway/chat-history-response-page.js";
import { createSessionVisibilityChecker } from "../../plugin-sdk/session-visibility.js";
import { closeOpenClawAgentDatabasesAsync } from "../../state/openclaw-agent-db-lifecycle.js";
import { deleteTestEnvValue, setTestEnvValue } from "../../test-utils/env.js";
import { conversationReadActivity, type ConversationSegment } from "../knowledge-scribe-scope.js";
import { describeSessionLinkRule } from "../tool-description-presets.js";
import { compactToolOutputHint } from "../tool-schema-hints.js";
import {
  historyFixture,
  readHistory,
  readHistoryDetails,
  readMessageId,
  requireGatewayRequest,
} from "./sessions-history-tool.test-support.js";

let previousConfigPath: string | undefined;
let tempDir: string | undefined;
const SESSION_LINK_BASE = "http://127.0.0.1:18789/control";
const SESSION_LINK_RULE = describeSessionLinkRule(SESSION_LINK_BASE);

function useLoggingConfig(name: string, logging: Record<string, unknown>): void {
  if (!tempDir) {
    throw new Error("tempDir not initialized");
  }
  const configPath = path.join(tempDir, name);
  fs.writeFileSync(configPath, `${JSON.stringify({ logging })}\n`, "utf8");
  setTestEnvValue("OPENCLAW_CONFIG_PATH", configPath);
}

function writeSessionStore(
  name: string,
  entries: Record<string, { sessionId: string; updatedAt: number; archivedAt?: number }>,
): string {
  if (!tempDir) {
    throw new Error("tempDir not initialized");
  }
  const storePath = path.join(tempDir, name);
  for (const [sessionKey, entry] of Object.entries(entries)) {
    replaceSessionEntrySync({ storePath, sessionKey }, entry);
  }
  return storePath;
}

async function projectedHistoryFixture(source: unknown) {
  const { sanitizeChatHistoryMessage } =
    await import("../../gateway/chat-display-projection.sanitize.js");
  return historyFixture((request) => {
    if (request.method !== "chat.history") {
      return {};
    }
    const { maxChars } = request.params as { maxChars?: number };
    return { messages: [sanitizeChatHistoryMessage(source, maxChars).message] };
  });
}

function createHistoryToolWithMessage(content: unknown, sessionLinkBase?: string) {
  return historyFixture(
    (request) =>
      request.method === "chat.history" ? { messages: [{ role: "user", content }] } : {},
    { sessionLinkBase },
  ).tool;
}

function scopedHistoryFixture(name: string, mutate?: (storePath: string) => void) {
  const requesterSessionKey = `agent:main:clickclack:${name}`;
  const targetSessionKey = "agent:main:main";
  const expectedSessionId = "main-incarnation";
  const storePath = writeSessionStore(`${name}.json`, {
    [targetSessionKey]: { sessionId: expectedSessionId, updatedAt: 1 },
  });
  let grantChecks = 0;
  const unregister = createSessionVisibilityChecker.registerScopedAccessProvider((request) => {
    if (
      request.requesterSessionKey !== requesterSessionKey ||
      request.targetSessionKey !== targetSessionKey
    ) {
      return undefined;
    }
    if (++grantChecks === 1) {
      mutate?.(storePath);
    }
    return { expectedSessionId };
  });
  const fixture = historyFixture(
    (request) =>
      request.method === "sessions.resolve"
        ? { key: targetSessionKey }
        : { messages: mutate ? [] : [{ role: "assistant", content: "visible" }] },
    {
      agentSessionKey: requesterSessionKey,
      sandboxed: true,
      config: {
        session: { store: storePath },
        tools: { sessions: { visibility: "self" } },
        agents: { defaults: { sandbox: { sessionToolsVisibility: "spawned" } } },
      },
    },
  );
  return { ...fixture, unregister, targetSessionKey };
}

function childHistoryFixture(name: string, replace = false) {
  const requesterSessionKey = "agent:main:subagent:parent";
  const targetSessionKey = `agent:main:subagent:${name}`;
  const expectedSessionId = "old-child-session";
  const storePath = writeSessionStore(`${name}.json`, {
    [targetSessionKey]: { sessionId: expectedSessionId, updatedAt: 1 },
  });
  const fixture = historyFixture(
    (request) => {
      if (request.method === "sessions.resolve") {
        const params = request.params as { spawnedBy?: unknown };
        return "spawnedBy" in params ? {} : { key: targetSessionKey, agentId: "main" };
      }
      if (request.method === "sessions.describe") {
        if (replace) {
          replaceSessionEntrySync(
            { storePath, sessionKey: targetSessionKey },
            { sessionId: "replacement-session", updatedAt: 2 },
          );
        }
        return {
          session: {
            key: targetSessionKey,
            sessionId: expectedSessionId,
            parentSessionKey: requesterSessionKey,
            childOwnerSessionKeys: [],
          },
        };
      }
      if (!replace && request.method === "chat.history") {
        return { messages: [{ role: "assistant", content: "durable child history" }] };
      }
      throw new Error(`unexpected method: ${request.method}`);
    },
    {
      agentSessionKey: requesterSessionKey,
      config: { session: { store: storePath }, tools: { sessions: { visibility: "tree" } } },
    },
  );
  return { ...fixture, targetSessionKey };
}

beforeAll(() => {
  previousConfigPath = process.env.OPENCLAW_CONFIG_PATH;
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-sessions-history-redact-"));
  useLoggingConfig("redaction-off.json", { redactSensitive: "off" });
});

afterAll(async () => {
  if (previousConfigPath === undefined) {
    deleteTestEnvValue("OPENCLAW_CONFIG_PATH");
  } else {
    setTestEnvValue("OPENCLAW_CONFIG_PATH", previousConfigPath);
  }
  if (tempDir) {
    await closeOpenClawAgentDatabasesAsync(tempDir);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

function forwardHistory({
  total = 2001,
  saved = 0,
  noEligible = false,
  filtered = 0,
  replaceAt = 0,
  churn = false,
  hidden = 0,
  indexed = false,
  grouped = false,
  reset = false,
  backfill = false,
  oversized = false,
  idLength = 1,
  maxHistoryBytes = 1_000_000,
} = {}) {
  const sessionKey = "agent:main:example";
  const id = (seq: number) => (seq === 2 ? "b".repeat(idLength) : String(seq));
  let revision = 0;
  let pages = 0;
  const row = (seq: number) => ({
    role: !revision && seq <= filtered ? "toolResult" : "user",
    timestamp: seq,
    content: oversized && seq === total ? "界".repeat(50_000) : "synthetic",
    __openclaw: { id: id(seq), ...(indexed ? {} : { seq }) },
  });
  const source = { sessionId: "same", source: "db" };
  const anchor = row(saved);
  const token = resolveChatHistoryPageCursors(
    { ...source, hasOlder: true, hasNewer: true },
    [anchor],
    [anchor],
  ).newerCursor;
  const segment: ConversationSegment = saved
    ? { from: `${saved}|${token}`, previous: noEligible ? 0 : saved }
    : {};
  const exhausted: number[] = [];
  const { tool, requests } = historyFixture(
    ({ method, params }) => {
      if (method !== "chat.history") {
        return { key: sessionKey };
      }
      const { limit, offset, cursor } = params as {
        limit: number;
        offset: number;
        cursor?: string;
      };
      expect(cursor).toBeUndefined();
      if (++pages === replaceAt || churn) {
        revision++;
      }
      const end = total - offset;
      const start = Math.max(0, end - limit - (backfill ? 2 : 0));
      const messages = Array.from({ length: end - start }, (_, i) => start + i + 1)
        .filter((n) => n !== hidden)
        .map(row);
      if (grouped && end === total) {
        messages.push(row(end));
      }
      if (backfill) {
        messages.reverse();
      }
      const {
        omission: _omission,
        messagesBytes: _bytes,
        responseHistoryBytes: _budget,
        ...wire
      } = prepareChatHistoryResponsePage(
        {
          messages,
          anchor: {
            ...source,
            source: revision ? `new-${revision}` : reset ? "other" : source.source,
            hasOlder: start > 0,
            hasNewer: offset > 0,
            oldestMessageId: id(start + 1),
            newestMessageId: id(end),
          },
          pagination: {
            offset,
            totalMessages: total,
            rawPageMessages: end - start,
            ...(indexed
              ? {
                  messageSequences: Object.fromEntries(
                    messages.map((m) => [`id:${id(m.timestamp)}`, m.timestamp]),
                  ),
                }
              : {}),
          },
        },
        { entry: undefined, messageId: undefined, maxHistoryBytes },
      );
      return { sessionId: source.sessionId, offset, ...wire };
    },
    {
      agentSessionKey: sessionKey,
      adaptiveRead: true,
      recoveryExhausted: (_, offset) => exhausted.push(offset),
      historyAfter: (_, data) => {
        conversationReadActivity.set(data, { scan: {}, activity: total, segment });
        return undefined;
      },
    },
  );
  return {
    segment,
    exhausted,
    requests,
    read: (limit = 200, offset = 0) =>
      readHistory(tool, { sessionKey, conversationOnly: true, offset, limit }),
  };
}

it.each([2, 3, 6, 10])(
  "discards same-length replacement at history request %i",
  async (replaceAt) => {
    const { read, segment, requests } = forwardHistory({
      filtered: (replaceAt - 2) * 200,
      replaceAt,
    });
    const page = await read();
    expect(page.messages).toMatchObject(
      Array.from({ length: 200 }, (_, i) => ({ timestamp: i + 1 })),
    );
    expect(requests.filter((x) => x.method === "chat.history").length).toBeGreaterThan(replaceAt);
    expect(segment.next).toMatch(/^200\|/);
  },
);

it("defers a constantly changing transcript without advancing a position", async () => {
  const { read, segment, exhausted, requests } = forwardHistory({ churn: true });
  await expect(read()).rejects.toThrow(/window moved/i);
  expect(segment.next).toBeUndefined();
  expect(exhausted).toEqual([0]);
  expect(requests.length).toBeLessThan(10);
});

it.each([1024, 1025])(
  "does not finish mid-history after a filtered page (ID length %i)",
  async (idLength) => {
    const { segment, exhausted, read } = forwardHistory({ idLength, filtered: 1 });
    if (idLength > 1024) {
      await expect(read(1)).rejects.toThrow("lacks a continuation");
      expect(exhausted).toEqual([0]);
    } else {
      expect((await read(1)).messages).toMatchObject([{ timestamp: 2 }]);
      expect(segment.next).toMatch(/^2\|/);
    }
  },
);

it.each(["reset", "projected", "filtered", "empty", "grouped", "hidden", "oversized tool"])(
  "resumes only a verified current boundary: %s",
  async (mode) => {
    const { read, segment } = forwardHistory({
      saved: 3,
      total: mode === "empty" ? 0 : 4,
      reset: mode === "reset",
      backfill: mode === "projected" || mode === "hidden",
      filtered: mode === "filtered" || mode === "oversized tool" ? 4 : 0,
      oversized: mode === "oversized tool",
      hidden: mode === "hidden" ? 4 : 0,
      grouped: mode === "grouped",
    });
    const page = await read(3);
    if (mode === "empty" || mode === "hidden" || mode === "filtered" || mode === "oversized tool") {
      expect(page).toMatchObject({ messages: [], finishThrough: 3, hasMore: false });
      expect(Boolean(segment.retire)).toBe(mode === "empty");
    } else {
      expect(page.messages).toMatchObject(
        (mode === "reset" ? [1, 2, 3] : mode === "grouped" ? [4, 4] : [4]).map((timestamp) => ({
          timestamp,
        })),
      );
    }
  },
);

it.each([0, 9])(
  "bounds a filtered scan and checkpoints the raw boundary (hidden %i)",
  async (hidden) => {
    const { read, segment, requests } = forwardHistory({ filtered: 8, hidden });
    const page = await read(1);
    expect(page.messages).toMatchObject(hidden ? [] : [{ timestamp: 9 }]);
    if (hidden) {
      expect(page.finishThrough).toBe(0);
    }
    expect(segment.next).toMatch(/^9\|/);
    expect(requests.filter((r) => r.method === "chat.history")).toHaveLength(10);
  },
);

it("retires an entirely filtered replacement after a partial scan", async () => {
  const first = forwardHistory({ total: 2001, saved: 200, reset: true, filtered: 2001 });
  expect(await first.read()).toMatchObject({ messages: [], finishThrough: 0 });
  expect(first.segment.next).toMatch(/^1800\|/);
  const last = forwardHistory({ saved: 1800, noEligible: true, filtered: 2001 });
  expect(await last.read()).toMatchObject({ messages: [], finishThrough: 0 });
  expect(last.segment.retire).toBe(true);
});

it.each([100, 300, 2001])("uses ordinary offsets for indexed history of %i rows", async (total) => {
  const { read, segment } = forwardHistory({
    indexed: true,
    total,
    saved: total === 2001 ? 0 : 200,
  });
  const from = segment.from;
  const page = await read();
  expect(page.messages).toHaveLength(Math.min(total, 200));
  expect(page.hasMore).toBe(total > 200);
  if (from) {
    expect(segment.from).toBe(from);
    expect(segment.offsetOnly).toBe(true);
  }
  if (total === 300) {
    expect((await read(200, 200)).messages).toHaveLength(100);
  }
});

it("rejects an indexed source replacement between offset calls", async () => {
  const { read, exhausted, segment } = forwardHistory({
    total: 300,
    indexed: true,
    saved: 200,
    replaceAt: 3,
  });
  expect(await read()).toMatchObject({ hasMore: true });
  await expect(read(200, 200)).rejects.toThrow(/window moved/i);
  expect(exhausted).toEqual([200]);
  expect(segment.next).toBeUndefined();
});

it("retires a fully filtered indexed replacement only after the last page", async () => {
  const { read, segment } = forwardHistory({
    indexed: true,
    total: 300,
    saved: 200,
    filtered: 300,
  });
  expect(await read()).toMatchObject({ hasMore: true });
  expect(segment.retire).toBeUndefined();
  expect(await read(200, 200)).toMatchObject({ hasMore: false, finishThrough: 200 });
  expect(segment.retire).toBe(true);
});

it("discards a replaced transcript after reopening a saved position", async () => {
  const { read, segment } = forwardHistory({ saved: 200, filtered: 400, replaceAt: 4 });
  const page = await read();
  expect(page.messages).toMatchObject(
    Array.from({ length: 200 }, (_, i) => ({ timestamp: i + 1 })),
  );
  expect(segment.next).toMatch(/^200\|/);
});

it("narrows byte-clipped windows without skipping eligible rows", async () => {
  const { read, segment } = forwardHistory({ maxHistoryBytes: 400 });
  const page = await read(10);
  expect(page.messages).toMatchObject(
    Array.from({ length: Array.isArray(page.messages) ? page.messages.length : 0 }, (_, i) => ({
      timestamp: i + 1,
    })),
  );
  expect(segment.next).toMatch(/^[1-4]\|/);
});

it("reports an oversized eligible row instead of checkpointing its placeholder", async () => {
  const { read, segment, exhausted } = forwardHistory({ saved: 2000, oversized: true });
  await expect(read()).rejects.toThrow();
  expect(segment.next).toBeUndefined();
  expect(exhausted).toEqual([0]);
});

it("declares complete success and closed error contracts", async () => {
  const tool = createHistoryToolWithMessage("hello");
  const result = await tool.execute("contract", { sessionKey: "main" });
  const linkedResult = await createHistoryToolWithMessage("hello", SESSION_LINK_BASE).execute(
    "linked-contract",
    { sessionKey: "main" },
  );

  expect(tool.outputSchema).toBeDefined();
  expect(Value.Check(tool.parameters, { sessionKey: "main", limit: 1000 })).toBe(true);
  expect(Value.Check(tool.parameters, { sessionKey: "main", limit: 1001 })).toBe(false);
  expect(Value.Check(ChatHistoryParamsSchema, { sessionKey: "main", limit: 1001 })).toBe(false);
  expect(Value.Check(tool.outputSchema!, result.details)).toBe(true);
  expect(result.details).not.toHaveProperty("sessionLinkRule");
  expect(result.details).not.toHaveProperty("view");
  expect(Value.Check(tool.parameters, { sessionKey: "main", view: "exec" })).toBe(true);
  expect(Value.Check(tool.parameters, { sessionKey: "main", view: "files" })).toBe(true);
  expect(Value.Check(tool.parameters, { sessionKey: "main", view: "all" })).toBe(false);
  expect(linkedResult.details).toHaveProperty("sessionLinkRule", SESSION_LINK_RULE);
  expect(Value.Check(tool.outputSchema!, { status: "error", error: "missing" })).toBe(true);
  expect(
    Value.Check(tool.outputSchema!, { status: "forbidden", error: "hidden", extra: true }),
  ).toBe(false);
  const pendingInputs = {
    items: [
      {
        id: "pending-1",
        runId: "run-1",
        message: { role: "user", content: "next" },
        acceptedAt: 1,
        state: "queued",
        queued: true,
      },
      {
        id: "pending-stopped",
        message: { role: "user", content: "Stopped before execution" },
        acceptedAt: 2,
        state: "cancelled",
        endCause: "user-stop",
      },
    ],
    total: 2,
    queuedCount: 1,
  };
  expect(Value.Check(ChatPendingInputsPageSchema, pendingInputs)).toBe(true);
  expect(Value.Check(tool.outputSchema!, { ...readHistoryDetails(result), pendingInputs })).toBe(
    true,
  );
  expect(
    Value.Check(tool.outputSchema!, {
      ...readHistoryDetails(result),
      pendingInputs: {
        ...pendingInputs,
        items: [{ ...pendingInputs.items[1], endCause: "unrecognized" }],
      },
    }),
  ).toBe(false);
  expect(compactToolOutputHint(tool.outputSchema)).toBe(
    '{ bytes: number; contentRedacted: boolean; contentTruncated: boolean; droppedMessages: boolean; messages: Array<unknown>; sessionKey: string; truncated: boolean; hasMore?: boolean; newerCursor?: string; nextOffset?: number; offset?: number; olderCursor?: string; pendingInputs?: { items: Array<{ acceptedAt: number; id: string; message: unknown; state: "queued" | "cancelled" | "interrupted"; endCause?: string; queued?: true; runId?: string }>; total: number; nextBefore?: number; queuedCount?: number }; scan?: { pages: number; requested: number; stopReason: "end" | "target" | "budget" | "noCursor" | "reset"; resultAnchors?: Array<string> }; sessionLinkRule?: string; totalMessages?: number; view?: "exec" | "files"; windowReset?: boolean } | { error: string; status: "error" | "forbidden" }',
  );
});

it.each(["all", "self"] as const)(
  "conceals missing keys according to %s visibility",
  async (visibility) => {
    const sessionKey = "agent:main:missing";
    const { tool, requests } = historyFixture(
      () => {
        throw new Error(`No session found: ${sessionKey}`);
      },
      {
        config: { tools: { sessions: { visibility } } },
        ...(visibility === "self" ? { agentSessionKey: "agent:main:main" } : {}),
      },
    );
    const result = await tool.execute("missing-explicit-key", { sessionKey });
    if (visibility === "all") {
      expect(result.details).toEqual({ status: "error", error: `No session found: ${sessionKey}` });
    } else {
      expect(result.details).toMatchObject({ status: "forbidden" });
    }
    expect(requests.map((request) => request.method)).toEqual(["sessions.resolve"]);
  },
);

it("returns an empty history for an existing explicit key", async () => {
  const sessionKey = "agent:main:empty";
  const { tool, requests } = historyFixture(
    (request) => (request.method === "sessions.resolve" ? { key: sessionKey } : { messages: [] }),
    { config: { tools: { sessions: { visibility: "all" } } } },
  );

  const result = await tool.execute("existing-empty-key", { sessionKey });

  expect(result.details).toMatchObject({
    sessionKey,
    messages: [],
    bytes: Buffer.byteLength(JSON.stringify(result.details)),
  });
  expect(requests.map((request) => request.method)).toEqual(["sessions.resolve", "chat.history"]);
});

it("does not apply log redaction patterns to recalled session text", async () => {
  useLoggingConfig("custom-patterns.json", {
    redactSensitive: "off",
    redactPatterns: [String.raw`\binternal-ticket-[A-Za-z0-9]+\b`],
  });
  const tool = createHistoryToolWithMessage("follow up on internal-ticket-AbC12345");

  const result = await tool.execute("call-1", { sessionKey: "main" });
  const serialized = JSON.stringify(result.details);

  expect(serialized).toContain("internal-ticket-AbC12345");
  expect((result.details as { contentRedacted?: unknown }).contentRedacted).toBe(false);
});

it("preserves recalled secret-shaped session text", async () => {
  const tool = createHistoryToolWithMessage("OPENROUTER_API_KEY=sk-or-v1-abcdef0123456789");

  const result = await tool.execute("call-1", { sessionKey: "main" });
  const serialized = JSON.stringify(result.details);

  expect(serialized).toContain("sk-or-v1-abcdef0123456789");
  expect(serialized).toContain("OPENROUTER_API_KEY=");
  expect(result.details).toMatchObject({
    contentRedacted: false,
    contentTruncated: false,
    truncated: false,
  });
});

it.each([{}, { queuedCount: 0 }, { queuedCount: 2 }])(
  "preserves the Gateway queue count on an empty pending page: %j",
  async (count) => {
    const page = { items: [], total: 5, nextBefore: 3, ...count };
    const { tool } = historyFixture({
      messages: [],
      pendingInputs: { ...page, hasQueuedInput: true },
    });
    expect((await readHistory(tool)).pendingInputs).toStrictEqual(page);
  },
);

it("returns cancellation metadata without the stopped request on an anchored pending page", async () => {
  const anchor = { role: "assistant", content: "Current reply", __openclaw: { id: "anchor" } };
  const cancelled = { id: "stopped", state: "cancelled", acceptedAt: 1, endCause: "user-stop" };
  const queued = { id: "next", state: "queued", acceptedAt: 2 };
  const interrupted = { id: "saved", state: "interrupted", acceptedAt: 3 };
  const media = [{ kind: "image", url: "media://inbound/next-sketch" }];
  const { tool } = historyFixture({
    messages: [anchor],
    pendingInputs: {
      items: [
        {
          ...cancelled,
          message: {
            role: "user",
            content: [{ type: "text", text: "Draw a withdrawn sketch in /fixture/withdrawn.png" }],
            __openclaw: { media: [{ kind: "image", url: "media://inbound/withdrawn-sketch" }] },
          },
        },
        {
          ...queued,
          message: { role: "user", content: "Draw the next sketch", __openclaw: { media } },
        },
        { ...interrupted, message: { role: "user", content: "Inspect the saved sketch" } },
      ],
      total: 5,
      nextBefore: 2,
    },
  });
  const result = await tool.execute("stopped-input", {
    sessionKey: "main",
    messageId: "anchor",
    pendingBefore: 5,
  });

  expect(result.details).toMatchObject({
    messages: [anchor],
    truncated: false,
    pendingInputs: {
      items: [
        { ...cancelled, message: null },
        { ...queued, message: { role: "user", content: "Draw the next sketch", media } },
        { ...interrupted, message: { role: "user", content: "Inspect the saved sketch" } },
      ],
      total: 5,
      nextBefore: 2,
    },
  });
  expect(JSON.stringify(result)).not.toContain("withdrawn");
});

it("keeps accepted inputs separate, bounded, and addressable by their own cursor", async () => {
  const items = Array.from({ length: 20 }, (_, index) => ({
    id: `00000000-0000-0000-0000-${String(index).padStart(12, "0")}`,
    runId: "do-not-expose-correlation",
    state: "interrupted",
    acceptedAt: 1_700_000_000_000,
    steerNow: { status: "available", tools: ["exec"] },
    message: {
      role: "user",
      content: `OPENROUTER_API_KEY=sk-or-v1-abcdef0123456789 ${"queued input ".repeat(1000)}`,
    },
  }));
  const { tool, requests } = historyFixture({
    messages: [{ role: "assistant", content: "Canonical reply" }],
    pendingInputs: { items, total: 23, nextBefore: 4 },
  });
  const result = await tool.execute("pending-cursor", { sessionKey: "main", pendingBefore: 24 });
  const details = result.details as {
    messages: unknown[];
    pendingInputs: { items: unknown[]; total: number; nextBefore: number };
    contentRedacted: boolean;
    bytes: number;
  };
  expect(requireGatewayRequest(requests, "chat.history").params).toMatchObject({
    pendingBefore: 24,
  });
  expect(details.messages).toEqual([{ role: "assistant", content: "Canonical reply" }]);
  expect(details.pendingInputs).toMatchObject({ total: 23, nextBefore: 4 });
  expect(details.pendingInputs.items).toHaveLength(20);
  expect(Buffer.byteLength(JSON.stringify(details.pendingInputs))).toBeLessThanOrEqual(4096);
  expect(JSON.stringify(details.pendingInputs)).not.toContain("sk-or-v1-abcdef0123456789");
  expect(JSON.stringify(details.pendingInputs)).not.toContain("do-not-expose-correlation");
  expect(JSON.stringify(details.pendingInputs)).not.toContain("steerNow");
  expect(details.contentRedacted).toBe(false);
  expect(details.bytes).toBeLessThanOrEqual(80 * 1024);
  expect(Value.Check(tool.outputSchema!, details)).toBe(true);
});

it.each([
  { args: { limit: 0 }, error: "limit must be a positive integer" },
  { args: { cursor: "not-a-page" }, error: "Use a returned history page cursor" },
  { args: { offset: "1abc" }, error: "offset must be a non-negative integer" },
  { args: { sessionId: "session-1" }, error: "sessionId requires messageId" },
])("rejects invalid history arguments: $error", async ({ args, error }) => {
  const { tool, requests } = historyFixture({ messages: [] });
  await expect(tool.execute("call-1", { sessionKey: "main", ...args })).rejects.toThrow(error);
  expect(requests).toEqual([]);
});

it("requests explicit offset pages and returns continuation metadata", async () => {
  const { tool, requests } = historyFixture({
    messages: [
      { role: "user", content: "newer" },
      { role: "assistant", content: "latest" },
    ],
    offset: 0,
    nextOffset: 2,
    hasMore: true,
    totalMessages: 4,
  });

  const result = await tool.execute("call-1", { sessionKey: "main", limit: 2, offset: 0 });

  expect(requireGatewayRequest(requests, "chat.history")).toMatchObject({
    method: "chat.history",
    params: { sessionKey: "main", limit: 2, offset: 0 },
  });
  expect(result.details).toMatchObject({
    offset: 0,
    nextOffset: 2,
    hasMore: true,
    totalMessages: 4,
  });
});

it("requests history around a search result message id", async () => {
  const { tool, requests } = historyFixture({
    messages: [
      { role: "user", content: "before" },
      { role: "assistant", content: "matching message" },
      { role: "user", content: "after" },
    ],
  });

  const originalArgs = {
    sessionKey: "main",
    limit: 3,
    offset: 4,
    messageId: "matching-message",
    sessionId: "matching-session",
  };
  const args = { ...originalArgs };
  const result = await tool.execute("call-1", args);

  expect(requireGatewayRequest(requests, "chat.history")).toMatchObject({
    method: "chat.history",
    params: {
      sessionKey: "main",
      limit: 3,
      messageId: "matching-message",
      sessionId: "matching-session",
    },
  });
  expect(result.details).toMatchObject({
    messages: [{ content: "before" }, { content: "matching message" }, { content: "after" }],
  });
  expect(requireGatewayRequest(requests, "chat.history").params).not.toHaveProperty("offset");
  expect(result.details).not.toHaveProperty("offset");
  expect(args).toEqual(originalArgs);
});

it("keeps the anchored message when the history byte cap trims neighbors", async () => {
  const anchorId = "message-10";
  const messages = Array.from({ length: 30 }, (_, index) => ({
    role: index % 2 === 0 ? "user" : "assistant",
    content: `message-${index + 1} ${"x".repeat(4_000)}`,
    __openclaw: { id: `message-${index + 1}`, seq: index + 1 },
  }));
  const { tool } = historyFixture((request) => {
    const limit = (request.params as { limit?: number }).limit ?? messages.length;
    const start = Math.max(0, 9 - Math.floor(limit / 2));
    return { messages: messages.slice(start, start + limit), totalMessages: messages.length };
  });

  const result = await tool.execute("call-1", {
    sessionKey: "main",
    messageId: anchorId,
  });
  const details = readHistoryDetails(result);
  const returnedMessages = details.messages as unknown[];

  expect(returnedMessages.length).toBeLessThan(messages.length);
  expect(returnedMessages.some((message) => readMessageId(message) === anchorId)).toBe(true);
  expect(details).toMatchObject({ truncated: true, droppedMessages: true });
  expect(details.offset).toBeUndefined();
  expect(details.nextOffset).toBeUndefined();
  expect(details.hasMore).toBeUndefined();
});

it("paginates history with default filtering and explicit tool inclusion", async () => {
  const visibleBlock = { type: "text", text: "visible" };
  const visibleMessages = [
    {
      role: "assistant",
      content: [visibleBlock],
      __openclaw: { seq: 7 },
    },
    { role: "custom", customType: "notice", content: "visible notice", __openclaw: { seq: 8 } },
    {
      role: "assistant",
      content: "latest <tool_result>embedded tool text</tool_result>",
      __openclaw: { seq: 9 },
    },
  ];
  const messages = [
    { role: "tool", content: "hidden", __openclaw: { seq: 4 } },
    { role: "toolResult", content: "also hidden", __openclaw: { seq: 5 } },
    {
      role: "custom",
      customType: "openclaw.nested-tool.v1",
      display: true,
      content: [
        { type: "toolCall", id: "nested-call", name: "read", arguments: {} },
        {
          type: "toolResult",
          role: "toolResult",
          toolCallId: "nested-call",
          content: [{ type: "text", text: "nested output" }],
        },
      ],
      __openclaw: { seq: 6 },
    },
    {
      ...visibleMessages[0],
      content: [
        visibleBlock,
        { type: "toolCall", id: "outer-call", name: "read", arguments: {} },
        { type: "tool_use", id: "imported-call", name: "read", input: {} },
      ],
    },
    ...visibleMessages.slice(1),
  ];
  const { tool } = historyFixture({
    messages,
    offset: 0,
    nextOffset: 7,
    hasMore: true,
    totalMessages: 10,
  });

  for (const params of [{}, { includeTools: false }, { conversationOnly: true }]) {
    const details = readHistoryDetails(
      await tool.execute("without-tools", {
        sessionKey: "main",
        offset: 0,
        ...params,
      }),
    );
    expect(details.messages).toEqual(params.conversationOnly ? visibleMessages : messages.slice(3));
    expect(details).toMatchObject({
      offset: 0,
      nextOffset: 7,
      hasMore: true,
      totalMessages: 10,
    });
  }

  const withTools = readHistoryDetails(
    await tool.execute("with-tools", { sessionKey: "main", offset: 0, includeTools: true }),
  );
  expect(withTools.messages).toEqual(messages);
  expect(withTools.nextOffset).toBe(7);
});

it("preserves the anchor and user text while stripping structured tool blocks", async () => {
  const anchor = {
    role: "assistant",
    content: [{ type: "toolCall", id: "call", name: "read", arguments: {} }],
    __openclaw: { id: "tool-only" },
  };
  const text = { type: "text", text: "v".repeat(6000) };
  const result = { type: "tool_result", tool_use_id: "call", content: "hidden" };
  const { tool } = historyFixture({
    messages: [
      anchor,
      { role: "tool_result", content: [text] },
      { role: "function", content: "result" },
      { role: "user", content: [result, text] },
    ],
  });

  const details = readHistoryDetails(
    await tool.execute("anchored", {
      sessionKey: "main",
      messageId: "tool-only",
      conversationOnly: true,
      maxChars: 16_000,
    }),
  );
  expect(details.messages).toEqual([
    { ...anchor, content: [] },
    { role: "user", content: [text] },
  ]);
  expect(details).toMatchObject({ truncated: false, droppedMessages: false });
});

it("omits Claude CLI tool blocks and signature-only thinking only for conversation-only recall", async () => {
  const reasoning = { type: "thinking", thinking: "Check the result", signature: "signed" };
  const answer = { type: "text", text: "The final reply" };
  const imported = {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "", signature: "opaque-signature" },
      { type: "redacted_thinking", data: "opaque-redacted-data" },
      { type: "toolcall", id: "claude-call", name: "Read", arguments: { file_path: "sample" } },
      { type: "tool_result", tool_use_id: "claude-call", content: "sample contents" },
      reasoning,
      answer,
    ],
    __openclaw: { id: "claude-answer", importedFrom: "claude-cli" },
  };
  const { tool } = historyFixture({ messages: [imported] });

  for (const params of [
    {},
    { includeTools: false },
    { includeTools: true },
    { conversationOnly: true },
  ]) {
    const { messages } = readHistoryDetails(
      await tool.execute("claude-import", { sessionKey: "main", ...params }),
    );
    const shownReasoning = { type: "thinking", thinking: "Check the result" };
    expect(messages).toEqual([
      {
        ...imported,
        content: params.conversationOnly
          ? [shownReasoning, answer]
          : [
              { type: "thinking", thinking: "" },
              { type: "redacted_thinking" },
              ...imported.content.slice(2, 4),
              shownReasoning,
              answer,
            ],
      },
    ]);
  }
});

it.each([
  {
    name: "projected siblings from the same row",
    offset: 0,
    nextOffset: 2,
    messages: [
      { role: "assistant", content: "projected sibling", __openclaw: { seq: 8 } },
      { role: "assistant", content: "latest", __openclaw: { seq: 9 } },
    ],
  },
  {
    name: "advancing past an already-returned row",
    offset: 4,
    nextOffset: 5,
    messages: [{ role: "assistant", content: "visible", __openclaw: { seq: 7 } }],
  },
])("preserves the Gateway replay cursor: $name", async ({ messages, offset, nextOffset }) => {
  const pagination = { offset, nextOffset, hasMore: true, totalMessages: 10 };
  const { tool } = historyFixture({
    messages,
    ...pagination,
  });
  const result = await tool.execute("cursor-progress", { sessionKey: "main", offset });
  expect(result.details).toMatchObject(pagination);
});

it("reads an old child from its exact durable lineage row", async () => {
  const { tool, requests, targetSessionKey } = childHistoryFixture("old-child");

  const result = await tool.execute("old-child-history", {
    sessionKey: targetSessionKey,
    limit: 1,
  });

  expect(result.details).toMatchObject({
    sessionKey: targetSessionKey,
    messages: [{ role: "assistant", content: "durable child history" }],
  });
  expect(requests.map((request) => request.method)).toEqual([
    "sessions.resolve",
    "sessions.describe",
    "chat.history",
  ]);
});

it("rejects a durable history grant when the target incarnation changes", async () => {
  const { tool, requests, targetSessionKey } = childHistoryFixture("old-child-race", true);

  await expect(
    tool.execute("old-child-history-race", { sessionKey: targetSessionKey, maxChars: 64_000 }),
  ).rejects.toThrow(`Session "${targetSessionKey}" changed after access was granted.`);
  expect(requests.some((request) => request.method === "chat.history")).toBe(false);
});

it("honors a scoped incarnation grant through the sandbox visibility clamp", async () => {
  const { tool, requests, unregister, targetSessionKey } = scopedHistoryFixture("scoped-grant");
  try {
    const result = await tool.execute("scoped-grant", { sessionKey: targetSessionKey });

    expect(result.details).toMatchObject({
      sessionKey: targetSessionKey,
      messages: [{ role: "assistant", content: "visible" }],
    });
    expect(requests.map((request) => request.method)).toEqual(["chat.history"]);
  } finally {
    unregister();
  }
});

it.each([
  { name: "incarnation", patch: { sessionId: "replacement-incarnation", updatedAt: 2 } },
  { name: "archived", patch: { sessionId: "main-incarnation", updatedAt: 2, archivedAt: 2 } },
])("rejects a scoped grant when the target is $name before the read", async ({ name, patch }) => {
  const { tool, requests, unregister, targetSessionKey } = scopedHistoryFixture(
    `scoped-grant-${name}-race`,
    (storePath) => replaceSessionEntrySync({ storePath, sessionKey: "agent:main:main" }, patch),
  );
  try {
    await expect(
      tool.execute("scoped-grant-race", { sessionKey: targetSessionKey }),
    ).rejects.toThrow(`Session "${targetSessionKey}" changed after access was granted.`);
    expect(requests.some((request) => request.method === "chat.history")).toBe(false);
  } finally {
    unregister();
  }
});

it.each([
  { requested: "global", requester: "global", agentId: "ops", resolved: "global" },
  {
    requested: "current",
    requester: "agent:research:main",
    agentId: "research",
    resolved: "agent:research:main",
  },
])(
  "resolves $requested history under $agentId",
  async ({ requested, requester, agentId, resolved }) => {
    const { tool, requests } = historyFixture(
      { messages: [] },
      {
        agentSessionKey: requester,
        ...(requested === "current" ? { requesterAgentIdOverride: "research" } : {}),
        config: {
          session: { store: path.join(tempDir!, `owned-${requested}.sqlite`), scope: "global" },
          agents: {
            ownership: "explicit",
            defaults: { sessionStore: { agentId: "ops" } },
            entries: { ops: {}, research: {} },
          },
        },
      },
    );

    await tool.execute("owned-history", { sessionKey: requested });
    expect(requests).toContainEqual({
      method: "chat.history",
      params:
        requested === "current"
          ? { sessionKey: resolved }
          : expect.objectContaining({ sessionKey: resolved, agentId }),
    });
    if (requested === "current") {
      expect(requests.some((request) => request.method === "sessions.resolve")).toBe(false);
    }
  },
);

it.each([4000, 4001, 16000])(
  "recovers %i visible characters only when requested",
  async (length) => {
    const text = "x".repeat(length);
    const { tool, requests } = historyFixture({ messages: [{ role: "user", content: text }] });
    const baseline = await readHistory(tool);
    expect(baseline.contentTruncated).toBe(length > 4000);
    const full = await readHistory(tool, { maxChars: 64000 });
    expect(full.messages).toEqual([{ role: "user", content: text }]);
    expect(full.contentTruncated).toBe(false);
    expect(requests.findLast((request) => request.method === "chat.history")?.params).toMatchObject(
      { maxChars: 64000 },
    );
  },
);

it("replays locally omitted expanded rows without skipping source positions", async () => {
  const messages = [1, 2, 3].map((seq) => ({
    role: "user",
    content: "x".repeat(40000),
    __openclaw: { id: "expanded-" + seq, seq },
  }));
  const { tool } = historyFixture((request) => {
    if (request.method !== "chat.history") {
      return {};
    }
    const { offset = 0, limit = 3 } = request.params as { offset?: number; limit?: number };
    const start = Math.max(0, 3 - offset - limit);
    return {
      messages: messages.slice(start, 3 - offset),
      offset,
      nextOffset: 3 - start,
      hasMore: start > 0,
      totalMessages: 3,
    };
  });
  const first = await readHistory(tool, { offset: 0, maxChars: 64000 });
  expect((first.messages as unknown[]).map(readMessageId)).toEqual(["expanded-2", "expanded-3"]);
  expect(first).toMatchObject({ droppedMessages: true, nextOffset: 2, hasMore: true });
  const second = await readHistory(tool, {
    offset: first.nextOffset,
    maxChars: 64000,
  });
  expect((second.messages as unknown[]).map(readMessageId)).toEqual(["expanded-1"]);
  expect(second.hasMore).toBe(false);
});

it("keeps indivisible oversized expanded text explicitly incomplete", async () => {
  const { tool } = historyFixture({
    messages: [
      { role: "user", content: "🦊".repeat(30000), __openclaw: { id: "large-visible", seq: 1 } },
    ],
    offset: 0,
    totalMessages: 1,
    hasMore: false,
  });
  const details = await readHistory(tool, { offset: 0, maxChars: 64000 });
  expect(details).toMatchObject({ truncated: true, droppedMessages: true });
  expect((details.messages as unknown[]).map(readMessageId)).toEqual(["large-visible"]);
  expect(JSON.stringify(details.messages)).toContain("message too large");
});

it("does not widen private cross-agent reads with expanded text", async () => {
  const { tool, requests } = historyFixture(
    { key: "agent:other:private", agentId: "other" },
    { agentSessionKey: "agent:main:main", config: { tools: { sessions: { visibility: "self" } } } },
  );
  const result = await tool.execute("private-expanded", {
    sessionKey: "agent:other:private",
    maxChars: 64_000,
  });
  expect(result.details).toMatchObject({ status: "forbidden" });
  expect(requests.some((request) => request.method === "chat.history")).toBe(false);
});

it("bounds opt-in text expansion in both schema and direct execution", async () => {
  const { tool, requests } = historyFixture({ messages: [] });
  expect(Value.Check(tool.parameters, { sessionKey: "main", maxChars: 64_000 })).toBe(true);
  expect(Value.Check(tool.parameters, { sessionKey: "main", maxChars: 64_001 })).toBe(false);
  await expect(
    tool.execute("over-expanded", { sessionKey: "main", maxChars: 64_001 }),
  ).rejects.toThrow("64000");
  expect(requests).toEqual([]);
});

it("does not expand reasoning or tool argument previews", async () => {
  const blocks = [
    { type: "thinking", thinking: "r".repeat(6000) },
    { type: "toolCall", partialJson: "a".repeat(6000), text: "c".repeat(6000) },
  ];
  const { tool } = historyFixture({ messages: [{ role: "assistant", content: blocks }] });
  const normal = await readHistory(tool);
  const expanded = await readHistory(tool, { maxChars: 64000 });
  expect(expanded.messages).toEqual(normal.messages);
});

it.each([false, true])(
  "reports only retained content clipping when tool details overflow (%s)",
  async (clipText) => {
    const { sanitizeChatHistoryMessage } =
      await import("../../gateway/chat-display-projection.sanitize.js");
    const source = {
      role: "toolResult",
      content: "done",
      details: { diff: "x".repeat(9_000) },
      __openclaw: { id: "edit" },
    };
    const first = sanitizeChatHistoryMessage(source).message;
    const projected = sanitizeChatHistoryMessage(first, clipText ? 2 : undefined).message;
    const { tool } = historyFixture({ messages: [projected] });
    const result = await readHistory(tool, { includeTools: true });
    expect(result).toMatchObject({ truncated: clipText, contentTruncated: clipText });
    expect(result.messages).toEqual([
      {
        role: "toolResult",
        content: clipText ? "do" : "done",
        __openclaw: { id: "edit", ...(clipText ? { truncated: true, reason: "display-cap" } : {}) },
      },
    ]);
  },
);

it.each(["user", "assistant"])(
  "counts only visible clipping in mixed %s conversation rows",
  async (role) => {
    const { sanitizeChatHistoryMessage } =
      await import("../../gateway/chat-display-projection.sanitize.js");
    for (const clipProse of [false, true]) {
      const source = {
        role,
        content: [
          role === "user"
            ? { type: "tool_result", tool_use_id: "call", content: "x".repeat(70000) }
            : { type: "thinking", thinking: "r".repeat(12000) },
          { type: "text", text: clipProse ? "v".repeat(70000) : "Complete reply" },
        ],
        __openclaw: { id: "mixed" },
      };
      const { tool } = historyFixture((request) => {
        if (request.method !== "chat.history") {
          return {};
        }
        const { maxChars } = request.params as { maxChars: number };
        const first = sanitizeChatHistoryMessage(source, maxChars).message;
        return { messages: [sanitizeChatHistoryMessage(first, maxChars).message] };
      });
      for (const maxChars of [16000, 64000]) {
        const ordinary = await readHistory(tool, { maxChars });
        expect(ordinary.contentTruncated).toBe(true);
        const conversation = await readHistory(tool, { maxChars, conversationOnly: true });
        expect(conversation).toMatchObject({ truncated: clipProse, contentTruncated: clipProse });
        const [message] = conversation.messages as (typeof source)[];
        expect(message?.content).toHaveLength(role === "user" ? 1 : 2);
        if (role === "assistant") {
          expect(message?.content[0]?.thinking).toHaveLength(4014);
        }
        const text = message?.content.at(-1)?.text;
        expect(text).toBe(clipProse ? "v".repeat(maxChars) + "\n…(truncated)…" : "Complete reply");
      }
    }
  },
);

it.each(["display-cap", "oversized"])("retains upstream %s incompleteness", async (reason) => {
  const meta = { id: "upstream-clipped", truncated: true, reason };
  const { tool } = historyFixture({
    messages: [{ role: "assistant", content: "x".repeat(64000), __openclaw: meta }],
  });
  const details = await readHistory(tool, {
    maxChars: 64000,
    conversationOnly: true,
  });
  expect(details).toMatchObject({ contentTruncated: true, truncated: true });
});

it("marks a locally split source-row group incomplete rather than silently skipping siblings", async () => {
  const messages = [1, 2, 3].map((id) => ({
    role: "assistant",
    content: "x".repeat(40000),
    __openclaw: { id: "sibling-" + id, seq: 1 },
  }));
  const { tool } = historyFixture({ messages, offset: 0, totalMessages: 1, hasMore: false });
  const details = await readHistory(tool, { offset: 0, maxChars: 64000 });
  expect(details).toMatchObject({ truncated: true, droppedMessages: true });
  expect((details.messages as unknown[]).map(readMessageId)).toEqual(messages.map(readMessageId));
  expect(details.contentTruncated).toBe(true);
  expect(JSON.stringify(details.messages)).toContain("message too large");
});

it.each(["input_text", "output_text"])(
  "expands supported visible %s through real display projection",
  async (type) => {
    const source = {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "call", content: "ok" },
        { type, text: "v".repeat(6000) },
      ],
    };
    const { tool } = await projectedHistoryFixture(source);
    const details = await readHistory(tool, { maxChars: 64000 });
    expect(JSON.stringify(details.messages)).toContain("v".repeat(6000));
    expect(details.contentTruncated).toBe(false);
  },
);

it("keeps reasoning-variant thinking at the existing upstream preview bound", async () => {
  const source = {
    role: "assistant",
    content: [{ type: "reasoning", thinking: "r".repeat(50000) }],
  };
  const { tool } = await projectedHistoryFixture(source);
  const normal = await readHistory(tool);
  const expanded = await readHistory(tool, { maxChars: 64000 });
  expect(expanded.messages).toEqual(normal.messages);
  expect(JSON.stringify(expanded.messages)).not.toContain("r".repeat(8001));
});

it.each([
  { role: "tool" },
  { role: "toolResult" },
  { role: "tool_result" },
  { role: "function" },
  { role: "custom", toolName: "read", toolCallId: "read-1" },
])("preserves $role result previews when visible text expands", async (envelope) => {
  const text = "t".repeat(6000);
  const { tool } = historyFixture({
    messages: [
      { ...envelope, content: text },
      { ...envelope, content: [{ type: "text", text }] },
      { ...envelope, text },
    ],
  });
  const normal = await readHistory(tool, { includeTools: true });
  const expanded = await readHistory(tool, {
    includeTools: true,
    maxChars: 64000,
  });
  expect(expanded.messages).toEqual(normal.messages);
});

it("does not shrink reasoning and tool previews when visible text is shortened", async () => {
  const source = {
    role: "assistant",
    content: [
      { type: "text", text: "v".repeat(200) },
      { type: "reasoning", thinking: "r".repeat(6000) },
      { type: "thinking", thinking: "s".repeat(6000) },
      { type: "toolCall", partialJson: "a".repeat(6000), text: "c".repeat(6000) },
    ],
  };
  const { tool } = await projectedHistoryFixture(source);
  const normal = await readHistory(tool);
  const shortened = await readHistory(tool, { maxChars: 100 });
  const normalMessage = (normal.messages as (typeof source)[])[0];
  const shortenedMessage = (shortened.messages as (typeof source)[])[0];
  expect(shortenedMessage?.content.slice(1)).toEqual(normalMessage?.content.slice(1));
  expect(shortenedMessage?.content[0]?.text).toBe("v".repeat(100) + "\n…(truncated)…");
});

it("preserves nested tool-result content at the upstream preview bound", async () => {
  const source = {
    role: "custom",
    customType: "openclaw.nested-tool.v1",
    content: [{ type: "toolResult", content: [{ type: "text", text: "n".repeat(20000) }] }],
  };
  const { tool } = await projectedHistoryFixture(source);
  const normal = await readHistory(tool, { includeTools: true });
  const expanded = await readHistory(tool, {
    includeTools: true,
    maxChars: 64000,
  });
  expect(expanded.messages).toEqual(normal.messages);
  expect(expanded.contentTruncated).toBe(true);
});
