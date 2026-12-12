import assert from "node:assert/strict";
import type { AcpRuntimeEvent } from "acpx/runtime";
import { IMAGE_BLOCK_TOKENS } from "openclaw/plugin-sdk/agent-core";
import type {
  AgentHarnessAttemptParamsV2,
  AgentMessage,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "openclaw/plugin-sdk/hook-runtime";
import {
  createMockPluginRegistry,
  runInHarnessToolAuthorityForTest,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { ProviderAuthFailure } from "openclaw/plugin-sdk/provider-auth";
import { createOpenClawTestState, type OpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runAcpHarnessAttempt } from "./harness-attempt.js";
import type { CompleteAcpRuntime } from "./runtime-proxy.js";

const streamMock = vi.hoisted(() => ({
  consume: vi.fn(),
  createElicitationHandler: vi.fn(),
}));
vi.mock("openclaw/plugin-sdk/acp-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/acp-runtime")>();
  return {
    ...actual,
    consumeAcpTurnStream: streamMock.consume,
    createLazyAcpElicitationHandler: streamMock.createElicitationHandler,
  };
});

const sessionMock = vi.hoisted(() => ({
  openModelContext: vi.fn(),
}));
vi.mock("openclaw/plugin-sdk/agent-sessions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/agent-sessions")>();
  return {
    ...actual,
    SessionManager: {
      openModelContextAsync: sessionMock.openModelContext,
    },
  };
});

const transcriptMock = vi.hoisted(() => ({
  appendStrict: vi.fn(),
}));
vi.mock("openclaw/plugin-sdk/session-transcript-runtime", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("openclaw/plugin-sdk/session-transcript-runtime")>();
  return {
    ...actual,
    appendSessionTranscriptMessageByIdentityStrict: transcriptMock.appendStrict,
  };
});

const containedMock = vi.hoisted(() => ({ prepare: vi.fn() }));
vi.mock("./agy-contained.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./agy-contained.js")>();
  return { ...actual, prepareAgyContainedLaunch: containedMock.prepare };
});

const toolsMock = { open: vi.fn(), close: vi.fn() };
const loopback = (bearer = "b1") => ({
  url: "http://127.0.0.1:1/mcp",
  headers: { Authorization: `Bearer ${bearer}` },
  toolNames: ["message"],
  close: toolsMock.close,
});

let testState: OpenClawTestState;
const snapshotMessages: AgentMessage[] = [{ role: "user", content: "hello", timestamp: 1 }];

beforeEach(async () => {
  testState = await createOpenClawTestState({ prefix: "acpx-agent-end-", applyEnv: true });
  resetGlobalHookRunner();
  streamMock.consume.mockReset();
  containedMock.prepare.mockReset().mockResolvedValue({
    command: ["agy", "acp", "--gemini-dir", "/contained/gemini"],
    cwd: "/contained/cwd",
  });
  toolsMock.open.mockReset().mockImplementation(async () => loopback());
  toolsMock.close.mockReset().mockResolvedValue(undefined);
  sessionMock.openModelContext.mockReset();
  sessionMock.openModelContext.mockImplementation(async () => ({
    getBranch: () => [],
    buildSessionContext: () => ({ messages: snapshotMessages }),
  }));
  transcriptMock.appendStrict.mockReset();
  transcriptMock.appendStrict.mockImplementation(
    async (params: {
      agentId: string;
      sessionId: string;
      sessionKey: string;
      storePath: string;
      message: AgentMessage;
    }) => ({
      kind: "result" as const,
      result: {
        message: params.message,
        anchor: {
          agentId: params.agentId,
          sessionId: params.sessionId,
          sessionKey: params.sessionKey,
          storePath: params.storePath,
          entryId: "assistant-entry-1",
        },
      },
    }),
  );
});

afterEach(async () => {
  vi.useRealTimers();
  resetGlobalHookRunner();
  vi.restoreAllMocks();
  await testState.cleanup();
});

function makeRecorder() {
  let persisted = false;
  return {
    hasPersisted: () => persisted,
    isBlocked: () => false,
    getAdmissionReceipt: () => ({ entryId: "user-entry-1" }),
    persistApproved: vi.fn(async () => {
      persisted = true;
    }),
    markSentToProvider: vi.fn(),
  } as unknown as NonNullable<AgentHarnessAttemptParamsV2["userTurnTranscriptRecorder"]>;
}

function makeInput(overrides: Record<string, unknown> = {}): AgentHarnessAttemptParamsV2 {
  return {
    agentId: "agent-1",
    config: {},
    hostCapabilities: {
      assertActive: () => {},
      requestApproval: vi.fn(),
      waitForApproval: vi.fn(),
    },
    model: { api: "acp", id: "test-model", contextWindow: 128_000 },
    modelId: "test-model",
    prompt: "hello",
    provider: "acpx",
    runId: "run-1",
    sessionFile: "session.json",
    sessionId: "session-1",
    sessionKey: "agent:agent-1:session-1",
    timeoutMs: 5_000,
    userTurnTranscriptRecorder: makeRecorder(),
    workspaceDir: testState.workspaceDir,
    ...overrides,
  } as unknown as AgentHarnessAttemptParamsV2;
}

function makeRuntime(): CompleteAcpRuntime {
  return {
    ensureSession: vi.fn(async () => ({ sessionKey: "native-session-1" })),
    advertisesHttpMcp: vi.fn(async () => false),
    getStatus: vi.fn(async () => ({ models: { currentModelId: "test-model" } })),
    setModel: vi.fn(async () => {}),
    shutdown: vi.fn(async () => {}),
  } as unknown as CompleteAcpRuntime;
}

async function runAttempt(input: AgentHarnessAttemptParamsV2, runtime = makeRuntime()) {
  return await runInHarnessToolAuthorityForTest(input, "acpx", async (prepared) =>
    runAcpHarnessAttempt({
      input: prepared as AgentHarnessAttemptParamsV2,
      runtime,
      agent: "fixture",
      harnessId: "acp-fixture",
      label: "Fixture ACP",
      command: ["fixture"],
      generationSignal: new AbortController().signal,
    }),
  );
}

function installAgentEndHook() {
  const agentEnd = vi.fn();
  initializeGlobalHookRunner(
    createMockPluginRegistry([{ hookName: "agent_end", handler: agentEnd }]),
  );
  return agentEnd;
}

function withTools(input = makeInput()) {
  input.hostCapabilities = { ...input.hostCapabilities, openToolLoopback: toolsMock.open };
  return input;
}

function toolsRuntime() {
  return Object.assign(makeRuntime(), {
    advertisesHttpMcp: vi.fn(async () => true),
    close: vi.fn(async () => {}),
    getStatus: vi.fn(async () => ({
      models: { currentModelId: "test-model", availableModelIds: ["test-model"] },
    })),
  });
}

async function runToolsTurn(input = makeInput(), runtime: CompleteAcpRuntime = toolsRuntime()) {
  return await runAttempt(withTools(input), runtime);
}

it("closes the turn's tools when it refuses a prompt-hook tool restriction", async () => {
  initializeGlobalHookRunner(
    createMockPluginRegistry([
      { hookName: "before_prompt_build", handler: () => ({ toolsAllow: ["message"] }) },
    ]),
  );
  const result = await runToolsTurn();
  expect(result.terminal).toMatchObject({
    kind: "failed",
    error: expect.objectContaining({ message: expect.stringContaining("prompt-hook") }),
  });
  expect(toolsMock.close).toHaveBeenCalled();
});

function failedToolStream(final?: string) {
  streamMock.consume.mockImplementation(
    async (params: { onOutputEvent: (event: AcpRuntimeEvent) => Promise<void> }) => {
      await params.onOutputEvent({
        type: "tool_call",
        toolCallId: "t-1",
        status: "failed",
        text: "Send failed",
      });
      if (final) {
        await params.onOutputEvent({ type: "text_delta", stream: "output", text: final });
      }
      return { sawOutput: true, terminalStatus: "completed" };
    },
  );
}

