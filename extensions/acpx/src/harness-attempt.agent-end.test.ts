import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import type { AcpRuntimeEvent, AcpRuntimeTurnResult } from "acpx/runtime";
import type { consumeAcpTurnStream } from "openclaw/plugin-sdk/acp-runtime";
import { estimateTokens, IMAGE_BLOCK_TOKENS } from "openclaw/plugin-sdk/agent-core";
import {
  type AgentHarnessAttemptParamsV2,
  type AgentMessage,
  buildAgentRuntimePlan,
  onAgentEvent as subscribeAgentEvent,
  type setActiveEmbeddedRun,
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
import { ACPX_STALE_HANDLE, AcpRuntimeError } from "../runtime-api.js";
import { runAcpHarnessAttempt } from "./harness-attempt.js";
import {
  ownerAgentScript,
  promptJson,
  withProcessRuntime,
} from "./runtime-process.test-support.js";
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

const actualStream = await vi.importActual<typeof import("openclaw/plugin-sdk/acp-runtime")>(
  "openclaw/plugin-sdk/acp-runtime",
);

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

const handoffMock = vi.hoisted(() => ({ emit: vi.fn() }));
vi.mock("openclaw/plugin-sdk/agent-harness-session-runtime", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("openclaw/plugin-sdk/agent-harness-session-runtime")>();
  return { ...actual, emitContextHandoff: handoffMock.emit };
});

const containedMock = vi.hoisted(() => ({ prepare: vi.fn() }));
vi.mock("./agy-contained.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./agy-contained.js")>();
  return { ...actual, prepareAgyContainedLaunch: containedMock.prepare };
});

const nativeLaunchMock = vi.hoisted(() => ({ resolve: vi.fn() }));
vi.mock("./native-cli-launch.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./native-cli-launch.js")>();
  return { ...actual, resolveNativeCliLaunch: nativeLaunchMock.resolve };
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
  nativeLaunchMock.resolve
    .mockReset()
    .mockImplementation((agentId: string) =>
      agentId === "antigravity"
        ? { argv: ["agy", "acp"], signInCommand: [], updateCommand: [] }
        : undefined,
    );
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

function usageUpdate(used: number): AcpRuntimeEvent {
  return { type: "status", text: "usage updated", tag: "usage_update", used, size: 1_048_576 };
}

async function captureActiveRun(
  capture: (handle: Parameters<typeof setActiveEmbeddedRun>[1]) => void,
) {
  vi.spyOn(
    await import("openclaw/plugin-sdk/agent-harness-runtime"),
    "setActiveEmbeddedRun",
  ).mockImplementation((_sessionId, registered) => {
    capture(registered);
    return undefined;
  });
}

function makeRecorder() {
  let persisted = false;
  return {
    hasPersisted: () => persisted,
    isBlocked: () => false,
    getAdmissionReceipt: () => ({ entryId: "user-entry-1" }),
    resolveMessage: async () => undefined,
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

function makeRuntime() {
  const ensureSession = vi.fn<CompleteAcpRuntime["ensureSession"]>(async () => ({
    sessionKey: "native-session-1",
    runtimeSessionName: "native-session-1",
    backend: "acpx",
  }));
  return Object.assign(
    {
      advertisesHttpMcp: vi.fn(async () => false),
      advertisesAntigravity: vi.fn(async () => false),
      advertisesSystemPromptAppend: vi.fn(async () => false),
      getCapabilities: vi.fn(async () => ({ controls: [], steer: false })),
      getStatus: vi.fn(async () => ({ models: { currentModelId: "test-model" } })),
      setModel: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
      shutdown: vi.fn(async () => {}),
    } as unknown as Omit<CompleteAcpRuntime, "ensureSession">,
    { ensureSession },
  );
}

async function runAttempt(
  input: AgentHarnessAttemptParamsV2,
  runtime: CompleteAcpRuntime = makeRuntime(),
  command = ["fixture"],
  agent = "fixture",
  promptTextLimitBytes?: number,
) {
  return await runInHarnessToolAuthorityForTest(input, "acpx", async (prepared) =>
    runAcpHarnessAttempt({
      input: prepared as AgentHarnessAttemptParamsV2,
      runtime,
      agent,
      harnessId: `acp-${agent}`,
      label: "Fixture ACP",
      command,
      generationSignal: new AbortController().signal,
      ...(promptTextLimitBytes ? { promptTextLimitBytes } : {}),
    }),
  );
}

it("refreshes ACP profile and hook instructions across review mode, compaction and cold resume", async () => {
  await withProcessRuntime("acpx-profile", async ({ runtime, create, store, directory }) => {
    streamMock.consume.mockImplementation(actualStream.consumeAcpTurnStream);
    let replace = false;
    let rule = 0;
    initializeGlobalHookRunner(
      createMockPluginRegistry([
        {
          hookName: "before_prompt_build",
          handler: () => ({
            prependSystemContext: `PRE-RULE-${rule}`,
            appendSystemContext: `POST-RULE-${rule}`,
            ...(replace ? { systemPrompt: "REPLACEMENT-RULE" } : {}),
          }),
        },
      ]),
    );
    const command = [
      process.execPath,
      ownerAgentScript,
      directory,
      "--model-controls",
      "--offer-compact",
    ];
    const entries: { type: "message"; id: string; message: AgentMessage }[] = [];
    sessionMock.openModelContext.mockImplementation(async () => ({
      getBranch: () => entries.slice(),
      buildSessionContext: () => ({ messages: entries.map((entry) => entry.message) }),
    }));
    let current = runtime;
    let nativeId: string | undefined;
    const seen: string[] = [];
    const turn = async (n: number, profile: string) => {
      rule = n;
      const prompt = `TURN-${n}`;
      const config = { agents: { defaults: { modelProfile: profile } } };
      const entryId = `user-${n}`;
      const recorder = Object.assign(makeRecorder(), { getAdmissionReceipt: () => ({ entryId }) });
      const input = makeInput({
        config,
        contextTokenBudget: 100_000,
        model: { api: "acp", id: "selected", contextWindow: 100_000 },
        modelId: "selected",
        prompt,
        runId: `run-${n}`,
        extraSystemPrompt: "CALLER-RULE",
        userTurnTranscriptRecorder: recorder,
        timeoutMs: 20_000,
      });
      input.runtimePlan = buildAgentRuntimePlan({
        config,
        agentId: input.agentId,
        provider: input.provider,
        modelId: input.modelId,
        model: input.model,
        harnessRuntime: "acp-fixture",
        workspaceDir: input.workspaceDir,
      });
      expect(input.runtimePlan.modelProfile?.resolved.profileId).toBe(profile);
      const result = await runAttempt(input, current, command);
      expect(result.terminal).toEqual({ kind: "ok" });
      expect(transcriptMock.appendStrict).toHaveBeenCalledTimes(n);
      const assistant = result.currentAttemptAssistant;
      assert(assistant);
      entries.push(
        { type: "message", id: entryId, message: { role: "user", content: prompt, timestamp: n } },
        { type: "message", id: `assistant-${n}`, message: assistant },
      );
      if (n === 1) {
        expect(result.attemptUsage).toMatchObject({
          input: 20,
          output: 4,
          cacheRead: 12,
          cacheWrite: 3,
          contextUsage: { state: "available", promptTokens: 90_000 },
        });
      } else {
        expect(result.attemptUsage ?? {}).not.toHaveProperty("cacheRead");
        expect(result.attemptUsage ?? {}).not.toHaveProperty("cacheWrite");
        expect(assistant).toMatchObject({
          usage: { cacheRead: 0, cacheTelemetry: { state: "unavailable" } },
        });
      }
      const record = await store.load("agent:agent-1:harness:acp-fixture:session-1");
      assert(record?.acpSessionId);
      nativeId ??= record.acpSessionId;
      expect(record.acpSessionId).toBe(nativeId);
      const peer: { history: string[]; currentModelId: string; loadedMcpServers?: unknown } =
        JSON.parse(await fs.readFile(path.join(directory, `${nativeId}.json`), "utf8"));
      expect(peer.currentModelId).toBe("selected");
      if (n === 2) {
        seen.push("/compact");
      }
      expect(peer.history.slice(0, -1)).toEqual(seen);
      const text = peer.history.at(-1);
      assert(text);
      const guidance =
        profile === "openclaw/gpt-5"
          ? ["Warm, collaborative, quietly supportive teammate.", "<persona_latch>"]
          : [];
      expect(
        text.match(
          /(?:PRE|POST)-RULE(?:-\d+)?|CALLER-RULE|REPLACEMENT-RULE|<persona_latch>|Warm, collaborative, quietly supportive teammate\.|TURN-\d+/gu,
        ),
      ).toEqual([
        `PRE-RULE-${n}`,
        ...(replace ? ["REPLACEMENT-RULE"] : [...guidance, "CALLER-RULE"]),
        `POST-RULE-${n}`,
        prompt,
      ]);
      expect(text.endsWith(`Current turn:\n${prompt}`)).toBe(true);
      seen.push(text);
      return peer;
    };

    const ensure = vi.spyOn(runtime, "ensureSession");
    await turn(1, "openclaw/base");
    const handle = await ensure.mock.results[0]!.value;
    await runtime.setMode({ handle, mode: "review" });
    expect(await turn(2, "openclaw/gpt-5")).toMatchObject({
      promptModes: ["normal", "review", "review"],
    });
    await runtime.setMode({ handle, mode: "normal" });
    expect(await turn(3, "openclaw/base")).toMatchObject({
      promptModes: ["normal", "review", "review", "normal"],
    });
    await turn(4, "openclaw/gpt-5");
    await runtime.shutdown();
    current = create();
    expect((await turn(5, "openclaw/base")).loadedMcpServers).toBeDefined();
    replace = true;
    await turn(6, "openclaw/gpt-5");
  });
}, 25_000);

it.each([false, true])(
  "rejected native preflight releases only its unadopted worker (adopted=%s)",
  async (adopted) => {
    const spawned: string[] = [],
      exited: string[] = [];
    await withProcessRuntime(
      "acpx-rejected-preflight",
      async ({ runtime, directory, store }) => {
        const ensure = vi.spyOn(runtime, "ensureSession");
        vi.spyOn(runtime, "advertisesHttpMcp").mockImplementationOnce(async () => {
          if (adopted) {
            await runtime.ensureSession({
              ...ensure.mock.calls[0]![0],
              onPreflightRelease: undefined,
            });
          }
          throw new Error("fixture capability failure");
        });
        const result = await runAttempt(makeInput(), runtime, [
          process.execPath,
          ownerAgentScript,
          directory,
          "--model-controls",
        ]);
        expect(result.terminal).toMatchObject({
          kind: "failed",
          error: { message: "fixture capability failure" },
        });
        expect(streamMock.consume).not.toHaveBeenCalled();
        const handle = await ensure.mock.results[0]!.value;
        const record = await store.load(handle.acpxRecordId!);
        expect(record?.acpSessionId).toBe(handle.backendSessionId);
        expect(record?.closed).not.toBe(true);
        expect(record?.lastPromptAt).toBeUndefined();
        expect(spawned).toHaveLength(1);
        expect(exited).toEqual(adopted ? [] : spawned);
        if (adopted) {
          const borrowed = await ensure.mock.results[1]!.value;
          expect((await promptJson(runtime, borrowed, "still here")).history).toEqual([
            "still here",
          ]);
          expect(spawned).toHaveLength(1);
        }
      },
      {
        processLifecycle: {
          onSpawned: (child) => {
            spawned.push(child.launchId);
          },
          onExit: (child) => {
            exited.push(child.launchId);
          },
        },
      },
    );
  },
  25000,
);

it("releases the probe before reattachment and the attached admission on abort", async () => {
  const live = new Set<string>();
  let launches = 0;
  await withProcessRuntime(
    "acpx-abort-reattachment",
    async ({ runtime, directory }) => {
      const abort = new AbortController();
      const ensure = runtime.ensureSession.bind(runtime);
      const lifecycle: string[] = [];
      let admissions = 0;
      vi.spyOn(runtime, "ensureSession").mockImplementation(async (input) => {
        const admission = ++admissions;
        lifecycle.push(`ensure:${admission}`);
        const handle = await ensure({
          ...input,
          onPreflightRelease: (release) =>
            input.onPreflightRelease?.(async () => {
              await release();
              lifecycle.push(`released:${admission}`);
            }),
        });
        if (admission === 2) {
          abort.abort();
        }
        return handle;
      });
      const result = await runAttempt(
        withTools(makeInput({ abortSignal: abort.signal, modelId: "selected" })),
        runtime,
        [process.execPath, ownerAgentScript, directory, "--http-mcp", "--model-controls"],
      );
      expect(result.terminal.kind).toBe("aborted");
      expect(lifecycle).toEqual(["ensure:1", "released:1", "ensure:2", "released:2"]);
      expect(streamMock.consume).not.toHaveBeenCalled();
      expect(toolsMock.close).toHaveBeenCalledTimes(1);
      expect(launches).toBeGreaterThan(0);
      expect(live.size).toBe(0);
    },
    {
      processLifecycle: {
        onSpawned: ({ launchId }) => {
          launches++;
          live.add(launchId);
        },
        onExit: ({ launchId }) => {
          live.delete(launchId);
        },
      },
    },
  );
}, 25000);

it.each([true, false])(
  "re-probes speculative native tools before retry (supported=%s)",
  async (supported) => {
    const runtime = toolsRuntime();
    runtime.advertisesHttpMcp.mockResolvedValueOnce(true).mockResolvedValue(supported);
    runtime.ensureSession
      .mockImplementationOnce(runtime.ensureSession.getMockImplementation()!)
      .mockRejectedValueOnce(
        new AcpRuntimeError("ACP_TURN_FAILED", "stale", { detailCode: ACPX_STALE_HANDLE }),
      );
    const first = loopback("first");
    const close = vi.fn(async () => undefined);
    toolsMock.open
      .mockResolvedValueOnce({ ...first, close })
      .mockResolvedValueOnce(loopback("second"));
    streamMock.consume.mockImplementationOnce(async () => {
      expect(close).toHaveBeenCalledTimes(1);
      return { terminalStatus: "completed" };
    });
    const result = await runToolsTurn(makeInput(), runtime);
    expect(result.terminal.kind).toBe("ok");
    const calls = runtime.ensureSession.mock.calls;
    expect(calls).toHaveLength(supported ? 4 : 3);
    expect(calls[2]?.[0]).toMatchObject({
      bridgeSession: expect.not.objectContaining({ mcpServers: expect.anything() }),
    });
    expect(toolsMock.open).toHaveBeenCalledTimes(supported ? 2 : 1);
    expect(close).toHaveBeenCalledTimes(1);
    expect(streamMock.consume).toHaveBeenCalledTimes(1);
  },
);
it.each([
  ["healthy", 1, 1, 0, "ok", true],
  ["stale setup and submit", 2, 1, 0, "failed", true],
  ["transport after stale setup", 2, 1, 0, "failed", true],
  ["stale twice", 2, 2, 0, "failed", true],
  ["after text", 1, 1, 0, "failed", false],
  ["after tool", 1, 1, 0, "failed", false],
  ["abort on attach", 2, 0, 1, "aborted", true],
  ["configure error after refresh", 2, 1, 0, "failed", true],
  ["refresh attached", 3, 2, 1, "ok", true],
  ["history drift", 3, 1, 1, "failed", false],
  ["lost tools", 3, 1, 1, "failed", false],
  ["gained tools", 2, 1, 0, "failed", false],
] as const)(
  "stale-handle recovery: %s",
  async (kind, ensures, prompts, closes, terminal, replaySafe) => {
    const runtime = toolsRuntime();
    const abort = new AbortController();
    const stale = new AcpRuntimeError("ACP_TURN_FAILED", "stale", {
      detailCode: ACPX_STALE_HANDLE,
    });
    runtime.advertisesHttpMcp.mockResolvedValue(
      kind === "refresh attached" || kind === "abort on attach" || kind === "gained tools",
    );
    if (kind === "lost tools" || kind === "gained tools") {
      runtime.advertisesHttpMcp.mockResolvedValueOnce(kind === "lost tools");
    }
    if (kind.includes("setup")) {
      runtime.advertisesHttpMcp.mockRejectedValueOnce(stale);
    }
    if (kind === "history drift") {
      toolsMock.open.mockResolvedValueOnce(undefined);
      runtime.advertisesHttpMcp.mockResolvedValue(true);
      const status = {};
      vi.mocked<CompleteAcpRuntime["getStatus"]>(runtime.getStatus)
        .mockResolvedValueOnce(status)
        .mockResolvedValue({ ...status, lastRequestId: "newer" });
    }
    if (kind === "configure error after refresh") {
      vi.mocked<CompleteAcpRuntime["getStatus"]>(runtime.getStatus)
        .mockResolvedValueOnce({})
        .mockRejectedValueOnce(new Error("status temporarily unavailable"));
    }
    const ensure = runtime.ensureSession;
    const releaseAttached = vi.fn(async () => {});
    if (kind === "abort on attach") {
      const handle = { sessionKey: "native", backend: "acpx", runtimeSessionName: "first" };
      ensure.mockResolvedValueOnce(handle).mockImplementationOnce(async (input) => {
        input.onPreflightRelease?.(releaseAttached);
        abort.abort();
        return { ...handle, runtimeSessionName: "attached" };
      });
    }
    streamMock.consume.mockResolvedValue({ terminalStatus: "completed" });
    if (kind !== "healthy") {
      streamMock.consume.mockImplementationOnce(
        async ({ onOutputEvent }: Parameters<typeof consumeAcpTurnStream>[0]) => {
          if (kind === "after text") {
            await onOutputEvent?.({ type: "text_delta", text: "partial" });
          }
          if (kind === "after tool") {
            await onOutputEvent?.({ type: "tool_call", text: "effect" });
          }
          throw kind === "transport after stale setup" ? new Error("offline") : stale;
        },
      );
    }
    if (kind === "stale twice") {
      streamMock.consume.mockRejectedValueOnce(stale);
    }
    const result = await runToolsTurn(makeInput({ abortSignal: abort.signal }), runtime);
    expect(result.terminal.kind).toBe(terminal);
    expect(result.replayMetadata?.replaySafe).toBe(replaySafe);
    expect(ensure).toHaveBeenCalledTimes(ensures);
    expect(streamMock.consume).toHaveBeenCalledTimes(prompts);
    expect(runtime.close).toHaveBeenCalledTimes(closes);
    if (kind === "abort on attach") {
      expect(releaseAttached).toHaveBeenCalledTimes(1);
      expect(toolsMock.close).toHaveBeenCalledTimes(1);
      expect(runtime.close).toHaveBeenLastCalledWith({
        handle: expect.objectContaining({ runtimeSessionName: "first" }),
        reason: "native-tools-reattach",
        discardPersistentState: false,
      });
    }
    if (kind === "refresh attached") {
      expect(ensure.mock.calls[2]?.[0]).toEqual({
        ...ensure.mock.calls[1]?.[0],
        onPreflightRelease: expect.any(Function),
      });
    }
    if (kind === "history drift" || kind === "lost tools" || kind === "gained tools") {
      expect(result.terminal).toMatchObject({
        error: {
          detailCode: "ACP_SESSION_CHANGED_BEFORE_SEND",
          userMessage: expect.stringContaining("Your message was not sent"),
        },
      });
    }
  },
);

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
    advertisesSystemPromptAppend: vi.fn(async () => false),
    close: vi.fn(async () => {}),
    getStatus: vi.fn(async () => ({
      models: { currentModelId: "test-model", availableModelIds: ["test-model"] },
    })),
  });
}

async function runToolsTurn(input = makeInput(), runtime: CompleteAcpRuntime = toolsRuntime()) {
  return await runAttempt(withTools(input), runtime);
}

it("attaches tools to the first Vibe session without reloading empty history", async () => {
  const runtime = toolsRuntime();
  await runAttempt(withTools(), runtime, ["vibe-acp"], "vibe");
  expect(runtime.ensureSession).toHaveBeenCalledTimes(1);
  expect(runtime.ensureSession).toHaveBeenCalledWith(
    expect.objectContaining({
      bridgeSession: expect.objectContaining({
        mcpServers: [expect.objectContaining({ name: "openclaw", type: "http" })],
      }),
    }),
  );
  expect(runtime.close).not.toHaveBeenCalled();
  expect(toolsMock.close).toHaveBeenCalledOnce();
});

it("lets Vibe complete a turn without HTTP MCP even when a tool loopback is offered", async () => {
  streamMock.consume.mockResolvedValue({ sawOutput: true, terminalStatus: "completed" });
  const runtime = makeRuntime();
  const result = await runAttempt(withTools(), runtime, ["/opt/bin/vibe-acp"], "vibe");
  expect(result.terminal.kind).toBe("ok");
  expect(runtime.ensureSession).toHaveBeenCalledOnce();
  expect(toolsMock.close).toHaveBeenCalledOnce();
});

it("reconnects a previously prompted Vibe session with this turn's tools", async () => {
  const runtime = toolsRuntime();
  const status = await runtime.getStatus();
  vi.mocked(runtime.getStatus).mockResolvedValue({
    ...status,
    lastRequestId: "previous",
  } as typeof status);
  await runAttempt(withTools(), runtime, ["/opt/bin/vibe-acp"], "vibe");
  expect(runtime.close).toHaveBeenCalledWith(
    expect.objectContaining({ reason: "native-tools-reattach", discardPersistentState: false }),
  );
  expect(runtime.ensureSession).toHaveBeenCalledTimes(2);
  expect(toolsMock.open).toHaveBeenCalledOnce();
  expect(toolsMock.close).toHaveBeenCalledOnce();
});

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
  expect(toolsMock.close).toHaveBeenCalledTimes(1);
});

it("gives prompt hooks the admitted current message, not the previous turn", async () => {
  const promptBuild = vi.fn(() => ({}));
  initializeGlobalHookRunner(
    createMockPluginRegistry([{ hookName: "before_prompt_build", handler: promptBuild }]),
  );
  const admitted = { role: "user", content: "what changed today?", timestamp: 2 } as const;
  const recorder = Object.assign(makeRecorder(), {
    message: admitted,
    resolveMessage: async () => ({ ...admitted, idempotencyKey: "turn-2" }),
  });
  await runAttempt(
    makeInput({ prompt: "what changed today?", userTurnTranscriptRecorder: recorder }),
  );
  expect(promptBuild).toHaveBeenCalledTimes(1);
  expect(promptBuild.mock.calls[0]).toEqual([
    expect.objectContaining({
      currentUserMessage: "what changed today?",
      currentUserMessageId: "turn-2",
    }),
    expect.anything(),
  ]);
});

function failedToolStream(final?: string, terminalStatus: "completed" | "cancelled" = "completed") {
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
      return { sawOutput: true, terminalStatus };
    },
  );
}

it.each([
  { final: undefined, trigger: "user", terminalStatus: "completed", explained: true },
  { final: "NO_REPLY", trigger: "cron", terminalStatus: "completed", explained: true },
  { final: "NO_REPLY", trigger: "user", terminalStatus: "cancelled", explained: true },
  { final: "NO_REPLY", trigger: "user", terminalStatus: "completed", explained: false },
] as const)(
  "explains a failed tool after a progress post unless a completed interactive turn chose silence (final $final, trigger $trigger, $terminalStatus)",
  async ({ final, trigger, terminalStatus, explained }) => {
    toolsMock.close.mockResolvedValue({ didSendViaMessagingTool: true });
    failedToolStream(final, terminalStatus);
    const result = await runToolsTurn(makeInput({ trigger }));
    const calls = transcriptMock.appendStrict.mock.calls as unknown as Array<
      [{ message: { content: Array<{ text?: string }> } }]
    >;
    const text = calls.at(-1)?.[0].message.content.at(-1)?.text;
    if (explained) {
      expect(text).toContain("reported a failed tool operation");
    } else {
      expect(text).toBe("NO_REPLY");
      expect(result.assistantTexts).toEqual(["NO_REPLY"]);
    }
  },
);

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
  expect(runtime.ensureSession.mock.calls).toEqual([
    [
      expect.objectContaining({
        bridgeSession: { agentId: "agent-1", sessionKey: expect.any(String), native: true },
      }),
    ],
  ]);
});

it.each(["claude", "codex", "gemini"])(
  "attaches the turn's tool server to %s only when it advertises HTTP MCP",
  async (agent) => {
    streamMock.consume.mockResolvedValue({ sawOutput: true, terminalStatus: "completed" });
    const silent = Object.assign(makeRuntime(), { close: vi.fn(async () => {}) });
    expect((await runAttempt(withTools(), silent, [agent], agent)).terminal.kind).toBe("ok");
    expect(toolsMock.open).not.toHaveBeenCalled();
    expect(silent.ensureSession.mock.calls.at(-1)?.[0]).not.toMatchObject({
      bridgeSession: { mcpServers: [expect.anything()] },
    });

    toolsMock.open.mockResolvedValueOnce(loopback(agent));
    const advertising = toolsRuntime();
    expect((await runAttempt(withTools(), advertising, [agent], agent)).terminal.kind).toBe("ok");
    expect(toolsMock.open).toHaveBeenCalledTimes(1);
    expect(advertising.ensureSession.mock.calls.at(-1)?.[0]).toMatchObject({
      bridgeSession: { mcpServers: [expect.objectContaining({ type: "http", name: "openclaw" })] },
    });
  },
);

it.each([
  [["message", "read"], true],
  [["read"], false],
])(
  "offers message delivery from the authorized tools behind the catalog controls (%j)",
  async (targetToolNames, available) => {
    streamMock.consume.mockResolvedValue({ sawOutput: true, terminalStatus: "completed" });
    toolsMock.open.mockResolvedValueOnce({
      ...loopback(),
      toolNames: ["tool_search", "tool_describe", "dispatch_action"],
      targetToolNames,
    });
    expect((await runToolsTurn()).terminal.kind).toBe("ok");
    const promptText = streamMock.consume.mock.calls[0]?.[0]?.turn?.text as string;
    expect(promptText.includes("`send`: `target` + `message`")).toBe(available);
  },
);

