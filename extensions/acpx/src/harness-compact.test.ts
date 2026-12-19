import { inspect } from "node:util";
import type { AcpRuntimeEvent } from "acpx/runtime";
import type {
  AgentHarnessAttemptParamsV2,
  AgentHarnessCompactParams,
  AgentMessage,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import {
  createPluginRuntimeMock,
  runInHarnessToolAuthorityForTest,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { createOpenClawTestState, type OpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AcpRuntimeHandle } from "../runtime-api.js";
import { runAcpHarnessAttempt } from "./harness-attempt.js";
import { lastRecordedRequestId, sendAcpCompact } from "./harness-compact.js";
import { createAcpAgentHarness } from "./harness.js";
import type { CompleteAcpRuntime } from "./runtime-proxy.js";

type TurnParams = {
  turn: {
    text: string;
    requestId: string;
    onPermissionRequest?: (request: unknown) => Promise<{ outcome: string }>;
  };
  onPromptStarted?: (params: { authoritative: boolean }) => Promise<void> | void;
  onEvent?: (event: AcpRuntimeEvent) => Promise<void> | void;
  onOutputEvent?: (event: Record<string, unknown>) => Promise<void>;
};

const streamMock = vi.hoisted(() => ({ consume: vi.fn() }));
vi.mock("openclaw/plugin-sdk/acp-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/acp-runtime")>();
  return { ...actual, consumeAcpTurnStream: streamMock.consume };
});
const sessionMock = vi.hoisted(() => ({ entries: [] as unknown[] }));
vi.mock("openclaw/plugin-sdk/agent-sessions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/agent-sessions")>();
  return {
    ...actual,
    SessionManager: {
      openModelContextAsync: async () => ({
        getBranch: () => sessionMock.entries,
        buildSessionContext: () => ({ messages: [] as AgentMessage[] }),
      }),
    },
  };
});
vi.mock("openclaw/plugin-sdk/session-transcript-runtime", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("openclaw/plugin-sdk/session-transcript-runtime")>();
  return {
    ...actual,
    appendSessionTranscriptMessageByIdentityStrict: async (params: {
      agentId: string;
      sessionId: string;
      sessionKey: string;
      storePath: string;
      message: AgentMessage;
    }) => ({
      kind: "result" as const,
      result: { message: params.message, anchor: { ...params, entryId: "assistant-entry" } },
    }),
  };
});

const usage = (used: number) =>
  ({
    type: "status",
    text: "usage",
    tag: "usage_update",
    used,
    size: 1_000_000,
  }) as AcpRuntimeEvent;

let testState: OpenClawTestState;
let sessionCounter = 0;
let sessionId = "";
let prompts: string[] = [];

