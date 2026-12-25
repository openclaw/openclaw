import { readdir } from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { projectChatDisplayMessagesWithState } from "../../gateway/chat-display-projection.core.js";
import { resolveChatHistoryPageCursors } from "../../gateway/chat-history-page-cursor.js";
import { prepareChatHistoryResponsePage } from "../../gateway/chat-history-response-page.js";
import { historyFixture, readHistory } from "./sessions-history-tool.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

function call(id: string, name: string, args: Record<string, unknown>, type = "toolCall") {
  return { type, id, name, arguments: args };
}

function result(toolCallId: string, output: string) {
  return {
    role: "toolResult",
    toolCallId,
    toolName: "exec",
    content: [{ type: "text", text: output }],
  };
}

function edge(id: string) {
  return resolveChatHistoryPageCursors(
    {
      sessionId: "transcript",
      source: "source",
      oldestMessageId: id,
      newestMessageId: id,
      hasOlder: true,
      hasNewer: true,
    },
    [],
    [],
  );
}

it("inspects ordinary conversation once across a full sparse seek", async () => {
  let pages = 0;
  let visits = 0;
  const { tool } = historyFixture(() => ({
    messages: Array.from({ length: 32 }, () => ({
      role: "assistant",
      get content() {
        visits++;
        return [{ type: "text", text: "ordinary conversation" }];
      },
    })),
    ...edge(String(++pages)),
  }));
  expect(await readHistory(tool, { view: "files", matchLimit: 1 })).toMatchObject({
    messages: [],
    olderCursor: edge("8").olderCursor,
    scan: { stopReason: "budget", pages: 8, requested: 256 },
  });
  expect(visits).toBe(256);
});

it("charges requested limits on empty Gateway pages and never falls back to a numeric seek", async () => {
  const limits: number[] = [];
  const { tool } = historyFixture((request) => {
    expect(request.method).toBe("chat.history");
    const { limit, offset, cursor } = request.params as {
      limit: number;
      offset?: number;
      cursor?: string;
    };
    expect(offset).toBeUndefined();
    expect(cursor).toBe(limits.length ? edge(String(limits.length)).olderCursor : undefined);
    limits.push(limit);
    return { messages: [], ...edge(String(limits.length)) };
  });
  const scan = { view: "files", matchLimit: 1 };
  for (const invalid of [
    { view: undefined },
    { offset: 0 },
    { messageId: "id" },
    { pendingBefore: 1 },
    { cursor: edge("newer").newerCursor },
    { matchLimit: 257 },
    { matchLimit: 0 },
  ]) {
    await expect(readHistory(tool, { ...scan, ...invalid })).rejects.toThrow(/matchLimit/);
  }
  expect(await readHistory(tool, { ...scan, limit: 63 })).toMatchObject({
    messages: [],
    olderCursor: edge("5").olderCursor,
    scan: { pages: 5, requested: 256, stopReason: "budget" },
  });
  expect(limits).toEqual([63, 63, 63, 63, 4]);
  for (const repeat of [false, true]) {
    const stuck = historyFixture({
      messages: [],
      hasMore: true,
      nextOffset: 10,
      ...(repeat ? edge("stuck") : {}),
    });
    const page = await readHistory(stuck.tool, scan);
    expect(page).toMatchObject({
      messages: [],
      hasMore: true,
      scan: { stopReason: "noCursor", pages: repeat ? 2 : 1 },
    });
    expect(page).not.toHaveProperty("olderCursor");
    expect(page).not.toHaveProperty("nextOffset");
    expect(stuck.requests).toHaveLength(repeat ? 2 : 1);
  }
});

