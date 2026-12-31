import fs from "node:fs/promises";
import path from "node:path";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { assert, expect, it } from "vitest";
import { captureRuntimeConfigAsyncReader } from "../../config/config.js";
import {
  replaceSessionEntry,
  resolveSessionTranscriptRuntimeTarget,
} from "../../config/sessions/session-accessor.js";
import { rewritePreparedTranscriptMessageAtAnchor } from "../../config/sessions/session-message-rewrite.js";
import { resolveChatHistoryPageCursors } from "../../gateway/chat-history-page-cursor.js";
import { archiveSessionTranscriptPaths } from "../../gateway/session-transcript-files.fs.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { SessionManager } from "../sessions/session-manager.js";
import { makeAssistantMessageFixture } from "../test-helpers/assistant-message-fixtures.js";
import { createEmbeddedCallGateway } from "./embedded-gateway-stub.js";
import { createSessionsHistoryTool } from "./sessions-history-tool.js";
import { scribeHistory } from "./sessions-history-tool.scribe.test-support.js";
import {
  historyFixture,
  readHistory,
  readHistoryDetails,
} from "./sessions-history-tool.test-support.js";

async function openHistorySession(workspaceDir: string, sessionId: string) {
  const config = await captureRuntimeConfigAsyncReader()();
  const scope = { agentId: "main", sessionKey: "agent:main:main", sessionId };
  await replaceSessionEntry(scope, { sessionId: scope.sessionId, updatedAt: 1 });
  const manager = await SessionManager.openAsync(
    await resolveSessionTranscriptRuntimeTarget(scope),
    workspaceDir,
  );
  const options = { config, agentSessionKey: scope.sessionKey };
  return {
    scope,
    manager,
    createTool: () =>
      createSessionsHistoryTool({ ...options, callGateway: createEmbeddedCallGateway() }),
    recordHistory: () => historyFixture(createEmbeddedCallGateway(), options),
    calls: (
      timestamp: number,
      content: ReturnType<typeof makeAssistantMessageFixture>["content"],
    ) =>
      manager.appendMessageAsync(
        makeAssistantMessageFixture({
          timestamp,
          stopReason: "toolUse",
          errorMessage: undefined,
          content,
        }),
      ),
  };
}

function expectPageBytes(page: Record<string, unknown>) {
  expect(page.bytes).toBe(Buffer.byteLength(JSON.stringify(page)));
  expect(page.bytes).toBeLessThanOrEqual(80 * 1024);
}

async function openScribeSession(workspaceDir: string) {
  const { scope, manager } = await openHistorySession(workspaceDir, "history-scribe");
  const key = scope.sessionKey;
  const append = (timestamp: number) =>
    manager.appendMessageWithTranscriptAnchorAsync({
      role: "user",
      timestamp,
      content: `row ${timestamp}`,
    });
  await append(1);
  await append(2);
  return {
    key,
    manager,
    append,
    ...scribeHistory(key, 5, createEmbeddedCallGateway(), { through: 1 }),
  };
}

it.each(["edit", "reset"])("discards Knowledge pages after a transcript %s", async (change) => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const { key, manager, append, read, work } = await openScribeSession(state.workspaceDir);
    await append(3);
    const last = await append(4);
    expect(await read(0)).toMatchObject({ messages: [{ content: "row 4" }], nextOffset: 1 });
    expect(await read(1)).toMatchObject({ messages: [{ content: "row 3" }], nextOffset: 2 });
    expect(work.publicationWindow(key, 4, true)).toMatchObject({ partialBefore: 3 });
    let through = 4;
    if (change === "edit") {
      assert(last.anchor);
      await rewritePreparedTranscriptMessageAtAnchor(last.anchor, () => ({
        ...last.message,
        content: "edited",
      }));
    } else {
      await manager.appendResetBoundaryAsync("new");
      through = Date.now();
      for (const timestamp of [5, 6, through]) {
        await append(timestamp);
      }
    }
    const discarded = await read(2, change === "edit" ? 2 : 1);
    expect.soft(() => work.publicationWindow(key, 4)).toThrow("No complete read");
    expect.soft(() => work.publicationWindow(key, 4, true)).toThrow("No contiguous unread pages");
    expect(discarded).toMatchObject({ messages: [], windowReset: true });
    expect(work.historyAfter(key)).toBe(1);
    const restarted = await read(0, 10);
    expect(restarted.messages).toMatchObject(
      change === "edit"
        ? [{ content: "row 2" }, { content: "row 3" }, { content: "edited" }]
        : [
            { role: "system", __openclaw: { kind: "reset" } },
            { content: "row 5" },
            { content: "row 6" },
            { content: `row ${through}` },
          ],
    );
    expect(work.publicationWindow(key, through)).toBe(5);
  });
});