it("gives the native Antigravity launch the turn's tool server although it does not advertise HTTP MCP", async () => {
  streamMock.consume.mockResolvedValue({ sawOutput: true, terminalStatus: "completed" });
  toolsMock.open.mockResolvedValueOnce(loopback("agy"));
  const runtime = Object.assign(makeRuntime(), { close: vi.fn(async () => {}) });
  const result = await runAttempt(withTools(), runtime, ["agy", "acp"], "antigravity");
  expect(result.terminal.kind).toBe("ok");
  expect(toolsMock.open).toHaveBeenCalledTimes(1);
  expect(runtime.ensureSession.mock.calls.at(-1)?.[0]).toMatchObject({
    bridgeSession: { mcpServers: [expect.objectContaining({ type: "http", name: "openclaw" })] },
  });
});

it.each([true, false])(
  "sends a fresh Antigravity session its workspace instructions as a system prompt append (advertised=%s)",
  async (advertised) => {
    await fs.writeFile(path.join(testState.workspaceDir, "AGENTS.md"), "WORKSPACE-RULE-7");
    streamMock.consume.mockResolvedValue({ sawOutput: true, terminalStatus: "completed" });
    const runtime = Object.assign(makeRuntime(), {
      advertisesSystemPromptAppend: vi.fn(async () => advertised),
    });
    const result = await runAttempt(makeInput(), runtime, ["agy", "acp"], "antigravity");
    expect(result.terminal.kind).toBe("ok");
    for (const [target] of runtime.ensureSession.mock.calls) {
      expect(target).toMatchObject({
        sessionOptions: { systemPrompt: { append: expect.stringContaining("WORKSPACE-RULE-7") } },
      });
    }
    const promptText = streamMock.consume.mock.calls[0]?.[0]?.turn?.text as string;
    expect(promptText.includes("WORKSPACE-RULE-7")).toBe(!advertised);
  },
);

it("relaunches a fresh Antigravity session without appended instructions when a prompt hook replaces them", async () => {
  await fs.writeFile(path.join(testState.workspaceDir, "AGENTS.md"), "WORKSPACE-RULE-7");
  initializeGlobalHookRunner(
    createMockPluginRegistry([
      { hookName: "before_prompt_build", handler: () => ({ systemPrompt: "HOOK-POLICY" }) },
    ]),
  );
  streamMock.consume.mockResolvedValue({ sawOutput: true, terminalStatus: "completed" });
  const runtime = Object.assign(makeRuntime(), {
    close: vi.fn(async () => {}),
    advertisesSystemPromptAppend: vi.fn(async () => true),
  });
  const result = await runAttempt(makeInput(), runtime, ["agy", "acp"], "antigravity");
  expect(result.terminal.kind).toBe("ok");
  expect(runtime.close).toHaveBeenCalledWith(
    expect.objectContaining({ discardPersistentState: true }),
  );
  expect(runtime.ensureSession.mock.calls.at(-1)?.[0]).not.toHaveProperty("sessionOptions");
  const promptText = streamMock.consume.mock.calls[0]?.[0]?.turn?.text as string;
  expect(promptText).toContain("HOOK-POLICY");
  expect(promptText).not.toContain("WORKSPACE-RULE-7");
});

it("attaches the turn's tool server to a replacement Antigravity command only when it advertises HTTP MCP", async () => {
  streamMock.consume.mockResolvedValue({ sawOutput: true, terminalStatus: "completed" });
  const replacement = ["other-acp", "serve"];
  const silent = Object.assign(makeRuntime(), { close: vi.fn(async () => {}) });
  expect((await runAttempt(withTools(), silent, replacement, "antigravity")).terminal.kind).toBe(
    "ok",
  );
  expect(toolsMock.open).not.toHaveBeenCalled();
  expect(silent.ensureSession.mock.calls.at(-1)?.[0]).not.toMatchObject({
    bridgeSession: { mcpServers: [expect.anything()] },
  });

  toolsMock.open.mockResolvedValueOnce(loopback("replacement"));
  const advertising = toolsRuntime();
  expect(
    (await runAttempt(withTools(), advertising, replacement, "antigravity")).terminal.kind,
  ).toBe("ok");
  expect(toolsMock.open).toHaveBeenCalledTimes(1);
  expect(advertising.ensureSession.mock.calls.at(-1)?.[0]).toMatchObject({
    bridgeSession: { mcpServers: [expect.objectContaining({ type: "http", name: "openclaw" })] },
  });
});

