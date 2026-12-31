import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { STREAM_ERROR_FALLBACK_TEXT } from "@openclaw/ai/internal/shared";
import { expect, it } from "vitest";
import type { ChatHistoryParams } from "../../../packages/gateway-protocol/src/schema/logs-chat.js";
import { buildCliSessionDriftNote } from "../../agents/cli-session-drift.js";
import { captureRuntimeConfigAsyncReader } from "../../config/config.js";
import {
  appendTranscriptEvent,
  appendTranscriptMessage,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import { replaceTranscriptEvents } from "../../config/sessions/session-accessor.sqlite-transcript-write.test-support.js";
import { makeCronJob } from "../../cron/delivery.test-helpers.js";
import { resolveCronJobsStorePath, saveCronJobsStore } from "../../cron/store.js";
import type { AgentHistoryActivity } from "../../infra/agent-activity-events.js";
import { readLoggingConfig } from "../../logging/config.js";
import { applyLoggingConfig } from "../../logging/logger.js";
import { registerSecretValueForRedaction } from "../../logging/secret-redaction-registry.js";
import { resetSecretRedactionRegistryForTest } from "../../logging/secret-redaction-registry.test-support.js";
import { latestRunCacheHitRate } from "../../shared/prompt-cache-hit-rate.js";
import { withEnvAsync } from "../../test-utils/env.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { registerChatAbortController } from "../chat-abort.js";
import { chatHistoryActivityBytes } from "../chat-history-budget.js";
import { serializeGatewayFrame } from "../serialized-json.js";
import { readChatHistoryMessageId } from "../session-history-tail.js";
import { readSessionMessageByIdAsync } from "../session-transcript-readers.js";
import { claimRpcSourceForTest } from "../test-helpers.rpc-source.js";
import { historyPayload, historyRpc } from "./chat-history-fixture.test-support.js";
import { createHistoryReadContext } from "./chat-history.test-helpers.js";
import { captureRpcTargetForTest } from "./rpc-source-fixtures.test-support.js";

function appendLocal(
  scope: Parameters<typeof appendTranscriptMessage>[0],
  role: string,
  content: unknown,
  timestamp?: number,
  extra: Record<string, unknown> = {},
  eventId?: string,
) {
  return appendTranscriptMessage(scope, {
    message: { role, content, timestamp, ...extra },
    eventId,
  });
}

async function seedCliHistory(
  state: OpenClawTestState,
  sessionKey: string,
  incognito = false,
  entry: Parameters<typeof upsertSessionEntryCore>[1] = {},
  projectsDir = path.join(state.home, ".claude", "projects"),
) {
  await captureRuntimeConfigAsyncReader()();
  const scope = { agentId: "main", sessionKey, sessionId: randomUUID() };
  const cliSessionId = randomUUID();
  const timestamp = Date.parse("2026-09-01T10:00:00Z");
  await upsertSessionEntryCore(scope, {
    sessionId: scope.sessionId,
    updatedAt: incognito ? Date.now() : timestamp,
    ...(incognito ? { incognito: true as const } : {}),
    providerOverride: "claude-cli",
    modelOverride: "claude-sonnet-4-6",
    cliSessionBindings: { "claude-cli": { sessionId: cliSessionId } },
    ...entry,
  });
  const projectDir = path.join(projectsDir, "synthetic-history");
  await fs.mkdir(projectDir, { recursive: true });
  const sourcePath = path.join(projectDir, `${cliSessionId}.jsonl`);
  return {
    scope,
    cliSessionId,
    timestamp,
    sourcePath,
    append: appendLocal.bind(null, scope),
    native: cliMessage.bind(null, cliSessionId),
    write: (rows: unknown[]) => writeCliRows(sourcePath, rows),
  };
}

function cliMessage(
  sessionId: string,
  uuid: string,
  role: string,
  content: string | Record<string, unknown>[],
  timestamp: number,
  parentUuid: string | null = null,
) {
  return {
    type: role,
    uuid,
    parentUuid,
    sessionId,
    timestamp: new Date(timestamp).toISOString(),
    message: { role, content },
  };
}

function writeCliRows(sourcePath: string, rows: unknown[]) {
  return fs.writeFile(sourcePath, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
}

function withCliHistory(
  run: (fixture: Awaited<ReturnType<typeof seedCliHistory>>) => Promise<void>,
) {
  return withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    await run(await seedCliHistory(state, "agent:main:cli-history"));
  });
}

it("keeps delivered replies and omits the closing note after a final source send", () =>
  withCliHistory(async ({ scope, cliSessionId, timestamp, native, append, write }) => {
    const text = "Reviewed: I posted the answer in the chat. No work remains.";
    const blocks = (value: string) => [{ type: "text", text: value }];
    const sourceSend = (
      id: string,
      time: number,
      final?: boolean,
      { isError = false, narration = "" } = {},
    ) => {
      const input = { action: "send", message: "Delivered answer", final };
      const call = { type: "tool_use", id, name: "mcp__openclaw__message", input };
      const content = blocks(
        "Sent visible reply to the current source conversation via internal-ui.",
      );
      const result = { type: "tool_result", tool_use_id: id, content, is_error: isError };
      const thinking = [{ type: "thinking", thinking: "", signature: "synthetic" }];
      const note = native(id + "-note", "assistant", blocks(text), time + 3, id + "-thinking");
      return [
        native(id + "-prompt", "user", "Question " + id, time),
        native(
          id,
          "assistant",
          [...(narration ? blocks(narration) : []), call],
          time + 1,
          id + "-prompt",
        ),
        native(id + "-result", "user", [result], time + 2, id),
        native(id + "-thinking", "assistant", thinking, time + 3, id + "-result"),
        { ...note, message: { ...note.message, stop_reason: "end_turn" } },
      ];
    };
    await append(
      "assistant",
      "Delivered answer",
      timestamp + 2,
      { model: "delivery-mirror" },
      "mirror",
    );
    await append(
      "assistant",
      blocks(text),
      timestamp + 13,
      {
        __openclaw: { importedFrom: "claude-cli", cliSessionId, externalId: "recorded-note" },
      },
      "recorded",
    );
    await write([
      ...sourceSend("sent", timestamp, true),
      native("human", "user", text, timestamp + 4),
      native("quoted", "assistant", blocks(text), timestamp + 5, "human"),
      ...sourceSend("recorded", timestamp + 10),
      ...sourceSend("resumed", timestamp + 15, true),
      native(
        "lookup",
        "assistant",
        [
          ...blocks("Closing text before the search."),
          { type: "server_tool_use", id: "search", name: "WebSearch", input: { query: "notes" } },
          { type: "web_search_tool_result", tool_use_id: "search", content: [] },
        ],
        timestamp + 19,
        "resumed-note",
      ),
      native("correction", "assistant", blocks(text), timestamp + 19, "lookup"),
      ...sourceSend("progress", timestamp + 20, false),
      ...sourceSend("mixed", timestamp + 25, true, { narration: "Sending the answer." }),
      ...sourceSend("failed", timestamp + 30, true, { isError: true }),
      native("read-prompt", "user", "Read and answer", timestamp + 35),
      native("read", "assistant", [{ type: "tool_use", id: "read", name: "Read" }], timestamp + 36),
      ...sourceSend("interleaved", timestamp + 37, true)
        .slice(1)
        .toSpliced(
          1,
          0,
          native(
            "read-result",
            "user",
            [{ type: "tool_result", tool_use_id: "read", content: "Notes" }],
            timestamp + 38,
          ),
        ),
    ]);
    const page = await (await historyReader(scope.sessionKey))({});
    const visible = ids(page);
    expect(visible).toEqual(
      expect.arrayContaining([
        "mirror",
        "human",
        "quoted",
        "recorded",
        "correction",
        "mixed",
        "progress-note",
        "failed-note",
        "interleaved-note",
      ]),
    );
    for (const note of ["sent-note", "resumed-note", "mixed-note"]) {
      expect(visible).not.toContain(note);
    }
    const lookup = JSON.stringify(messageWithId(page, "lookup"));
    expect(lookup).toContain("WebSearch");
    expect(lookup).not.toContain("Closing text before the search.");
  }));