it("does not report scan end when the older source boundary cannot be encoded", async () => {
  const source = { sessionId: "transcript", source: "source" };
  const cursor = resolveChatHistoryPageCursors(
    { ...source, oldestMessageId: "tail", hasOlder: true, hasNewer: false },
    [],
    [],
  ).olderCursor;
  const id = "x".repeat(1025);
  const { tool, requests } = historyFixture(
    prepareChatHistoryResponsePage(
      {
        messages: [{ role: "user", content: "not a command", __openclaw: { id, seq: 2 } }],
        anchor: {
          ...source,
          direction: "older",
          oldestMessageId: id,
          hasOlder: true,
          hasNewer: true,
        },
      },
      { entry: undefined, maxHistoryBytes: 32_768, messageId: "tail" },
    ),
  );
  const page = await readHistory(tool, { view: "exec", matchLimit: 1, limit: 1, cursor });
  expect(page).toMatchObject({
    messages: [],
    hasMore: true,
    scan: { stopReason: "noCursor", pages: 1, requested: 1 },
  });
  expect(page).not.toHaveProperty("olderCursor");
  expect(page).not.toHaveProperty("nextOffset");
  expect(requests).toMatchObject([
    { method: "chat.history", params: { cursor: expect.any(String) } },
  ]);
});

it("discards all prior matches on reset and never joins evidence below the watermark", async () => {
  const next = resolveChatHistoryPageCursors(
    {
      sessionId: "transcript",
      source: "source",
      oldestMessageId: "first",
      hasOlder: true,
      hasNewer: false,
    },
    [],
    [],
  ).olderCursor;
  for (const reset of [false, true]) {
    const { tool, requests } = historyFixture(
      (request) =>
        (request.params as { cursor?: string }).cursor
          ? {
              windowReset: reset,
              messages: [
                {
                  role: "assistant",
                  timestamp: 9,
                  content: [call("old", "exec", { command: "old" })],
                },
              ],
              hasMore: true,
              olderCursor: next,
            }
          : {
              messages: [
                {
                  role: "assistant",
                  timestamp: 11,
                  content: [call("new", "exec", { command: "new" })],
                },
              ],
              olderCursor: next,
            },
      { historyAfter: () => 10 },
    );
    const page = await readHistory(tool, { view: "exec", matchLimit: 2 });
    expect(page).toMatchObject({
      messages: reset ? [] : [{ toolCallId: "new", command: "new" }],
      hasMore: false,
      scan: { pages: 2, stopReason: reset ? "reset" : "end" },
    });
    expect(page).not.toHaveProperty("olderCursor");
    expect(requests).toHaveLength(2);
  }
});

it("keeps assistant text containing tool-call JSON in conversation history without running it", async () => {
  const workdir = tempDirs.make("openclaw-history-prose-");
  const content = [
    call("shell", "exec", { command: "echo ran > shell-marker", workdir }),
    call("file", "write", { path: path.join(workdir, "file-marker"), content: "written" }),
  ].map((block) => ({ type: "text", text: JSON.stringify(block) }));
  const row = { role: "assistant", content, __openclaw: { id: "prose" } };
  const { tool, requests } = historyFixture({ ...projectChatDisplayMessagesWithState([row]) });

  expect((await readHistory(tool, { conversationOnly: true })).messages).toMatchObject([
    { content },
  ]);
  for (const view of ["exec", "files"]) {
    expect((await readHistory(tool, { view })).messages).toEqual([]);
  }
  expect(requests.map(({ method }) => method)).toEqual([
    "chat.history",
    "chat.history",
    "chat.history",
  ]);
  expect(await readdir(workdir)).toEqual([]);
});

it("filters recorded command failures without treating tool acceptance or prose as an exit", async () => {
  const ids = ["zero", "nonzero", "error", "background", "unpaired", "invalid"];
  const { tool } = historyFixture({
    messages: [
      { role: "assistant", content: ids.map((id) => call(id, "exec", { command: id })) },
      { ...result("zero", "failed"), isError: false, details: { exitCode: 0 } },
      { ...result("nonzero", "passed"), isError: false, details: { exitCode: 7 } },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "error", is_error: true, content: "denied" }],
      },
      { ...result("background", "Command still running"), isError: false },
      { ...result("invalid", "Process exited with code 13"), details: { exitCode: "13" } },
    ],
  });
  const all = await readHistory(tool, { view: "exec" });
  expect(all.messages).toEqual([
    { toolCallId: "zero", command: "zero", status: "succeeded", exitCode: 0 },
    { toolCallId: "nonzero", command: "nonzero", status: "failed", exitCode: 7 },
    { toolCallId: "error", command: "error", status: "failed" },
    ...ids.slice(3).map((id) => ({ toolCallId: id, command: id })),
  ]);
  for (const includeTools of [false, true]) {
    expect(
      (await readHistory(tool, { view: "exec", failuresOnly: true, includeTools })).messages,
    ).toEqual([
      {
        toolCallId: "nonzero",
        command: "nonzero",
        status: "failed",
        exitCode: 7,
        ...(includeTools ? { output: "passed" } : {}),
      },
      {
        toolCallId: "error",
        command: "error",
        status: "failed",
        ...(includeTools ? { output: "denied" } : {}),
      },
    ]);
  }
});