it.each([undefined, "NO_REPLY"])(
  "preserves final %s and delegates failed-tool reporting to observeToolTerminal",
  async (final) => {
    toolsMock.close.mockResolvedValue({ didSendViaMessagingTool: true });
    failedToolStream(final);
    const lastToolError = { toolName: "tool", error: "Send failed" };
    const observeToolTerminal = vi.fn<
      NonNullable<AgentHarnessAttemptParamsV2["observeToolTerminal"]>
    >(() => ({
      lastToolError,
      executionStarted: true,
      sideEffectEvidence: true,
      effectReceipt: { state: "uncertain" },
    }));
    const result = await runToolsTurn(makeInput({ observeToolTerminal }));
    const calls = transcriptMock.appendStrict.mock.calls as unknown as Array<
      [{ message: { content: Array<{ text?: string }> } }]
    >;
    const committedText = calls.at(-1)?.[0].message.content.at(-1)?.text;
    expect(committedText).toBe(final);
    expect(result.assistantTexts).toEqual(final ? [final] : []);
    expect(observeToolTerminal).toHaveBeenCalledTimes(1);
    expect(observeToolTerminal).toHaveBeenCalledWith(
      expect.objectContaining({
        toolCallId: "t-1",
        toolName: "tool",
        outcome: "failure",
        executionStarted: true,
        nativeMutation: { mutatingAction: true, replaySafe: false },
        failure: { error: "Send failed" },
      }),
    );
    expect(result.lastToolError).toEqual(lastToolError);
  },
);

it("updates lastToolError across multi-event tool calls, intermediate rawOutput, and renamed loopback titles", async () => {
  streamMock.consume.mockImplementation(
    async (params: { onOutputEvent: (event: AcpRuntimeEvent) => Promise<void> }) => {
      await params.onOutputEvent({
        type: "tool_call",
        toolCallId: "t-1",
        kind: "other",
        status: "in_progress",
        text: "",
        rawInput: { path: "/missing" },
        rawOutput: { error: "ENOENT", timedOut: true, timeoutMs: 5000 },
      });
      await params.onOutputEvent({
        type: "tool_call",
        toolCallId: "t-1",
        kind: "read",
        title: "read /missing",
        status: "failed",
        text: "",
      });
      await params.onOutputEvent({
        type: "tool_call",
        toolCallId: "t-1",
        kind: "read",
        status: "failed",
        text: "duplicate terminal event",
      });
      await params.onOutputEvent({
        type: "tool_call",
        toolCallId: "t-2",
        kind: "other",
        title: "openclaw_message",
        status: "in_progress",
        text: "",
      });
      await params.onOutputEvent({
        type: "tool_call",
        toolCallId: "t-2",
        kind: "other",
        title: "Send reaction",
        status: "completed",
        text: "message (completed)",
      });
      await params.onOutputEvent({ type: "text_delta", stream: "output", text: "NO_REPLY" });
      return { sawOutput: true, terminalStatus: "completed" };
    },
  );
  const onAgentEvent = vi.fn();
  const observeToolTerminal = vi.fn<
    NonNullable<AgentHarnessAttemptParamsV2["observeToolTerminal"]>
  >((observation) => ({
    ...(observation.outcome === "failure"
      ? { lastToolError: { toolName: observation.toolName, error: observation.failure?.error } }
      : {}),
    executionStarted: true,
    sideEffectEvidence: true,
    effectReceipt: {
      state: observation.outcome === "failure" ? "uncertain" : "mutation_committed",
    },
  }));
  const result = await runToolsTurn(makeInput({ observeToolTerminal, onAgentEvent }));
  expect(observeToolTerminal).toHaveBeenCalledTimes(2);
  expect(observeToolTerminal).toHaveBeenNthCalledWith(
    1,
    expect.objectContaining({
      toolCallId: "t-1",
      toolName: "read",
      meta: "read /missing",
      arguments: { path: "/missing" },
      result: { error: "ENOENT", timedOut: true, timeoutMs: 5000 },
      nativeMutation: { mutatingAction: true, replaySafe: false },
      outcome: "failure",
    }),
  );
  expect(observeToolTerminal).toHaveBeenNthCalledWith(
    2,
    expect.objectContaining({
      toolCallId: "t-2",
      toolName: "message",
      meta: "Send reaction",
      result: { content: [{ type: "text", text: "tool completed" }] },
      outcome: "success",
    }),
  );
  expect(observeToolTerminal.mock.calls[1]?.[0].nativeMutation).toBeUndefined();
  const t1ToolEvents = onAgentEvent.mock.calls
    .map(([event]) => event as { stream?: string; data?: { toolCallId?: string; name?: string } })
    .filter((event) => event.stream === "tool" && event.data?.toolCallId === "t-1");
  expect(t1ToolEvents.map((event) => event.data?.name)).toEqual(["tool", "tool"]);
  expect(result.lastToolError).toBeUndefined();
});

it("does not fabricate a terminal tool error for unsettled tool calls on turn end", async () => {
  streamMock.consume.mockImplementation(
    async (params: { onOutputEvent: (event: AcpRuntimeEvent) => Promise<void> }) => {
      await params.onOutputEvent({
        type: "tool_call",
        toolCallId: "t-in-flight",
        kind: "execute",
        status: "in_progress",
        text: "",
      });
      return { sawOutput: true, terminalStatus: "cancelled" };
    },
  );
  const observeToolTerminal =
    vi.fn<NonNullable<AgentHarnessAttemptParamsV2["observeToolTerminal"]>>();
  const result = await runToolsTurn(makeInput({ observeToolTerminal }));
  expect(observeToolTerminal).not.toHaveBeenCalled();
  expect(result.lastToolError).toBeUndefined();
});

it("commits nothing when a Stop lands during the final status lookup", async () => {
  const controller = new AbortController();
  streamMock.consume.mockResolvedValue({ sawOutput: true, terminalStatus: "completed" });
  const runtime = toolsRuntime();
  let lookups = 0;
  runtime.getStatus.mockImplementation(async () => {
    if (++lookups === 2) {
      controller.abort();
    }
    return { models: { currentModelId: "test-model", availableModelIds: ["test-model"] } };
  });
  const result = await runToolsTurn(makeInput({ abortSignal: controller.signal }), runtime);
  expect(result.terminal.kind).toBe("aborted");
  expect(transcriptMock.appendStrict).not.toHaveBeenCalled();
});

it("commits nothing when a Stop lands while the tools drain", async () => {
  const controller = new AbortController();
  toolsMock.close.mockImplementation(async () => {
    controller.abort();
    return undefined;
  });
  streamMock.consume.mockResolvedValue({ sawOutput: true, terminalStatus: "completed" });
  const result = await runToolsTurn(makeInput({ abortSignal: controller.signal }));
  expect(result.terminal.kind).toBe("aborted");
  expect(transcriptMock.appendStrict).not.toHaveBeenCalled();
});

it("offers no tool server to an agent that does not advertise HTTP MCP", async () => {
  streamMock.consume.mockResolvedValue({ sawOutput: true, terminalStatus: "completed" });
  const runtime = Object.assign(makeRuntime(), { close: vi.fn(async () => {}) });
  await runToolsTurn(makeInput(), runtime);
  expect(toolsMock.open).not.toHaveBeenCalled();
  expect(runtime.close).not.toHaveBeenCalled();
  expect(vi.mocked(runtime.ensureSession).mock.calls).toEqual([
    [
      expect.objectContaining({
        bridgeSession: { agentId: "agent-1", sessionKey: expect.any(String), native: true },
      }),
    ],
  ]);
});