it("keeps an imported command visible when its delivery is on an earlier page", () =>
  withCliHistory(async ({ scope, timestamp, native, append, write }) => {
    const runId = "status-check";
    await append("user", "Check status", timestamp, { idempotencyKey: runId + ":user" });
    await append("assistant", "Delivered answer", timestamp + 1, {
      provider: "openclaw",
      model: "delivery-mirror",
      __openclaw: { runId },
    });
    const tool = {
      type: "tool_use",
      name: "Read",
      id: "read-notes",
      input: { file_path: "notes.md" },
    };
    const call = native("command", "assistant", [tool], timestamp + 4, "result");
    const end = native(
      "final",
      "assistant",
      [{ type: "text", text: "NO_REPLY" }],
      timestamp + 5,
      "command",
    );
    await write([
      native("question", "user", "Check status", timestamp),
      native(
        "intro",
        "assistant",
        [
          { type: "text", text: "Sending an update." },
          {
            type: "tool_use",
            name: "mcp__openclaw__message",
            id: "first",
            input: { action: "send", final: false, message: "Delivered answer" },
          },
        ],
        timestamp + 2,
        "question",
      ),
      native(
        "result",
        "user",
        [
          {
            type: "tool_result",
            tool_use_id: "first",
            content: [
              {
                type: "text",
                text: "Sent visible reply to the current source conversation via internal-ui.",
              },
            ],
          },
        ],
        timestamp + 3,
        "intro",
      ),
      { ...call, message: { ...call.message, stop_reason: "tool_use" } },
      { ...end, message: { ...end.message, stop_reason: "end_turn" } },
    ]);
    const read = await historyReader(scope.sessionKey);
    for (const params of [{}, { messageId: "command", limit: 1 }, { offset: 1, limit: 1 }]) {
      const row = messageWithId(await read(params), "command");
      expect(row).toMatchObject({ __openclaw: { runId } });
      expect(row).not.toHaveProperty("__openclaw.silentTurnActivity");
    }
  }));

it.each(["silent", "visible", "error"] as const)(
  "keeps only the expected activity after a silent CLI turn followed by %s",
  (outcome) =>
    withCliHistory(async ({ scope, timestamp, native, append, write }) => {
      let time = timestamp;
      const turn = (id: string, finalText: string, sourceSend = false) => {
        const prompt = native(id, "user", "Background check", ++time);
        const call = native(
          id + "-call",
          "assistant",
          [
            {
              type: "tool_use",
              id,
              name: sourceSend ? "mcp__openclaw__message" : "mcp__openclaw__exec",
              input: sourceSend ? { action: "send", message: "Delivered answer" } : { command: id },
            },
          ],
          ++time,
        );
        const result = native(
          id + "-result",
          "user",
          [
            {
              type: "tool_result",
              tool_use_id: id,
              content: sourceSend
                ? [
                    {
                      type: "text",
                      text: "Recorded reply in the current chat history via internal-ui. This send did not deliver it to an external channel.",
                    },
                  ]
                : "Checked",
            },
          ],
          ++time,
          call.uuid,
        );
        const final = native(
          id + "-final",
          "assistant",
          [{ type: "text", text: finalText }],
          ++time,
          result.uuid,
        );
        return [
          { ...prompt, isMeta: true },
          call,
          result,
          { ...final, message: { ...final.message, stop_reason: "end_turn" } },
        ];
      };
      const sent = turn("delivered-send", "NO_REPLY", true);
      await append(
        "assistant",
        "Delivered answer",
        time - 1,
        { provider: "openclaw", model: "delivery-mirror" },
        "delivered",
      );
      const rows = [...sent, ...turn("silent-check", "NO_REPLY")];
      if (outcome === "visible") {
        rows.push(...turn("visible-check", "Visible answer"));
      } else if (outcome === "error") {
        rows.push(...turn("failed-check", "Failure").slice(0, -1));
        await append(
          "assistant",
          "The check failed.",
          ++time,
          { stopReason: "error" },
          "failed-answer",
        );
      }
      await write(rows);
      const read = await historyReader(scope.sessionKey);
      const page = await read({});
      const visibleIds = ids(page);
      expect(visibleIds).toEqual(expect.arrayContaining(["delivered", "delivered-send-call"]));
      if (outcome === "visible") {
        expect(visibleIds).toEqual(
          expect.arrayContaining(["visible-check-call", "visible-check-final"]),
        );
      } else if (outcome === "error") {
        expect(visibleIds).toEqual(expect.arrayContaining(["failed-check-call", "failed-answer"]));
      }
      for (const snapshot of [page, await read({ messageId: "silent-check-call" })]) {
        expect(messageWithId(snapshot, "silent-check-call")).toMatchObject({
          __openclaw: { silentTurnActivity: true },
        });
        expect(messageWithId(snapshot, "silent-check-call")).not.toHaveProperty("__openclaw.runId");
      }
      expect(messageWithId(page, "delivered-send-call")).not.toHaveProperty(
        "__openclaw.silentTurnActivity",
      );
    }),
);

const foundMessage = (content: string) => ({
  ok: true,
  message: expect.objectContaining({ content }),
});
const notFound = { ok: false, unavailableReason: "not_found" };

function transcriptMessage(
  id: string,
  parentId: string | null,
  role: string,
  timestamp: number,
  content: string,
  extra: Record<string, unknown> = {},
) {
  return { type: "message", id, parentId, message: { role, timestamp, content, ...extra } };
}

const ids = (page: HistoryPage) => page.messages.map(readChatHistoryMessageId);
const messageWithId = (page: HistoryPage, id: string) =>
  page.messages.find((message) => readChatHistoryMessageId(message) === id);

type HistoryPage = {
  stateRevision?: ChatHistoryParams["knownState"];
  messages: unknown[];
  hasMore?: boolean;
  nextOffset?: number;
  offset?: number;
  olderCursor?: string;
  newerCursor?: string;
  totalMessages?: number;
  windowReset?: boolean;
};

type HistoryRequest = Omit<ChatHistoryParams, "sessionKey">;

async function rpcReader(
  sessionKey: string,
  method: "chat.history" | "chat.startup" | "chat.message.get",
) {
  const request = historyRpc(await createHistoryReadContext(), sessionKey);
  return async (params: HistoryRequest) => historyPayload(await request(method, params));
}

async function historyReader(
  sessionKey: string,
  method: "chat.history" | "chat.startup" = "chat.history",
) {
  const read = await rpcReader(sessionKey, method);
  return async (params: HistoryRequest) => (await read(params)) as HistoryPage;
}