it("does not read successful command output in a failures-only view", async () => {
  const successes = Array.from({ length: 31 }, (_, i) => `ok-${i}`);
  const log = "x".repeat(2048);
  let successfulTextReads = 0;
  const { tool } = historyFixture({
    messages: [
      {
        role: "assistant",
        content: [...successes, "failed", "blocked"].map((id) => call(id, "exec", { command: id })),
      },
      ...successes.map((id) => ({
        ...result(id, ""),
        details: { exitCode: 0 },
        content: [
          {
            type: "text",
            get text() {
              successfulTextReads++;
              return log;
            },
          },
        ],
      })),
      { ...result("failed", "exit diagnostic"), details: { exitCode: 7 } },
      { ...result("blocked", "approval denied"), details: { status: "declined" } },
    ],
  });
  const params = { view: "exec", includeTools: true };
  expect((await readHistory(tool, params)).messages).toContainEqual({
    command: "ok-0",
    toolCallId: "ok-0",
    status: "succeeded",
    exitCode: 0,
    output: log,
  });
  expect(successfulTextReads).toBeGreaterThanOrEqual(successes.length);

  successfulTextReads = 0;
  expect((await readHistory(tool, { ...params, failuresOnly: true })).messages).toEqual([
    {
      command: "failed",
      toolCallId: "failed",
      status: "failed",
      exitCode: 7,
      output: "exit diagnostic",
    },
    { command: "blocked", toolCallId: "blocked", status: "blocked", output: "approval denied" },
  ]);
  expect(successfulTextReads).toBe(0);
});

it("returns only recorded file operations, paths, anchors and call outcomes", async () => {
  const patch = [
    "*** Begin Patch",
    "*** Add File: a",
    "+private body",
    "*** Delete File: b",
    "*** Update File: c",
    "*** Move to: d",
    "@@",
    "-private before",
    "+private after",
    "*** End Patch",
  ].join("\n");
  const { tool } = historyFixture({
    messages: [
      {
        role: "assistant",
        timestamp: 10,
        __openclaw: { id: "anchor" },
        content: [
          call("r", "Read", { file_path: "guide" }, "toolcall"),
          call("w", "write", { path: "index", content: "private body" }),
          call("e", "mcp__openclaw__edit", {
            path: "log",
            edits: [{ oldText: "private old", newText: "private new" }],
          }),
          call("p", "apply_patch", { input: patch }),
          call("bad", "apply_patch", { input: "pasted\n" + patch }),
          call("s", "exec", { command: "cat private-path", path: "private-path" }),
          { type: "tool_result", tool_use_id: "r", is_error: false, content: "private read" },
        ],
      },
      {
        ...result("w", "private result"),
        toolName: "write",
        isError: false,
        details: { changed: false },
      },
      { ...result("e", "private result"), toolName: "edit", isError: true },
      {
        role: "assistant",
        content: [
          call("catalog", "apply_patch", {
            changes: [
              { path: "x", kind: { type: "update", move_path: null }, diff: "private diff" },
            ],
          }),
          {
            type: "toolResult",
            toolCallId: "catalog",
            name: "apply_patch",
            isError: false,
            content: "private result",
          },
        ],
      },
      { role: "user", content: patch },
    ],
  });
  const anchor = { messageId: "anchor", timestamp: 10 };
  const expected = [
    { ...anchor, operation: "read", path: "guide", toolCallId: "r", status: "returned" },
    { ...anchor, operation: "write", path: "index", toolCallId: "w", status: "unchanged" },
    { ...anchor, operation: "edit", path: "log", toolCallId: "e", status: "failed" },
    { ...anchor, operation: "add", path: "a", toolCallId: "p", status: "attempted" },
    { ...anchor, operation: "delete", path: "b", toolCallId: "p", status: "attempted" },
    {
      ...anchor,
      operation: "move",
      path: "c",
      movePath: "d",
      toolCallId: "p",
      status: "attempted",
    },
    { operation: "update", path: "x", toolCallId: "catalog", status: "returned" },
  ];
  for (const includeTools of [false, true]) {
    expect((await readHistory(tool, { view: "files", includeTools })).messages).toEqual(expected);
  }
  await expect(readHistory(tool, { view: "files", failuresOnly: true })).rejects.toThrow(
    /failuresOnly/,
  );
});

