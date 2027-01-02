import fs from "node:fs/promises";
import path from "node:path";
import * as privateTempWorkspace from "@openclaw/fs-safe/temp";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { createDeferred, withinTest } from "../../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { resolveCliTranscriptResumeStart } from "../../config/sessions/cli-session-binding.js";
import * as claudeHistory from "../../gateway/cli-session-history.claude.js";
import * as nodeRuntime from "../../gateway/node-agent-cli-runtime.js";
import { createProcessAdapterEvents } from "../../process/supervisor/adapters/process-events.js";
import * as processSupervisor from "../../process/supervisor/index.js";
import { createProcessSupervisor } from "../../process/supervisor/supervisor.js";
import { restoreTimersAndMocks } from "../../test-utils/mock-cleanup.js";
import * as execApprovalRequests from "../bash-tools.exec-approval-request.js";
import { runPreparedCliAgent } from "../cli-runner.js";
import { resolveClaudeCliProjectDirForWorkspace } from "../command/claude-cli-project-dir.js";
import { createEnteredGate } from "../entered-gate.test-support.js";
import * as failoverErrors from "../failover-error.js";
import { CLI_PARTIAL_OUTPUT_REJECTED_ERROR_CODE } from "../failover/error.js";
import { createAgentRunDirectAbortError, isErrorFromAgentRunStop } from "../run-termination.js";
import {
  makeAgentAssistantMessage,
  makeAgentUserMessage,
} from "../test-helpers/agent-message-fixtures.js";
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
    accountChanged = false,
  ) {
    const workspaceDir = tempDirs.make("openclaw-stopped-tool-");
    const configDir = path.join(workspaceDir, "claude");
    const nativeProject = resolveClaudeCliProjectDirForWorkspace({ workspaceDir, configDir });
    await fs.mkdir(nativeProject, { recursive: true });
    let sessionId: string | undefined;
    const stop = createAgentRunDirectAbortError("user-stop");
    const persist =
      vi.fn<NonNullable<PreparedCliRunContext["params"]["persistStoppedFirstCliSession"]>>();
    context = buildContext("stopped-after-tool");
    context.workspaceDir = workspaceDir;
    context.params.abortSignal = controller.signal;
    context.params.assertCurrent = () => controller.signal.throwIfAborted();
    context.params.persistStoppedFirstCliSession = persist;
    context.params.cliSessionBinding = { sessionId: "invalidated-session" };
    context.reusableCliSession = {
      mode: "invalidate",
      invalidatedReason: accountChanged ? "auth-epoch" : "prompt-tools",
    };
    context.transcriptCursor = {
      localSessionId: context.params.sessionId,
      entryId: "a-pending",
      runId: context.params.runId,
    };
    if (accountChanged) {
      context.cliHistoryAdmission = {
        replaysHistory: false,
        bindsNativeLogin: true,
        accountFingerprint: "b".repeat(64),
        invalidatesNativeSession: true,
      };
    }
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
      const binding = persist.mock.calls[0]?.[0];
      if (accountChanged) {
        const messages = [
          makeAgentAssistantMessage({ content: [{ type: "text", text: "A reply" }] }),
          makeAgentUserMessage({ content: "A preserved message" }),
          makeAgentUserMessage({ content: "B current request" }),
        ];
        const entries = ["a-reply", "a-pending", "b-request"].map((id, index) => ({
          type: "message" as const,
          id,
          parentId: null,
          timestamp: new Date(index).toISOString(),
          message: messages[index]!,
        }));
        const start = resolveCliTranscriptResumeStart({
          entries,
          binding,
          localSessionId: context.params.sessionId,
          lastOrdinaryReply: 0,
          windowStart: 0,
        });
        expect(entries.slice(start).map((row) => row.message.content)).toEqual([
          "B current request",
        ]);
        expect(binding?.nativeLoginFingerprint).toBe("b".repeat(64));
      } else {
        expect(binding?.transcriptCursor).toBeUndefined();
      }
    } else {
      expect(persist).not.toHaveBeenCalled();
    }
  }

  it.each([
    { saved: "matched result", bind: true },
    { saved: "changed account result", bind: true, accountChanged: true },
    { saved: "call outside the transcript tail", bind: true },
    { saved: "only a tool call", bind: false },
    { saved: "another call's result", bind: false },
    { saved: "a sidechain result", bind: false },
    { saved: "another tool still running", bind: false },
    { saved: "another session's result", bind: false },
  ])(
    "stops a Claude replacement turn after a tool result with $saved on disk",
    async ({ saved, bind, accountChanged = false }) => {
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
      const frames = async function* (sessionId: string, transcript: string) {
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
      };
      await expectStoppedToolSession(bind, frames, accountChanged);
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