async function messageReader(sessionKey: string) {
  const read = await rpcReader(sessionKey, "chat.message.get");
  return (messageId: string) => read({ messageId });
}

it("keeps measured hits and misses separate from missing cache data after Claude resume", () =>
  withCliHistory(async ({ scope, timestamp: t, native, write }) => {
    const note = buildCliSessionDriftNote(["system-prompt"]);
    const rows = [
      { id: "hit", usage: { input_tokens: 10, cache_read_input_tokens: 90 }, rate: 0.9 },
      { id: "missing", usage: { input_tokens: 100 }, rate: null },
      { id: "write", usage: { cache_creation_input_tokens: 100 }, rate: null },
      { id: "miss", usage: { input_tokens: 100, cache_read_input_tokens: 0 }, rate: 0 },
    ];
    await write([
      { type: "system", subtype: "compact_boundary" },
      { ...native("summary", "user", "Prior context", t), isCompactSummary: true },
      native("question", "user", note + "\n\nContinue", t + 1, "summary"),
      ...rows.map(({ id, usage }, i) => {
        const entry = native(id, "assistant", id, t + 2 + i, rows[i - 1]?.id ?? "question");
        return { ...entry, message: { ...entry.message, usage: { ...usage, output_tokens: 5 } } };
      }),
    ]);
    const page = await (await historyReader(scope.sessionKey))({});
    const get = await messageReader(scope.sessionKey);
    for (const { id, rate } of rows) {
      const result = await get(id);
      expect(result.ok).toBe(true);
      for (const message of [messageWithId(page, id), result.message]) {
        expect(message).toMatchObject({ usage: { output: 5 } });
        expect(latestRunCacheHitRate([message])).toBe(rate);
      }
    }
    expect(latestRunCacheHitRate(page.messages)).toBe(0.45);
  }));

async function withImportedHistory(
  importedCount: number,
  text: string,
  run: (
    fixture: {
      read: (params: HistoryRequest) => Promise<HistoryPage>;
      importedIds: string[];
      sessionsDir: string;
    } & Awaited<ReturnType<typeof seedCliHistory>>,
  ) => Promise<void>,
  incognito = false,
  method: "chat.history" | "chat.startup" = "chat.history",
) {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const fixture = await seedCliHistory(
      state,
      incognito ? "agent:main:dashboard:incognito-cli-history" : "agent:main:cli-history-anchor",
      incognito,
    );
    const { scope, timestamp, native, append, write } = fixture;
    await append("user", "Local question", timestamp);
    await append("assistant", "Local answer", timestamp + 1);
    const importedIds = Array.from({ length: importedCount }, () => randomUUID());
    await write(
      importedIds.map((uuid, index) =>
        native(
          uuid,
          index % 2 === 0 ? "user" : "assistant",
          `Imported ${index}: ${text}`,
          timestamp + index + 2,
          importedIds[index - 1] ?? null,
        ),
      ),
    );
    await run({
      ...fixture,
      read: await historyReader(scope.sessionKey, method),
      importedIds,
      sessionsDir: state.sessionsDir(),
    });
  });
}

function expectMissingAnchor(page: HistoryPage) {
  expect(page.messages).toEqual([]);
  for (const key of ["offset", "nextOffset", "hasMore", "totalMessages", "completeSnapshot"]) {
    expect(page).not.toHaveProperty(key);
  }
}

it("makes room for a proven pre-tool prefix on a packed tail without losing back-scroll", async () => {
  await withCliHistory(async ({ scope, timestamp, native, append, write }) => {
    const runId = "swatch-run";
    const callId = "swatch-read";
    const suffix = " The tool returned amber.";
    await append("user", "Earlier question.", timestamp);
    await append("user", "Read the swatch. " + "Context. ".repeat(110), timestamp + 1, {
      idempotencyKey: runId + ":user",
    });
    await write([
      native("preamble", "assistant", [{ type: "text", text: "A" }], timestamp + 2),
      native(
        "call",
        "assistant",
        [{ type: "tool_use", name: "Read", id: callId, input: {} }],
        timestamp + 3,
        "preamble",
      ),
    ]);
    const context = await createHistoryReadContext();
    const rpc = historyRpc(context, scope.sessionKey);
    const read = async (params: HistoryRequest) => {
      const payload = historyPayload(
        await rpc("chat.history", params, { acceptsSerializedJson: true }),
      );
      return JSON.parse(serializeGatewayFrame({ type: "res", payload }).toString())
        .payload as HistoryPage & {
        activity?: AgentHistoryActivity[];
        inFlightRun?: { text: string; textFromMessage?: number; events?: unknown[] };
      };
    };
    const all = await read({});
    expect(all.messages).toHaveLength(4);
    const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
    const pageBytes = (page: typeof all) =>
      bytes(page.messages) + chatHistoryActivityBytes(page.activity ?? []);
    const maxBytes = pageBytes(all) + bytes({ runId, text: "", events: [] });
    expect(maxBytes).toBeGreaterThanOrEqual(1024);
    const registration = registerChatAbortController({
      ...scope,
      target: captureRpcTargetForTest(scope),
      runId,
      timeoutMs: 60_000,
    });
    if (!registration.entry) {
      throw new Error("Missing history source");
    }
    const release = await claimRpcSourceForTest(registration.entry);
    try {
      for (const cumulative of [false, true]) {
        context.chatRunState.clearRun(runId);
        if (cumulative) {
          context.chatRunState.updateBuffer(runId, { itemId: "assistant", text: "A" });
          context.chatRunState.resolveBuffer(runId);
        }
        context.chatRunState.recordProgressEvent(runId, {
          runId,
          seq: 1,
          ts: timestamp + 3,
          stream: "tool",
          data: {
            phase: "start",
            name: "Read",
            toolCallId: callId,
            args: { preview: "x".repeat(700) },
            ...(cumulative ? { textLengthBeforeTool: 1 } : {}),
          },
        });
        context.chatRunState.updateBuffer(runId, { itemId: "assistant", text: "A" + suffix });
        const page = await read({ maxBytes });
        expect(pageBytes(page) + bytes(page.inFlightRun)).toBeLessThanOrEqual(maxBytes);
        if (cumulative) {
          expect(page.messages).toEqual(all.messages.slice(1));
          expect(page.inFlightRun).toMatchObject({ textFromMessage: 1, text: suffix, events: [] });
          expect(page.hasMore).toBe(true);
          expect((await read({ offset: page.nextOffset })).messages).toEqual(
            all.messages.slice(0, 1),
          );
        } else {
          expect(page.messages).toEqual(all.messages);
          expect(page.inFlightRun).toEqual({ runId, text: "", events: [] });
        }
      }
      context.chatRunState.clearRun(runId);
      const wake = { phase: "start", continuation: { source: "exec" } };
      context.chatRunState.recordProgressEvent(runId, {
        runId,
        seq: 1,
        ts: timestamp + 3,
        stream: "lifecycle",
        data: wake,
      });
      const woken = await read({ maxBytes });
      expect(pageBytes(woken) + bytes(woken.inFlightRun)).toBeLessThanOrEqual(maxBytes);
      expect(woken.inFlightRun?.events).toMatchObject([{ data: wake }]);
      expect(woken.messages.length).toBeGreaterThan(0);
      expect(woken.messages).toEqual(all.messages.slice(-woken.messages.length));
      expect(woken.hasMore).toBe(true);
    } finally {
      release();
      registration.cleanup();
    }
  });
});

