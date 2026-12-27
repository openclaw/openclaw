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
import { createSessionVisibilityChecker } from "../../plugin-sdk/session-visibility.js";
import { closeOpenClawAgentDatabasesAsync } from "../../state/openclaw-agent-db-lifecycle.js";
import { deleteTestEnvValue, setTestEnvValue } from "../../test-utils/env.js";
import { ConversationScribeWork } from "../knowledge-conversation-scribe.js";
import { describeSessionLinkRule } from "../tool-description-presets.js";
import {
  resolveToolResultBudget,
  runWithToolResultDelivery,
  toolResultFitsBudget,
} from "../tool-result-limits.js";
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

function scopedHistoryFixture(
  name: string,
  mutate?: (storePath: string) => void,
  messages: unknown[] = [{ role: "assistant", content: "visible" }],
) {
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
    (request) => (request.method === "chat.history" ? { messages } : {}),
    {
      historyAfter: () => undefined,
      agentSessionKey: requesterSessionKey,
      sandboxed: true,
      config: {
        session: { store: storePath },
        tools: { sessions: { visibility: "self" } },
        agents: { defaults: { sandbox: { sessionToolsVisibility: "spawned" } } },
      },
    },
  );
  return { ...fixture, unregister, targetSessionKey, storePath };
}