it("marks clipped file groups incomplete rather than presenting a partial inventory", async () => {
  const { tool } = historyFixture({
    messages: [
      {
        role: "assistant",
        __openclaw: { id: "wide" },
        content: [
          call("many", "apply_patch", {
            changes: Array.from({ length: 180 }, (_, i) => ({
              kind: { type: "add" },
              path: "界".repeat(180) + i,
            })),
          }),
        ],
      },
    ],
    olderCursor: "keep",
  });
  const page = await readHistory(tool, { view: "files", limit: 1 });
  expect(page).toMatchObject({
    messages: [{ messageId: "wide" }],
    truncated: true,
    contentTruncated: true,
    droppedMessages: true,
    olderCursor: "keep",
  });
  expect(page.bytes).toBe(Buffer.byteLength(JSON.stringify(page)));
  expect(Number(page.bytes)).toBeLessThanOrEqual(80 * 1024);
});

it("returns cross-run failure anchors rather than joining them to a same-ID shell or file call", async () => {
  const { tool } = historyFixture({
    messages: [
      {
        role: "assistant",
        __openclaw: { id: "calls", runId: "one" },
        content: [call("cmd", "exec", { command: "pwd" }), call("op", "read", { path: "index" })],
      },
      {
        ...result("cmd", "never inline"),
        isError: true,
        __openclaw: { id: "shell-result", runId: "two" },
      },
      {
        ...result("op", "never inline"),
        toolName: "read",
        isError: true,
        __openclaw: { id: "file-result", runId: "two" },
      },
    ],
  });
  const exec = await readHistory(tool, { view: "exec", matchLimit: 1 });
  expect(exec.messages).toEqual([{ messageId: "calls", toolCallId: "cmd", command: "pwd" }]);
  expect(exec.scan).toMatchObject({ resultAnchors: ["shell-result"] });
  const files = await readHistory(tool, { view: "files", matchLimit: 1 });
  expect(files.messages).toEqual([
    { messageId: "calls", toolCallId: "op", operation: "read", path: "index", status: "attempted" },
  ]);
  expect(files.scan).toMatchObject({ resultAnchors: ["file-result"] });
});

it("joins a unique result only in its recorded run", async () => {
  const command = (id: string, runId: string) => ({
    role: "assistant",
    __openclaw: { runId },
    content: [call(id, "exec", { command: runId })],
  });
  const output = (id: string, runId: string, text: string) => ({
    ...result(id, text),
    __openclaw: { runId },
  });
  const { tool } = historyFixture({
    messages: [
      command("same", "one"),
      command("same", "two"),
      output("same", "two", "second"),
      output("same", "one", "first"),
      command("conflict", "three"),
      output("conflict", "three", "ambiguous"),
      output("conflict", "three", "also ambiguous"),
      command("mismatch", "four"),
      output("mismatch", "other-run", "wrong command"),
    ],
  });
  const page = await readHistory(tool, { view: "exec", includeTools: true });
  expect(page.messages).toEqual(
    expect.arrayContaining([
      { toolCallId: "same", command: "one", output: "first" },
      { toolCallId: "same", command: "two", output: "second" },
      { toolCallId: "conflict", command: "three" },
      { toolCallId: "mismatch", command: "four" },
    ]),
  );
  expect(JSON.stringify(page.messages)).not.toMatch(/ambiguous|wrong command/);
});