it("reports Claude CLI tool results with the same outcomes as the live stream", async () => {
  await withCliHistory(async ({ scope, timestamp, native, write }) => {
    await write([
      native(
        "calls",
        "assistant",
        ["ok", "error", "missing"].map((id) => ({
          type: "tool_use",
          id,
          name: "Bash",
          input: { command: "pwd" },
        })),
        timestamp,
      ),
      native(
        "results",
        "user",
        [
          { type: "tool_result", tool_use_id: "ok", content: [{ type: "text", text: "/tmp" }] },
          { type: "tool_result", tool_use_id: "error", content: "Denied", is_error: true },
        ],
        timestamp + 1,
      ),
    ]);
    const read = await rpcReader(scope.sessionKey, "chat.history");
    expect((await read({})).activity).toMatchObject([
      {
        items: [
          { toolCallId: "ok", status: "completed" },
          { toolCallId: "error", status: "failed" },
          { toolCallId: "missing", unpairedCall: true },
        ],
      },
    ]);
  });
});

it("shows the outcome of every parallel Claude CLI call and keeps the result rows", () =>
  withCliHistory(async ({ scope, timestamp, native, write }) => {
    const call = (id: string) =>
      native(id, "assistant", [{ type: "tool_use", id, name: "Bash", input: {} }], timestamp);
    const results = (rowId: string, ...toolIds: string[]) =>
      native(
        rowId,
        "user",
        toolIds.map((id) => ({
          type: "tool_result",
          tool_use_id: id,
          content: id + " output",
          is_error: id === "failed",
        })),
        timestamp,
      );
    await write([
      ...["slow", "failed", "unanswered"].map(call),
      results("failed-result", "failed"),
      results("slow-result", "slow"),
    ]);
    const page = (await (
      await rpcReader(scope.sessionKey, "chat.history")
    )({})) as HistoryPage & {
      activity: { messageId: string; items: { status?: string }[] }[];
    };

    const outcomes = [
      ["slow", "completed"],
      ["failed", "failed"],
      ["unanswered", undefined],
      ["failed-result", "failed"],
      ["slow-result", "completed"],
    ];
    expect(ids(page)).toEqual(outcomes.map(([id]) => id));
    expect(page.activity.map(({ messageId, items }) => [messageId, items[0]?.status])).toEqual(
      outcomes,
    );
  }));

it("imports Claude history from CLAUDE_CONFIG_DIR", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const configDir = path.join(state.home, "claude-config");
    await withEnvAsync({ CLAUDE_CONFIG_DIR: configDir }, async () => {
      const key = "agent:main:cli-history-config-dir";
      const projectsDir = path.join(configDir, "projects");
      const { timestamp, native, write } = await seedCliHistory(state, key, false, {}, projectsDir);
      const nativeId = randomUUID();
      await write([native(nativeId, "user", "Configured-root question", timestamp)]);
      expect(ids(await (await historyReader(key))({ limit: 10 }))).toContain(nativeId);
    });
  });
});

it.each([false, true])("reads imported full messages (incognito=%s)", async (incognito) => {
  const text = "Imported full-message content. ".repeat(350);
  await withImportedHistory(
    1,
    text,
    async ({ read, importedIds, scope }) => {
      const messageId = importedIds[0]!;
      const page = await read({ limit: 10 });
      expect(ids(page)).toContain(messageId);
      expect(await readSessionMessageByIdAsync(scope, messageId)).toMatchObject({
        found: false,
      });
      const getMessage = await messageReader(scope.sessionKey);
      expect(await getMessage(messageId)).toMatchObject({
        ok: true,
        message: {
          role: "user",
          content: `Imported 0: ${text}`,
          __openclaw: { id: messageId, importedFrom: "claude-cli" },
        },
      });
    },
    incognito,
  );
});

it.each([false, true])(
  "reads cron-forwarded history and quoted failures (incognito=%s)",
  async (incognito) => {
    await withImportedHistory(
      1,
      "Native question",
      async ({ read, append, timestamp, scope }) => {
        await saveCronJobsStore(resolveCronJobsStorePath(), {
          version: 1,
          jobs: [makeCronJob({ id: "daily-report", name: "Daily report" })],
        });
        const partial = await append("assistant", "Partial answer", timestamp + 3, {
          stopReason: "error",
          errorMessage: "Request interrupted",
          __openclaw: { runId: "interrupted-run" },
        });
        const forwarded = await append("user", "Report ready", timestamp + 4, {
          provenance: {
            kind: "inter_session",
            sourceTool: "sessions_send",
            sourceSessionKey: "agent:main:cron:daily-report:run:completed-run",
          },
        });
        const quote = await append("user", "Continue this answer", timestamp + 5, {
          __openclaw: { replyToId: partial.messageId },
        });
        const page = await read({ limit: 10 });
        expect(messageWithId(page, forwarded.messageId)).toMatchObject({
          role: "assistant",
          content: "Report ready",
          senderSession: { label: "Daily report" },
        });
        expect(messageWithId(page, quote.messageId)).toHaveProperty(
          "__openclaw.replyToMessage",
          foundMessage("Partial answer"),
        );
        const getMessage = await messageReader(scope.sessionKey);
        expect(await getMessage(partial.messageId)).toMatchObject(foundMessage("Partial answer"));
        expect(await getMessage(forwarded.messageId)).toMatchObject({
          ok: true,
          message: { senderSession: { label: "Daily report" } },
        });
      },
      incognito,
    );
  },
);

it("shares archive visibility across CLI previews and full messages", async () => {
  await withImportedHistory(1, "seed", async ({ read, sourcePath, sessionsDir, scope }) => {
    await upsertSessionEntryCore(scope, { sessionStartedAt: 2000 });
    await replaceTranscriptEvents(scope, [
      { type: "session", version: 3, id: scope.sessionId },
      transcriptMessage("canonical-announce", null, "user", 1000, "Old canonical completion", {
        provenance: { kind: "inter_session", sourceTool: "subagent_announce" },
      }),
      transcriptMessage(
        "reused-hidden",
        "canonical-announce",
        "assistant",
        1100,
        "Hidden canonical reply",
      ),
      ...["archived-original", "reused-hidden"].map((replyToId, index) =>
        transcriptMessage(
          `quote-${replyToId}`,
          index === 0 ? "reused-hidden" : "quote-archived-original",
          "user",
          5000 + index,
          `Quote ${replyToId}`,
          { __openclaw: { replyToId } },
        ),
      ),
    ]);
    await fs.mkdir(sessionsDir, { recursive: true });
    await writeCliRows(
      path.join(sessionsDir, `${scope.sessionId}.jsonl.reset.2026-09-30T00-00-00.000Z`),
      [
        { type: "session", version: 3, id: scope.sessionId },
        transcriptMessage("archived-original", null, "assistant", 100, "Retained archive original"),
      ],
    );
    await writeCliRows(
      sourcePath,
      (
        [
          [
            "native-announce",
            "user",
            500,
            "[Inter-session message] sourceTool=subagent_announce\nOld native completion",
          ],
          ["native-pair", "assistant", 600, "Hidden native pair"],
          ["native-visible", "assistant", 3000, "Visible native original"],
          ["reused-hidden", "assistant", 4000, "Native copy of hidden ID"],
        ] as const
      ).map(([uuid, role, timestamp, content]) => ({
        type: role,
        uuid,
        timestamp: new Date(timestamp).toISOString(),
        message: { role, content },
      })),
    );
    const page = await read({ limit: 10 });
    expect(ids(page)).not.toContain("native-pair");
    expect(messageWithId(page, "quote-archived-original")).toHaveProperty(
      "__openclaw.replyToMessage",
      foundMessage("Retained archive original"),
    );
    expect(messageWithId(page, "quote-reused-hidden")).toHaveProperty(
      "__openclaw.replyToMessage",
      notFound,
    );
    const getMessage = await messageReader(scope.sessionKey);
    const expected = [
      ["archived-original", foundMessage("Retained archive original")],
      ["native-pair", notFound],
      ["reused-hidden", notFound],
      ["native-visible", foundMessage("Visible native original")],
    ] as const;
    const results = [];
    for (const [messageId] of expected) {
      results.push([messageId, await getMessage(messageId)]);
    }
    expect(results).toEqual(expected);
  });
});