it("keeps a completed reply while the tools drain past the deadline", async () => {
  const onAttemptTimeout = vi.fn();
  streamMock.consume.mockResolvedValue({ sawOutput: true, terminalStatus: "completed" });
  toolsMock.close.mockImplementation(async () => {
    await new Promise((resolve) => {
      setTimeout(resolve, 150);
    });
    return undefined;
  });
  const result = await runToolsTurn(makeInput({ timeoutMs: 50, onAttemptTimeout }));
  expect(onAttemptTimeout).not.toHaveBeenCalled();
  expect(result.terminal.kind).not.toBe("timeout");
  expect(transcriptMock.appendStrict).toHaveBeenCalled();
});

it("re-attaches the session with each turn's own bearer before the prompt", async () => {
  toolsMock.open.mockResolvedValueOnce(loopback("b1")).mockResolvedValueOnce(loopback("b2"));
  const runtime = toolsRuntime();
  const order: string[] = [];
  vi.mocked(runtime.ensureSession).mockImplementation(async (input) => {
    const target: typeof input & {
      bridgeSession?: { mcpServers?: Array<{ headers: unknown }> };
    } = input;
    const servers = target.bridgeSession?.mcpServers;
    order.push(servers ? `ensure ${JSON.stringify(servers[0]?.headers)}` : "ensure");
    return { sessionKey: "native-session-1" } as never;
  });
  runtime.close.mockImplementation(async () => {
    order.push("close");
  });
  streamMock.consume.mockImplementation(async () => {
    order.push("prompt");
    return { sawOutput: true, terminalStatus: "completed" };
  });
  await runToolsTurn(makeInput(), runtime);
  await runToolsTurn(makeInput(), runtime);
  const bearer = (value: string) => `ensure ${JSON.stringify([{ name: "Authorization", value }])}`;
  expect(order).toEqual([
    "ensure",
    "close",
    bearer("Bearer b1"),
    "prompt",
    "ensure",
    "close",
    bearer("Bearer b2"),
    "prompt",
  ]);
  expect(toolsMock.open).toHaveBeenCalledWith({ excludedTools: ["sessions_yield"] });
});

it("allows OpenClaw tool permission requests and keeps native ones behind approval", async () => {
  const outcomes: unknown[] = [];
  streamMock.consume.mockImplementation(
    async (params: {
      turn: {
        onPermissionRequest: (request: unknown, context: unknown) => Promise<unknown>;
      };
    }) => {
      for (const title of ["openclaw_message", "bash"]) {
        outcomes.push(
          await params.turn.onPermissionRequest(
            {
              inferredKind: "other",
              raw: {
                toolCall: { toolCallId: title, title, kind: "other", rawInput: {} },
                options: [{ optionId: "once", kind: "allow_once", name: "Allow once" }],
              },
            },
            { signal: new AbortController().signal },
          ),
        );
      }
      return { sawOutput: true, terminalStatus: "completed" };
    },
  );
  const input = makeInput();
  await runToolsTurn(input);
  expect(outcomes).toEqual([{ outcome: "allow_once" }, { outcome: "reject_once" }]);
  expect(input.hostCapabilities.requestApproval).toHaveBeenCalledTimes(1);
  expect(input.hostCapabilities.requestApproval).toHaveBeenCalledWith(
    expect.objectContaining({ toolCallId: "bash" }),
  );
});

it("reports the message tool's delivery facts in the attempt result", async () => {
  const target = { tool: "message", provider: "telegram", to: "123" };
  toolsMock.close.mockResolvedValue({
    didSendViaMessagingTool: true,
    messagingToolSentTexts: ["sent by tool"],
    messagingToolSentMediaUrls: [],
    messagingToolSentTargets: [target],
    messagingToolSourceReplyPayloads: [],
    toolMediaUrls: [],
    didDeliverSourceReplyViaMessageTool: true,
    sourceReplyDelivered: true,
    acceptedSessionSpawns: [],
    successfulCronAdds: 1,
    toolCallCount: 2,
  });
  streamMock.consume.mockResolvedValue({ sawOutput: true, terminalStatus: "completed" });
  const result = await runToolsTurn();
  expect(result).toMatchObject({
    didSendViaMessagingTool: true,
    messagingToolSentTexts: ["sent by tool"],
    messagingToolSentTargets: [target],
    didDeliverSourceReplyViaMessageTool: true,
    sourceReplyDelivered: true,
    successfulCronAdds: 1,
    replayMetadata: { hadPotentialSideEffects: true },
  });
  expect(result).not.toHaveProperty("toolCallCount");
});

describe("runAcpHarnessAttempt agent_end dispatch", () => {
  it("fires agent_end exactly once on success", async () => {
    const agentEnd = installAgentEndHook();
    streamMock.consume.mockImplementation(
      async (params: {
        onPromptStarted?: (params: { authoritative: boolean }) => Promise<void>;
        onOutputEvent?: (event: Record<string, unknown>) => Promise<void>;
      }) => {
        await params.onPromptStarted?.({ authoritative: true });
        await params.onOutputEvent?.({
          type: "text_delta",
          stream: "assistant",
          text: "Hello back",
        });
        return { sawOutput: true, terminalStatus: "completed" };
      },
    );

    const result = await runAttempt(makeInput());

    expect(result.terminal).toEqual({ kind: "ok" });
    expect(agentEnd).toHaveBeenCalledTimes(1);
    const [event, ctx] = agentEnd.mock.calls[0] as [
      Record<string, unknown>,
      Record<string, unknown>,
    ];
    expect(event).toMatchObject({ runId: "run-1", success: true });
    expect(event.error).toBeUndefined();
    expect(event.messages).toEqual(snapshotMessages);
    expect(typeof event.durationMs).toBe("number");
    expect(ctx).toMatchObject({
      agentId: "agent-1",
      sessionId: "session-1",
      sessionKey: "agent:agent-1:session-1",
    });
  });

  it("fires agent_end exactly once with the error on failure", async () => {
    const agentEnd = installAgentEndHook();
    streamMock.consume.mockRejectedValue(new Error("acp runtime exploded"));

    const result = await runAttempt(makeInput());

    expect(result.terminal).toMatchObject({ kind: "failed", source: "prompt" });
    expect(agentEnd).toHaveBeenCalledTimes(1);
    const [event] = agentEnd.mock.calls[0] as [Record<string, unknown>];
    expect(event).toMatchObject({ runId: "run-1", success: false });
    expect(String(event.error)).toContain("acp runtime exploded");
  });

  it("fires agent_end exactly once on cancellation", async () => {
    const agentEnd = installAgentEndHook();
    streamMock.consume.mockResolvedValue({ sawOutput: false, terminalStatus: "cancelled" });

    const result = await runAttempt(makeInput());

    expect(result.terminal).toMatchObject({ kind: "aborted", source: "external" });
    expect(agentEnd).toHaveBeenCalledTimes(1);
    const [event] = agentEnd.mock.calls[0] as [Record<string, unknown>];
    expect(event).toMatchObject({ runId: "run-1", success: false });
    expect(event.error).toBeUndefined();
  });

  it("fires agent_end exactly once with a timeout error on timeout", async () => {
    const agentEnd = installAgentEndHook();
    let consumerReady!: () => void;
    const consumerStarted = new Promise<void>((resolve) => {
      consumerReady = resolve;
    });
    streamMock.consume.mockImplementation(
      (params: { turn: { signal: AbortSignal } }) =>
        new Promise((_resolve, reject) => {
          if (params.turn.signal.aborted) {
            consumerReady();
            reject(new Error("turn aborted"));
            return;
          }
          params.turn.signal.addEventListener("abort", () => reject(new Error("turn aborted")), {
            once: true,
          });
          consumerReady();
        }),
    );

    // The attempt arms its deadline before async bootstrap; inject the clock and
    // only advance it once the consumer has attached its abort listener.
    vi.useFakeTimers();
    try {
      const attempt = runAttempt(makeInput({ timeoutMs: 30 }));
      await consumerStarted;
      await vi.advanceTimersByTimeAsync(30);
      const result = await attempt;

      expect(result.terminal).toMatchObject({ kind: "timeout", aborted: true });
      expect(agentEnd).toHaveBeenCalledTimes(1);
      const [event] = agentEnd.mock.calls[0] as [Record<string, unknown>];
      expect(event).toMatchObject({ runId: "run-1", success: false });
      expect(String(event.error)).toContain("timed out");
    } finally {
      vi.useRealTimers();
    }
  });

  it("still dispatches agent_end for channel-bound turns", async () => {
    const agentEnd = installAgentEndHook();
    streamMock.consume.mockResolvedValue({ sawOutput: false, terminalStatus: "completed" });

    const result = await runAttempt(
      makeInput({ messageChannel: "telegram", messageProvider: "telegram" }),
    );

    expect(result.terminal).toEqual({ kind: "ok" });
    await vi.waitFor(() => expect(agentEnd).toHaveBeenCalledTimes(1));
    const [event] = agentEnd.mock.calls[0] as [Record<string, unknown>];
    expect(event).toMatchObject({ runId: "run-1", success: true });
  });
});