it("rejects a same-length idle reset even when it retains the last read message", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const { key, manager, append, read, work } = await openScribeSession(state.workspaceDir);
    const kept = await append(3);
    await append(4);
    expect(await read(0, 2)).toMatchObject({ nextOffset: 2, totalMessages: 4 });
    await manager.appendResetBoundaryAsync("idle", kept.entryId);
    await append(5);
    expect(await read(2, 2)).toMatchObject({ windowReset: true, messages: [] });
    expect(() => work.publicationWindow(key, 4)).toThrow("No complete read");
  });
});

it("reads each stored turn once through appends, split answers and silent replies", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const { key, manager, append, read, work } = await openScribeSession(state.workspaceDir);
    const reply = (
      timestamp: number,
      content: ReturnType<typeof makeAssistantMessageFixture>["content"],
    ) =>
      manager.appendMessageAsync(
        makeAssistantMessageFixture({
          timestamp,
          stopReason: "stop",
          errorMessage: undefined,
          content,
        }),
      );
    await reply(3, [{ type: "text", text: "NO_REPLY" }]);
    await reply(
      4,
      ["commentary", "final_answer"].map((phase) => ({
        type: "text" as const,
        text: phase,
        textSignature: JSON.stringify({ v: 1, id: phase, phase }),
      })),
    );
    await append(5);
    expect(await read(0)).toMatchObject({ messages: [{ content: "row 5" }], nextOffset: 1 });
    await append(6);
    expect(await read(1)).toMatchObject({
      messages: [{ content: [{ text: "commentary" }] }, { content: [{ text: "final_answer" }] }],
      nextOffset: 2,
    });
    await append(7);
    expect(await read(2, 2)).toMatchObject({ messages: [{ content: "row 2" }], nextOffset: 4 });
    await append(8);
    expect(await read(4)).toMatchObject({ messages: [], hasMore: false });
    expect(work.publicationWindow(key, 5)).toBe(5);
  });
});

async function archivedScribeHistory(
  state: OpenClawTestState,
  messages: unknown[],
  updatedAt: number,
) {
  const sessionId = "legacy-history-recovery";
  const key = "agent:main:legacy-history-recovery";
  await captureRuntimeConfigAsyncReader()();
  await replaceSessionEntry({ agentId: "main", sessionKey: key }, { sessionId, updatedAt });
  const file = path.join(state.sessionsDir(), `${sessionId}.jsonl`);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(
    file,
    [
      { type: "session", version: 1, id: sessionId },
      ...messages.map((message) => ({ type: "message", message })),
    ]
      .map((entry) => JSON.stringify(entry))
      .join("\n") + "\n",
  );
  const [archive] = archiveSessionTranscriptPaths({ paths: [file], reason: "reset" });
  assert(archive);
  return {
    key,
    archivePath: archive.archivedPath,
    ...scribeHistory(key, updatedAt, createEmbeddedCallGateway()),
  };
}

it("continues retained archive reads beyond one response window", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const messages = Array.from({ length: 1001 }, (_, index) => ({
      role: "user",
      timestamp: index + 1,
      content: "row " + index,
    }));
    const { key, read, work } = await archivedScribeHistory(state, messages, 1001);
    const seen: unknown[] = [];
    let offset = 0;
    while (offset < 1001) {
      const page = await read(offset, 200);
      expect(page.windowReset).toBeUndefined();
      assert(Array.isArray(page.messages));
      seen.unshift(...page.messages.map((message) => asOptionalRecord(message)?.content));
      if (page.hasMore === false) {
        break;
      }
      assert(typeof page.nextOffset === "number");
      expect(page.nextOffset).toBeGreaterThan(offset);
      offset = page.nextOffset;
    }
    expect(seen).toEqual(Array.from({ length: 1001 }, (_, index) => "row " + index));
    expect(work.publicationWindow(key, 1001)).toBe(1001);
  });
});