it("retains metadata-only imports on anchored history reads", async () => {
  await withCliHistory(async ({ scope, cliSessionId, timestamp, append, native, write }) => {
    const importedId = randomUUID();
    const local = await append("assistant", "Deduplicated answer", timestamp);
    await write([native(importedId, "assistant", "Deduplicated answer", timestamp)]);
    const read = await historyReader(scope.sessionKey);
    const result = await read({ messageId: local.messageId, limit: 2 });
    expect(messageWithId(result, local.messageId)).toMatchObject({
      __openclaw: { importedFrom: "claude-cli", externalId: importedId, cliSessionId },
    });
  });
});

it("advances offset pages when imports only add metadata", async () => {
  await withCliHistory(async ({ scope, timestamp, append, native, write }) => {
    const localIds: string[] = [];
    const importedRows: ReturnType<typeof cliMessage>[] = [];
    for (let index = 0; index < 6; index += 1) {
      const content = `Deduplicated answer ${index}`;
      const messageTimestamp = timestamp + index;
      const local = await append("assistant", content, messageTimestamp);
      localIds.push(local.messageId);
      importedRows.push(native(randomUUID(), "assistant", content, messageTimestamp));
    }
    await write(importedRows);
    const read = await historyReader(scope.sessionKey);

    const newest = await read({ limit: 2, offset: 0 });
    expect(ids(newest)).toEqual(localIds.slice(-2));
    expect(newest.nextOffset).toBe(2);
    const older = await read({ limit: 2, offset: newest.nextOffset });
    expect(ids(older)).toEqual(localIds.slice(2, 4));
    expect(older.nextOffset).toBe(4);
  });
});

it("filters recovered failures on metadata-only pages", async () => {
  await withCliHistory(async ({ scope, cliSessionId, timestamp, append, native, write }) => {
    const importedId = randomUUID();
    const localUser = await append("user", "Question", timestamp);
    await append("assistant", [], timestamp + 1, {
      stopReason: "error",
      errorMessage: "The selected model is unavailable.",
      __openclaw: { runId: "recovered-run" },
    });
    await append("assistant", [{ type: "text", text: "Recovered answer" }], timestamp + 2, {
      stopReason: "stop",
      __openclaw: { runId: "recovered-run" },
    });
    await write([native(importedId, "user", "Question", timestamp)]);
    const read = await historyReader(scope.sessionKey);
    const { messages } = await read({ limit: 1, offset: 1 });
    expect(messages.map(readChatHistoryMessageId)).toEqual([localUser.messageId]);
    expect(messages[0]).toMatchObject({
      __openclaw: { importedFrom: "claude-cli", externalId: importedId, cliSessionId },
    });
  });
});

it.each([
  ["chat.history", false],
  ["chat.startup", false],
  ["chat.history", true],
] as const)(
  "%s pages local and external history within the requested limits (incognito=%s)",
  async (method, incognito) => {
    await withImportedHistory(
      6,
      "External conversation",
      async ({ read, importedIds }) => {
        const newest = await read({ limit: 2, maxBytes: 1024 });
        expect(newest.messages.length).toBeLessThanOrEqual(2);
        expect(newest).toMatchObject({ hasMore: true, totalMessages: 8 });
        expect(newest).not.toHaveProperty("completeSnapshot");
        if (incognito) {
          expect(ids(newest)).toEqual(importedIds.slice(-2));
          expect(newest.nextOffset).toBe(2);
        }
        const restored = [...newest.messages];
        let page = newest;
        while (page.hasMore) {
          expect(page.nextOffset).toBeGreaterThan(page.offset ?? 0);
          page = await read({ offset: page.nextOffset, limit: 2, maxBytes: 1024 });
          expect(page.messages.length).toBeLessThanOrEqual(2);
          expect(Buffer.byteLength(JSON.stringify(page.messages))).toBeLessThanOrEqual(1024);
          restored.unshift(...page.messages);
        }
        expect(restored).toHaveLength(8);
        expect(restored.map(readChatHistoryMessageId).slice(2)).toEqual(importedIds);
        expect(JSON.stringify(restored.slice(0, 2))).toContain("Local question");
        expect(JSON.stringify(restored.slice(0, 2))).toContain("Local answer");
        const anchored = await read({ messageId: importedIds[0], limit: 2 });
        expect(anchored.messages.length).toBeLessThanOrEqual(2);
        expect(ids(anchored)).toContain(importedIds[0]);
        expectMissingAnchor(await read({ messageId: "nonexistent-anchor", limit: 2 }));
        expect((await read({ offset: 9999, limit: 2 })).messages).toEqual([]);
      },
      incognito,
      method,
    );
  },
);

it("walks a byte-limited history tool anchor across local and imported rows", async () => {
  await withImportedHistory(
    5,
    "i".repeat(35_000),
    async ({ read, scope, importedIds, append, timestamp }) => {
      await append("user", "Last local", timestamp + 20, {}, "last-local");
      const { createSessionsHistoryTool } =
        await import("../../agents/tools/sessions-history-tool.js");
      const tool = createSessionsHistoryTool({
        config: await captureRuntimeConfigAsyncReader()(),
        agentSessionKey: scope.sessionKey,
        callGateway: async <T>(request: { method: string; params?: unknown }) => {
          expect(request.method).toBe("chat.history");
          return (await read(request.params as HistoryRequest)) as T;
        },
      });
      const page = async (selector: HistoryRequest) => {
        const result = await tool.execute("recall", {
          sessionKey: "current",
          maxChars: 64000,
          conversationOnly: true,
          ...selector,
        });
        const p = result.details as HistoryPage & { bytes: number };
        expect(p.bytes).toBe(Buffer.byteLength(JSON.stringify(p)));
        expect(p.bytes).toBeLessThanOrEqual(80 * 1024);
        return p;
      };
      const anchor = await page({ messageId: importedIds[2], limit: 12 });
      const restored = ids(anchor);
      expect(restored).toContain(importedIds[2]);
      for (const direction of ["olderCursor", "newerCursor"] as const) {
        let cursor = anchor[direction];
        expect(cursor).toEqual(expect.any(String));
        const seen = new Set<string>();
        while (cursor) {
          expect(seen.has(cursor)).toBe(false);
          seen.add(cursor);
          expect(seen.size).toBeLessThan(9);
          const next = await page({ cursor });
          expect(next.hasMore).toBe(Boolean(next[direction]));
          if (direction === "olderCursor") {
            restored.unshift(...ids(next));
          } else {
            restored.push(...ids(next));
          }
          cursor = next[direction];
        }
      }
      expect(restored).toHaveLength(8);
      expect(new Set(restored).size).toBe(8);
      expect(restored.slice(2)).toEqual([...importedIds, "last-local"]);
    },
  );
});

