import fs from "node:fs/promises";
import path from "node:path";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { afterAll, expect, it, vi } from "vitest";
import {
  setRuntimeConfigSnapshot,
  clearRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import { resolveCliTranscriptResumeStart } from "../config/sessions/cli-session-binding.js";
import { loadTranscriptEvents } from "../config/sessions/session-accessor.js";
import { appendAssistantMessageToSessionTranscript } from "../config/sessions/transcript.js";
import { projectChatDisplayMessages } from "../gateway/chat-display-projection.js";
import { MemoryCliSessionHistoryIndex } from "../gateway/cli-session-history-index-memory.js";
import { projectSessionDisplayMessage } from "../gateway/session-display-projection.js";
import { upsertSessionEntry } from "../plugin-sdk/session-store-runtime.js";
import * as hookRunnerGlobal from "../plugins/hook-runner-global.js";
import { createHookRunnerWithRegistry } from "../plugins/hooks.test-fixtures.js";
import { withEnvAsync } from "../test-utils/env.js";
import { useSessionStoreTempDirs } from "../test-utils/session-state-cleanup.js";
import type { CliNativeReply, CliOutput } from "./cli-output-contracts.js";
import { transformCliResultText } from "./cli-output-results.js";
import {
  claudeBlockStart,
  claudeBlockStop,
  claudeStreamEvent,
  claudeTextDelta,
  createClaudeParser,
  joinJsonlFrames,
} from "./cli-output.test-helpers.js";
import { runPreparedCliAgent } from "./cli-runner.js";
import { buildPreparedCliRunContext } from "./cli-runner.test-helpers.js";
import { persistCliAssistantTranscript } from "./cli-runner/cli-run-transcript.js";
import { createCliTurnInterruptRequest } from "./cli-runner/execute-turn-interrupt.js";
import { loadCliSessionHistoryMessages } from "./cli-runner/session-history.js";
import { resolveClaudeCliProjectDirForWorkspace } from "./command/claude-cli-project-dir.js";
import { SessionManager } from "./sessions/session-manager.js";

const { execute } = vi.hoisted(() => ({ execute: vi.fn() }));
// mock-isolation: supply parsed output without spawning a backend.
vi.mock("./cli-runner/execute.runtime.js", () => ({ executePreparedCliRun: execute }));
const dirs = useSessionStoreTempDirs(afterAll, "cli-history-owner-");

afterAll(clearRuntimeConfigSnapshot);

async function prepareHistoryRun(sessionId: string, runId: string) {
  setRuntimeConfigSnapshot({});
  const root = dirs.make();
  const target = {
    agentId: "main",
    sessionId,
    sessionKey: `agent:main:${sessionId}`,
    storePath: path.join(root, "agents/main/agent/openclaw-agent.sqlite"),
  };
  await upsertSessionEntry({
    ...target,
    entry: { sessionId, updatedAt: Date.now() },
  });
  const context = buildPreparedCliRunContext({
    sessionTarget: target,
    workspaceDir: root,
    runId,
  });
  Object.assign(context.params, {
    config: {},
    storePath: target.storePath,
    persistAssistantTranscript: true,
  });
  return { target, context };
}

it.each([true, false])(
  "keeps native tool snapshots hideable (streamed tool=%s)",
  async (streamed) => {
    const { target, context } = await prepareHistoryRun("late-tool", "late-tool-run");
    const replies = new Map<string, CliNativeReply>();
    const tools: string[] = [];
    const rejected: string[] = [];
    const parser = createClaudeParser({
      onNativeReply: (reply) => replies.set(reply.externalId, reply),
      onNativeReplyRejected: (id) => rejected.push(id),
      onToolUseStart: ({ toolCallId }) => tools.push(toolCallId),
    });
    const note = { type: "text", text: "Checking." };
    const tool = { type: "tool_use", id: "tool-T", name: "Read", input: {} };
    const snapshot = (uuid: string, content: unknown[], id = "message-1") => ({
      type: "assistant",
      uuid,
      message: { id, role: "assistant", stop_reason: null, content },
    });
    parser.push(
      joinJsonlFrames(
        { type: "system", subtype: "init", session_id: "native-late" },
        ...(streamed ? [snapshot("A", [note]), claudeBlockStart(tool, 1), claudeBlockStop(1)] : []),
        snapshot("B", [note, tool]),
        ...(streamed
          ? [
              {
                type: "user",
                uuid: "tool-result",
                message: {
                  role: "user",
                  content: [{ type: "tool_result", tool_use_id: "tool-T", content: "Read." }],
                },
              },
            ]
          : []),
        snapshot("final", [{ type: "text", text: "Done." }], "message-2"),
        { type: "result", subtype: "success", result: "Done." },
        "",
      ),
    );
    parser.finish();
    expect(parser.getErrorText()).toBeNull();
    const output = parser.getOutput();
    if (!output) {
      throw new Error("Expected completed parsed output");
    }
    expect(output.errorText).toBeUndefined();
    execute.mockImplementationOnce(async (_context, _session, options) => {
      for (const reply of replies.values()) {
        options?.onNativeReply?.(reply);
      }
      return output;
    });
    await runPreparedCliAgent(context);
    const history = await loadCliSessionHistoryMessages({ sessionTarget: target });
    expect(tools).toEqual(["tool-T"]);
    expect(rejected).toEqual([]);
    const ids = [...(streamed ? ["A"] : []), "B", "final"];
    expect(history).toHaveLength(ids.length);
    expect(history).toMatchObject(
      ids.map((externalId) => ({
        __openclaw: { cliSessionId: "native-late", externalId },
        content: [{ type: "text", text: externalId === "final" ? "Done." : note.text }],
      })),
    );
    expect(history.at(-1)).not.toHaveProperty("openclawStreamFallback");
    for (const row of history.slice(0, -1)) {
      expect(row).toMatchObject({
        openclawStreamFallback: { source: "segment", replacementText: note.text },
      });
      expect(projectSessionDisplayMessage(row, { view: "model-context" })).toEqual({
        role: "assistant",
        text: note.text,
      });
    }
    expect(
      projectChatDisplayMessages(history, { includeCommentaryFallbacks: true })
        .map(asOptionalRecord)
        .filter((row) => row && !row.openclawStreamFallback)
        .map((row) => projectSessionDisplayMessage(row, { view: "display" })),
    ).toEqual([{ role: "assistant", text: "Done." }]);
  },
);

it.each([
  { label: "streamed whole row", stopReason: null, mixed: false },
  { label: "terminal whole row", stopReason: "tool_use", mixed: false },
  { label: "terminal pre-tool group", stopReason: "tool_use", mixed: true },
  {
    label: "terminal whole row with unknown prior message ID",
    stopReason: "tool_use",
    mixed: false,
    unkeyedNote: true,
  },
  {
    label: "terminal whole row after unknown matching pre-tool group",
    stopReason: "tool_use",
    mixed: false,
    unkeyedPriorSuffix: true,
  },
  {
    label: "terminal pre-tool group after unknown matching pre-tool group",
    stopReason: "tool_use",
    mixed: true,
    unkeyedPriorSuffix: true,
  },
  {
    label: "unkeyed whole row after known matching pre-tool group",
    stopReason: "tool_use",
    mixed: false,
    knownPriorSuffix: true,
    unkeyedCurrent: true,
  },
])(
  "keeps stale notes hidden when a native-only tool snapshot is accepted ($label)",
  async ({
    stopReason,
    mixed,
    unkeyedNote = false,
    unkeyedPriorSuffix = false,
    knownPriorSuffix = false,
    unkeyedCurrent = false,
  }) => {
    const { target, context } = await prepareHistoryRun("current-native", "current-native-run");
    const replies: CliNativeReply[] = [];
    const tools: string[] = [];
    const rejected: string[] = [];
    const parser = createClaudeParser({
      onNativeReply: (reply) => replies.push(reply),
      onNativeReplyRejected: (id) => rejected.push(id),
      onToolUseStart: ({ toolCallId }) => tools.push(toolCallId),
    });
    const note = { type: "text", text: "Checking." };
    const matchingPriorSuffix = unkeyedPriorSuffix || knownPriorSuffix;
    const answer = {
      type: "text",
      text: matchingPriorSuffix ? "Tests pass." : "The answer is 42.",
    };
    const currentNote = { type: "text", text: "Looking." };
    const mixedNote = mixed || matchingPriorSuffix;
    const noteText = note.text + (mixedNote ? answer.text : "");
    const currentText = (mixed ? currentNote.text : "") + answer.text;
    const snapshot = (
      uuid: string,
      id: string | undefined,
      content: unknown[],
      reason = stopReason,
    ) => ({
      type: "assistant",
      uuid,
      message: { id, role: "assistant", stop_reason: reason, content },
    });
    const toolResult = (id: string) => ({
      type: "user",
      uuid: `${id}-result`,
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: id, content: "Read." }],
      },
    });
    parser.push(
      joinJsonlFrames(
        { type: "system", subtype: "init", session_id: "native-current" },
        ...(mixedNote
          ? [
              snapshot("note-A", unkeyedPriorSuffix ? undefined : "message-A", [
                note,
                { type: "tool_use", id: "read-first", name: "Read", input: {} },
                answer,
                { type: "tool_use", id: "after-first", name: "Read", input: {} },
              ]),
            ]
          : [
              snapshot(
                "note-A",
                unkeyedNote ? undefined : "message-A",
                [note],
                unkeyedNote ? null : stopReason,
              ),
              snapshot(
                "tool-A",
                unkeyedNote ? undefined : "message-A",
                [{ type: "tool_use", id: "read-first", name: "Read", input: {} }],
                unkeyedNote ? null : stopReason,
              ),
            ]),
        toolResult("read-first"),
        ...(mixedNote ? [toolResult("after-first")] : []),
        snapshot("answer-B", unkeyedCurrent ? undefined : "message-B", [
          ...(mixed
            ? [currentNote, { type: "tool_use", id: "before-next", name: "Read", input: {} }]
            : []),
          answer,
          { type: "tool_use", id: "read-next", name: "Read", input: {} },
        ]),
        ...(mixed ? [toolResult("before-next")] : []),
        toolResult("read-next"),
        { type: "result", subtype: "success", result: answer.text, openclaw_interim_result: true },
        snapshot("final", "message-final", [{ type: "text", text: "Done." }]),
        { type: "result", subtype: "success", result: "Done." },
        "",
      ),
    );
    parser.finish();
    expect(parser.getErrorText()).toBeNull();
    const output = parser.getOutput();
    expect(output).not.toBeNull();
    expect(output?.errorText).toBeUndefined();
    expect(tools).toEqual([
      "read-first",
      ...(mixedNote ? ["after-first"] : []),
      ...(mixed ? ["before-next"] : []),
      "read-next",
    ]);
    expect(rejected).toEqual([]);
    execute.mockImplementationOnce(async (_context, _session, options) => {
      for (const reply of replies) {
        options?.onNativeReply?.(reply);
      }
      return output;
    });
    await runPreparedCliAgent(context);
    const history = await loadCliSessionHistoryMessages({ sessionTarget: target });
    expect(history).toHaveLength(3);
    expect(history).toMatchObject(
      ["note-A", "answer-B", "final"].map((externalId, index) => ({
        __openclaw: { cliSessionId: "native-current", externalId },
        content: [{ type: "text", text: [noteText, currentText, "Done."][index] }],
      })),
    );
    expect(
      history.map((row) => projectSessionDisplayMessage(row, { view: "model-context" })?.text),
    ).toEqual([noteText, currentText, "Done."]);
    expect(
      projectChatDisplayMessages(history, { includeCommentaryFallbacks: true })
        .map(asOptionalRecord)
        .filter((row) => row && !row.openclawStreamFallback)
        .map((row) => projectSessionDisplayMessage(row, { view: "display" })?.text),
    ).toEqual([answer.text, "Done."]);
    expect(history[0]).toMatchObject({
      openclawStreamFallback: { source: "segment", replacementText: noteText },
    });
    for (const row of history.slice(1)) {
      expect(row).not.toHaveProperty("openclawStreamFallback");
    }
  },
);