it("finishes a pending prompt successfully when the host confirms a final source reply", async () => {
  vi.useFakeTimers();
  const delivered = new AbortController();
  const drain = Promise.withResolvers<{ didDeliverSourceReplyViaMessageTool: true }>();
  toolsMock.open.mockResolvedValue({ ...loopback(), finalSourceReplySignal: delivered.signal });
  toolsMock.close.mockReturnValue(drain.promise);
  streamMock.consume.mockImplementation(
    async ({ turn }: Parameters<typeof consumeAcpTurnStream>[0]) => {
      const stopped = new Promise<void>((resolve) => {
        turn.signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      delivered.abort();
      await vi.advanceTimersByTimeAsync(500);
      drain.resolve({ didDeliverSourceReplyViaMessageTool: true });
      expect(turn.signal?.aborted).toBe(false);
      await stopped;
      return { sawOutput: true, terminalStatus: "cancelled" };
    },
  );
  const result = await runToolsTurn(makeInput({ timeoutMs: 500 }));
  expect(result.terminal.kind).toBe("ok");
  expect(result.didDeliverSourceReplyViaMessageTool).toBe(true);
  expect(result.lastAssistant?.stopReason).toBe("stop");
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
  runtime.ensureSession.mockImplementation(async (input) => {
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

it("applies model and thinking controls before re-attaching with the turn's tool bearer", async () => {
  const order: string[] = [];
  let currentModelId = "old-model";
  const thoughtOption = (value: string) => ({
    id: "thought_level",
    name: "Thought level",
    category: "thought_level",
    type: "select",
    currentValue: value,
    options: [
      { value: "low", name: "Low" },
      { value: "high", name: "High" },
    ],
  });
  const runtime = Object.assign(toolsRuntime(), {
    advertisesHttpMcp: vi.fn(async () => {
      order.push("advertisesHttpMcp");
      return true;
    }),
    getStatus: vi.fn(async () => ({
      models: { currentModelId, availableModelIds: ["old-model", "test-model"] },
      details: { configOptions: [thoughtOption("low")] },
    })),
    setModel: vi.fn(async ({ model }: { model: string }) => {
      order.push(`setModel:${model}`);
      currentModelId = model;
    }),
    setConfigOption: vi.fn(async ({ key, value }: { key: string; value: string }) => {
      order.push(`setConfigOption:${key}=${value}`);
      return { configOptions: [thoughtOption(value)] };
    }),
  });
  vi.mocked(runtime.ensureSession).mockImplementation(async (input) => {
    const target: typeof input & {
      bridgeSession?: { mcpServers?: Array<{ headers: unknown }> };
    } = input;
    const servers = target.bridgeSession?.mcpServers;
    order.push(servers ? `ensure ${JSON.stringify(servers[0]?.headers)}` : "ensure");
    return { sessionKey: "native-session-1" } as never;
  });
  toolsMock.open.mockImplementationOnce(async () => {
    order.push("open");
    return loopback("b1");
  });
  runtime.close.mockImplementation(async () => {
    order.push("close");
  });
  streamMock.consume.mockImplementation(async () => {
    order.push("prompt");
    return { sawOutput: true, terminalStatus: "completed" };
  });

  const result = await runToolsTurn(makeInput({ requestedThinkLevel: "high" }), runtime);
  expect(result.terminal).toEqual({ kind: "ok" });
  expect(order).toEqual([
    "ensure",
    "advertisesHttpMcp",
    "setModel:test-model",
    "setConfigOption:thought_level=high",
    "open",
    "close",
    `ensure ${JSON.stringify([{ name: "Authorization", value: "Bearer b1" }])}`,
    "prompt",
  ]);
  expect(runtime.close).toHaveBeenCalledWith(
    expect.objectContaining({
      reason: "native-tools-reattach",
      discardPersistentState: false,
    }),
  );
});

it("does not open the tool loopback or close the session when a control fails", async () => {
  const runtime = Object.assign(toolsRuntime(), {
    getStatus: vi.fn(async () => ({
      models: { currentModelId: "old-model", availableModelIds: ["old-model", "test-model"] },
    })),
    setModel: vi.fn(async () => {
      throw new Error("model unsupported");
    }),
  });
  const result = await runToolsTurn(makeInput(), runtime);
  expect(result.terminal).toMatchObject({
    kind: "failed",
    error: expect.objectContaining({ message: "model unsupported" }),
  });
  expect(runtime.advertisesHttpMcp).toHaveBeenCalledTimes(1);
  expect(toolsMock.open).not.toHaveBeenCalled();
  expect(runtime.close).not.toHaveBeenCalled();
});

it("does not open the tool loopback when Stop lands during the post-switch status lookup", async () => {
  const controller = new AbortController();
  let lookups = 0;
  const thoughtHigh = {
    id: "thought_level",
    name: "Thought level",
    category: "thought_level",
    type: "select",
    currentValue: "high",
    options: [{ value: "high", name: "High" }],
  };
  const runtime = Object.assign(toolsRuntime(), {
    getStatus: vi.fn(async () => {
      if (++lookups === 1) {
        return {
          models: { currentModelId: "old-model", availableModelIds: ["old-model", "test-model"] },
        };
      }
      controller.abort();
      return {
        models: { currentModelId: "test-model", availableModelIds: ["old-model", "test-model"] },
        details: { configOptions: [thoughtHigh] },
      };
    }),
    setModel: vi.fn(async () => {}),
  });
  const result = await runToolsTurn(
    makeInput({ abortSignal: controller.signal, requestedThinkLevel: "high" }),
    runtime,
  );
  expect(result.terminal.kind).toBe("aborted");
  expect(toolsMock.open).not.toHaveBeenCalled();
  expect(runtime.close).not.toHaveBeenCalled();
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
  expect(outcomes).toEqual([{ outcome: "allow_once" }, { outcome: "cancel" }]);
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
  it.each(["recorded", "unavailable", "stalled"] as const)(
    "commits one completed reply and fires agent_end once (usage %s)",
    async (usage) => {
      const onAttemptTimeout = vi.fn();
      const runtime = makeRuntime(),
        agentEnd = installAgentEndHook();
      streamMock.consume.mockImplementationOnce(
        async ({
          turn,
          onPromptStarted,
          onOutputEvent,
        }: Parameters<typeof consumeAcpTurnStream>[0]) => {
          await onPromptStarted?.({ authoritative: true });
          await onOutputEvent?.({
            type: "tool_call",
            toolCallId: "completed-tool",
            status: "completed",
            text: "Done",
          });
          await onOutputEvent?.({ type: "text_delta", text: "Completed reply" });
          const status = vi.mocked(runtime.getStatus);
          if (usage === "recorded") {
            status.mockResolvedValueOnce({
              usage: { perRequest: { [turn.requestId]: { totalTokens: 12 } } },
            });
          } else if (usage === "stalled") {
            status.mockImplementationOnce(async ({ signal }) => {
              await new Promise<void>((resolve) => {
                signal?.addEventListener("abort", () => resolve(), { once: true });
              });
              return {};
            });
          } else {
            status.mockRejectedValueOnce(
              new AcpRuntimeError("ACP_TURN_FAILED", "usage unavailable", {
                detailCode: ACPX_STALE_HANDLE,
              }),
            );
          }
          return { terminalStatus: "completed" };
        },
      );
      const result = await runAttempt(
        makeInput(usage === "stalled" ? { timeoutMs: 800, onAttemptTimeout } : {}),
        runtime,
      );
      expect(onAttemptTimeout).not.toHaveBeenCalled();
      expect(result.terminal).toEqual({ kind: "ok" });
      expect(result.currentAttemptAssistant).toMatchObject({
        stopReason: "stop",
        content: [{ type: "text", text: "Completed reply" }],
        usage: { totalTokens: usage === "recorded" ? 12 : 0 },
      });
      expect(transcriptMock.appendStrict.mock.calls.map(([call]) => call.message)).toEqual([
        expect.objectContaining({
          role: "assistant",
          content: [expect.objectContaining({ type: "toolCall", id: "completed-tool" })],
        }),
        expect.objectContaining({
          role: "toolResult",
          toolCallId: "completed-tool",
          isError: false,
        }),
        result.currentAttemptAssistant,
      ]);
      expect(streamMock.consume).toHaveBeenCalledTimes(1);
      expect(agentEnd).toHaveBeenCalledTimes(1);
      const [event, ctx] = agentEnd.mock.calls[0] as [
        Record<string, unknown>,
        Record<string, unknown>,
      ];
      expect(event).toMatchObject({ runId: "run-1", success: true });
      expect(event.error).toBeUndefined();
      expect(event.messages).toEqual(snapshotMessages);
      expect(sessionMock.openModelContext.mock.lastCall?.[1]).toMatchObject({
        through: expect.anything(),
        forkRead: "history",
      });
      expect(typeof event.durationMs).toBe("number");
      expect(ctx).toMatchObject({
        agentId: "agent-1",
        sessionId: "session-1",
        sessionKey: "agent:agent-1:session-1",
      });
    },
  );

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

  it("does not commit partial assistant output when the model request fails", async () => {
    const agentEnd = installAgentEndHook();
    streamMock.consume.mockImplementationOnce(actualStream.consumeAcpTurnStream);
    const error = {
      message: "HTTP 404: model not found",
      code: "RUNTIME",
      detailCode: "PROVIDER_ERROR",
    };
    const terminal = Promise.withResolvers<AcpRuntimeTurnResult>();
    const runtime = makeRuntime();
    runtime.startTurn = ({ requestId }) => ({
      requestId,
      promptStarted: Promise.resolve(),
      events: (async function* (): AsyncGenerator<AcpRuntimeEvent> {
        try {
          yield { type: "text_delta", stream: "output", text: "Partial " };
          yield { type: "text_delta", stream: "output", text: "answer" };
        } finally {
          terminal.resolve({ status: "failed", error });
        }
      })(),
      result: terminal.promise,
      cancel: async () => {},
      closeStream: async () => {},
    });

    const onPartialReply = vi.fn();
    const result = await runAttempt(makeInput({ onPartialReply }), runtime);

    expect(onPartialReply).toHaveBeenLastCalledWith({ text: "Partial answer" });
    expect(transcriptMock.appendStrict).not.toHaveBeenCalled();
    const userOnly = [expect.objectContaining({ role: "user", content: "hello" })];
    expect(result.messagesSnapshot).toEqual(userOnly);
    expect(result.lastAssistant).toBeUndefined();
    expect(result.currentAttemptAssistant).toBeUndefined();
    expect(result.terminal).toMatchObject({
      kind: "failed",
      source: "prompt",
      error: { code: "ACP_TURN_FAILED", detailCode: error.detailCode, message: error.message },
    });
    expect(agentEnd).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        runId: "run-1",
        success: false,
        error: expect.stringContaining(error.message),
        messages: userOnly,
      }),
      expect.anything(),
    );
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
  expect(first.turn.text).toMatch(/FILE_CONTENT_1[\s\S]*FILE_CONTENT_2/);
  expect(first.turn.text).toContain("Earlier attachment contents omitted");
  expect(first.turn.attachments).toEqual([{ data: "image-2", mediaType: "image/png" }]);
});

it("seeds a switch into an ACP agent with a bounded view its reply records", async () => {
  const reply = (text: string, timestamp: number) => ({
    role: "assistant",
    provider: "mock",
    model: "previous",
    stopReason: "stop",
    timestamp,
    content: [{ type: "text", text }],
  });
  const history = [
    { role: "user", content: "ORIGINAL_GOAL", timestamp: 1 },
    reply(`OLD_REPLY ${"界".repeat(40_000)}`, 2),
    { role: "user", content: "LATEST_REQUEST", timestamp: 3 },
    reply("LATEST_REPLY", 4),
  ];
  sessionMock.openModelContext.mockResolvedValue({
    getBranch: () =>
      history.map((message, index) => ({
        type: "message",
        id: `saved-${index}`,
        parentId: index ? `saved-${index - 1}` : null,
        message,
      })),
    buildSessionContext: () => ({ messages: history }),
  });
  handoffMock.emit.mockClear();
  let announcedBeforeReply: unknown[] = [];
  streamMock.consume.mockImplementationOnce(
    async ({ onPromptStarted, onOutputEvent }: Parameters<typeof consumeAcpTurnStream>[0]) => {
      await onPromptStarted?.({ authoritative: true });
      announcedBeforeReply = handoffMock.emit.mock.calls.map(([event]) => event);
      await onOutputEvent?.({ type: "text_delta", text: "SWITCHED_REPLY" });
      return { terminalStatus: "completed" };
    },
  );
  await runAttempt(makeInput({ contextTokenBudget: 200_000, prompt: "ONLY_PENDING" }));
  const text: string = streamMock.consume.mock.calls[0]?.[0].turn.text;
  const context = text
    .split("Conversation context before this turn:\n")[1]
    ?.split("Current turn:")[0];
  assert(context, "The switch must send earlier history");
  expect(Buffer.byteLength(context)).toBeLessThanOrEqual(64_000);
  expect(context).toContain("[OpenClaw context handoff]");
  expect(context).toContain("ORIGINAL_GOAL");
  expect(context).toContain("LATEST_REPLY");
  expect(context).not.toContain("OLD_REPLY");
  expect(text.match(/ONLY_PENDING/gu)).toHaveLength(1);
  const written = transcriptMock.appendStrict.mock.calls.map(([call]) => call.message);
  expect(written.at(-1)).toMatchObject({
    role: "assistant",
    __openclaw: { contextHandoff: { previousModel: "mock/previous", omitted: expect.any(Number) } },
  });
  // The running turn learns of the view when the prompt is sent, not when the reply is saved.
  expect(announcedBeforeReply).toEqual([
    expect.objectContaining({
      runId: "run-1",
      provider: "acpx",
      model: "test-model",
      record: { previousModel: "mock/previous", omitted: expect.any(Number) },
    }),
  ]);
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
  const thought: AcpRuntimeEvent = { type: "text_delta", stream: "thought", text: "Thinking." };
  const usage: AcpRuntimeEvent = usageUpdate(10_000);
  it.each([
    {
      name: "one visible message split into chunks",
      events: [chunk("Fir"), chunk("st.")],
      text: "First.",
      visible: "First.",
    },
    ...[
      ["HEART", "BEAT_OK"],
      ["`NO_", "REPLY`"],
      ["**NO_", "REPLY**"],
    ].map((parts) => ({
      name: `literal ${parts.join("")}`,
      events: parts.map((part) => chunk(part)),
      text: parts.join(""),
      visible: parts.join(""),
    })),
    {
      name: "padded mixed-case silent token split across chunks",
      events: [chunk(" \tno_"), chunk("RePlY"), chunk("\n")],
      text: "NO_REPLY",
      visible: "",
    },
    {
      name: "whitespace-only segments flanking visible text",
      events: [chunk("\n"), tool, chunk("  Hello "), thought, chunk("\t")],
      text: "  Hello ",
      visible: "  Hello ",
    },
    {
      name: "distinct visible message IDs without tools",
      events: [chunk("First.", "m1"), chunk("Second.", "m2")],
      text: "First.\n\nSecond.",
      visible: "First.\n\nSecond.",
    },
    {
      name: "anonymous and identified chunks in one message until the ID changes",
      events: [chunk("F"), chunk("ir", "m1"), chunk("st."), chunk("Second.", "m2")],
      text: "First.\n\nSecond.",
      visible: "First.\n\nSecond.",
    },
    ...[tool, thought].map((event) => ({
      name: `no assistant output after ${event.type}`,
      events: [event],
      text: "",
      visible: "",
    })),
    ...[false, true].map((identified) => ({
      name: `silent messages around thought (identified: ${identified})`,
      events: [
        chunk("NO_REPLY", identified ? "one" : undefined),
        thought,
        chunk("NO_REPLY", identified ? "two" : undefined),
      ],
      text: "NO_REPLY",
      visible: "",
    })),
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
      name: "silent token followed by a split Liquid endraw tag",
      events: [chunk("NO_REPLY"), chunk("{% end"), chunk("raw %}")],
      text: "NO_REPLY",
      visible: "",
    },
    {
      name: "visible Liquid closing tag after a silent control line",
      events: [chunk("Started."), thought, chunk("NO_REPLY\n{% endraw %}")],
      text: "Started.\n\n{% endraw %}",
      visible: "Started.\n\n{% endraw %}",
    },
    ...["NO_REPLY\nHello", "NO_REPLY{% endraw %}\nHello"].map((first) => ({
      name: `first-segment control line ${JSON.stringify(first)}`,
      events: [chunk(first)],
      text: "NO_REPLY\nHello",
      visible: "NO_REPLY\nHello",
    })),
    {
      name: "Liquid tag inside the token",
      events: [chunk("NO_{% raw %}REPLY")],
      text: "NO_{% raw %}REPLY",
      visible: "NO_{% raw %}REPLY",
    },
    {
      name: "compact Liquid tag after the token",
      events: [chunk("NO_REPLY{%end"), chunk("raw%}")],
      text: "NO_REPLY{%endraw%}",
      visible: "NO_REPLY{%endraw%}",
    },
    {
      name: "literal text after a Liquid-tagged token",
      events: [chunk("NO_REPLY{% endraw %}"), chunk(" is literal.")],
      text: "NO_REPLY{% endraw %} is literal.",
      visible: "NO_REPLY{% endraw %} is literal.",
    },
    {
      name: "visible segments across thought without tools",
      events: [chunk("First."), thought, chunk("Second.")],
      text: "First.\n\nSecond.",
      visible: "First.\n\nSecond.",
    },
    {
      name: "visible segments across a tool call",
      events: [chunk("First."), tool, chunk("Second.")],
      text: "Second.",
      visible: "Second.",
    },
    {
      name: "literal repeated token",
      events: [chunk("NO_REPLYNO_REPLY")],
      text: "NO_REPLYNO_REPLY",
      visible: "NO_REPLYNO_REPLY",
    },
    {
      name: "punctuated token across thought",
      events: [chunk("NO_REPLY."), thought, chunk("Visible.")],
      text: "NO_REPLY.\n\nVisible.",
      visible: "NO_REPLY.\n\nVisible.",
    },
    {
      name: "punctuated token before a tool call",
      events: [chunk("NO_REPLY."), tool, chunk("Visible.")],
      text: "Visible.",
      visible: "Visible.",
    },
    {
      name: "mixed text after a token",
      events: [chunk("NO_REPLY"), tool, chunk("Visible.")],
      text: "Visible.",
      visible: "Visible.",
    },
    {
      name: "mixed text before a token",
      events: [chunk("Visible."), tool, chunk("NO_REPLY")],
      text: "Visible.",
      visible: "Visible.",
    },
    {
      name: "punctuation after an anonymous interleaved tool update",
      events: [chunk("NO_REPLY"), tool, chunk(".")],
      text: ".",
      visible: ".",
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
      name: "partial token across thought",
      events: [chunk("NO_"), thought, chunk("REPLY is literal.")],
      text: "NO_\n\nREPLY is literal.",
      visible: "NO_\n\nREPLY is literal.",
    },
    {
      name: "partial token across anonymous tool updates",
      events: [chunk("NO_"), tool, chunk("REPLY is literal.")],
      text: "REPLY is literal.",
      visible: "REPLY is literal.",
    },
    {
      name: "Liquid-tagged silent Antigravity wake-up reply after a response",
      agent: "antigravity",
      events: [chunk("Started."), usage, chunk("\n\nNO_REPLY{% endraw %}"), usage],
      text: "Started.",
      visible: "Started.",
    },
    {
      name: "silent Antigravity wake-up replies after a response",
      agent: "antigravity",
      events: [
        chunk("Started."),
        usage,
        chunk("\n\nNO_REPLY"),
        usage,
        chunk("\n\nNO_"),
        chunk("REPLY"),
        usage,
      ],
      text: "Started.",
      visible: "Started.",
    },
    {
      name: "a wake-up reply that leads with the silent token",
      agent: "antigravity",
      events: [
        chunk("Opened "),
        chunk("the PR."),
        usage,
        chunk("\n\nNO_REPLY"),
        usage,
        chunk("\n\nNO_"),
        chunk("REPLY"),
        chunk("\n⚠ NOT_FOUND (code 404)\n"),
        usage,
      ],
      text: "Opened the PR.\n\n⚠ NOT_FOUND (code 404)\n",
      visible: "Opened the PR.\n\n⚠ NOT_FOUND (code 404)\n",
    },
    {
      name: "a visible Antigravity wake-up reply",
      agent: "antigravity",
      events: [chunk("Started."), usage, chunk("\n\nAll "), chunk("done."), usage],
      text: "Started.\n\nAll done.",
      visible: "Started.\n\nAll done.",
    },
    {
      name: "a usage update inside another agent's anonymous message",
      events: [chunk("Fir"), usage, chunk("st.")],
      text: "First.",
      visible: "First.",
    },
    {
      name: "literal paragraphs in one Antigravity response",
      agent: "antigravity",
      events: [chunk("Example:\n\nNO_REPLY\n\nEnd."), usage],
      text: "Example:\n\nNO_REPLY\n\nEnd.",
      visible: "Example:\n\nNO_REPLY\n\nEnd.",
    },
  ])("preserves $name in streaming, transcript and delivery payloads", async (scenario) => {
    streamMock.consume.mockImplementation(
      async (params: {
        onPromptStarted?: () => void;
        onEvent?: (event: AcpRuntimeEvent) => void;
        onOutputEvent?: (event: AcpRuntimeEvent) => Promise<void>;
      }) => {
        params.onPromptStarted?.();
        for (const event of scenario.events) {
          if (event.type === "status") {
            params.onEvent?.(event);
          } else {
            await params.onOutputEvent?.(event);
          }
        }
        return { sawOutput: true, terminalStatus: "completed" };
      },
    );
    const onAgentEvent = vi.fn();
    const onPartialReply = vi.fn();
    const result = await runAttempt(
      makeInput({ onAgentEvent, onPartialReply }),
      makeRuntime(),
      ["fixture"],
      "agent" in scenario ? scenario.agent : "fixture",
    );
    expect(result.terminal.kind).toBe("ok");
    expect(result.assistantTexts).toEqual(scenario.text ? [scenario.text] : []);
    expect(result.lastAssistant?.content).toEqual([
      ...(scenario.events.includes(thought) ? [{ type: "thinking", thinking: thought.text }] : []),
      ...(scenario.text ? [{ type: "text", text: scenario.text }] : []),
    ]);
    const assistantEvents = onAgentEvent.mock.calls
      .map(([event]) => event)
      .filter((event) => event.stream === "assistant");
    const streamedText = assistantEvents.reduce(
      (current, event) =>
        event.data.replace
          ? String(event.data.text ?? "")
          : current + String(event.data.delta ?? ""),
      "",
    );
    expect(streamedText).toBe(scenario.visible);
    if (scenario.visible) {
      expect(assistantEvents.length).toBeGreaterThan(0);
      expect(
        assistantEvents.every(
          (event) =>
            event.data.itemId === result.assistantTranscriptIdempotencyKey &&
            event.data.replaceable === true,
        ),
      ).toBe(true);
      expect(onPartialReply.mock.calls.at(-1)?.[0].text).toBe(scenario.visible);
    } else {
      expect(assistantEvents).toEqual([]);
      expect(onPartialReply).not.toHaveBeenCalled();
    }
  });
  it("asks the agent to narrate before tool batches like other runtimes", async () => {
    streamMock.consume.mockResolvedValue({ sawOutput: true, terminalStatus: "completed" });
    await runAttempt(makeInput());
    const text = streamMock.consume.mock.calls[0]?.[0]?.turn.text;
    expect(text).toMatch(
      /^Conversation instructions:\n[\s\S]*Before each tool batch, tell the user/u,
    );
  });
  it("keeps only the final post-tool answer when multiple pre-tool narration segments precede tools", async () => {
    const toolEvent = (id: string, status: "in_progress" | "completed"): AcpRuntimeEvent => ({
      type: "tool_call",
      toolCallId: id,
      status,
      text: `${id} ${status}`,
    });
    streamMock.consume.mockImplementation(
      async (params: {
        onPromptStarted?: () => void;
        onOutputEvent?: (event: AcpRuntimeEvent) => Promise<void>;
      }) => {
        params.onPromptStarted?.();
        for (const event of [
          chunk("Checking the reminders skill..."),
          toolEvent("t-1", "in_progress"),
          toolEvent("t-1", "completed"),
          chunk("Reading the reminders skill..."),
          toolEvent("t-2", "in_progress"),
          toolEvent("t-2", "completed"),
          chunk("Checking the reminder helper..."),
          toolEvent("t-3", "in_progress"),
          toolEvent("t-3", "completed"),
          chunk("Adding the 8:00 AM reminder..."),
          toolEvent("t-4", "in_progress"),
          toolEvent("t-4", "completed"),
          chunk("Set for "),
          chunk("today at 8:00 AM."),
        ]) {
          await params.onOutputEvent?.(event);
        }
        return { sawOutput: true, terminalStatus: "completed" };
      },
    );
    const onAgentEventSpy = vi.fn();
    const onPartialReply = vi.fn();
    const onAssistantMessageStart = vi.fn();
    const publishedEvents: Array<{
      stream: string;
      data: Record<string, unknown>;
      assistantProjection?: unknown;
    }> = [];
    const unsubscribe = subscribeAgentEvent((evt) => {
      publishedEvents.push({
        stream: evt.stream,
        data: evt.data,
        assistantProjection: (evt as { assistantProjection?: unknown }).assistantProjection,
      });
    });
    let result: Awaited<ReturnType<typeof runAttempt>>;
    try {
      result = await runAttempt(
        makeInput({ onAgentEvent: onAgentEventSpy, onPartialReply, onAssistantMessageStart }),
      );
    } finally {
      unsubscribe();
    }
    expect(result.terminal.kind).toBe("ok");
    expect(result.assistantTexts).toEqual(["Set for today at 8:00 AM."]);
    expect(result.lastAssistant?.content).toEqual([
      { type: "text", text: "Set for today at 8:00 AM." },
    ]);
    expect(onPartialReply.mock.calls.at(-1)?.[0].text).toBe("Set for today at 8:00 AM.");
    expect(onAssistantMessageStart).toHaveBeenCalledTimes(5);
    const assistantEvents = onAgentEventSpy.mock.calls
      .map(([event]) => event)
      .filter((event) => event.stream === "assistant");
    expect(result.assistantTranscriptIdempotencyKey).toEqual(expect.any(String));
    expect(
      assistantEvents.every(
        (event) =>
          event.data.itemId === result.assistantTranscriptIdempotencyKey &&
          event.data.replaceable === true,
      ),
    ).toBe(true);
    const preambleEvents = publishedEvents.filter(
      (event) => event.stream === "item" && event.data.kind === "preamble",
    );
    expect(preambleEvents.map((event) => event.data.progressText)).toEqual([
      "Checking the reminders skill...",
      "Reading the reminders skill...",
      "Checking the reminder helper...",
      "Adding the 8:00 AM reminder...",
    ]);
    expect(
      preambleEvents.every(
        (event) =>
          event.data.phase === "end" &&
          typeof event.data.itemId === "string" &&
          event.data.itemId.includes(":acp:commentary:"),
      ),
    ).toBe(true);
    expect(preambleEvents.map((event) => event.assistantProjection)).toEqual(
      Array.from({ length: 4 }, () => ({
        itemId: result.assistantTranscriptIdempotencyKey,
        text: "",
        replace: true,
      })),
    );
    expect(assistantEvents.at(-2)?.data).toMatchObject({
      itemId: result.assistantTranscriptIdempotencyKey,
      text: "Set for ",
      delta: "",
      replace: true,
      replaceable: true,
    });
    expect(assistantEvents.at(-1)?.data).toMatchObject({
      itemId: result.assistantTranscriptIdempotencyKey,
      text: "Set for today at 8:00 AM.",
      delta: "today at 8:00 AM.",
      replaceable: true,
    });
    expect(assistantEvents.at(-1)?.data).not.toHaveProperty("replace");
  });
  it("preserves the last pre-tool text when no post-tool text follows", async () => {
    streamMock.consume.mockImplementation(
      async (params: {
        onPromptStarted?: () => void;
        onOutputEvent?: (event: AcpRuntimeEvent) => Promise<void>;
      }) => {
        params.onPromptStarted?.();
        await params.onOutputEvent?.(chunk("Checking status..."));
        await params.onOutputEvent?.({
          type: "tool_call",
          toolCallId: "t-1",
          status: "completed",
          text: "Read done",
        });
        await params.onOutputEvent?.(chunk("Updated the reminder."));
        await params.onOutputEvent?.({
          type: "tool_call",
          toolCallId: "t-2",
          status: "completed",
          text: "Write done",
        });
        return { sawOutput: true, terminalStatus: "completed" };
      },
    );
    const result = await runAttempt(makeInput());
    expect(result.terminal.kind).toBe("ok");
    expect(result.assistantTexts).toEqual(["Updated the reminder."]);
    expect(result.lastAssistant?.content).toEqual([
      { type: "text", text: "Updated the reminder." },
    ]);
  });
  it("keeps multi-segment post-tool answers without re-including pre-tool commentary", async () => {
    streamMock.consume.mockImplementation(
      async (params: {
        onPromptStarted?: () => void;
        onOutputEvent?: (event: AcpRuntimeEvent) => Promise<void>;
      }) => {
        params.onPromptStarted?.();
        for (const event of [
          chunk("Checking..."),
          tool,
          chunk("Paragraph one."),
          thought,
          chunk("Paragraph two."),
        ]) {
          await params.onOutputEvent?.(event);
        }
        return { sawOutput: true, terminalStatus: "completed" };
      },
    );
    const result = await runAttempt(makeInput());
    expect(result.terminal.kind).toBe("ok");
    expect(result.assistantTexts).toEqual(["Paragraph one.\n\nParagraph two."]);
  });
  it("emits pre-tool commentary once per tool phase before tool start when onCommentaryText is enabled", async () => {
    const order: string[] = [];
    streamMock.consume.mockImplementation(
      async (params: {
        onPromptStarted?: () => void;
        onOutputEvent?: (event: AcpRuntimeEvent) => Promise<void>;
      }) => {
        params.onPromptStarted?.();
        await params.onOutputEvent?.(chunk("Checking..."));
        await params.onOutputEvent?.({
          type: "tool_call",
          toolCallId: "t-1",
          status: "in_progress",
          text: "Reading",
        });
        await params.onOutputEvent?.({
          type: "tool_call",
          toolCallId: "t-1",
          status: "completed",
          text: "Read done",
        });
        await params.onOutputEvent?.({
          type: "tool_call",
          toolCallId: "t-2",
          status: "completed",
          text: "Second read done",
        });
        await params.onOutputEvent?.(chunk("NO_REPLY"));
        await params.onOutputEvent?.({
          type: "tool_call",
          toolCallId: "t-3",
          status: "completed",
          text: "Third tool done",
        });
        await params.onOutputEvent?.(chunk("All set."));
        return { sawOutput: true, terminalStatus: "completed" };
      },
    );
    const onCommentaryText = vi.fn(async (payload: { itemId: string; text: string }) => {
      order.push(`commentary:${payload.text}`);
    });
    const onAgentEvent = vi.fn(
      (event: { stream: string; data: { phase?: string; toolCallId?: string } }) => {
        if (event.stream === "tool" && event.data.phase === "start") {
          order.push(`tool:${event.data.toolCallId}`);
        }
      },
    );
    const result = await runAttempt(makeInput({ onCommentaryText, onAgentEvent }));
    expect(result.terminal.kind).toBe("ok");
    expect(onCommentaryText).toHaveBeenCalledTimes(1);
    expect(onCommentaryText).toHaveBeenCalledWith({
      itemId: expect.stringContaining(":acp:commentary:1"),
      text: "Checking...",
    });
    expect(order.slice(0, 2)).toEqual(["commentary:Checking...", "tool:t-1"]);
    expect(result.assistantTexts).toEqual(["All set."]);
  });
  it("routes pre-tool commentary through block streaming or commentary payloads depending on flush callback", async () => {
    const runWith = async (overrides: Record<string, unknown>) => {
      streamMock.consume.mockImplementationOnce(
        async (params: {
          onPromptStarted?: () => void;
          onOutputEvent?: (event: AcpRuntimeEvent) => Promise<void>;
        }) => {
          params.onPromptStarted?.();
          await params.onOutputEvent?.(chunk("Working on it..."));
          await params.onOutputEvent?.(tool);
          await params.onOutputEvent?.(chunk("Done."));
          return { sawOutput: true, terminalStatus: "completed" };
        },
      );
      return await runAttempt(makeInput(overrides));
    };

    const blockReply = vi.fn();
    const blockFlush = vi.fn();
    const streamed = await runWith({ onBlockReply: blockReply, onBlockReplyFlush: blockFlush });
    expect(blockReply).toHaveBeenCalledTimes(1);
    expect(blockReply).toHaveBeenCalledWith({ text: "Working on it..." });
    expect(blockFlush).toHaveBeenCalledWith({ reason: "tool_start", assistantMessageIndex: 0 });
    expect(streamed.assistantTexts).toEqual(["Done."]);

    const commentaryBlockReply = vi.fn();
    const commentary = await runWith({ onBlockReply: commentaryBlockReply });
    expect(commentaryBlockReply).toHaveBeenCalledTimes(1);
    expect(commentaryBlockReply).toHaveBeenCalledWith({
      text: "Working on it...",
      isCommentary: true,
    });
    expect(commentary.assistantTexts).toEqual(["Done."]);

    const silentCommentary = vi.fn();
    const silentBlockReply = vi.fn();
    await runWith({
      silentExpected: true,
      onCommentaryText: silentCommentary,
      onBlockReply: silentBlockReply,
    });
    expect(silentCommentary).not.toHaveBeenCalled();
    expect(silentBlockReply).not.toHaveBeenCalled();
  });
  it("does not glue pre-tool commentary onto a recovered Antigravity retry answer", async () => {
    let prompts = 0;
    streamMock.consume.mockImplementation(
      async (params: Parameters<typeof consumeAcpTurnStream>[0]) => {
        prompts += 1;
        await params.onPromptStarted?.({ authoritative: true });
        if (prompts === 1) {
          await params.onOutputEvent?.({
            type: "text_delta",
            stream: "output",
            text: "Checking reminders...",
          });
          await params.onOutputEvent?.({
            type: "tool_call",
            toolCallId: "read-1",
            status: "completed",
            text: "Read complete",
          });
          await params.onOutputEvent?.({
            type: "text_delta",
            stream: "output",
            text: "\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n",
          });
        } else {
          await params.onOutputEvent?.({
            type: "text_delta",
            stream: "output",
            text: "Set for 8:00 AM.",
          });
        }
        return { sawOutput: true, terminalStatus: "completed" };
      },
    );
    const runtime = makeRuntime();
    vi.mocked(runtime.advertisesAntigravity).mockResolvedValue(true);
    const onPartialReply = vi.fn();
    const onCommentaryText = vi.fn();
    const result = await runAttempt(
      makeInput({ onPartialReply, onCommentaryText }),
      runtime,
      ["fixture"],
      "antigravity",
    );
    expect(result.terminal.kind).toBe("ok");
    expect(prompts).toBe(2);
    expect(onCommentaryText).toHaveBeenCalledTimes(1);
    expect(onCommentaryText).toHaveBeenCalledWith({
      itemId: expect.stringContaining(":acp:commentary:1"),
      text: "Checking reminders...",
    });
    expect(result.assistantTexts).toEqual(["Set for 8:00 AM."]);
    expect(JSON.stringify(onPartialReply.mock.calls)).not.toContain("NOT_FOUND");
  }, 10_000);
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
  it("marks a tool start that follows visible text so clients show that text as commentary", async () => {
    const read = (toolCallId: string): AcpRuntimeEvent => ({ ...tool, toolCallId });
    streamMock.consume.mockImplementation(
      async (params: { onOutputEvent: (event: AcpRuntimeEvent) => Promise<void> }) => {
        for (const event of [
          read("before-text"),
          chunk("Reading the notes."),
          read("after-text"),
          read("same-batch"),
          chunk("NO_REPLY"),
          read("after-silent"),
          chunk("The codeword is MANGO-42."),
        ]) {
          await params.onOutputEvent(event);
        }
        return { sawOutput: true, terminalStatus: "completed" };
      },
    );
    const onAgentEvent = vi.fn();
    const result = await runAttempt(makeInput({ onAgentEvent }));
    expect(result.terminal.kind).toBe("ok");
    const starts = onAgentEvent.mock.calls
      .map(([event]) => event)
      .filter((event) => event.stream === "tool" && event.data.phase === "start")
      .map((event) => [event.data.toolCallId, event.data.followsAssistantText]);
    expect(starts).toEqual([
      ["before-text", undefined],
      ["after-text", true],
      ["same-batch", undefined],
      ["after-silent", undefined],
    ]);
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
    expect(decision).toEqual({ outcome: "selected", optionId: "allow" });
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
  // Antigravity 1.5.25 shape: the exact tool name plus a display title.
  const openclawRequest = {
    ...nativeRequest,
    raw: {
      ...nativeRequest.raw,
      toolCall: {
        toolCallId: "tool-2",
        name: "mcp_openclaw_message",
        title: "Run mcp_openclaw_message",
        kind: "other",
      },
    },
  };
  const nativeLookalikeRequest = {
    ...nativeRequest,
    raw: {
      ...nativeRequest.raw,
      toolCall: { toolCallId: "tool-3", name: "run_command", title: "mcp_openclaw_message" },
    },
  };
  const displayTitleOnlyRequest = {
    ...nativeRequest,
    raw: {
      ...nativeRequest.raw,
      toolCall: { toolCallId: "tool-4", title: "Run mcp_openclaw_message" },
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
        for (const request of [
          nativeRequest,
          openclawRequest,
          nativeLookalikeRequest,
          displayTitleOnlyRequest,
        ]) {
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
    expect(runtime.ensureSession.mock.calls.at(-1)?.[0]).toMatchObject({
      sessionKey: "agent:agent-1:harness:acp-antigravity:session-1:contained",
      agentCommand: ["agy", "acp", "--gemini-dir", "/contained/gemini"],
      cwd: "/contained/cwd",
      bridgeSession: expect.objectContaining({ contained: true }),
    });
    expect(toolsMock.open).toHaveBeenCalledWith({
      hostOwnedTools: ["ls", "read", "write", "edit", "apply_patch", "exec", "process"],
      excludedTools: ["sessions_yield"],
    });
    expect(decisions).toEqual([
      { outcome: "selected", optionId: "reject" },
      { outcome: "allow_once" },
      { outcome: "selected", optionId: "reject" },
      { outcome: "selected", optionId: "reject" },
    ]);
    expect(requestApproval).not.toHaveBeenCalled();
  });

  it.each([
    ["accepts a matching", ["read", "message"], "ok"],
    ["refuses a narrower", ["read"], "failed"],
  ])(
    "%s prompt-hook restriction by the callable tools behind the catalog controls, not an unavailable widget",
    async (_label, toolsAllow, kind) => {
      initializeGlobalHookRunner(
        createMockPluginRegistry([
          { hookName: "before_prompt_build", handler: () => ({ toolsAllow }) },
        ]),
      );
      streamMock.consume.mockResolvedValue({ sawOutput: true, terminalStatus: "completed" });
      toolsMock.open.mockResolvedValueOnce({
        ...loopback(),
        toolNames: ["tool_search", "tool_describe", "dispatch_action"],
        targetToolNames: ["read", "message"],
      });
      const result = await runContained(
        makeInput({ pluginHarnessToolPolicyRestricted: true }),
        containedRuntime(["default"]),
      );
      expect(result.terminal.kind).toBe(kind);
    },
  );

  it("refuses a prompt-hook restriction it cannot check behind the catalog controls", async () => {
    initializeGlobalHookRunner(
      createMockPluginRegistry([
        { hookName: "before_prompt_build", handler: () => ({ toolsAllow: ["read", "message"] }) },
      ]),
    );
    streamMock.consume.mockResolvedValue({ sawOutput: true, terminalStatus: "completed" });
    toolsMock.open.mockResolvedValueOnce({
      ...loopback(),
      toolNames: ["tool_search", "tool_describe", "dispatch_action", "read", "message"],
    });
    const result = await runContained(
      makeInput({ pluginHarnessToolPolicyRestricted: true }),
      containedRuntime(["default"]),
    );
    expect(result.terminal).toMatchObject({
      kind: "failed",
      error: expect.objectContaining({ message: expect.stringContaining("prompt-hook") }),
    });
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
      message: expect.stringContaining('stayed in permission mode "auto"'),
      desktopMessage: expect.stringContaining('stayed in permission mode "auto"'),
      userMessage:
        "Google Antigravity could not start for this conversation. Please ask the operator to check the Gateway setup.",
    });
    expect(streamMock.consume).not.toHaveBeenCalled();
  });

  it("keeps an unrestricted turn in its normal session", async () => {
    streamMock.consume.mockResolvedValue({ sawOutput: true, terminalStatus: "completed" });
    const runtime = containedRuntime(["auto"]);
    await runContained(makeInput(), runtime);
    expect(containedMock.prepare).not.toHaveBeenCalled();
    expect(runtime.setConfigOption).not.toHaveBeenCalled();
    expect(runtime.ensureSession.mock.calls.at(-1)?.[0]).toMatchObject({
      sessionKey: "agent:agent-1:harness:acp-antigravity:session-1",
      agentCommand: ["agy", "acp"],
    });
    expect(streamMock.consume).toHaveBeenCalledTimes(1);
    const promptText = streamMock.consume.mock.calls[0]?.[0]?.turn?.text as string;
    expect(promptText).toContain("hello");
    expect(promptText).not.toContain("Antigravity built-in tools are disabled in this turn");
  });

  it("tells contained turns that native tools are denied and to use the openclaw MCP server", async () => {
    streamMock.consume.mockResolvedValue({ sawOutput: true, terminalStatus: "completed" });
    const runtime = containedRuntime(["default"]);
    await runContained(makeInput({ pluginHarnessToolPolicyRestricted: true }), runtime);
    expect(streamMock.consume).toHaveBeenCalledTimes(1);
    const promptText = streamMock.consume.mock.calls[0]?.[0]?.turn?.text as string;
    expect(promptText).toContain("Antigravity built-in tools are disabled in this turn");
    expect(promptText).toContain("Use only tools from the `openclaw` MCP server.");
  });

  it("tells contained turns without OpenClaw tools to answer without calling tools", async () => {
    toolsMock.open.mockResolvedValueOnce({ ...loopback(), toolNames: [] });
    streamMock.consume.mockResolvedValue({ sawOutput: true, terminalStatus: "completed" });
    const runtime = containedRuntime(["default"]);
    await runContained(makeInput({ pluginHarnessToolPolicyRestricted: true }), runtime);
    expect(streamMock.consume).toHaveBeenCalledTimes(1);
    const promptText = streamMock.consume.mock.calls[0]?.[0]?.turn?.text as string;
    expect(promptText).toContain("Antigravity built-in tools are disabled in this turn");
    expect(promptText).toContain("no other tools are available. Answer without calling tools.");
    expect(promptText).not.toContain("Before each tool batch");
  });

  it("passes served exec/process tool names to the prompt build helper", async () => {
    const spy = vi.spyOn(
      await import("openclaw/plugin-sdk/agent-harness-runtime"),
      "resolveAgentHarnessBeforePromptBuildResult",
    );
    toolsMock.open.mockResolvedValueOnce({ ...loopback(), toolNames: ["exec", "process"] });
    streamMock.consume.mockResolvedValue({ sawOutput: true, terminalStatus: "completed" });
    await runContained(
      makeInput({ pluginHarnessToolPolicyRestricted: true }),
      containedRuntime(["default"]),
    );
    expect(spy.mock.calls.at(-1)?.[0]?.execContext?.toolNames()).toEqual(["exec", "process"]);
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
    await captureActiveRun((registered) => {
      handle = registered;
      record("registered");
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
        const tool = async (status: string, details: Record<string, unknown> = {}) => {
          const event = {
            type: "tool_call",
            toolCallId: "sleep-1",
            title: "sleep",
            status,
            ...details,
          };
          await params.onOutputEvent(event);
          await params.onEvent(event);
        };
        params.onPromptStarted({ authoritative: true });
        record("prompt started");
        elapse(61_000);
        record("silent for a minute");
        await params.onEvent({ type: "status", text: "usage updated", tag: "usage_update" });
        record("usage update");
        const mcp = { toolCallId: "mcp-1", kind: "execute" };
        await tool("in_progress", { ...mcp, rawInput: { server: "probe", arguments: {} } });
        elapse(14 * 60_000);
        record("MCP call quiet for 14 minutes");
        elapse(2 * 60_000);
        record("MCP call quiet for 16 minutes");
        await tool("pending", { kind: "execute", rawInput: { command: "sleep 960" } });
        await tool("in_progress");
        elapse(16 * 60_000);
        record("command quiet for 16 minutes beside the MCP call");
        await tool("completed", mcp);
        await tool("completed");
        elapse(61_000);
        record("silent for a minute after the command");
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
      ["MCP call quiet for 14 minutes", true],
      ["MCP call quiet for 16 minutes", false],
      ["command quiet for 16 minutes beside the MCP call", true],
      ["silent for a minute after the command", false],
      ["waiting 30 minutes on the user", true],
      ["user answered", true],
      ["settled", false],
    ]);
  });

  it("drops a command left open by a failed request before the retry", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    let handle: { ownsLiveness?: () => boolean } | undefined;
    await captureActiveRun((registered) => {
      handle = registered;
    });
    const owned: boolean[] = [];
    streamMock.consume.mockImplementation(
      async (params: Parameters<typeof consumeAcpTurnStream>[0]) => {
        await params.onPromptStarted?.({ authoritative: true });
        if (streamMock.consume.mock.calls.length === 1) {
          await params.onOutputEvent?.({
            type: "tool_call",
            text: "build",
            toolCallId: "build-1",
            kind: "execute",
            status: "in_progress",
            rawInput: { CommandLine: "build" },
          });
          owned.push(handle?.ownsLiveness?.() === true);
          await params.onOutputEvent?.({
            type: "text_delta",
            stream: "output",
            text: "\n⚠ UNAVAILABLE (code 503): The service is overloaded.\n",
          });
        } else {
          vi.setSystemTime(Date.now() + 16 * 60_000);
          owned.push(handle?.ownsLiveness?.() === true);
        }
        return { sawOutput: true, terminalStatus: "completed" };
      },
    );
    const runtime = makeRuntime();
    vi.mocked(runtime.advertisesAntigravity).mockResolvedValue(true);
    await runAttempt(makeInput(), runtime, ["fixture"], "antigravity");
    expect(owned).toEqual([true, false]);
  }, 10_000);

  it("ends a command's exemption when its request fails and is retried", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    let handle: { ownsLiveness?: () => boolean } | undefined;
    await captureActiveRun((registered) => {
      handle = registered;
    });
    const owned: Array<[string, boolean]> = [];
    const recordAfter = (minutes: number, label: string) => {
      vi.setSystemTime(Date.now() + minutes * 60_000);
      owned.push([label, handle?.ownsLiveness?.() === true]);
    };
    streamMock.consume.mockImplementation(
      async (params: Parameters<typeof consumeAcpTurnStream>[0]) => {
        const build = (status: "in_progress" | "completed") =>
          params.onOutputEvent?.({
            type: "tool_call",
            text: "build",
            toolCallId: "build-1",
            kind: "execute",
            status,
            rawInput: { CommandLine: "build" },
          });
        await params.onPromptStarted?.({ authoritative: true });
        if (streamMock.consume.mock.calls.length === 1) {
          await build("in_progress");
          recordAfter(0, "command running");
          await params.onOutputEvent?.({
            type: "text_delta",
            stream: "output",
            text: "\n⚠ UNAVAILABLE (code 503): The service is overloaded.\n",
          });
        } else {
          recordAfter(10, "retry silent for 10 minutes");
          recordAfter(6, "retry silent for 16 minutes");
          await build("in_progress");
          recordAfter(16, "command reported again, quiet for 16 minutes");
          await build("completed");
          recordAfter(7, "silent for 7 minutes after the command");
        }
        return { sawOutput: true, terminalStatus: "completed" };
      },
    );
    const runtime = makeRuntime();
    vi.mocked(runtime.advertisesAntigravity).mockResolvedValue(true);
    await runAttempt(makeInput(), runtime, ["fixture"], "antigravity");
    expect(owned).toEqual([
      ["command running", true],
      ["retry silent for 10 minutes", true],
      ["retry silent for 16 minutes", false],
      ["command reported again, quiet for 16 minutes", true],
      ["silent for 7 minutes after the command", false],
    ]);
  }, 10_000);

  it("runs an internal transcript continuation without a user-turn recorder", async () => {
    const promptBuild = vi.fn(() => ({}));
    initializeGlobalHookRunner(
      createMockPluginRegistry([{ hookName: "before_prompt_build", handler: promptBuild }]),
    );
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
    const [event] = promptBuild.mock.calls[0] as unknown as [Record<string, unknown>];
    expect(event).toMatchObject({ prompt: "hello", currentUserMessage: "" });
    expect(event).not.toHaveProperty("currentUserMessageId");
  });

  it.each([
    { steer: true, rejection: undefined, available: true, accepted: true },
    { steer: true, rejection: "ACP_TURN_NOT_ACTIVE", available: true, accepted: false },
    { steer: false, rejection: undefined, available: false, accepted: false },
  ])(
    "steers input into the running turn only when the agent accepts it (%o)",
    async ({ steer, rejection, available, accepted }) => {
      let handle: Parameters<typeof setActiveEmbeddedRun>[1] | undefined;
      await captureActiveRun((registered) => {
        handle = registered;
      });
      const runtime = Object.assign(makeRuntime(), {
        getCapabilities: vi.fn(async () => ({ controls: [], steer })),
        steerTurn: vi.fn(async (request: { assertActive?: () => void }) => {
          request.assertActive?.();
          if (rejection) {
            throw Object.assign(new Error("no active turn"), { code: rejection });
          }
        }),
      });
      const steered = makeRecorder();
      const onQueueAccepted = vi.fn();
      const assertCurrent = vi.fn();
      let outcome: unknown;
      let turnRequestId: string | undefined;
      streamMock.consume.mockImplementation(
        async (params: { onPromptStarted: () => void; turn: { requestId: string } }) => {
          turnRequestId = params.turn.requestId;
          params.onPromptStarted();
          const injection = handle?.messageInjectionV2;
          expect(injection?.isAvailable()).toBe(available);
          if (available) {
            outcome = await injection
              ?.queueMessageAsync?.(
                "Also say BANANA",
                { userTurnTranscriptRecorder: steered, onQueueAccepted },
                {
                  assertCurrent,
                  prepareCurrent: async () => {},
                  compatAssertCurrent: () => {},
                },
                "source-bound",
              )
              .catch((error: unknown) => (error instanceof Error ? error.message : String(error)));
          }
          return { sawOutput: true, terminalStatus: "completed" };
        },
      );
      const result = await runAttempt(makeInput(), runtime);
      expect(result.terminal).toEqual({ kind: "ok" });
      expect(handle?.messageInjectionV2?.isAvailable()).toBe(false);
      expect(runtime.steerTurn.mock.calls).toEqual(
        available
          ? [
              [
                expect.objectContaining({
                  handle: {
                    sessionKey: "native-session-1",
                    runtimeSessionName: "native-session-1",
                    backend: "acpx",
                  },
                  requestId: turnRequestId,
                  text: "Also say BANANA",
                }),
              ],
            ]
          : [],
      );
      expect(assertCurrent).toHaveBeenCalledTimes(available ? 1 : 0);
      expect(onQueueAccepted.mock.calls).toEqual(accepted ? [[true]] : []);
      expect(steered.persistApproved).toHaveBeenCalledTimes(accepted ? 1 : 0);
      expect(outcome).toBe(available && !accepted ? "no active turn" : undefined);
    },
  );

  async function startSteeringDuringStartup(input = makeInput()) {
    let handle: Parameters<typeof setActiveEmbeddedRun>[1] | undefined;
    await captureActiveRun((registered) => {
      handle = registered;
    });
    const capabilities = Promise.withResolvers<{ controls: []; steer: boolean }>();
    const runtime = Object.assign(makeRuntime(), {
      getCapabilities: vi.fn(() => capabilities.promise),
      steerTurn: vi.fn(async (request: { text: string; assertActive?: () => void }) => {
        request.assertActive?.();
      }),
    });
    const result = runAttempt(input, runtime);
    await vi.waitFor(() => expect(runtime.getCapabilities).toHaveBeenCalledOnce(), {
      timeout: 10_000,
    });
    const injection = handle?.messageInjectionV2;
    const send = (text: string, options: Record<string, unknown> = {}) => {
      const steered = makeRecorder();
      const onQueueAccepted = vi.fn();
      const onQueueSettled = vi.fn();
      const outcome = injection
        ?.queueMessageAsync?.(
          text,
          { userTurnTranscriptRecorder: steered, onQueueAccepted, onQueueSettled, ...options },
          {
            assertCurrent: () => {},
            prepareCurrent: async () => {},
            compatAssertCurrent: () => {},
          },
          "source-bound",
        )
        .then(
          () => "accepted",
          (error: unknown) => `rejected: ${error instanceof Error ? error.message : String(error)}`,
        );
      return { outcome, steered, onQueueAccepted, onQueueSettled };
    };
    return { injection, runtime, capabilities, result, send };
  }

  it("keeps input sent during startup ahead of input sent after the turn starts", async () => {
    const { injection, runtime, capabilities, result, send } = await startSteeringDuringStartup();
    expect(injection?.isAvailable()).toBe(true);
    let prompt = "early";
    const early = send(prompt, {
      currentInboundContext: { text: "", refreshQueuedMessage: async () => ({ prompt }) },
    });
    await Promise.resolve();
    prompt = "edited early";
    expect(runtime.steerTurn).not.toHaveBeenCalled();
    let late: ReturnType<typeof send> | undefined;
    streamMock.consume.mockImplementation(async (params: { onPromptStarted: () => void }) => {
      params.onPromptStarted();
      expect(await early.outcome).toBe("accepted");
      late = send("late");
      expect(await late.outcome).toBe("accepted");
      return { sawOutput: true, terminalStatus: "completed" };
    });
    capabilities.resolve({ controls: [], steer: true });
    expect((await result).terminal).toEqual({ kind: "ok" });
    expect(runtime.steerTurn.mock.calls.map(([request]) => request.text)).toEqual([
      "edited early",
      "late",
    ]);
    for (const sent of [early, late!]) {
      expect(sent.onQueueAccepted.mock.calls).toEqual([[true]]);
      expect(sent.onQueueSettled).toHaveBeenCalledOnce();
      expect(sent.steered.persistApproved).toHaveBeenCalledOnce();
    }
    expect(injection?.isAvailable()).toBe(false);
  });

  it("reads group context sent during startup only when the steer is submitted", async () => {
    const { runtime, capabilities, result, send } = await startSteeringDuringStartup();
    let history = "Meet on Thursday";
    const consumeForSubmission = vi.fn(() => ({ text: history }));
    const early = send("Confirm the day", {
      currentInboundContext: { text: "stale", consumeForSubmission },
    });
    await Promise.resolve();
    history = "Meet on Friday";
    streamMock.consume.mockImplementation(async (params: { onPromptStarted: () => void }) => {
      params.onPromptStarted();
      expect(await early.outcome).toBe("accepted");
      return { sawOutput: true, terminalStatus: "completed" };
    });
    expect(consumeForSubmission).not.toHaveBeenCalled();
    capabilities.resolve({ controls: [], steer: true });
    expect((await result).terminal).toEqual({ kind: "ok" });
    expect(consumeForSubmission).toHaveBeenCalledOnce();
    expect(runtime.steerTurn.mock.calls.map(([request]) => request.text)).toEqual([
      "Meet on Friday\n\nConfirm the day",
    ]);
  });

  it.each(["unsupported", "cancelled", "timed out", "turn ended"] as const)(
    "returns input held during startup to the host exactly once when %s",
    async (exit) => {
      const turn = new AbortController();
      const source = new AbortController();
      const { injection, runtime, capabilities, result, send } = await startSteeringDuringStartup(
        makeInput({ abortSignal: turn.signal }),
      );
      const turnEnd = Promise.withResolvers<void>();
      streamMock.consume.mockImplementation(async (params: { onPromptStarted: () => void }) => {
        params.onPromptStarted();
        await turnEnd.promise;
        return { sawOutput: true, terminalStatus: "completed" };
      });
      const held = send("early", {
        abortSignal: source.signal,
        ...(exit === "timed out" ? { deliveryTimeoutMs: 10 } : {}),
      });
      if (exit === "unsupported") {
        capabilities.resolve({ controls: [], steer: false });
      } else if (exit === "cancelled") {
        source.abort(new Error("source cancelled"));
      } else if (exit === "turn ended") {
        turn.abort(new Error("turn ended"));
      }
      expect(await held.outcome).toMatch(/^rejected: /);
      capabilities.resolve({ controls: [], steer: true });
      turnEnd.resolve();
      expect((await result).terminal.kind).toBe(exit === "turn ended" ? "aborted" : "ok");
      expect(runtime.steerTurn).not.toHaveBeenCalled();
      expect(held.onQueueAccepted).not.toHaveBeenCalled();
      expect(held.onQueueSettled).toHaveBeenCalledOnce();
      expect(held.steered.persistApproved).not.toHaveBeenCalled();
      expect(injection?.isAvailable()).toBe(false);
    },
  );

  it.each(["preparing", "loading", "submitting"] as const)(
    "keeps the delivery deadline on a ready turn while %s",
    async (stall) => {
      let handle: Parameters<typeof setActiveEmbeddedRun>[1] | undefined;
      await captureActiveRun((registered) => {
        handle = registered;
      });
      const release = Promise.withResolvers<void>();
      const sent: string[] = [];
      const runtime = Object.assign(makeRuntime(), {
        getCapabilities: vi.fn(async () => ({ controls: [], steer: true })),
        steerTurn: vi.fn(async (request: { text: string; assertActive?: () => void }) => {
          if (stall === "loading") {
            await release.promise;
          }
          request.assertActive?.();
          sent.push(request.text);
          if (stall === "submitting") {
            await release.promise;
          }
        }),
      });
      const steered = makeRecorder();
      const onQueueAccepted = vi.fn();
      const onQueueSettled = vi.fn();
      let outcome: unknown;
      streamMock.consume.mockImplementation(async (params: { onPromptStarted: () => void }) => {
        params.onPromptStarted();
        outcome = await handle?.messageInjectionV2
          ?.queueMessageAsync?.(
            "late",
            {
              userTurnTranscriptRecorder: steered,
              onQueueAccepted,
              onQueueSettled,
              deliveryTimeoutMs: 10,
            },
            {
              assertCurrent: () => {},
              prepareCurrent: async () => {
                if (stall === "preparing") {
                  await new Promise((resolve) => {
                    setTimeout(resolve, 50);
                  });
                }
              },
              compatAssertCurrent: () => {},
            },
            "source-bound",
          )
          .catch(() => "rejected");
        release.resolve();
        return { sawOutput: true, terminalStatus: "completed" };
      });
      expect((await runAttempt(makeInput(), runtime)).terminal).toEqual({ kind: "ok" });
      await Promise.allSettled(runtime.steerTurn.mock.results.map((call) => call.value));
      expect(runtime.steerTurn).toHaveBeenCalledTimes(stall === "preparing" ? 0 : 1);
      expect(outcome).toEqual(
        stall === "submitting"
          ? expect.objectContaining({ transcriptCommit: "unconfirmed" })
          : "rejected",
      );
      expect(sent).toEqual(stall === "submitting" ? ["late"] : []);
      expect(onQueueAccepted).not.toHaveBeenCalled();
      expect(onQueueSettled).toHaveBeenCalledOnce();
      expect(steered.persistApproved).not.toHaveBeenCalled();
    },
  );

  it("withdraws a steer whose delegate lookup outlasts the final source reply", async () => {
    let handle: Parameters<typeof setActiveEmbeddedRun>[1] | undefined;
    await captureActiveRun((registered) => {
      handle = registered;
    });
    const delivered = new AbortController();
    toolsMock.open.mockResolvedValue({ ...loopback(), finalSourceReplySignal: delivered.signal });
    toolsMock.close.mockResolvedValue({ didDeliverSourceReplyViaMessageTool: true });
    const lookup = Promise.withResolvers<void>();
    const sent: string[] = [];
    const runtime = Object.assign(toolsRuntime(), {
      getCapabilities: vi.fn(async () => ({ controls: [], steer: true })),
      steerTurn: vi.fn(async (request: { text: string; assertActive?: () => void }) => {
        await lookup.promise;
        request.assertActive?.();
        sent.push(request.text);
      }),
    });
    const onQueueAccepted = vi.fn();
    let outcome: unknown;
    streamMock.consume.mockImplementation(
      async ({
        turn,
        onPromptStarted,
      }: {
        turn: { signal?: AbortSignal };
        onPromptStarted: () => void;
      }) => {
        onPromptStarted();
        const queued = handle?.messageInjectionV2
          ?.queueMessageAsync?.(
            "after the reply",
            { onQueueAccepted },
            {
              assertCurrent: () => {},
              prepareCurrent: async () => {},
              compatAssertCurrent: () => {},
            },
            "source-bound",
          )
          .catch(() => "rejected");
        await vi.waitFor(() => expect(runtime.steerTurn).toHaveBeenCalledOnce());
        delivered.abort();
        lookup.resolve();
        outcome = await queued;
        await new Promise<void>((resolve) => {
          if (turn.signal?.aborted) {
            resolve();
          }
          turn.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        return { sawOutput: true, terminalStatus: "cancelled" };
      },
    );
    expect((await runToolsTurn(makeInput(), runtime)).terminal.kind).toBe("ok");
    expect(outcome).toBe("rejected");
    expect(sent).toEqual([]);
    expect(onQueueAccepted).not.toHaveBeenCalled();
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
      idempotencyKey: `${lastRequestId.replace(/:acp-compact:.*$/u, "").replace(/:acp-retry$/u, "")}:acp:assistant`,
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

  it("keeps the measured native context after a backend-error retry", async () => {
    streamMock.consume.mockResolvedValue({ sawOutput: false, terminalStatus: "completed" });
    await runAttempt(
      makeInput({ contextTokenBudget: 1_000_000, prompt: "hello", timeoutMs: 5_001 }),
      continuing(860_000, "previous-user:acp:done:acp-retry"),
    );
    expect(sentTexts()[0]).toBe("/compact");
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
    await captureActiveRun((registered) => {
      handle = registered;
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
      params.onEvent?.(usageUpdate(0));
      params.onEvent?.(usageUpdate(42_500));
      params.onEvent?.(usageUpdate(-5));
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

it("reports agent-initiated compaction as compaction progress while the turn runs", async () => {
  const compacting: boolean[] = [];
  streamMock.consume.mockImplementation(
    async (params: { onEvent?: (event: AcpRuntimeEvent) => void }) => {
      const compaction = (status: string) =>
        params.onEvent?.({
          type: "status",
          text: `compaction ${status}`,
          tag: "compaction_update",
          compaction: { compactionId: "c-1", status },
        });
      compaction("in_progress");
      compacting.push(isActiveCompacting());
      params.onEvent?.({
        type: "status",
        text: "compaction summary",
        tag: "compaction_summary_chunk",
        compaction: { compactionId: "c-1", summary: "partial" },
      });
      compaction("completed");
      compacting.push(isActiveCompacting());
      return { sawOutput: true, terminalStatus: "completed" };
    },
  );
  let handle: Parameters<typeof setActiveEmbeddedRun>[1] | undefined;
  await captureActiveRun((registered) => {
    handle = registered;
  });
  const isActiveCompacting = () => handle?.isCompacting?.() === true;
  const onAgentEvent = vi.fn();
  expect((await runAttempt(makeInput({ onAgentEvent }))).terminal.kind).toBe("ok");
  expect(compacting).toEqual([true, false]);
  expect(
    onAgentEvent.mock.calls
      .map(([event]) => event)
      .filter((event: { stream: string }) => event.stream === "compaction"),
  ).toEqual([
    { stream: "compaction", data: { phase: "start" } },
    { stream: "compaction", data: { phase: "end", completed: true } },
  ]);
});

it("forwards matched per-request usage and reasoning tokens into attemptUsage", async () => {
  let turnRequestId = "";
  streamMock.consume.mockImplementation(
    async (params: { turn: { requestId: string }; onEvent?: (event: AcpRuntimeEvent) => void }) => {
      turnRequestId = params.turn.requestId;
      params.onEvent?.(usageUpdate(25_750));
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
    const runtime = makeRuntime();
    vi.mocked(runtime.advertisesAntigravity).mockResolvedValue(true);

    const result = await runInHarnessToolAuthorityForTest(input, "acpx", async (prepared) =>
      runAcpHarnessAttempt({
        input: prepared as AgentHarnessAttemptParamsV2,
        runtime,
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

  it("keeps an answer that ends with the verification notice text", async () => {
    streamMock.consume.mockImplementation(
      async (params: Parameters<typeof consumeAcpTurnStream>[0]) => {
        await params.onPromptStarted?.({ authoritative: true });
        await params.onOutputEvent?.({
          type: "text_delta",
          stream: "output",
          text: "Antigravity shows this line when the account needs checking:\n⚠ Verification Required\n",
        });
        return { sawOutput: true, terminalStatus: "completed" };
      },
    );
    const runtime = makeRuntime();
    vi.mocked(runtime.advertisesAntigravity).mockResolvedValue(true);
    const result = await runAttempt(makeInput(), runtime, ["fixture"], "antigravity");
    expect(result.terminal).toEqual({ kind: "ok" });
    expect(result.assistantTexts[0]).toContain("⚠ Verification Required");
  });

  it("fails with account guidance when the continuation asks for verification", async () => {
    let prompts = 0;
    streamMock.consume.mockImplementation(
      async (params: Parameters<typeof consumeAcpTurnStream>[0]) => {
        prompts += 1;
        await params.onPromptStarted?.({ authoritative: true });
        await params.onOutputEvent?.({
          type: "text_delta",
          stream: "output",
          text:
            prompts === 1
              ? "Checking.\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n"
              : "\n⚠ Verification Required\n",
        });
        return { sawOutput: true, terminalStatus: "completed" };
      },
    );
    const runtime = makeRuntime();
    vi.mocked(runtime.advertisesAntigravity).mockResolvedValue(true);
    const result = await runAttempt(makeInput(), runtime, ["fixture"], "antigravity");
    expect(prompts).toBe(2);
    expect(result.terminal).toMatchObject({ kind: "failed", source: "prompt" });
    expect((result.terminal as { error: Error }).error.cause).toBeInstanceOf(ProviderAuthFailure);
    expect(transcriptMock.appendStrict).not.toHaveBeenCalled();
  }, 10_000);
});

describe("runAcpHarnessAttempt Antigravity backend errors", () => {
  async function runBackendErrorTurn(flags: string[]) {
    let outcome:
      | {
          result: Awaited<ReturnType<typeof runAttempt>>;
          history: string[];
          shown: string[];
        }
      | undefined;
    await withProcessRuntime("acpx-agy-backend-error", async ({ runtime, directory }) => {
      streamMock.consume.mockImplementation(actualStream.consumeAcpTurnStream);
      const onPartialReply = vi.fn();
      const onAgentEvent = vi.fn();
      const result = await runAttempt(
        makeInput({ modelId: "initial", timeoutMs: 20_000, onPartialReply, onAgentEvent }),
        runtime,
        [process.execPath, ownerAgentScript, directory, "--model-controls", ...flags],
      );
      const session = (await fs.readdir(directory)).find((name) => name.endsWith(".json"));
      outcome = {
        result,
        history: JSON.parse(await fs.readFile(path.join(directory, session!), "utf8")).history,
        shown: [
          ...onPartialReply.mock.calls.map(([reply]) => reply.text),
          ...onAgentEvent.mock.calls
            .filter(([event]) => event.stream === "assistant")
            .map(([event]) => event.data.text),
        ],
      };
    });
    return outcome!;
  }

  it("continues the same chat once and keeps the error out of the reply", async () => {
    const { result, history, shown } = await runBackendErrorTurn([
      "--antigravity",
      "--backend-error=1:NOT_FOUND:404",
    ]);
    expect(result.terminal).toEqual({ kind: "ok" });
    expect(history.at(-1)).toBe("continue");
    expect(history).toHaveLength(2);
    expect(shown.length).toBeGreaterThan(0);
    expect(shown.some((text) => text.includes("⚠"))).toBe(false);
    const [reply] = result.assistantTexts;
    expect(reply).toMatch(/^Checking\.\n\n\{/);
    expect(reply).not.toContain("⚠");
    expect(transcriptMock.appendStrict).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(transcriptMock.appendStrict.mock.calls)).not.toContain("⚠");
  }, 25_000);

  it.each([
    ["2:NOT_FOUND:404", 404, "NOT_FOUND", 2],
    ["1:PERMISSION_DENIED:403", 403, "PERMISSION_DENIED", 1],
  ])(
    "fails with a classified provider error (%s)",
    async (spec, status, code, prompts) => {
      const { result, history, shown } = await runBackendErrorTurn([
        "--antigravity",
        `--backend-error=${spec}`,
      ]);
      expect(result.terminal).toMatchObject({
        kind: "failed",
        source: "prompt",
        error: {
          status,
          code,
          message: `Fixture ACP backend error: ${code} (code ${status}): Requested entity was not found.`,
        },
      });
      expect(history).toHaveLength(prompts);
      expect(shown.some((text) => text.includes("⚠"))).toBe(false);
      expect(transcriptMock.appendStrict).not.toHaveBeenCalled();
    },
    25_000,
  );

  const generationExhausted =
    "agent executor error: generating and executing: A response attempt was discarded due to a generation error\nOutput retries exhausted after 4 attempts";
  const unfinished =
    "agent executor error: generating and executing: transport error (InvalidArgument, HTTP 400): One example is:";
  const quotedCode =
    "agent executor error: generating and executing: transport error (InvalidArgument, HTTP 400): Example: RESOURCE_EXHAUSTED (code 429): quota: INVALID_ARGUMENT (code 400): Example: RESOURCE_EXHAUSTED (code 429): quota";
  const wrappedInvalidArgument =
    "agent executor error: generating and executing: transport error (InvalidArgument, HTTP 400): Request contains an invalid argument.: INVALID_ARGUMENT (code 400): Request contains an invalid argument.";
  it.each([
    {
      name: "exhausted generation retries",
      notice: generationExhausted,
      error: {
        message:
          "Fixture ACP generation failed: A response attempt was discarded due to a generation error. Output retries exhausted after 4 attempts",
      },
    },
    {
      name: "a wrapped HTTP 400",
      notice: wrappedInvalidArgument,
      error: {
        status: 400,
        code: "INVALID_ARGUMENT",
        message:
          "Fixture ACP backend error: INVALID_ARGUMENT (code 400): Request contains an invalid argument.",
      },
    },
    {
      name: "a wrapped HTTP 400 that quotes another code",
      notice: quotedCode,
      error: {
        status: 400,
        code: "INVALID_ARGUMENT",
        message: "Fixture ACP backend error: INVALID_ARGUMENT (code 400): Example",
        cause: {
          message: "INVALID_ARGUMENT (code 400): Example: RESOURCE_EXHAUSTED (code 429): quota",
        },
      },
    },
  ])(
    "fails the turn on an executor error with $name",
    async ({ notice, error }) => {
      const { result, history, shown } = await runBackendErrorTurn([
        "--antigravity",
        "--backend-error=1",
        `--backend-notice=${notice}`,
      ]);
      expect(result.terminal).toMatchObject({ kind: "failed", source: "prompt", error });
      expect(result.replayMetadata).toEqual({ hadPotentialSideEffects: false, replaySafe: true });
      expect(history).toHaveLength(1);
      expect(new Set(shown)).toEqual(new Set(["Checking."]));
      expect(transcriptMock.appendStrict).not.toHaveBeenCalled();
    },
    25_000,
  );

  const [discarded, retriesLine] = generationExhausted.split("\n");
  it.each([
    { name: "between its lines", chunks: [`\n⚠ ${discarded}`, `\n${retriesLine}`] },
    {
      name: "inside its second line",
      chunks: [`\n⚠ ${discarded}\nOutput retries exhausted after 4`, " attempts"],
    },
    {
      name: "before and inside the warning",
      chunks: ["Checking.", `⚠ ${discarded}`, `\n${retriesLine}`],
      shown: ["Checking."],
    },
    {
      name: "inside its executor prefix",
      chunks: ["\n⚠ agent exec", generationExhausted.slice("agent exec".length)],
    },
    {
      name: "inside a wrapped HTTP 400",
      chunks: [
        "\n⚠ agent executor error: generating and executing: transport error (InvalidArgument,",
        wrappedInvalidArgument.slice(wrappedInvalidArgument.indexOf(" HTTP 400")),
      ],
      message: "INVALID_ARGUMENT (code 400): Request contains an invalid argument.",
    },
    {
      name: "inside a coded error",
      chunks: ["\n⚠ PERMISSION_DENIED (code", " 403): The caller does not have permission."],
      message: "PERMISSION_DENIED (code 403): The caller does not have permission.",
    },
    ...["Request con", "Request contains an invalid argument"].map((end) => {
      const at = wrappedInvalidArgument.lastIndexOf(end) + end.length;
      return {
        name: `after "${end}" in a wrapped HTTP 400`,
        chunks: [`\n⚠ ${wrappedInvalidArgument.slice(0, at)}`, wrappedInvalidArgument.slice(at)],
        message: "INVALID_ARGUMENT (code 400): Request contains an invalid argument.",
      };
    }),
    ...[
      { name: "a wrapped HTTP 400", notice: wrappedInvalidArgument, start: "Request co" },
      {
        name: "a wrapped HTTP 400's code",
        notice: wrappedInvalidArgument,
        start: "INVALID_ARGUME",
      },
      { name: "a wrapped HTTP 400's prefix", notice: wrappedInvalidArgument, start: "age" },
      { name: "exhausted retries", notice: generationExhausted, start: "due to a ge" },
    ].map(({ name, notice, start }) => {
      const at = (start === "age" ? 0 : notice.lastIndexOf(start)) + start.length;
      return {
        name: `around a one-letter chunk of ${name}`,
        chunks: [`\n⚠ ${notice.slice(0, at)}`, notice.slice(at, at + 1), notice.slice(at + 1)],
        message:
          notice === generationExhausted
            ? "Output retries exhausted after 4 attempts"
            : "INVALID_ARGUMENT (code 400): Request contains an invalid argument.",
      };
    }),
    ...[" RESOURCE", "_EXHAUSTED", " (code 429)", " 429)", ": quota", "uota"].map((start) => {
      const at = quotedCode.lastIndexOf(start);
      return {
        name: `before "${start}" in a code quoted in a wrapped HTTP 400`,
        chunks: [`\n⚠ ${quotedCode.slice(0, at)}`, quotedCode.slice(at)],
        message: "INVALID_ARGUMENT (code 400): Example",
      };
    }),
    {
      name: "before one letter of a code quoted in a wrapped HTTP 400",
      chunks: [
        `\n⚠ ${quotedCode.slice(0, quotedCode.lastIndexOf(" RESOURCE"))}`,
        " R",
        "ESOURCE_EXHAUSTED (code 429): quota",
      ],
      message: "INVALID_ARGUMENT (code 400): Example",
    },
    {
      name: "before the words that lead to a quoted code",
      chunks: [
        `\n⚠ ${quotedCode.slice(0, quotedCode.lastIndexOf("ample:"))}`,
        "ample:",
        " RESOURCE_EXHAUSTED (code 429): quota",
      ],
      message: "INVALID_ARGUMENT (code 400): Example",
    },
    {
      name: "after a space inside a wrapped HTTP 400",
      chunks: [
        "\n⚠ " + wrappedInvalidArgument.replace(/contains an invalid argument\.$/, ""),
        "contains an invalid argument.",
      ],
      message: "INVALID_ARGUMENT (code 400): Request contains an invalid argument.",
    },
    {
      name: "between its lines and before a silent wake-up",
      chunks: [`\n⚠ ${discarded}`, `\n${retriesLine}`, "\n\nNO_REPLY"],
    },
    {
      name: "between its lines and before a wake-up without a line break",
      chunks: [`\n⚠ ${discarded}`, `\n${retriesLine}`, "NO_REPLY"],
    },
    {
      name: "between its lines and around a blank chunk before a wake-up",
      chunks: [`\n⚠ ${discarded}`, `\n${retriesLine}`, "\n\n", "NO_REPLY"],
    },
  ])(
    "recognizes a warning when a usage update arrives $name",
    async ({ chunks, shown = [], message = "Output retries exhausted after 4 attempts" }) => {
      streamMock.consume.mockImplementation(
        async (params: Parameters<typeof consumeAcpTurnStream>[0]) => {
          await params.onPromptStarted?.({ authoritative: true });
          for (const text of chunks) {
            await params.onOutputEvent?.({ type: "text_delta", stream: "output", text });
            await params.onEvent?.(usageUpdate(10_000));
          }
          return { sawOutput: true, terminalStatus: "completed" };
        },
      );
      const runtime = makeRuntime();
      vi.mocked(runtime.advertisesAntigravity).mockResolvedValue(true);
      const onPartialReply = vi.fn();
      const { terminal } = await runAttempt(
        makeInput({ onPartialReply }),
        runtime,
        ["fixture"],
        "antigravity",
      );
      expect(terminal).toMatchObject({
        kind: "failed",
        error: { message: expect.stringContaining(message) },
      });
      const partials = onPartialReply.mock.calls.map(([reply]) => reply.text).filter(Boolean);
      expect([...new Set(partials)]).toEqual(shown);
      expect(transcriptMock.appendStrict).not.toHaveBeenCalled();
    },
  );

  async function runMessage(chunks: string[], messageId?: string) {
    streamMock.consume.mockImplementation(
      async (params: Parameters<typeof consumeAcpTurnStream>[0]) => {
        await params.onPromptStarted?.({ authoritative: true });
        for (const [index, text] of chunks.entries()) {
          if (index === 1) {
            await params.onEvent?.(usageUpdate(10_000));
          }
          const event = { type: "text_delta", stream: "output", text, messageId } as const;
          await params.onOutputEvent?.(event);
        }
        return { sawOutput: true, terminalStatus: "completed" };
      },
    );
    const runtime = makeRuntime();
    vi.mocked(runtime.advertisesAntigravity).mockResolvedValue(true);
    const onPartialReply = vi.fn();
    const { terminal, assistantTexts } = await runAttempt(
      makeInput({ onPartialReply }),
      runtime,
      ["fixture"],
      "antigravity",
    );
    return { terminal, assistantTexts, partials: JSON.stringify(onPartialReply.mock.calls) };
  }

  it.each([
    { name: "exhausted retries", notice: generationExhausted, tool: false },
    { name: "a wrapped HTTP 400", notice: wrappedInvalidArgument, tool: false },
    { name: "exhausted retries before a tool call", notice: generationExhausted, tool: true },
  ])("keeps $name through a tagged silent wake-up", async ({ notice, tool }) => {
    for (const chunks of [
      ["<final>NO_REPLY</final>"],
      ["<", "final", ">NO", "_REPLY", "</fi", "nal>"],
      ["<think>Looking</think><final>NO_REPLY</final>"],
      ["<thi", "nk>Look", "ing</thin", "k>", "NO_", "REPLY"],
    ]) {
      streamMock.consume.mockImplementation(
        async (params: Parameters<typeof consumeAcpTurnStream>[0]) => {
          await params.onPromptStarted?.({ authoritative: true });
          await params.onOutputEvent?.({
            type: "text_delta",
            stream: "output",
            text: `Checking.\n⚠ ${notice}`,
          });
          await params.onEvent?.(usageUpdate(10_000));
          if (tool) {
            await params.onOutputEvent?.({
              type: "tool_call",
              toolCallId: "tool-1",
              title: "Read notes.md",
              text: "Read notes.md",
              status: "completed",
            });
          }
          for (const text of chunks) {
            await params.onOutputEvent?.({ type: "text_delta", stream: "output", text });
          }
          return { sawOutput: true, terminalStatus: "completed" };
        },
      );
      const runtime = makeRuntime();
      vi.mocked(runtime.advertisesAntigravity).mockResolvedValue(true);
      const onPartialReply = vi.fn();
      const { terminal } = await runAttempt(
        makeInput({ onPartialReply }),
        runtime,
        ["fixture"],
        "antigravity",
      );
      expect(terminal).toMatchObject({ kind: "failed", source: "prompt" });
      expect(JSON.stringify(onPartialReply.mock.calls)).not.toMatch(/⚠|final|NO_REPLY|Looking/);
      expect(transcriptMock.appendStrict).not.toHaveBeenCalled();
    }
  });

  it.each([
    { name: "exhausted retries", notice: generationExhausted },
    { name: "a wrapped HTTP 400", notice: wrappedInvalidArgument },
    {
      name: "a bare HTTP 403",
      notice: "PERMISSION_DENIED (code 403): The caller does not have permission.",
    },
  ])("fails on $name when its own message ends in silence", async ({ notice }) => {
    for (const chunks of [
      ["\n<think>Looking</think><final>NO_REPLY</final>"],
      ["\n<thi", "nk>Look", "ing</think>", "<fin", "al>NO_", "REPLY</final>"],
      ["\n", "NO_", "REPLY"],
      ["\n<think>⚠ Looking</think><final>NO_REPLY</final>"],
      ["\n<think>Looking\n", "⚠ Hm</think>", "<final>NO_REPLY</final>"],
    ]) {
      const { terminal, partials } = await runMessage([`Checking.\n⚠ ${notice}`, ...chunks], "m1");
      expect(terminal).toMatchObject({ kind: "failed", source: "prompt" });
      expect(partials).not.toMatch(/⚠|final|NO_|Looking/);
      expect(transcriptMock.appendStrict).not.toHaveBeenCalled();
    }
  });

  it.each([
    {
      name: "a paragraph after an executor example",
      chunks: [
        "⚠ agent executor error: generating and executing: this is an example.",
        "Try another model.",
      ],
      reply:
        "⚠ agent executor error: generating and executing: this is an example.\n\nTry another model.",
    },
    {
      name: "a paragraph after a capitalized warning",
      chunks: ["⚠ WARNING", " (see the docs) Try another model."],
      reply: "⚠ WARNING\n\n (see the docs) Try another model.",
    },
    ...[
      quotedCode.slice(0, quotedCode.indexOf(" RESOURCE")),
      wrappedInvalidArgument.slice(0, wrappedInvalidArgument.indexOf(" contains")),
      "PERMISSION",
      "agent executor",
    ].flatMap((start) =>
      [
        ["OK", ", the tests pass."],
        ["OK", ", the tests pass.\nSo", " merge it."],
      ].map((chunks) => ({
        name: `a reply sent as ${JSON.stringify(chunks)} after "${start.slice(-20)}"`,
        chunks: [`⚠ ${start}`, ...chunks],
        reply: `⚠ ${start}\n\n${chunks.join("")}`,
      })),
    ),
    {
      name: "a sentence on the line of a quoted warning",
      chunks: [`⚠ ${wrappedInvalidArgument} Try another model.`],
      reply: `⚠ ${wrappedInvalidArgument} Try another model.`,
    },
  ])("keeps $name in the reply", async ({ chunks, reply }) => {
    const { terminal, assistantTexts } = await runMessage(chunks);
    expect(terminal).toEqual({ kind: "ok" });
    expect(assistantTexts).toEqual([reply]);
  });

  it.each([
    ...["", "antml:", "mm:"].flatMap((prefix) =>
      ["think", "thinking", "thought", "reasoning"].map((name) => prefix + name),
    ),
    "internal",
    "antthinking",
    'reasoning kind="a > b"',
    "reasoning kind='<a> b'",
  ])("hides a warning while a <%s> wake-up streams", async (tag) => {
    const name = tag.split(" ")[0];
    const wake = `\n<${tag}>Looking</${name}><final>NO_REPLY</final>`;
    for (let at = 1; at < wake.length; at += 1) {
      const { terminal, partials } = await runMessage(
        [`Checking.\n⚠ ${generationExhausted}`, wake.slice(0, at), wake.slice(at)],
        "m1",
      );
      expect(terminal).toMatchObject({ kind: "failed", source: "prompt" });
      expect(partials).not.toMatch(/⚠|<|NO_|Looking/);
    }
  });

  it.each([
    { name: "an answer", chunks: ["\nThe tests pass."], reply: "The tests pass." },
    {
      name: "a tagged answer",
      before: "\n<think>Look",
      chunks: ["ing</think>The tests pass."],
      reply: "<think>Looking</think>The tests pass.",
    },
    { name: "a silent wake-up", chunks: ["\nNO_", "REPLY"], reply: undefined },
    { name: "nothing", chunks: [], reply: undefined },
  ])(
    "settles a warning before a tool call when $name follows in the same message",
    async ({ before = "", chunks, reply }) => {
      for (const notice of [generationExhausted, wrappedInvalidArgument]) {
        streamMock.consume.mockImplementation(
          async (params: Parameters<typeof consumeAcpTurnStream>[0]) => {
            const say = async (text: string) => {
              const event = {
                type: "text_delta",
                stream: "output",
                text,
                messageId: "m1",
              } as const;
              await params.onOutputEvent?.(event);
            };
            await params.onPromptStarted?.({ authoritative: true });
            await say(`Checking.\n⚠ ${notice}${before}`);
            await params.onOutputEvent?.({
              type: "tool_call",
              toolCallId: "tool-1",
              title: "Read notes.md",
              text: "Read notes.md",
              status: "completed",
            });
            for (const text of chunks) {
              await say(text);
            }
            return { sawOutput: true, terminalStatus: "completed" };
          },
        );
        const runtime = makeRuntime();
        vi.mocked(runtime.advertisesAntigravity).mockResolvedValue(true);
        const onPartialReply = vi.fn();
        const { terminal, assistantTexts } = await runAttempt(
          makeInput({ onPartialReply }),
          runtime,
          ["fixture"],
          "antigravity",
        );
        expect(terminal).toMatchObject({ kind: reply ? "ok" : "failed" });
        if (reply) {
          expect(assistantTexts.map((text) => text.trim())).toEqual([reply]);
        }
        expect(JSON.stringify(onPartialReply.mock.calls)).not.toContain("⚠");
      }
    },
  );

  it.each(["thought", "tool call"])(
    "never joins an error across a %s in the same message",
    async (boundary) => {
      const run = async (chunks: string[]) => {
        streamMock.consume.mockImplementation(
          async (params: Parameters<typeof consumeAcpTurnStream>[0]) => {
            await params.onPromptStarted?.({ authoritative: true });
            for (const [index, text] of chunks.entries()) {
              if (index === 1) {
                await params.onOutputEvent?.(
                  boundary === "thought"
                    ? { type: "text_delta", stream: "thought", text: "Now the code." }
                    : {
                        type: "tool_call",
                        toolCallId: "tool-1",
                        title: "Read notes.md",
                        text: "Read notes.md",
                        status: "completed",
                      },
                );
              }
              const event = {
                type: "text_delta",
                stream: "output",
                text,
                messageId: "m1",
              } as const;
              await params.onOutputEvent?.(event);
            }
            return { sawOutput: true, terminalStatus: "completed" };
          },
        );
        const runtime = makeRuntime();
        vi.mocked(runtime.advertisesAntigravity).mockResolvedValue(true);
        return await runAttempt(makeInput(), runtime, ["fixture"], "antigravity");
      };
      for (const notice of [generationExhausted, wrappedInvalidArgument]) {
        const example = `One example:\n⚠ ${notice}`;
        for (let at = example.indexOf("⚠") + 1; at < example.length; at += 1) {
          const [head, tail] = [example.slice(0, at), example.slice(at)];
          const { terminal, assistantTexts } = await run([head, tail.slice(0, 1), tail.slice(1)]);
          expect(terminal).toEqual({ kind: "ok" });
          expect(assistantTexts.join("").replace(/\s/g, "")).toBe(example.replace(/\s/g, ""));
        }
      }
      const { terminal, assistantTexts } = await run(["⚠ WARNING", " (see", " the docs)."]);
      expect(terminal).toEqual({ kind: "ok" });
      expect(assistantTexts).toEqual(["⚠ WARNING (see the docs)."]);
    },
  );

  it("keeps a literal NO_REPLY in front of reasoning", async () => {
    for (const chunks of [
      ["NO_REPLY<think>Checking.</think>"],
      ["NO_", "REPLY<thi", "nk>Checking.</think>"],
    ]) {
      const { terminal, assistantTexts } = await runMessage(chunks, "m1");
      expect(terminal).toEqual({ kind: "ok" });
      expect(assistantTexts).toEqual(["NO_REPLY<think>Checking.</think>"]);
    }
  });

  it.each([
    { name: "exhausted retries", notice: generationExhausted, split: " attempts" },
    { name: "a wrapped HTTP 400", notice: wrappedInvalidArgument, split: "ment." },
    {
      name: "a bare HTTP 429",
      notice: "RESOURCE_EXHAUSTED (code 429): Quota reached.",
      split: "9): Quota",
    },
  ])("hides $name that ends in the same chunk as the next line", async ({ notice, split }) => {
    const at = notice.lastIndexOf(split);
    const start = `Checking.\n⚠ ${notice.slice(0, at)}`;
    const failed = await runMessage([
      start,
      `${notice.slice(at)}\n⚠ PERMISSION_DENIED (code 403): Denied.`,
    ]);
    expect(failed.terminal).toMatchObject({ kind: "failed", error: { status: 403 } });
    expect(failed.partials).not.toMatch(/⚠|agent executor|RESOURCE/);

    const answered = await runMessage([start, `${notice.slice(at)}\nThe tests pass.`]);
    expect(answered.terminal).toEqual({ kind: "ok" });
    expect(answered.assistantTexts).toEqual([`Checking.\n⚠ ${notice}\nThe tests pass.`]);
  });

  it.each([
    "Unsupported identifier <final>NO_REPLY</final>",
    "Upstream: INVALID_ARGUMENT (code 400): bad input",
  ])("keeps a wrapped error's own message whole: %s", async (message) => {
    const notice = `agent executor error: generating and executing: transport error (InvalidArgument, HTTP 400): ${message}: INVALID_ARGUMENT (code 400): ${message}`;
    for (const chunks of [[`⚠ ${notice}`], [`⚠ ${notice}`, "\n\nNO_REPLY"]]) {
      const { terminal, partials } = await runMessage(chunks);
      expect(terminal).toMatchObject({ kind: "failed", error: { status: 400 } });
      const error = (terminal as { error: Error }).error;
      expect(`${error.message} ${(error.cause as Error | undefined)?.message}`).toContain(message);
      expect(partials).not.toContain("⚠");
    }
  });

  it.each(["IGNORE_NO_REPLY", "NO_REPLY", "<think>", "<final>NO_REPLY</final>"])(
    "keeps %s at the end of an error's own message",
    async (word) => {
      const text = `PERMISSION_DENIED (code 403): Unsupported identifier ${word}`;
      const { terminal } = await runMessage([`⚠ ${text}`]);
      expect(terminal).toMatchObject({
        kind: "failed",
        error: { message: `Fixture ACP backend error: ${text}` },
      });
    },
  );

  it.each([
    { name: "text that ends in an ordinary tag", chunks: ["<file"], commentary: "<file" },
    {
      name: "a literal NO_REPLY in front of reasoning",
      chunks: ["NO_REPLY<think>Checking.</think>"],
      commentary: "NO_REPLY<think>Checking.</think>",
    },
    {
      name: "a paragraph after an unfinished warning",
      chunks: [`⚠ ${unfinished}`, " The tests pass."],
      commentary: `⚠ ${unfinished}\n\n The tests pass.`,
    },
  ])("keeps $name before a tool call", async ({ chunks, commentary }) => {
    streamMock.consume.mockImplementation(
      async (params: Parameters<typeof consumeAcpTurnStream>[0]) => {
        await params.onPromptStarted?.({ authoritative: true });
        for (const text of chunks) {
          await params.onOutputEvent?.({ type: "text_delta", stream: "output", text });
          await params.onEvent?.(usageUpdate(10_000));
        }
        await params.onOutputEvent?.({
          type: "tool_call",
          toolCallId: "tool-1",
          title: "Read notes.md",
          text: "Read notes.md",
          status: "completed",
        });
        await params.onOutputEvent?.({
          type: "text_delta",
          stream: "output",
          text: "The tests pass.",
        });
        return { sawOutput: true, terminalStatus: "completed" };
      },
    );
    const runtime = makeRuntime();
    vi.mocked(runtime.advertisesAntigravity).mockResolvedValue(true);
    const onCommentaryText = vi.fn();
    const { terminal, assistantTexts } = await runAttempt(
      makeInput({ onCommentaryText }),
      runtime,
      ["fixture"],
      "antigravity",
    );
    expect(terminal).toEqual({ kind: "ok" });
    expect(assistantTexts).toEqual(["The tests pass."]);
    expect(onCommentaryText.mock.calls.map(([{ text }]) => text)).toEqual([commentary]);
  });

  it.each([503, 429])("leaves a wrapped HTTP %i to the shared retry", async (status) => {
    streamMock.consume.mockImplementation(
      async (params: Parameters<typeof consumeAcpTurnStream>[0]) => {
        await params.onPromptStarted?.({ authoritative: true });
        await params.onOutputEvent?.({
          type: "text_delta",
          stream: "output",
          text: `Checking.\n⚠ agent executor error: generating and executing: transport error (Unavailable, HTTP ${status}): Try again later.: UNAVAILABLE (code ${status}): Try again later.`,
        });
        return { sawOutput: true, terminalStatus: "completed" };
      },
    );
    const runtime = makeRuntime();
    vi.mocked(runtime.advertisesAntigravity).mockResolvedValue(true);
    const { terminal } = await runAttempt(makeInput(), runtime, ["fixture"], "antigravity");
    expect(streamMock.consume).toHaveBeenCalledTimes(1);
    expect(terminal).toMatchObject({ kind: "failed", error: { status } });
    expect(transcriptMock.appendStrict).not.toHaveBeenCalled();
  });

  it.each([
    "⚠ PERMISSION_DENIED (code 403): Request denied ",
    `⚠ ${wrappedInvalidArgument} `,
    `⚠ ${generationExhausted} `,
  ])("fails on %j before a wake-up whose blank line comes alone", async (warning) => {
    streamMock.consume.mockImplementation(
      async (params: Parameters<typeof consumeAcpTurnStream>[0]) => {
        await params.onPromptStarted?.({ authoritative: true });
        await params.onOutputEvent?.({ type: "text_delta", stream: "output", text: warning });
        await params.onEvent?.(usageUpdate(10_000));
        for (const text of ["\n\n", "NO_REPLY"]) {
          await params.onOutputEvent?.({ type: "text_delta", stream: "output", text });
        }
        return { sawOutput: true, terminalStatus: "completed" };
      },
    );
    const runtime = makeRuntime();
    vi.mocked(runtime.advertisesAntigravity).mockResolvedValue(true);
    const onPartialReply = vi.fn();
    const { terminal } = await runAttempt(
      makeInput({ onPartialReply }),
      runtime,
      ["fixture"],
      "antigravity",
    );
    expect(terminal).toMatchObject({ kind: "failed", source: "prompt" });
    expect(JSON.stringify(onPartialReply.mock.calls)).not.toMatch(/⚠|NO_REPLY/);
    expect(transcriptMock.appendStrict).not.toHaveBeenCalled();
  });

  it.each([
    { name: "a silent wake-up", next: "NO_REPLY", failed: true },
    { name: "a new answer", next: "The tests pass.", failed: false },
  ])("keeps a warning before a tool call out of chat with $name", async ({ next, failed }) => {
    streamMock.consume.mockImplementation(
      async (params: Parameters<typeof consumeAcpTurnStream>[0]) => {
        await params.onPromptStarted?.({ authoritative: true });
        for (const text of ["Checking.", `\n⚠ ${generationExhausted}`]) {
          await params.onOutputEvent?.({ type: "text_delta", stream: "output", text });
        }
        await params.onOutputEvent?.({
          type: "tool_call",
          toolCallId: "tool-1",
          title: "Read notes.md",
          text: "Read notes.md",
          status: "completed",
        });
        await params.onOutputEvent?.({ type: "text_delta", stream: "output", text: next });
        return { sawOutput: true, terminalStatus: "completed" };
      },
    );
    const runtime = makeRuntime();
    vi.mocked(runtime.advertisesAntigravity).mockResolvedValue(true);
    const onPartialReply = vi.fn();
    const onAgentEvent = vi.fn();
    const result = await runAttempt(
      makeInput({ onPartialReply, onAgentEvent }),
      runtime,
      ["fixture"],
      "antigravity",
    );
    if (failed) {
      expect(result.terminal).toMatchObject({
        kind: "failed",
        error: { message: expect.stringContaining("Output retries exhausted after 4 attempts") },
      });
      expect(result.replayMetadata.replaySafe).toBe(false);
      expect(transcriptMock.appendStrict).not.toHaveBeenCalled();
    } else {
      expect(result.terminal).toEqual({ kind: "ok" });
      expect(result.assistantTexts).toEqual([next]);
    }
    expect(JSON.stringify([onPartialReply.mock.calls, onAgentEvent.mock.calls])).not.toContain("⚠");
  });

  it.each([
    {
      name: "a new message completes the format",
      chunks: [
        {
          text: "⚠ agent executor error: generating and executing: transport error (InvalidArgument, HTTP 400): One example is:",
          messageId: "0",
        },
        { text: " " },
        { text: "INVALID_ARGUMENT (code 400): Check the request.", messageId: "1" },
      ],
    },
    {
      name: "another reply follows a finished warning",
      chunks: [{ text: `⚠ ${wrappedInvalidArgument}` }, { text: "Try another model." }],
    },
    {
      name: "a lowercase reply follows a finished warning without a full stop",
      chunks: [
        { text: `⚠ ${wrappedInvalidArgument.replaceAll("argument.", "argument")}` },
        { text: "try another model." },
      ],
    },
    ...["The tests pass.", "try another model."].map((text) => ({
      name: `"${text}" follows a finished warning that quotes another code`,
      chunks: [{ text: `⚠ ${quotedCode}` }, { text }],
    })),
    {
      name: "a sentence follows a warning that stops inside its first copy",
      chunks: [
        { text: `⚠ ${quotedCode.slice(0, quotedCode.indexOf(" RESOURCE"))}` },
        { text: "The tests pass." },
      ],
    },
    ...["1. The tests pass.", "the tests pass.", "(The tests pass.)"].map((text) => ({
      name: `"${text}" follows a bare coded error`,
      chunks: [{ text: "⚠ PERMISSION_DENIED (code 403): Request denied" }, { text }],
    })),
    {
      name: "a lowercase reply follows a finished warning",
      chunks: [{ text: `⚠ ${wrappedInvalidArgument}` }, { text: "try another model." }],
    },
    {
      name: "a thought comes before text that completes the format",
      chunks: [
        {
          text: "⚠ agent executor error: generating and executing: transport error (InvalidArgument, HTTP 400): One example is:",
        },
        { text: "Now the code.", stream: "thought" as const },
        { text: "INVALID_ARGUMENT (code 400): Check the request." },
      ],
    },
  ])("keeps separate replies when $name", async ({ chunks }) => {
    streamMock.consume.mockImplementation(
      async (params: Parameters<typeof consumeAcpTurnStream>[0]) => {
        await params.onPromptStarted?.({ authoritative: true });
        for (const chunk of chunks) {
          await params.onOutputEvent?.({ type: "text_delta", stream: "output", ...chunk });
          await params.onEvent?.(usageUpdate(10_000));
        }
        return { sawOutput: true, terminalStatus: "completed" };
      },
    );
    const runtime = makeRuntime();
    vi.mocked(runtime.advertisesAntigravity).mockResolvedValue(true);
    const result = await runAttempt(makeInput(), runtime, ["fixture"], "antigravity");
    expect(result.terminal).toEqual({ kind: "ok" });
    expect(result.assistantTexts[0]?.split(/\s*\n\n/)).toEqual([
      chunks[0]!.text,
      chunks.at(-1)!.text,
    ]);
  });

  it.each([
    `Antigravity printed this:\n⚠ ${generationExhausted}\nTry another model.`,
    `Antigravity printed this:\n⚠ ${wrappedInvalidArgument.replace(/Request[^:]*$/, "something else.")}`,
    `Antigravity printed "⚠ ${generationExhausted}"`,
    `Antigravity printed "⚠ ${wrappedInvalidArgument}"`,
    "Check this first:\n⚠ agent executor error: is how Antigravity starts these lines.",
    "For example:\n⚠ agent executor error: one example is: INVALID_ARGUMENT (code 400): check the request.",
    "For example:\n⚠ agent executor error: generating and executing: one example is: INVALID_ARGUMENT (code 400): check the request.",
    "For example:\n⚠ agent executor error: one example is: A response attempt was discarded due to a generation error\nOutput retries exhausted after 4 attempts",
  ])("keeps a reply that quotes an executor error: %j", async (reply) => {
    streamMock.consume.mockImplementation(
      async (params: Parameters<typeof consumeAcpTurnStream>[0]) => {
        await params.onPromptStarted?.({ authoritative: true });
        await params.onOutputEvent?.({ type: "text_delta", stream: "output", text: reply });
        return { sawOutput: true, terminalStatus: "completed" };
      },
    );
    const runtime = makeRuntime();
    vi.mocked(runtime.advertisesAntigravity).mockResolvedValue(true);
    const result = await runAttempt(makeInput(), runtime);
    expect(result.terminal).toEqual({ kind: "ok" });
    expect(result.assistantTexts).toEqual([reply]);
  });

  it.each([
    "⚠ agent executor error: is how this warning starts.\n",
    `⚠ ${generationExhausted.split("\n")[0]}\n`,
  ])("streams the ordinary text that follows a quoted executor error: %j", async (quoted) => {
    const onPartialReply = vi.fn();
    const shownBeforeEnd: string[] = [];
    streamMock.consume.mockImplementation(
      async (params: Parameters<typeof consumeAcpTurnStream>[0]) => {
        await params.onPromptStarted?.({ authoritative: true });
        for (const text of [quoted, "Try another model."]) {
          await params.onOutputEvent?.({ type: "text_delta", stream: "output", text });
        }
        shownBeforeEnd.push(...onPartialReply.mock.calls.map(([reply]) => reply.text));
        return { sawOutput: true, terminalStatus: "completed" };
      },
    );
    const runtime = makeRuntime();
    vi.mocked(runtime.advertisesAntigravity).mockResolvedValue(true);
    const result = await runAttempt(makeInput({ onPartialReply }), runtime);
    expect(result.terminal).toEqual({ kind: "ok" });
    expect(shownBeforeEnd.at(-1)).toBe(`${quoted}Try another model.`);
  });

  it.each([
    "⚠ agent executor error: is how this warning starts.",
    `⚠ ${generationExhausted.split("\n")[0]}`,
  ])("still fails on a coded error that follows an executor line: %j", async (line) => {
    streamMock.consume.mockImplementation(
      async (params: Parameters<typeof consumeAcpTurnStream>[0]) => {
        await params.onPromptStarted?.({ authoritative: true });
        await params.onOutputEvent?.({
          type: "text_delta",
          stream: "output",
          text: `${line}\n⚠ PERMISSION_DENIED (code 403): The caller does not have permission.\n`,
        });
        return { sawOutput: true, terminalStatus: "completed" };
      },
    );
    const runtime = makeRuntime();
    vi.mocked(runtime.advertisesAntigravity).mockResolvedValue(true);
    const result = await runAttempt(makeInput(), runtime);
    expect(result.terminal).toMatchObject({
      kind: "failed",
      error: { status: 403, code: "PERMISSION_DENIED" },
    });
  });

  it.each([
    { name: "another model can still answer", isFinalFallbackAttempt: false, advice: false },
    { name: "no other model is left", isFinalFallbackAttempt: true, advice: true },
    { name: "a tool already ran", isFinalFallbackAttempt: false, tool: true, advice: true },
  ])("advises the user on exhausted retries only when $name", async (scenario) => {
    streamMock.consume.mockImplementation(
      async (params: Parameters<typeof consumeAcpTurnStream>[0]) => {
        await params.onPromptStarted?.({ authoritative: true });
        if (scenario.tool) {
          await params.onOutputEvent?.({
            type: "tool_call",
            toolCallId: "tool-1",
            title: "Write notes.md",
            text: "Write notes.md",
            status: "completed",
          });
        }
        await params.onOutputEvent?.({
          type: "text_delta",
          stream: "output",
          text: `\n⚠ ${generationExhausted}`,
        });
        return { sawOutput: true, terminalStatus: "completed" };
      },
    );
    const runtime = makeRuntime();
    vi.mocked(runtime.advertisesAntigravity).mockResolvedValue(true);
    const { isFinalFallbackAttempt } = scenario;
    const { terminal } = await runAttempt(makeInput({ isFinalFallbackAttempt }), runtime);
    expect(terminal).toMatchObject({ kind: "failed", source: "prompt" });
    const error = terminal.kind === "failed" ? terminal.error : undefined;
    expect(error).toHaveProperty("message", expect.stringContaining("Output retries exhausted"));
    expect((error as { userMessage?: string }).userMessage).toBe(
      scenario.advice
        ? "Fixture ACP ran out of retries before it could answer. Choose another model, and check what this turn already did before you send the message again."
        : undefined,
    );
  });

  it.each([
    { action: "steer", safe: false },
    { action: "steer", rejection: "ACP_TURN_NOT_ACTIVE", safe: true },
    { action: "steer", rejection: "ACP_STEERING_UNSUPPORTED", safe: true },
    { action: "steer", rejection: "ACP_TURN_FAILED", safe: false },
    { action: "tool", safe: false },
    { action: "host tool", safe: false },
    { action: "accept", safe: false },
    { action: "decline", safe: true },
    { action: "cancel", safe: true },
  ])(
    "reports whether a failed turn can be replayed: $action $rejection -> $safe",
    async ({ action, rejection, safe }) => {
      streamMock.createElicitationHandler
        .mockReset()
        .mockReturnValue(vi.fn().mockResolvedValue({ action }));
      let handle: Parameters<typeof setActiveEmbeddedRun>[1] | undefined;
      await captureActiveRun((registered) => {
        handle = registered;
      });
      const runtime = Object.assign(toolsRuntime(), {
        getCapabilities: vi.fn(async () => ({ controls: [], steer: true })),
        steerTurn: vi.fn(async (request: { assertActive?: () => void }) => {
          // acpx checks this before and after it waits for the prompt.
          request.assertActive?.();
          request.assertActive?.();
          if (rejection) {
            throw Object.assign(new Error("steer failed"), { code: rejection });
          }
        }),
      });
      vi.mocked(runtime.advertisesAntigravity).mockResolvedValue(true);
      if (action === "host tool") {
        toolsMock.close.mockResolvedValue({ toolCallCount: 1 });
      }
      streamMock.consume.mockImplementation(
        async (params: Parameters<typeof consumeAcpTurnStream>[0]) => {
          await params.onPromptStarted?.({ authoritative: true });
          if (action === "steer") {
            const steered = handle?.messageInjectionV2?.queueMessageAsync?.(
              "Also check the tests",
              {},
              {
                assertCurrent: () => {},
                prepareCurrent: async () => {},
                compatAssertCurrent: () => {},
              },
              "source-bound",
            );
            await (rejection ? expect(steered).rejects.toThrow("steer failed") : steered);
          } else if (["accept", "decline", "cancel"].includes(action)) {
            const { turn } = params as unknown as {
              turn: { onElicitation?: (request: unknown, context: unknown) => Promise<unknown> };
            };
            await turn.onElicitation?.({}, { requestId: 1, signal: new AbortController().signal });
          } else if (action === "tool") {
            await params.onOutputEvent?.({
              type: "tool_call",
              toolCallId: "tool-1",
              title: "Write notes.md",
              text: "Write notes.md",
              status: "completed",
            });
          }
          await params.onOutputEvent?.({
            type: "text_delta",
            stream: "output",
            text: "\n⚠ PERMISSION_DENIED (code 403): The caller does not have permission.\n",
          });
          return { sawOutput: true, terminalStatus: "completed" };
        },
      );
      const result = await runToolsTurn(withTools(), runtime);
      expect(result.terminal).toMatchObject({ kind: "failed", error: { status: 403 } });
      const { replaySafe, hadPotentialSideEffects } = result.replayMetadata;
      expect(replaySafe && !hadPotentialSideEffects).toBe(safe);
      if (action === "steer") {
        expect(runtime.steerTurn).toHaveBeenCalledTimes(1);
      }
    },
  );

  it("leaves warning text alone for agents that are not Antigravity", async () => {
    const { result, history } = await runBackendErrorTurn(["--backend-error=1:NOT_FOUND:404"]);
    expect(result.terminal).toEqual({ kind: "ok" });
    expect(history).toHaveLength(1);
    expect(result.assistantTexts[0]).toContain(
      "⚠ NOT_FOUND (code 404): Requested entity was not found.",
    );
  }, 25_000);

  const silent = {
    first: ["NO_REPLY", "usage", "\n\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n"],
    reply: "Gates passed.",
  };
  const unavailable = { cacheTelemetry: { state: "unavailable" } };
  const noRead = { original: {}, retry: { totalTokens: 7 }, total: 13, coverage: unavailable };
  it.each([
    {
      name: "after a visible reply and a usage update",
      first: [
        "Opened the PR.",
        "usage",
        "\n\nNO_REPLY\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n",
      ],
      reply: "Opened the PR.\n\nGates passed.",
      ...noRead,
    },
    {
      name: "after a visible reply and a Liquid-tagged silent reply",
      first: [
        "Opened the PR.",
        "usage",
        "\n\nNO_REPLY{% endraw %}\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n",
      ],
      reply: "Opened the PR.\n\nGates passed.",
      ...noRead,
    },
    { name: "as the first output after a silent reply", ...silent, ...noRead },
    {
      name: "with a measured first request",
      ...silent,
      original: { cachedReadTokens: 4 },
      retry: { cachedWriteTokens: 2, totalTokens: 9 },
      total: 19,
      coverage: { ...unavailable, cacheRead: 4, cacheWrite: 2, cacheUnmeasuredInput: 8 },
    },
    {
      name: "with an explicit zero on retry",
      ...silent,
      original: {},
      retry: { cachedReadTokens: 0, cachedWriteTokens: 2, totalTokens: 9 },
      total: 15,
      coverage: { ...unavailable, cacheRead: 0, cacheWrite: 2, cacheUnmeasuredInput: 5 },
    },
    {
      name: "with measured misses on both requests",
      ...silent,
      original: { cachedReadTokens: 0 },
      retry: { cachedReadTokens: 0, totalTokens: 7 },
      total: 13,
      coverage: { cacheRead: 0 },
    },
  ])(
    "retries a backend error that follows a silent reply $name",
    async ({ first, reply, original, retry, total, coverage }) => {
      const usage: AcpRuntimeEvent = usageUpdate(10_000);
      const prompts: string[] = [];
      const requestIds: string[] = [];
      streamMock.consume.mockImplementation(
        async (params: Parameters<typeof consumeAcpTurnStream>[0]) => {
          prompts.push(params.turn.text);
          requestIds.push(params.turn.requestId);
          await params.onPromptStarted?.({ authoritative: true });
          for (const next of prompts.length === 1 ? first : ["Gates passed."]) {
            if (next === "usage") {
              await params.onEvent?.(usage);
            } else {
              await params.onOutputEvent?.({ type: "text_delta", stream: "output", text: next });
            }
          }
          await params.onEvent?.(usage);
          return { sawOutput: true, terminalStatus: "completed" };
        },
      );
      const runtime = makeRuntime();
      vi.mocked(runtime.advertisesAntigravity).mockResolvedValue(true);
      vi.mocked(runtime.getStatus).mockImplementation(async () => ({
        models: { currentModelId: "test-model", availableModelIds: ["test-model"] },
        usage: {
          perRequest: Object.fromEntries(
            requestIds.map((id, index) => [
              id,
              index === 0
                ? { inputTokens: 5, outputTokens: 1, ...original }
                : { inputTokens: 6, outputTokens: 1, ...retry },
            ]),
          ),
        },
      }));
      const onPartialReply = vi.fn();
      const result = await runAttempt(
        makeInput({ onPartialReply }),
        runtime,
        ["fixture"],
        "antigravity",
      );
      expect(result.terminal).toEqual({ kind: "ok" });
      expect(prompts).toEqual([expect.any(String), "continue"]);
      expect(result.assistantTexts).toEqual([reply]);
      expect(result.attemptUsage).toMatchObject({ input: 11, output: 2, total, ...coverage });
      expect(result.currentAttemptAssistant).toMatchObject({
        usage: { input: 11, output: 2, totalTokens: total, ...coverage },
      });
      if (!("cacheTelemetry" in coverage)) {
        expect(result.attemptUsage).not.toHaveProperty("cacheTelemetry");
        expect(result.currentAttemptAssistant).not.toHaveProperty("usage.cacheTelemetry");
      }
      expect(JSON.stringify(onPartialReply.mock.calls)).not.toMatch(
        /NOT_FOUND|UNAVAILABLE|NO_REPLY/,
      );
    },
    10_000,
  );

  it("reports a failed approval instead of retrying a later backend error", async () => {
    const input = makeInput();
    input.hostCapabilities = {
      ...input.hostCapabilities,
      requestApproval: vi.fn(async () => {
        throw new Error("approval service down");
      }),
    };
    streamMock.consume.mockImplementation(
      async (params: {
        onPromptStarted?: (started: { authoritative: boolean }) => Promise<void> | void;
        onOutputEvent?: (event: AcpRuntimeEvent) => Promise<void>;
        turn: { onPermissionRequest: (request: unknown, context: unknown) => Promise<unknown> };
      }) => {
        await params.onPromptStarted?.({ authoritative: true });
        await params.turn.onPermissionRequest(
          {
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
          },
          { signal: new AbortController().signal },
        );
        await params.onOutputEvent?.({
          type: "text_delta",
          stream: "output",
          text: "Checking.\n⚠ UNAVAILABLE (code 503): The service is currently unavailable.\n",
        });
        return { sawOutput: true, terminalStatus: "completed" };
      },
    );
    const runtime = makeRuntime();
    vi.mocked(runtime.advertisesAntigravity).mockResolvedValue(true);
    const result = await runAttempt(input, runtime, ["fixture"], "antigravity");
    expect(streamMock.consume).toHaveBeenCalledTimes(1);
    expect(result.terminal).toMatchObject({ kind: "failed" });
    expect((result.terminal as { error: Error }).error.message).toContain("approval service down");
  });

  it("stops during the retry backoff without sending the continue prompt", async () => {
    const abort = new AbortController();
    streamMock.consume.mockImplementation(
      async (params: Parameters<typeof consumeAcpTurnStream>[0]) => {
        await params.onPromptStarted?.({ authoritative: true });
        await params.onOutputEvent?.({
          type: "text_delta",
          stream: "output",
          text: "\n⚠ UNAVAILABLE (code 503): The service is currently unavailable.\n",
        });
        setTimeout(() => abort.abort(), 10);
        return { sawOutput: true, terminalStatus: "completed" };
      },
    );
    const runtime = makeRuntime();
    vi.mocked(runtime.advertisesAntigravity).mockResolvedValue(true);
    const result = await runAttempt(makeInput({ abortSignal: abort.signal }), runtime);
    expect(result.terminal).toEqual({ kind: "aborted", source: "external" });
    expect(streamMock.consume).toHaveBeenCalledTimes(1);
    expect(transcriptMock.appendStrict).not.toHaveBeenCalled();
  });

  it("steers input into the running retry request", async () => {
    let handle: Parameters<typeof setActiveEmbeddedRun>[1] | undefined;
    await captureActiveRun((registered) => {
      handle = registered;
    });
    const runtime = Object.assign(makeRuntime(), {
      getCapabilities: vi.fn(async () => ({ controls: [], steer: true })),
      steerTurn: vi.fn(async (request: { assertActive?: () => void }) => {
        request.assertActive?.();
      }),
    });
    vi.mocked(runtime.advertisesAntigravity).mockResolvedValue(true);
    const requestIds: string[] = [];
    let outcome: unknown;
    streamMock.consume.mockImplementation(
      async (params: Parameters<typeof consumeAcpTurnStream>[0]) => {
        requestIds.push(params.turn.requestId);
        await params.onPromptStarted?.({ authoritative: true });
        if (requestIds.length === 1) {
          await params.onOutputEvent?.({
            type: "text_delta",
            stream: "output",
            text: "\n⚠ UNAVAILABLE (code 503): The service is currently unavailable.\n",
          });
        } else {
          outcome = await handle?.messageInjectionV2
            ?.queueMessageAsync?.(
              "Also check the tests",
              {},
              {
                assertCurrent: () => {},
                prepareCurrent: async () => {},
                compatAssertCurrent: () => {},
              },
              "source-bound",
            )
            .then(
              () => "accepted",
              (error: unknown) => (error instanceof Error ? error.message : String(error)),
            );
          await params.onOutputEvent?.({ type: "text_delta", stream: "output", text: "Done." });
        }
        return { sawOutput: true, terminalStatus: "completed" };
      },
    );
    const result = await runAttempt(makeInput(), runtime);
    expect(result.terminal).toEqual({ kind: "ok" });
    expect(outcome).toBe("accepted");
    expect(runtime.steerTurn.mock.calls).toEqual([
      [expect.objectContaining({ requestId: requestIds[1], text: "Also check the tests" })],
    ]);
    expect(handle?.messageInjectionV2?.isAvailable()).toBe(false);
  }, 10_000);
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

describe("runAcpHarnessAttempt replayed history budget", () => {
  const omitted = "[Earlier conversation omitted to fit the prompt limit]";
  const excerptMark = "[Attachment excerpt: the rest was omitted to fit the prompt limit]";
  const brokenText =
    /\uFFFD|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;
  const usage = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  function missedCompaction(summary: string) {
    return {
      type: "compaction",
      id: "missed-0",
      firstKeptEntryId: "missed-1",
      summary,
      tokensBefore: 100,
      timestamp: new Date(2).toISOString(),
    };
  }

  function attachReplayImage(
    input: AgentHarnessAttemptParamsV2,
    timestamp: number,
    data: () => string,
  ) {
    input.hostCapabilities = {
      ...input.hostCapabilities,
      prepareContextMedia: async ({ message }) => ({
        images:
          message.timestamp === timestamp
            ? [{ type: "image" as const, mimeType: "image/png", data: data() }]
            : [],
      }),
    };
  }

  const missed = (
    messages: Array<Record<string, unknown>>,
    occupiedTokens?: number,
    availableCommands: Array<{ name: string }> = [],
    statusRequestId?: string,
  ) => {
    const lastRequestId = "synced-user:acp:prev";
    const synced = occupiedTokens
      ? [
          {
            type: "message",
            id: "synced-answer",
            parentId: "synced-user",
            message: {
              role: "assistant",
              idempotencyKey: `${lastRequestId}:acp:assistant`,
              content: [],
              usage: {
                contextUsage: {
                  state: "available",
                  promptTokens: occupiedTokens,
                  totalTokens: occupiedTokens,
                },
              },
            },
          },
        ]
      : [];
    const entries = [
      {
        type: "message",
        id: "synced-user",
        message: { role: "user", content: "first turn", timestamp: 1 },
      },
      ...synced,
      ...messages.map((message, index) =>
        message.type === "compaction"
          ? { ...message, parentId: index ? `missed-${index - 1}` : "synced-user" }
          : {
              type: "message",
              id: `missed-${index}`,
              parentId: index ? `missed-${index - 1}` : "synced-user",
              message,
            },
      ),
      {
        type: "message",
        id: "user-entry-1",
        parentId: `missed-${messages.length - 1}`,
        message: { role: "user", content: "Live 🎉 prompt", timestamp: 999 },
      },
    ];
    sessionMock.openModelContext.mockResolvedValue({
      getBranch: () => entries,
      buildSessionContext: () => ({ messages: snapshotMessages }),
    });
    streamMock.consume.mockResolvedValue({ sawOutput: true, terminalStatus: "completed" });
    return Object.assign(makeRuntime(), {
      getStatus: vi.fn(async () => ({
        lastRequestId: statusRequestId ?? lastRequestId,
        availableCommands,
      })),
    });
  };
  const tokens = (text: string) => estimateTokens({ role: "user", content: text, timestamp: 0 });
  const sent = (index = 0) => {
    const text = streamMock.consume.mock.calls[index]?.[0]?.turn.text;
    assert(typeof text === "string", "The prompt must reach the ACP boundary");
    return text;
  };
  const largeMissedHistory = [
    { role: "user", content: `OLDEST-TURN ${"O".repeat(40_000)}`, timestamp: 10 },
    {
      role: "toolResult",
      toolCallId: "call-big",
      toolName: "read",
      isError: false,
      content: [{ type: "text", text: "T".repeat(250_000) }],
      timestamp: 11,
    },
    {
      role: "assistant",
      api: "openai-completions",
      provider: "acp-fixture",
      model: "test-model",
      usage,
      stopReason: "stop",
      content: [
        { type: "thinking", thinking: "H".repeat(80_000), thinkingSignature: "sig-secret-123" },
        { type: "text", text: "Recent assistant reply" },
      ],
      timestamp: 12,
    },
    { role: "user", content: `${"日本語🎉é".repeat(4_000)} NEWEST-TURN`, timestamp: 13 },
  ];

  it("fits large missed history to the model context with the current turn and instructions intact", async () => {
    const runtime = missed(largeMissedHistory);
    const input = makeInput({
      contextTokenBudget: 16_000,
      prompt: "Live 🎉 prompt",
      extraSystemPrompt: "KEEP-THIS-GUIDANCE",
    });
    await runAttempt(input, runtime);
    const text = sent();
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(16_000 * 4);
    expect(text).toMatch(/^Conversation instructions:\n[\s\S]*KEEP-THIS-GUIDANCE/u);
    expect(text.endsWith("Current turn:\nLive 🎉 prompt")).toBe(true);
    expect(text).toContain(`Conversation context before this turn:\n${omitted}`);
    expect(text).toContain("NEWEST-TURN");
    expect(text).not.toContain("OLDEST-TURN");
    expect(text).not.toContain("HHHH");
    expect(text).not.toContain("sig-secret-123");
    expect(text).not.toMatch(brokenText);
  });

  it("keeps the compaction summary ahead of the newest turns", async () => {
    const runtime = missed([
      missedCompaction("SUMMARY-OF-EARLIER-WORK"),
      { role: "user", content: `LATER ${"x".repeat(120_000)} LATEST-WORDS`, timestamp: 3 },
    ]);
    await runAttempt(makeInput({ contextTokenBudget: 16_000 }), runtime);
    const text = sent();
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(16_000 * 4);
    expect(text).toMatch(
      /SUMMARY-OF-EARLIER-WORK[\s\S]*\[Earlier conversation omitted[\s\S]*LATEST-WORDS/u,
    );
  });

  it.each([
    ["a small summary", "SUMMARY-OF-EARLIER-WORK"],
    ["a summary too large to keep", `SUMMARY ${"s".repeat(50_000)}`],
  ])("keeps fitting recent turns instead of the notice with %s", async (_, summary) => {
    const fixed = await fixedPromptBytes();
    const turn = "\n\n[User]: Use B";
    const notice =
      /\n\n\[Earlier conversation omitted to fit the prompt limit\]|\[Earlier conversation omitted to fit the prompt limit\]\n\n/u;
    let checked = 0;
    for (let room = 60; room <= 260; room += 4) {
      streamMock.consume.mockClear();
      const runtime = missed([
        missedCompaction(summary),
        { role: "user", content: `OLDER ${"x".repeat(120_000)}`, timestamp: 3 },
        { role: "user", content: "Use B", timestamp: 4 },
        { role: "assistant", content: [{ type: "text", text: "OK" }], timestamp: 5 },
      ]);
      await runAttempt(makeInput(), runtime, ["fixture"], "fixture", fixed + room);
      const text = sent();
      if (
        text.includes("[Assistant]: OK") &&
        Buffer.byteLength(text.replace(notice, "")) + Buffer.byteLength(turn) <= fixed + room
      ) {
        checked += 1;
        expect(text, `room ${room}`).toContain("[User]: Use B");
      }
    }
    expect(checked).toBeGreaterThan(0);
  });

  it("holds replayed history under an agent's prompt text limit", async () => {
    const runtime = missed(largeMissedHistory);
    await runAttempt(
      makeInput({ contextTokenBudget: 1_000_000, prompt: "Live 🎉 prompt" }),
      runtime,
      ["fixture"],
      "fixture",
      40_000,
    );
    const text = sent();
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(40_000);
    expect(text).toContain("NEWEST-TURN");
    expect(text.endsWith("Current turn:\nLive 🎉 prompt")).toBe(true);
  });

  it("sends an oversized current turn whole and drops only the replay", async () => {
    const runtime = missed(largeMissedHistory);
    const prompt = `${"Q".repeat(50_000)}END-OF-PROMPT`;
    await runAttempt(makeInput({ prompt }), runtime, ["fixture"], "fixture", 40_000);
    const text = sent();
    expect(text.endsWith(`Current turn:\n${prompt}`)).toBe(true);
    expect(text).not.toContain("NEWEST-TURN");
  });

  it("leaves the fresh seed to the host's allowance and strips thinking from it", async () => {
    const seedRequests: Array<Record<string, unknown>> = [];
    const input = makeInput({ contextTokenBudget: 16_000 });
    input.hostCapabilities = {
      ...input.hostCapabilities,
      prepareBoundedSeed: async (request) => {
        seedRequests.push(request);
        return [
          { role: "user", content: "SEED-QUESTION what changed?", timestamp: 1 },
          {
            role: "assistant",
            api: "openai-completions",
            provider: "acp-fixture",
            model: "test-model",
            usage,
            stopReason: "stop",
            content: [
              { type: "thinking", thinking: "H".repeat(50_000), thinkingSignature: "sig-x" },
              { type: "text", text: "SHORT-ANSWER only the parser" },
            ],
            timestamp: 2,
          },
        ];
      },
    };
    streamMock.consume.mockResolvedValue({ sawOutput: true, terminalStatus: "completed" });
    await runAttempt(input);
    expect(seedRequests).toHaveLength(1);
    expect(Object.keys(seedRequests[0] ?? {}).toSorted()).toEqual(["assertCurrent", "signal"]);
    const text = sent();
    expect(text).toMatch(/SEED-QUESTION[\s\S]*SHORT-ANSWER only the parser/u);
    expect(text).not.toContain("HHHH");
    expect(text).not.toContain("sig-x");
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(16_000 * 4);
  });

  const handoffInput = (contextTokenBudget?: number) => {
    const history: AgentMessage = { role: "user", content: "OLD-HISTORY", timestamp: 1 };
    const admitted: Extract<AgentMessage, { role: "user" }> & { idempotencyKey: string } = {
      role: "user",
      content: "ADMITTED-ASK",
      timestamp: 2,
      idempotencyKey: "admitted-key",
    };
    const refresh: AgentMessage = { role: "user", content: "REFRESH-NOTE", timestamp: 3 };
    const tool: Extract<AgentMessage, { role: "toolResult" }> = {
      role: "toolResult",
      toolCallId: "call-1",
      toolName: "read",
      content: [{ type: "text", text: `TOOL-START ${"r".repeat(100_000)} TOOL-END` }],
      isError: false,
      timestamp: 4,
    };
    const input = makeInput({
      prompt: "CONTINUE-PROMPT",
      skipPreparedUserTurnMessage: true,
      ...(contextTokenBudget ? { contextTokenBudget } : {}),
      pluginRuntimeRefreshMessages: [refresh],
      continuation: { prompt: "CONTINUE-PROMPT", messages: [tool] },
      userTurnTranscriptRecorder: {
        ...makeRecorder(),
        getAdmissionReceipt: () => ({ entryId: "user-entry-1", idempotencyKey: "admitted-key" }),
      },
    });
    input.hostCapabilities = {
      ...input.hostCapabilities,
      prepareBoundedSeed: async () => [
        history,
        admitted,
        ...(input.pluginRuntimeRefreshMessages ?? []),
        ...(input.continuation?.messages ?? []),
      ],
    };
    streamMock.consume.mockResolvedValue({ sawOutput: true, terminalStatus: "completed" });
    return input;
  };

  it.each(["handoff", "settled fallback"])(
    "keeps the base raw context for an internal %s",
    async (route) => {
      const input = handoffInput(16_000);
      if (route === "settled fallback") {
        delete input.continuation;
        delete input.pluginRuntimeRefreshMessages;
      }
      const seed = await input.hostCapabilities.prepareBoundedSeed!({
        assertCurrent: () => {},
        signal: new AbortController().signal,
      });
      await runAttempt(input, makeRuntime(), ["fixture"], "fixture", 160 * 1024);
      const text = sent();
      const previous = seed.filter(
        (message) => Reflect.get(message, "idempotencyKey") !== "admitted-key",
      );
      expect(text).toContain(
        `Conversation context before this turn:\n${JSON.stringify(previous)}\n\nCurrent turn:\nCONTINUE-PROMPT`,
      );
      expect(text).not.toContain("ADMITTED-ASK");
      expect(text).not.toContain("[Earlier conversation omitted");
    },
  );

  it("clips an oversized compaction summary inside its frame ahead of the current turn", async () => {
    const runtime = missed([
      missedCompaction(`SUMMARY-START ${"earlier work ".repeat(20_000)} SUMMARY-END`),
      { role: "user", content: "LATEST-WORDS", timestamp: 3 },
    ]);
    await runAttempt(makeInput({ contextTokenBudget: 16_000 }), runtime);
    const text = sent();
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(16_000 * 4);
    expect(text).toMatch(
      /<summary>\nSUMMARY-START[^<]*\n\[Summary excerpt: the rest was omitted to fit the prompt limit\]\n<\/summary>[\s\S]*\[Earlier conversation omitted/u,
    );
    expect(text).not.toContain("SUMMARY-END");
    expect(text).toMatch(/\[Earlier conversation omitted[^\n]*\n\n\[User\]: LATEST-WORDS/u);
    expect(text.match(/<summary>/gu)).toHaveLength(1);
    expect(text.match(/<\/summary>/gu)).toHaveLength(1);
    expect(text.indexOf("</summary>")).toBeLessThan(text.indexOf("Current turn:\nhello"));
    expect(text.endsWith("Current turn:\nhello")).toBe(true);
  });

  const fixedPromptBytes = async () => {
    await runAttempt(makeInput(), missed([{ role: "user", content: "TINY", timestamp: 10 }]));
    const text = sent();
    streamMock.consume.mockClear();
    return Buffer.byteLength(text) - Buffer.byteLength("[User]: TINY");
  };
  const replayParts = (text: string) => {
    const header = "Conversation context before this turn:\n";
    const start = text.indexOf(header);
    const end = text.lastIndexOf("\n\nCurrent turn:\n");
    return start < 0 ? [] : text.slice(start + header.length, end).split("\n\n");
  };

  it("keeps a just-fitting summary from crowding out the newest correction", async () => {
    const fixed = await fixedPromptBytes();
    const summary = `SUMMARY-START ${"earlier work ".repeat(1_000)} SUMMARY-END`;
    for (let room = 13_000; room <= 13_600; room += 25) {
      streamMock.consume.mockClear();
      const runtime = missed([
        missedCompaction(summary),
        { role: "user", content: `OLDER ${"x".repeat(20_000)}`, timestamp: 3 },
        { role: "user", content: "CORRECTION use parser B", timestamp: 4 },
      ]);
      await runAttempt(makeInput(), runtime, ["fixture"], "fixture", fixed + room);
      const text = sent();
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(fixed + room);
      expect(text).toContain("SUMMARY-START");
      expect(replayParts(text).at(-1)).toBe("[User]: CORRECTION use parser B");
    }
  });

  it.each([
    [15_800, true],
    [15_900, true],
    [16_100, false],
  ])(
    "keeps a %i-byte newest message whole when it fits (%s) and otherwise a short summary beside its excerpt",
    async (size, whole) => {
      const fixed = await fixedPromptBytes();
      const runtime = missed([
        missedCompaction("SHORT-SUMMARY of earlier work"),
        { role: "user", content: "OLDER-TURN", timestamp: 3 },
        { role: "user", content: `${"n".repeat(size - 9)} NEW-TAIL`, timestamp: 4 },
      ]);
      await runAttempt(makeInput(), runtime, ["fixture"], "fixture", fixed + 16_000);
      const text = sent();
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(fixed + 16_000);
      if (whole) {
        expect(replayParts(text).at(-1)).toBe(`[User]: ${"n".repeat(size - 9)} NEW-TAIL`);
      } else {
        expect(text).toContain("SHORT-SUMMARY of earlier work");
        expect(replayParts(text).at(-1)).toMatch(/^\[User\]: \[Message excerpt[\s\S]*NEW-TAIL$/u);
      }
    },
  );

  it("shares a tight replay allowance between a short summary and an oversized newest message", async () => {
    const fixed = await fixedPromptBytes();
    const runtime = missed([
      missedCompaction("SHORT-SUMMARY of earlier work"),
      { role: "user", content: `${"n".repeat(20_000)} NEW-TAIL`, timestamp: 3 },
    ]);
    await runAttempt(makeInput(), runtime, ["fixture"], "fixture", fixed + 1_000);
    const text = sent();
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(fixed + 1_000);
    expect(text).toContain("SHORT-SUMMARY of earlier work");
    expect(replayParts(text).at(-1)).toMatch(
      /^\[User\]: \[Message excerpt[^\n]*\]\nn{300,} NEW-TAIL$/u,
    );
  });

  it.each([
    [120, true],
    [5_000, false],
  ])(
    "fits %i dense newest characters to a tight token allowance (whole: %s)",
    async (count, whole) => {
      await runAttempt(
        makeInput({ contextTokenBudget: 16_000 }),
        missed([{ role: "user", content: "TINY", timestamp: 10 }]),
      );
      const fixedTokens = tokens(sent()) - tokens("[User]: TINY");
      streamMock.consume.mockClear();
      const runtime = missed(
        [
          missedCompaction("SHORT-SUMMARY of earlier work"),
          { role: "user", content: `${"文".repeat(count)} NEW-TAIL`, timestamp: 3 },
        ],
        16_000 - fixedTokens - 300,
      );
      await runAttempt(makeInput({ contextTokenBudget: 16_000 }), runtime);
      const text = sent();
      if (whole) {
        expect(replayParts(text).at(-1)).toBe(`[User]: ${"文".repeat(count)} NEW-TAIL`);
      } else {
        expect(text).toContain("SHORT-SUMMARY of earlier work");
        expect(replayParts(text).at(-1)).toMatch(
          /^\[User\]: \[Message excerpt[\s\S]*文 NEW-TAIL$/u,
        );
      }
      expect(text.endsWith("Current turn:\nhello")).toBe(true);
    },
  );

  it("sends a restored document whole whenever it fits without the attachment notice", async () => {
    const block = (body: string) => `<file name="doc.txt">\n${body}\n</file>`;
    const run = async (docText: string | undefined, limit: number) => {
      streamMock.consume.mockClear();
      const input = makeInput({ contextTokenBudget: 1_000_000 });
      input.hostCapabilities = {
        ...input.hostCapabilities,
        prepareBoundedSeed: async () => [{ role: "user", content: "doc turn", timestamp: 1 }],
        prepareContextMedia: async ({ maxChars }) => ({
          ...(docText ? { text: docText.slice(0, maxChars) } : {}),
          images: [],
        }),
      };
      streamMock.consume.mockResolvedValue({ sawOutput: true, terminalStatus: "completed" });
      await runAttempt(input, makeRuntime(), ["fixture"], "fixture", limit);
      return sent();
    };
    const baseline = Buffer.byteLength(await run(undefined, 1_000_000));
    for (let extra = 0; extra <= 120; extra += 8) {
      const doc = block(`DOC ${"d".repeat(400 + extra)} END`);
      const limit = baseline + Buffer.byteLength(`\n\nEarlier attachment context:\n${doc}`) + 60;
      for (const slack of [0, 20, 59]) {
        const text = await run(doc, limit - slack);
        expect(Buffer.byteLength(text)).toBeLessThanOrEqual(limit - slack);
        expect(text).toContain(doc);
      }
    }
  });

  it.each([
    [20, false],
    [40, false],
    [60, false],
    [40, true],
    [60, true],
  ])(
    "sends a complete newest correction instead of the omission notice in %i bytes (media %s)",
    async (room, withMedia) => {
      const fixed = await fixedPromptBytes();
      const runtime = missed([
        { role: "user", content: `OLDER ${"x".repeat(5_000)}`, timestamp: 10 },
        { role: "user", content: "Use B", timestamp: 11 },
      ]);
      const input = makeInput();
      if (withMedia) {
        input.hostCapabilities = {
          ...input.hostCapabilities,
          prepareContextMedia: async () => ({ images: [] }),
        };
      }
      await runAttempt(input, runtime, ["fixture"], "fixture", fixed + room);
      const text = sent();
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(fixed + room);
      expect(replayParts(text)).toEqual(["[User]: Use B"]);
    },
  );

  it.each([
    ["omitted", 700_000, []],
    ["admitted", 4_000, ["earlier-shot"]],
  ])(
    "sends a fitting newest correction when an older screenshot is %s",
    async (_case, imageSize, attached) => {
      const fixed = await fixedPromptBytes();
      const runtime = missed([
        { role: "user", content: `OLDER ${"x".repeat(5_000)}`, timestamp: 10 },
        { role: "user", content: "Use B", timestamp: 11 },
      ]);
      const input = makeInput();
      input.hostCapabilities = {
        ...input.hostCapabilities,
        prepareContextMedia: async ({ message }) => ({
          images:
            message.role === "user" &&
            typeof message.content === "string" &&
            message.content.startsWith("OLDER")
              ? [
                  {
                    type: "image" as const,
                    mimeType: "image/png",
                    data: imageSize > 10_000 ? "x".repeat(imageSize) : "earlier-shot",
                  },
                ]
              : [],
        }),
      };
      await runAttempt(input, runtime, ["fixture"], "fixture", fixed + 40);
      const turn = streamMock.consume.mock.calls[0]?.[0]?.turn as {
        text: string;
        attachments?: Array<{ data: string }>;
      };
      expect(Buffer.byteLength(turn.text)).toBeLessThanOrEqual(fixed + 40);
      expect(replayParts(turn.text)).toEqual(["[User]: Use B"]);
      expect((turn.attachments ?? []).map((attachment) => attachment.data)).toEqual(attached);
    },
  );

  it("keeps a fitting summary and correction ahead of the optional history notice", async () => {
    const summary = missedCompaction("SUMMARY of earlier work");
    const correction = { role: "user", content: "Use B", timestamp: 4 };
    await runAttempt(makeInput(), missed([summary, correction]));
    const expected = sent();
    expect(expected).toContain(summary.summary);
    expect(replayParts(expected).at(-1)).toBe("[User]: Use B");
    const runtime = missed([
      summary,
      { role: "user", content: "x".repeat(5_000), timestamp: 3 },
      correction,
    ]);
    await runAttempt(
      makeInput(),
      runtime,
      ["fixture"],
      "fixture",
      Buffer.byteLength(expected) + 10,
    );
    expect(replayParts(sent(1))).toEqual(replayParts(expected));
    const input = makeInput();
    attachReplayImage(input, 3, () => "x".repeat(700_000));
    const limit =
      Buffer.byteLength(expected) +
      Buffer.byteLength("\n[Earlier attachment contents omitted to fit the model context]");
    await runAttempt(input, runtime, ["fixture"], "fixture", limit);
    const text = sent(2);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(limit);
    expect(text).toContain(summary.summary);
    expect(text).toContain("[User]: Use B");
  });

  it("keeps a complete newest correction when the summary cannot fit beside it", async () => {
    const fixed = await fixedPromptBytes();
    const runtime = missed([
      missedCompaction("SUMMARY of earlier work"),
      { role: "user", content: `OLDER ${"x".repeat(5_000)}`, timestamp: 3 },
      { role: "user", content: "Use B", timestamp: 4 },
    ]);
    await runAttempt(makeInput(), runtime, ["fixture"], "fixture", fixed + 100);
    const text = sent();
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(fixed + 100);
    expect(replayParts(text).at(-1)).toBe("[User]: Use B");
  });

  it("keeps a complete newest correction ahead of a summary that would also fit alone", async () => {
    const fixed = await fixedPromptBytes();
    const correction = `CORRECTION ${"c".repeat(70)}`;
    const runtime = missed([
      missedCompaction("SUMMARY of earlier work"),
      { role: "user", content: `OLDER ${"x".repeat(5_000)}`, timestamp: 3 },
      { role: "user", content: correction, timestamp: 4 },
    ]);
    await runAttempt(makeInput(), runtime, ["fixture"], "fixture", fixed + 240);
    const text = sent();
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(fixed + 240);
    expect(replayParts(text).at(-1)).toBe(`[User]: ${correction}`);
  });

  it("keeps a fitting newest correction ahead of the attachment omission notice", async () => {
    const fixed = await fixedPromptBytes();
    const runtime = missed([
      { role: "user", content: `OLDER ${"x".repeat(5_000)}`, timestamp: 10 },
      { role: "user", content: "Use B", timestamp: 11 },
    ]);
    const input = makeInput();
    input.hostCapabilities = {
      ...input.hostCapabilities,
      prepareContextMedia: async ({ message }) => ({
        images:
          message.role === "user" &&
          typeof message.content === "string" &&
          message.content.startsWith("OLDER")
            ? [{ type: "image" as const, mimeType: "image/png", data: "x".repeat(700_000) }]
            : [],
      }),
    };
    for (const room of [60, 70, 80, 90, 130]) {
      streamMock.consume.mockClear();
      await runAttempt(input, runtime, ["fixture"], "fixture", fixed + room);
      const text = sent();
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(fixed + room);
      expect(text).toContain("[User]: Use B");
    }
  });

  it("keeps a fitting correction and its reply ahead of the attachment omission notice", async () => {
    const fixed = await fixedPromptBytes();
    const turn = "\n\n[User]: Use parser B";
    const input = makeInput();
    attachReplayImage(input, 10, () => "x".repeat(700_000));
    let checked = 0;
    for (let room = 60; room <= 160; room += 2) {
      streamMock.consume.mockClear();
      const runtime = missed([
        { role: "user", content: `OLDER ${"x".repeat(5_000)}`, timestamp: 10 },
        { role: "user", content: "Use parser B", timestamp: 11 },
        { role: "assistant", content: [{ type: "text", text: "OK" }], timestamp: 12 },
      ]);
      await runAttempt(input, runtime, ["fixture"], "fixture", fixed + room);
      const text = sent();
      expect(Buffer.byteLength(text), `room ${room}`).toBeLessThanOrEqual(fixed + room);
      const withoutNotice = text
        .replace("\n\n[Earlier attachment contents omitted to fit the model context]", "")
        .replace("[Earlier attachment contents omitted to fit the model context]\n\n", "");
      if (
        text.includes("[Assistant]: OK") &&
        Buffer.byteLength(withoutNotice) + Buffer.byteLength(turn) <= fixed + room
      ) {
        checked += 1;
        expect(text, `room ${room}`).toContain("[User]: Use parser B");
      }
    }
    expect(checked).toBeGreaterThan(0);
  });

  it("keeps a fitting newest correction ahead of an earlier attachment description", async () => {
    const fixed = await fixedPromptBytes();
    const runtime = missed([
      { role: "user", content: `OLDER ${"x".repeat(5_000)}`, timestamp: 10 },
      { role: "user", content: "Use B", timestamp: 11 },
    ]);
    const input = makeInput();
    input.hostCapabilities = {
      ...input.hostCapabilities,
      prepareContextMedia: async ({ message }) =>
        message.role === "user" &&
        typeof message.content === "string" &&
        message.content.startsWith("OLDER")
          ? { text: "[Image attachment]", images: [] }
          : { images: [] },
    };
    await runAttempt(input, runtime, ["fixture"], "fixture", fixed + 60);
    const text = sent();
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(fixed + 60);
    expect(text).toContain("[User]: Use B");
  });

  it("skips fresh seed preparation when the fixed prompt exhausts the text limit", async () => {
    const prompt = `${"Q".repeat(50_000)}END-OF-PROMPT`;
    const input = makeInput({ prompt });
    const seed = vi.fn(async () => [{ role: "user" as const, content: "seeded", timestamp: 1 }]);
    input.hostCapabilities = { ...input.hostCapabilities, prepareBoundedSeed: seed };
    streamMock.consume.mockResolvedValue({ sawOutput: true, terminalStatus: "completed" });
    await runAttempt(input, makeRuntime(), ["fixture"], "fixture", 40_000);
    expect(seed).not.toHaveBeenCalled();
    expect(sent().endsWith(`Current turn:\n${prompt}`)).toBe(true);
  });

  it("counts appended workspace instructions against a fresh session's context window", async () => {
    await fs.writeFile(path.join(testState.workspaceDir, "AGENTS.md"), "W".repeat(20_000));
    const input = makeInput({ contextTokenBudget: 4_000 });
    const seed = vi.fn(async () => [{ role: "user" as const, content: "seeded", timestamp: 1 }]);
    input.hostCapabilities = { ...input.hostCapabilities, prepareBoundedSeed: seed };
    streamMock.consume.mockResolvedValue({ sawOutput: true, terminalStatus: "completed" });
    const runtime = Object.assign(makeRuntime(), {
      advertisesSystemPromptAppend: vi.fn(async () => true),
    });
    expect((await runAttempt(input, runtime, ["agy", "acp"], "antigravity")).terminal.kind).toBe(
      "ok",
    );
    expect(seed).not.toHaveBeenCalled();
    expect(sent()).not.toContain("WWWW");
  });

  it("skips restored history and media when the fixed prompt exhausts the text limit", async () => {
    const runtime = missed(largeMissedHistory);
    const prompt = `${"Q".repeat(50_000)}END-OF-PROMPT`;
    const input = makeInput({
      prompt,
      images: [{ type: "image", mimeType: "image/png", data: "current-shot" }],
    });
    const mediaRequests: unknown[] = [];
    input.hostCapabilities = {
      ...input.hostCapabilities,
      prepareContextMedia: async (request) => {
        mediaRequests.push(request);
        return { images: [{ type: "image", mimeType: "image/png", data: "earlier-shot" }] };
      },
    };
    await runAttempt(input, runtime, ["fixture"], "fixture", 40_000);
    const turn = streamMock.consume.mock.calls[0]?.[0]?.turn as {
      text: string;
      attachments?: Array<{ data: string }>;
    };
    expect(turn.text.endsWith(`Current turn:\n${prompt}`)).toBe(true);
    expect(turn.text).not.toContain("Conversation context before this turn");
    expect(turn.attachments?.map((attachment) => attachment.data)).toEqual(["current-shot"]);
    expect(mediaRequests).toHaveLength(0);
  });

  it("reclaims the attachment notice space when restored history has no attachments", async () => {
    const fixed = await fixedPromptBytes();
    const runtime = missed([
      { role: "user", content: `OLDER ${"x".repeat(5_000)}`, timestamp: 10 },
      { role: "user", content: "Use parser B", timestamp: 11 },
    ]);
    const input = makeInput();
    input.hostCapabilities = {
      ...input.hostCapabilities,
      prepareContextMedia: async () => ({ images: [] }),
    };
    await runAttempt(input, runtime, ["fixture"], "fixture", fixed + 100);
    const text = sent();
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(fixed + 100);
    expect(replayParts(text)).toEqual([omitted, "[User]: Use parser B"]);
  });

  const toolMessage = (text: string) => ({
    role: "toolResult",
    toolCallId: "call-1",
    toolName: "read",
    isError: false,
    content: [{ type: "text", text }],
    timestamp: 11,
  });
  const assistantMessage = (text: string) => ({
    role: "assistant",
    api: "openai-completions",
    provider: "acp-fixture",
    model: "test-model",
    usage,
    stopReason: "stop",
    content: [{ type: "text", text }],
    timestamp: 11,
  });
  const messageExcerpt = "[Message excerpt: the beginning was omitted to fit the prompt limit]";

  it.each([
    ["User", { role: "user", content: `BIG-HEAD ${"u".repeat(20_000)} BIG-TAIL`, timestamp: 11 }],
    ["Assistant", assistantMessage(`BIG-HEAD ${"a".repeat(20_000)} BIG-TAIL`)],
    ["Tool result", toolMessage(`BIG-HEAD ${"t".repeat(20_000)} BIG-TAIL`)],
  ])("keeps the %s label on an oversized newest message", async (label, message) => {
    const fixed = await fixedPromptBytes();
    const runtime = missed([{ role: "user", content: "OLDER-TURN", timestamp: 10 }, message]);
    await runAttempt(makeInput(), runtime, ["fixture"], "fixture", fixed + 1_000);
    const text = sent();
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(fixed + 1_000);
    const parts = replayParts(text);
    expect(parts[0]).toBe(omitted);
    expect(parts[1]?.startsWith(`[${label}]: ${messageExcerpt}\n`)).toBe(true);
    expect(parts[1]?.endsWith("BIG-TAIL")).toBe(true);
    expect(parts).toHaveLength(2);
    expect(text).not.toContain("BIG-HEAD");
  });

  it("clips the oldest kept message inside its own label and keeps newer messages whole", async () => {
    const fixed = await fixedPromptBytes();
    const runtime = missed([
      { role: "user", content: "DROPPED-TURN", timestamp: 9 },
      { role: "user", content: `OLDER-HEAD ${"o".repeat(20_000)} OLDER-TAIL`, timestamp: 10 },
      toolMessage("TOOL-OUTPUT whole"),
      assistantMessage("NEWEST-ANSWER whole"),
    ]);
    await runAttempt(makeInput(), runtime, ["fixture"], "fixture", fixed + 1_000);
    const text = sent();
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(fixed + 1_000);
    const parts = replayParts(text);
    expect(parts).toHaveLength(4);
    expect(parts[0]).toBe(omitted);
    expect(parts[1]).toMatch(/^\[User\]: \[Message excerpt[^\n]*\]\no+ OLDER-TAIL$/u);
    expect(parts.slice(2)).toEqual([
      "[Tool result]: TOOL-OUTPUT whole",
      "[Assistant]: NEWEST-ANSWER whole",
    ]);
  });

  it("frames every replayed part by its own label across tight prompt limits", async () => {
    const fixed = await fixedPromptBytes();
    const labels =
      /^(?:\[Earlier conversation omitted|\[User\]: |\[Assistant\]: |\[Tool result\]: )/u;
    for (let room = 60; room <= 1_300; room += 37) {
      streamMock.consume.mockClear();
      const runtime = missed([
        { role: "user", content: `OLD ${"o".repeat(4_000)} OLD-END`, timestamp: 10 },
        toolMessage(`TOOL ${"t".repeat(1_800)} TOOL-END`),
        assistantMessage(`ANSWER ${"a".repeat(600)} ANSWER-END`),
      ]);
      await runAttempt(makeInput(), runtime, ["fixture"], "fixture", fixed + room);
      const text = sent();
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(fixed + room);
      for (const part of replayParts(text)) {
        expect(part).toMatch(labels);
        expect(part.endsWith(messageExcerpt)).toBe(false);
        expect(part).not.toMatch(brokenText);
      }
    }
  });

  it("keeps only complete file blocks when restored document text outgrows the prompt limit", async () => {
    const block = (name: string, body: string) =>
      `<file name="${name}" mime="text/plain">\n${body}\n</file>`;
    const input = makeInput({ contextTokenBudget: 1_000_000 });
    input.hostCapabilities = {
      ...input.hostCapabilities,
      prepareBoundedSeed: async () => [
        { role: "user", content: "two documents attached", timestamp: 1 },
      ],
      prepareContextMedia: async () => ({
        text: [
          block("notes.txt", "NOTES-BODY &lt;/file&gt; still inside notes"),
          block("report.txt", `REPORT-START ${"report words ".repeat(3_000)} REPORT-END`),
          "[Image attachment]",
        ].join("\n\n"),
        images: [],
      }),
    };
    streamMock.consume.mockResolvedValue({ sawOutput: true, terminalStatus: "completed" });
    await runAttempt(input, makeRuntime(), ["fixture"], "fixture", 20_000);
    const text = sent();
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(20_000);
    expect(text).toContain(
      `${block("notes.txt", "NOTES-BODY &lt;/file&gt; still inside notes")}\n${excerptMark}`,
    );
    expect(text).not.toContain("REPORT-START");
    expect(text.match(/<file /gu)).toHaveLength(1);
    expect(text.match(/<\/file>/gu)).toHaveLength(1);
    expect(text.endsWith("Current turn:\nhello")).toBe(true);
  });

  it("omits a lone file block that cannot close within the prompt limit", async () => {
    const input = makeInput({ contextTokenBudget: 1_000_000 });
    input.hostCapabilities = {
      ...input.hostCapabilities,
      prepareBoundedSeed: async () => [
        { role: "user", content: "one large document", timestamp: 1 },
      ],
      prepareContextMedia: async () => ({
        text: `<file name="big.txt">\nBIG-START ${"big words ".repeat(4_000)}\n</file>`,
        images: [],
      }),
    };
    streamMock.consume.mockResolvedValue({ sawOutput: true, terminalStatus: "completed" });
    await runAttempt(input, makeRuntime(), ["fixture"], "fixture", 20_000);
    const text = sent();
    expect(text).not.toContain("<file");
    expect(text).not.toContain(excerptMark);
    expect(text).toContain("[Earlier attachment contents omitted to fit the model context]");
    expect(text).toContain("one large document");
    expect(text.endsWith("Current turn:\nhello")).toBe(true);
  });

  it.each([
    ["keeps a restored screenshot that fits the model window", 128_000, 1],
    ["drops a restored screenshot that a tight window cannot hold", 16_000, 0],
  ])(
    "%s while holding seeded text to the prompt limit",
    async (_case, contextTokenBudget, kept) => {
      const screenshot = Buffer.alloc(200 * 1024, 7).toString("base64");
      const input = makeInput({ contextTokenBudget });
      input.hostCapabilities = {
        ...input.hostCapabilities,
        prepareBoundedSeed: async () => [
          { role: "user", content: `SEED-OLDEST ${"o".repeat(120_000)}`, timestamp: 1 },
          { role: "user", content: "SCREENSHOT-TURN please review", timestamp: 2 },
          { role: "user", content: `${"n".repeat(60_000)} SEED-NEWEST`, timestamp: 3 },
        ],
        prepareContextMedia: async ({ message }) => ({
          images:
            message.role === "user" &&
            typeof message.content === "string" &&
            message.content.startsWith("SCREENSHOT-TURN")
              ? [{ type: "image", mimeType: "image/png", data: screenshot }]
              : [],
        }),
      };
      streamMock.consume.mockResolvedValue({ sawOutput: true, terminalStatus: "completed" });
      await runAttempt(input, makeRuntime(), ["fixture"], "fixture", 40_000);
      const turn = streamMock.consume.mock.calls[0]?.[0]?.turn as {
        text: string;
        attachments?: Array<{ data: string }>;
      };
      expect(Buffer.byteLength(turn.text)).toBeLessThanOrEqual(40_000);
      expect(turn.text).toContain(omitted);
      expect(turn.text).toContain("SEED-NEWEST");
      expect(turn.text.endsWith("Current turn:\nhello")).toBe(true);
      expect(turn.attachments ?? []).toHaveLength(kept);
      expect(
        tokens(turn.text) +
          kept *
            Math.ceil(
              Buffer.byteLength(
                JSON.stringify({ type: "image", mimeType: "image/png", data: screenshot }),
              ) / 4,
            ),
      ).toBeLessThanOrEqual(contextTokenBudget);
    },
  );

  it("leaves room for what the native session already holds", async () => {
    const runtime = missed(largeMissedHistory, 12_000);
    await runAttempt(makeInput({ contextTokenBudget: 16_000 }), runtime);
    const text = sent();
    expect(tokens(text)).toBeLessThanOrEqual(4_000);
    expect(text).toContain("NEWEST-TURN");
  });

  it("fits token-heavy text to the model's token estimate", async () => {
    const runtime = missed([
      { role: "user", content: `${"中文内容".repeat(15_000)} CJK-NEWEST`, timestamp: 10 },
    ]);
    await runAttempt(makeInput({ contextTokenBudget: 16_000 }), runtime);
    const text = sent();
    expect(tokens(text)).toBeLessThanOrEqual(16_000);
    expect(text).toContain("CJK-NEWEST");
    expect(text).not.toMatch(brokenText);
  });

  it("keeps the attachment notice inside the prompt text limit", async () => {
    const runtime = missed([
      { role: "user", content: `ATTACHED ${"a".repeat(120_000)}`, timestamp: 10 },
      { role: "user", content: `${"b".repeat(120_000)} NEWEST-TURN`, timestamp: 11 },
    ]);
    const input = makeInput({ contextTokenBudget: 1_000_000 });
    input.hostCapabilities = {
      ...input.hostCapabilities,
      prepareContextMedia: async () => ({ text: "F".repeat(50_000), images: [] }),
    };
    await runAttempt(input, runtime, ["fixture"], "fixture", 40_000);
    const text = sent();
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(40_000);
    expect(text).toContain("[Earlier attachment contents omitted to fit the model context]");
    expect(text).not.toContain("F".repeat(1_000));
    expect(text).toContain("NEWEST-TURN");
  });

  it("keeps measured occupancy inside the byte budget for multibyte history", async () => {
    const runtime = missed(
      [
        { role: "user", content: `ACCENTED ${"é".repeat(10_000)}`, timestamp: 10 },
        { role: "user", content: "NEWEST-SMALL", timestamp: 11 },
      ],
      12_000,
    );
    await runAttempt(makeInput({ contextTokenBudget: 16_000 }), runtime);
    const text = sent();
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(4_000 * 4);
    expect(text).toContain("[User]: NEWEST-SMALL");
  });

  it("keeps a tiny correction and the attachment notice after oversized history", async () => {
    const runtime = missed([
      { role: "user", content: `ATTACHED ${"a".repeat(120_000)}`, timestamp: 10 },
      { role: "user", content: `${"b".repeat(120_000)} OVERSIZED`, timestamp: 11 },
      { role: "user", content: "Use B", timestamp: 12 },
    ]);
    const input = makeInput({ contextTokenBudget: 1_000_000 });
    input.hostCapabilities = {
      ...input.hostCapabilities,
      prepareContextMedia: async () => ({ text: "F".repeat(50_000), images: [] }),
    };
    await runAttempt(input, runtime, ["fixture"], "fixture", 40_000);
    const text = sent();
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(40_000);
    const notice = "[Earlier attachment contents omitted to fit the model context]";
    const parts = replayParts(text);
    expect(text.split(notice)).toHaveLength(2);
    expect(parts.filter((part) => part === "[User]: Use B")).toHaveLength(1);
    expect(parts.findLast((part) => part !== notice)).toBe("[User]: Use B");
    expect(text.endsWith("Current turn:\nhello")).toBe(true);
  });

  it("keeps a dense newest turn when sparser history ahead of it is dropped", async () => {
    let dense = "CJK-MIXED-NEWEST";
    while (tokens(dense) < 14_500) {
      dense = `中文内容${dense}`;
    }
    const runtime = missed([
      { role: "user", content: `MIXED-OLDEST ${"plain words ".repeat(20_000)}`, timestamp: 10 },
      { role: "user", content: dense, timestamp: 11 },
    ]);
    await runAttempt(makeInput({ contextTokenBudget: 16_000 }), runtime);
    const text = sent();
    expect(tokens(text)).toBeLessThanOrEqual(16_000);
    expect(text).toContain(omitted);
    expect(text).toContain(dense);
    expect(text).not.toContain("MIXED-OLDEST");
  });

  it("keeps the measured occupancy when the agent only accepts a compaction", async () => {
    const runtime = missed(largeMissedHistory, 12_000, [{ name: "compact" }]);
    const prepareContextMedia = vi.fn(async () => ({ images: [] }));
    const input = makeInput({ contextTokenBudget: 16_000, timeoutMs: 5_001 });
    input.hostCapabilities = { ...input.hostCapabilities, prepareContextMedia };
    await runAttempt(input, runtime);
    expect(sent(0)).toBe("/compact");
    const text = sent(1);
    expect(tokens(text)).toBeLessThanOrEqual(4_000);
    expect(text).toContain("NEWEST-TURN");
    expect(prepareContextMedia).toHaveBeenCalledTimes(4);
  });

  it("charges restored attachment text against the remaining tokens", async () => {
    const runtime = missed([{ role: "user", content: "short missed turn", timestamp: 10 }], 12_000);
    const input = makeInput({ contextTokenBudget: 16_000 });
    input.hostCapabilities = {
      ...input.hostCapabilities,
      prepareContextMedia: async () => ({ text: "附件内容".repeat(1_250), images: [] }),
    };
    await runAttempt(input, runtime);
    const text = sent();
    expect(tokens(text)).toBeLessThanOrEqual(4_000);
    expect(text).not.toContain("附件内容".repeat(1_250));
    expect(text).toContain(excerptMark);
    expect(text).toContain("short missed turn");
  });

  it("keeps the measured occupancy after a separate compaction without compacting again", async () => {
    const runtime = missed(
      largeMissedHistory,
      12_000,
      [{ name: "compact" }],
      "synced-user:acp:prev:acp-compact:between-turns",
    );
    await runAttempt(makeInput({ contextTokenBudget: 16_000 }), runtime);
    expect(streamMock.consume).toHaveBeenCalledTimes(1);
    const text = sent();
    expect(text).not.toBe("/compact");
    expect(tokens(text)).toBeLessThanOrEqual(4_000);
    expect(text).toContain("NEWEST-TURN");
  });

  it("omits the attachment notice when the fixed prompt leaves no room for it", async () => {
    const runtime = missed([{ role: "user", content: "missed screenshot turn", timestamp: 10 }]);
    const input = makeInput({ contextTokenBudget: 1_000_000 });
    input.hostCapabilities = {
      ...input.hostCapabilities,
      prepareContextMedia: async () => ({ text: "restored attachment text", images: [] }),
    };
    await runAttempt(input, runtime, ["fixture"], "fixture", 20);
    const text = sent();
    expect(text).not.toContain("[Earlier attachment contents omitted");
    expect(text.endsWith("Current turn:\nhello")).toBe(true);
  });

  it("charges every restored attachment and its separator against the remaining tokens", async () => {
    const runtime = missed(
      Array.from({ length: 300 }, (_, index) => ({
        role: "user",
        content: `turn ${index}`,
        timestamp: 10 + index,
      })),
      12_000,
    );
    const input = makeInput({ contextTokenBudget: 16_000 });
    input.hostCapabilities = {
      ...input.hostCapabilities,
      prepareContextMedia: async () => ({ text: "附件".repeat(6), images: [] }),
    };
    await runAttempt(input, runtime);
    const text = sent();
    expect(tokens(text)).toBeLessThanOrEqual(4_000);
    expect(text).toContain("Earlier attachment context:");
    expect(text.endsWith("Current turn:\nhello")).toBe(true);
  });

  it.each([110, 160])(
    "prefers the newest excerpt over omission notices in %i bytes",
    async (room) => {
      const limit = (await fixedPromptBytes()) + room;
      const runtime = missed([
        { role: "user", content: "older", timestamp: 10 },
        { role: "user", content: `${"x".repeat(5000)} Use B`, timestamp: 11 },
      ]);
      const input = makeInput();
      attachReplayImage(input, 10, () => "x".repeat(700000));
      await runAttempt(input, runtime, ["fixture"], "fixture", limit);
      expect(Buffer.byteLength(sent())).toBeLessThanOrEqual(limit);
      expect(sent()).toContain("Use B");
    },
  );

  it("prefers the fitting screenshot over its caption and omission notice", async () => {
    const messages = [{ role: "user", content: "screen", timestamp: 10 }];
    await runAttempt(makeInput(), missed(messages));
    const room = tokens(sent()) + IMAGE_BLOCK_TOKENS + 5;
    const input = makeInput({ contextTokenBudget: 16000 });
    input.hostCapabilities = {
      ...input.hostCapabilities,
      prepareContextMedia: async () => ({
        text: "caption ".repeat(100),
        images: [{ type: "image" as const, mimeType: "image/png", data: "screen" }],
      }),
    };
    await runAttempt(input, missed(messages, 16000 - room));
    expect(streamMock.consume.mock.calls[1]?.[0]?.turn.attachments).toHaveLength(1);
    expect(tokens(sent(1)) + IMAGE_BLOCK_TOKENS).toBeLessThanOrEqual(room);
  });

  it("reclaims notice space for a whole recent turn even when the replay gets shorter", async () => {
    const wide = "文".repeat(15);
    const messages = [
      { role: "user", content: `OLDER ${"x".repeat(20_000)}`, timestamp: 10 },
      { role: "user", content: wide, timestamp: 11 },
      { role: "assistant", content: [{ type: "text", text: "OK" }], timestamp: 12 },
    ];
    const input = makeInput({ contextTokenBudget: 16000 });
    input.hostCapabilities = {
      ...input.hostCapabilities,
      prepareContextMedia: async () => ({ images: [] }),
    };
    await runAttempt(makeInput(), missed(messages.slice(2)));
    const base = tokens(sent());
    const turn = `\n\n[User]: ${wide}`;
    const notice =
      /\n\n\[Earlier conversation omitted to fit the prompt limit\]|\[Earlier conversation omitted to fit the prompt limit\]\n\n/u;
    let checked = 0;
    for (let room = base; room <= base + 40; room += 1) {
      streamMock.consume.mockClear();
      await runAttempt(input, missed(messages, 16000 - room));
      const text = sent();
      if (
        text.includes("[Assistant]: OK") &&
        // The budget rounds each prompt part up; one token covers the instructions block.
        tokens(`${text.replace(notice, "")}${turn}`) <= room - 1
      ) {
        checked += 1;
        expect(text, `room ${room}`).toContain(`[User]: ${wide}`);
      }
    }
    expect(checked).toBeGreaterThan(0);
  });

  it("keeps a recent turn whose rounded per-turn token cost alone exceeds the limit", async () => {
    const messages = [
      { role: "user", content: `OLDER ${"x".repeat(20_000)}`, timestamp: 10 },
      { role: "user", content: "Use B", timestamp: 11 },
      { role: "assistant", content: [{ type: "text", text: "OK" }], timestamp: 12 },
    ];
    await runAttempt(makeInput(), missed(messages.slice(2)));
    const base = tokens(sent());
    const turn = "\n\n[User]: Use B";
    let checked = 0;
    for (let room = base; room <= base + 24; room += 1) {
      streamMock.consume.mockClear();
      await runAttempt(makeInput({ contextTokenBudget: 16000 }), missed(messages, 16000 - room));
      const text = sent();
      // The budget rounds each prompt part up; one token covers the instructions block.
      if (text.includes("[Assistant]: OK") && tokens(`${text}${turn}`) <= room - 1) {
        checked += 1;
        expect(text, `room ${room}`).toContain("[User]: Use B");
      }
    }
    expect(checked).toBeGreaterThan(0);
  });

  it("keeps newer fitting turns instead of shrinking them for an older screenshot", async () => {
    const correction = `CORRECTION ${"c".repeat(800)}`;
    const messages = [
      { role: "user", content: "old screen", timestamp: 10 },
      { role: "user", content: correction, timestamp: 11 },
      { role: "assistant", content: [{ type: "text", text: "OK" }], timestamp: 12 },
    ];
    await runAttempt(makeInput({ contextTokenBudget: 16000 }), missed(messages, 0));
    const room = tokens(sent()) + 1880;
    streamMock.consume.mockClear();
    const input = makeInput({ contextTokenBudget: 16000 });
    attachReplayImage(input, 10, () => "x".repeat(8000));
    await runAttempt(input, missed(messages, 16000 - room));
    expect(sent()).toContain(`[User]: ${correction}`);
    expect(sent()).toContain("[Assistant]: OK");
  });

  it("keeps the newest screenshot before expanding an older excerpt", async () => {
    const room = IMAGE_BLOCK_TOKENS + 200;
    const runtime = missed(
      [
        { role: "user", content: "older ".repeat(5000), timestamp: 10 },
        { role: "user", content: "Check this screenshot", timestamp: 11 },
      ],
      16000 - room,
    );
    const input = makeInput({ contextTokenBudget: 16000 });
    attachReplayImage(input, 11, () => "screen");
    await runAttempt(input, runtime);
    expect(sent()).toContain("Check this screenshot");
    expect(streamMock.consume.mock.calls[0]?.[0]?.turn.attachments).toHaveLength(1);
    expect(tokens(sent()) + IMAGE_BLOCK_TOKENS).toBeLessThanOrEqual(room);
  });

  it.each([false, true])(
    "keeps the newest screenshot ahead of a whole older turn (reply after it: %s)",
    async (reply) => {
      const room = IMAGE_BLOCK_TOKENS + 200;
      const runtime = missed(
        [
          { role: "user", content: "o".repeat(4000), timestamp: 10 },
          { role: "user", content: "Check this screenshot", timestamp: 11 },
          ...(reply
            ? [
                {
                  role: "assistant",
                  content: [{ type: "text", text: "Looking now" }],
                  timestamp: 12,
                },
              ]
            : []),
        ],
        16000 - room,
      );
      const input = makeInput({ contextTokenBudget: 16000 });
      attachReplayImage(input, 11, () => "screen");
      await runAttempt(input, runtime);
      expect(sent()).toContain("Check this screenshot");
      if (reply) {
        expect(sent()).toContain("Looking now");
      }
      expect(streamMock.consume.mock.calls[0]?.[0]?.turn.attachments).toHaveLength(1);
      expect(tokens(sent()) + IMAGE_BLOCK_TOKENS).toBeLessThanOrEqual(room);
    },
  );

  it.each(["😀", "😀\n"])(
    "never keeps a message excerpt marker without text (%j)",
    async (tail) => {
      const fixed = await fixedPromptBytes();
      for (let room = 90; room <= 150; room += 1) {
        streamMock.consume.mockClear();
        const runtime = missed([
          { role: "user", content: "older", timestamp: 10 },
          { role: "user", content: `${"x".repeat(5000)}${tail}`, timestamp: 11 },
        ]);
        await runAttempt(makeInput(), runtime, ["fixture"], "fixture", fixed + room);
        expect(sent(), `room ${room}`).not.toMatch(
          /the beginning was omitted to fit the prompt limit\](?!\n[^\n])/,
        );
      }
    },
  );

  it("reserves a fitting screenshot before sizing its document text", async () => {
    const runtime = missed(
      [{ role: "user", content: "document and screenshot turn", timestamp: 10 }],
      12_000,
    );
    const image = { type: "image" as const, mimeType: "image/png", data: "s".repeat(8_000) };
    const imageTokens = Math.ceil(Buffer.byteLength(JSON.stringify(image)) / 4);
    const input = makeInput({ contextTokenBudget: 16_000 });
    input.hostCapabilities = {
      ...input.hostCapabilities,
      prepareContextMedia: async () => ({
        text: `DOC-START ${"document words ".repeat(700)} DOC-END`,
        images: [image],
      }),
    };
    await runAttempt(input, runtime);
    const turn = streamMock.consume.mock.calls[0]?.[0]?.turn as {
      text: string;
      attachments?: unknown[];
    };
    expect(turn.attachments).toHaveLength(1);
    expect(turn.text).toContain("DOC-START");
    expect(turn.text).toContain(excerptMark);
    expect(turn.text).not.toContain("DOC-END");
    expect(tokens(turn.text) + imageTokens).toBeLessThanOrEqual(4_000);
    expect(turn.text).not.toMatch(brokenText);
  });

  it("keeps a marked excerpt of cached attachment text that outgrows the prompt limit", async () => {
    const input = makeInput({ contextTokenBudget: 1_000_000 });
    input.hostCapabilities = {
      ...input.hostCapabilities,
      prepareBoundedSeed: async () => [
        { role: "user", content: `${"seeded words ".repeat(800)} SEEDED-NEWEST`, timestamp: 1 },
      ],
      prepareContextMedia: async () => ({
        text: `DOC-START ${"日本語の文書🎉 ".repeat(3_000)} DOC-END`,
        images: [],
      }),
    };
    streamMock.consume.mockResolvedValue({ sawOutput: true, terminalStatus: "completed" });
    await runAttempt(input, makeRuntime(), ["fixture"], "fixture", 20_000);
    const text = sent();
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(20_000);
    expect(text).toContain("SEEDED-NEWEST");
    expect(text).toContain("DOC-START");
    expect(text).toContain(excerptMark);
    expect(text).not.toContain("DOC-END");
    expect(text).not.toMatch(brokenText);
    expect(text.endsWith("Current turn:\nhello")).toBe(true);
  });
});

describe("runAcpHarnessAttempt execution phases", () => {
  it("reports context_assembled, turn_accepted, tool_execution_started, and assistant_output_started in order", async () => {
    const phases: Array<
      Parameters<NonNullable<AgentHarnessAttemptParamsV2["onExecutionPhase"]>>[0]
    > = [];
    const runtime = makeRuntime();
    runtime.advertisesHttpMcp = vi.fn(async () => true);
    toolsMock.open.mockResolvedValue({
      ...loopback(),
      toolNames: ["exec"],
    });
    streamMock.consume.mockImplementation(
      async ({
        onPromptStarted,
        onOutputEvent,
      }: {
        onPromptStarted?: (params: { authoritative: boolean }) => Promise<void> | void;
        onOutputEvent?: (event: AcpRuntimeEvent) => Promise<void>;
      }) => {
        await onPromptStarted?.({ authoritative: true });
        await onOutputEvent?.({ type: "text_delta", stream: "thought", text: "Planning..." });
        await onOutputEvent?.({
          type: "tool_call",
          toolCallId: "tool-1",
          kind: "execute",
          title: "Run mcp_openclaw_exec",
          status: "in_progress",
          rawInput: { ServerName: "openclaw", ToolName: "exec", Arguments: '{"cmd":"pwd"}' },
          text: "Running exec",
        });
        await onOutputEvent?.({
          type: "tool_call",
          toolCallId: "tool-1",
          kind: "execute",
          status: "completed",
          text: "Done",
        });
        await onOutputEvent?.({
          type: "tool_call",
          kind: "read",
          title: "Inspect file",
          status: "in_progress",
          text: "Reading",
        });
        await onOutputEvent?.({ type: "text_delta", stream: "output", text: "All set." });
        return { sawOutput: true, terminalStatus: "completed" };
      },
    );

    const input = makeInput({
      provider: "acp-antigravity",
      modelId: "gemini-4-neon",
      onExecutionPhase: (info: (typeof phases)[number]) => {
        phases.push(info);
      },
    });
    input.hostCapabilities = {
      ...input.hostCapabilities,
      openToolLoopback: toolsMock.open,
    };

    const result = await runAttempt(input, runtime, ["agy", "acp"], "antigravity");
    expect(result.terminal.kind).toBe("ok");
    expect(phases).toEqual([
      {
        provider: "acp-antigravity",
        model: "gemini-4-neon",
        backend: "acpx",
        phase: "context_assembled",
      },
      {
        provider: "acp-antigravity",
        model: "gemini-4-neon",
        backend: "acpx",
        phase: "turn_accepted",
      },
      {
        provider: "acp-antigravity",
        model: "gemini-4-neon",
        backend: "acpx",
        phase: "tool_execution_started",
        tool: "exec",
        toolCallId: "tool-1",
        itemId: "tool-1",
      },
      {
        provider: "acp-antigravity",
        model: "gemini-4-neon",
        backend: "acpx",
        phase: "tool_execution_started",
        tool: "Inspect file",
      },
      {
        provider: "acp-antigravity",
        model: "gemini-4-neon",
        backend: "acpx",
        phase: "assistant_output_started",
      },
    ]);
  });

  it("emits turn_accepted during thinking-only silent turns without assistant_output_started", async () => {
    const phases: string[] = [];
    streamMock.consume.mockImplementation(
      async ({
        onPromptStarted,
        onOutputEvent,
      }: {
        onPromptStarted?: (params: { authoritative: boolean }) => Promise<void> | void;
        onOutputEvent?: (event: AcpRuntimeEvent) => Promise<void>;
      }) => {
        await onPromptStarted?.({ authoritative: true });
        await onOutputEvent?.({ type: "text_delta", stream: "thought", text: "Checking..." });
        await onOutputEvent?.({ type: "text_delta", stream: "output", text: "NO_REPLY" });
        return { sawOutput: true, terminalStatus: "completed" };
      },
    );

    const result = await runAttempt(
      makeInput({
        onExecutionPhase: (info: { phase: string }) => {
          phases.push(info.phase);
        },
      }),
    );
    expect(result.terminal.kind).toBe("ok");
    expect(phases).toEqual(["context_assembled", "turn_accepted"]);
  });

  it("does not emit turn_accepted when session preparation fails before prompt submission", async () => {
    const phases: string[] = [];
    const runtime = makeRuntime();
    runtime.ensureSession.mockRejectedValueOnce(new Error("agent launch failed"));

    const result = await runAttempt(
      makeInput({
        onExecutionPhase: (info: { phase: string }) => {
          phases.push(info.phase);
        },
      }),
      runtime,
    );
    expect(result.terminal.kind).toBe("failed");
    expect(phases).toEqual([]);
  });

  it("emits turn_accepted once across an Antigravity backend retry while reporting new tools", async () => {
    const phases: Array<{ phase: string; toolCallId?: string }> = [];
    const runtime = makeRuntime();
    runtime.advertisesAntigravity = vi.fn(async () => true);
    let calls = 0;
    streamMock.consume.mockImplementation(
      async ({
        onPromptStarted,
        onOutputEvent,
      }: {
        onPromptStarted?: (params: { authoritative: boolean }) => Promise<void> | void;
        onOutputEvent?: (event: AcpRuntimeEvent) => Promise<void>;
      }) => {
        calls += 1;
        await onPromptStarted?.({ authoritative: true });
        if (calls === 1) {
          await onOutputEvent?.({
            type: "text_delta",
            stream: "output",
            text: "⚠ RESOURCE_EXHAUSTED (code 429): quota",
          });
          return { sawOutput: true, terminalStatus: "completed" };
        }
        await onOutputEvent?.({
          type: "tool_call",
          toolCallId: "retry-tool-1",
          kind: "read",
          title: "Read retry",
          status: "completed",
          text: "Read retry",
        });
        await onOutputEvent?.({ type: "text_delta", stream: "output", text: "Recovered." });
        return { sawOutput: true, terminalStatus: "completed" };
      },
    );

    const result = await runAttempt(
      makeInput({
        provider: "acp-antigravity",
        modelId: "gemini-4-neon",
        onExecutionPhase: (info: { phase: string; toolCallId?: string }) => {
          phases.push({
            phase: info.phase,
            ...(info.toolCallId ? { toolCallId: info.toolCallId } : {}),
          });
        },
      }),
      runtime,
      ["agy", "acp"],
      "antigravity",
    );
    expect(result.terminal.kind).toBe("ok");
    expect(calls).toBe(2);
    expect(phases).toEqual([
      { phase: "context_assembled" },
      { phase: "turn_accepted" },
      { phase: "tool_execution_started", toolCallId: "retry-tool-1" },
      { phase: "assistant_output_started" },
    ]);
  });
});
