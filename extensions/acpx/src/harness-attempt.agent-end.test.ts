import assert from "node:assert/strict";
import type { AcpRuntimeEvent } from "acpx/runtime";
import { IMAGE_BLOCK_TOKENS } from "openclaw/plugin-sdk/agent-core";
import type {
  AgentHarnessAttemptParamsV2,
  AgentMessage,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { buildSessionContext } from "openclaw/plugin-sdk/agent-sessions";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "openclaw/plugin-sdk/hook-runtime";
import {
  createMockPluginRegistry,
  runInHarnessToolAuthorityForTest,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { createOpenClawTestState, type OpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runAcpHarnessAttempt } from "./harness-attempt.js";
import type { CompleteAcpRuntime } from "./runtime-proxy.js";

const streamMock = vi.hoisted(() => ({
  consume: vi.fn(),
}));
vi.mock("openclaw/plugin-sdk/acp-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/acp-runtime")>();
  return { ...actual, consumeAcpTurnStream: streamMock.consume };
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

let testState: OpenClawTestState;
const snapshotMessages: AgentMessage[] = [{ role: "user", content: "hello", timestamp: 1 }];

beforeEach(async () => {
  testState = await createOpenClawTestState({ prefix: "acpx-agent-end-", applyEnv: true });
  resetGlobalHookRunner();
  streamMock.consume.mockReset();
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

  it("bounds oversized prior transcript history in the first ACP turn prompt", async () => {
    const priorEntries = Array.from({ length: 60 }, (_, idx) => ({
      id: `entry-${idx}`,
      parentId: idx > 0 ? `entry-${idx - 1}` : null,
      type: "message" as const,
      message:
        idx % 2 === 0
          ? {
              role: "user" as const,
              content: [
                {
                  type: "text" as const,
                  text: `Historical user turn ${idx}: ${"u".repeat(3_000)}`,
                },
                { type: "image" as const, data: "B".repeat(50_000), mimeType: "image/png" },
              ],
              timestamp: idx,
            }
          : {
              role: "assistant" as const,
              content: [
                { type: "thinking" as const, thinking: `private thought ${"t".repeat(10_000)}` },
                {
                  type: "text" as const,
                  text: `Historical assistant turn ${idx}: ${"a".repeat(3_000)}`,
                },
              ],
              timestamp: idx,
            },
    }));
    sessionMock.openModelContext.mockResolvedValueOnce({
      getBranch: () => priorEntries,
      buildSessionContext: () => ({ messages: priorEntries.map((entry) => entry.message) }),
    });
    let capturedPrompt = "";
    streamMock.consume.mockImplementation(
      async (params: {
        turn: { text: string };
        onOutputEvent?: (event: Record<string, unknown>) => Promise<void>;
      }) => {
        capturedPrompt = params.turn.text;
        await params.onOutputEvent?.({
          type: "text_delta",
          stream: "assistant",
          text: "Bounded OK",
        });
        return { sawOutput: true, terminalStatus: "completed" };
      },
    );

    const result = await runAttempt(makeInput({ prompt: "Latest user question" }));

    expect(result.terminal).toEqual({ kind: "ok" });
    const sections = capturedPrompt.split(
      /\n\n(?=Conversation context before this turn:\n|Current turn:\n)/u,
    );
    const contextSection = sections.find((s) =>
      s.startsWith("Conversation context before this turn:\n"),
    );
    expect(contextSection).toBeDefined();
    const jsonPayload = contextSection!.slice("Conversation context before this turn:\n".length);
    expect(jsonPayload).not.toContain("\n");
    expect(jsonPayload.length).toBeLessThanOrEqual(80_000);
    expect(jsonPayload).not.toContain("private thought");
    expect(jsonPayload).not.toContain("BBBBBB");
    expect(jsonPayload).toContain("Historical assistant turn 59:");
    expect(jsonPayload).not.toContain("Historical user turn 0:");
    expect(JSON.parse(jsonPayload)[0]).toEqual({
      note: "Earlier conversation messages were omitted to stay within the context budget.",
    });
  });

  it("keeps the compaction summary of a compacted chat in the first ACP turn prompt", async () => {
    const timestamp = "2026-12-07T00:00:00.000Z";
    const entries = [
      {
        type: "message" as const,
        id: "fact",
        parentId: null,
        timestamp,
        message: {
          role: "user" as const,
          content: "Remember: deploy region is us-west-2",
          timestamp: 1,
        },
      },
      ...Array.from({ length: 3 }, (_, idx) => ({
        type: "message" as const,
        id: `old-${idx}`,
        parentId: idx === 0 ? "fact" : `old-${idx - 1}`,
        timestamp,
        message: {
          role: "user" as const,
          content: `Old turn ${idx} ${"o".repeat(4_000)}`,
          timestamp: 2,
        },
      })),
      {
        type: "compaction" as const,
        id: "compaction",
        parentId: "old-2",
        timestamp,
        summary: "## Decisions\nDeploy region is us-west-2.",
        firstKeptEntryId: "kept",
        tokensBefore: 57_000,
      },
      {
        type: "message" as const,
        id: "kept",
        parentId: "compaction",
        timestamp,
        message: { role: "user" as const, content: "Continue the deployment", timestamp: 3 },
      },
    ];
    sessionMock.openModelContext.mockResolvedValueOnce({
      getBranch: () => entries,
      buildSessionContext: () => buildSessionContext(entries as never),
    });
    let capturedPrompt = "";
    streamMock.consume.mockImplementation(
      async (params: {
        turn: { text: string };
        onOutputEvent?: (event: Record<string, unknown>) => Promise<void>;
      }) => {
        capturedPrompt = params.turn.text;
        await params.onOutputEvent?.({ type: "text_delta", stream: "assistant", text: "OK" });
        return { sawOutput: true, terminalStatus: "completed" };
      },
    );

    const result = await runAttempt(makeInput({ prompt: "Which region?" }));

    expect(result.terminal).toEqual({ kind: "ok" });
    const marker = "Conversation context before this turn:\n";
    const contextSection = capturedPrompt
      .split(/\n\n(?=Conversation context before this turn:\n|Current turn:\n)/u)
      .find((section) => section.startsWith(marker));
    expect(contextSection).toBeDefined();
    const parsed = JSON.parse(contextSection!.slice(marker.length));
    expect(parsed[0]).toEqual({
      role: "compactionSummary",
      content: "## Decisions\nDeploy region is us-west-2.",
    });
    expect(parsed.at(-1)).toEqual({ role: "user", content: "Continue the deployment" });
    expect(JSON.stringify(parsed)).not.toContain("Old turn");
  });
});

it("sends saved images to a fresh native session without replaying them on continuation", async () => {
  const historical: AgentMessage = { role: "user", content: "Earlier screenshot", timestamp: 1 };
  const savedImage = { type: "image" as const, mimeType: "image/png", data: "saved-image" };
  const currentImage = { ...savedImage, data: "current-image" };
  const input = makeInput({
    images: [currentImage],
    model: { api: "acp", id: "test-model" },
  });
  input.hostCapabilities = {
    ...input.hostCapabilities,
    prepareBoundedSeed: async () => [historical],
    prepareContextMedia: async ({ maxChars }) => {
      assert(Number.isFinite(maxChars) && maxChars > 0);
      return { text: "Saved screenshot", images: [savedImage] };
    },
  };
  streamMock.consume.mockResolvedValue({ sawOutput: false, terminalStatus: "completed" });
  const runtime = makeRuntime();
  await runAttempt(input, runtime);
  const first = streamMock.consume.mock.calls[0]?.[0];
  assert(first, "The first prompt must reach the ACP boundary");
  expect(first.turn.attachments).toEqual([
    { data: "saved-image", mediaType: "image/png" },
    { data: "current-image", mediaType: "image/png" },
  ]);
  expect(first.turn.text).toContain("Earlier screenshot");

  vi.mocked(runtime.getStatus).mockResolvedValue({
    models: { currentModelId: "test-model", availableModelIds: ["test-model"] },
    lastRequestId: "previous-user:acp:completed",
  });
  sessionMock.openModelContext.mockResolvedValue({
    getBranch: () => [{ type: "message", id: "previous-user", message: historical }],
    buildSessionContext: () => ({ messages: [historical] }),
  });
  await runAttempt(
    { ...input, images: undefined, userTurnTranscriptRecorder: makeRecorder() },
    runtime,
  );
  const continuation = streamMock.consume.mock.calls[1]?.[0];
  assert(continuation, "The continuation must reach the ACP boundary");
  expect(continuation.turn.attachments).toBeUndefined();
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