it("reads one matching typed mirror, never arbitrary nested result data", async () => {
  const mirror = {
    type: "toolResult",
    toolName: "exec",
    toolCallId: "mirrored",
    content: [
      { type: "text", text: "visible" },
      { type: "json", data: { text: "unrelated" } },
    ],
  };
  const { tool } = historyFixture({
    messages: [
      { role: "assistant", content: [call("mirrored", "exec", { command: "pwd" })] },
      { ...result("mirrored", ""), content: [mirror], details: { text: "not output" } },
      {
        role: "assistant",
        __openclaw: { runId: "call-run" },
        content: [call("mirrored", "exec", { command: "date" })],
      },
      {
        ...result("mirrored", ""),
        runId: "call-run",
        __openclaw: { id: "joined-result", runId: "fallback-run" },
        content: [{ ...mirror, runId: "fallback-run" }],
      },
    ],
  });
  expect((await readHistory(tool, { view: "exec", includeTools: true })).messages).toEqual([
    { toolCallId: "mirrored", command: "pwd", output: "visible" },
    { toolCallId: "mirrored", command: "date", resultMessageId: "joined-result" },
  ]);
});

it("uses the result row's Gateway receipt for stripped statuses, not completion of a background or repaired call", async () => {
  const ids = ["denied", "queued", "accepted", "repaired", "failed"];
  const details = [
    { status: "approval-unavailable" },
    { status: "approval-pending", approvalId: "approval" },
    { status: "running", sessionId: "job" },
    { openclawSyntheticMissingToolResult: true },
    { status: "failed", exitCode: null },
  ];
  const page = projectChatDisplayMessagesWithState([
    {
      role: "assistant",
      __openclaw: { id: "calls" },
      content: ids.map((id) => call(id, "exec", { command: id })),
    },
    ...ids.map((id, i) => ({
      ...result(id, "private"),
      __openclaw: { id },
      details: details[i],
      isError: id === "repaired",
    })),
  ]);
  const { tool } = historyFixture({ ...page });
  const expectedStatuses = ["blocked", "approval-pending", undefined, undefined, "failed"];
  expect((await readHistory(tool, { view: "exec" })).messages).toEqual(
    ids.map((id, index) => ({
      command: id,
      toolCallId: id,
      messageId: "calls",
      resultMessageId: id,
      status: expectedStatuses[index],
    })),
  );
  expect((await readHistory(tool, { view: "exec", failuresOnly: true })).messages).toHaveLength(2);
});

it.each(["source", undefined])(
  "keeps an opaque possible command incomplete without returning prose (anchor %s)",
  async (id) => {
    const placeholder = { truncated: true, reason: "oversized" };
    const { tool } = historyFixture({
      messages: [
        { role: "user", __openclaw: { ...placeholder, id: "user" }, content: "omitted prose" },
        {
          role: "assistant",
          __openclaw: { ...placeholder, id },
          content: [{ type: "text", text: "omitted" }],
        },
        { role: "assistant", content: [{ type: "text", text: "ordinary prose" }] },
      ],
    });
    const page = await readHistory(tool, { view: "exec" });
    expect(page.messages).toEqual(id ? [{ messageId: id }] : []);
    expect(page).toMatchObject({ truncated: true, contentTruncated: true });
  },
);

it("keeps a retained catalog output preview incomplete", async () => {
  const { tool } = historyFixture({
    messages: [
      { role: "assistant", content: [call("catalog", "exec", { command: "pwd" })] },
      {
        role: "assistant",
        __openclaw: { catalogSource: true, catalogTruncated: true },
        content: [{ type: "toolResult", ...result("catalog", "visible preview…") }],
      },
    ],
  });
  expect(await readHistory(tool, { view: "exec", includeTools: true })).toMatchObject({
    messages: [{ command: "pwd", output: "visible preview…" }],
    truncated: true,
    contentTruncated: true,
  });
  expect(await readHistory(tool, { view: "exec" })).toMatchObject({ contentTruncated: false });
});

