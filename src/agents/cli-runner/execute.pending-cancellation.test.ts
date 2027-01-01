import fs from "node:fs/promises";
import path from "node:path";
import * as privateTempWorkspace from "@openclaw/fs-safe/temp";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { createDeferred, withinTest } from "../../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import {
  loadTranscriptEvents,
  waitForSessionTranscriptProjection,
} from "../../config/sessions/session-accessor.js";
import { readSessionHistoryPageInWorker } from "../../config/sessions/session-history-worker-runtime.js";
import * as deliveryCheckpoint from "../../config/sessions/session-message-rewrite.js";
import { appendAssistantMessageToSessionTranscript } from "../../config/sessions/transcript.js";
import * as mcp from "../../gateway/mcp-http.loopback-runtime.js";
import * as nodeRuntime from "../../gateway/node-agent-cli-runtime.js";
import { readChatHistoryMessageId } from "../../gateway/session-history-tail.js";
import { upsertSessionEntry } from "../../plugin-sdk/session-store-runtime.js";
import { createProcessAdapterEvents } from "../../process/supervisor/adapters/process-events.js";
import * as processSupervisor from "../../process/supervisor/index.js";
import { createProcessSupervisor } from "../../process/supervisor/supervisor.js";
import { extractAssistantTranscriptSourceText } from "../../shared/chat-message-content.js";
import { restoreTimersAndMocks } from "../../test-utils/mock-cleanup.js";
import * as execApprovalRequests from "../bash-tools.exec-approval-request.js";
import { claudeMessageStart, claudeTextDelta } from "../cli-output.test-helpers.js";
import { runPreparedCliAgent } from "../cli-runner.js";
import { createEnteredGate } from "../entered-gate.test-support.js";
import * as failoverErrors from "../failover-error.js";
import { CLI_PARTIAL_OUTPUT_REJECTED_ERROR_CODE } from "../failover/error.js";
import {
  createAgentRunDirectAbortError,
  createAgentRunRestartAbortError,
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

  it.each([true, false, "completed"] as const)(
    "preserves progress on completion and binds a repeated reply on restart (mode=%s)",
    async (mode) => {
      const final = mode === true;
      const bind = vi.spyOn(deliveryCheckpoint, "bindCliDeliveryMirrorCheckpoint");
      const completed = mode === "completed";
      const first = "Turn one is done.";
      const checking = "Checking the file. Loading the message and read tools first.";
      const now = "Now calling the message tool and read tool.";
      const progress = "Progress: starting the file check.";
      const cliId = "sdk-session";
      const search = { type: "tool_use", id: "search", name: "ToolSearch", input: {} };
      const found = { type: "tool_result", tool_use_id: search.id, content: "Read" };
      const frames: unknown[] = [];
      const record = (uuid: string, content: unknown[], role = "assistant") => {
        const frame = { type: role, uuid, session_id: cliId, message: { id: uuid, role, content } };
        frames.push({ ...frame, timestamp: new Date(1000 + frames.length).toISOString() });
        return frame;
      };
      function* reply(id: string, text: string) {
        yield claudeMessageStart(id);
        yield claudeTextDelta(text, 0);
        yield record(id, [{ type: "text", text }]);
      }
      const reason = createAgentRunRestartAbortError();
      const { sessionId } = context.params;
      const root = tempDirs.make("cli-delivery-");
      const storePath = path.join(root, "agents/main/agent/openclaw-agent.sqlite");
      const target = { agentId: "main", sessionId, sessionKey: "agent:main:main", storePath };
      const binding = { sessionId: cliId, resumeCheckpointId: "prior" };
      const entry = { sessionId, updatedAt: 1, cliSessionBindings: { "claude-cli": binding } };
      await upsertSessionEntry({ ...target, entry });
      if (completed) {
        record("prior", [{ type: "text", text: first }]);
        context.reusableCliSession = { mode: "reuse", sessionId: cliId };
        context.params.cliSessionBinding = binding;
      }
      Object.assign(context.params, target, { sessionTarget: target });
      context.mcpDeliveryCapture = true;
      context.params.messageChannel = "webchat";
      context.params.emitCommentaryText = true;
      context.params.terminalReplyExpectation = "result-required";
      context.params.persistAssistantTranscript = true;
      context.params.assertCurrent = () => controller.signal.throwIfAborted();
      const interrupt = vi.fn(async () => {});
      configurePlugin(
        context,
        async function* (execution) {
          execution.registerTurnInterrupt?.({ interrupt });
          yield { type: "system", subtype: "init", session_id: "sdk-session" };
          if (completed) {
            yield* reply("checking", checking);
            yield record("tools", [search]);
            yield record("found", [found], "user");
            yield* reply("now", now);
          } else {
            for (const [id, value] of Object.entries({
              earlier: "Delivered.",
              middle: "Checking.",
            })) {
              yield* reply(id, value);
              yield { type: "result", result: value, openclaw_interim_result: true };
            }
          }
          const args = { action: "send", message: completed ? progress : "Delivered.", final };
          const name = "mcp__openclaw__message";
          const send = { type: "tool_use", id: "send-1", name, input: args };
          yield record("send", [send]);
          const key = execution.env.OPENCLAW_MCP_CLI_CAPTURE_KEY;
          const request = mcp.markMcpLoopbackRequestStarted(key);
          const tool = { toolName: "message", args };
          const call = mcp.markMcpLoopbackToolCallStarted({
            requestCaptureHandle: request,
            ...tool,
          });
          if (!call) {
            throw new Error("Missing message capture");
          }
          const source = { ...target, expectedSessionId: sessionId, runId: context.params.runId };
          const delivery = { ...source, idempotencyKey: "sent", text: args.message };
          const saved = await appendAssistantMessageToSessionTranscript(delivery);
          expect(saved.ok).toBe(true);
          const payload = String.raw`{"content":[{"type":"text","text":"sent"}],"details":{"deliveryStatus":"sent","sourceReplySink":"internal-ui","sourceReplyTranscriptOwner":true,"idempotencyKey":"sent","sourceReply":{"text":"${args.message}"},"messageDelivery":{"status":"settled","partialDelivery":false,"createdThreadIds":[],"sourceReplyDelivered":${final}}}}`;
          const result: Record<string, unknown> = JSON.parse(payload);
          const capture = { captureHandle: call, ...tool };
          mcp.recordMcpLoopbackToolCallResult({ ...capture, outcome: "completed", result });
          mcp.markMcpLoopbackToolCallFinished(call);
          mcp.markMcpLoopbackRequestFinished(request);
          const receipt = { type: "tool_result", tool_use_id: send.id, ...result };
          yield record("receipt", [receipt], "user");
          if (completed) {
            expect(bind).not.toHaveBeenCalled();
            yield record("read", [{ ...search, id: "read", name: "mcp__openclaw__read" }]);
            yield record("read-result", [{ ...found, tool_use_id: "read" }], "user");
            yield* reply("done", "Finished.");
            yield { type: "result", result: "Finished." };
            return;
          }
          controller.abort(reason);
          throw new Error("Interrupted fixture");
        },
        process.execPath,
      );
      const run = wrapPreparedCliRunWithTestAdmission(runPreparedCliAgent)(context);
      if (completed) {
        await run;
        await waitForSessionTranscriptProjection(target);
        const dir = path.join(root, "project");
        await fs.mkdir(dir);
        const log = frames.map((frame) => JSON.stringify(frame)).join("\n");
        await fs.writeFile(path.join(dir, cliId + ".jsonl"), log);
        const request = {
          provider: "claude-cli",
          entry,
          sessionId,
          storePath,
          cliHistoryProjectsDir: root,
        };
        const owner = { sessionAgentId: target.agentId, canonicalKey: target.sessionKey };
        const limits = { max: 25, maxHistoryBytes: 65536, effectiveMaxChars: 4096 };
        const params = { ...request, ...owner, ...limits, offset: undefined, messageId: undefined };
        const page = await readSessionHistoryPageInWorker({ kind: "rpc", params });
        const visible = page.messages.map(
          (row) => extractAssistantTranscriptSourceText(row) || readChatHistoryMessageId(row),
        );
        const order = [first, "tools", "send", "read", progress, checking, now, "Finished."];
        expect(visible).toEqual(order);
        expect(bind).not.toHaveBeenCalled();
        return;
      }
      await expect(run).rejects.toBe(reason);
      const ids = {
        cliSessionId: cliId,
        externalId: "receipt",
        cliToolUseId: "send-1",
        cliAssistantId: "send",
      };
      const content = [{ text: "Delivered." }];
      const mirror = { idempotencyKey: "sent", content };
      expect(bind).toHaveBeenCalledOnce();
      expect(interrupt.mock.calls).toEqual(final ? [["source_reply"]] : []);
      await waitForSessionTranscriptProjection(target);
      const rows = (await loadTranscriptEvents(target)).flatMap((event) =>
        typeof event === "object" && event !== null && "message" in event ? [event.message] : [],
      );
      expect(rows).toMatchObject([
        { ...mirror, __openclaw: { ...ids, cliRestart: true, cliStreamPosition: 2 } },
        { content: [{ text: "Delivered." }], __openclaw: { externalId: "earlier" } },
        { content: [{ text: "Checking." }], __openclaw: { externalId: "middle" } },
      ]);
    },
  );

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