beforeEach(async () => {
  testState = await createOpenClawTestState({ prefix: "acpx-compact-", applyEnv: true });
  sessionId = `session-${++sessionCounter}`;
  prompts = [];
  sessionMock.entries = [];
  streamMock.consume.mockReset();
  streamMock.consume.mockImplementation(async (params: TurnParams) => {
    prompts.push(params.turn.text);
    await params.onPromptStarted?.({ authoritative: true });
    const compact = params.turn.text === "/compact";
    await params.onEvent?.(usage(154_000));
    if (!compact) {
      await params.onOutputEvent?.({ type: "text_delta", stream: "assistant", text: "done" });
    }
    return { sawOutput: true, terminalStatus: "completed" };
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await testState.cleanup();
});

function makeRuntime(
  lastRequestId?: string,
  commands: Array<{ name: string; hasInput?: boolean }> = [{ name: "compact" }],
): CompleteAcpRuntime {
  return {
    ensureSession: vi.fn(async () => ({ sessionKey: "native" })),
    advertisesHttpMcp: vi.fn(async () => false),
    advertisesAntigravity: vi.fn(async () => false),
    advertisesSystemPromptAppend: vi.fn(async () => false),
    getCapabilities: vi.fn(async () => ({ controls: [], steer: false })),
    findSession: vi.fn(async () => ({ sessionKey: "native" })),
    getStatus: vi.fn(async () => ({
      models: { currentModelId: "test-model" },
      lastRequestId,
      availableCommands: commands,
    })),
    setModel: vi.fn(async () => {}),
  } as unknown as CompleteAcpRuntime;
}

const harness = { agent: "fixture", harnessId: "acp-fixture", label: "Fixture ACP" };

async function compactSession(runtime: CompleteAcpRuntime, focus?: string) {
  const handle = { sessionKey: "native" } as unknown as AcpRuntimeHandle;
  return await sendAcpCompact({
    runtime,
    handle,
    sessionId,
    tokensBefore: 120_000,
    label: harness.label,
    focus,
    assertActive: () => {},
  });
}

const UNREACHED_ATTEMPT_DEADLINE_MS = 2 ** 31 - 1;
async function runTurn(runtime: CompleteAcpRuntime) {
  const input = {
    agentId: "agent-1",
    config: {},
    hostCapabilities: {
      assertActive: () => {},
      requestApproval: vi.fn(),
      waitForApproval: vi.fn(),
    },
    model: { api: "acp", id: "test-model", contextWindow: 1_000_000 },
    modelId: "test-model",
    prompt: "next question",
    provider: "acpx",
    runId: "run-1",
    sessionFile: "session.json",
    sessionId,
    sessionKey: "agent:agent-1:main",
    timeoutMs: UNREACHED_ATTEMPT_DEADLINE_MS,
    userTurnTranscriptRecorder: {
      hasPersisted: () => true,
      isBlocked: () => false,
      getAdmissionReceipt: () => ({ entryId: "user-entry-2" }),
      resolveMessage: async () => undefined,
      persistApproved: async () => {},
    },
    workspaceDir: testState.workspaceDir,
  } as unknown as AgentHarnessAttemptParamsV2;
  const result = await runInHarnessToolAuthorityForTest(input, "acpx", async (prepared) =>
    runAcpHarnessAttempt({
      input: prepared as AgentHarnessAttemptParamsV2,
      runtime,
      ...harness,
      command: ["fixture"],
      generationSignal: new AbortController().signal,
    }),
  );
  expect(streamMock.consume, inspect(result.terminal)).toHaveBeenCalledOnce();
  return result;
}

function afterCompact(): CompleteAcpRuntime {
  sessionMock.entries = [
    {
      type: "message",
      id: "assistant-entry-1",
      message: { role: "assistant", idempotencyKey: "user-entry-1:acp:r1:acp:assistant" },
    },
  ];
  return makeRuntime("user-entry-1:acp:r1:acp-compact:c1");
}

describe("ACP native compaction", () => {
  it("sends the agent's own /compact and reports it as not confirmed, with the agent's size before", async () => {
    const result = await compactSession(makeRuntime("user-entry-1:acp:r1"));

    expect(prompts).toEqual(["/compact"]);
    const sent = streamMock.consume.mock.calls[0]?.[0] as TurnParams;
    expect(lastRecordedRequestId(sent.turn.requestId)).toBe("user-entry-1:acp:r1");
    expect(result).toMatchObject({
      ok: true,
      compacted: false,
      result: { tokensBefore: 154_000 },
    });
    expect(result.reason).toContain("does not confirm compaction");
    expect(result.result?.tokensAfter).toBeUndefined();
  });

  it("refuses tool permissions and does not claim a compact that needed one", async () => {
    streamMock.consume.mockImplementationOnce(async (params: TurnParams) => {
      prompts.push(params.turn.text);
      const answer = await params.turn.onPermissionRequest?.({});
      expect(answer).toEqual({ outcome: "reject_once" });
      return { sawOutput: true, terminalStatus: "completed" };
    });
    const result = await compactSession(makeRuntime("user-entry-1:acp:r1"));
    expect(prompts).toEqual(["/compact"]);
    expect(result).toMatchObject({ ok: false, compacted: false });
  });

  it("passes /compact focus text when the agent's command takes input", async () => {
    await compactSession(
      makeRuntime("user-entry-1:acp:r1", [{ name: "compact", hasInput: true }]),
      "API",
    );
    await compactSession(makeRuntime("user-entry-1:acp:r1"), "API");
    expect(prompts).toEqual(["/compact API", "/compact"]);
  });

  it("says so when the agent offers no compact command", async () => {
    const result = await compactSession(makeRuntime("user-entry-1:acp:r1", []));
    expect(prompts).toEqual([]);
    expect(result).toMatchObject({ ok: false, compacted: false });
    expect(result.reason).toContain("does not offer a compact command");
  });

  it("reports a timeout when the agent's status read outlives the deadline", async () => {
    const runtime = makeRuntime("user-entry-1:acp:r1");
    const timer = new AbortController();
    vi.mocked(runtime.getStatus).mockImplementationOnce(async () => {
      timer.abort(new DOMException("deadline", "TimeoutError"));
      throw timer.signal.reason;
    });
    const result = await sendAcpCompact({
      runtime,
      handle: { sessionKey: "native" } as unknown as AcpRuntimeHandle,
      sessionId,
      label: harness.label,
      signal: timer.signal,
      assertActive: () => {},
    });
    expect(prompts).toEqual([]);
    expect(result).toMatchObject({ ok: false, compacted: false });
    expect(result.reason).toContain("timed out");
  });

  it("has nothing to do before the first turn", async () => {
    const result = await compactSession(makeRuntime(undefined));
    expect(prompts).toEqual([]);
    expect(result).toMatchObject({ ok: true, compacted: false });
  });

  it("invokes onCompactDispatched before streaming (including thrown stream failures) and skips it on no-ops", async () => {
    const onCompactDispatched = vi.fn();
    const handle = { sessionKey: "native" } as unknown as AcpRuntimeHandle;

    await sendAcpCompact({
      runtime: makeRuntime(undefined),
      handle,
      sessionId,
      label: harness.label,
      assertActive: () => {},
      onCompactDispatched,
    });
    await sendAcpCompact({
      runtime: makeRuntime("user-entry-1:acp:r1", []),
      handle,
      sessionId,
      label: harness.label,
      assertActive: () => {},
      onCompactDispatched,
    });
    expect(onCompactDispatched).not.toHaveBeenCalled();

    const order: string[] = [];
    onCompactDispatched.mockImplementation(async () => {
      order.push("dispatched");
    });
    streamMock.consume.mockImplementationOnce(async (params: TurnParams) => {
      order.push("stream");
      prompts.push(params.turn.text);
      await params.onEvent?.({
        type: "status",
        text: "compacting",
        compaction: { status: "completed" },
      } as AcpRuntimeEvent);
      throw new Error("stream dropped after compact");
    });

    await expect(
      sendAcpCompact({
        runtime: makeRuntime("user-entry-1:acp:r1"),
        handle,
        sessionId,
        label: harness.label,
        assertActive: () => {},
        onCompactDispatched,
      }),
    ).rejects.toThrow("stream dropped after compact");
    expect(onCompactDispatched).toHaveBeenCalledTimes(1);
    expect(order).toEqual(["dispatched", "stream"]);
  });

  it("continues the chat after the agent compacted it", async () => {
    await runTurn(afterCompact());
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("next question");
  });
});

describe("Antigravity compaction session", () => {
  it.each([
    { turns: "unrestricted", policy: {}, variant: "" },
    {
      turns: "restricted",
      policy: { nativeToolSurface: "host-isolated" },
      variant: ":contained",
    },
    {
      turns: "safe-denied",
      policy: {
        nativeToolSurface: "unrestricted",
        pluginHarnessToolPolicySafeDeniedTools: ["run_command"],
      },
      variant: ":contained",
    },
  ])("compacts the agent session its $turns turns use", async ({ policy, variant }) => {
    const runtime: CompleteAcpRuntime = {
      ...makeRuntime("user-entry-1:acp:r1"),
      findSession: async (input) => ({ sessionKey: input.sessionKey }) as AcpRuntimeHandle,
    };
    const deleteBinding = vi.fn(async () => {});
    const antigravity = createAcpAgentHarness({
      agent: "antigravity",
      label: "Antigravity",
      isEnabled: () => true,
      shutdown: () => {},
      api: createTestPluginApi({
        id: "acpx",
        pluginConfig: { agents: { antigravity: { command: process.execPath } } },
        runtime: createPluginRuntimeMock({
          state: {
            openKeyedStoreV2: () =>
              ({
                lookup: async () => undefined,
                register: async () => {},
                delete: deleteBinding,
              }) as never,
          },
        }),
      }),
      getRuntime: async () => runtime,
    });
    await antigravity.compact?.({
      agentId: "main",
      sessionId,
      sessionKey: "agent:main:main",
      sessionFile: "session.json",
      workspaceDir: testState.workspaceDir,
      config: {},
      hostCapabilities: { assertActive: () => {} },
      ...policy,
    } as unknown as AgentHarnessCompactParams<2>);
    expect(prompts).toEqual(["/compact"]);
    const sent = streamMock.consume.mock.calls[0]?.[0] as {
      turn: { handle: AcpRuntimeHandle & { bridgeSession?: { contained?: boolean } } };
    };
    expect(sent.turn.handle.sessionKey).toBe(
      `agent:main:harness:acp-antigravity:${sessionId}${variant}`,
    );
    expect(sent.turn.handle.bridgeSession?.contained).toBe(variant ? true : undefined);
    expect(deleteBinding).toHaveBeenCalledWith(
      `agent:main:harness:acp-antigravity:${sessionId}${variant}`,
    );
  });
});