it("keeps the observed native occurrence as the held answer", async () => {
  const { target, context } = await prepareHistoryRun("observed-native", "observed-native-run");
  const replies = new Map<string, CliNativeReply>();
  const parser = createClaudeParser({
    onNativeReply: (reply) => replies.set(reply.externalId, reply),
  });
  const answer = { type: "text", text: "Tests pass." };
  const note = { type: "text", text: "Checking lint." };
  const tool = (id: string) => ({ type: "tool_use", id, name: "Read", input: {} });
  const snapshot = (
    uuid: string,
    content: unknown[],
    stopReason: string | null = null,
    id = "M",
  ) => ({
    type: "assistant",
    uuid,
    message: { id, role: "assistant", stop_reason: stopReason, content },
  });
  const toolResult = (id: string) => ({
    type: "user",
    uuid: `${id}-result`,
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: id, content: "Read." }],
    },
  });
  parser.push(
    joinJsonlFrames(
      { type: "system", subtype: "init", session_id: "native-observed" },
      snapshot("A", [answer]),
      snapshot("B", [note]),
      snapshot("C", [answer, note, tool("first"), answer, tool("second")], "tool_use"),
      toolResult("first"),
      toolResult("second"),
      { type: "result", subtype: "success", result: answer.text, openclaw_interim_result: true },
      snapshot("F", [{ type: "text", text: "Done." }], null, "final-M"),
      { type: "result", subtype: "success", result: "Done." },
      "",
    ),
  );
  parser.finish();
  expect(parser.getErrorText()).toBeNull();
  const output = parser.getOutput();
  expect(output).not.toBeNull();
  expect(output?.errorText).toBeUndefined();
  execute.mockImplementationOnce(async (_context, _session, options) => {
    for (const reply of replies.values()) {
      options?.onNativeReply?.(reply);
    }
    return output;
  });
  await runPreparedCliAgent(context);
  const history = await loadCliSessionHistoryMessages({ sessionTarget: target });
  const texts = [answer.text, note.text, answer.text + note.text + answer.text, "Done."];
  expect(history).toHaveLength(4);
  expect(history).toMatchObject(
    ["A", "B", "C", "F"].map((externalId, index) => ({
      __openclaw: { cliSessionId: "native-observed", externalId },
      content: [{ type: "text", text: texts[index] }],
    })),
  );
  expect(
    history.map((row) => projectSessionDisplayMessage(row, { view: "model-context" })?.text),
  ).toEqual(texts);
  expect(
    projectChatDisplayMessages(history, { includeCommentaryFallbacks: true })
      .map(asOptionalRecord)
      .filter((row) => row && !row.openclawStreamFallback)
      .map((row) => projectSessionDisplayMessage(row, { view: "display" })?.text),
  ).toEqual([answer.text, "Done."]);
  for (const [index, text] of [answer.text, note.text].entries()) {
    expect(history[index]).toMatchObject({
      openclawStreamFallback: { source: "segment", replacementText: text },
    });
  }
  for (const row of history.slice(2)) {
    expect(row).not.toHaveProperty("openclawStreamFallback");
  }
  expect(replies.get("C")).toMatchObject({
    externalId: "C",
    commentary: false,
    answerStart: 25,
  });
  expect(projectSessionDisplayMessage(history[2], { view: "display" })?.text).toBe(answer.text);
});

