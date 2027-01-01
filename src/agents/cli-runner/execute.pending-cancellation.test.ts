import fs from "node:fs/promises";
import * as privateTempWorkspace from "@openclaw/fs-safe/temp";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { createDeferred, withinTest } from "../../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { appendAssistantMessageToSessionTranscript } from "../../config/sessions/transcript.js";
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
  claudeMessageStart,
  claudeStopHookFeedback,
  claudeStreamEvent,
  claudeTextDelta as delta,
  createClaudeBackend,
  createClaudeParser,
  joinJsonlFrames,
} from "../cli-output.test-helpers.js";
import { runPreparedCliAgent } from "../cli-runner.js";
import { createEnteredGate } from "../entered-gate.test-support.js";
import * as failoverErrors from "../failover-error.js";
import { CLI_PARTIAL_OUTPUT_REJECTED_ERROR_CODE } from "../failover/error.js";
import {
  createAgentRunDirectAbortError,
  createAgentRunRestartAbortError,
  createAgentRunSupersededAbortError,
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

  const record = (uuid: string, block: object, id = "response") => ({
    type: "assistant",
    session_id: "session",
    uuid,
    message: { id, role: "assistant", stop_reason: null, content: [block] },
  });
  const note = record("note", { type: "text", text: "Checking" });
  const interim = { type: "result", result: "First.", openclaw_interim_result: true };
  const fence = "```xml\n<invoke>\n```";
  const tool = record("read", { type: "tool_use", id: "call", name: "Read", input: {} });
  const send = record("send", {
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
      assertCurrent: () => controller.signal.throwIfAborted(),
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
    if (transport === "node") {
      context.executionTarget = { kind: "node", placement: { nodeId: "node-a" } };
      vi.spyOn(nodeRuntime, "invokeNodeClaudeCliRun").mockImplementation(async ({ onProgress }) => {
        onProgress(chunk);
        controller.abort(reason);
        return { ok: false, error: { code: "ABORTED", message: "cancelled" } };
      });
    } else if (transport === "process") {
      createChildAdapterMock.mockResolvedValueOnce(adapter);
    } else {
      const execute = async function* () {
        for (const frame of frames) {
          yield frame;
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
            const result = { type: "tool_result", tool_use_id: "send", content: "sent" };
            yield { type: "user", message: { role: "user", content: [result] } };
          }
        }
        controller.abort(reason);
        throw new Error("Interrupted fixture");
      };
      configurePlugin(context, execute, process.execPath);
    }
    const run = wrapPreparedCliRunWithTestAdmission(runPreparedCliAgent)(context);
    const rejected = frames.includes(send)
      ? expect(run).rejects.toBe(reason)
      : expect(run).rejects.toBeDefined();
    if (transport === "process") {
      await vi.waitFor(() => expect(adapter.onStdout).toHaveBeenCalled());
      adapter.emitStdout(chunk);
      controller.abort(reason);
    }
    await rejected.finally(unsubscribe);
    expect(controller.signal.reason).toBe(reason);
    return (await readRows()).map(({ message }) => message);
  }
  it.each(["<invoke>", "<think>private"])("rejects %s on restart", async (text) => {
    expect(await interrupt([delta(text)])).toEqual([]);
  });
  const next = record("next", { type: "text", text: " the file." });
  const opening = record("opening", { type: "text", text: fence.split("\n")[0] });
  const secondFrame = claudeMessageStart("second");
  const visible = delta("<think>private</think>Two.");
  const later = [claudeMessageStart("first"), delta("One."), secondFrame, visible];
  const answer = record("answer", { type: "text", text: "Done." }, "second");
  const short = delta("Checking the file.");
  it("tracks the visible remainder after a short record and later reasoning", () => {
    const parser = createClaudeParser();
    parser.push(joinJsonlFrames(short, note, ""));
    expect(parser.getOutput(true)?.pendingNativeText).toBe(" the file.");
    parser.push(joinJsonlFrames(secondFrame, visible, ""));
    expect(parser.getOutput(true)?.pendingNativeText).toBe(" the file.\n\nTwo.");
  });
  const longer = record("note", { type: "text", text: "Checking the" });
  const partial = [secondFrame, delta("Partial")];
  const done = { type: "result", result: "Done." };
  const saved = { ...interim, result: "Checking" };
  const extension = { ...interim, result: "Checking the file." };
  const last = [secondFrame, delta("Done.")];
  const finish = [...last, answer];
  const restored = ["Checking", "the file.", "Done."];
  const prior = record("prior", { type: "text", text: "Earlier." }, "before");
  const draft = record("draft", { type: "text", text: "Rejected." }, "draft");
  const end = claudeStreamEvent({ type: "message_delta", delta: { stop_reason: "end_turn" } });
  const refusal = [prior, draft, end, claudeStopHookFeedback];
  const rewrite = [...refusal, claudeMessageStart("response"), short, note, ...finish];
  const raw = delta("Looking.\n<invoke>");
  const clipped = delta("Done.\n<parameter>");
  const markupOnly = [raw, tool, secondFrame, delta("<parameter>")];
  const ne = record("ne", { type: "text", text: "Ne" }, "second");
  const partialNext = [note, extension, secondFrame, delta("Next"), ne];
  it("filters original native replies on restart", async ({ onTestFinished }) => {
    const seen: string[] = [];
    const handler = ({ message }: WriteEvent) => {
      const text = extractAssistantTranscriptSourceText(message) ?? "";
      seen.push(text);
      return { block: text.startsWith("Draft:") };
    };
    const registry = createEmptyPluginRegistry();
    const hookName = "before_message_write";
    registry.typedHooks.push({ pluginId: "test", source: "test", hookName, handler });
    hooks.initializeGlobalHookRunner(registry);
    onTestFinished(hooks.resetGlobalHookRunner);
    const hidden = record("hidden", { type: "text", text: "Draft: discard" });
    const rows = await interrupt([delta("Checking"), note, delta("Draft: discard"), hidden]);
    expect(rows).toMatchObject([{ content: [{ text: "Checking" }] }]);
    expect(seen).toEqual(["Checking", "Draft: discard"]);
  });
  const fragments = [delta("Checking"), note, delta(" the file."), next];
  it.each([
    ["delivered progress", [note, send, ...partial], ["Checking", "Progress.", "Partial"]],
    ["short record before a later native reply", [short, note, tool, ...finish], restored],
    ["next message without tool", [short, note, ...finish], restored],
    ["rewrite after rejection", rewrite, ["Earlier.", ...restored]],
    ["interim with tail", [note, extension, delta("Next")], ["Checking", "the file.", "Next"]],
    ["later native prefix", partialNext, ["Checking", "the file.", "Ne", "xt"]],
    ["cumulative native prefix", [short, note, longer], ["Checking the", "file."]],
    ["unrecorded after markup", [raw, tool, ...last], ["Looking.", "Done."]],
    ["message after markup", [raw, ...last], ["Looking.", "Done."]],
    ["two clipped segments", [raw, tool, secondFrame, clipped], ["Looking.", "Done."]],
    ["narration before rejected markup", [raw, tool, ...finish], ["Looking.", "Done."]],
  ] as const)("keeps accepted rows on restart: %s", async (_, frames, texts) => {
    expect(await interrupt(frames)).toMatchObject(texts.map((text) => ({ content: [{ text }] })));
  });
  it.each([
    ["short native record", [short, note], "the file."],
    ["fence after read", [delta(fence), opening, tool], "<invoke>\n```"],
    ...["plugin", "process", "node"].map(
      (transport) => [transport, [note, tool, ...partial], "Partial", transport] as const,
    ),
    ["settled interim extension", [note, extension], "the file."],
    ["completed native before result", [note, saved, done], "Done."],
    ["later reasoning", [note, tool, ...later], "One.\n\nTwo."],
    ["identical tail", [note, tool, secondFrame, delta("Checking")], "Checking"],
    ["protocol tail", [note, tool, secondFrame, delta("Ready.\n<invoke>")], "Ready."],
  ] as const)("uncovered text on restart: %s", async (name, frames, text, transport = "plugin") => {
    const rows = await interrupt(frames, transport);
    const code = name === "fence after read";
    const identity = { externalId: code ? "opening" : "note", cliSessionId: "session" };
    expect(rows).toMatchObject([
      { content: [{ text: code ? "```xml" : "Checking" }], __openclaw: identity },
      { role: "assistant", content: [{ text }], stopReason: "aborted" },
    ]);
    if (name !== "short native record") {
      expect(rows[0]).toMatchObject({ stopReason: "stop" });
    }
    expect(rows.at(-1)).not.toHaveProperty("__openclaw.externalId");
  });
  it.each([
    ["result after interim", [interim, done], "First.\nDone."],
    ["markup only after tool", markupOnly, "Looking.", undefined, "process"],
    ["after interim markup", [interim, raw, tool, ...last], "First.\nLooking.\n\nDone."],
    ["native opening fence", [delta(fence), opening], fence, "opening"],
    ["alternate process", [note], "Checking", "note", "process"],
    ["alternate node", [note], "Checking", "note", "node"],
    ["native fragments", fragments, "Checking the file.", "next"],
    ["split reasoning", [delta("<think>private", 0), delta(" thought</think>Done.", 1)], "Done."],
    ["fenced example", [delta("```xml\n", 0), delta("<invoke>\n```", 1)], fence],
    ["partial after interim", [interim, delta("Next")], "First.\nNext"],
    ["protocol after interim", [interim, delta("<invoke>")], "First."],
    ["markup after interim", [interim, delta("Next\n<parameter>")], "First.\nNext"],
    ["unrecorded text before a tool", [delta("Looking."), tool, ...partial], "Looking.\n\nPartial"],
    ["protocol suffix", [delta('Ready.\n<invoke name="Read">')], "Ready."],
  ] as const)("one visible answer: %s", async (_, frames, text, id?: string, via?: string) => {
    const rows = await interrupt(frames, via, undefined, via ? "alternate-cli" : undefined);
    expect(rows).toMatchObject([{ role: "assistant", stopReason: "aborted", content: [{ text }] }]);
    if (id) {
      expect(rows[0]).toHaveProperty("__openclaw.externalId", id);
    }
  });
  const userStop = createAgentRunDirectAbortError("user-stop");
  it.each([
    ["process", userStop],
    ["plugin", userStop],
    ["plugin", createAgentRunSupersededAbortError()],
    ["plugin", new DOMException("deadline", "TimeoutError")],
  ] as const)("leaves unfinished %s output alone on %s", async (transport, reason) => {
    expect(await interrupt([delta("Partial")], transport, reason)).toEqual([]);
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