it.each(["unchanged", "rewritten"])(
  "validates retained archives across filtered rows: %s",
  async (scenario) => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const { key, read, work, archivePath } = await archivedScribeHistory(
        state,
        [
          { role: "user", timestamp: 1, content: "older" },
          { role: "user", timestamp: 2, content: "recent" },
          { role: "assistant", timestamp: 3, content: "NO_REPLY" },
          { role: "user", timestamp: 4, content: "newest" },
        ],
        4,
      );
      expect(await read(0, 2)).toMatchObject({
        messages: [{ content: "recent" }, { content: "newest" }],
        nextOffset: 3,
      });
      if (scenario === "rewritten") {
        const original = await fs.readFile(archivePath, "utf8");
        const replacement = archivePath + ".replacement";
        await fs.writeFile(
          replacement,
          original.replace('"content":"recent"', '"content":"edited"'),
        );
        await fs.rename(replacement, archivePath);
        expect(await read(3, 2)).toMatchObject({ windowReset: true, messages: [] });
        expect(() => work.publicationWindow(key, 4)).toThrow("No complete read");
        return;
      }
      expect(await read(3, 2)).toMatchObject({
        offset: 3,
        messages: [{ content: "older" }],
        hasMore: false,
      });
      expect(work.publicationWindow(key, 4)).toBe(4);
    });
  },
);

it("continues retained archive reads after expanded recovery", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const answer = (text: string, timestamp: number) => ({
      role: "assistant",
      timestamp,
      content: [
        { type: "thinking", thinking: "r".repeat(60_000) },
        { type: "text", text },
      ],
    });
    const target = "x".repeat(9000);
    const { key, read, work } = await archivedScribeHistory(
      state,
      [
        answer("older answer", 1),
        { role: "user", timestamp: 2, content: target },
        ...Array.from({ length: 8 }, (_, index) => answer(`recent ${index}`, 3)),
      ],
      3,
    );
    expect(await read(0, 8)).toMatchObject({ nextOffset: 8, contentTruncated: false });
    expect(await read(8, 1, 4000)).toMatchObject({ contentTruncated: true });
    expect(await read(8, 1, 64_000)).toMatchObject({
      messages: [{ content: target }],
      nextOffset: 9,
      contentTruncated: false,
    });
    expect(await read(9, 1)).toMatchObject({
      offset: 9,
      messages: [{ content: expect.arrayContaining([{ type: "text", text: "older answer" }]) }],
      contentTruncated: false,
      hasMore: false,
    });
    expect(work.publicationWindow(key, 3)).toBe(3);
  });
});

it.each([4000, 10_000])(
  "recovers retained archive messages across bounded pages (preview=%i)",
  async (preview) => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const target = "x".repeat(6000);
      const messages = [
        { role: "user", timestamp: 1, content: target },
        ...Array.from({ length: 40 }, (_, index) => ({
          role: "assistant",
          timestamp: 3,
          content: [
            { type: "thinking", thinking: "r".repeat(60_000) },
            { type: "text", text: `answer ${index}` },
          ],
        })),
      ];
      const { key, read, work } = await archivedScribeHistory(state, messages, 3);
      let offset = 0;
      while (offset < 40) {
        const page = await read(offset, 40 - offset, preview);
        expect(page.contentTruncated).toBe(false);
        expect(page.olderCursor).toBeUndefined();
        expect(page.newerCursor).toBeUndefined();
        assert(typeof page.nextOffset === "number");
        expect(page.nextOffset).toBeGreaterThan(offset);
        expect(page.nextOffset).toBeLessThanOrEqual(40);
        offset = page.nextOffset;
      }
      expect(await read(40, 1, 4000)).toMatchObject({ contentTruncated: true });
      expect(await read(40, 1, 64_000)).toMatchObject({
        offset: 40,
        messages: [{ content: target }],
        contentTruncated: false,
        hasMore: false,
      });
      expect(work.publicationWindow(key, 3)).toBe(3);
    });
  },
);

