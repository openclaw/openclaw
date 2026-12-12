import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Session } from "@muse-code/sdk";
import type {
  AgentHarnessAttemptParamsV2,
  AgentHarnessAttemptResult,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import type * as AgentHarnessRuntime from "openclaw/plugin-sdk/agent-harness-runtime";
import { AuthStorage, ModelRegistry, SessionManager } from "openclaw/plugin-sdk/agent-sessions";
import type * as ExecApprovalsRuntime from "openclaw/plugin-sdk/exec-approvals-runtime";
import {
  loadUserTurnTranscriptRecorderFactoryForTest,
  runInHarnessToolAuthorityForTest,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import type * as ProviderAuthRuntime from "openclaw/plugin-sdk/provider-auth-runtime";
import type * as TranscriptRuntime from "openclaw/plugin-sdk/session-transcript-runtime";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import catalogOriginal from "../../test/fixtures/model-catalog/muse-meta-account.json" with { type: "json" };
import catalogExpected from "../../test/fixtures/model-catalog/muse-meta-expected.json" with { type: "json" };
import { registerMuseLifecycleTests } from "./harness-lifecycle.test-support.js";
import {
  createMuseAgentHarness as createMuseAgentHarnessImpl,
  type MuseSessionBinding,
} from "./harness.js";

const writes = vi.hoisted(() => ({
  append: vi.fn(async (params: { messages: unknown[] }) => params.messages),
  publish: vi.fn(async () => undefined),
}));
const registeredRun = vi.hoisted(() => ({
  handle: undefined as undefined | { ownsLiveness?: () => boolean; isStopped?: () => boolean },
}));
vi.mock("openclaw/plugin-sdk/agent-harness-runtime", async (importOriginal) => {
  const original = await importOriginal<typeof AgentHarnessRuntime>();
  return {
    ...original,
    setActiveEmbeddedRun: (...args: Parameters<typeof original.setActiveEmbeddedRun>) => {
      registeredRun.handle = args[1];
      return original.setActiveEmbeddedRun(...args);
    },
  };
});
vi.mock("openclaw/plugin-sdk/session-transcript-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof TranscriptRuntime>()),
  appendSessionTranscriptMessagesByIdentity: writes.append,
  publishSessionTranscriptUpdateByIdentity: writes.publish,
}));
const auth = vi.hoisted(() => ({ resolve: vi.fn(async () => ({ apiKey: "profile-key" })) }));
vi.mock("openclaw/plugin-sdk/provider-auth-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof ProviderAuthRuntime>()),
  resolveApiKeyForProvider: auth.resolve,
}));
const approvals = vi.hoisted(() => ({
  load: vi.fn<typeof ExecApprovalsRuntime.loadExecApprovalsReadOnlyAsync>(),
}));
vi.mock("openclaw/plugin-sdk/exec-approvals-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof ExecApprovalsRuntime>()),
  loadExecApprovalsReadOnlyAsync: approvals.load,
}));
const readHistory = vi.spyOn(SessionManager, "openModelContextAsync");
beforeEach(() => {
  approvals.load.mockResolvedValue({ version: 1, agents: {} });
  readHistory.mockResolvedValue(SessionManager.inMemory());
  vi.stubEnv("OPENCLAW_STATE_DIR", join(workspace, "state"));
});

let workspace: string;
const fixture = fileURLToPath(new URL("./src/test-support/fake-muse.mjs", import.meta.url));
beforeAll(async () => {
  workspace = await mkdtemp(join(tmpdir(), "muse-harness-test-"));
});
afterAll(() => rm(workspace, { recursive: true, force: true }));

const harnesses = new Set<ReturnType<typeof createMuseAgentHarnessImpl>>();
afterEach(async () => {
  vi.useRealTimers();
  try {
    await Promise.all([...harnesses].map(async (harness) => harness.dispose?.()));
  } finally {
    harnesses.clear();
    vi.unstubAllEnvs();
  }
});

function createMuseAgentHarness(...args: Parameters<typeof createMuseAgentHarnessImpl>) {
  const harness = createMuseAgentHarnessImpl(...args);
  harnesses.add(harness);
  return {
    ...harness,
    dispose: async () => {
      harnesses.delete(harness);
      await harness.dispose?.();
    },
    runAttempt: (params: AgentHarnessAttemptParamsV2) =>
      runInHarnessToolAuthorityForTest(params, "muse", (admitted) => harness.runAttempt(admitted)),
  };
}

