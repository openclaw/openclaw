import fs from "node:fs/promises";
import path from "node:path";
import * as privateTempWorkspace from "@openclaw/fs-safe/temp";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { createDeferred, withinTest } from "../../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { appendAssistantMessageToSessionTranscript } from "../../config/sessions/transcript.js";
import * as claudeHistory from "../../gateway/cli-session-history.claude.js";
import * as loopback from "../../gateway/mcp-http.loopback-runtime.js";
import * as nodeRuntime from "../../gateway/node-agent-cli-runtime.js";
import { upsertSessionEntry } from "../../plugin-sdk/session-store-runtime.js";
import { readVisibleSessionTranscriptMessageEntries } from "../../plugin-sdk/session-transcript-runtime.js";
import * as hooks from "../../plugins/hook-runner-global.js";
import type { PluginHookBeforeMessageWriteEvent as WriteEvent } from "../../plugins/hook-types.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import { createProcessAdapterEvents } from "../../process/supervisor/adapters/process-events.js";
import * as processSupervisor from "../../process/supervisor/index.js";
import { createProcessSupervisor } from "../../process/supervisor/supervisor.js";
import { onInternalSessionTranscriptUpdate } from "../../sessions/transcript-events.js";
import { createSqliteTranscriptTarget } from "../../sessions/user-turn-transcript.test-support.js";
import { extractAssistantTranscriptSourceText } from "../../shared/chat-message-content.js";
import { restoreTimersAndMocks } from "../../test-utils/mock-cleanup.js";
import * as execApprovalRequests from "../bash-tools.exec-approval-request.js";
import {
  claudeBlockStart,
  claudeMessageStart,
  claudeMessageStop,
  claudeTextDelta as delta,
  createClaudeBackend,
  joinJsonlFrames,
} from "../cli-output.test-helpers.js";
import { runPreparedCliAgent } from "../cli-runner.js";
import {
  resolveClaudeCliProjectDirForWorkspace,
  resolveClaudeCliProjectsDir,
} from "../command/claude-cli-project-dir.js";
import { createEnteredGate } from "../entered-gate.test-support.js";
import * as failoverErrors from "../failover-error.js";
import { CLI_PARTIAL_OUTPUT_REJECTED_ERROR_CODE } from "../failover/error.js";
import {
  createAgentRunDirectAbortError,
  createAgentRunRestartAbortError,
  createAgentRunSupersededAbortError,
  isErrorFromAgentRunStop,
} from "../run-termination.js";
import { buildContext } from "./execute-events.tool-result-args.test-support.js";
import { executePreparedCliRun as executePreparedCliRunImpl } from "./execute.js";
import { wrapPreparedCliRunWithTestAdmission } from "./execute.test-support.js";
import * as cliHelpers from "./helpers.js";
import { buildCliSupervisorScopeKey } from "./reliability.js";
import type { PreparedCliRunContext } from "./types.js";

const executePreparedCliRun = wrapPreparedCliRunWithTestAdmission(executePreparedCliRunImpl);
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

vi.mock("@openclaw/fs-safe/temp", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openclaw/fs-safe/temp")>()),
}));

type ChildAdapterFactory =
  typeof import("../../process/supervisor/adapters/child.js").createChildAdapter;
type ChildAdapter = Awaited<ReturnType<ChildAdapterFactory>>["adapter"];

const { createChildAdapterMock } = vi.hoisted(() => ({
  createChildAdapterMock:
    vi.fn<(...args: Parameters<ChildAdapterFactory>) => Promise<ChildAdapter>>(),
}));

vi.mock("../../process/supervisor/adapters/child.js", () => ({
  createChildAdapter: async (...args: Parameters<ChildAdapterFactory>) => ({
    adapter: await createChildAdapterMock(...args),
    ready: Promise.resolve(),
  }),
}));

type TestAdapter = ChildAdapter & {
  emitStdout: (chunk: string) => void;
  emitStderr: (chunk: string) => void;
  settle: (code: number | null, signal?: NodeJS.Signals | null) => void;
};

function createTestAdapter(): TestAdapter {
  const exit = createDeferred<{ code: number | null; signal: NodeJS.Signals | null }>();
  const events = createProcessAdapterEvents();
  let settled = false;
  const settle: TestAdapter["settle"] = (code, signal = null) => {
    if (settled) {
      return;
    }
    settled = true;
    events.emitExit(code, signal);
    exit.resolve({ code, signal });
  };
  const onStdout = vi.fn<ChildAdapter["onStdout"]>();
  const onStderr = vi.fn<ChildAdapter["onStderr"]>();
  return {
    pid: 1234,
    supportsRawOutput: false,
    onExit: events.onExit,
    onError: events.onError,
    onStdout,
    onStderr,
    wait: async () => await exit.promise,
    kill: vi.fn((signal?: NodeJS.Signals) => {
      settle(null, signal ?? "SIGTERM");
    }),
    dispose: vi.fn(() => events.clear()),
    emitStdout: (chunk) => onStdout.mock.lastCall?.[0](chunk),
    emitStderr: (chunk) => onStderr.mock.lastCall?.[0](chunk),
    settle,
  };
}

function createRunContext(runId = "cli-run"): PreparedCliRunContext {
  const context = buildContext(runId);
  Object.assign(context.preparedBackend.backend, {
    command: "agent-cli",
    resumeArgs: ["--resume", "{sessionId}"],
    output: "text",
  });
  Object.assign(context.params, {
    sessionFile: "/tmp/openclaw-cli-cancellation-test.jsonl",
    prompt: "hello",
    provider: "test-cli",
    model: "test-model",
    timeoutMs: 60_000,
  });
  context.backendResolved.id = "test-cli";
  context.modelId = context.normalizedModel = "test-model";
  return context;
}

type PluginTarget = Extract<PreparedCliRunContext["executionTarget"], { kind: "plugin" }>;

function configurePlugin(
  context: PreparedCliRunContext,
  execute: PluginTarget["execute"],
  command = "/bin/sh",
) {
  Object.assign(context.preparedBackend.backend, {
    command,
    output: "jsonl",
    jsonlDialect: "claude-stream-json",
  });
  context.executionTarget = { kind: "plugin", execute };
}

function assistantEvent(text: string) {
  return {
    type: "assistant",
    message: { role: "assistant", stop_reason: null, content: [{ type: "text", text }] },
  };
}

function expiringAuthority(context: PreparedCliRunContext) {
  let current = true;
  context.params.assertCurrent = () => {
    if (!current) {
      throw new Error("Completion authority expired");
    }
  };
  return () => {
    current = false;
  };
}