it("sends only the screenshots a native session has missed across compaction", async () => {
  const historical: AgentMessage = { role: "user", content: "Earlier screenshot", timestamp: 1 };
  const currentImage = { type: "image" as const, mimeType: "image/png", data: "current-image" };
  const input = makeInput({
    images: [currentImage],
    model: { api: "acp", id: "test-model" },
  });
  input.hostCapabilities = {
    ...input.hostCapabilities,
    prepareBoundedSeed: async () => [historical],
    prepareContextMedia: async ({ message, maxChars }) => {
      assert(Number.isFinite(maxChars) && maxChars > 0);
      if (message.role !== "user") {
        return { images: [] };
      }
      return { images: [{ ...currentImage, data: `saved-image-${message.timestamp}` }] };
    },
  };
  streamMock.consume.mockResolvedValue({ sawOutput: false, terminalStatus: "completed" });
  const runtime = makeRuntime();
  await runAttempt(input, runtime);
  const first = streamMock.consume.mock.calls[0]?.[0];
  assert(first, "The first prompt must reach the ACP boundary");
  expect(first.turn.attachments).toEqual([
    { data: "saved-image-1", mediaType: "image/png" },
    { data: "current-image", mediaType: "image/png" },
  ]);
  expect(first.turn.text).toContain("Earlier screenshot");

  vi.mocked(runtime.getStatus).mockResolvedValue({
    models: { currentModelId: "test-model", availableModelIds: ["test-model"] },
    lastRequestId: "previous-user:acp:completed",
  });
  const missed: AgentMessage = {
    role: "user",
    content: "Screenshot for another model",
    timestamp: 2,
  };
  sessionMock.openModelContext.mockResolvedValue({
    getBranch: () => [
      { type: "message", id: "previous-user", message: historical },
      { type: "message", id: "missed", parentId: "previous-user", message: missed },
      {
        type: "compaction",
        id: "checkpoint",
        parentId: "missed",
        firstKeptEntryId: "previous-user",
        summary: "Older context",
        tokensBefore: 100,
        timestamp: new Date(3).toISOString(),
      },
    ],
    buildSessionContext: () => ({ messages: [historical, missed] }),
  });
  await runAttempt(
    { ...input, images: undefined, userTurnTranscriptRecorder: makeRecorder() },
    runtime,
  );
  const continuation = streamMock.consume.mock.calls[1]?.[0];
  assert(continuation, "The continuation must reach the ACP boundary");
  expect(continuation.turn.text).toMatch(/Older context.*Screenshot for another model/s);
  expect(continuation.turn.text).not.toContain("Earlier screenshot");
  expect(continuation.turn.attachments).toEqual([
    { data: "saved-image-2", mediaType: "image/png" },
  ]);
});

it("bounds restored attachments together without a host-bounded seed", async () => {
  const history: AgentMessage[] = [
    { role: "user", content: "Older document", timestamp: 1 },
    { role: "user", content: "Newer document", timestamp: 2 },
  ];
  sessionMock.openModelContext.mockResolvedValue({
    getBranch: () =>
      history.map((message, index) => ({
        type: "message",
        id: `saved-${index}`,
        parentId: index ? "saved-0" : null,
        message,
      })),
    buildSessionContext: () => ({ messages: history }),
  });
  const input = makeInput({ contextTokenBudget: 4_000, prompt: "Question ".repeat(100) });
  input.hostCapabilities = {
    ...input.hostCapabilities,
    prepareContextMedia: async ({ message, maxChars }) => ({
      text: `FILE_CONTENT_${message.timestamp} `.repeat(300).slice(0, maxChars),
      images: [{ type: "image", mimeType: "image/png", data: `image-${message.timestamp}` }],
    }),
  };
  streamMock.consume.mockResolvedValue({ sawOutput: false, terminalStatus: "completed" });
  await runAttempt(input);
  const first = streamMock.consume.mock.calls[0]?.[0];
  assert(first, "The bounded prompt must reach the ACP boundary");
  expect(
    Buffer.byteLength(first.turn.text) + first.turn.attachments.length * IMAGE_BLOCK_TOKENS * 4,
  ).toBeLessThanOrEqual(4_000 * 4);
  expect(first.turn.text).toContain("FILE_CONTENT_2");
  expect(first.turn.text).not.toContain("FILE_CONTENT_1");
  expect(first.turn.text).toContain("Earlier attachment contents omitted");
  expect(first.turn.attachments).toEqual([{ data: "image-2", mediaType: "image/png" }]);
});