it("keeps recorded command outcomes and rejects a differently named shell result", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const { manager, calls, createTool } = await openHistorySession(
      state.workspaceDir,
      "command-outcomes",
    );
    const cases = [
      { id: "stop", details: { exitCode: 143, exitReason: "manual-cancel" } },
      {
        id: "unknown",
        details: {
          exitCode: 143,
          persistedDetailsTruncated: true,
          originalDetailKeys: ["exitReason"],
        },
      },
      { id: "failure", details: { exitCode: 143, exitReason: "exit" } },
      { id: "mismatch", resultName: "bash", details: { exitCode: 7, exitReason: "exit" } },
      { id: "spelling", resultName: "Exec", details: { exitCode: 7, exitReason: "exit" } },
      { id: "transport", callName: "mcp__openclaw__exec", details: { exitCode: 0 } },
    ];
    const messageId = await calls(
      1,
      cases.map(({ id, callName }) => ({
        type: "toolCall",
        id,
        name: callName ?? "exec",
        arguments: { command: id },
      })),
    );
    assert.isDefined(messageId);
    const resultIds = new Map<string, string>();
    for (const { id, resultName, details } of cases) {
      const resultId = await manager.appendMessageAsync({
        role: "toolResult",
        toolName: resultName ?? "exec",
        toolCallId: id,
        isError: false,
        details: { status: "completed", ...details },
        timestamp: 2,
        content: [{ type: "text", text: "output: " + id }],
      });
      assert.isDefined(resultId, `Missing result message ID for ${id}`);
      resultIds.set(id, resultId);
    }
    const tool = createTool();
    const read = (args: Record<string, unknown>) =>
      readHistory(tool, { sessionKey: "current", view: "exec", ...args });
    const call = (id: string) => ({ command: id, toolCallId: id, timestamp: 1, messageId });
    const joined = (id: string, exitCode: number) => ({
      ...call(id),
      exitCode,
      resultMessageId: resultIds.get(id),
      output: "output: " + id,
    });
    expect
      .soft((await read({ includeTools: true })).messages)
      .toEqual([
        { ...joined("stop", 143), status: "completed" },
        joined("unknown", 143),
        { ...joined("failure", 143), status: "failed" },
        call("mismatch"),
        call("spelling"),
        { ...joined("transport", 0), status: "succeeded" },
      ]);
    expect((await read({ failuresOnly: true })).messages).toEqual([
      {
        ...call("failure"),
        resultMessageId: resultIds.get("failure"),
        exitCode: 143,
        status: "failed",
      },
    ]);
  });
});