function childHistoryFixture(name: string, replace = false, page?: Record<string, unknown>) {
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
        return page ?? { messages: [{ role: "assistant", content: "durable child history" }] };
      }
      throw new Error(`unexpected method: ${request.method}`);
    },
    {
      historyAfter: () => undefined,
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
    expect(messages).toEqual([
      params.conversationOnly ? { ...imported, content: [reasoning, answer] } : imported,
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

function historyPart(result: Record<string, unknown>) {
  const messages = result.messages as {
    __openclaw?: { part?: { offset: number; sha256: string; nextCursor?: string } };
  }[];
  return messages[0]?.["__openclaw"]?.part;
}

function scribeFixture(
  reply: Parameters<typeof historyFixture>[0],
  options: Parameters<typeof historyFixture>[1] = {},
) {
  return historyFixture(reply, { historyAfter: () => undefined, ...options });
}

const recovery = { conversationOnly: true, offset: 0, limit: 1, maxChars: 64000 };
const oversizedText = "я".repeat(34885) + "\n".repeat(916) + "x".repeat(10544);
const largeRow = { role: "user", content: oversizedText, __openclaw: { id: "large" } };

it.each(["main", "current", "agent:main:main"])(
  "preserves public navigation for %s",
  async (sessionKey) => {
    const older = { role: "user", content: "older" };
    const { tool } = historyFixture(
      ({ params }) => {
        const offset = (params as { offset?: number }).offset;
        return offset === 1
          ? { messages: [older], offset, hasMore: false }
          : { messages: [largeRow], offset: 0, hasMore: true, nextOffset: 1 };
      },
      { agentSessionKey: "agent:main:main" },
    );
    const first = await readHistory(tool, { ...recovery, sessionKey });
    expect(first).toMatchObject({ hasMore: true, nextOffset: 1, contentTruncated: true });
    expect(JSON.stringify(first.messages)).toContain(
      "[sessions_history omitted: message too large]",
    );
    expect(
      await readHistory(tool, { ...recovery, sessionKey, offset: first.nextOffset }),
    ).toMatchObject({ messages: [older] });
  },
);

it("rejects unbound continuation", async () => {
  const { tool } = historyFixture({ messages: [largeRow] });
  expect(tool.parameters).not.toHaveProperty("properties.partCursor");
  await expect(
    readHistory(tool, { ...recovery, partCursor: "a".repeat(64) + ".1" }),
  ).rejects.toThrow("partCursor");
});

it.each([undefined, "", "  "])("rejects missing keys %j", async (sessionKey) => {
  await expect(
    readHistory(scribeFixture({ messages: [] }).tool, { ...recovery, sessionKey }),
  ).rejects.toThrow("sessionKey required");
});

it.each(["", "   ", "small"])("keeps ordinary pages %j", async (content) => {
  const row = { ...largeRow, content };
  expect(await readHistory(scribeFixture({ messages: [row] }).tool, recovery)).toMatchObject({
    messages: [row],
    contentTruncated: false,
  });
});

it.each([
  { conversationOnly: false },
  { limit: undefined },
  { offset: undefined },
  { maxChars: undefined },
  { messageId: "large" },
])("keeps recovery explicit %j", async (change) => {
  const result = await readHistory(scribeFixture({ messages: [largeRow] }).tool, {
    ...recovery,
    ...change,
  });
  expect(result.contentTruncated).toBe(true);
  expect(historyPart(result)).toBeUndefined();
});

it.each([
  { row: { ...largeRow, __openclaw: undefined } },
  { row: { ...largeRow, __openclaw: { id: "large", truncated: true } } },
  { row: largeRow, windowReset: true },
  { row: { ...largeRow, content: "界".repeat(64001) } },
  { row: { ...largeRow, extra: "z".repeat(82000) } },
])("keeps unsafe rows incomplete %#", async ({ row, windowReset }) => {
  const result = await readHistory(scribeFixture({ messages: [row], windowReset }).tool, recovery);
  expect(result.contentTruncated).toBe(true);
  expect(historyPart(result)).toBeUndefined();
});

it.each([0, 2])("reassembles mixed-width child history at offset %i", async (offset) => {
  const text = "a".repeat(12000) + "界".repeat(24000);
  const thinking = Array.from({ length: 16 }, () => ({
    type: "thinking",
    thinking: "t".repeat(3000),
  }));
  const row = { ...largeRow, role: "assistant", content: [...thinking, { type: "text", text }] };
  const { tool, targetSessionKey, requests } = childHistoryFixture(`mixed-${offset}`, false, {
    messages: [row],
    offset,
    hasMore: true,
    nextOffset: offset + 1,
  });
  let partCursor: string | undefined;
  let joined = "";
  do {
    const result = await readHistory(tool, {
      ...recovery,
      sessionKey: targetSessionKey,
      offset,
      partCursor,
    });
    expect(result.status).not.toBe("error");
    expect(result.bytes).toBe(Buffer.byteLength(JSON.stringify(result)));
    expect(result.bytes).toBeLessThanOrEqual(81920);
    const part = historyPart(result);
    expect(part?.offset).toBe(joined.length);
    const [message] = result.messages as { content: { text?: string }[] }[];
    expect(message?.content.slice(0, -1)).toEqual(thinking);
    const chunk = message?.content.at(-1)?.text;
    expect(chunk).toBeTruthy();
    joined += chunk;
    partCursor = part?.nextCursor;
    expect(result.nextOffset).toBe(partCursor ? undefined : offset + 1);
  } while (partCursor && joined.length < text.length);
  expect(joined).toBe(text);
  const reads = requests.filter((request) => request.method === "chat.history");
  expect(reads.length).toBeGreaterThan(1);
  for (const read of reads) {
    expect(read.params).toMatchObject({ sessionKey: targetSessionKey, offset });
  }
});

function plannedHistory(batch: boolean, archived: boolean, offset = 0) {
  const key = archived ? "agent:main:archive" : "agent:main:source";
  const work = ConversationScribeWork.fromPrompt(
    "agent:main:scribe",
    `- Conversations: active and archived, from any time.\n${batch ? "- Each run: learn up to 1 pending conversations.\n" : ""}Use knowledge_plan_conversations.`,
  )!;
  const observe = (name: string, details: Record<string, unknown>) =>
    work.observe(name, { details }, false);
  observe("sessions_list", {
    sessions: [{ key, archived, updatedAt: 1046 }],
    hasMore: false,
  });
  observe("knowledge_plan_conversations", { pending: [key], covered: [] });
  const messages = [{ ...largeRow, timestamp: 1000 }];
  const { tool } = historyFixture(
    {
      messages,
      offset,
      hasMore: false,
    },
    {
      historyAfter: (sessionKey, result) => work.historyAfter(sessionKey, result),
      recoveryExhausted: (sessionKey, pageOffset) => work.recoveryExhausted(sessionKey, pageOffset),
    },
  );
  return { key, work, observe, messages, tool };
}

it.each(
  [true, false].flatMap((batch) =>
    [0, 2, "stall", "reset"].map((scenario) => ({ batch, scenario })),
  ),
)("resumes outstanding Scribe parts ($batch, $scenario)", async ({ batch, scenario }) => {
  const offset = typeof scenario === "number" ? scenario : 0;
  const { key, work, observe, tool } = plannedHistory(batch, offset > 0, offset);
  if (offset) {
    const page = {
      sessionKey: key,
      messages: [{ timestamp: 1001 }],
      offset: 0,
      hasMore: true,
      nextOffset: offset,
    };
    work.historyAfter(key, page);
    observe("sessions_history", page);
  }
  let partCursor: string | undefined;
  for (const reply of [
    offset ? "Scribe status: needs-attention" : "Scribe status: needs attention",
    offset ? "   " : "",
    "Scribe status: on",
  ]) {
    const details = await readHistory(tool, { ...recovery, offset, sessionKey: key, partCursor });
    observe("sessions_history", details);
    partCursor = historyPart(details)?.nextCursor;
    expect(partCursor).toBeDefined();
    expect(work.checkReply("Scribe status: failed — Stop")).toBeUndefined();
    expect(work.checkReply("Scribe status: failed — timeout")).toBeUndefined();
    observe("sessions_history", {});
    const hint = work.checkReply(reply);
    expect(hint).toContain(key);
    expect(hint).toContain(`offset ${offset}`);
    expect(hint).toContain(`partCursor: "${partCursor}"`);
    expect(work.failure).toBeUndefined();
    if (scenario === "stall") {
      work.checkReply(reply);
      work.checkReply(reply);
      expect(work.failure).toContain("failed");
      return;
    }
    if (scenario === "reset") {
      observe("sessions_history", { sessionKey: key, windowReset: true, messages: [] });
      expect(work.check()).toContain("offset 0");
      observe("sessions_history", {
        sessionKey: key,
        offset,
        messages: [],
        contentTruncated: true,
      });
      const retry = work.check();
      expect(retry).toContain("maxChars: 64000");
      expect(retry).not.toContain("partCursor");
      if (!batch) {
        expect(work.checkReply("Scribe status: needs attention")).toBeUndefined();
      }
      return;
    }
  }
  observe(
    "sessions_history",
    await readHistory(tool, { ...recovery, offset, sessionKey: key, partCursor }),
  );
  expect(work.check()).toContain("knowledge_finish_conversation");
  expect(work.failure).toBeUndefined();
});

it.each(
  [true, false].flatMap((batch) =>
    ["complete", "changed", "empty", "replaced"].map((mode) => ({ batch, mode })),
  ),
)(
  "requires contiguous parts and releases rejected recovery ($batch, $mode)",
  async ({ batch, mode }) => {
    const { key, work, messages, tool } = plannedHistory(batch, true);
    const pages = [];
    let partCursor: string | undefined;
    do {
      const details = await readHistory(tool, { ...recovery, sessionKey: key, partCursor });
      pages.push({ details });
      partCursor = historyPart(details)?.nextCursor;
    } while (partCursor && pages.length < 5);
    expect(pages).toHaveLength(4);
    const [first, second, third, last] = pages;
    for (const sequence of [[last], [first, third, last], [first, second, third]]) {
      for (const page of sequence) {
        work.observe("sessions_history", page, false);
      }
      expect(() => work.publicationWindow(key, 1000)).toThrow("No complete read");
    }
    if (mode !== "complete") {
      if (batch) {
        expect(work.inventory()?.batchLimit).toBe(0);
      }
      if (mode === "empty") {
        messages.length = 0;
      } else if (mode === "changed") {
        messages[0]!.content += "!";
      } else {
        messages[0]!["__openclaw"] = { id: "replacement" };
      }
      const rejected = await readHistory(tool, {
        ...recovery,
        sessionKey: key,
        partCursor: historyPart(third!.details)?.nextCursor,
      });
      expect(rejected.status).toBe("error");
      work.observe("sessions_history", { details: rejected }, true);
      work.observe("sessions_history", last, false);
      expect(() => work.publicationWindow(key, 1000)).toThrow("No complete read");
      if (batch) {
        expect(work.inventory()).toMatchObject({ outstanding: [], batchLimit: 1 });
      } else {
        expect(work.checkReply("Scribe status: needs attention")).toBeUndefined();
      }
      expect(work.check() ?? "").not.toContain("partCursor");
      return;
    }
    work.observe("sessions_history", last, false);
    expect(work.publicationWindow(key, 1000)).toBe(1046);
  },
);

it.each(["main", "current", "agent:main:main"])(
  "pages complete oversized text for %s",
  async (sessionKey) => {
    const blocks = [
      { type: "input_text", text: "a" },
      { type: "text", text: "🦊".repeat(29000) },
      { type: "output_text", text: "end" },
    ];
    const row =
      sessionKey === "main"
        ? largeRow
        : sessionKey === "current"
          ? { role: "user", text: oversizedText, __openclaw: largeRow["__openclaw"] }
          : {
              ...largeRow,
              role: "assistant",
              content: [{ type: "toolCall", name: "hidden" }, ...blocks],
            };
    const { tool, requests } = scribeFixture(
      { messages: [row], offset: 0, nextOffset: 1, hasMore: true },
      { agentSessionKey: "agent:main:main" },
    );
    let partCursor: string | undefined;
    let joined = "";
    let digest;
    do {
      const result = await readHistory(tool, { ...recovery, sessionKey, partCursor });
      expect(historyPart(result)).toBeDefined();
      expect(Value.Check(tool.outputSchema!, result)).toBe(true);
      expect(result.bytes).toBe(Buffer.byteLength(JSON.stringify(result)));
      expect(result.bytes).toBeLessThanOrEqual(81920);
      const part = historyPart(result)!;
      digest ??= part.sha256;
      expect(part.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(part).toMatchObject({ offset: joined.length, sha256: digest });
      const [msg] = result.messages as { text?: string; content: string | typeof blocks }[];
      if (!msg) {
        throw new Error("Missing conversation part");
      }
      expect(JSON.stringify(msg)).not.toContain("hidden");
      const text =
        msg.text ??
        (typeof msg.content === "string" ? msg.content : msg.content.map((b) => b.text).join(""));
      expect(text.length).toBeGreaterThan(0);
      expect(text).not.toMatch(/[\ud800-\udbff]$/);
      joined += text;
      partCursor = part.nextCursor;
      expect(result.nextOffset).toBe(partCursor ? undefined : 1);
      expect(result.contentTruncated).toBe(Boolean(partCursor));
    } while (partCursor && joined.length < 65000);
    expect(joined).toBe(
      sessionKey === "agent:main:main" ? blocks.map((b) => b.text).join("") : oversizedText,
    );
    expect(requests.filter((r) => r.method === "chat.history").length).toBeGreaterThan(1);
  },
);

it.each(["", "  ", "invalid", "a".repeat(64) + ".1"])(
  "rejects invalid continuations %#",
  async (partCursor) => {
    await expect(
      readHistory(scribeFixture({ messages: [largeRow] }).tool, {
        ...recovery,
        partCursor,
        limit: partCursor.endsWith(".1") ? 2 : 1,
      }),
    ).rejects.toThrow("partCursor");
  },
);

it("rejects partCursor with a history cursor or pendingBefore", async () => {
  const { tool, requests } = scribeFixture({ messages: [largeRow] });
  const partCursor = historyPart(await readHistory(tool, recovery))?.nextCursor;
  expect(partCursor).toBeDefined();
  const { olderCursor } = resolveChatHistoryPageCursors(
    {
      sessionId: "session",
      source: "source",
      oldestMessageId: "large",
      newestMessageId: "large",
      hasOlder: true,
      hasNewer: false,
    },
    [],
    [],
  );
  expect(olderCursor).toBeDefined();
  for (const change of [{ cursor: olderCursor, offset: undefined }, { pendingBefore: 1 }]) {
    await expect(readHistory(tool, { ...recovery, partCursor, ...change })).rejects.toThrow(
      "partCursor",
    );
  }
  expect(requests).toHaveLength(1);
});

it.each(["revoked", "replaced"])(
  "rejects a continuation after scoped access changes (%s)",
  async (change) => {
    const { tool, requests, unregister, targetSessionKey, storePath } = scopedHistoryFixture(
      `part-${change}`,
      undefined,
      [largeRow],
    );
    try {
      const params = { ...recovery, sessionKey: targetSessionKey };
      const partCursor = historyPart(await readHistory(tool, params))?.nextCursor;
      expect(partCursor).toBeDefined();
      if (change === "revoked") {
        unregister();
        expect(await readHistory(tool, { ...params, partCursor })).toMatchObject({
          status: "forbidden",
        });
      } else {
        replaceSessionEntrySync(
          { storePath, sessionKey: targetSessionKey },
          { sessionId: "replacement", updatedAt: 2 },
        );
        await expect(readHistory(tool, { ...params, partCursor })).rejects.toThrow(
          "changed after access was granted",
        );
      }
      expect(requests.filter((request) => request.method === "chat.history")).toHaveLength(1);
    } finally {
      unregister();
    }
  },
);

it("binds the Scribe cursor to every projected message in one stored reply", async () => {
  const first = { ...largeRow, role: "assistant", content: "c".repeat(12000) };
  const final = { ...first, content: "f".repeat(24000) };
  const { tool } = scribeFixture({ messages: [first, final] }, { modelContextWindowTokens: 98000 });
  const partCursor = historyPart(await readHistory(tool, recovery))?.nextCursor;
  expect(partCursor).toBeDefined();
  final.content += "!";
  expect(await readHistory(tool, { ...recovery, partCursor })).toMatchObject({ status: "error" });
  final["__openclaw"] = { id: "other" };
  expect(historyPart(await readHistory(tool, recovery))).toBeUndefined();
});

it("rejects stale parts", async () => {
  const page = { messages: [largeRow] };
  const { tool } = scribeFixture(page);
  const first = await readHistory(tool, recovery);
  const partCursor = historyPart(first)!.nextCursor;
  expect(
    await readHistory(tool, {
      ...recovery,
      partCursor: partCursor?.replace(/\.\d+$/, `.${oversizedText.length}`),
    }),
  ).toMatchObject({ status: "error" });
  page.messages = [{ ...largeRow, content: "🦊".repeat(29000) }];
  const splitPair = historyPart(await readHistory(tool, recovery))!.nextCursor;
  expect(
    await readHistory(tool, { ...recovery, partCursor: splitPair?.replace(/\.\d+$/, ".1") }),
  ).toMatchObject({ status: "error" });
  for (const messages of [
    [{ ...largeRow, content: oversizedText + "!" }],
    [{ ...largeRow, __openclaw: { id: "changed" } }],
    [],
    [{ ...largeRow, content: "small" }],
  ]) {
    page.messages = messages;
    expect(await readHistory(tool, { ...recovery, partCursor })).toMatchObject({ status: "error" });
  }
  page.messages = [largeRow];
  expect(await readHistory(tool, { ...recovery, partCursor, offset: 1 })).toMatchObject({
    status: "error",
  });
});

it.each([
  { lane: "ASCII", context: 98000, text: "a".repeat(24000) },
  { lane: "medium", context: 128000, text: "界".repeat(18000) },
  { lane: "large", context: 200000, text: "\n".repeat(35000) },
  { lane: "bytes", context: undefined, text: "я".repeat(14000), maxBytes: 10000 },
  { lane: "context", context: 12000, text: "🦊\u0001".repeat(3000) },
  { lane: "changing", context: 98000, text: oversizedText, maxBytes: 30000 },
])("fits Scribe reader $lane", async ({ lane, context, text, maxBytes: initialBytes }) => {
  let maxBytes = initialBytes ?? 81920;
  const { tool } = scribeFixture(
    { messages: [{ ...largeRow, content: text }], offset: 0, hasMore: false },
    {
      modelContextWindowTokens: context,
      ...(initialBytes ? { getToolResultMaxBytes: async () => maxBytes } : {}),
    },
  );
  let joined = "";
  let partCursor: string | undefined;
  do {
    const result = await tool.execute("part", { sessionKey: "main", ...recovery, partCursor });
    const block = result.content[0];
    if (block?.type !== "text") {
      throw new Error("Missing history text");
    }
    expect(toolResultFitsBudget(block.text, resolveToolResultBudget(context))).toBe(true);
    expect(Buffer.byteLength(block.text)).toBeLessThanOrEqual(maxBytes);
    const page = readHistoryDetails(result);
    expect(JSON.parse(block.text)).toEqual(page);
    const part = historyPart(page);
    expect(part?.offset).toBe(joined.length);
    const chunk = (page.messages as { content: string }[])[0]!.content;
    expect(chunk.length).toBeGreaterThan(0);
    expect(chunk).not.toMatch(/[\ud800-\udbff]$/);
    joined += chunk;
    partCursor = part?.nextCursor;
    if (lane === "changing") {
      maxBytes = 9000;
    }
  } while (partCursor && joined.length < text.length);
  expect(joined).toBe(text);
  expect(partCursor).toBeUndefined();
});

it.each([undefined, 0, Number.NaN])(
  "keeps an unbounded reader whole (%s)",
  async (modelContextWindowTokens) => {
    const row = { ...largeRow, content: "x".repeat(20000) };
    const { tool } = scribeFixture({ messages: [row] }, { modelContextWindowTokens });
    expect((await readHistory(tool, recovery)).messages).toEqual([row]);
  },
);

it("keeps value delivery whole while an ordinary Scribe read signals incomplete history", async () => {
  const row = { ...largeRow, content: "x".repeat(20000) };
  const { tool } = scribeFixture({ messages: [row] }, { modelContextWindowTokens: 98000 });
  expect(
    (await runWithToolResultDelivery("value", () => readHistory(tool, recovery))).messages,
  ).toEqual([row]);
  expect((await readHistory(tool, { ...recovery, limit: 2 })).contentTruncated).toBe(true);
});

it.each(["metadata", "standalone commentary"])("finishes Scribe paging with %s", async (kind) => {
  const text = kind === "metadata" ? "x".repeat(900) : "c".repeat(24000);
  const row =
    kind === "metadata"
      ? { ...largeRow, content: text, extra: "p".repeat(15400) }
      : {
          ...largeRow,
          role: "assistant",
          content: [{ type: "text", text }],
          openclawStreamFallback: { source: "segment", itemId: "comment", replacementText: text },
        };
  const { olderCursor, newerCursor } = resolveChatHistoryPageCursors(
    {
      sessionId: "session",
      source: "source",
      oldestMessageId: "large",
      newestMessageId: "large",
      hasOlder: true,
      hasNewer: true,
    },
    [],
    [],
  );
  const page = {
    messages: [row],
    offset: 0,
    hasMore: true,
    nextOffset: 1,
    olderCursor,
    newerCursor,
  };
  const { tool } = scribeFixture(page, { modelContextWindowTokens: 98000 });
  let joined = "";
  let partCursor: string | undefined;
  do {
    const result = await readHistory(tool, { ...recovery, partCursor });
    expect(result.error).toBeUndefined();
    const part = historyPart(result);
    expect(part?.offset).toBe(joined.length);
    const [message] = result.messages as { content: string | { text: string }[] }[];
    const content = message!.content;
    const chunk = typeof content === "string" ? content : content[0]!.text;
    expect(chunk.length).toBeGreaterThan(0);
    if (kind === "standalone commentary") {
      expect(message).toMatchObject({
        openclawStreamFallback: { source: "segment", itemId: "comment" },
      });
      expect(message).not.toHaveProperty("openclawStreamFallback.replacementText");
    }
    joined += chunk;
    expect(result.bytes).toBe(Buffer.byteLength(JSON.stringify(result)));
    expect(JSON.stringify(result).length).toBeLessThanOrEqual(16000);
    expect(result).not.toHaveProperty("olderCursor");
    expect(result).not.toHaveProperty("newerCursor");
    partCursor = part?.nextCursor;
    expect(result.contentTruncated).toBe(Boolean(partCursor));
    expect(result.hasMore).toBe(partCursor ? undefined : true);
    expect(result.nextOffset).toBe(partCursor ? undefined : 1);
  } while (partCursor && joined.length < text.length);
  expect(partCursor).toBeUndefined();
  expect(joined).toBe(text);
});

it("keeps Scribe incomplete when the reader cannot fit metadata", async () => {
  const { tool } = scribeFixture(
    { messages: [{ ...largeRow, extra: "x".repeat(17000) }] },
    { modelContextWindowTokens: 98000 },
  );
  const page = await readHistory(tool, recovery);
  expect(page.contentTruncated).toBe(true);
  expect(historyPart(page)).toBeUndefined();
});

const queuedInputPage = {
  items: [
    {
      id: "queued",
      state: "queued",
      acceptedAt: 1,
      message: { role: "user", content: "界".repeat(400) },
    },
  ],
  total: 1,
};

it.each([
  {
    change: "dismissed under constrained reader",
    startsPending: true,
    fits: false,
    context: 98000,
  },
  { change: "dismissed", startsPending: true, fits: false },
  { change: "added", startsPending: false, fits: false },
  { change: "dismissed and the row now fits", startsPending: true, fits: true },
])(
  "continues a part after pending inputs are $change",
  async ({ startsPending, fits, context }) => {
    const text = fits ? "界".repeat(23000) : "a".repeat(12000) + "界".repeat(24000);
    const thinking = Array.from({ length: 4 }, () => ({
      type: "thinking",
      thinking: "t".repeat(3000),
    }));
    const row = { ...largeRow, role: "assistant", content: [...thinking, { type: "text", text }] };
    const before = { messages: [row], offset: 0, hasMore: false };
    const after = { ...before, pendingInputs: queuedInputPage };
    let page: Record<string, unknown> = startsPending ? after : before;
    const { tool } = scribeFixture(() => page, { modelContextWindowTokens: context });
    let partCursor: string | undefined;
    let digest: string | undefined;
    let joined = "";
    do {
      const result = await readHistory(tool, { ...recovery, partCursor });
      expect(result.error).toBeUndefined();
      expect(toolResultFitsBudget(JSON.stringify(result), resolveToolResultBudget(context))).toBe(
        true,
      );
      expect(result.bytes).toBeLessThanOrEqual(81920);
      const part = historyPart(result);
      digest ??= part?.sha256;
      expect(part).toMatchObject({ offset: joined.length, sha256: digest });
      const [message] = result.messages as { content: { type: string; text?: string }[] }[];
      joined += message?.content.find((block) => block.type === "text")?.text ?? "";
      partCursor = part?.nextCursor;
      page = page === before ? after : before;
    } while (partCursor && joined.length < text.length);
    expect(joined).toBe(text);
  },
);

it("starts message parts only when each part can carry enough text", async () => {
  const thinking = Array.from({ length: 14 }, () => ({
    type: "thinking",
    thinking: "t".repeat(4000),
  }));
  const text = "界".repeat(30000);
  const row = { ...largeRow, role: "assistant", content: [...thinking, { type: "text", text }] };
  const page: Record<string, unknown> = { messages: [row], offset: 0, hasMore: false };
  const { tool } = scribeFixture(() => page);
  const partCursor = historyPart(await readHistory(tool, recovery))?.nextCursor;
  expect(partCursor).toBeDefined();
  page.pendingInputs = queuedInputPage;
  const fresh = await readHistory(tool, recovery);
  expect(fresh.contentTruncated).toBe(true);
  expect(historyPart(fresh)).toBeUndefined();
  const next = historyPart(await readHistory(tool, { ...recovery, partCursor }));
  expect(`${next?.sha256}.${next?.offset}`).toBe(partCursor);
  expect(next?.nextCursor).toBeDefined();
});

it("does not let a continuation grant access to a private session", async () => {
  const sessionKey = "agent:other:private";
  const owner = scribeFixture({ messages: [largeRow] }, { agentSessionKey: sessionKey });
  const first = await readHistory(owner.tool, { ...recovery, sessionKey });
  const partCursor = historyPart(first)?.nextCursor;
  expect(partCursor).toBeDefined();
  const { tool, requests } = scribeFixture(
    { key: sessionKey, agentId: "other" },
    { agentSessionKey: "agent:main:main", config: { tools: { sessions: { visibility: "self" } } } },
  );
  expect(await readHistory(tool, { ...recovery, sessionKey, partCursor })).toMatchObject({
    status: "forbidden",
  });
  expect(requests.some((request) => request.method === "chat.history")).toBe(false);
});
