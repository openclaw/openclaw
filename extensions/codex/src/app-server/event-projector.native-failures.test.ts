import {
  buildContractReplyPayloads,
  createContractToolTerminalObserver,
} from "openclaw/plugin-sdk/agent-runtime-test-contracts";
import { afterEach, beforeEach } from "vitest";
import { createNativeCommandItem } from "./event-projector-command.test-support.js";
import { CodexToolProgressProjection } from "./event-projector-tool-progress.js";
import { CodexToolTranscriptProjection } from "./event-projector-tool-transcript.js";
import { readItem } from "./event-projector-values.js";
import * as answer from "./event-projector.compact.test-support.js";
import {
  registerCodexEventProjectorTestLifecycle,
  onInternalDiagnosticEvent,
  expect,
  it,
  vi,
  createMockPluginRegistry,
  flushDiagnosticEvents,
  initializeGlobalHookRunner,
  createParams,
  createProjector,
  buildEmptyToolTelemetry,
  findAgentEvent,
  requireRecord,
  mockCallArg,
  forCurrentTurn,
  readAttemptTerminal,
  turnCompleted,
  type DiagnosticEventPayload,
} from "./event-projector.test-harness.js";
import { codexApprovalTimeoutText } from "./plugin-approval-roundtrip.js";

function notify(
  projector: Awaited<ReturnType<typeof createProjector>>,
  item: Record<string, unknown>,
  started = false,
) {
  return projector.handleNotification(
    forCurrentTurn(started ? "item/started" : "item/completed", { item }),
  );
}

registerCodexEventProjectorTestLifecycle();

const diagnosticEvents: DiagnosticEventPayload[] = [];
let unsubscribeDiagnostics: (() => void) | undefined;
beforeEach(() => {
  diagnosticEvents.length = 0;
  unsubscribeDiagnostics = onInternalDiagnosticEvent((event) => diagnosticEvents.push(event));
});
afterEach(() => unsubscribeDiagnostics?.());

function command(id: string, status: string | undefined, durationMs: number | null = 1) {
  return { ...createNativeCommandItem({ id }), status, durationMs, exitCode: null };
}

it("records patch results without rebuilding their input diffs", async () => {
  const params = await createParams();
  const transcript = new CodexToolTranscriptProjection(
    params,
    "thread-1",
    "turn-1",
    new CodexToolProgressProjection(params, vi.fn()),
    () => 1,
  );
  let diffReads = 0;
  const item = readItem({
    id: "patch-result",
    type: "fileChange",
    status: "completed",
    changes: [
      {
        path: "answer.txt",
        kind: "add",
        get diff() {
          diffReads += 1;
          return "answer\n";
        },
      },
    ],
  });

  transcript.recordNativeToolResult(item);

  expect(diffReads).toBe(0);
  expect(transcript.transcriptMessages).toMatchObject([
    {
      role: "toolResult",
      toolCallId: "patch-result",
      toolName: "apply_patch",
      isError: false,
      content: [
        {
          type: "text",
          text: JSON.stringify(
            { status: "completed", changes: [{ path: "answer.txt", kind: "add" }] },
            null,
            2,
          ),
        },
      ],
    },
  ]);
});

it("settles native trajectory bookkeeping without serializing unused output", async () => {
  const params = await createParams();
  const transcript = new CodexToolTranscriptProjection(
    params,
    "thread-1",
    "turn-1",
    new CodexToolProgressProjection(params, vi.fn()),
    () => 1,
  );
  let outputReads = 0;
  const item = readItem({
    id: "mcp-result",
    type: "mcpToolCall",
    status: "completed",
    server: "fixture",
    tool: "lookup",
    result: {
      get content() {
        outputReads += 1;
        return [{ type: "text", text: "found" }];
      },
    },
  });
  if (!item) {
    throw new Error("Expected native MCP fixture");
  }
  transcript.recordTrajectoryEvent({
    phase: "start",
    item,
    name: "fixture.lookup",
    status: "running",
  });
  transcript.recordTrajectoryEvent({
    phase: "result",
    item,
    name: "fixture.lookup",
    status: "completed",
  });

  expect(outputReads).toBe(0);
  expect(
    transcript.synthesizeMissingToolResults({
      synthesize: true,
      terminalDisposition: "prompt_error",
    }),
  ).toBeUndefined();
});