it.each([
  { label: "identical streamed blocks", texts: ["ha", "ha"], streamed: true, answer: "haha" },
  {
    label: "native-only split",
    texts: ["Hello ", "world"],
    streamed: false,
    answer: "Hello world",
  },
  {
    label: "native-only split with unknown first message ID",
    texts: ["Hello ", "world"],
    streamed: false,
    answer: "Hello world",
    unkeyedFirst: true,
  },
  {
    label: "cumulative and native-only fragments",
    texts: ["Hello ", "Hello world", "!"],
    streamed: false,
    answer: "Hello world!",
  },
  {
    label: "outer whitespace",
    texts: [" Hello ", "world\n"],
    streamed: false,
    answer: "Hello world",
  },
])("keeps held native text blocks visible ($label)", async (params) => {
  const { texts, streamed, answer, unkeyedFirst = false } = params;
  const { target, context } = await prepareHistoryRun("same-blocks", "same-blocks-run");
  const replies = new Map<string, CliNativeReply>();
  const parser = createClaudeParser({
    onNativeReply: (reply) => replies.set(reply.externalId, reply),
  });
  parser.push(
    joinJsonlFrames(
      { type: "system", subtype: "init", session_id: "native-same-blocks" },
      claudeStreamEvent({ type: "message_start", message: { id: "held-message" } }),
      "",
    ),
  );
  for (const [index, text] of texts.entries()) {
    parser.push(
      joinJsonlFrames(
        ...(streamed
          ? [claudeBlockStart({ type: "text", text: "" }, index), claudeTextDelta(text, index)]
          : []),
        {
          type: "assistant",
          uuid: `part-${String.fromCharCode(65 + index)}`,
          message: {
            id: unkeyedFirst && index === 0 ? undefined : "held-message",
            role: "assistant",
            stop_reason: null,
            content: [{ type: "text", text }],
          },
        },
        ...(streamed ? [claudeBlockStop(index)] : []),
        "",
      ),
    );
  }
  const tool = { type: "tool_use", id: "tool-T", name: "Read", input: {} };
  parser.push(
    joinJsonlFrames(
      ...(streamed
        ? [claudeBlockStart(tool, texts.length), claudeBlockStop(texts.length)]
        : [
            {
              type: "assistant",
              uuid: "tool-snapshot",
              message: {
                id: "held-message",
                role: "assistant",
                stop_reason: null,
                content: [tool],
              },
            },
          ]),
      {
        type: "user",
        uuid: "tool-result",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "tool-T", content: "Read." }],
        },
      },
      { type: "result", subtype: "success", result: answer, openclaw_interim_result: true },
      {
        type: "assistant",
        uuid: "final",
        message: {
          id: "final-message",
          role: "assistant",
          stop_reason: null,
          content: [{ type: "text", text: "Done." }],
        },
      },
      { type: "result", subtype: "success", result: "Done." },
      "",
    ),
  );
  parser.finish();
  expect(parser.getErrorText()).toBeNull();
  const output = parser.getOutput();
  if (!output) {
    throw new Error("Expected completed parsed output");
  }
  expect(output.errorText).toBeUndefined();
  expect(output.textParts).toEqual([answer, "Done."]);
  execute.mockImplementationOnce(async (_context, _session, options) => {
    for (const reply of replies.values()) {
      options?.onNativeReply?.(reply);
    }
    return output;
  });
  const result = await runPreparedCliAgent(context);
  expect(result.payloads?.map((payload) => payload.text)).toEqual([answer, "Done."]);
  const history = await loadCliSessionHistoryMessages({ sessionTarget: target });
  expect(history).toHaveLength(texts.length + 1);
  expect(history).toMatchObject([
    ...texts.map((text, index) => ({
      __openclaw: { externalId: `part-${String.fromCharCode(65 + index)}` },
      content: [{ type: "text", text: text.trimEnd() }],
    })),
    { __openclaw: { externalId: "final" }, content: [{ type: "text", text: "Done." }] },
  ]);
  expect(history.at(-1)).not.toHaveProperty("openclawStreamFallback");
  for (const message of history.slice(0, -1)) {
    expect(message).not.toHaveProperty("openclawStreamFallback");
  }
});