it("seeks older whole activity pages across sparse stored rows, split receipts and appends", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const { scope, manager, calls, recordHistory } = await openHistorySession(
      state.workspaceDir,
      "seek-activity",
    );
    const say = (timestamp: number) =>
      manager.appendMessageAsync({ role: "user", timestamp, content: "unrelated" });
    await calls(1, [
      { type: "toolCall", id: "earlier", name: "read", arguments: { path: "earlier" } },
    ]);
    await say(2);
    const both = await calls(3, [
      { type: "toolCall", id: "a", name: "read", arguments: { path: "a" } },
      { type: "toolCall", id: "b", name: "write", arguments: { path: "b", content: "private" } },
    ]);
    const command = await calls(4, [
      { type: "toolCall", id: "shell", name: "exec", arguments: { command: "false" } },
    ]);
    await say(5);
    const failure = await manager.appendMessageAsync({
      role: "toolResult",
      toolName: "exec",
      toolCallId: "shell",
      isError: true,
      details: { status: "failed", exitCode: 1 },
      timestamp: 6,
      content: [{ type: "text", text: "nonzero" }],
    });
    await say(7);
    await say(8);
    const { tool, requests } = recordHistory();
    const seek = async (args: Record<string, unknown>) => {
      const reply = await readHistory(tool, {
        sessionKey: "current",
        limit: 2,
        matchLimit: 1,
        view: "files",
        ...args,
      });
      expectPageBytes(reply);
      return reply;
    };
    const first = await seek({});
    expect(first).toMatchObject({
      messages: [
        { messageId: both, path: "a" },
        { messageId: both, path: "b" },
      ],
      olderCursor: expect.any(String),
      scan: { stopReason: "target" },
    });
    expect(requests.filter((r) => r.method === "chat.history")).toHaveLength(3);
    await calls(9, [
      { type: "toolCall", id: "appended", name: "read", arguments: { path: "appended" } },
    ]);
    expect(await seek({ cursor: first.olderCursor })).toMatchObject({
      messages: [{ path: "earlier" }],
      hasMore: false,
      scan: { stopReason: "end" },
    });
    expect(await seek({ view: "exec", failuresOnly: true, includeTools: true })).toMatchObject({
      messages: [
        {
          command: "false",
          messageId: command,
          resultMessageId: failure,
          status: "failed",
          exitCode: 1,
          output: "nonzero",
        },
      ],
    });
    for (const stamp of [10, 11, 12, 13]) {
      await say(stamp);
    }
    const budget = await seek({ view: "exec", failuresOnly: true, limit: 1 });
    expect(budget).toMatchObject({
      messages: [],
      hasMore: true,
      olderCursor: expect.any(String),
      scan: { stopReason: "budget", pages: 8, requested: 8, resultAnchors: [failure] },
    });
    expect(
      await readHistory(tool, {
        sessionKey: "current",
        view: "exec",
        failuresOnly: true,
        messageId: failure,
        limit: 8,
      }),
    ).toMatchObject({
      messages: [{ command: "false", resultMessageId: failure, status: "failed" }],
    });
    const stale = resolveChatHistoryPageCursors(
      {
        sessionId: scope.sessionId,
        source: "retired-source",
        oldestMessageId: failure,
        hasOlder: true,
        hasNewer: false,
      },
      [],
      [],
    ).olderCursor;
    expect(await seek({ cursor: stale })).toMatchObject({
      messages: [],
      windowReset: true,
      hasMore: false,
      scan: { stopReason: "reset", pages: 1, requested: 2 },
    });
  });
});

it("returns the last fitting stored window before an overflowing patch and charges retries", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const { calls, recordHistory } = await openHistorySession(state.workspaceDir, "seek-bytes");
    const patch = (timestamp: number, count: number) =>
      calls(timestamp, [
        {
          type: "toolCall",
          id: String(timestamp) + "界".repeat(150),
          name: "apply_patch",
          arguments: {
            input: [
              "*** Begin Patch",
              ...Array.from(
                { length: count },
                (_, i) => "*** Add File: " + timestamp + "/" + i + "\n+private",
              ),
              "*** End Patch",
            ].join("\n"),
          },
        },
      ]);
    const older = await patch(1, 100);
    const newer = await patch(2, 100);
    const { tool, requests } = recordHistory();
    const seek = async (cursor?: unknown) => {
      const page = await readHistory(tool, {
        sessionKey: "current",
        view: "files",
        limit: 32,
        matchLimit: 250,
        cursor,
      });
      expectPageBytes(page);
      expect(JSON.stringify(page)).not.toContain("private");
      return page;
    };
    const first = await seek();
    expect(first).toMatchObject({
      hasMore: true,
      olderCursor: expect.any(String),
      scan: { pages: 3, requested: 65, stopReason: "budget" },
    });
    expect(
      requests
        .filter((r) => r.method === "chat.history")
        .map((r) => asOptionalRecord(r.params)?.limit),
    ).toEqual([32, 1, 32]);
    expect(first.messages).toHaveLength(100);
    expect(
      (first.messages as { messageId: string }[]).every((row) => row.messageId === newer),
    ).toBe(true);
    const oversized = await patch(3, 200);
    const second = await seek(first.olderCursor);
    expect(second).toMatchObject({ hasMore: false, scan: { stopReason: "end" } });
    expect(second.messages).toHaveLength(100);
    expect(
      (second.messages as { messageId: string }[]).every((row) => row.messageId === older),
    ).toBe(true);
    const ref = await seek();
    expect(ref).toMatchObject({
      contentTruncated: true,
      droppedMessages: true,
      olderCursor: expect.any(String),
      scan: { pages: 2, requested: 33, stopReason: "budget" },
    });
    expect(ref.messages).toStrictEqual([{ messageId: oversized, timestamp: 3 }]);
  });
});