function startFencedProcess(
  supervisor: ReturnType<typeof createProcessSupervisor>,
  context: PreparedCliRunContext,
) {
  const scopeKey = buildCliSupervisorScopeKey({
    backend: context.preparedBackend.backend,
    backendId: context.backendResolved.id,
    cliSessionId: "resume-1",
  });
  if (!scopeKey) {
    throw new Error("Expected the resumed CLI supervisor scope");
  }
  const startup = createDeferred<ChildAdapter>();
  const adapter = createTestAdapter();
  createChildAdapterMock.mockReturnValueOnce(startup.promise);
  const first = supervisor.spawn({
    runId: "existing-run",
    scopeKey,
    mode: "child",
    argv: ["agent-cli"],
  });
  return { startup, adapter, first };
}

describe("CLI execution cancellation", () => {
  let supervisor: ReturnType<typeof createProcessSupervisor>;
  let context: PreparedCliRunContext;
  let controller: AbortController;
  let spawn: MockInstance<typeof supervisor.spawn>;
  let cancel: MockInstance<typeof supervisor.cancel>;

  beforeEach(() => {
    createChildAdapterMock.mockReset();
    supervisor = createProcessSupervisor();
    vi.spyOn(processSupervisor, "getProcessSupervisor").mockImplementation(() => supervisor);
    spawn = vi.spyOn(supervisor, "spawn");
    cancel = vi.spyOn(supervisor, "cancel");
    context = createRunContext();
    controller = new AbortController();
    context.params.abortSignal = controller.signal;
  });

  afterEach(restoreTimersAndMocks);

  const native = (uuid: string, block: object, id = "response") => ({
    type: "assistant",
    session_id: "session",
    uuid,
    message: { id, role: "assistant", stop_reason: null, content: [block] },
  });
  const note = native("note", { type: "text", text: "Checking" });
  const finalResult = { type: "result", subtype: "success", result: "Done." };
  const interim = { type: "result", result: "First.", openclaw_interim_result: true };
  const fence = "```xml\n<invoke>\n```";
  const readTool = native("read", { type: "tool_use", id: "call", name: "Read", input: {} });
  const pause = native("pause", {
    type: "tool_use",
    id: "pause",
    name: "mcp__openclaw__sessions_yield",
    input: {},
  });
  const send = native("send", {
    type: "tool_use",
    id: "send",
    name: "mcp__openclaw__message",
    input: { action: "send", message: "Progress.", final: false },
  });
  async function interrupt(
    frames: readonly Record<string, unknown>[],
    transport = "plugin",
    reason: unknown = createAgentRunRestartAbortError(),
    provider = "claude-cli",
    assertCurrent = () => controller.signal.throwIfAborted(),
  ) {
    const dir = tempDirs.make("cli-restart-");
    const { sessionId } = context.params;
    const target = createSqliteTranscriptTarget({ dir, sessionId });
    const readRows = () => readVisibleSessionTranscriptMessageEntries(target);
    await upsertSessionEntry({ ...target, entry: { sessionId, updatedAt: 1 } });
    Object.assign(context.params, target, {
      sessionTarget: target,
      provider,
      persistAssistantTranscript: true,
      assertCurrent,
    });
    context.workspaceDir = dir;
    context.backendResolved.id = provider;
    Object.assign(context.preparedBackend.backend, createClaudeBackend(process.execPath));
    const chunk = joinJsonlFrames(...frames, "");
    const adapter = createTestAdapter();
    const saved = createDeferred();
    const unsubscribe = onInternalSessionTranscriptUpdate(({ target: t }) => {
      if (t?.storePath === target.storePath) {
        saved.resolve();
      }
    });
    const boundary =
      frames.includes(readTool) && (frames.includes(note) || frames.includes(opening));
    const awaitBoundary = async () => {
      if (boundary) {
        await saved.promise;
      }
    };
    if (transport === "node") {
      context.executionTarget = { kind: "node", placement: { nodeId: "node-a" } };
      vi.spyOn(nodeRuntime, "invokeNodeClaudeCliRun").mockImplementation(async ({ onProgress }) => {
        onProgress(chunk);
        await awaitBoundary();
        controller.abort(reason);
        return { ok: false, error: { code: "ABORTED", message: "cancelled" } };
      });
    } else if (transport === "process") {
      createChildAdapterMock.mockResolvedValueOnce(adapter);
    } else {
      context.mcpDeliveryCapture =
        frames.includes(send) || frames.includes(pause) ? true : undefined;
      const execute: PluginTarget["execute"] = async function* (request) {
        for (const frame of frames) {
          yield frame;
          if ((frame === readTool && boundary) || frame === extension) {
            await saved.promise;
          }
          if (frame === pause) {
            await saved.promise;
            request.registerTurnInterrupt?.({ interrupt: vi.fn() });
            const key = request.env.OPENCLAW_MCP_CLI_CAPTURE_KEY;
            const handle = loopback.markMcpLoopbackRequestStarted(key);
            try {
              const yieldContext = loopback.resolveMcpLoopbackYieldContext(handle);
              if (!yieldContext) {
                throw new Error("Missing yield capture");
              }
              await yieldContext.onYield("pause");
            } finally {
              loopback.markMcpLoopbackRequestFinished(handle);
            }
          }
          if (frame === send) {
            await saved.promise;
            expect(await readRows()).toHaveLength(1);
            const delivery = await appendAssistantMessageToSessionTranscript({
              ...target,
              expectedSessionId: sessionId,
              runId: context.params.runId,
              idempotencyKey: "progress",
              text: "Progress.",
            });
            expect(delivery.ok).toBe(true);
            const messageCall = {
              toolName: "message",
              args: { action: "send", message: "Progress.", final: false },
            };
            const handle = loopback.markMcpLoopbackRequestStarted(
              request.env.OPENCLAW_MCP_CLI_CAPTURE_KEY,
            );
            const call = loopback.markMcpLoopbackToolCallStarted({
              requestCaptureHandle: handle,
              ...messageCall,
            });
            if (!call) {
              throw new Error("Missing delivery capture");
            }
            const sent = {
              content: [{ type: "text", text: "sent" }],
              details: {
                deliveryStatus: "sent",
                sourceReplySink: "internal-ui",
                sourceReply: { text: "Progress." },
                messageDelivery: {
                  status: "settled",
                  sourceReplyDelivered: true,
                  partialDelivery: false,
                  createdThreadIds: [],
                },
              },
            };
            loopback.recordMcpLoopbackToolCallResult({
              captureHandle: call,
              ...messageCall,
              result: sent,
              outcome: "completed",
            });
            loopback.markMcpLoopbackToolCallFinished(call);
            loopback.markMcpLoopbackRequestFinished(handle);
            const result = { type: "tool_result", tool_use_id: "send", content: sent.content };
            yield { type: "user", message: { role: "user", content: [result] } };
          }
        }
        if (transport === "settled") {
          request.abortSignal?.addEventListener("abort", () => controller.abort(reason), {
            once: true,
          });
          return;
        }
        controller.abort(reason);
        throw new Error("Interrupted fixture");
      };
      configurePlugin(context, execute, process.execPath);
    }
    const run = wrapPreparedCliRunWithTestAdmission(runPreparedCliAgent)(context);
    const rejected =
      frames.includes(send) || frames.includes(finalResult)
        ? expect(run).rejects.toBe(reason)
        : expect(run).rejects.toBeDefined();
    if (transport === "process") {
      await vi.waitFor(() => expect(adapter.onStdout).toHaveBeenCalled());
      adapter.emitStdout(chunk);
      await awaitBoundary();
      controller.abort(reason);
    }
    await rejected.finally(unsubscribe);
    expect(controller.signal.reason).toBe(reason);
    return (await readRows()).map(({ message }) => message);
  }
  const secondFrame = claudeMessageStart("second");
  const opening = native("opening", { type: "text", text: fence.split("\n")[0] });
  const extension = { ...interim, result: "Checking the file." };
  const short = delta("Checking the file.");
  const raw = delta("Looking.\n<invoke>");
  const progress = native("progress", { type: "text", text: "Progress." });
  const tail = [secondFrame, delta("Working.")];
  const answer = native("answer", { type: "text", text: "Done." }, "second");
  const hidden = native("hidden", { type: "text", text: "Draft: discard" });
  const ne = native("ne", { type: "text", text: "Ne" }, "second");
  const directStop = createAgentRunDirectAbortError("user-stop");
  const timeout = new DOMException("deadline", "TimeoutError");
  it.each(["plugin", "process", "node"])(
    "saves only the unrecorded restart tail through %s",
    async (via) => {
      const rows = await interrupt([note, readTool, ...tail], via);
      expect(rows).toMatchObject([
        { content: [{ text: "Checking" }], stopReason: "stop", __openclaw: { externalId: "note" } },
        { content: [{ text: "Working." }], stopReason: "aborted" },
      ]);
      expect(rows[1]).not.toHaveProperty("__openclaw.externalId");
    },
  );
  it.each(["tool", "interim"])(
    "keeps streamed commentary out of the interrupted answer after a saved reply: %s",
    async (boundary) => {
      context.params.emitCommentaryText = true;
      const rows = await interrupt([
        note,
        boundary === "tool" ? readTool : extension,
        claudeMessageStart("narration"),
        delta("Looking."),
        claudeBlockStart({ type: "tool_use", id: "second-read", name: "Read", input: {} }, 1),
        ...tail,
      ]);
      expect(rows).toMatchObject([
        { content: [{ text: "Checking" }], stopReason: "stop" },
        { content: [{ text: "Working." }], stopReason: "aborted" },
      ]);
    },
  );
  it.each([
    ["plain", [delta(" Looking. ")]],
    ["tagged", [delta("<think>hidden</think>Looking.")]],
    ["split tags", [delta("<thi"), delta("nk>hidden</think>"), delta("Looking.")]],
    [
      "new text block",
      [
        delta("<think>hidden</think>"),
        claudeBlockStart({ type: "text", text: "" }, 1),
        delta("Looking."),
      ],
    ],
  ] as const)("retains both answer fragments around %s commentary", async (_, commentary) => {
    context.params.emitCommentaryText = true;
    const rows = await interrupt([
      note,
      readTool,
      claudeMessageStart("earlier"),
      delta("Earlier. "),
      claudeMessageStop(),
      claudeMessageStart("narration"),
      ...commentary,
      claudeBlockStart({ type: "tool_use", id: "second-read", name: "Read", input: {} }, 1),
      ...tail,
    ]);
    expect(rows.map(extractAssistantTranscriptSourceText)).toEqual([
      "Checking",
      "Earlier. Working.",
    ]);
  });
  it("keeps commentary out after a result resets the raw pending buffer", async () => {
    context.params.emitCommentaryText = true;
    const rows = await interrupt([
      note,
      readTool,
      claudeMessageStart("earlier"),
      delta("Earlier. "),
      claudeMessageStop(),
      claudeMessageStart("reasoning"),
      delta("<think>hidden</think>"),
      { type: "result", result: "Acknowledged.", openclaw_interim_result: true },
      claudeMessageStart("narration"),
      delta("Looking."),
      claudeBlockStart({ type: "tool_use", id: "second-read", name: "Read", input: {} }, 1),
      ...tail,
    ]);
    expect(rows.map(extractAssistantTranscriptSourceText)).toEqual(["Checking", "Working."]);
  });
  it("keeps only the unrecorded suffix of a native answer with commentary enabled", async () => {
    context.params.emitCommentaryText = true;
    const suffix = " More.";
    const rows = await interrupt([
      note,
      readTool,
      secondFrame,
      delta("Done."),
      answer,
      delta(suffix),
    ]);
    expect(rows.map(extractAssistantTranscriptSourceText)).toEqual(["Checking", "Done.", suffix]);
  });
  it.each(["process", "node", "plugin"])(
    "keeps an accepted result when restart cancels the active %s transport",
    async (transport) => {
      const rows = await interrupt([note, finalResult], transport);
      expect(rows.map(extractAssistantTranscriptSourceText)).toEqual(["Checking", "Done."]);
      expect(rows[1]).toMatchObject({ stopReason: "stop" });
      expect(rows[1]).not.toHaveProperty("__openclaw.externalId");
    },
  );
  it.each(["Done. <think>example</think>", "Done.\n<invoke example>"])(
    "keeps accepted result text unchanged on restart: %s",
    async (result) => {
      const rows = await interrupt([{ ...finalResult, result }], "process");
      expect(rows.map(extractAssistantTranscriptSourceText)).toEqual([result]);
    },
  );
  it.each(["aborted_streaming", "hook_stopped"])(
    "keeps the unfinished tail when %s precedes restart",
    async (terminal_reason) => {
      const stopped = { ...finalResult, result: "", terminal_reason, stop_reason: "tool_use" };
      const rows = await interrupt([note, readTool, ...tail, stopped], "process");
      expect(rows).toMatchObject([
        { content: [{ text: "Checking" }], stopReason: "stop" },
        { content: [{ text: "Working." }], stopReason: "aborted" },
      ]);
    },
  );
  it("stores a result extending the last native record once on restart", async () => {
    const rows = await interrupt(
      [note, { ...finalResult, result: "Checking the file." }],
      "process",
    );
    expect(rows.map(extractAssistantTranscriptSourceText)).toEqual(["Checking the file."]);
  });
  it.each(["aborted_streaming", "hook_stopped"])(
    "keeps a %s reply interrupted when the transport exits before restart",
    async (terminal_reason) => {
      const stopped = { ...finalResult, result: "", terminal_reason, stop_reason: "tool_use" };
      const rows = await interrupt([note, readTool, ...tail, stopped], "settled");
      expect(rows).toMatchObject([
        { content: [{ text: "Checking" }], stopReason: "stop" },
        { content: [{ text: "Working." }], stopReason: "aborted" },
      ]);
      expect(rows[1]).not.toHaveProperty("__openclaw.externalId");
    },
  );
  it("applies the unfinished text checks to a stopped reply after a clean exit", async () => {
    const stopped = { ...finalResult, result: "", terminal_reason: "hook_stopped" };
    const rows = await interrupt(
      [note, readTool, secondFrame, delta("Working.\n<invoke>"), stopped],
      "settled",
    );
    expect(rows.map(extractAssistantTranscriptSourceText)).toEqual(["Checking"]);
  });
  it.each(["settled", "process"])(
    "writes a result that echoes a saved note once on restart: %s",
    async (via) => {
      const rows = await interrupt([note, readTool, { ...finalResult, result: "Checking" }], via);
      expect(rows.map(extractAssistantTranscriptSourceText)).toEqual(["Checking"]);
      expect(rows[0]).toMatchObject({ __openclaw: { externalId: "note" } });
    },
  );
  it.each(["settled", "process"])(
    "keeps a rendered result that native records cover only in raw form: %s",
    async (via) => {
      context.backendResolved.textTransforms = { output: [{ from: "Ticket: ", to: "Case " }] };
      const rows = await interrupt(
        [
          delta("Ticket: "),
          native("label", { type: "text", text: "Ticket: " }),
          delta("42"),
          native("value", { type: "text", text: "42" }),
          { ...finalResult, result: "Ticket: 42" },
        ],
        via,
      );
      expect(rows.map(extractAssistantTranscriptSourceText)).toEqual(["Ticket:", "Case 42"]);
    },
  );
  it("keeps a stopped reply separate from a later unfinished message", async () => {
    const stopped = { ...finalResult, result: "", terminal_reason: "hook_stopped" };
    const rows = await interrupt([
      note,
      readTool,
      ...tail,
      stopped,
      claudeMessageStart("third"),
      delta("More"),
    ]);
    expect(rows.map(extractAssistantTranscriptSourceText)).toEqual(["Checking", "Working."]);
    expect(rows[1]).toMatchObject({ stopReason: "aborted" });
  });
  const stopHook = { ...finalResult, result: "", terminal_reason: "hook_stopped" };
  const thirdStart = claudeMessageStart("third");
  const recorded = [
    thirdStart,
    delta("More"),
    native("more", { type: "text", text: "More" }, "third"),
  ];
  const fourthTail = [claudeMessageStart("fourth"), delta("Tail")];
  const kept = ["Checking", "More", "Working."];
  it.each([
    ["keeps it after a newer native record", [...tail, stopHook, ...recorded], kept],
    ["keeps it after a fourth message", [...tail, stopHook, ...recorded, ...fourthTail], kept],
    [
      "keeps it after more text in the recorded message",
      [...tail, stopHook, ...recorded, delta(" and more")],
      kept,
    ],
    [
      "keeps the later reply after a second stop",
      [...tail, stopHook, thirdStart, delta("More"), stopHook],
      ["Checking", "More"],
    ],
    [
      "keeps a later unfinished message when the stop had no text",
      [stopHook, ...recorded, ...fourthTail],
      ["Checking", "More", "Tail"],
    ],
  ])("stopped reply: %s", async (_name, frames, texts) => {
    const rows = await interrupt([note, readTool, ...frames]);
    expect(rows.map(extractAssistantTranscriptSourceText)).toEqual(texts);
    expect(rows.at(-1)).toMatchObject({ stopReason: "aborted" });
    expect(rows.at(-1)).not.toHaveProperty("__openclaw.externalId");
  });
  it.each([
    ["a newer native record", recorded, "plugin"],
    ["a fourth message", [...recorded, ...fourthTail], "plugin"],
    ["a fourth message on the process path", [...recorded, ...fourthTail], "process"],
    ["a newer native record and a clean exit", recorded, "settled"],
  ])("keeps a stopped reply after a tool call and %s", async (_name, later, via) => {
    const rows = await interrupt([readTool, ...tail, stopHook, ...later], via);
    expect(rows.map(extractAssistantTranscriptSourceText)).toEqual(["More", "Working."]);
    expect(rows.at(-1)).toMatchObject({ stopReason: "aborted" });
    expect(rows.at(-1)).not.toHaveProperty("__openclaw.externalId");
  });
  const asked = { type: "user", uuid: "asked", message: { role: "user", content: "hello" } };
  const late = native("late", { type: "text", text: "Working. Done." }, "second");
  const same = native("same", { type: "text", text: "Working. Done." });
  const pending = [note, readTool, ...tail];
  const lateFile = [asked, note, readTool, late];
  const nextTool = native(
    "next",
    { type: "tool_use", id: "next", name: "Read", input: {} },
    "second",
  );
  const both = ["Checking", "Working."];
  it.each([
    ["skips a tail Claude recorded late", "plugin", pending, lateFile, true, ["Checking"]],
    ["skips it on the process path", "process", pending, lateFile, true, ["Checking"]],
    [
      "skips it when a tool call follows",
      "plugin",
      pending,
      [...lateFile, nextTool],
      true,
      ["Checking"],
    ],
    ["keeps a tail Claude did not record", "plugin", pending, [asked, note, readTool], true, both],
    [
      "keeps it after a record the stream delivered",
      "plugin",
      [same, readTool, ...tail],
      [asked, same],
      true,
      ["Working. Done.", "Working."],
    ],
    [
      "keeps it when the record is from an earlier turn",
      "plugin",
      pending,
      [late, asked],
      true,
      both,
    ],
    ["keeps it when the session is not bound yet", "plugin", pending, lateFile, false, both],
  ] as const)("restart %s", async (_name, via, frames, file, bound, texts) => {
    const project = path.join(resolveClaudeCliProjectsDir(), "restart-tail");
    await fs.mkdir(project, { recursive: true });
    await fs.writeFile(path.join(project, "session.jsonl"), joinJsonlFrames(...file, ""));
    if (bound) {
      context.reusableCliSession = { mode: "reuse", sessionId: "session" };
    }
    try {
      const rows = await interrupt(frames, via);
      expect(rows.map(extractAssistantTranscriptSourceText)).toEqual(texts);
    } finally {
      await fs.rm(project, { recursive: true });
    }
  });
  it("retains both records when restart follows a clean plugin result", async () => {
    const rows = await interrupt([note, finalResult], "settled");
    expect(rows[1]).toMatchObject({ stopReason: "stop" });
    expect(rows.map(extractAssistantTranscriptSourceText)).toEqual(["Checking", "Done."]);
    expect(rows[1]).not.toHaveProperty("__openclaw.externalId");
  });
  it("guards a process restart even when the current-owner assertion returns", async () => {
    const current = vi.fn();
    const rows = await interrupt(
      [note, delta("<think>private")],
      "process",
      undefined,
      undefined,
      current,
    );
    expect(current).toHaveBeenCalled();
    expect(rows).toMatchObject([{ content: [{ text: "Checking" }] }]);
  });
  it.each(["process", "node"])(
    "preserves the native reply on an alternate %s backend",
    async (via) => {
      expect(await interrupt([note], via, undefined, "alternate-cli")).toMatchObject([
        {
          content: [{ text: "Checking" }],
          stopReason: "aborted",
          __openclaw: { externalId: "note" },
        },
      ]);
    },
  );
  it.each([
    ["interim extension", [note, extension, delta("Next")], ["Checking", "Next"]],
    [
      "short record then native answer",
      [short, note, secondFrame, delta("Done."), answer],
      ["Checking", "Done."],
    ],
    ["recorded opening", [delta(fence), opening], ["```xml"]],
    [
      "rejected markup then native answer",
      [raw, readTool, secondFrame, delta("Done."), answer],
      ["Done."],
    ],
    ["later native prefix", [note, extension, secondFrame, delta("Next"), ne], ["Checking", "Ne"]],
    ["rejected markup without a native answer", [raw, readTool, secondFrame, delta("Done.")], []],
    ["read after opening", [delta(fence), opening, readTool], ["```xml"]],
  ] as const)("matches ordinary interrupted history: %s", async (_, frames, texts) => {
    expect((await interrupt(frames)).map(extractAssistantTranscriptSourceText)).toEqual(texts);
  });
  it.each([
    ["late text after yield", [note, pause, secondFrame, delta("Partial")], ["Checking"]],
    ["initial open reasoning", [delta("<think>private")], []],
    ["open reasoning after a record", [note, delta("<think>private")], ["Checking"]],
    ["raw protocol after an interim result", [note, extension, delta("<invoke>")], ["Checking"]],
    ["a fenced tool example", [delta(fence)], [fence]],
    ["delivered progress", [note, progress, send, ...tail], ["Checking", "Progress.", "Working."]],
  ] as const)("respects visible history on restart: %s", async (_, frames, texts) => {
    expect((await interrupt(frames)).map(extractAssistantTranscriptSourceText)).toEqual(texts);
  });
  const blockedResult = { type: "result", result: "Draft: discard" };
  const repeatedResult = { type: "result", result: "Checking" };
  const originals = [delta("Checking"), note, delta("Draft: discard"), hidden];
  const aggregate = [...originals, { type: "result", result: "CheckingDraft: discard" }];
  const blocked = ["Checking", "Draft: discard"];
  const distinct = ["Checking", "Done."];
  const single = ["Checking"];
  it.for([
    ["plugin", "interrupted", originals, blocked, single],
    ["settled", "aggregate", aggregate, blocked, single],
    ["settled", "distinct result", [delta("Checking"), note, finalResult], distinct, distinct],
    ["settled", "blocked result", [delta("Checking"), note, blockedResult], blocked, single],
    ["settled", "repeated result", [delta("Checking"), note, repeatedResult], single, single],
    ["process", "distinct result", [note, finalResult], distinct, distinct],
    ["process", "blocked result", [note, blockedResult], blocked, single],
    ["process", "repeated result", [note, repeatedResult], single, single],
    ["process", "aggregate", aggregate, blocked, single],
    ["process", "interim", [note, interim], single, single],
  ] as const)(
    "passes original records through the write hook on restart: %s %s",
    async ([transport, , frames, expected, stored], { onTestFinished }) => {
      const seen: string[] = [];
      const registry = createEmptyPluginRegistry();
      const handler = ({ message }: WriteEvent) => {
        const text = extractAssistantTranscriptSourceText(message) ?? "";
        seen.push(text);
        return { block: text.startsWith("Draft:") };
      };
      registry.typedHooks.push({
        pluginId: "test",
        source: "test",
        hookName: "before_message_write",
        handler,
      });
      hooks.initializeGlobalHookRunner(registry);
      onTestFinished(hooks.resetGlobalHookRunner);
      const rows = await interrupt(frames, transport);
      expect.soft(seen).toEqual(expected);
      expect(rows.map(extractAssistantTranscriptSourceText)).toEqual(stored);
      if (stored.length > 1) {
        expect(rows[1]).not.toHaveProperty("__openclaw.externalId");
      }
    },
  );
  it.each([
    ["plugin", directStop],
    ["process", directStop],
    ["plugin", timeout],
    ["process", timeout],
    ["plugin", createAgentRunSupersededAbortError()],
  ] as const)("does not save a restart tail on %s %s", async (via, reason) => {
    expect(await interrupt([delta("Working.")], via, reason)).toEqual([]);
  });

  it.each([true, false])(
    "marks only rejected protocol on interruption (protocol=%s)",
    async (protocol) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const stop = createAgentRunDirectAbortError("user-stop");
      context.backendResolved.parseJsonlEvent = (line) => {
        if (JSON.parse(line).type === "parser-failure") {
          controller.abort(stop);
          throw new Error("Unrelated parser failure");
        }
        return null;
      };
      configurePlugin(
        context,
        async function* () {
          yield assistantEvent(protocol ? '<invoke name="Read">' : "Ordinary partial prose");
          if (!protocol) {
            yield { type: "parser-failure" };
          }
          controller.abort(stop);
          throw new Error("Interrupted fixture");
        },
        process.execPath,
      );

      await expect(executePreparedCliRun(context)).rejects.toMatchObject(
        protocol
          ? { code: CLI_PARTIAL_OUTPUT_REJECTED_ERROR_CODE }
          : { name: "AbortError", message: "CLI run aborted", cause: stop },
      );
    },
  );

  async function expectStoppedToolSession(
    bind: boolean,
    toolFrames: (sessionId: string, transcript: string) => AsyncIterable<Record<string, unknown>>,
  ) {
    const workspaceDir = tempDirs.make("openclaw-stopped-tool-");
    const configDir = path.join(workspaceDir, "claude");
    const nativeProject = resolveClaudeCliProjectDirForWorkspace({ workspaceDir, configDir });
    await fs.mkdir(nativeProject, { recursive: true });
    let sessionId: string | undefined;
    const stop = createAgentRunDirectAbortError("user-stop");
    const persist = vi.fn();
    context = buildContext("stopped-after-tool");
    context.workspaceDir = workspaceDir;
    context.params.abortSignal = controller.signal;
    context.params.assertCurrent = () => controller.signal.throwIfAborted();
    context.params.persistStoppedFirstCliSession = persist;
    context.params.cliSessionBinding = { sessionId: "invalidated-session" };
    context.reusableCliSession = { mode: "invalidate", invalidatedReason: "prompt-tools" };
    context.preparedBackend.env = { CLAUDE_CONFIG_DIR: configDir };
    configurePlugin(
      context,
      async function* (request) {
        sessionId = request.sessionId;
        if (!sessionId) {
          throw new Error("Expected a new Claude session");
        }
        yield { type: "system", subtype: "init", session_id: sessionId };
        yield* toolFrames(sessionId, path.join(nativeProject, sessionId + ".jsonl"));
        controller.abort(stop);
      },
      process.execPath,
    );
    const failure = await wrapPreparedCliRunWithTestAdmission(runPreparedCliAgent)(context).catch(
      (error: unknown) => error,
    );
    expect(isErrorFromAgentRunStop(failure, controller.signal)).toBe(true);
    if (bind) {
      expect(persist).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId }), {
        replacesInvalidatedSessionId: "invalidated-session",
      });
    } else {
      expect(persist).not.toHaveBeenCalled();
    }
  }

  it.each([
    { saved: "matched result", bind: true },
    { saved: "call outside the transcript tail", bind: true },
    { saved: "only a tool call", bind: false },
    { saved: "another call's result", bind: false },
    { saved: "a sidechain result", bind: false },
    { saved: "another tool still running", bind: false },
    { saved: "another session's result", bind: false },
  ])(
    "stops a Claude replacement turn after a tool result with $saved on disk",
    async ({ saved, bind }) => {
      const tool = {
        type: "assistant",
        uuid: "assistant-record",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: "read-1", name: "Read", input: {} }],
        },
      };
      const result = {
        type: "user",
        uuid: "tool-result-record",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "read-1", content: "done" }],
        },
      };
      await expectStoppedToolSession(bind, async function* (sessionId, transcript) {
        yield { ...tool, session_id: sessionId };
        const savedResult = {
          ...result,
          sessionId: saved === "another session's result" ? "other-session" : sessionId,
          isSidechain: saved === "a sidechain result",
          message:
            saved === "another call's result"
              ? {
                  role: "user",
                  content: [
                    {
                      type: "tool_result",
                      id: "read-1",
                      tool_use_id: "other-call",
                      content: "done",
                    },
                  ],
                }
              : result.message,
        };
        const rows = [
          { ...tool, sessionId },
          ...(saved === "call outside the transcript tail"
            ? [{ type: "progress", data: "x".repeat(1024 * 1024) }]
            : []),
          ...(saved === "only a tool call" ? [] : [savedResult]),
        ];
        await fs.writeFile(transcript, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
        yield { ...result, session_id: sessionId };
        if (saved === "another tool still running") {
          const running = {
            ...tool,
            uuid: "next-assistant-record",
            message: {
              role: "assistant",
              content: [{ type: "tool_use", id: "read-2", name: "Read", input: {} }],
            },
          };
          await fs.appendFile(transcript, JSON.stringify({ ...running, sessionId }) + "\n");
          yield { ...running, session_id: sessionId };
        }
      });
    },
  );

  describe("assistant tool results in stopped Claude sessions", () => {
    const search = { type: "server_tool_use", id: "search", name: "web_search", input: {} };
    const result = { type: "web_search_tool_result", tool_use_id: search.id, content: [] };
    const mcp = { type: "mcp_tool_use", id: "mcp", name: "echo", input: {} };
    const mcpResult = { type: "mcp_tool_result", tool_use_id: mcp.id, content: [] };
    const row = (uuid: string, content: unknown[], role = "assistant") => ({
      type: role,
      uuid,
      message: { id: "provider-message", role, content },
    });
    const together = row("combined", [search, result]);
    const split = [row("mcp-call", [mcp]), row("mcp-result", [mcpResult])];
    const splitSearch = [row("search-call", [search]), row("search-result", [result])];
    const read = [
      row("read-call", [{ type: "tool_use", id: "read", name: "Read", input: {} }]),
      row("read-result", [{ type: "tool_result", tool_use_id: "read", content: "done" }], "user"),
    ];
    const previews = [
      { type: "content_block_start", index: 0, content_block: search },
      { type: "content_block_stop", index: 0 },
      { type: "content_block_start", index: 1, content_block: result },
    ].map((event) => ({ type: "stream_event", event }));
    const searchA = { type: "server_tool_use", id: "search-a", name: "web_search", input: {} };
    const resultA = { type: "web_search_tool_result", tool_use_id: searchA.id, content: [] };
    const searchB = { type: "server_tool_use", id: "search-b", name: "web_search", input: {} };
    const resultB = { type: "web_search_tool_result", tool_use_id: searchB.id, content: [] };
    const splitHostedRows = [
      row("search-a-call", [searchA]),
      row("search-b-result", [searchB, resultB]),
    ];
    const splitHostedPreview = [
      { type: "content_block_start", index: 0, content_block: searchA },
      { type: "content_block_stop", index: 0 },
      { type: "content_block_start", index: 1, content_block: resultA },
    ].map((event) => ({ type: "stream_event", event }));

    it.each(["read error", "incomplete visit"])(
      "does not bind after a matched Read when the final scan fails: %s",
      async (failure) => {
        const scan = vi.spyOn(claudeHistory, "visitClaudeCliProjectEntries");
        if (failure === "read error") {
          scan.mockRejectedValueOnce(new Error("Transcript read failed"));
        } else {
          scan.mockResolvedValueOnce(false);
        }
        await expectStoppedToolSession(false, async function* (sessionId, transcript) {
          for (const record of read) {
            await fs.appendFile(transcript, JSON.stringify({ ...record, sessionId }) + "\n");
            yield { ...record, session_id: sessionId };
          }
        });
        expect(scan).toHaveBeenCalledExactlyOnceWith(
          expect.any(String),
          undefined,
          expect.any(Function),
          expect.any(Number),
        );
      },
    );

    it.each([
      { name: "same-row server search", frames: [together], disk: [together], bind: true },
      {
        name: "streamed search then snapshot",
        frames: [...previews, together],
        disk: [together],
        bind: true,
      },
      { name: "split server search", frames: splitSearch, disk: splitSearch, bind: true },
      { name: "split MCP", frames: split, disk: split, bind: true },
      { name: "stream only", frames: previews, disk: [together], bind: false },
      {
        name: "completed Read then a search with only a result preview",
        frames: [...read, ...previews],
        disk: [...read, splitSearch[0]],
        bind: false,
      },
      {
        name: "completed Read then a search with the previewed result saved",
        frames: [...read, ...previews],
        disk: [...read, ...splitSearch],
        bind: true,
      },
      {
        name: "unanswered search before a long progress tail",
        frames: [...read, ...previews],
        disk: [...read, splitSearch[0], { type: "progress", data: "x".repeat(1024 * 1024) }],
        bind: false,
      },
      {
        name: "split assistant rows keep an earlier unanswered search",
        frames: [...read, ...splitHostedPreview, ...splitHostedRows],
        disk: [...read, ...splitHostedRows],
        bind: false,
      },
      {
        name: "result before the call on disk",
        frames: [together],
        disk: [row(together.uuid, [result, search])],
        bind: false,
      },
      {
        name: "different result type on disk",
        frames: [together],
        disk: [row(together.uuid, [search, { ...result, type: "mcp_tool_result" }])],
        bind: false,
      },
      {
        name: "assistant result in a user row on disk",
        frames: split,
        disk: [split[0], row("mcp-result", [mcpResult], "user")],
        bind: false,
      },
    ])("checks the assistant tool result: $name", async ({ frames, disk, bind }) => {
      await expectStoppedToolSession(bind, async function* (sessionId, transcript) {
        await fs.writeFile(
          transcript,
          disk.map((record) => JSON.stringify({ ...record, sessionId })).join("\n") + "\n",
        );
        for (const record of frames) {
          yield { ...record, session_id: sessionId };
        }
      });
    });
  });

  it("does not start approval after a node response races with cancellation", async () => {
    const stop = createAgentRunDirectAbortError("user-stop");
    const invokeNode = vi
      .spyOn(nodeRuntime, "invokeNodeClaudeCliRun")
      .mockImplementation(async () => {
        controller.abort(stop);
        return {
          ok: true,
          payloadJSON: JSON.stringify({
            approvalRequired: true,
            systemRunPlan: { argv: ["/trusted/claude", "-p"], commandText: "/trusted/claude -p" },
            security: "allowlist",
            ask: "on-miss",
          }),
        };
      });
    const registerApproval = vi
      .spyOn(execApprovalRequests, "registerExecApprovalRequestForHostOrThrow")
      .mockRejectedValue(new Error("approval registration failed after cancellation"));
    const resolveApproval = vi
      .spyOn(execApprovalRequests, "resolveRegisteredExecApprovalDecision")
      .mockResolvedValue("deny");
    context.executionTarget = { kind: "node", placement: { nodeId: "node-a" } };
    context.backendResolved.id = "claude-cli";
    context.params.provider = "claude-cli";
    context.preparedBackend.backend.command = "claude";

    await expect(executePreparedCliRun(context)).rejects.toMatchObject({
      name: "AbortError",
      message: "CLI run aborted",
      cause: stop,
    });
    expect(invokeNode).toHaveBeenCalledOnce();
    expect(registerApproval).not.toHaveBeenCalled();
    expect(resolveApproval).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "finishes started execution unless cancelled (cancelled=%s)",
    async (cancelled) => {
      const enteredGate = createEnteredGate();
      context.preparedBackend.beforeExecution = enteredGate.wait;
      const revoke = cancelled ? () => controller.abort() : expiringAuthority(context);
      const pluginExecute = vi.fn(async function* () {
        yield { type: "result", result: "completed" };
      });
      if (!cancelled) {
        configurePlugin(context, pluginExecute, process.execPath);
      }

      const run = executePreparedCliRun(context);
      const outcome = cancelled
        ? expect(run).rejects.toMatchObject({ name: "AbortError" })
        : expect(run).resolves.toMatchObject({ text: "completed" });
      await enteredGate.entered;
      revoke();
      enteredGate.release();

      await outcome;
      expect(spawn).not.toHaveBeenCalled();
      expect(createChildAdapterMock).not.toHaveBeenCalled();
      expect(pluginExecute).toHaveBeenCalledTimes(cancelled ? 0 : 1);
    },
  );

  it("cancels a child adapter that is still starting by the caller run id", async () => {
    const startup = createDeferred<ChildAdapter>();
    const adapter = createTestAdapter();
    createChildAdapterMock.mockReturnValueOnce(startup.promise);

    const run = executePreparedCliRun(context);
    await vi.waitFor(() => expect(createChildAdapterMock).toHaveBeenCalledOnce());

    const stop = createAgentRunDirectAbortError("user-stop");
    controller.abort(stop);
    expect(cancel).toHaveBeenCalledWith("cli-run", "manual-cancel");
    expect(adapter.kill).not.toHaveBeenCalled();

    startup.resolve(adapter);
    await expect(run).rejects.toMatchObject({
      name: "AbortError",
      message: "CLI run aborted",
      cause: stop,
    });
    expect(adapter.kill).toHaveBeenCalledWith("SIGKILL");
    const managed = await spawn.mock.results[0]!.value;
    await expect(managed.wait()).resolves.toMatchObject({ reason: "manual-cancel" });
    expect(managed.activity.resultSettled).toBe(true);
  });

  it("keeps the fenced process when its replacement is cancelled", async () => {
    const { startup, adapter, first } = startFencedProcess(supervisor, context);
    const replacement = executePreparedCliRun(context, "resume-1");
    const rejected = expect(replacement).rejects.toMatchObject({ name: "AbortError" });
    await vi.waitFor(() => {
      expect(spawn).toHaveBeenCalledTimes(2);
      expect(createChildAdapterMock).toHaveBeenCalledOnce();
    });
    expect(cancel).not.toHaveBeenCalled();
    expect(adapter.kill).not.toHaveBeenCalled();
    controller.abort();
    expect(cancel).toHaveBeenCalledWith("cli-run", "manual-cancel");
    startup.resolve(adapter);
    const firstRun = await first;
    try {
      await rejected;
      expect(createChildAdapterMock).toHaveBeenCalledOnce();
      expect(adapter.kill).not.toHaveBeenCalled();
      const replacementRun = await spawn.mock.results[1]!.value;
      await expect(replacementRun.wait()).resolves.toMatchObject({ reason: "manual-cancel" });
      expect(replacementRun.activity.resultSettled).toBe(true);
    } finally {
      firstRun.cancel();
      await expect(firstRun.wait()).resolves.toMatchObject({ reason: "manual-cancel" });
    }
  });

  it("leaves no system prompt workspace when prompt image preparation fails", async () => {
    const rootDir = tempDirs.make("openclaw-cli-prompt-lifetime-");
    const createWorkspace = privateTempWorkspace.tempWorkspace;
    let workspace: Awaited<ReturnType<typeof createWorkspace>> | undefined;
    vi.spyOn(privateTempWorkspace, "tempWorkspace").mockImplementation(async (options) => {
      workspace = await createWorkspace({ ...options, rootDir });
      return workspace;
    });
    context.workspaceDir = rootDir;
    context.preparedBackend.backend.systemPromptFileArg = "--system-prompt-file";
    vi.spyOn(cliHelpers, "prepareCliPromptImagePayload").mockRejectedValue(
      new Error("image preparation failed"),
    );
    try {
      await expect(executePreparedCliRun(context)).rejects.toThrow("image preparation failed");
      expect(createChildAdapterMock).not.toHaveBeenCalled();
      expect(await fs.readdir(rootDir)).toEqual([]);
    } finally {
      await workspace?.cleanup();
    }
  });

  it("passes plugin-owned system prompts without writing temporary files or exposing prompt argv", async () => {
    const writeCliSystemPromptFile = vi.spyOn(cliHelpers, "writeCliSystemPromptFile");
    context.preparedBackend.backend.systemPromptFileArg = "--append-system-prompt-file";
    context.preparedBackend.backend.systemPromptArg = "--append-system-prompt";
    let executionContext: Parameters<PluginTarget["execute"]>[0] | undefined;
    context.promptContext = {
      prependContext: "private red prefix",
      appendContext: "private red suffix",
    };
    context.backendResolved.textTransforms = { input: [{ from: "red", to: "blue" }] };
    configurePlugin(context, async function* (execution) {
      executionContext = execution;
      yield { type: "result", subtype: "success", result: "completed" };
    });
    const prompts: string[] = [];
    await expect(
      executePreparedCliRun(context, undefined, {
        onPromptPrepared: (prompt) => prompts.push(prompt),
      }),
    ).resolves.toMatchObject({ text: "completed" });

    expect(prompts).toEqual(["private blue prefix\n\nhello\n\nprivate blue suffix"]);
    expect(executionContext).toMatchObject({
      systemPrompt: "system",
      promptContext: {
        prependContext: "private blue prefix",
        appendContext: "private blue suffix",
      },
    });
    expect(executionContext?.args).not.toContain("--append-system-prompt-file");
    expect(executionContext?.args).not.toContain("--append-system-prompt");
    expect(writeCliSystemPromptFile).not.toHaveBeenCalled();
    expect(createChildAdapterMock).not.toHaveBeenCalled();
  });

  it("rejects a cancelled CLI turn before its serialized predecessor settles", async ({
    signal,
  }) => {
    const firstAdapter = createTestAdapter();
    createChildAdapterMock.mockResolvedValueOnce(firstAdapter);

    context.params.abortSignal = undefined;
    const first = executePreparedCliRun(context);
    await vi.waitFor(() => expect(firstAdapter.onStdout).toHaveBeenCalledOnce());

    const queueKeyResolved = createDeferred();
    const resolveQueueKey = cliHelpers.resolveCliRunQueueKey;
    vi.spyOn(cliHelpers, "resolveCliRunQueueKey").mockImplementationOnce((params) => {
      queueKeyResolved.resolve();
      return resolveQueueKey(params);
    });
    const secondContext = createRunContext("cli-queue-aborted");
    secondContext.params.abortSignal = controller.signal;
    secondContext.params.sessionId = "session-2";
    secondContext.params.sessionKey = "agent:main:second";
    const second = executePreparedCliRun(secondContext);
    const secondRejected = expect(second).rejects.toMatchObject({ name: "AbortError" });
    try {
      await withinTest(queueKeyResolved.promise, signal);
      controller.abort();
      await withinTest(secondRejected, signal);
      expect(createChildAdapterMock).toHaveBeenCalledOnce();
    } finally {
      firstAdapter.emitStdout("first");
      firstAdapter.settle(0);
      await expect(first).resolves.toMatchObject({ text: "first" });
      await secondRejected;
      expect(createChildAdapterMock).toHaveBeenCalledOnce();
    }
  });

  it("recognizes checkpoint rejection before provider coercion", async () => {
    const coerce = vi.spyOn(failoverErrors, "coerceToFailoverError").mockImplementation(() => {
      throw new Error("provider coercion was consulted");
    });
    context.preparedBackend.backend.resumeAtArg = "--checkpoint";
    context.params.cliSessionResumeAt = "assistant-checkpoint";
    const adapter = createTestAdapter();
    createChildAdapterMock.mockResolvedValueOnce(adapter);
    const result = executePreparedCliRun(context, "resume-1").catch((error: unknown) => error);
    let error: unknown;
    try {
      await vi.waitFor(() => expect(adapter.onStdout).toHaveBeenCalledOnce());
      adapter.emitStderr("unknown option '--checkpoint'");
    } finally {
      adapter.settle(1);
      error = await result;
    }
    expect(error).toMatchObject({
      name: "FailoverError",
      reason: "session_expired",
      code: "cli_resume_at_unsupported",
      provider: "test-cli",
      model: "test-model",
      sessionId: "session-1",
    });
    expect(coerce).not.toHaveBeenCalled();
  });

  it.each(["terminal", "observed activity"] as const)(
    "preserves plugin checkpoint failure ownership: %s",
    async (kind) => {
      const message = "unknown option '--checkpoint'";
      const failure =
        kind === "terminal"
          ? new failoverErrors.FailoverError(message, {
              reason: "unknown",
              code: "cli_max_turns",
            })
          : new Error(message);
      const coerce = vi.spyOn(failoverErrors, "coerceToFailoverError").mockImplementation(() => {
        throw new Error("provider coercion was consulted");
      });
      context.preparedBackend.backend.resumeAtArg = "--checkpoint";
      context.params.cliSessionResumeAt = "assistant-checkpoint";
      configurePlugin(context, async function* () {
        if (kind === "observed activity") {
          yield assistantEvent("already started");
        }
        throw failure;
      });

      const result = executePreparedCliRun(context, "resume-1");
      await expect(result).rejects.toBe(failure);
      expect(coerce).not.toHaveBeenCalled();
      expect(createChildAdapterMock).not.toHaveBeenCalled();
    },
  );
});