it("recalls shell calls and optionally joins their results by ID, not by proximity", async () => {
  const { tool, requests } = historyFixture({
    messages: [
      {
        role: "assistant",
        timestamp: 10,
        content: [
          call("native", "exec", { command: "pwd", host: "node", node: "builder" }),
          call("wrapper", "exec", { code: 'return "not-for-recall-js"' }),
          call("other", "read", { path: "not-for-recall-file" }),
          call("reused", "exec", { command: "date" }),
          call("reused", "read", { path: "not-for-recall-other-file" }),
        ],
      },
      { role: "user", content: "not-for-recall-prose" },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "imported", content: "Darwin", is_error: false },
        ],
      },
      {
        role: "assistant",
        timestamp: 20,
        content: [call("imported", "mcp__openclaw__exec", { command: "uname" }, "toolcall")],
      },
      result("wrapper", "not-for-recall-wrapper-output"),
      result("native", "/work"),
      result("reused", "not-for-recall-ambiguous-output"),
      {
        role: "custom",
        customType: "openclaw.nested-tool.v1",
        display: true,
        timestamp: 30,
        content: [
          {
            ...call("nested", "exec", { command: "whoami" }),
            parentToolCallId: "wrapper",
            timestamp: 30,
          },
          {
            ...result("nested", "build-user"),
            type: "toolResult",
            parentToolCallId: "wrapper",
            timestamp: 31,
          },
        ],
      },
    ],
    pendingInputs: {
      items: [
        {
          id: "pending",
          state: "queued",
          queued: true,
          acceptedAt: 40,
          message: { role: "user", content: "not-for-recall-pending" },
        },
      ],
      total: 1,
      queuedCount: 1,
    },
  });

  for (const includeTools of [true, false]) {
    const page = await readHistory(tool, {
      view: "exec",
      ...(includeTools ? { includeTools } : {}),
    });
    const expected = [
      {
        toolCallId: "native",
        timestamp: 10,
        command: "pwd",
        host: "node",
        node: "builder",
        output: "/work",
      },
      { toolCallId: "imported", timestamp: 20, command: "uname", output: "Darwin" },
      { toolCallId: "nested", timestamp: 30, command: "whoami", output: "build-user" },
    ];
    expect(page.messages).toHaveLength(expected.length + 1);
    expect(page.messages).toContainEqual(
      expect.objectContaining({ toolCallId: "reused", command: "date" }),
    );
    for (const { output, ...command } of expected) {
      expect(page.messages).toContainEqual(
        expect.objectContaining(includeTools ? { ...command, output } : command),
      );
      if (!includeTools) {
        expect(JSON.stringify(page)).not.toContain(output);
      }
    }
    expect(JSON.stringify(page)).not.toContain("not-for-recall");
  }
  expect(requests.filter((r) => r.method === "chat.history")).toHaveLength(2);
});

it("stops an activity search at what the model receives and continues from its cursor", async () => {
  const commands = Array.from({ length: 24 }, (_, index) => `${index}:${"x".repeat(3_000)}`);
  const { tool } = historyFixture(
    (request) => {
      const { limit, cursor } = request.params as { limit: number; cursor?: string };
      const end = cursor
        ? commands.findIndex((_, index) => edge(String(index)).olderCursor === cursor)
        : commands.length;
      const start = Math.max(0, end - limit);
      return {
        messages: commands.slice(start, end).map((command, index) => ({
          role: "assistant",
          content: [call(String(start + index), "exec", { command })],
          __openclaw: { id: String(start + index) },
        })),
        hasMore: start > 0,
        ...(start > 0 ? { olderCursor: edge(String(start)).olderCursor } : {}),
      };
    },
    { modelContextWindowTokens: 128_000 },
  );
  const seen: unknown[] = [];
  let cursor: unknown;
  let reads = 0;
  do {
    const page = await readHistory(tool, {
      view: "exec",
      matchLimit: 256,
      ...(cursor ? { cursor } : {}),
    });
    expect(JSON.stringify(page).length).toBeLessThanOrEqual(32_000);
    seen.unshift(...(page.messages as { command: string }[]).map(({ command }) => command));
    cursor = page.olderCursor;
  } while (cursor && ++reads < commands.length);
  expect(seen).toEqual(commands);
});
