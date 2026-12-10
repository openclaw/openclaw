import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { assert, expect, it } from "vitest";
import { captureRuntimeConfigAsyncReader } from "../../config/config.js";
import {
  replaceSessionEntry,
  resolveSessionTranscriptRuntimeTarget,
} from "../../config/sessions/session-accessor.js";
import { resolveChatHistoryPageCursors } from "../../gateway/chat-history-page-cursor.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { SessionManager } from "../sessions/session-manager.js";
import { makeAssistantMessageFixture } from "../test-helpers/assistant-message-fixtures.js";
import { createEmbeddedCallGateway } from "./embedded-gateway-stub.js";
import { createSessionsHistoryTool } from "./sessions-history-tool.js";
import {
  historyFixture,
  readHistory,
  readHistoryDetails,
} from "./sessions-history-tool.test-support.js";

it("keeps recorded command outcomes and rejects a differently named shell result", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const config = await captureRuntimeConfigAsyncReader()();
    const scope = { agentId: "main", sessionKey: "agent:main:main", sessionId: "command-outcomes" };
    await replaceSessionEntry(scope, { sessionId: scope.sessionId, updatedAt: 1 });
    const manager = await SessionManager.openAsync(
      await resolveSessionTranscriptRuntimeTarget(scope),
      state.workspaceDir,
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
    const messageId = await manager.appendMessageAsync(
      makeAssistantMessageFixture({
        timestamp: 1,
        stopReason: "toolUse",
        errorMessage: undefined,
        content: cases.map(({ id, callName }) => ({
          type: "toolCall",
          id,
          name: callName ?? "exec",
          arguments: { command: id },
        })),
      }),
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
    const tool = createSessionsHistoryTool({
      config,
      agentSessionKey: scope.sessionKey,
      callGateway: createEmbeddedCallGateway(),
    });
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
    const config = await captureRuntimeConfigAsyncReader()();
    const scope = { agentId: "main", sessionKey: "agent:main:main", sessionId: "seek-activity" };
    await replaceSessionEntry(scope, { sessionId: scope.sessionId, updatedAt: 1 });
    const manager = await SessionManager.openAsync(
      await resolveSessionTranscriptRuntimeTarget(scope),
      state.workspaceDir,
    );
    const calls = (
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
    const { tool, requests } = historyFixture(createEmbeddedCallGateway(), {
      config,
      agentSessionKey: scope.sessionKey,
    });
    const seek = async (args: Record<string, unknown>) => {
      const reply = await readHistory(tool, {
        sessionKey: "current",
        limit: 2,
        matchLimit: 1,
        view: "files",
        ...args,
      });
      expect(reply.bytes).toBe(Buffer.byteLength(JSON.stringify(reply)));
      expect(reply.bytes).toBeLessThanOrEqual(80 * 1024);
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
    // Split the failed result and command across the eight-read budget. The
    // result is addressable without being misidentified as a shell command.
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
    // Stale source identity: exercise the embedded Gateway's real window reset.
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
    const config = await captureRuntimeConfigAsyncReader()();
    const scope = { agentId: "main", sessionKey: "agent:main:main", sessionId: "seek-bytes" };
    await replaceSessionEntry(scope, { sessionId: scope.sessionId, updatedAt: 1 });
    const manager = await SessionManager.openAsync(
      await resolveSessionTranscriptRuntimeTarget(scope),
      state.workspaceDir,
    );
    const patch = (timestamp: number, count: number) =>
      manager.appendMessageAsync(
        makeAssistantMessageFixture({
          timestamp,
          stopReason: "toolUse",
          errorMessage: undefined,
          content: [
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
          ],
        }),
      );
    const older = await patch(1, 100);
    const newer = await patch(2, 100);
    const { tool, requests } = historyFixture(createEmbeddedCallGateway(), {
      config,
      agentSessionKey: scope.sessionKey,
    });
    const seek = async (cursor?: unknown) => {
      const page = await readHistory(tool, {
        sessionKey: "current",
        view: "files",
        limit: 32,
        matchLimit: 250,
        cursor,
      });
      expect(page.bytes).toBe(Buffer.byteLength(JSON.stringify(page)));
      expect(page.bytes).toBeLessThanOrEqual(80 * 1024);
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
      messages: [{ messageId: oversized, timestamp: 3 }],
      contentTruncated: true,
      droppedMessages: true,
      olderCursor: expect.any(String),
      scan: { pages: 2, requested: 33, stopReason: "budget" },
    });
    expect(ref.messages).toEqual([{ messageId: oversized, timestamp: 3 }]);
  });
});