function setup(logRequests = false) {
  vi.stubEnv("OPENCLAW_STATE_DIR", join(workspace, "state"));
  const bindings = new Map<string, MuseSessionBinding>();
  const sessionStore = {
    lookup: async (key: string) => bindings.get(key),
    register: async (key: string, value: MuseSessionBinding) => {
      bindings.set(key, value);
    },
    delete: async (key: string) => bindings.delete(key),
  };
  const harness = createMuseAgentHarness({ binaryPath: fixture, sessionStore });
  const events: Array<{ stream: string; data: Record<string, unknown> }> = [];
  const authStorage = AuthStorage.inMemory();
  const params: AgentHarnessAttemptParamsV2 = {
    runId: crypto.randomUUID(),
    sessionId: crypto.randomUUID(),
    sessionKey: "agent:main:muse-test",
    workspaceDir: workspace,
    agentDir: workspace,
    provider: "meta",
    modelId: "muse-spark-1.3",
    model: {
      id: "muse-spark-1.3",
      name: "Muse Spark",
      provider: "meta",
      api: "openai-responses",
      baseUrl: "https://api.meta.ai/v1",
      reasoning: true,
      input: ["text", "image"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128_000,
      maxTokens: 8192,
    },
    authStorage,
    modelRegistry: ModelRegistry.inMemory(authStorage),
    thinkLevel: "off",
    sessionFile: join(workspace, "session.jsonl"),
    timeoutMs: 10_000,
    prompt: "hello",
    sessionTarget: {
      sessionId: "transcript-id",
      sessionKey: "agent:main:muse-test",
      storePath: join(workspace, "sessions.json"),
    },
    authProfileStore: { version: 1, profiles: {} },
    onAgentEvent: async (event) => void events.push(event),
    hostCapabilities: {
      kind: "agent-harness-host-capability",
      version: 1,
      assertActive: () => undefined,
      bindToolSurface: (tools) => tools,
      runBeforeToolCall: async (request) => ({ blocked: false, params: request.params }),
      requestApproval: vi.fn(async () => ({ decision: "allow-once" as const })),
      waitForApproval: vi.fn(async () => undefined),
    },
  };
  const log = join(workspace, `${params.runId}.jsonl`);
  if (logRequests) {
    vi.stubEnv("MUSE_REQUEST_LOG", log);
  }
  const run = (overrides?: Partial<AgentHarnessAttemptParamsV2>) =>
    harness.runAttempt(overrides ? { ...params, ...overrides } : params);
  return { harness, params, events, sessionStore, bindings, log, run };
}

async function readRequests(log: string) {
  return (await readFile(log, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}

function expectFailure(result: AgentHarnessAttemptResult, message: string) {
  expect(terminal(result)).toMatchObject({
    kind: "failed",
    error: expect.objectContaining({ message: expect.stringContaining(message) }),
  });
}

function terminal(result: AgentHarnessAttemptResult) {
  if (!("terminal" in result)) {
    throw new Error("Muse must return a canonical attempt terminal.");
  }
  return result.terminal;
}

describe("Muse native MSP harness", () => {
  it.each([
    ["catalog default endpoint", { endpointOverrides: "none" }, true],
    [
      "official endpoint reported as authored",
      { endpointOverrides: "present", baseUrl: "https://api.meta.ai/v1/" },
      true,
    ],
    [
      "custom endpoint",
      { endpointOverrides: "present", baseUrl: "https://proxy.example/v1" },
      false,
    ],
    ["request transport overrides", { requestTransportOverrides: "present" }, false],
  ] as const)("routes meta models with %s", (_name, modelProvider, supported) => {
    const { harness } = setup();
    expect(
      harness.supports({
        provider: "meta",
        modelId: "muse-spark-1.3",
        requestedRuntime: "muse",
        modelProvider,
      }).supported,
    ).toBe(supported);
  });

  registerMuseLifecycleTests({
    setup,
    getWorkspace: () => workspace,
    fixture,
    writes,
    terminal,
    createHarness: createMuseAgentHarness,
  });

  it.each([
    ["global mode", { config: { tools: { exec: { mode: "deny" } } } }],
    ["override mode", { execOverrides: { mode: "deny" } }],
    [
      "agent policy",
      {
        config: {
          tools: { exec: { mode: "full" } },
          agents: { entries: { main: { tools: { exec: { mode: "deny" } } } } },
        },
      },
    ],
  ] satisfies Array<[string, Partial<AgentHarnessAttemptParamsV2>]>)(
    "launches a read-only host for %s",
    async (_name, policy) => {
      const { run, log } = setup(true);
      await run(policy);
      const requests = await readRequests(log);
      expect(requests.find((request) => request.event === "spawn")?.args).toEqual([
        "serve",
        "--disable-shell",
        "--disable-write",
      ]);
      expect(requests.find((request) => request.method === "session/start")?.params).toMatchObject({
        approvalMode: "denyUnmatched",
      });
    },
  );

  it.each(["defaults", "agent"] as const)(
    "applies host approval %s security floors before launching Muse",
    async (scope) => {
      const { run, log } = setup(true);
      approvals.load.mockResolvedValue(
        scope === "defaults"
          ? { version: 1, defaults: { security: "deny" } }
          : { version: 1, agents: { main: { security: "deny" } } },
      );

      await run({ config: { tools: { exec: { mode: "full" } } } });
      expect(await readFile(log, "utf8")).toContain(
        '"args":["serve","--disable-shell","--disable-write"]',
      );
    },
  );

  it("refuses host ask-always floors even when config grants full exec", async () => {
    const { run } = setup();
    approvals.load.mockResolvedValue({ version: 1, defaults: { ask: "always" } });
    await expect(run({ config: { tools: { exec: { mode: "full" } } } })).rejects.toThrow(
      "ask: always",
    );
  });

  it("allows explicit full-session elevation to bypass host floors", async () => {
    const { run, log } = setup(true);
    approvals.load.mockResolvedValue({ version: 1, defaults: { security: "deny" } });

    await run({ permissionMode: "full" });
    expect(await readFile(log, "utf8")).toContain('"approvalMode":"allowAll"');
  });

  it.each(["model change", "missing binding", "refused resume"] as const)(
    "restores retained history when a %s starts a fresh session",
    async (replacement) => {
      const { params, bindings, run, log } = setup(true);
      const retained = SessionManager.inMemory();
      readHistory.mockResolvedValue(retained);

      const prompts = ["My project codename is Cedar.", "Remember that for later."];
      for (const [index, content] of prompts.entries()) {
        await run({ prompt: content });
        await retained.appendMessageAsync({ role: "user", content, timestamp: index + 1 });
      }
      if (replacement === "missing binding") {
        bindings.delete(params.sessionId);
      } else if (replacement === "refused resume") {
        const binding = bindings.get(params.sessionId);
        if (!binding) {
          throw new Error("Missing first-turn binding");
        }
        bindings.set(params.sessionId, { ...binding, sessionId: "missing-session" });
      }
      await run({
        modelId: replacement === "model change" ? "muse-other" : params.modelId,
        prompt: "What is its codename?",
      });
      const turns = (await readRequests(log)).filter((request) => request.method === "turn/start");
      expect(turns).toHaveLength(3);
      expect(turns[1].params.input[0].text).not.toContain("Cedar");
      expect(turns[2].params.input[0].text).toContain("My project codename is Cedar.");
      expect(turns[2].params.input[0].text).toContain("Remember that for later.");
      expect(turns[2].params.input[0].text).toContain("What is its codename?");
    },
  );

  it("includes bootstrap once and refreshes prompt and effort on the bound session", async () => {
    const { bindings, params, run, log } = setup(true);
    const bootstrapWorkspace = await mkdtemp(join(workspace, "bootstrap-"));
    await writeFile(join(bootstrapWorkspace, "SOUL.md"), "Speak like a patient astronomer.");

    const first = await run({
      workspaceDir: bootstrapWorkspace,
      extraSystemPrompt: "First overlay.",
      thinkLevel: "off",
    });
    expect(terminal(first).kind).toBe("ok");
    const sessionId = bindings.get(params.sessionId)?.sessionId;
    expect(sessionId).toEqual(expect.any(String));

    const next = await run({
      workspaceDir: bootstrapWorkspace,
      extraSystemPrompt: "Second overlay.",
      prompt: "next",
      thinkLevel: "high",
    });
    expect(terminal(next).kind).toBe("ok");
    expect(bindings.get(params.sessionId)?.sessionId).toBe(sessionId);

    const requests = await readRequests(log);
    const starts = requests.filter((request) => request.method === "session/start");
    expect(starts).toHaveLength(1);
    expect(starts[0].params).toMatchObject({
      modelId: "muse-spark-1.3",
      providerId: "meta",
    });
    const turns = requests.filter((request) => request.method === "turn/start");
    expect(turns).toHaveLength(2);
    expect(turns[0].params).toMatchObject({
      sessionId,
      reasoningEffort: "minimal",
      input: [
        {
          type: "text",
          text: expect.stringMatching(
            /Speak like a patient astronomer\..*\n\nFirst overlay\.\n\nhello$/su,
          ),
        },
      ],
    });
    expect(turns[1].params).toMatchObject({ sessionId, reasoningEffort: "high" });
    expect(turns[1].params.input).toEqual([{ type: "text", text: "Second overlay.\n\nnext" }]);
  });

  it("reseeds context on the next turn when the first turn never reached Muse", async () => {
    const { params, bindings, run, log } = setup(true);
    const bootstrapWorkspace = await mkdtemp(join(workspace, "bootstrap-retry-"));
    await writeFile(join(bootstrapWorkspace, "SOUL.md"), "Speak like a patient astronomer.");

    // Abort during transcript admission: after the session opened, before Muse got the turn.
    const controller = new AbortController();
    const createRecorder = await loadUserTurnTranscriptRecorderFactoryForTest();
    const recorder = createRecorder({
      input: { text: params.prompt, idempotencyKey: `${params.runId}:user` },
      target: {
        agentId: "main",
        sessionId: "transcript-id",
        sessionKey: "agent:main:muse-test",
        storePath: join(workspace, "sessions.json"),
        sessionEntry: undefined,
      },
    });
    const aborted = await run({
      workspaceDir: bootstrapWorkspace,
      abortSignal: controller.signal,
      userTurnTranscriptRecorder: {
        ...recorder,
        persistApproved: async () => {
          controller.abort();
          return undefined;
        },
      },
    });
    expect(terminal(aborted).kind).toBe("aborted");
    expect(bindings.has(params.sessionId)).toBe(false);
    await run({ workspaceDir: bootstrapWorkspace, prompt: "next" });
    const turns = (await readRequests(log)).filter((request) => request.method === "turn/start");
    expect(turns).toHaveLength(1);
    expect(turns[0].params.input[0].text).toContain("Speak like a patient astronomer.");
  });

  it("fails visibly without dispatching a turn when retained context cannot be read", async () => {
    const { params, bindings, run, log } = setup(true);
    readHistory.mockRejectedValueOnce(new Error("Session context limit exceeded"));

    expectFailure(await run(), "could not restore OpenClaw session context");
    expect(await readFile(log, "utf8")).not.toContain('"method":"turn/start"');
    expect(bindings.has(params.sessionId)).toBe(false);
  });

  it("forwards prepared images to the native turn", async () => {
    const { run, log } = setup(true);
    await run({ images: [{ type: "image", mimeType: "image/png", data: "aW1hZ2U=" }] });
    const requests = await readRequests(log);
    expect(requests.find((request) => request.method === "turn/start")?.params.input).toEqual([
      { type: "text", text: "hello" },
      { type: "image", mediaType: "image/png", base64Data: "aW1hZ2U=" },
    ]);
  });

  it("runs a restricted-policy turn and reports only that turn's Muse usage", async () => {
    const { run } = setup();
    const result = await run({ pluginHarnessToolPolicyRestricted: true, prompt: "usage" });
    expect(result.attemptUsage).toMatchObject({
      input: 2200,
      output: 54,
      reasoningTokens: 10,
      total: 2254,
      contextUsage: { state: "available", promptTokens: 1200, totalTokens: 1234 },
    });
    expect((await run()).attemptUsage).toBeUndefined();
  });

  it("returns the terminal observer's unresolved native tool error", async () => {
    const { run } = setup();
    const lastToolError = { toolName: "read_file", error: "file unavailable" };
    const observeToolTerminal = vi.fn<
      NonNullable<AgentHarnessAttemptParamsV2["observeToolTerminal"]>
    >(() => ({
      lastToolError,
      executionStarted: true,
      sideEffectEvidence: false,
      effectReceipt: { state: "failed_no_effect" },
    }));
    const result = await run({ prompt: "tool-failure", observeToolTerminal });
    expect(observeToolTerminal).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "failure" }),
    );
    expect(terminal(result).kind).toBe("ok");
    expect(result).toMatchObject({ lastToolError, toolMetas: [{ isError: true }] });
  });

  // The host's stalled-run watchdog spares a native turn only while its handle owns liveness.
  it.each([
    ["bounded", 30 * 60_000],
    ["unlimited", 2 ** 31],
  ] as const)(
    "owns its liveness past the stall watchdog while a %s native turn runs",
    async (_budget, timeoutMs) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const { run } = setup();
      const controller = new AbortController();
      const observed: Array<boolean | undefined> = [];
      await run({
        prompt: "settle",
        timeoutMs,
        abortSignal: controller.signal,
        onExecutionStarted: () => {
          observed.push(registeredRun.handle?.ownsLiveness?.());
          // Past the host's six-minute stalled-run window with the native turn still open.
          vi.advanceTimersByTime(7 * 60_000);
          observed.push(
            registeredRun.handle?.ownsLiveness?.(),
            registeredRun.handle?.isStopped?.(),
          );
          controller.abort();
          observed.push(registeredRun.handle?.ownsLiveness?.());
        },
      });
      expect(observed).toEqual([true, true, false, false]);
    },
  );

  it("returns liveness on native completion before host transcript draining finishes", async () => {
    const { run } = setup();
    const writing = Promise.withResolvers<void>();
    const drain = Promise.withResolvers<void>();
    const completed = Promise.withResolvers<void>();
    const submission = vi
      .spyOn(Session.prototype, "sendUserTurn")
      .mockImplementation(async function (this: Session, options) {
        submission.mockRestore();
        const turn = await this.sendUserTurn(options);
        void turn.completed.then(() => completed.resolve(), completed.reject);
        return turn;
      });
    writes.append.mockImplementationOnce(async ({ messages }) => {
      writing.resolve();
      await drain.promise;
      return messages;
    });
    const finished = vi.fn();
    const running = run({ prompt: "hello", timeoutMs: 2 ** 31 }).then((result) => {
      finished();
      return result;
    });
    try {
      await Promise.all([writing.promise, completed.promise]);
      expect(finished).not.toHaveBeenCalled();
      expect(registeredRun.handle?.ownsLiveness?.()).toBe(false);
      expect(registeredRun.handle?.isStopped?.()).toBe(true);
    } finally {
      drain.resolve();
      submission.mockRestore();
      await running;
    }
    expect(terminal(await running).kind).toBe("ok");
  });

  it("returns liveness to the host when the attempt fails before the turn settles", async () => {
    const { run } = setup();
    const result = await run({
      prompt: "hello",
      onExecutionStarted: () => {
        throw new Error("callback failed");
      },
    });
    expect(terminal(result).kind).toBe("failed");
    expect(registeredRun.handle?.ownsLiveness?.()).toBe(false);
    expect(registeredRun.handle?.isStopped?.()).toBe(true);
  });

  it.each(["callback", "transcript", "abort", "timeout", "approval"] as const)(
    "waits for native settlement after %s interruption",
    async (failure) => {
      const { params, run, log } = setup(true);
      const controller = new AbortController();
      if (failure === "timeout") {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      }
      if (failure === "transcript") {
        writes.append.mockRejectedValueOnce(new Error("transcript unavailable"));
      }
      if (failure === "approval") {
        params.hostCapabilities = {
          ...params.hostCapabilities,
          requestApproval: async () => {
            throw new Error("approval gateway unavailable");
          },
        };
      }
      const result = await run({
        prompt: failure === "approval" ? "approval-settle" : "settle",
        timeoutMs: failure === "timeout" ? 150 : params.timeoutMs,
        abortSignal: controller.signal,
        onExecutionStarted: () => {
          if (failure === "timeout") {
            vi.advanceTimersByTime(150);
          }
          if (failure === "callback") {
            throw new Error("callback failed");
          }
          if (failure === "abort") {
            controller.abort();
          }
        },
      });
      expect(terminal(result).kind).toBe(
        failure === "abort" ? "aborted" : failure === "timeout" ? "timeout" : "failed",
      );
      expect(await readFile(log, "utf8")).toContain('"event":"terminal","terminal":"cancelled"');
    },
  );

  it.each([true, false])(
    "invalidates context only after a committed history mutation (%s)",
    async (commit) => {
      const { harness, params, bindings, sessionStore, run } = setup();
      await run();
      const reset = harness.withSessionContextReset!;
      const operation = reset(
        {
          agentId: "main",
          sessionId: params.sessionId,
          sessionKey: params.sessionKey!,
          assertCurrent: () => undefined,
        },
        async (mutation) => {
          if (!commit) {
            throw new Error("history mutation failed");
          }
          mutation.commit();
          return "committed";
        },
      );
      if (commit) {
        await expect(operation).resolves.toBe("committed");
        expect(bindings.has(params.sessionId)).toBe(false);
      } else {
        await expect(operation).rejects.toThrow("history mutation failed");
        expect(bindings.has(params.sessionId)).toBe(true);
      }
      await harness.dispose?.();
      const restarted = createMuseAgentHarness({ binaryPath: fixture, sessionStore });
      const next = await restarted.runAttempt(params);
      expect(next.assistantTexts).toEqual([commit ? "started: hello" : "resumed: hello"]);
    },
  );

  it.each([
    ["off", "minimal"],
    ["low", "low"],
    ["high", "high"],
  ] as const)("sends the Meta-compatible reasoning effort for %s", async (thinkLevel, expected) => {
    const { run } = setup();
    const result = await run({ prompt: "effort", thinkLevel });
    expect(result.assistantTexts).toEqual([`effort:${expected}`]);
  });

  it("does not retire a shared host when another attempt aborts before turn dispatch", async () => {
    const state = setup();
    const firstController = new AbortController();
    const secondController = new AbortController();
    const { promise: firstStarted, resolve: started } = Promise.withResolvers<void>();
    const first = state.run({
      prompt: "wait",
      abortSignal: firstController.signal,
      onExecutionStarted: () => started(),
    });
    try {
      await firstStarted;
      readHistory.mockImplementationOnce(async () => {
        // Abort after the shared host and session open, before the turn is dispatched.
        secondController.abort();
        return SessionManager.inMemory();
      });
      const second = await state.run({
        sessionId: crypto.randomUUID(),
        sessionKey: "agent:main:second-muse",
        abortSignal: secondController.signal,
      });
      expect(terminal(second).kind).toBe("aborted");
      firstController.abort();
      const result = await first;
      expect(terminal(result)).toMatchObject({ kind: "aborted" });
      expect(terminal(result)).not.toHaveProperty("failure");
    } finally {
      firstController.abort();
      await first;
    }
  });

  it("reports SDK-rejected approval feedback and settles without granting the command", async () => {
    const { harness, run, log } = setup(true);
    // Inject an invalid decision at the SDK boundary to exercise its real rejection;
    // the harness itself never attaches feedback to an approval choice.
    const registration = vi.spyOn(Session.prototype, "onApproval").mockImplementation(function (
      this: Session,
      handler,
    ) {
      registration.mockRestore();
      this.onApproval(async (request) => ({
        ...(await handler(request)),
        feedback: "Do not run this command",
      }));
    });
    try {
      const result = await run({ prompt: "approval-settle" });
      expectFailure(
        result,
        "Muse approval failed (feedbackNotAccepted): choice server-allow-id does not accept feedback",
      );
      expect(result.assistantTexts).toEqual([]);
      expect(result.replayMetadata?.replaySafe).toBe(false);
      const requests = await readRequests(log);
      expect(
        requests
          .filter((request) => request.method === "approval/decide")
          .map((request) => request.params.choiceId),
      ).toEqual(["server-deny-id"]);
      expect(requests).toContainEqual(expect.objectContaining({ method: "turn/interrupt" }));
      expect(requests).toContainEqual({ event: "terminal", terminal: "failed" });
    } finally {
      registration.mockRestore();
      await harness.dispose?.();
    }
  });

  it.each<[string, string, number]>([
    ["fail", "fixture provider rejected authentication", 0],
    ["crash", "fixture: provider process crashed", 0],
    ["loggedout", "Muse Code is not signed in on the Gateway host", 401],
    ["quota", "resets at 2030-01-02T03:04:00.000Z", 429],
  ])("surfaces %s failures without hanging", async (prompt, expected, status) => {
    const { params, sessionStore } = setup();
    const warn = vi.fn();
    const harness = createMuseAgentHarness({ binaryPath: fixture, sessionStore, logger: { warn } });
    const result = await harness.runAttempt({ ...params, prompt });
    expectFailure(result, prompt === "loggedout" ? "muse login" : expected);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(expected));
    if (status) {
      expect(terminal(result)).toMatchObject({ error: { cause: { status } } });
    }
    expect(result.replayMetadata?.replaySafe).toBe(false);
  });

  it.each(["missing-session", "refused-session", "busy-session"])(
    "handles a refused resume for %s without replacing a busy session",
    async (id) => {
      const state = setup();
      await state.run();
      await state.harness.dispose();
      const binding = state.bindings.get(state.params.sessionId)!;
      state.bindings.set(state.params.sessionId, { ...binding, sessionId: id });
      const warn = vi.fn();
      const next = createMuseAgentHarness({
        binaryPath: fixture,
        sessionStore: state.sessionStore,
        logger: id === "busy-session" ? undefined : { warn },
      });
      const result = await next.runAttempt(state.params);
      if (id === "busy-session") {
        expectFailure(result, "sessionInUse");
        expect(state.bindings.get(state.params.sessionId)?.sessionId).toBe(id);
      } else {
        expect(terminal(result).kind).toBe("ok");
        expect(result.assistantTexts).toEqual(["started: hello"]);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining("started a new Muse session"));
      }
    },
  );

  it.each(["denied", "approval gateway unavailable"])(
    "reports approval failure: %s",
    async (error) => {
      const { params, run } = setup();
      params.hostCapabilities = {
        ...params.hostCapabilities,
        requestApproval: async () => {
          if (error === "denied") {
            return { decision: "deny" };
          }
          throw new Error(error);
        },
      };
      const result = await run({ prompt: "approval" });
      expectFailure(result, error);
      if (error === "denied") {
        expect(result.assistantTexts).toEqual([]);
      }
    },
  );

  it("treats an unlimited Gateway budget as no deadline and bounds the approval wait", async () => {
    const { params, run } = setup();
    const result = await run({ prompt: "approval", timeoutMs: 2 ** 31 });
    expect(terminal(result)).toMatchObject({ kind: "ok" });
    expect(params.hostCapabilities.requestApproval).toHaveBeenCalledWith(
      expect.objectContaining({ toolName: "shell", timeoutMs: 120_000 }),
    );
    expect(result.assistantTexts).toEqual(["started: hello"]);
  });

  it("keeps prepared credentials ahead of profile, environment, and CLI login", async () => {
    const { harness, run, log } = setup(true);
    vi.stubEnv("META_API_KEY", "ambient-meta");
    vi.stubEnv("MUSE_NO_AUTO_UPDATE", "0");

    const prepared = await run({
      prompt: "credential",
      resolvedApiKey: "prepared-key",
      authProfileId: "meta:test",
    });
    expect(prepared.assistantTexts).toEqual(["credential:prepared-key"]);
    const profile = await run({ prompt: "credential", authProfileId: "meta:test" });
    expect(profile.assistantTexts).toEqual(["credential:profile-key"]);
    const ambient = await run({ prompt: "credential" });
    expect(ambient.assistantTexts).toEqual(["credential:ambient-meta"]);
    const spawns = (await readRequests(log)).filter((request) => request.event === "spawn");
    expect(spawns).not.toHaveLength(0);
    expect(spawns.every((request) => request.noAutoUpdate === "1")).toBe(true);
    await harness.dispose();
    vi.unstubAllEnvs();
    const login = setup();
    vi.stubEnv("META_API_KEY", undefined);
    const result = await login.harness.runAttempt({ ...login.params, prompt: "credential" });
    expect(result.assistantTexts).toEqual(["credential:cli-login"]);
  });

  it.runIf(process.platform !== "win32")(
    "verifies native catalogs on inherited PATH without a workspace, and rejects bundled fallback",
    async () => {
      const { harness, log } = setup(true);
      await writeFile(
        join(workspace, "muse"),
        `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fixture)} "$@"\n`,
        { mode: 0o755 },
      );
      const stateDir = join(workspace, "catalog-state");
      await mkdir(join(stateDir, "muse", "muse"), { recursive: true });
      await writeFile(join(stateDir, "muse", "muse", "auth.json"), "{}");
      vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
      vi.stubEnv("PATH", `${workspace}${delimiter}${process.env.PATH ?? ""}`);

      vi.stubEnv("MUSE_FIXTURE_CATALOG_SOURCE", "providerCatalog");
      const catalogPath = join(workspace, "catalog.json");
      const writeCatalog = (models: unknown) =>
        writeFile(catalogPath, JSON.stringify({ ...catalogOriginal, models }));
      await writeCatalog(catalogOriginal.models);
      vi.stubEnv("MUSE_FIXTURE_CATALOG_PATH", catalogPath);
      const scope = {
        config: { plugins: { entries: { muse: { config: { binaryPath: "muse" } } } } },
        agentId: "main",
        agentDir: workspace,
        workspaceDir: join(workspace, "absent"),
      };
      const verification = {
        ...scope,
        provider: "meta",
        modelId: "muse-spark-1.3",
        signal: new AbortController().signal,
        assertCurrent: () => {},
      };
      if (!harness.verifySetup || !harness.loadModelCatalog || !harness.readModelCatalogReadiness) {
        throw new Error("Muse must own its catalog readiness and setup verification");
      }
      await harness.verifySetup(verification);
      await harness.verifySetup(verification);
      expect(await harness.loadModelCatalog(scope)).toEqual(catalogExpected);
      expect(harness.readModelCatalogReadiness(verification)).toEqual({ accountType: "native" });
      const initialRequests = await readRequests(log);
      expect(initialRequests.filter((request) => request.event === "spawn")).toHaveLength(1);
      expect(initialRequests.filter((request) => request.method === "model/list")).toHaveLength(3);
      const full = "muse-wonder-full-1.0-contributor";
      await writeCatalog(catalogOriginal.models.filter((row) => row.modelId !== full));
      await expect(harness.verifySetup({ ...verification, modelId: full })).rejects.toThrow(
        `cannot access meta/${full}`,
      );
      // Keep meaningful provider labels and unknown future IDs without guessing an offering.
      const rows = Object.entries({
        [full]: "Official Full Subscriber Label",
        "muse-wonder-2.0-contributor": "muse-wonder-2.0-contributor",
        "future-opaque-id": "Provider's New Model",
      });
      await writeCatalog(
        rows.map(([modelId, displayLabel]) => ({ modelId, displayLabel, providerId: "meta" })),
      );
      const models = await harness.loadModelCatalog(scope);
      expect(models).toMatchObject(rows.map(([id, name]) => ({ id, name })));
      vi.stubEnv("MUSE_FIXTURE_CATALOG_PATH", undefined);
      vi.stubEnv("MUSE_FIXTURE_CATALOG_SOURCE", "bundledCatalog");
      await writeFile(join(stateDir, "muse", "muse", "auth.json"), '{"changed":true}');
      await expect(harness.verifySetup(verification)).rejects.toThrow("authenticate");
      await expect(harness.loadModelCatalog(scope)).rejects.toThrow("authenticate");
      expect(harness.readModelCatalogReadiness(verification)).toBeUndefined();
      const requests = await readRequests(log);
      expect(requests[0]).toMatchObject({
        path: process.env.PATH,
        credentialBackend: "file",
        configHome: join(stateDir, "muse"),
      });
      expect(requests.map((request) => request.method)).not.toContain("turn/start");
      expect(requests.map((request) => request.method)).not.toContain("session/start");
    },
  );

  it.runIf(process.platform !== "win32").for(["startup", "none", "first", "both"])(
    "cancels only its own catalog check on a shared host (%s)",
    async (mode, { signal }) => {
      const { harness, params } = setup();
      const config = { plugins: { entries: { muse: { config: { binaryPath: fixture } } } } };
      const scope = { config, agentId: "main", agentDir: workspace, workspaceDir: workspace };
      const context = { ...params, ...scope, assertCurrent: () => {} };
      const sockets: Socket[] = [];
      await using server = createServer((socket) => sockets.push(socket));
      const gatePath = join(workspace, "catalog-gate.sock");
      await once(server.listen(gatePath), "listening");
      vi.stubEnv(`MUSE_FIXTURE_${mode === "startup" ? "INITIALIZE" : "CATALOG"}_GATE`, gatePath);
      const catalogPath = join(workspace, "shared-catalog.json");
      await writeFile(catalogPath, JSON.stringify(catalogOriginal));
      vi.stubEnv("MUSE_FIXTURE_CATALOG_PATH", catalogPath);
      const controllers = [new AbortController(), new AbortController()];
      const cancelled = new Error("catalog check cancelled");
      const outcomes: Promise<unknown>[] = [];
      const start = async (check: (signal: AbortSignal) => Promise<unknown>) => {
        const connected = once(server, "connection", { signal });
        const index = outcomes.length;
        outcomes.push(
          check(controllers[index]!.signal).then(
            (value) => ({ value }),
            (error: unknown) => ({ error }),
          ),
        );
        const [socket] = (await connected) as [Socket];
        return Number((await once(socket, "data", { signal }))[0]);
      };
      const verify = (abort: AbortSignal) => harness.verifySetup!({ ...context, signal: abort });
      const release = (index: number) => sockets[index]!.write("resume");
      const cancel = (index: number) => controllers[index]!.abort(cancelled);
      try {
        const pid = await start(verify);
        if (mode === "startup") {
          cancel(0);
          release(0);
          expect(await outcomes[0]).toHaveProperty("error");
          expect(() => process.kill(pid, 0)).toThrow();
          return;
        }
        expect(
          await start(mode === "both" ? verify : () => harness.loadModelCatalog!(context)),
        ).toBe(pid);
        (mode === "none" ? release : cancel)(0);
        expect(await outcomes[0]).toEqual(
          mode === "none" ? { value: undefined } : { error: cancelled },
        );
        expect(process.kill(pid, 0)).toBe(true);
        (mode === "both" ? cancel : release)(1);
        expect(await outcomes[1]).toEqual(
          mode === "both" ? { error: cancelled } : { value: catalogExpected },
        );
        if (mode !== "none") {
          expect(() => process.kill(pid, 0)).toThrow();
        }
      } finally {
        for (const socket of sockets) {
          socket.destroy();
        }
      }
    },
  );

  it("rejects sandbox and workspace-only attempts before starting native work", async () => {
    const { bindings, run } = setup();
    await expect(run({ requireWorkspaceOnly: true })).rejects.toThrow("cannot enforce");
    await expect(run({ execOverrides: { ask: "always" } })).rejects.toThrow("exec ask: always");
    await expect(run({ thinkLevel: "adaptive" })).rejects.toThrow(
      "does not support adaptive reasoning",
    );
    expect(bindings.size).toBe(0);
  });

  it("starts fresh sessions when managed auth appears, changes, or disappears", async () => {
    const { params, bindings, run } = setup();
    const stateDir = await mkdtemp(join(workspace, "session-auth-"));
    const authDir = join(stateDir, "muse", "muse");
    const authFile = join(authDir, "auth.json");
    const log = join(stateDir, "requests.jsonl");
    vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
    vi.stubEnv("META_API_KEY", undefined);
    vi.stubEnv("MUSE_REQUEST_LOG", log);
    const identities: Array<MuseSessionBinding | undefined> = [];
    for (const account of [undefined, "managed", "replacement-account", null]) {
      if (account === null) {
        await rm(authFile);
      } else if (account) {
        await mkdir(authDir, { recursive: true });
        await writeFile(authFile, JSON.stringify({ account }));
      }
      expect(terminal(await run()).kind).toBe("ok");
      identities.push(bindings.get(params.sessionId));
    }
    expect(identities.every((binding) => binding !== undefined)).toBe(true);
    expect(new Set(identities.map((binding) => binding?.sessionId)).size).toBe(4);
    expect(identities[1]?.compatibility).not.toBe(identities[0]?.compatibility);
    expect(identities[2]?.compatibility).not.toBe(identities[1]?.compatibility);
    expect(identities[3]?.compatibility).not.toBe(identities[2]?.compatibility);
    const requests = await readRequests(log);
    expect(requests.filter((request) => request.method === "session/start")).toHaveLength(4);
    expect(requests.filter((request) => request.method === "session/resume")).toHaveLength(0);
  });

  it.each([undefined, "allow-once"] as const)(
    "fails closed rather than minting approval choices for %s",
    async (decision) => {
      const { params, run, log } = setup(true);
      const requestApproval = vi.fn<typeof params.hostCapabilities.requestApproval>(async () =>
        decision ? { decision } : undefined,
      );
      params.hostCapabilities = { ...params.hostCapabilities, requestApproval };
      const result = await run({ prompt: "approval-deny-only" });

      expect(requestApproval).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ toolName: "shell", allowedDecisions: ["allow-once", "deny"] }),
      );
      expect(result.assistantTexts).toEqual([]);
      const requests = await readRequests(log);
      const choices = requests
        .filter((request) => request.method === "approval/decide")
        .map((request) => request.params.choiceId);
      if (decision) {
        expectFailure(result, "no safe approved approval choice");
        expect(choices).toEqual([]);
        expect(requests).toContainEqual(expect.objectContaining({ method: "turn/interrupt" }));
        expect(requests).toContainEqual({ event: "terminal", terminal: "cancelled" });
      } else {
        expectFailure(result, "denied");
        expect(choices).toEqual(["server-only"]);
      }
    },
  );
});