it.each([1, 2])("continues initial CLI pages ending in legacy rows (limit=%s)", async (limit) => {
  await withImportedHistory(
    2,
    "Earlier import",
    async ({ read, scope, timestamp, importedIds }) => {
      const legacy = Array.from({ length: limit * 3 }, (_, index) => ({
        type: "message",
        message: {
          role: "assistant",
          content: `Legacy local ${index}`,
          timestamp: timestamp + 100 + index,
        },
      }));
      await replaceTranscriptEvents(scope, [
        { type: "session", version: 3, id: scope.sessionId },
        ...legacy,
      ]);
      const newest = await read({ limit });
      expect(ids(newest)).toEqual(Array.from({ length: limit }, () => undefined));
      expect(newest.olderCursor).toBeUndefined();
      expect(newest).toMatchObject({
        hasMore: true,
        nextOffset: limit,
        totalMessages: legacy.length + 2,
      });
      const restored = [...newest.messages];
      let page = newest;
      while (page.hasMore) {
        expect(page.nextOffset).toBeGreaterThan(page.offset ?? 0);
        page = await read({ offset: page.nextOffset, limit });
        restored.unshift(...page.messages);
      }
      expect(restored).toHaveLength(legacy.length + 2);
      expect(ids({ messages: restored }).slice(0, 2)).toEqual(importedIds);
      expect(restored.slice(2)).toMatchObject(legacy.map(({ message }) => message));
    },
  );
});

it("deduplicates native history independently of log redaction", async () => {
  const text = "opaqueSeedQ customMask7 laterRegV7 laterCfgV8";
  await withImportedHistory(2, text, async ({ read, append, timestamp, importedIds }) => {
    const previousLogging = readLoggingConfig();
    try {
      registerSecretValueForRedaction("opaqueSeedQ");
      applyLoggingConfig({ redactPatterns: ["customMask7"] });
      const local = await append("user", `Imported 0: ${text}`, timestamp + 2);
      const initial = await read({ limit: 10 });
      expect(initial.totalMessages).toBe(4);
      expect(messageWithId(initial, local.messageId)).toMatchObject({
        content: `Imported 0: ${text}`,
        __openclaw: { id: local.messageId, externalId: importedIds[0] },
      });
      registerSecretValueForRedaction("laterRegV7");
      applyLoggingConfig({ redactPatterns: ["customMask7", "laterCfgV8"] });
      const refreshed = await read({ limit: 1 });
      expect(refreshed.messages).toMatchObject([
        {
          content: `Imported 1: ${text}`,
          __openclaw: { id: importedIds[1] },
        },
      ]);
    } finally {
      applyLoggingConfig(previousLogging);
      resetSecretRedactionRegistryForTest();
    }
  });
});

it("sends only the Claude history rows a client does not hold", () =>
  withCliHistory(async ({ scope, timestamp, native, write }) => {
    const row = (id: string, second: number, content = id) =>
      native(id, second % 2 ? "assistant" : "user", content, timestamp + second * 1000);
    const read = await historyReader(scope.sessionKey);
    const rows = [row("ask", 0), row("answer", 1, "Red"), row("next", 2)];
    await write(rows);
    const first = await read({ knownState: {} });
    expect(ids(first)).toEqual(["ask", "answer", "next"]);
    const messages = first.stateRevision?.messages;
    expect(messages).toHaveLength(3);

    const same = await read({ knownState: { messages } });
    expect(same.messages).toEqual([0, 1, 2]);
    expect(same.stateRevision?.messages).toEqual(messages);

    await write([rows[0], row("answer", 1, "Tan"), rows[2], row("reply", 3)]);
    const changed = await read({ knownState: { messages } });
    expect(changed.messages).toEqual([
      0,
      expect.objectContaining({ content: "Tan" }),
      2,
      expect.objectContaining({ content: "reply" }),
    ]);

    const plain = await read({});
    expect(plain.stateRevision).toBeUndefined();
    expect(ids(plain)).toEqual(["ask", "answer", "next", "reply"]);
  }));

it("invalidates imports on replacement, append, and deletion", async () => {
  await withImportedHistory(
    6,
    "Original",
    async ({ read, sourcePath, append, write, timestamp }) => {
      expect(await read({ limit: 2 })).toMatchObject({ totalMessages: 8, hasMore: true });
      await write([
        {
          type: "assistant",
          uuid: "replacement-native",
          timestamp: "2026-09-01T10:00:01Z",
          message: { role: "assistant", content: "Replacement native answer" },
        },
      ]);
      const replaced = await read({ limit: 2 });
      expect(replaced.totalMessages).toBe(3);
      expect(ids(replaced)).toContain("replacement-native");
      const appended = await append("assistant", "New local answer", timestamp + 2000);
      const newest = await read({ limit: 2 });
      expect(newest.totalMessages).toBe(4);
      expect(readChatHistoryMessageId(newest.messages.at(-1))).toBe(appended.messageId);
      await fs.rm(sourcePath);
      const deleted = await read({ limit: 2 });
      expect(deleted.totalMessages).toBe(3);
      expect(ids(deleted)).not.toContain("replacement-native");
      expect(readChatHistoryMessageId(deleted.messages.at(-1))).toBe(appended.messageId);
    },
  );
});

it("does not substitute byte-capped tails for missing imported anchors", async () => {
  await withImportedHistory(40, "x".repeat(7900), async ({ read, importedIds }) => {
    const newest = await read({ limit: 2 });
    const newestIds = ids(newest);
    expect(newestIds.length).toBeGreaterThan(0);
    expect(newestIds.length).toBeLessThan(importedIds.length);
    expect(newestIds).not.toContain(importedIds[0]);
    expect(newestIds.at(-1)).toBe(importedIds.at(-1));
    expect(newest).toMatchObject({ hasMore: true, totalMessages: 42 });
    expect(newest).not.toHaveProperty("completeSnapshot");
    const anchored = await read({ messageId: importedIds[0], limit: 2 });
    expect(ids(anchored)).toContain(importedIds[0]);
    expect(ids(anchored)).not.toContain(importedIds.at(-1));
    expectMissingAnchor(await read({ messageId: "nonexistent-anchor", limit: 2 }));
  });
});

async function withPreResetCliHistory(
  keepOldAnswer: boolean,
  bindCli: boolean,
  run: (read: (params: HistoryRequest) => Promise<HistoryPage>) => Promise<void>,
) {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const timestamp = Date.parse("2026-09-06T22:00:00Z");
    const resetAt = Date.parse("2026-10-06T20:29:44Z");
    const { scope, append, native, write } = await seedCliHistory(
      state,
      `agent:main:cli-history-pre-reset-${randomUUID()}`,
      false,
      {
        updatedAt: resetAt + 10,
        sessionStartedAt: resetAt,
        modelOverride: "claude-opus-5-5",
        ...(!bindCli ? { cliSessionBindings: undefined } : {}),
      },
    );
    await append("user", "Old question", timestamp, {}, "old-question");
    await append("assistant", "Old answer", timestamp + 1, {}, "old-answer");
    await appendTranscriptEvent(scope, {
      type: "reset",
      id: "reset",
      parentId: "old-answer",
      timestamp: new Date(resetAt).toISOString(),
      reason: "new",
      ...(keepOldAnswer ? { firstKeptEntryId: "old-answer" } : {}),
    });
    await append("user", "Fresh question", resetAt + 1, {}, "fresh-question");
    await write([native("cli-only-answer", "assistant", "CLI-only answer", resetAt + 2)]);
    await run(await historyReader(scope.sessionKey));
  });
}

