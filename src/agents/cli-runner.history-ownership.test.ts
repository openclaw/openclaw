import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import { composeTranscriptDisplay } from "../chat/transcript-display-position.js";
import {
  setRuntimeConfigSnapshot,
  clearRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import { resolveCliTranscriptResumeStart } from "../config/sessions/cli-session-binding.js";
import { loadTranscriptEvents } from "../config/sessions/session-accessor.js";
import { appendAssistantMessageToSessionTranscript } from "../config/sessions/transcript.js";
import { MemoryCliSessionHistoryIndex } from "../gateway/cli-session-history-index-memory.js";
import { readSessionMessagesAsync } from "../gateway/session-transcript-readers.js";
import { upsertSessionEntry } from "../plugin-sdk/session-store-runtime.js";
import { createUserTurnTranscriptRecorder } from "../sessions/user-turn-transcript.js";
import { extractTextFromChatContent } from "../shared/chat-content.js";
import { withEnvAsync } from "../test-utils/env.js";
import { useSessionStoreTempDirs } from "../test-utils/session-state-cleanup.js";
import type { CliNativeReply, CliOutput } from "./cli-output-contracts.js";
import { transformCliResultText } from "./cli-output-results.js";
import { createClaudeParser, joinJsonlFrames } from "./cli-output.test-helpers.js";
import { runPreparedCliAgent } from "./cli-runner.js";
import { buildPreparedCliRunContext } from "./cli-runner.test-helpers.js";
import { createSteeredCliMessageInjection } from "./cli-runner/execute-plugin.steered-transcript.js";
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

it.each(["private", "scheduled", "public"])(
  "keeps native transcript ownership for a %s reply",
  async (mode) => {
    const { target, context } = await prepareHistoryRun("native-visibility", "visibility-run");
    if (mode === "private") {
      context.params.privateCompletion = true;
    } else if (mode === "scheduled") {
      context.params.inputProvenance = { kind: "internal_system", sourceTool: "cron_execution" };
    }
    execute.mockImplementationOnce(async (_context, _session, options) => {
      const parser = createClaudeParser({ onNativeReply: options.onNativeReply });
      const block = (uuid: string, text: string) => ({
        type: "assistant",
        session_id: "native",
        uuid,
        message: {
          role: "assistant",
          id: "response",
          content: [{ type: "text", text }],
          stop_reason: null,
        },
      });
      parser.push(
        joinJsonlFrames(block("prefix", "Status: "), block("answer", "Ready."), {
          type: "result",
          subtype: "success",
          result: "Status: Ready.",
          session_id: "native",
        }),
      );
      parser.finish();
      return parser.getOutput();
    });
    await runPreparedCliAgent(context);
    const messages = (await loadTranscriptEvents(target)).flatMap((event) =>
      typeof event === "object" && event !== null && "message" in event ? [event.message] : [],
    );
    if (mode === "public") {
      expect(messages).toMatchObject([{ __openclaw: { externalId: "answer" } }]);
      expect(messages[0]).not.toHaveProperty("display", false);
    } else {
      expect(messages).toMatchObject([
        { display: false, __openclaw: { externalId: "prefix" } },
        { display: false, __openclaw: { externalId: "answer" } },
      ]);
    }
  },
);

it("anchors a silent Claude final without delivering its text", async () => {
  const { target, context } = await prepareHistoryRun("silent", "silent-run");
  context.params.messageChannel = "webchat";
  execute.mockResolvedValue({
    text: "NO_REPLY",
    sessionId: "native",
    resumeCheckpointId: "silent-uuid",
  });
  const result = await runPreparedCliAgent(context);
  expect(result.meta.terminalReply).toEqual({ disposition: "silent" });
  expect(result.payloads).toBeUndefined();
  expect(await loadCliSessionHistoryMessages({ sessionTarget: target })).toMatchObject([
    {
      content: [{ type: "text", text: "NO_REPLY" }],
      __openclaw: { importedFrom: "claude-cli", cliSessionId: "native", externalId: "silent-uuid" },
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
  { transformed: false, finalInterim: false },
  { transformed: true, finalInterim: false },
  { transformed: false, finalInterim: true },
])(
  "retains held answers and deduplicates the final interim result in canonical history (%j)",
  async ({ transformed, finalInterim }) => {
    const { target, context } = await prepareHistoryRun("held-answer", "held-answer-run");
    const replies: CliNativeReply[] = [];
    const parser = createClaudeParser({ onNativeReply: (reply) => replies.push(reply) });
    for (const [index, text] of ["PARENT_COMPLETE", "CHILD_COMPLETE"].entries()) {
      parser.push(
        joinJsonlFrames(
          { type: "system", subtype: "init", session_id: "native-held" },
          {
            type: "assistant",
            uuid: "answer-" + index,
            message: { role: "assistant", content: [{ type: "text", text }] },
          },
          {
            type: "result",
            subtype: "success",
            result: text,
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
    expect(history).toHaveLength(2);
    for (const [i, text] of texts.entries()) {
      expect(history[i]).toMatchObject({
        content: [{ type: "text", text }],
        __openclaw: {
          importedFrom: "claude-cli",
          cliSessionId: "native-held",
          externalId: `answer-${i}`,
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
    expect(index.count).toBe(2);
    expect(index.rows(0, 2).map((row) => row.local_seq)).toEqual([1, 2]);
    index.close();
  },
);

it.each([
  { transformed: false, interrupted: false, yielded: false },
  { transformed: true, interrupted: false, yielded: false },
  { transformed: false, interrupted: true, yielded: false },
  { transformed: false, interrupted: false, yielded: true },
])("settles Claude history safely: %j", async ({ transformed, interrupted, yielded }) => {
  const { target, context } = await prepareHistoryRun("ownership", "owner-run");
  const replacements = [{ from: "Done", to: "Finished" }];
  const parsed: CliOutput = {
    text: "Checking now\nChecking inputs\nDone",
    rawFinalText: "Done",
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

it.each<{ end: string; steers: string[]; output: Partial<CliOutput>; shown: string[] }>([
  {
    end: "answered",
    steers: ["Also check outputs"],
    output: { rawFinalText: "Done", resumeCheckpointId: "done" },
    shown: ["Note 1a", "Note 1b", "Also check outputs", "Note 2", "Done"],
  },
  {
    end: "steered twice",
    steers: ["Also check outputs", "And logs"],
    output: { rawFinalText: "Done", resumeCheckpointId: "done" },
    shown: ["Note 1a", "Note 1b", "Also check outputs", "Note 2", "And logs", "Note 3", "Done"],
  },
  {
    end: "steered after a blocked message",
    steers: ["Blocked", "And logs"],
    output: { rawFinalText: "Done", resumeCheckpointId: "done" },
    shown: ["Note 1a", "Note 1b", "Note 2", "And logs", "Note 3", "Done"],
  },
  {
    end: "stopped",
    steers: ["Also check outputs"],
    output: { terminalInterruption: { reason: "aborted" } },
    shown: ["Note 1a", "Note 1b", "Also check outputs", "Note 2"],
  },
  {
    end: "stopped before the next reply",
    steers: ["Also check outputs"],
    output: { terminalInterruption: { reason: "aborted" } },
    shown: ["Note 1a", "Note 1b", "Also check outputs"],
  },
])(
  "shows Claude replies around the messages sent while it worked: $end",
  async ({ steers, output, shown }) => {
    const { target, context } = await prepareHistoryRun("steered", "steered-run");
    execute.mockImplementationOnce(async (_context, _session, options) => {
      const reply = (text: string) =>
        options.onNativeReply({
          text,
          cliSessionId: "native",
          externalId: text.toLowerCase(),
          timestamp: Date.now(),
        });
      const injection = createSteeredCliMessageInjection({
        getInjection: () => ({
          isAvailable: () => true,
          queueMessage: async (text, withCurrent, inputOptions) => {
            await withCurrent(() => {});
            inputOptions?.onInputRead?.();
            return { cliSessionId: "native", externalId: text };
          },
        }),
        signal: new AbortController().signal,
        context,
        onInputRead: options.onSteeredInputRead,
      });
      reply("Note 1a");
      reply("Note 1b");
      for (const [index, text] of steers.entries()) {
        const userTurnTranscriptRecorder = createUserTurnTranscriptRecorder({
          input: { text },
          target: () => ({ ...target, sessionEntry: undefined }),
        });
        if (text === "Blocked") {
          userTurnTranscriptRecorder.markBlocked();
        }
        await injection.queueMessage(text, { userTurnTranscriptRecorder }, () => {}, "run");
        if (shown.includes(`Note ${index + 2}`)) {
          reply(`Note ${index + 2}`);
        }
      }
      if (output.rawFinalText) {
        reply(output.rawFinalText);
      }
      return { text: shown.join("\n"), sessionId: "native", ...output };
    });
    await runPreparedCliAgent(context);
    const messages = await readSessionMessagesAsync(target, {
      mode: "full",
      reason: "check the order shown",
    });
    for (let cut = 0; cut < messages.length; cut += 1) {
      const pages = [messages.slice(0, cut), messages.slice(cut)];
      expect(
        composeTranscriptDisplay(pages.flatMap((page) => composeTranscriptDisplay(page))).map(
          (message) => extractTextFromChatContent((message as { content: unknown }).content),
        ),
      ).toEqual(shown);
    }
  },
);
