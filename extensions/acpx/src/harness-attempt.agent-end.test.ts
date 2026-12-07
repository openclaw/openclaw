import assert from "node:assert/strict";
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