it.each([true, false])("keeps silent Claude history (native final=%s)", async (nativeFinal) => {
  const { target, context } = await prepareHistoryRun("silent", "silent-run");
  context.params.messageChannel = "webchat";
  execute.mockImplementationOnce(async (_context, _session, options) => {
    if (!nativeFinal) {
      options?.onNativeReply?.({
        text: "Checking the manifest now.",
        cliSessionId: "native",
        externalId: "note-uuid",
        commentary: true,
        timestamp: 1,
      });
    }
    return {
      text: nativeFinal ? "NO_REPLY" : "Checking the manifest now.\n\nNO_REPLY",
      ...(nativeFinal ? {} : { rawFinalText: "NO_REPLY" }),
      sessionId: "native",
      resumeCheckpointId: nativeFinal ? "silent-uuid" : "note-uuid",
    };
  });
  const result = await runPreparedCliAgent(context);
  expect(result.meta.terminalReply).toEqual({ disposition: "silent" });
  expect(result.payloads).toBeUndefined();
  expect(await loadCliSessionHistoryMessages({ sessionTarget: target })).toMatchObject([
    {
      content: [{ type: "text", text: nativeFinal ? "NO_REPLY" : "Checking the manifest now." }],
      __openclaw: {
        importedFrom: "claude-cli",
        cliSessionId: "native",
        externalId: nativeFinal ? "silent-uuid" : "note-uuid",
      },
      ...(nativeFinal
        ? {}
        : {
            openclawStreamFallback: {
              source: "segment",
              itemId: "cli-assistant:silent-run",
            },
          }),
    },
  ]);
});