it("recovers bounded text and pages stored rows through the embedded history adapter", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const { manager, createTool } = await openHistorySession(
      state.workspaceDir,
      "embedded-history",
    );
    const text = "visible-" + "v".repeat(16_000 - 8);
    await manager.appendMessageAsync({
      role: "user",
      content: [{ type: "text", text }],
      timestamp: 1,
    });
    const tool = createTool();
    const normal = readHistoryDetails(await tool.execute("default", { sessionKey: "current" }));
    expect(normal).toMatchObject({ contentTruncated: true });
    expect(JSON.stringify(normal.messages)).not.toContain(text);
    const expanded = readHistoryDetails(
      await tool.execute("expanded", { sessionKey: "current", maxChars: 16_000 }),
    );
    expect(expanded).toMatchObject({
      contentTruncated: false,
      messages: [{ role: "user", content: [{ type: "text", text }] }],
    });

    const commentary = "c".repeat(12_000);
    const final = "f".repeat(24_000);
    await manager.appendMessageAsync(
      makeAssistantMessageFixture({
        stopReason: "stop",
        errorMessage: undefined,
        timestamp: 2,
        content: [
          {
            type: "text",
            text: commentary,
            textSignature: JSON.stringify({ v: 1, id: "part-c", phase: "commentary" }),
          },
          {
            type: "text",
            text: final,
            textSignature: JSON.stringify({ v: 1, id: "part-f", phase: "final_answer" }),
          },
          { type: "toolCall", id: "history-tool-call", name: "read", arguments: {} },
        ],
      }),
    );
    const newest = "n".repeat(50_000);
    await manager.appendMessageAsync({
      role: "user",
      content: [{ type: "text", text: newest }],
      timestamp: 3,
    });
    const first = readHistoryDetails(
      await tool.execute("first-page", { sessionKey: "current", offset: 0, maxChars: 64_000 }),
    );
    expect(first).toMatchObject({ droppedMessages: true, hasMore: true, nextOffset: 1 });
    const second = readHistoryDetails(
      await tool.execute("second-page", {
        sessionKey: "current",
        offset: first.nextOffset,
        maxChars: 64_000,
        conversationOnly: true,
      }),
    );
    expect(second).toMatchObject({ hasMore: false });
    expect(JSON.stringify(second.messages)).not.toContain("history-tool-call");
    const recovered = [second, first].flatMap((page) => {
      expect(Number(page.bytes)).toBeLessThanOrEqual(80 * 1024);
      return (Array.isArray(page.messages) ? page.messages : []).map((message: unknown) => {
        const content = asOptionalRecord(message)?.content;
        return Array.isArray(content) ? asOptionalRecord(content[0])?.text : undefined;
      });
    });
    expect(recovered).toEqual([text, commentary, final, newest]);
  });
});