it("recovers bounded text and pages stored rows through the embedded history adapter", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const config = await captureRuntimeConfigAsyncReader()();
    const scope = { agentId: "main", sessionKey: "agent:main:main", sessionId: "embedded-history" };
    await replaceSessionEntry(scope, { sessionId: scope.sessionId, updatedAt: 1 });
    const target = await resolveSessionTranscriptRuntimeTarget(scope);
    const manager = await SessionManager.openAsync(target, state.workspaceDir);
    const text = "visible-" + "v".repeat(16_000 - 8);
    await manager.appendMessageAsync({
      role: "user",
      content: [{ type: "text", text }],
      timestamp: 1,
    });
    const tool = createSessionsHistoryTool({
      config,
      agentSessionKey: scope.sessionKey,
      callGateway: createEmbeddedCallGateway(),
    });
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
    const config = await captureRuntimeConfigAsyncReader()();
    const scope = { agentId: "main", sessionKey: "agent:main:main", sessionId: "history-paging" };
    await replaceSessionEntry(scope, { sessionId: scope.sessionId, updatedAt: 1 });
    const manager = await SessionManager.openAsync(
      await resolveSessionTranscriptRuntimeTarget(scope),
      state.workspaceDir,
    );
    const tool = createSessionsHistoryTool({
      config,
      agentSessionKey: scope.sessionKey,
      callGateway: createEmbeddedCallGateway(),
    });
    const read = async (args: Record<string, unknown>) => {
      const result = await tool.execute("page", { sessionKey: "current", limit: 50, ...args });
      const details = readHistoryDetails(result);
      expect(details.bytes).toBe(Buffer.byteLength(JSON.stringify(details)));
      expect(details.bytes).toBeLessThanOrEqual(80 * 1024);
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
    const config = await captureRuntimeConfigAsyncReader()();
    const scope = { agentId: "main", sessionKey: "agent:main:main", sessionId: "split-exec" };
    await replaceSessionEntry(scope, { sessionId: scope.sessionId, updatedAt: 1 });
    const manager = await SessionManager.openAsync(
      await resolveSessionTranscriptRuntimeTarget(scope),
      state.workspaceDir,
    );
    const callId = await manager.appendMessageAsync(
      makeAssistantMessageFixture({
        timestamp: 1,
        stopReason: "toolUse",
        errorMessage: undefined,
        content: [
          { type: "toolCall", id: "shell", name: "exec", arguments: { command: "pwd" } },
          { type: "toolCall", id: "wrapper", name: "exec", arguments: { code: "return 17" } },
        ],
      }),
    );
    // Both tools record the same result envelope. Only the call distinguishes them.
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
    const { tool, requests } = historyFixture(createEmbeddedCallGateway(), {
      config,
      agentSessionKey: scope.sessionKey,
    });
    const read = (args: Record<string, unknown>) =>
      readHistory(tool, { sessionKey: "current", view: "exec", limit: 2, ...args });
    const refs = await read({ includeTools: true });
    expect(refs.messages).toEqual([
      { toolCallId: "shell", timestamp: 2, messageId: resultIds[0] },
      { toolCallId: "wrapper", timestamp: 2, messageId: resultIds[1] },
    ]);
    const sparse = await read({});
    expect(sparse).toMatchObject({ messages: [], olderCursor: expect.any(String) });
    // Move the original call outside an unanchored four-row tail.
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