it.each(["current", "missing", "other run"] as const)(
  "publishes a receipt checkpoint only on its delivered row (mirror: %s)",
  async (mirror) => {
    const { target, context } = await prepareHistoryRun("source-reply", "source-run");
    context.params.messageChannel = "webchat";
    for (const key of mirror === "missing" ? ["progress-send"] : ["progress-send", "final-send"]) {
      await appendAssistantMessageToSessionTranscript({
        ...target,
        expectedSessionId: target.sessionId,
        runId: key === "final-send" && mirror === "other run" ? "earlier" : context.params.runId,
        idempotencyKey: key,
        text: "Ready.",
      });
    }
    const narration: CliNativeReply = {
      timestamp: 1,
      cliSessionId: "native",
      externalId: "send-uuid",
      text: "Sending the answer.",
    };
    execute.mockImplementationOnce(async (_context, _session, options) => {
      options?.onNativeReply?.(narration);
      return {
        text: "",
        sessionId: "native",
        resumeCheckpointId: "send-uuid",
        usage: { input: 10, output: 2 },
        ...createCliTurnInterruptRequest().sourceReplyEvidence(
          {
            mirrorKey: "final-send",
            nativeCheckpoint: { assistantId: "send-uuid", resultId: "receipt-uuid" },
          },
          "send-uuid",
        ),
        messagingToolSourceReplyPayloads: [
          {
            text: "Ready.",
            transcriptOwner: true,
            idempotencyKey: "final-send",
            sourceReplyFinal: true,
          },
        ],
      };
    });
    const result = await withEnvAsync({ CLAUDE_CONFIG_DIR: context.workspaceDir }, async () => {
      const dir = resolveClaudeCliProjectDirForWorkspace({ workspaceDir: context.workspaceDir });
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(
        path.join(dir, "native.jsonl"),
        [
          {
            type: "assistant",
            uuid: narration.externalId,
            message: {
              role: "assistant",
              content: [
                { type: "text", text: narration.text },
                {
                  type: "tool_use",
                  id: "send",
                  name: "message",
                  input: { action: "send", final: true },
                },
              ],
            },
          },
          {
            type: "user",
            uuid: "receipt-uuid",
            parentUuid: narration.externalId,
            message: {
              role: "user",
              content: [{ type: "tool_result", tool_use_id: "send", content: "Sent." }],
            },
          },
        ]
          .map((row) => JSON.stringify(row))
          .join("\n") + "\n",
      );
      return runPreparedCliAgent(context);
    });
    const binding = result.meta.agentMeta?.cliSessionBinding;
    if (!binding) {
      throw new Error("Expected a resumable native session");
    }
    const expectedId = mirror === "current" ? "receipt-uuid" : "send-uuid";
    expect(binding.resumeCheckpointId).toBe(expectedId);
    const entries = (
      await SessionManager.openBoundedAsync(target, { maxBytes: 64_000, maxEvents: 16 })
    ).getBranch();
    const accounting = entries.filter(
      (entry) =>
        entry.type === "message" &&
        "idempotencyKey" in entry.message &&
        entry.message.idempotencyKey === "cli-usage:source-run",
    );
    expect(accounting).toMatchObject([
      { message: { content: [], display: false, usage: { totalTokens: 12 } } },
    ]);
    expect(accounting[0]).not.toHaveProperty("message.__openclaw.externalId");
    const next = resolveCliTranscriptResumeStart({
      entries,
      binding: { ...binding, forkNextResume: true },
      windowStart: 0,
    });
    expect(entries[(next ?? 0) - 1]).toMatchObject({
      type: "message",
      message: {
        ...(mirror === "current"
          ? { idempotencyKey: "final-send" }
          : { content: [{ text: narration.text }] }),
        __openclaw: {
          runId: "source-run",
          importedFrom: "claude-cli",
          cliSessionId: "native",
          externalId: expectedId,
        },
      },
    });
    const progress = entries.find(
      (e) =>
        e.type === "message" &&
        "idempotencyKey" in e.message &&
        e.message.idempotencyKey === "progress-send",
    );
    expect(progress).not.toHaveProperty("message.__openclaw.externalId");
  },
);

it.each([
  { transformed: false, finalInterim: false, stopped: false, cumulative: false },
  { transformed: true, finalInterim: false, stopped: false, cumulative: false },
  { transformed: false, finalInterim: true, stopped: false, cumulative: false },
  { transformed: false, finalInterim: false, stopped: true, cumulative: false },
  { transformed: false, finalInterim: false, stopped: false, cumulative: true },
])(
  "retains held answers and deduplicates the final interim result in canonical history (%j)",
  async ({ transformed, finalInterim, stopped, cumulative }) => {
    const { target, context } = await prepareHistoryRun("held-answer", "held-answer-run");
    const replies: CliNativeReply[] = [];
    const parser = createClaudeParser({ onNativeReply: (reply) => replies.push(reply) });
    for (const [index, text] of ["PARENT_COMPLETE", "CHILD_COMPLETE"].entries()) {
      parser.push(
        joinJsonlFrames(
          { type: "system", subtype: "init", session_id: "native-held" },
          ...(cumulative && index === 0
            ? [
                {
                  type: "assistant",
                  uuid: "answer-prefix",
                  message: {
                    id: "message-0",
                    role: "assistant",
                    stop_reason: null,
                    content: [{ type: "text", text: "PARENT_" }],
                  },
                },
              ]
            : []),
          {
            type: "assistant",
            uuid: "answer-" + index,
            message: {
              id: `message-${index}`,
              role: "assistant",
              stop_reason: null,
              content: [{ type: "text", text }],
            },
          },
          ...(index === 0 && !stopped
            ? [
                {
                  type: "stream_event",
                  event: {
                    type: "content_block_start",
                    index: 1,
                    content_block: { type: "tool_use", id: "lookup", name: "Read", input: {} },
                  },
                },
                { type: "stream_event", event: { type: "content_block_stop", index: 1 } },
              ]
            : []),
          {
            type: "result",
            subtype: "success",
            result: index === 0 && stopped ? "" : text,
            ...(index === 0 && stopped ? { terminal_reason: "hook_stopped" } : {}),
            session_id: "native-held",
            ...(index === 0 || finalInterim ? { openclaw_interim_result: true } : {}),
          },
          "",
        ),
      );
    }
    parser.finish();
    expect(parser.getOutput()).toMatchObject({
      textParts: ["PARENT_COMPLETE", "CHILD_COMPLETE"],
      rawFinalText: "CHILD_COMPLETE",
      resumeCheckpointId: "answer-1",
    });
    const replacements = [{ from: "COMPLETE", to: "DONE" }];
    const output = parser.getOutput();
    if (!output) {
      throw new Error("Expected completed CLI output");
    }
    execute.mockImplementation(async (_context, _session, options) => {
      for (const reply of replies) {
        options?.onNativeReply?.(
          transformed ? { ...reply, text: reply.text.replace("COMPLETE", "DONE") } : reply,
        );
      }
      return transformed ? transformCliResultText(output, replacements) : output;
    });
    if (transformed) {
      context.backendResolved.textTransforms = { output: replacements };
    }
    const result = await runPreparedCliAgent(context);
    const texts = transformed
      ? ["PARENT_DONE", "CHILD_DONE"]
      : ["PARENT_COMPLETE", "CHILD_COMPLETE"];
    expect(result.payloads?.map((payload) => payload.text)).toEqual(texts);
    const history = await loadCliSessionHistoryMessages({ sessionTarget: target });
    const storedTexts = cumulative ? ["PARENT_", ...texts] : texts;
    const storedIds = cumulative
      ? ["answer-prefix", "answer-0", "answer-1"]
      : ["answer-0", "answer-1"];
    expect(history).toHaveLength(storedTexts.length);
    for (const [i, text] of storedTexts.entries()) {
      expect(history[i]).not.toHaveProperty("openclawStreamFallback");
      expect(history[i]).toMatchObject({
        content: [{ type: "text", text }],
        __openclaw: {
          importedFrom: "claude-cli",
          cliSessionId: "native-held",
          externalId: storedIds[i],
        },
      });
    }
    const index = new MemoryCliSessionHistoryIndex();
    index.appendLocal(history.map((message, i) => ({ message, seq: i + 1 })));
    for (const [i, text] of ["PARENT_COMPLETE", "CHILD_COMPLETE"].entries()) {
      index.appendImported({
        role: "assistant",
        content: [{ type: "text", text }],
        timestamp: Date.now() - 10_000 + i,
        __openclaw: {
          importedFrom: "claude-cli",
          cliSessionId: "native-held",
          externalId: `answer-${i}`,
        },
      });
    }
    index.finish();
    expect(index.count).toBe(storedTexts.length);
    expect(index.rows(0, storedTexts.length).map((row) => row.local_seq)).toEqual(
      cumulative ? [1, 2, 3] : [1, 2],
    );
    index.close();
  },
);