describe("runAcpHarnessAttempt assistant segments", () => {
  const chunk = (text: string, messageId?: string): AcpRuntimeEvent => ({
    type: "text_delta",
    stream: "output",
    text,
    ...(messageId ? { messageId } : {}),
  });
  const tool: AcpRuntimeEvent = {
    type: "tool_call",
    toolCallId: "read-1",
    status: "completed",
    text: "Read complete",
  };
  it.each([
    {
      name: "repeated silent segments",
      events: [chunk("NO_REPLY"), tool, chunk("NO_REPLY")],
      text: "NO_REPLY",
      visible: "",
    },
    {
      name: "split silent segments",
      events: [chunk("NO_"), chunk("REPLY"), tool, chunk("NO"), chunk("_REPLY")],
      text: "NO_REPLY",
      visible: "",
    },
    {
      name: "visible segments",
      events: [chunk("First."), tool, chunk("Second.")],
      text: "First.Second.",
      visible: "First.Second.",
    },
    {
      name: "literal repeated token",
      events: [chunk("NO_REPLYNO_REPLY")],
      text: "NO_REPLYNO_REPLY",
      visible: "NO_REPLYNO_REPLY",
    },
    {
      name: "punctuated token",
      events: [chunk("NO_REPLY."), tool, chunk("Visible.")],
      text: "NO_REPLY.Visible.",
      visible: "NO_REPLY.Visible.",
    },
    {
      name: "mixed text after a token",
      events: [chunk("NO_REPLY"), tool, chunk("Visible.")],
      text: "NO_REPLYVisible.",
      visible: "NO_REPLYVisible.",
    },
    {
      name: "mixed text before a token",
      events: [chunk("Visible."), tool, chunk("NO_REPLY")],
      text: "Visible.NO_REPLY",
      visible: "Visible.NO_REPLY",
    },
    {
      name: "punctuation after an anonymous interleaved tool update",
      events: [chunk("NO_REPLY"), tool, chunk(".")],
      text: "NO_REPLY.",
      visible: "NO_REPLY.",
    },
    {
      name: "identified message across a tool update",
      events: [chunk("NO_REPLY", "one"), tool, chunk(" is literal.", "one")],
      text: "NO_REPLY is literal.",
      visible: "NO_REPLY is literal.",
    },
    {
      name: "identified silent messages without tools",
      events: [chunk("NO_REPLY", "one"), chunk("NO_REPLY", "two")],
      text: "NO_REPLY",
      visible: "",
    },
    {
      name: "partial token across anonymous tool updates",
      events: [chunk("NO_"), tool, chunk("REPLY is literal.")],
      text: "NO_REPLY is literal.",
      visible: "NO_REPLY is literal.",
    },
  ])("preserves $name in streaming, transcript and delivery payloads", async (scenario) => {
    streamMock.consume.mockImplementation(
      async (params: {
        onPromptStarted?: () => void;
        onOutputEvent?: (event: AcpRuntimeEvent) => Promise<void>;
      }) => {
        params.onPromptStarted?.();
        for (const event of scenario.events) {
          await params.onOutputEvent?.(event);
        }
        return { sawOutput: true, terminalStatus: "completed" };
      },
    );
    const onAgentEvent = vi.fn();
    const onPartialReply = vi.fn();
    const result = await runAttempt(makeInput({ onAgentEvent, onPartialReply }));
    expect(result.terminal.kind).toBe("ok");
    expect(result.assistantTexts).toEqual([scenario.text]);
    expect(result.lastAssistant?.content).toEqual([{ type: "text", text: scenario.text }]);
    expect(onAgentEvent.mock.calls.map(([event]) => event.data.delta).join("")).toBe(
      scenario.visible,
    );
    expect(onPartialReply.mock.calls.at(-1)?.[0].text ?? "").toBe(scenario.visible);
  });
  it("does not flush a buffered prefix after Stop", async () => {
    const controller = new AbortController();
    const lateText: string[] = [];
    streamMock.consume.mockImplementation(
      async (params: { onOutputEvent: (event: AcpRuntimeEvent) => Promise<void> }) => {
        await params.onOutputEvent(chunk("NO_"));
        controller.abort();
        return { sawOutput: true, terminalStatus: "cancelled" };
      },
    );
    const result = await runAttempt(
      makeInput({
        abortSignal: controller.signal,
        onAgentEvent: (event: { data: { text: string } }) => {
          if (controller.signal.aborted) {
            lateText.push(event.data.text);
          }
        },
      }),
    );
    expect(result.terminal.kind).toBe("aborted");
    expect(lateText).toEqual([]);
  });
});

describe("runAcpHarnessAttempt native permission requests", () => {
  const permissionRequest = {
    sessionId: "native-session-1",
    inferredKind: "edit",
    raw: {
      sessionId: "native-session-1",
      toolCall: { toolCallId: "tool-1", title: "Write notes.md" },
      options: [
        { optionId: "allow", kind: "allow_once", name: "Allow" },
        { optionId: "reject", kind: "reject_once", name: "Reject" },
      ],
    },
  };

  async function answerPermission(
    overrides: Record<string, unknown>,
    request: unknown = permissionRequest,
  ) {
    const input = makeInput(overrides);
    const requestApproval = vi.fn(async () => ({ id: "approval-1" }));
    const waitForApproval = vi.fn(async () => ({
      decision: "allow-once" as const,
      terminalReason: "user" as const,
    }));
    input.hostCapabilities = { ...input.hostCapabilities, requestApproval, waitForApproval };
    let decision: unknown;
    streamMock.consume.mockImplementation(
      async (params: {
        turn: { onPermissionRequest: (request: unknown, context: unknown) => Promise<unknown> };
      }) => {
        decision = await params.turn.onPermissionRequest(request, {
          signal: new AbortController().signal,
        });
        return { sawOutput: false, terminalStatus: "completed" };
      },
    );
    await runAttempt(input);
    return { decision, requestApproval };
  }

  it("allows native tool requests without an approval prompt under Full access", async () => {
    const { decision, requestApproval } = await answerPermission({
      permissionMode: "full",
      execOverrides: { mode: "full", host: "gateway" },
    });
    expect(decision).toEqual({ outcome: "allow_once" });
    expect(requestApproval).not.toHaveBeenCalled();
  });

  it("allows a request that offers only a standing grant under Full access", async () => {
    const { decision, requestApproval } = await answerPermission(
      { permissionMode: "full" },
      {
        ...permissionRequest,
        raw: {
          ...permissionRequest.raw,
          options: [
            { optionId: "always", kind: "allow_always", name: "Always" },
            { optionId: "reject", kind: "reject_once", name: "Reject" },
          ],
        },
      },
    );
    expect(requestApproval).not.toHaveBeenCalled();
    expect(decision).toEqual({ outcome: "allow_once" });
  });

  it.each([
    ["an unconsented default chat", {}],
    [
      "Full access tightened to ask",
      { permissionMode: "full", execOverrides: { mode: "full", ask: "always" } },
    ],
    [
      "Full access tightened to an allowlist",
      { permissionMode: "full", execOverrides: { mode: "full", security: "allowlist" } },
    ],
  ])("asks for approval under %s", async (_label, overrides) => {
    const { decision, requestApproval } = await answerPermission(overrides);
    expect(requestApproval).toHaveBeenCalledTimes(1);
    expect(decision).toEqual({ outcome: "allow_once" });
  });

  it("fails the turn when a denied request leaves no answer", async () => {
    streamMock.consume.mockImplementation(
      async (params: {
        turn: { onPermissionRequest: (request: unknown, context: unknown) => Promise<unknown> };
      }) => {
        await params.turn.onPermissionRequest(permissionRequest, {
          signal: new AbortController().signal,
        });
        return { sawOutput: false, terminalStatus: "completed" };
      },
    );
    const result = await runAttempt(makeInput());
    assert.ok(result.terminal.kind === "failed");
    expect(result.terminal.error).toMatchObject({
      userMessage: "Fixture ACP could not complete this turn because permission was not granted.",
    });
    expect(result.assistantTexts).toEqual([]);
    expect(transcriptMock.appendStrict).not.toHaveBeenCalled();
  });
});

describe("runAcpHarnessAttempt native elicitation", () => {
  it("answers the agent's question through the turn's ACP question flow", async () => {
    const answer = { action: "accept", content: { q1: "2" } };
    const handler = vi.fn(async () => answer);
    streamMock.createElicitationHandler.mockReset().mockReturnValue(handler);
    const question = { sessionId: "native-session-1", mode: "form", message: "Which file?" };
    const abort = new AbortController();
    let response: unknown;
    let activeDuringTurn: boolean | undefined;
    streamMock.consume.mockImplementation(
      async (params: {
        turn: { onElicitation?: (request: unknown, context: unknown) => Promise<unknown> };
      }) => {
        response = await params.turn.onElicitation?.(question, {
          requestId: "1",
          signal: abort.signal,
        });
        activeDuringTurn = streamMock.createElicitationHandler.mock.calls[0]?.[0].isActive();
        return { sawOutput: false, terminalStatus: "completed" };
      },
    );
    await runAttempt(makeInput());
    expect(response).toBe(answer);
    expect(handler).toHaveBeenCalledWith(question, { requestId: "1", signal: abort.signal });
    expect(streamMock.createElicitationHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        targetSessionKey: "agent:agent-1:session-1",
        agentId: "agent-1",
        runId: "run-1",
        delivery: expect.objectContaining({ hostCapabilities: expect.any(Object) }),
      }),
    );
    expect(activeDuringTurn).toBe(true);
  });
});