it("keeps reopened cursors bound across reset markers", async () => {
  const walk = async (bindCli: boolean) => {
    const pages: Array<{ ids: unknown[]; windowReset?: boolean }> = [];
    await withPreResetCliHistory(false, bindCli, async (read) => {
      const reopened = await read({ messageId: "old-answer", limit: 1 });
      const resetPage = await read({ cursor: reopened.newerCursor, limit: 1 });
      const back = await read({ cursor: resetPage.olderCursor, limit: 1 });
      pages.push(
        ...[reopened, resetPage, back].map((page) => ({
          ids: ids(page),
          windowReset: page.windowReset,
        })),
      );
    });
    return pages;
  };
  const bound = await walk(true);
  expect(bound.slice(0, 2)).toEqual([
    { ids: ["old-answer"], windowReset: undefined },
    { ids: ["reset"], windowReset: undefined },
  ]);
  expect(bound[2]?.windowReset).toBeUndefined();
  expect(bound).toEqual(await walk(false));
});

it("paginates reopened intervals into retained messages", async () => {
  await withPreResetCliHistory(true, true, async (read) => {
    const reopened = await read({ messageId: "old-question", limit: 1 });
    expect(ids(reopened)).toEqual(["old-question"]);

    const newer = await read({ cursor: reopened.newerCursor, limit: 1 });
    expect(newer.windowReset).toBeUndefined();
    expect(ids(newer)).toEqual(["old-answer"]);
  });
});

it("hides current failures recovered by imported answers", async () => {
  await withCliHistory(async ({ scope, timestamp, append, native, write }) => {
    await append("user", "Question", timestamp);
    const failed = await append(
      "assistant",
      [{ type: "text", text: STREAM_ERROR_FALLBACK_TEXT }],
      timestamp + 1,
      { stopReason: "error" },
    );
    await write([
      native(randomUUID(), "user", "Question", timestamp),
      native("imported-answer", "assistant", "Recovered answer", timestamp + 2),
    ]);
    const read = await historyReader(scope.sessionKey);
    const newest = await read({ limit: 10 });
    expect(ids(newest)).toContain("imported-answer");
    expect(ids(newest)).not.toContain(failed.messageId);
    const anchored = await read({ messageId: failed.messageId, limit: 2 });
    expect(ids(anchored)).not.toContain(failed.messageId);
  });
});

it("does not substitute SQLite neighbors for filtered anchors", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    await captureRuntimeConfigAsyncReader()();
    const scope = {
      agentId: "main",
      sessionKey: "agent:main:hidden-history-anchor",
      sessionId: randomUUID(),
    };
    await upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: 1 });
    const hidden = await appendLocal(scope, "user", "Hidden input", undefined, { display: false });
    await appendLocal(scope, "assistant", "Visible answer");
    const read = await historyReader(scope.sessionKey);
    expect((await read({ messageId: hidden.messageId, limit: 2 })).messages).toEqual([]);
  });
});