it.each<[boolean, boolean?, boolean?, boolean?]>([
  [false],
  [true],
  [false, true],
  [false, true, true],
  [false, true, true, true],
  [false, false, false, true],
])(
  "keeps a mixed native answer (separate tool snapshot=%s, late tool snapshot=%s, missing answer snapshot=%s, blank pre-tool group=%s)",
  async (
    separateToolSnapshot,
    lateToolSnapshot = false,
    missingAnswerSnapshot = false,
    blankPreToolGroup = false,
  ) => {
    const { target, context } = await prepareHistoryRun("mixed-held", "mixed-held-run");
    const replies: CliNativeReply[] = [];
    const tools: string[] = [];
    const rejected: string[] = [];
    const parser = createClaudeParser({
      onNativeReply: (reply) => replies.push(reply),
      onNativeReplyRejected: (id) => rejected.push(id),
      onToolUseStart: ({ toolCallId }) => tools.push(toolCallId),
    });
    const note = { type: "text", text: "Checking." };
    const tool = { type: "tool_use", id: "read", name: "Read", input: {} };
    const answer = { type: "text", text: "The answer is 42." };
    const afterAnswerTool = { type: "tool_use", id: "after-answer", name: "Read", input: {} };
    const blank = { type: "text", text: " \n" };
    const afterBlankTool = { type: "tool_use", id: "after-blank", name: "Read", input: {} };
    const snapshot = (uuid: string, content: unknown[], id = "parent") => ({
      type: "assistant",
      uuid,
      message: { id, role: "assistant", stop_reason: null, content },
    });
    parser.push(
      joinJsonlFrames(
        { type: "system", subtype: "init", session_id: "native-mixed" },
        snapshot("note", [note]),
        ...(separateToolSnapshot ? [snapshot("tool", [note, tool])] : []),
        ...(missingAnswerSnapshot
          ? [
              claudeBlockStart(tool, 1),
              claudeBlockStop(1),
              claudeBlockStart({ type: "text", text: "" }, 2),
              claudeTextDelta(answer.text, 2),
              claudeBlockStop(2),
            ]
          : [snapshot("answer", [note, tool, answer])]),
        {
          type: "stream_event",
          event: {
            type: "content_block_start",
            index: 3,
            content_block: afterAnswerTool,
          },
        },
        { type: "stream_event", event: { type: "content_block_stop", index: 3 } },
        ...(blankPreToolGroup
          ? [
              claudeBlockStart({ type: "text", text: "" }, 4),
              claudeTextDelta(blank.text, 4),
              claudeBlockStop(4),
              claudeBlockStart(afterBlankTool, 5),
              claudeBlockStop(5),
            ]
          : []),
        ...(lateToolSnapshot
          ? [
              snapshot("late", [
                note,
                tool,
                answer,
                afterAnswerTool,
                ...(blankPreToolGroup ? [blank, afterBlankTool] : []),
              ]),
            ]
          : []),
        { type: "result", subtype: "success", result: answer.text, openclaw_interim_result: true },
        snapshot("final", [{ type: "text", text: "Done." }], "child"),
        { type: "result", subtype: "success", result: "Done." },
        "",
      ),
    );
    parser.finish();
    expect(parser.getErrorText()).toBeNull();
    const output = parser.getOutput();
    expect(output).not.toBeNull();
    expect(output?.errorText).toBeUndefined();
    if (missingAnswerSnapshot && !blankPreToolGroup) {
      expect(output?.textParts).toEqual([`${note.text}\n\n${answer.text}`, "Done."]);
    }
    expect(tools).toEqual(["read", "after-answer", ...(blankPreToolGroup ? ["after-blank"] : [])]);
    expect(rejected).toEqual([]);
    execute.mockImplementationOnce(async (_context, _session, options) => {
      for (const reply of replies) {
        options?.onNativeReply?.(reply);
      }
      return parser.getOutput();
    });
    await runPreparedCliAgent(context);
    const history = await loadCliSessionHistoryMessages({ sessionTarget: target });
    const noteCount = separateToolSnapshot ? 2 : 1;
    const duplicateSnapshot = lateToolSnapshot && !missingAnswerSnapshot;
    const ids = [
      "note",
      ...(separateToolSnapshot ? ["tool"] : []),
      ...(missingAnswerSnapshot ? [] : ["answer"]),
      ...(lateToolSnapshot ? ["late"] : []),
      "final",
    ];
    expect(history).toHaveLength(ids.length);
    expect(history).toMatchObject(
      ids.map((externalId) => ({ __openclaw: { cliSessionId: "native-mixed", externalId } })),
    );
    expect(history.slice(0, noteCount)).toMatchObject([
      { __openclaw: { externalId: "note" }, openclawStreamFallback: { source: "segment" } },
      ...(separateToolSnapshot
        ? [{ __openclaw: { externalId: "tool" }, openclawStreamFallback: { source: "segment" } }]
        : []),
    ]);
    expect(history[noteCount]).toMatchObject({
      __openclaw: { externalId: missingAnswerSnapshot ? "late" : "answer" },
      content: [{ text: note.text + answer.text }],
    });
    expect(
      projectChatDisplayMessages(history, { includeCommentaryFallbacks: true })
        .map(asOptionalRecord)
        .filter((row) => row && !row.openclawStreamFallback)
        .map((row) => projectSessionDisplayMessage(row, { view: "display" })?.text),
    ).toEqual([answer.text, "Done."]);
    expect(history[noteCount]).not.toHaveProperty("openclawStreamFallback");
    if (duplicateSnapshot) {
      expect(history[noteCount + 1]).toMatchObject({
        __openclaw: { externalId: "late" },
        content: [{ text: note.text + answer.text }],
        openclawStreamFallback: { source: "segment" },
      });
      expect(
        projectSessionDisplayMessage(history[noteCount + 1], { view: "model-context" }),
      ).toEqual({ role: "assistant", text: note.text + answer.text });
    }
    const finalIndex = noteCount + 1 + (duplicateSnapshot ? 1 : 0);
    expect(history[finalIndex]).toMatchObject({ content: [{ text: "Done." }] });
    expect(history[finalIndex]).not.toHaveProperty("openclawStreamFallback");
    const canonicalAnswer = structuredClone(history[noteCount]);
    expect(projectSessionDisplayMessage(history[noteCount], { view: "model-context" })).toEqual({
      role: "assistant",
      text: "Checking.The answer is 42.",
    });
    expect(projectSessionDisplayMessage(history[noteCount], { view: "display" })).toEqual({
      role: "assistant",
      text: "The answer is 42.",
    });
    const display = projectChatDisplayMessages([history[noteCount]], {
      includeCommentaryFallbacks: true,
    });
    expect(display).toHaveLength(2);
    expect(display[0]).toMatchObject({
      content: [{ text: note.text }],
      openclawStreamFallback: { source: "segment" },
    });
    expect(display[1]).toMatchObject({ content: [{ text: answer.text }] });
    expect(projectChatDisplayMessages([history[noteCount]])).toMatchObject([
      { content: [{ text: answer.text }] },
    ]);
    expect(history[noteCount]).toEqual(canonicalAnswer);
  },
);