describe("runAcpHarnessAttempt contained turns", () => {
  const nativeRequest = {
    sessionId: "native-session-1",
    inferredKind: "execute",
    raw: {
      sessionId: "native-session-1",
      toolCall: { toolCallId: "tool-1", title: "run_command" },
      options: [
        { optionId: "allow", kind: "allow_once", name: "Allow" },
        { optionId: "reject", kind: "reject_once", name: "Reject" },
      ],
    },
  };
  const openclawRequest = {
    ...nativeRequest,
    raw: {
      ...nativeRequest.raw,
      toolCall: { toolCallId: "tool-2", title: "mcp_openclaw_message" },
    },
  };

  function containedRuntime(modes: string[]) {
    const mode = (currentValue = "default") => ({
      configOptions: [
        {
          id: "mode",
          category: "mode",
          type: "select",
          currentValue,
          options: [{ value: "default" }, { value: "auto" }],
        },
      ],
    });
    return Object.assign(toolsRuntime(), {
      getStatus: vi.fn(async () => ({
        models: { currentModelId: "test-model", availableModelIds: ["test-model"] },
        details: mode(modes[0]),
      })),
      setConfigOption: vi.fn(async () => mode(modes[1])),
    });
  }

  async function runContained(input: AgentHarnessAttemptParamsV2, runtime: CompleteAcpRuntime) {
    return await runInHarnessToolAuthorityForTest(withTools(input), "acpx", async (prepared) =>
      runAcpHarnessAttempt({
        input: prepared as AgentHarnessAttemptParamsV2,
        runtime,
        agent: "antigravity",
        harnessId: "acp-antigravity",
        label: "Google Antigravity",
        command: ["agy", "acp"],
        generationSignal: new AbortController().signal,
        containment: { stateDir: "/state" },
      }),
    );
  }

  it.each([
    ["a restricted turn", { pluginHarnessToolPolicyRestricted: true }],
    ["a turn with safe-denied tools", { pluginHarnessToolPolicySafeDeniedTools: ["exec"] }],
  ])("runs %s in the contained twin and refuses native tools", async (_label, overrides) => {
    const input = makeInput(overrides);
    const requestApproval = vi.fn();
    input.hostCapabilities = { ...input.hostCapabilities, requestApproval };
    const decisions: unknown[] = [];
    streamMock.consume.mockImplementation(
      async (params: {
        turn: { onPermissionRequest: (request: unknown, context: unknown) => Promise<unknown> };
      }) => {
        for (const request of [nativeRequest, openclawRequest]) {
          decisions.push(
            await params.turn.onPermissionRequest(request, {
              signal: new AbortController().signal,
            }),
          );
        }
        return { sawOutput: false, terminalStatus: "completed" };
      },
    );
    const runtime = containedRuntime(["default"]);
    await runContained(input, runtime);
    expect(containedMock.prepare).toHaveBeenCalledWith({
      stateDir: "/state",
      command: ["agy", "acp"],
    });
    expect(vi.mocked(runtime.ensureSession).mock.calls.at(-1)?.[0]).toMatchObject({
      sessionKey: "agent:agent-1:harness:acp-antigravity:session-1:contained",
      agentCommand: ["agy", "acp", "--gemini-dir", "/contained/gemini"],
      cwd: "/contained/cwd",
      bridgeSession: expect.objectContaining({ contained: true }),
    });
    expect(toolsMock.open).toHaveBeenCalledWith({
      hostOwnedTools: ["ls", "read", "write", "edit", "apply_patch", "exec", "process"],
      excludedTools: ["sessions_yield"],
    });
    expect(decisions).toEqual([{ outcome: "reject_once" }, { outcome: "allow_once" }]);
    expect(requestApproval).not.toHaveBeenCalled();
  });

  it("fails before the prompt when Antigravity will not leave auto mode", async () => {
    const runtime = containedRuntime(["auto", "auto"]);
    const result = await runContained(
      makeInput({ pluginHarnessToolPolicyRestricted: true }),
      runtime,
    );
    expect(runtime.setConfigOption).toHaveBeenCalledWith(
      expect.objectContaining({ key: "mode", value: "default" }),
    );
    assert.ok(result.terminal.kind === "failed");
    expect(result.terminal.error).toMatchObject({
      userMessage: expect.stringContaining('stayed in permission mode "auto"'),
    });
    expect(streamMock.consume).not.toHaveBeenCalled();
  });

  it("keeps an unrestricted turn in its normal session", async () => {
    streamMock.consume.mockResolvedValue({ sawOutput: true, terminalStatus: "completed" });
    const runtime = containedRuntime(["auto"]);
    await runContained(makeInput(), runtime);
    expect(containedMock.prepare).not.toHaveBeenCalled();
    expect(runtime.setConfigOption).not.toHaveBeenCalled();
    expect(vi.mocked(runtime.ensureSession).mock.calls.at(-1)?.[0]).toMatchObject({
      sessionKey: "agent:agent-1:harness:acp-antigravity:session-1",
      agentCommand: ["agy", "acp"],
    });
  });
});

describe("runAcpHarnessAttempt thinking level", () => {
  function effortRuntime(values?: string[]) {
    const effort = (currentValue: string) => ({
      configOptions: values
        ? [
            {
              id: "effort",
              category: "thought_level",
              type: "select",
              currentValue,
              options: values.map((value) => ({ value })),
            },
          ]
        : [],
    });
    return Object.assign(makeRuntime(), {
      getStatus: vi.fn(async () => ({
        models: { currentModelId: "test-model" },
        details: effort("low"),
      })),
      setConfigOption: vi.fn(async ({ value }: { value: string }) => effort(value)),
    });
  }

  it("applies the requested level on any agent that advertises thought_level", async () => {
    streamMock.consume.mockResolvedValue({ sawOutput: true, terminalStatus: "completed" });
    const runtime = effortRuntime(["low", "high"]);
    const result = await runAttempt(makeInput({ requestedThinkLevel: "high" }), runtime);
    expect(result.terminal).toEqual({ kind: "ok" });
    expect(runtime.setConfigOption).toHaveBeenCalledWith(
      expect.objectContaining({ key: "effort", value: "high" }),
    );
  });

  it.each([
    ["a level the agent does not list", ["low"], "Choose one of: low."],
    ["a listed level the session no longer offers", undefined, "Choose a supported"],
  ])("fails visibly on %s", async (_label, values, choices) => {
    const runtime = effortRuntime(values);
    const result = await runAttempt(
      makeInput({
        requestedThinkLevel: "high",
        model: {
          api: "acp",
          id: "test-model",
          compat: { thinkingLevels: ["high"], defaultThinkingLevel: "high" },
        },
      }),
      runtime,
    );
    assert.ok(result.terminal.kind === "failed");
    expect(String(result.terminal.error)).toContain(
      `does not offer thinking level high for this model. ${choices}`,
    );
    expect(streamMock.consume).not.toHaveBeenCalled();
  });

  it("runs a configured level unchanged on a model without thinking control", async () => {
    streamMock.consume.mockResolvedValue({ sawOutput: true, terminalStatus: "completed" });
    const runtime = effortRuntime();
    const result = await runAttempt(makeInput({ requestedThinkLevel: "medium" }), runtime);
    expect(result.terminal).toEqual({ kind: "ok" });
    expect(runtime.setConfigOption).not.toHaveBeenCalled();
  });
});