it.each([
  { status: "completed", outcome: { status: "completed", isError: false, success: true } },
  { status: "failed", outcome: { status: "failed", isError: true, success: false } },
  { status: "declined", outcome: { status: "blocked", isError: true, success: false } },
  { status: "inProgress", outcome: { status: "running", isError: false } },
  { status: undefined, outcome: { status: "unknown", isError: false } },
  { status: "unrecognized", outcome: { status: "unknown", isError: false } },
])(
  "records the native $status outcome without treating running as success",
  async ({ status, outcome }) => {
    const recordEvent = vi.fn();
    const params = await createParams();
    params.observeToolTerminal = createContractToolTerminalObserver(params.runId);
    const projector = await createProjector(params, {
      trajectoryRecorder: { recordEvent, flush: vi.fn() },
    });
    if (status === "completed") {
      await notify(projector, command("prior", "declined"));
      recordEvent.mockClear();
    }
    const item = command("command-outcome", status);
    await notify(projector, { ...item, status: "inProgress" }, true);
    await notify(projector, item);

    const results = recordEvent.mock.calls.filter(([type]) => type === "tool.result");
    expect(results).toHaveLength(1);
    expect(results[0]?.[1]).toMatchObject({ toolCallId: item.id, name: "bash", ...outcome });
    if (!("success" in outcome)) {
      expect(results[0]?.[1]).not.toHaveProperty("success");
    }
    if (status === "completed") {
      expect(projector.buildResult(buildEmptyToolTelemetry()).lastToolError).toBeUndefined();
    }
  },
);

it("persists an approval timeout as failed tool evidence without aborting the turn", async () => {
  const afterToolCall = vi.fn();
  initializeGlobalHookRunner(
    createMockPluginRegistry([{ hookName: "after_tool_call", handler: afterToolCall }]),
  );
  const projector = await createProjector();
  const item = command("cmd-approval-timeout", undefined);
  const timeoutExplanation = codexApprovalTimeoutText("command");

  await notify(projector, { ...item, status: "inProgress", durationMs: null }, true);
  projector.recordNativeToolApprovalFailure(item.id, "timed_out", "command");
  await notify(projector, { ...item, status: "declined", durationMs: 1 });

  const result = projector.buildResult(buildEmptyToolTelemetry());
  const toolResult = result.messagesSnapshot.find(
    (message) => message.role === "toolResult" && message.toolCallId === item.id,
  );
  expect(toolResult).toMatchObject({
    role: "toolResult",
    toolCallId: item.id,
    isError: true,
    content: [{ type: "text", text: timeoutExplanation }],
  });
  expect(result.lastToolError).toMatchObject({
    toolName: "bash",
    error: timeoutExplanation,
    errorCode: "approval_timeout",
    timedOut: true,
  });
  await vi.waitFor(() =>
    expect(afterToolCall).toHaveBeenCalledWith(
      expect.objectContaining({ error: timeoutExplanation }),
      expect.anything(),
    ),
  );
  expect(readAttemptTerminal(result)).toMatchObject({ aborted: false, timedOut: false });
});

it("finalizes a native pre-tool failure when no item arrives", async () => {
  const runAbortController = new AbortController();
  const projector = await createProjector(undefined, {
    runAbortSignal: runAbortController.signal,
  });

  projector.recordNativeToolPreToolUseFailure({
    toolName: "exec",
    toolCallId: "native-no-item",
    disposition: "failed",
    durationMs: 5,
  });
  runAbortController.abort("codex_side_question_finished");
  projector.buildResult(buildEmptyToolTelemetry());
  projector.recordNativeToolPreToolUseFailure({
    toolName: "exec",
    toolCallId: "native-late-no-item",
    disposition: "failed",
    durationMs: 6,
  });
  await flushDiagnosticEvents();

  expect(
    diagnosticEvents.filter(
      (event) =>
        event.type.startsWith("tool.execution.") &&
        "toolCallId" in event &&
        (event.toolCallId === "native-no-item" || event.toolCallId === "native-late-no-item"),
    ),
  ).toEqual([
    expect.objectContaining({
      type: "tool.execution.error",
      toolCallId: "native-no-item",
      terminalReason: "failed",
    }),
    expect.objectContaining({
      type: "tool.execution.error",
      toolCallId: "native-late-no-item",
      terminalReason: "cancelled",
    }),
  ]);
});