it("recovers every fragment once across a byte boundary and an intervening append", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const { manager, createTool } = await openHistorySession(state.workspaceDir, "history-paging");
    const tool = createTool();
    const read = async (args: Record<string, unknown>) => {
      const result = await tool.execute("page", { sessionKey: "current", limit: 50, ...args });
      const details = readHistoryDetails(result);
      expectPageBytes(details);
      return details;
    };
    const commentary = "commentary".padEnd(3900, "c");
    const final = "answer".padEnd(700, "f");
    await manager.appendMessageAsync(
      makeAssistantMessageFixture({
        timestamp: 1,
        stopReason: "stop",
        errorMessage: undefined,
        content: [
          {
            type: "text",
            text: commentary,
            textSignature: JSON.stringify({ v: 1, id: "c", phase: "commentary" }),
          },
          {
            type: "text",
            text: final,
            textSignature: JSON.stringify({ v: 1, id: "f", phase: "final_answer" }),
          },
          { type: "toolCall", id: "call", name: "read", arguments: {} },
        ],
      }),
    );
    const later = Array.from({ length: 19 }, (_, i) => String(i).padEnd(3900, "x"));
    for (const [i, text] of later.entries()) {
      await manager.appendMessageAsync({
        role: "user",
        timestamp: i + 2,
        content: [{ type: "text", text }],
      });
    }
    const texts = (page: Record<string, unknown>) =>
      (page.messages as { content: { text?: string }[] }[]).flatMap((m) =>
        m.content.flatMap((b) => b.text ?? []),
      );
    const ordinary = await read({ offset: 0 });
    const explicit = await read({ offset: 0, maxChars: 4000 });
    expect(ordinary).toEqual(explicit);
    expect(ordinary.olderCursor).toEqual(expect.any(String));
    const numeric = await read({ offset: ordinary.nextOffset });
    expect([...texts(numeric), ...texts(ordinary)]).toEqual([commentary, final, ...later]);
    await manager.appendMessageAsync({
      role: "user",
      timestamp: 30,
      content: [{ type: "text", text: "not in the original window" }],
    });
    const older = await read({ cursor: ordinary.olderCursor });
    expect(older.olderCursor).toBeUndefined();
    expect([...texts(older), ...texts(ordinary)]).toEqual([commentary, final, ...later]);
  });
});

it("recovers split shell output from a bounded anchored reread, never from an orphan exec result", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const { manager, calls, recordHistory } = await openHistorySession(
      state.workspaceDir,
      "split-exec",
    );
    const callId = await calls(1, [
      { type: "toolCall", id: "shell", name: "exec", arguments: { command: "pwd" } },
      { type: "toolCall", id: "wrapper", name: "exec", arguments: { code: "return 17" } },
    ]);
    const resultIds = [];
    for (const [toolCallId, text] of [
      ["shell", "/work"],
      ["wrapper", "wrapper output"],
    ] as const) {
      resultIds.push(
        await manager.appendMessageAsync({
          role: "toolResult",
          toolName: "exec",
          toolCallId,
          isError: false,
          ...(toolCallId === "shell" ? { details: { status: "completed", exitCode: 0 } } : {}),
          timestamp: 2,
          content: [{ type: "text", text }],
        }),
      );
    }
    const { tool, requests } = recordHistory();
    const read = (args: Record<string, unknown>) =>
      readHistory(tool, { sessionKey: "current", view: "exec", limit: 2, ...args });
    const refs = await read({ includeTools: true });
    expect(refs.messages).toEqual([
      { toolCallId: "shell", timestamp: 2, messageId: resultIds[0] },
      { toolCallId: "wrapper", timestamp: 2, messageId: resultIds[1] },
    ]);
    const sparse = await read({});
    expect(sparse).toMatchObject({ messages: [], olderCursor: expect.any(String) });
    for (const timestamp of [3, 4]) {
      await manager.appendMessageAsync({ role: "user", content: "later append", timestamp });
    }
    const older = await read({ cursor: sparse.olderCursor });
    expect(older.messages).toEqual([
      { toolCallId: "shell", timestamp: 1, command: "pwd", messageId: callId },
    ]);

    const messageId = asOptionalRecord(Array.isArray(refs.messages) && refs.messages[0])?.messageId;
    expect(messageId).toEqual(expect.any(String));
    const joined = await read({ messageId, limit: 4, includeTools: true });
    expect(joined.messages).toEqual([
      {
        toolCallId: "shell",
        timestamp: 1,
        command: "pwd",
        messageId: callId,
        resultMessageId: messageId,
        status: "succeeded",
        exitCode: 0,
        output: "/work",
      },
    ]);
    expect(await read({ messageId, limit: 4 })).toMatchObject({
      messages: [{ command: "pwd", status: "succeeded", exitCode: 0 }],
    });
    expect(requests.filter((r) => r.method === "chat.history")).toHaveLength(5);
  });
});