describe("runAcpHarnessAttempt host liveness and continuations", () => {
  it("owns liveness only while its native turn shows ACP activity or waits on the user", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const owned: Array<[string, boolean]> = [];
    let handle: { ownsLiveness?: () => boolean } | undefined;
    const record = (label: string) => owned.push([label, handle?.ownsLiveness?.() === true]);
    const elapse = (ms: number) => vi.setSystemTime(Date.now() + ms);
    vi.spyOn(
      await import("openclaw/plugin-sdk/agent-harness-runtime"),
      "setActiveEmbeddedRun",
    ).mockImplementation((_sessionId, registered) => {
      handle = registered;
      record("registered");
      return undefined as never;
    });
    const approval = Promise.withResolvers<{ decision: "allow-once"; terminalReason: "user" }>();
    const input = makeInput();
    input.hostCapabilities = {
      ...input.hostCapabilities,
      requestApproval: vi.fn(async () => ({ id: "approval-1" })),
      waitForApproval: vi.fn(() => approval.promise),
    };
    streamMock.consume.mockImplementation(
      async (params: {
        onPromptStarted: (params: { authoritative: boolean }) => void;
        onEvent: (event: Record<string, unknown>) => Promise<void> | void;
        onOutputEvent: (event: Record<string, unknown>) => Promise<void>;
        turn: { onPermissionRequest: (request: unknown, context: unknown) => Promise<unknown> };
      }) => {
        const tool = async (status: string) => {
          const event = { type: "tool_call", toolCallId: "sleep-1", title: "sleep", status };
          await params.onOutputEvent(event);
          await params.onEvent(event);
        };
        params.onPromptStarted({ authoritative: true });
        record("prompt started");
        elapse(61_000);
        record("silent for a minute");
        await params.onEvent({ type: "status", text: "usage updated", tag: "usage_update" });
        record("usage update");
        await tool("in_progress");
        elapse(14 * 60_000);
        record("command quiet for 14 minutes");
        elapse(2 * 60_000);
        record("command quiet for 16 minutes");
        await tool("completed");
        const decision = params.turn.onPermissionRequest(
          {
            inferredKind: "execute",
            raw: {
              toolCall: { toolCallId: "rm-1", title: "rm notes.md" },
              options: [{ optionId: "allow", kind: "allow_once", name: "Allow" }],
            },
          },
          { signal: new AbortController().signal },
        );
        elapse(30 * 60_000);
        record("waiting 30 minutes on the user");
        await vi.waitFor(() => expect(input.hostCapabilities.waitForApproval).toHaveBeenCalled());
        approval.resolve({ decision: "allow-once", terminalReason: "user" });
        await decision;
        record("user answered");
        return { sawOutput: true, terminalStatus: "completed" };
      },
    );
    await runAttempt(input);
    record("settled");
    expect(owned).toEqual([
      ["registered", false],
      ["prompt started", true],
      ["silent for a minute", false],
      ["usage update", true],
      ["command quiet for 14 minutes", true],
      ["command quiet for 16 minutes", false],
      ["waiting 30 minutes on the user", true],
      ["user answered", true],
      ["settled", false],
    ]);
  });

  it("runs an internal transcript continuation without a user-turn recorder", async () => {
    streamMock.consume.mockImplementation(
      async (params: { onOutputEvent?: (event: Record<string, unknown>) => Promise<void> }) => {
        await params.onOutputEvent?.({ type: "text_delta", stream: "assistant", text: "Resumed" });
        return { sawOutput: true, terminalStatus: "completed" };
      },
    );
    const result = await runAttempt(
      makeInput({
        userTurnTranscriptRecorder: undefined,
        suppressNextUserMessagePersistence: true,
      }),
    );
    expect(result.terminal).toEqual({ kind: "ok" });
    expect(result.assistantTexts).toEqual(["Resumed"]);
  });
});

it.each([
  [undefined, 1_048_576, "runtime"],
  [200_000, 200_000, "runtime-configured"],
])(
  "reports the window the agent advertised (authored cap %s)",
  async (cap, contextTokens, source) => {
    streamMock.consume.mockImplementation(
      async (params: { onEvent?: (event: AcpRuntimeEvent) => void }) => {
        params.onEvent?.({ type: "status", text: "usage updated", used: 0, size: 1_048_576 });
        return { sawOutput: true, terminalStatus: "completed" };
      },
    );
    const result = await runAttempt(makeInput({ authoredContextTokenCap: cap }));
    expect([result.contextTokens, result.contextTokensSource]).toEqual([contextTokens, source]);
    expect(result.attemptUsage).toBeUndefined();
  },
);

describe("runAcpHarnessAttempt context budget", () => {
  const earlier: AgentMessage = { role: "user", content: "Earlier", timestamp: 1 };
  const continuing = (
    used: number,
    lastRequestId = "previous-user:acp:done",
    availableCommands = [{ name: "compact" }],
  ) => {
    const answer = {
      role: "assistant",
      idempotencyKey: `${lastRequestId.split(":acp-compact:")[0]}:acp:assistant`,
      content: [],
      usage: { contextUsage: { state: "available", promptTokens: used, totalTokens: used } },
    } as unknown as AgentMessage;
    sessionMock.openModelContext.mockResolvedValue({
      getBranch: () => [
        { type: "message", id: "previous-user", message: earlier },
        { type: "message", id: "previous-answer", message: answer },
      ],
      buildSessionContext: () => ({ messages: [earlier, answer] }),
    });
    return Object.assign(makeRuntime(), {
      getStatus: vi.fn(async () => ({
        models: { currentModelId: "test-model" },
        lastRequestId,
        availableCommands,
      })),
    });
  };
  const sentTexts = () =>
    streamMock.consume.mock.calls.map((call) => (call[0] as { turn: { text: string } }).turn.text);

  it.each([
    ["at 85% of a large budget", 1_000_000, 860_000, "hello"],
    ["when the new prompt carries it over", 100_000, 70_000, "x".repeat(60_000)],
  ])("sends the agent's own /compact before the prompt %s", async (_case, budget, used, prompt) => {
    streamMock.consume.mockResolvedValue({ sawOutput: false, terminalStatus: "completed" });
    const result = await runAttempt(
      makeInput({ contextTokenBudget: budget, prompt, timeoutMs: 5_001 }),
      continuing(used),
    );
    expect(result.terminal).toEqual({ kind: "ok" });
    expect(sentTexts()[0]).toBe("/compact");
    expect(sentTexts()[1]).toContain(prompt);
  });

  it.each([
    ["under the budget", 70_000, "previous-user:acp:done", [{ name: "compact" }]],
    ["right after a compaction", 90_000, "previous-user:acp-compact:x", [{ name: "compact" }]],
    ["for an agent without a compact command", 90_000, "previous-user:acp:done", []],
  ])("does not compact %s", async (_case, used, lastId, commands) => {
    streamMock.consume.mockResolvedValue({ sawOutput: false, terminalStatus: "completed" });
    await runAttempt(
      makeInput({ contextTokenBudget: 100_000 }),
      continuing(used, lastId, commands),
    );
    expect(sentTexts()).toHaveLength(1);
    expect(sentTexts()[0]).not.toBe("/compact");
  });

  it("owns liveness through a long silent compaction before the prompt", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const owned: Array<[string, boolean, boolean]> = [];
    let handle: { ownsLiveness?: () => boolean; isCompacting?: () => boolean } | undefined;
    const record = (label: string) =>
      owned.push([label, handle?.ownsLiveness?.() === true, handle?.isCompacting?.() === true]);
    vi.spyOn(
      await import("openclaw/plugin-sdk/agent-harness-runtime"),
      "setActiveEmbeddedRun",
    ).mockImplementation((_sessionId, registered) => {
      handle = registered;
      return undefined as never;
    });
    streamMock.consume
      .mockImplementationOnce(async () => {
        record("compacting");
        vi.setSystemTime(Date.now() + 10 * 60_000);
        record("compaction silent for 10 minutes");
        return { sawOutput: false, terminalStatus: "completed" };
      })
      .mockImplementationOnce(
        async (params: { onPromptStarted: (params: { authoritative: boolean }) => void }) => {
          record("before the prompt");
          params.onPromptStarted({ authoritative: true });
          record("prompt started");
          return { sawOutput: false, terminalStatus: "completed" };
        },
      );
    const result = await runAttempt(makeInput({ contextTokenBudget: 100_000 }), continuing(90_000));
    expect(result.terminal).toEqual({ kind: "ok" });
    expect(owned).toEqual([
      ["compacting", true, true],
      ["compaction silent for 10 minutes", true, true],
      ["before the prompt", false, false],
      ["prompt started", true, false],
    ]);
  });

  it("still answers the prompt when the compaction fails", async () => {
    streamMock.consume
      .mockRejectedValueOnce(new Error("compact exploded"))
      .mockResolvedValue({ sawOutput: false, terminalStatus: "completed" });
    const result = await runAttempt(makeInput({ contextTokenBudget: 100_000 }), continuing(90_000));
    expect(result.terminal).toEqual({ kind: "ok" });
    expect(sentTexts()).toHaveLength(2);
  });
});