function replyPayloads(
  attempt: ReturnType<Awaited<ReturnType<typeof createProjector>>["buildResult"]>,
  params: Awaited<ReturnType<typeof createParams>>,
) {
  return buildContractReplyPayloads({
    attempt,
    runParams: {
      sessionId: params.sessionId,
      runId: params.runId,
      workspaceDir: params.workspaceDir,
      prompt: params.prompt,
      timeoutMs: params.timeoutMs,
      config: params.config,
      provider: params.provider,
      model: params.modelId,
    },
  });
}

it.each([true, false])(
  "preserves an unanswered denial across a successful sibling (denialFirst=%s)",
  async (denialFirst) => {
    const params = await createParams();
    const observe = createContractToolTerminalObserver(params.runId);
    params.observeToolTerminal = observe;
    const onAgentEvent = vi.fn();
    params.onAgentEvent = onAgentEvent;
    const projector = await createProjector(params);
    await notify(projector, command("denied", "inProgress", null), true);
    projector.recordDynamicToolCall({
      callId: "sibling",
      tool: "read",
      arguments: { path: "README.md" },
    });
    const settleDenial = () => notify(projector, command("denied", "declined"));
    const settleRead = () =>
      projector.recordDynamicToolResult({
        callId: "sibling",
        tool: "read",
        success: true,
        terminalResolution: observe({
          toolCallId: "sibling",
          toolName: "read",
          arguments: { path: "README.md" },
          outcome: "success",
        }),
        contentItems: [{ type: "inputText", text: "File contents." }],
      });
    if (denialFirst) {
      await settleDenial();
      settleRead();
    } else {
      settleRead();
      await settleDenial();
    }
    await projector.handleNotification(turnCompleted());
    await flushDiagnosticEvents();
    expect(
      diagnosticEvents
        .filter(
          (event) =>
            event.type.startsWith("tool.execution.") &&
            "toolCallId" in event &&
            event.toolCallId === "denied",
        )
        .map(({ type }) => type),
    ).toEqual(["tool.execution.started", "tool.execution.blocked"]);
    expect(
      findAgentEvent(onAgentEvent, { stream: "item", phase: "end", itemId: "denied" }).data,
    ).toMatchObject({
      kind: "command",
      name: "bash",
      status: "blocked",
      suppressChannelProgress: true,
    });
    expect(
      findAgentEvent(onAgentEvent, {
        stream: "tool",
        phase: "result",
        itemId: "denied",
        name: "bash",
      }).data,
    ).toMatchObject({ toolCallId: "denied", status: "blocked", isError: true });
    const attempt = projector.buildResult(buildEmptyToolTelemetry());
    expect(attempt).toMatchObject({
      assistantTexts: [],
      lastToolError: {
        toolName: "bash",
        error: "codex native tool blocked",
        executionStarted: false,
        mutatingAction: false,
      },
      replayMetadata: { hadPotentialSideEffects: false, replaySafe: true },
    });
    const results = [
      { toolCallId: "denied", isError: true },
      { toolCallId: "sibling", isError: false },
    ];
    expect(
      attempt.messagesSnapshot.filter((message) => message.role === "toolResult"),
    ).toMatchObject(denialFirst ? results : results.toReversed());
    expect(replyPayloads(attempt, params)).toEqual([{ text: "⚠️ Bash blocked", isError: true }]);
  },
);

it("stays silent when a failed command is followed by NO_REPLY", async () => {
  const params = await createParams();
  const projector = await createProjector(params);
  await notify(projector, command("failed", "inProgress", null), true);
  await notify(projector, { ...command("failed", "failed"), exitCode: 2 });
  await notify(projector, {
    type: "agentMessage",
    id: "msg-1",
    phase: "final_answer",
    text: "NO_REPLY",
  });
  await projector.handleNotification(turnCompleted());
  const attempt = projector.buildResult(buildEmptyToolTelemetry());
  expect(attempt.lastToolError).toMatchObject({ toolName: "bash" });
  expect(replyPayloads(attempt, params)).toEqual([]);
});

async function createObservedProjector(options?: Parameters<typeof createProjector>[1]) {
  const afterToolCall = vi.fn();
  initializeGlobalHookRunner(
    createMockPluginRegistry([{ hookName: "after_tool_call", handler: afterToolCall }]),
  );
  const projector = await createProjector(
    { ...(await createParams()), agentId: "main", sessionKey: "agent:main:session-1" },
    options,
  );
  return { afterToolCall, projector };
}

async function observedHook(afterToolCall: ReturnType<typeof vi.fn>) {
  await vi.waitFor(() => expect(afterToolCall).toHaveBeenCalledTimes(1));
  return requireRecord(
    mockCallArg(afterToolCall, 0, 0, "after_tool_call event"),
    "after_tool_call event",
  );
}