it.each(["removed-prefix", "display", "phase", "media", "blocked"] as const)(
  "keeps mixed native hook output (%s)",
  async (mode) => {
    const { target, context } = await prepareHistoryRun("mixed-hook", "mixed-hook-run");
    const text = "Checking.The answer is 42.";
    const image = { type: "image", data: "aW1hZ2U=", mimeType: "image/png" };
    const display = [{ type: "text", text: "Hook-owned display" }];
    using hook = vi.spyOn(hookRunnerGlobal, "getGlobalHookRunner");
    hook.mockReturnValue(
      createHookRunnerWithRegistry([
        {
          hookName: "before_message_write",
          handler: (event: unknown) => {
            const message = asOptionalRecord(asOptionalRecord(event)?.message);
            if (!message) {
              throw new Error("Expected hook message");
            }
            if (mode === "blocked") {
              return { block: true };
            }
            if (mode === "removed-prefix") {
              return {
                message: { ...message, content: [{ type: "text", text: "The answer is 42." }] },
              };
            }
            if (mode === "display") {
              return { message: { ...message, openclawDisplayContent: display } };
            }
            if (mode === "phase") {
              return { message: { ...message, phase: "final_answer" } };
            }
            return { message: { ...message, content: [{ type: "text", text }, image] } };
          },
        },
      ]).runner,
    );
    await persistCliAssistantTranscript({
      runParams: context.params,
      text,
      answerStart: "Checking.".length,
      nativeIdentity: { cliSessionId: "native-mixed", externalId: "answer" },
      interim: true,
      modelId: context.modelId,
      stopReason: "stop",
    });
    const history = await loadCliSessionHistoryMessages({ sessionTarget: target });
    if (mode === "blocked") {
      expect(history).toEqual([]);
      return;
    }
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      __openclaw: { cliSessionId: "native-mixed", externalId: "answer" },
      content: [
        { type: "text", text: mode === "removed-prefix" ? "The answer is 42." : text },
        ...(mode === "media" ? [image] : []),
      ],
    });
    if (mode === "removed-prefix") {
      expect(JSON.stringify(history)).not.toContain("Checking.");
    } else if (mode === "display") {
      expect(history[0]).toHaveProperty("openclawDisplayContent", display);
    } else if (mode === "phase") {
      expect(history[0]).not.toHaveProperty("openclawDisplayContent");
    } else {
      expect(history[0]).toHaveProperty("openclawDisplayContent", [
        expect.objectContaining({ text: "Checking." }),
        expect.objectContaining({ text: "The answer is 42." }),
        image,
      ]);
    }
  },
);