it("reports live context occupancy from usage_update without fabricating billing counts", async () => {
  streamMock.consume.mockImplementation(
    async (params: { onEvent?: (event: AcpRuntimeEvent) => void }) => {
      params.onEvent?.({
        type: "status",
        text: "usage updated",
        tag: "usage_update",
        used: 0,
        size: 1_048_576,
      });
      params.onEvent?.({
        type: "status",
        text: "usage updated",
        tag: "usage_update",
        used: 42_500,
        size: 1_048_576,
      });
      params.onEvent?.({
        type: "status",
        text: "usage updated",
        tag: "usage_update",
        used: -5,
        size: 1_048_576,
      });
      return { sawOutput: true, terminalStatus: "completed" };
    },
  );
  const result = await runAttempt(makeInput());
  const expected = { state: "available", promptTokens: 42_500, totalTokens: 42_500 };
  expect(result.attemptUsage).toEqual({ contextUsage: expected });
  expect(
    (result.lastAssistant as { usage?: { contextUsage?: unknown } } | undefined)?.usage
      ?.contextUsage,
  ).toEqual(expected);
});

it("forwards matched per-request usage and reasoning tokens into attemptUsage", async () => {
  let turnRequestId = "";
  streamMock.consume.mockImplementation(
    async (params: { turn: { requestId: string }; onEvent?: (event: AcpRuntimeEvent) => void }) => {
      turnRequestId = params.turn.requestId;
      params.onEvent?.({
        type: "status",
        text: "usage updated",
        tag: "usage_update",
        used: 25_750,
        size: 1_048_576,
      });
      return { sawOutput: true, terminalStatus: "completed" };
    },
  );
  const runtime = makeRuntime();
  vi.mocked(runtime.getStatus).mockImplementation(async () =>
    turnRequestId
      ? {
          models: { currentModelId: "test-model", availableModelIds: ["test-model"] },
          usage: {
            perRequest: {
              [turnRequestId]: {
                inputTokens: 1_200,
                outputTokens: 150,
                cachedReadTokens: 24_000,
                cachedWriteTokens: 400,
                thoughtTokens: 320,
              },
            },
          },
        }
      : { models: { currentModelId: "test-model", availableModelIds: ["test-model"] } },
  );
  const result = await runAttempt(makeInput(), runtime);
  expect(result.attemptUsage).toEqual({
    input: 1_200,
    output: 150,
    cacheRead: 24_000,
    cacheWrite: 400,
    total: 25_750,
    reasoningTokens: 320,
    contextUsage: { state: "available", promptTokens: 25_750, totalTokens: 25_750 },
  });
  expect(
    (result.lastAssistant as { usage?: { totalTokens?: number } } | undefined)?.usage?.totalTokens,
  ).toBe(25_750);
});

describe("runAcpHarnessAttempt Antigravity account verification", () => {
  it("fails the turn instead of replying with Google's verification notice", async () => {
    streamMock.consume.mockImplementation(
      async (params: {
        onPromptStarted?: () => Promise<void>;
        onOutputEvent?: (event: Record<string, unknown>) => Promise<void>;
      }) => {
        await params.onPromptStarted?.();
        await params.onOutputEvent?.({
          type: "text_delta",
          stream: "assistant",
          text: "\n⚠ Verification Required\n",
        });
        return { sawOutput: true, terminalStatus: "completed" };
      },
    );
    const onPartialReply = vi.fn();
    const input = makeInput({ onPartialReply });

    const result = await runInHarnessToolAuthorityForTest(input, "acpx", async (prepared) =>
      runAcpHarnessAttempt({
        input: prepared as AgentHarnessAttemptParamsV2,
        runtime: makeRuntime(),
        agent: "antigravity",
        harnessId: "acp-antigravity",
        label: "Antigravity",
        command: ["agy", "acp"],
        generationSignal: new AbortController().signal,
      }),
    );

    expect(result.terminal).toMatchObject({ kind: "failed", source: "prompt" });
    const error = (result.terminal as { error: Error }).error;
    expect(error.message).toContain("HTTP 403");
    expect(error.message).toContain("validation_url");
    expect(error.cause).toBeInstanceOf(ProviderAuthFailure);
    const signIn = error.cause as ProviderAuthFailure;
    expect(signIn.recovery).toBe("wait");
    expect(signIn.message).toContain(
      "Antigravity needs its Google account verified before it can answer.",
    );
    expect(signIn.message).toContain("choose another model or add a fallback model");
    expect(signIn.message).toContain("validation link from Antigravity's log");
    expect(transcriptMock.appendStrict).not.toHaveBeenCalled();
    expect(onPartialReply).not.toHaveBeenCalled();
    expect(result.assistantTexts).toEqual([]);
    expect(result.replayMetadata).toMatchObject({ replaySafe: true });
  });
});

it("shows native tool calls live and records each call and result before the reply", async () => {
  streamMock.consume.mockImplementation(
    async (params: {
      onPromptStarted?: () => void;
      onOutputEvent: (event: AcpRuntimeEvent) => Promise<void>;
    }) => {
      params.onPromptStarted?.();
      const read = {
        type: "tool_call" as const,
        toolCallId: "call-1",
        kind: "read" as const,
        title: "File note.txt",
        rawInput: { Path: "/w/note.txt" },
      };
      await params.onOutputEvent({ ...read, text: "File note.txt", status: "in_progress" });
      await params.onOutputEvent({
        type: "tool_call",
        toolCallId: "call-2",
        kind: "execute",
        title: "sleep 60",
        text: "sleep 60",
        status: "in_progress",
      });
      await params.onOutputEvent({
        ...read,
        text: "File note.txt (completed)",
        status: "completed",
        content: [{ type: "content", content: { type: "text", text: "1: TOOLMARK" } }],
      });
      await params.onOutputEvent({ type: "text_delta", stream: "output", text: "TOOLMARK" });
      return { sawOutput: true, terminalStatus: "completed" };
    },
  );
  const onAgentEvent = vi.fn();
  const result = await runAttempt(makeInput({ onAgentEvent }));
  expect(result.terminal.kind).toBe("ok");
  expect(
    onAgentEvent.mock.calls
      .filter(([event]) => event.stream === "tool")
      .map(([event]) => [event.data.phase, event.data.toolCallId, event.data.isError]),
  ).toEqual([
    ["start", "call-1", undefined],
    ["start", "call-2", undefined],
    ["result", "call-1", false],
    ["result", "call-2", true],
  ]);
  const written = transcriptMock.appendStrict.mock.calls.map(([call]) => call.message);
  expect(written).toEqual([
    expect.objectContaining({
      role: "assistant",
      content: [
        { type: "toolCall", id: "call-1", name: "read", arguments: { Path: "/w/note.txt" } },
      ],
    }),
    expect.objectContaining({
      role: "toolResult",
      toolCallId: "call-1",
      isError: false,
      content: [{ type: "text", text: "1: TOOLMARK" }],
    }),
    expect.objectContaining({ role: "assistant", content: [{ type: "text", text: "TOOLMARK" }] }),
  ]);
});