const query = {
  query: "native action query",
  queries: ["native action query", "secondary query"],
};
it.each([
  { kind: "search", action: { type: "search", ...query }, expected: query, durationMs: 5 },
  {
    kind: "other",
    action: { type: "other" },
    expected: { action: "other", queryUnavailable: true },
    durationMs: undefined,
  },
])(
  "projects $kind web-search evidence without duplicating native relay events",
  async ({ kind, action, expected, durationMs }) => {
    const { afterToolCall, projector } = await createObservedProjector(
      kind === "search" ? { nativePostToolUseRelayEnabled: true } : undefined,
    );
    if (kind === "search") {
      await notify(
        projector,
        createNativeCommandItem({ id: "cmd-relayed", aggregatedOutput: "ok" }),
      );
      expect(afterToolCall).not.toHaveBeenCalled();
    }
    await notify(projector, {
      type: "webSearch",
      id: "search-observed",
      query: "",
      action,
      status: "completed",
      ...(durationMs === undefined ? {} : { durationMs }),
    });
    const event = await observedHook(afterToolCall);
    expect(event.params).toEqual(expected);
    expect(event.result).toEqual({
      status: "completed",
      ...(durationMs === undefined ? {} : { durationMs }),
      ...expected,
    });
    if (kind === "search") {
      expect(event).toMatchObject({
        toolName: "web_search",
        runId: "run-1",
        toolCallId: "search-observed",
      });
    }
  },
);

it.each([
  {
    command: `/bin/bash -lc "rg -n 'LIVE QC|silent' JOBS.md"`,
    exitCode: 1,
    output: "",
    fails: false,
  },
  {
    command: `/bin/bash -lc 'rg -n '\\''LIVE QC|silent'\\'' JOBS.md'`,
    exitCode: 1,
    output: null,
    fails: false,
  },
  { command: "grep -q pending /workspace/queue.txt", exitCode: 1, output: "", fails: false },
  { command: "/usr/bin/egrep -i 'err|warn' app.log", exitCode: 1, output: "", fails: false },
  { command: `sh -c "fgrep -q needle haystack.txt"`, exitCode: 1, output: "", fails: false },
  {
    command: `"C:\\\\Program Files\\\\Git\\\\usr\\\\bin\\\\bash.exe" -c 'grep -n nomatch JOBS.md'`,
    exitCode: 1,
    output: null,
    fails: false,
  },
  {
    command: "rg -n pattern missing.md",
    exitCode: 2,
    output: "missing.md: No such file",
    fails: true,
  },
  { command: "rg -n pattern notes.md", exitCode: 1, output: "rg: warning", fails: true },
  {
    command: "rg -n pattern notes.md",
    exitCode: 1,
    output: "",
    streamedOutput: "  \n",
    fails: false,
  },
  {
    command: "rg -n pattern notes.md",
    exitCode: 1,
    output: "",
    streamedOutput: "rg: warning",
    fails: true,
  },
  { command: "rg -ezebra JOBS.md", exitCode: 1, output: "", fails: false },
  { command: "rg -n -- -z notes.md", exitCode: 1, output: "", fails: false },
  { command: "rg --pre=touch pattern notes.md", exitCode: 1, output: "", fails: true },
  { command: "rg -e -- --pre=touch JOBS.md", exitCode: 1, output: "", fails: true },
  { command: "rg --regexp -- --pre=touch JOBS.md", exitCode: 1, output: "", fails: true },
  { command: "rg -nz pattern notes.md", exitCode: 1, output: "", fails: true },
  { command: `'./rg' -n pattern notes.md`, exitCode: 1, output: "", fails: true },
  { command: `'.\\rg.exe' -n pattern notes.md`, exitCode: 1, output: "", fails: true },
  { command: `/bin/bash -lc "rg -l xero jobs | head -5"`, exitCode: 1, output: "", fails: true },
  { command: "grep -c pending queue.txt; true", exitCode: 1, output: "", fails: true },
  { command: `/bin/bash -lc "rg x $(cat list)"`, exitCode: 1, output: "", fails: true },
  { command: "rm missing.txt", exitCode: 1, output: "", fails: true },
  {
    command: "rg -n pattern notes.md",
    status: "declined",
    exitCode: 1,
    output: "",
    fails: true,
  },
])(
  "classifies $command exiting $exitCode (status=$status, streamed=$streamedOutput) as failed=$fails",
  async ({ command: commandText, status = "failed", exitCode, output, streamedOutput, fails }) => {
    const params = await createParams();
    params.observeToolTerminal = createContractToolTerminalObserver(params.runId);
    const onAgentEvent = vi.fn();
    params.onAgentEvent = onAgentEvent;
    const projector = await createProjector(params);
    const item = createNativeCommandItem({ id: "search", command: commandText });
    await notify(projector, { ...item, status: "inProgress", exitCode: null }, true);
    if (streamedOutput) {
      await projector.handleNotification(
        forCurrentTurn("item/commandExecution/outputDelta", {
          itemId: "search",
          delta: streamedOutput,
        }),
      );
    }
    await notify(projector, { ...item, status, exitCode, aggregatedOutput: output });
    await flushDiagnosticEvents();

    const attempt = projector.buildResult(buildEmptyToolTelemetry());
    const toolEvent = findAgentEvent(onAgentEvent, {
      stream: "tool",
      phase: "result",
      itemId: "search",
      name: "bash",
    }).data;
    const toolResult = attempt.messagesSnapshot.find(
      (message) => message.role === "toolResult" && message.toolCallId === "search",
    );
    const expectedDiagnosticTerminal =
      status === "declined"
        ? "tool.execution.blocked"
        : fails
          ? "tool.execution.error"
          : "tool.execution.completed";
    expect(
      diagnosticEvents
        .filter(
          (event) =>
            event.type.startsWith("tool.execution.") &&
            "toolCallId" in event &&
            event.toolCallId === "search",
        )
        .map(({ type }) => type),
    ).toEqual(["tool.execution.started", expectedDiagnosticTerminal]);
    expect(toolEvent).toMatchObject({ isError: fails });
    expect(attempt.toolMetas).toContainEqual(
      expect.objectContaining({ toolName: "bash", isError: fails }),
    );
    expect(toolResult).toMatchObject({
      role: "toolResult",
      toolCallId: "search",
      isError: fails,
      details: expect.objectContaining({ exitCode }),
    });
    if (fails) {
      expect(attempt.lastToolError).toMatchObject({ toolName: "bash" });
    } else {
      expect(attempt.lastToolError).toBeUndefined();
    }
  },
);