it("reconciles legacy multi-segment Claude CLI attachment aggregates across chat.history paging and lookup", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const configDir = path.join(state.home, "claude-config");
    await withEnvAsync({ CLAUDE_CONFIG_DIR: configDir }, async () => {
      const key = "agent:main:cli-history-attachment-aggregate";
      const { scope, timestamp, sourcePath, append, native, write } = await seedCliHistory(
        state,
        key,
        false,
        {},
        path.join(configDir, "projects"),
      );
      const imageBlock = (name: string) => ({
        type: "image",
        mimeType: "image/png",
        url: `/api/chat/media/outgoing/${name}`,
      });
      const chartImage = imageBlock("chart.png");
      const secondImage = imageBlock("second.png");
      const mixedOwnedImage = imageBlock("mixed-chart.png");
      const mixedTailText =
        'Mixed final\nMEDIA:"/tmp/mixed-chart.png" "https://example.com/other.png?sig=abc,"';
      const appendAggregate = (
        id: string,
        rawText: string,
        displayText: string,
        image: ReturnType<typeof imageBlock>,
        mediaUrl: string,
        ts: number,
      ) =>
        append(
          "assistant",
          [{ type: "text", text: rawText }],
          ts,
          {
            idempotencyKey: `cli-assistant:${id}`,
            provider: "claude-cli",
            model: "claude-sonnet-4-6",
            openclawDisplayContent: [{ type: "text", text: displayText }, image],
            openclawDelivery: { mediaUrls: [mediaUrl] },
          },
          id,
        );

      await append("user", "Render the status chart", timestamp);
      await appendAggregate(
        "legacy-image-turn",
        "Narration A\n\nFinal C\nMEDIA:/tmp/chart.png",
        "Narration A\n\nFinal C",
        chartImage,
        "/tmp/chart.png",
        timestamp + 5,
      );
      await append(
        "user",
        "Send the follow-up chart",
        timestamp + 20,
        { __openclaw: { replyToId: "legacy-image-turn" } },
        "u2-reply-to-legacy",
      );
      await appendAggregate(
        "legacy-media-tail-turn",
        "Follow-up narration\n\nMEDIA:/tmp/second.png",
        "Follow-up narration",
        secondImage,
        "/tmp/second.png",
        timestamp + 25,
      );
      await append("user", "Send mixed attachments", timestamp + 40);
      await appendAggregate(
        "legacy-mixed-media-turn",
        `Mixed narration\n\n${mixedTailText}`,
        "Mixed narration\n\nMixed final",
        mixedOwnedImage,
        "/tmp/mixed-chart.png",
        timestamp + 45,
      );
      await append("user", "Show inline snapshot", timestamp + 60);
      await append(
        "assistant",
        [{ type: "text", text: "Inline narration\n\nInline done" }],
        timestamp + 65,
        {
          idempotencyKey: "cli-assistant:legacy-inline-turn",
          provider: "claude-cli",
          model: "claude-sonnet-4-6",
          openclawDisplayContent: [
            { type: "text", text: "Inline narration\n\nInline done" },
            {
              type: "image",
              mimeType: "image/png",
              data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
            },
          ],
        },
        "legacy-inline-turn",
      );
      await append("user", "Send wrapped chart", timestamp + 80);
      await appendAggregate(
        "legacy-wrapped-turn",
        "Wrapped narration\n\nWrapped final\n**MEDIA:/tmp/wrapped.png**",
        "Wrapped narration\n\nWrapped final",
        imageBlock("wrapped.png"),
        "/tmp/wrapped.png",
        timestamp + 85,
      );
      await append("user", "Send delivery-only reply", timestamp + 100);
      await append(
        "assistant",
        [{ type: "text", text: "Delivery narration\n\nDelivery final\nMEDIA:/tmp/deliv.png" }],
        timestamp + 105,
        {
          idempotencyKey: "cli-assistant:legacy-delivery-only",
          provider: "claude-cli",
          model: "claude-sonnet-4-6",
          openclawDelivery: { mediaUrls: ["/tmp/deliv.png"] },
        },
        "legacy-delivery-only",
      );
      await append(
        "user",
        "Quote dropped reply",
        timestamp + 120,
        { __openclaw: { replyToId: "legacy-delivery-only" } },
        "u-quote-dropped",
      );

      const assistant = (id: string, text: string, offset: number, parent: string) =>
        native(id, "assistant", [{ type: "text", text }], timestamp + offset, parent);
      await write([
        native("u1", "user", "Render the status chart", timestamp),
        assistant("seg-a", "Narration A", 1, "u1"),
        assistant("seg-c", "Final C\nMEDIA:/tmp/chart.png", 2, "seg-a"),
        native("u2", "user", "Send the follow-up chart", timestamp + 20, "seg-c"),
        assistant("seg-d", "Follow-up narration", 21, "u2"),
        assistant("seg-media-only", "MEDIA:/tmp/second.png", 22, "seg-d"),
        native("u3", "user", "Send mixed attachments", timestamp + 40, "seg-media-only"),
        assistant("seg-e", "Mixed narration", 41, "u3"),
        assistant("seg-mixed-tail", mixedTailText, 42, "seg-e"),
        native("u4", "user", "Show inline snapshot", timestamp + 60, "seg-mixed-tail"),
        assistant("seg-f", "Inline narration", 61, "u4"),
        assistant("seg-g", "Inline done", 62, "seg-f"),
        native("u5", "user", "Send wrapped chart", timestamp + 80, "seg-g"),
        assistant("seg-w1", "Wrapped narration", 81, "u5"),
        assistant("seg-w2", "Wrapped final\n**MEDIA:/tmp/wrapped.png**", 82, "seg-w1"),
        native("u6", "user", "Send delivery-only reply", timestamp + 100, "seg-w2"),
        assistant("seg-dl1", "Delivery narration", 101, "u6"),
        assistant("seg-dl2", "Delivery final\nMEDIA:/tmp/deliv.png", 102, "seg-dl1"),
      ]);
      const nativeJsonlBefore = await fs.readFile(sourcePath, "utf8");

      const assistantField = (messages: unknown[], type: "text" | "image", field: "text" | "url") =>
        messages.flatMap((raw) => {
          const message = raw as { role?: unknown; content?: unknown };
          if (message.role !== "assistant" || !Array.isArray(message.content)) {
            return [];
          }
          return message.content.flatMap((block) => {
            const item = block as Record<string, unknown>;
            return item.type === type && typeof item[field] === "string" ? [item[field]] : [];
          });
        });

      const read = await historyReader(key);
      const full = await read({ limit: 30 });
      expect(assistantField(full.messages, "text", "text")).toEqual([
        "Narration A",
        "Final C",
        "Follow-up narration",
        "Mixed narration",
        'Mixed final\nMEDIA:"https://example.com/other.png?sig=abc,"',
        "Inline narration",
        "Inline done",
        "Wrapped narration",
        "Wrapped final",
        "Delivery narration",
        "Delivery final\nMEDIA:/tmp/deliv.png",
      ]);
      expect(assistantField(full.messages, "image", "url")).toEqual([
        chartImage.url,
        secondImage.url,
        mixedOwnedImage.url,
        imageBlock("wrapped.png").url,
      ]);
      const historyInlineMessage = messageWithId(full, "legacy-inline-turn") as
        | { content?: Array<{ type?: string; artifactId?: string }> }
        | undefined;
      expect(historyInlineMessage?.content).toEqual([
        expect.objectContaining({
          type: "image",
          mimeType: "image/png",
          artifactId: expect.stringMatching(/^artifact_transcript_image_/),
        }),
      ]);
      const historyInlineArtifactId = historyInlineMessage?.content?.[0]?.artifactId;
      expect(ids(full)).not.toContain("seg-media-only");
      expect(ids(full)).not.toContain("legacy-delivery-only");
      expect(JSON.stringify(full.messages)).not.toMatch(
        /MEDIA:\/tmp\/chart\.png|MEDIA:\/tmp\/second\.png|\/tmp\/mixed-chart\.png|\/tmp\/wrapped\.png/,
      );

      let page = await read({ limit: 2 });
      const paged = [...page.messages];
      while (page.hasMore) {
        page = await read({ offset: page.nextOffset, limit: 2 });
        paged.unshift(...page.messages);
      }
      expect(paged.map(readChatHistoryMessageId)).toEqual(
        full.messages.map(readChatHistoryMessageId),
      );
      expect(assistantField(paged, "text", "text")).toEqual(
        assistantField(full.messages, "text", "text"),
      );
      expect(assistantField(paged, "image", "url")).toEqual(
        assistantField(full.messages, "image", "url"),
      );

      expect(messageWithId(full, "u2-reply-to-legacy")).toMatchObject({
        __openclaw: {
          replyToId: "legacy-image-turn",
          replyToMessage: {
            ok: true,
            message: { role: "assistant", content: [chartImage] },
          },
        },
      });

      const getMessage = await messageReader(key);
      for (const [id, image] of [
        ["legacy-image-turn", chartImage],
        ["legacy-mixed-media-turn", mixedOwnedImage],
      ] as const) {
        expect(await getMessage(id)).toMatchObject({
          ok: true,
          message: { role: "assistant", content: [image] },
        });
      }
      expect(await getMessage("legacy-inline-turn")).toMatchObject({
        ok: true,
        message: {
          role: "assistant",
          content: [
            expect.objectContaining({
              type: "image",
              mimeType: "image/png",
              artifactId: historyInlineArtifactId,
            }),
          ],
        },
      });
      expect(await getMessage("seg-c")).toMatchObject({
        ok: true,
        message: { role: "assistant", content: [{ type: "text", text: "Final C" }] },
      });
      expect(await getMessage("seg-mixed-tail")).toMatchObject({
        ok: true,
        message: {
          role: "assistant",
          content: [
            { type: "text", text: 'Mixed final\nMEDIA:"https://example.com/other.png?sig=abc,"' },
          ],
        },
      });
      expect(messageWithId(full, "u-quote-dropped")).toMatchObject({
        __openclaw: {
          replyToId: "legacy-delivery-only",
          replyToMessage: notFound,
        },
      });
      expect((await read({ messageId: "legacy-delivery-only", limit: 2 })).messages).toEqual([]);
      expect(await getMessage("seg-w2")).toMatchObject({
        ok: true,
        message: { role: "assistant", content: [{ type: "text", text: "Wrapped final" }] },
      });
      expect(await getMessage("legacy-delivery-only")).toEqual(notFound);
      expect(await getMessage("seg-media-only")).toEqual(notFound);

      const stored = await readSessionMessageByIdAsync(scope, "legacy-image-turn");
      expect(stored.found).toBe(true);
      expect(stored.message).toMatchObject({
        content: [{ type: "text", text: "Narration A\n\nFinal C\nMEDIA:/tmp/chart.png" }],
        openclawDisplayContent: [{ type: "text", text: "Narration A\n\nFinal C" }, chartImage],
      });
      expect(await fs.readFile(sourcePath, "utf8")).toBe(nativeJsonlBefore);
    });
  });
});