it.each(["aborted_tools", "aborted_streaming"])(
  "keeps native %s partial text out of hideable commentary",
  async (terminalReason) => {
    const { target, context } = await prepareHistoryRun("native-abort", "native-abort-run");
    const replies = new Map<string, CliNativeReply>();
    const parser = createClaudeParser({
      onNativeReply: (reply) => replies.set(reply.externalId, reply),
    });
    const notes = ["Checking the first file.", "Checking the second file."];
    parser.push(
      joinJsonlFrames({ type: "system", subtype: "init", session_id: "native-abort" }, ""),
    );
    for (const [index, text] of notes.entries()) {
      parser.push(
        joinJsonlFrames(
          {
            type: "assistant",
            uuid: `note-${index}`,
            message: {
              id: `message-${index}`,
              stop_reason: null,
              content: [{ type: "text", text }],
            },
          },
          {
            type: "assistant",
            uuid: `tool-${index}`,
            message: {
              id: `message-${index}`,
              stop_reason: null,
              content: [{ type: "tool_use", id: `read-${index}`, name: "Read", input: {} }],
            },
          },
          "",
        ),
      );
    }
    const tail = terminalReason === "aborted_streaming" ? "The answer starts here." : undefined;
    if (tail) {
      parser.push(
        joinJsonlFrames(
          {
            type: "stream_event",
            event: { type: "message_start", message: { id: "partial-answer" } },
          },
          {
            type: "stream_event",
            event: {
              type: "content_block_delta",
              index: 0,
              delta: { type: "text_delta", text: tail },
            },
          },
          "",
        ),
      );
    }
    parser.push(
      joinJsonlFrames(
        { type: "result", subtype: "success", result: "", terminal_reason: terminalReason },
        "",
      ),
    );
    parser.finish();
    execute.mockImplementationOnce(async (_context, _session, options) => {
      for (const reply of replies.values()) {
        options?.onNativeReply?.(reply);
      }
      return parser.getOutput();
    });
    await runPreparedCliAgent(context);
    const history = await loadCliSessionHistoryMessages({ sessionTarget: target });
    expect(history).toMatchObject(
      [...notes, ...(tail ? [tail] : [])].map((text) => ({ content: [{ type: "text", text }] })),
    );
    for (const message of history) {
      expect(message).not.toHaveProperty("openclawStreamFallback");
    }
  },
);

it.each([
  { transformed: false, interrupted: false, yielded: false, emptyFinal: false },
  { transformed: true, interrupted: false, yielded: false, emptyFinal: false },
  { transformed: false, interrupted: true, yielded: false, emptyFinal: false },
  { transformed: false, interrupted: false, yielded: true, emptyFinal: false },
  { transformed: false, interrupted: true, yielded: false, emptyFinal: true },
])("settles Claude history safely: %j", async (testCase) => {
  const { transformed, interrupted, yielded, emptyFinal } = testCase;
  const { target, context } = await prepareHistoryRun("ownership", "owner-run");
  const replacements = [{ from: "Done", to: "Finished" }];
  const parsed: CliOutput = {
    text: "Checking now\nChecking inputs\nDone",
    rawFinalText: emptyFinal ? "" : "Done",
    sessionId: "native-session",
    resumeCheckpointId: "final-uuid",
    ...(interrupted ? { terminalInterruption: { reason: "aborted" } } : {}),
    ...(yielded ? { yielded: true } : {}),
  };
  execute.mockResolvedValue(transformed ? transformCliResultText(parsed, replacements) : parsed);
  if (transformed) {
    context.backendResolved.textTransforms = { output: replacements };
  }
  await runPreparedCliAgent(context);
  const local = (await loadTranscriptEvents(target)).flatMap((event) =>
    typeof event === "object" && event !== null && "message" in event ? [event.message] : [],
  );
  expect(local).toHaveLength(1);
  if (interrupted || yielded) {
    expect(local[0]).toMatchObject({
      content: [{ type: "text", text: "Checking now\nChecking inputs\nDone" }],
    });
    expect(local[0]).not.toHaveProperty("__openclaw.externalId");
    return;
  }
  expect(local[0]).toMatchObject({
    content: [{ type: "text", text: transformed ? "Finished" : "Done" }],
    __openclaw: {
      importedFrom: "claude-cli",
      cliSessionId: "native-session",
      externalId: "final-uuid",
    },
  });
  const index = new MemoryCliSessionHistoryIndex();
  index.appendLocal(local.map((message, i) => ({ message, seq: i + 1 })));
  const startedAt = Date.now() - 10_000;
  for (const [offset, uuid, text] of [
    [0, "progress-uuid", "Checking now"],
    [1, "second-progress-uuid", "Checking inputs"],
    [2, "final-uuid", "Done"],
  ] as const) {
    index.appendImported({
      role: "assistant",
      content: [{ type: "text", text }],
      timestamp: startedAt + offset * 1000,
      __openclaw: {
        importedFrom: "claude-cli",
        cliSessionId: "native-session",
        externalId: uuid,
      },
    });
  }
  index.finish();
  expect(index.count).toBe(3);
  expect(index.rows(0, 3).map((row) => row.local_seq)).toEqual([null, null, 1]);
  index.close();
});