it.each([
  {
    command: `/bin/bash -lc "rg -n 'LIVE QC|silent' JOBS.md"`,
    exitCode: 1,
    output: "",
    fails: false,
  },
  {
    command: `/bin/bash -lc 'rg -n '\\''LIVE QC|silent'\\'' JOBS.md'`,
    exitCode: 1,
    output: null,
    fails: false,
  },
  {
    command: "rg -n pattern missing.md",
    exitCode: 2,
    output: "missing.md: No such file",
    fails: true,
  },
  { command: "rg --pre=touch pattern notes.md", exitCode: 1, output: "", fails: true },
  { command: `/bin/bash -lc "rg -l xero jobs | head -5"`, exitCode: 1, output: "", fails: true },
  { command: "rm missing.txt", exitCode: 1, output: "", fails: true },
])(
  "a quiet cron run after $command exiting $exitCode reports failed=$fails",
  async ({ command: commandText, exitCode, output, fails }) => {
    const params = await createParams();
    params.trigger = "cron";
    params.observeToolTerminal = createContractToolTerminalObserver(params.runId);
    const projector = await createProjector(params);
    const item = createNativeCommandItem({ id: "search", command: commandText });
    await notify(projector, { ...item, status: "inProgress", exitCode: null }, true);
    await notify(projector, { ...item, status: "failed", exitCode, aggregatedOutput: output });
    const final = answer.finalMessage("answer", "NO_REPLY");
    await answer.start(projector, answer.finalMessage("answer", ""));
    await answer.delta(projector, "NO_REPLY", "answer");
    await answer.complete(projector, final);
    await answer.finish(projector, [final]);

    const payloads = buildContractReplyPayloads({
      attempt: projector.buildResult(buildEmptyToolTelemetry()),
      runParams: {
        sessionId: params.sessionId,
        runId: params.runId,
        workspaceDir: params.workspaceDir,
        prompt: params.prompt,
        timeoutMs: params.timeoutMs,
        config: params.config,
        provider: params.provider,
        model: params.modelId,
        trigger: "cron",
      },
    });
    expect(payloads).toEqual(fails ? [{ text: "⚠️ Bash failed", isError: true }] : []);
  },
);
