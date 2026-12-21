import { AsyncLocalStorage } from "node:async_hooks";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAgentHarnessAssistantMessage } from "openclaw/plugin-sdk/agent-harness-attempt-runtime";
import * as AgentHarnessRuntime from "openclaw/plugin-sdk/agent-harness-runtime";
import type {
  AgentHarnessAttemptParamsV2,
  AgentHarnessAttemptResult,
  AnyAgentTool,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { AuthStorage, ModelRegistry, SessionManager } from "openclaw/plugin-sdk/agent-sessions";
import type * as ExecApprovalsRuntime from "openclaw/plugin-sdk/exec-approvals-runtime";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "openclaw/plugin-sdk/hook-runtime";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import {
  createMockPluginRegistry,
  loadUserTurnTranscriptRecorderFactoryForTest,
  runInHarnessToolAuthorityForTest,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { isPidDefinitelyDead } from "openclaw/plugin-sdk/process-runtime";
import type * as TranscriptRuntime from "openclaw/plugin-sdk/session-transcript-runtime";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createVibeAgentHarness as createHarnessImpl, type VibeSessionBinding } from "./harness.js";
import plugin from "./index.js";

const writes = vi.hoisted(() => ({
  yield: vi.fn(async () => undefined),
  append: vi.fn(async (params: { messages: unknown[] }) => params.messages),
  publish: vi.fn(async () => undefined),
}));
vi.mock("openclaw/plugin-sdk/session-transcript-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof TranscriptRuntime>()),
  appendSessionTranscriptMessagesByIdentity: writes.append,
  appendSessionYieldContext: writes.yield,
  publishSessionTranscriptUpdateByIdentity: writes.publish,
}));
const approvals = vi.hoisted(() => ({
  load: vi.fn<typeof ExecApprovalsRuntime.loadExecApprovalsReadOnlyAsync>(),
}));
vi.mock("openclaw/plugin-sdk/exec-approvals-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof ExecApprovalsRuntime>()),
  loadExecApprovalsReadOnlyAsync: approvals.load,
}));

const fixture = fileURLToPath(
  new URL("./src/test-support/fake-vibe-app-server.mjs", import.meta.url),
);
let workspace: string;
beforeAll(async () => {
  workspace = await mkdtemp(join(tmpdir(), "vibe-harness-test-"));
});
afterAll(() => rm(workspace, { recursive: true, force: true }));
beforeEach(() => {
  approvals.load.mockResolvedValue({ version: 1, agents: {} });
  vi.spyOn(SessionManager, "openModelContextAsync").mockResolvedValue(SessionManager.inMemory());
  vi.stubEnv("OPENCLAW_STATE_DIR", join(workspace, "state"));
});
const harnesses = new Set<ReturnType<typeof createHarnessImpl>>();
afterEach(async () => {
  await Promise.all([...harnesses].map(async (harness) => await harness.dispose?.()));
  harnesses.clear();
  resetGlobalHookRunner();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  writes.append.mockClear();
  writes.yield.mockClear();
});

function lookupTool(
  execute = vi.fn(async (_id: string, args: unknown) => ({
    content: [{ type: "text" as const, text: `found ${JSON.stringify(args)}` }],
    details: {},
  })),
) {
  const tool = {
    name: "lookup",
    label: "Lookup",
    description: "Looks something up.",
    parameters: {
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query"],
      additionalProperties: false,
    },
    execute,
  } as unknown as AnyAgentTool;
  return { tool, execute };
}

function chat(name: string) {
  const sessionId = crypto.randomUUID();
  const sessionKey = "agent:main:" + name;
  return {
    sessionId,
    sessionKey,
    sessionFile: join(workspace, sessionId + ".jsonl"),
    sessionTarget: { sessionKey, sessionId, storePath: join(workspace, "sessions.json") },
  };
}

function setup(
  options: {
    idleReleaseMs?: number;
    interruptGraceMs?: number;
    tools?: AnyAgentTool[];
    nativeTools?: boolean;
  } = {},
) {
  const log = join(workspace, `${crypto.randomUUID()}.jsonl`);
  vi.stubEnv("VIBE_FAKE_LOG", log);
  const bindings = new Map<string, VibeSessionBinding>();
  const warn = vi.fn();
  const harness = createHarnessImpl({
    logger: { warn },
    binaryPath: fixture,
    nativeTools: options.nativeTools,
    idleReleaseMs: options.idleReleaseMs,
    interruptGraceMs: options.interruptGraceMs,
    sessionStore: {
      lookup: async (key) => bindings.get(key),
      register: async (key, value) => void bindings.set(key, value),
      delete: async (key) => bindings.delete(key),
    },
  });
  harnesses.add(harness);
  const requestApproval = vi.fn<AgentHarnessAttemptParamsV2["hostCapabilities"]["requestApproval"]>(
    async () => ({ decision: "allow-once" as const }),
  );
  const events: Array<{ stream: string; data: Record<string, unknown> }> = [];
  const authStorage = AuthStorage.inMemory();
  const sessionId = crypto.randomUUID();
  const params: AgentHarnessAttemptParamsV2 = {
    runId: crypto.randomUUID(),
    sessionId,
    sessionKey: "agent:main:vibe-test",
    agentId: "main",
    workspaceDir: workspace,
    agentDir: workspace,
    provider: "mistral",
    modelId: "mistral-large-4-0",
    model: {
      id: "mistral-large-4-0",
      name: "Mistral Large 4",
      provider: "mistral",
      api: "openai-completions",
      baseUrl: "https://api.mistral.ai/v1",
      reasoning: true,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128_000,
      maxTokens: 8192,
    },
    authStorage,
    modelRegistry: ModelRegistry.inMemory(authStorage),
    thinkLevel: "medium",
    sessionFile: join(workspace, "session.jsonl"),
    timeoutMs: 10_000,
    prompt: "hello",
    sessionTarget: {
      sessionId: "transcript-id",
      sessionKey: "agent:main:vibe-test",
      storePath: join(workspace, "sessions.json"),
    },
    authProfileStore: { version: 1, profiles: {} },
    onAgentEvent: async (event) => void events.push(event),
    hostCapabilities: {
      kind: "agent-harness-host-capability",
      version: 1,
      assertActive: () => undefined,
      bindToolSurface: (tools) => tools,
      createToolSurfaceAsync: async () => options.tools ?? [],
      runBeforeToolCall: async (request) => ({ blocked: false, params: request.params }),
      requestApproval,
      waitForApproval: vi.fn(async () => undefined),
    },
  };
  const run = (overrides: Partial<AgentHarnessAttemptParamsV2> = {}) =>
    runInHarnessToolAuthorityForTest(
      { ...params, runId: crypto.randomUUID(), ...overrides },
      "vibe",
      (admitted) => harness.runAttempt(admitted),
    );
  const requests = async () =>
    (await readFile(log, "utf8"))
      .trim()
      .split("\n")
      .map(
        (line) =>
          JSON.parse(line) as { pid: number; method: string; params: Record<string, unknown> },
      );
  return { harness, params, run, requests, events, bindings, requestApproval, warn };
}

async function correctionRecorder(text: string) {
  const create = await loadUserTurnTranscriptRecorderFactoryForTest();
  const recorder = create({ input: { text }, target: () => undefined });
  const persistApproved = vi.spyOn(recorder, "persistApproved").mockResolvedValue(undefined);
  vi.spyOn(recorder, "hasPersisted").mockImplementation(
    () => persistApproved.mock.calls.length > 0,
  );
  return { recorder, persistApproved };
}

function terminal(result: AgentHarnessAttemptResult) {
  if (!("terminal" in result)) {
    throw new Error("Vibe must return a canonical attempt terminal.");
  }
  return result.terminal;
}

describe("Vibe app-server harness", () => {
  it("streams a side answer during an active turn without adding it to the transcript", async () => {
    const { run, harness, params, requests } = setup();
    const retained = SessionManager.inMemory();
    await retained.appendMessageAsync({ role: "user", content: "How many?", timestamp: 1 });
    await retained.appendMessageAsync({
      role: "toolResult",
      toolName: "lookup",
      toolCallId: "lookup-1",
      content: [{ type: "text", text: "private-subject" }],
      isError: false,
      timestamp: 2,
    });
    await retained.appendMessageAsync(
      createAgentHarnessAssistantMessage(
        { api: params.model.api, provider: params.provider, modelId: params.modelId },
        "Three",
        { aborted: false },
      ),
    );
    vi.mocked(SessionManager.openModelContextAsync).mockResolvedValue(retained);
    const started = Promise.withResolvers<void>();
    const controller = new AbortController();
    const pending = run({
      prompt: "hang",
      onExecutionStarted: () => started.resolve(),
      abortSignal: controller.signal,
    });
    await started.promise;
    const onPartialReply = vi.fn();
    const side = {
      cfg: {},
      agentDir: workspace,
      workspaceDir: workspace,
      sessionId: params.sessionId,
      sessionFile: params.sessionFile,
      storePath: params.sessionTarget?.storePath,
      sessionKey: params.sessionKey,
      agentId: "main",
      sessionEntry: { sessionId: params.sessionId, updatedAt: 1 },
      hostCapabilities: params.hostCapabilities,
      model: params.modelId,
      provider: params.provider,
      isNewSession: false,
      resolvedReasoningLevel: "off" as const,
      preparedRuntimeAuth: {
        authStorage: params.authStorage,
        authProfileStore: params.authProfileStore,
        modelRegistry: params.modelRegistry,
        plan: { providerForAuth: "mistral", authProfileProviderForAuth: "mistral" },
      },
      opts: { onPartialReply },
      question: "What about the second one?",
    };
    try {
      await expect(harness.runSideQuestion?.(side)).resolves.toEqual({ text: "Second item" });
      expect(onPartialReply).toHaveBeenCalledWith({ text: "Second", replace: true });
      expect(writes.append).not.toHaveBeenCalled();
      await expect(harness.runSideQuestion?.({ ...side, sessionId: "different" })).rejects.toThrow(
        "before asking",
      );
      const calls = await requests();
      const turns = calls.filter((r) => r.method === "turn/start");
      expect(turns).toHaveLength(1);
      expect(JSON.stringify(turns[0]?.params.message)).toContain("Three");
      expect(JSON.stringify(calls)).not.toContain("private-subject");
      expect(calls.find((r) => r.method === "session/sideQuestion")?.params.previous).toEqual([
        { question: "How many?", answer: "Three" },
      ]);
      expect(calls.findLast((r) => r.method === "session/start")?.params.kind).toBe("ephemeral");
    } finally {
      controller.abort();
      await pending;
    }
  });

  it("explains how to attach an image rather than returning its bytes as text", async () => {
    const { tool } = lookupTool();
    const { run, params } = setup({
      tools: [
        {
          ...tool,
          execute: async () => ({
            content: [{ type: "image", mimeType: "image/png", data: "cGl4ZWxz" }],
            details: {},
          }),
        },
      ],
    });
    const result = await run({
      model: { ...params.model, input: ["text", "image"] },
      prompt: "call-tool",
    });
    expect(result.assistantTexts.join("")).toContain("attach the image");
    expect(result.assistantTexts.join("")).not.toContain("cGl4ZWxz");
  });

  it("interrupts only an accepted yield and preserves the wake context", async () => {
    const { run, params, requests } = setup();
    const { tool } = lookupTool();
    let pending = false;
    const hostCapabilities = { ...params.hostCapabilities };
    hostCapabilities.createToolSurfaceAsync = async (options) => [
      {
        ...tool,
        name: "sessions_yield",
        execute: async () => {
          if (pending) {
            await options.onYield?.("wait for a child", "Checking");
          }
          return {
            content: [{ type: "text", text: pending ? "yielded" : "nothing pending" }],
            details: {},
          };
        },
      },
    ];
    const turn = { prompt: "call-tool-yield", hostCapabilities };
    const denied = await run(turn);
    expect(denied.assistantTexts).toEqual(["tool said nothing pending"]);
    expect(denied.yieldDetected).toBe(false);
    pending = true;
    const accepted = await run(turn);
    expect(terminal(accepted).kind).toBe("ok");
    expect(accepted.yieldDetected).toBe(true);
    expect(accepted.yieldAcknowledgment).toBe("Checking");
    expect(accepted.assistantTexts).toEqual([]);
    expect(writes.yield).toHaveBeenCalledWith(
      expect.objectContaining({ message: "wait for a child" }),
    );
    expect((await requests()).filter((r) => r.method === "turn/interrupt")).toHaveLength(1);
  });

  it("keeps the native transcript when switching models and uses a session-only pick", async () => {
    const { run, requests, params } = setup();
    expect(terminal(await run()).kind).toBe("ok");
    expect(
      terminal(
        await run({
          modelId: "mistral-5-0-nano",
          model: { ...params.model, id: "mistral-5-0-nano" },
          thinkLevel: undefined,
        }),
      ).kind,
    ).toBe("ok");
    expect(terminal(await run()).kind).toBe("ok");
    const calls = await requests();
    expect(calls.filter((r) => r.method === "session/start")).toHaveLength(1);
    expect(calls.filter((r) => r.method === "config/model/write").map((r) => r.params)).toEqual([
      expect.objectContaining({ modelAlias: "mistral-5-0-nano", sessionOnly: true }),
      expect.objectContaining({ modelAlias: params.modelId, sessionOnly: true }),
    ]);
  });

  it("supplies local dates and the current eligible skills only when available", async () => {
    const { run, requests } = setup({ tools: [{ ...lookupTool().tool, name: "skills_read" }] });
    const config = { agents: { defaults: { userTimezone: "Pacific/Chatham" } } };
    const skillsSnapshot = { prompt: "probe-catalog", skills: [{ name: "probe" }] };
    await run({ config, skillsSnapshot });
    await run({ config, skillsSnapshot });
    await run({ config, disableTools: true, skillsSnapshot });
    const inputs = (await requests())
      .filter((r) => r.method === "turn/start")
      .map((r) => JSON.stringify(r.params.message));
    expect(inputs).toHaveLength(3);
    for (const input of inputs) {
      expect(input).toContain("Pacific/Chatham");
      expect(input).toMatch(/Current date: \d{4}-\d{2}-\d{2}/);
    }
    expect(inputs[0]).toContain("probe-catalog");
    expect(inputs[1]).not.toContain("probe-catalog");
    expect(inputs[2]).not.toContain("probe-catalog");
  });

  it.each([undefined, false, true])(
    "registers host-only execution only on opt-in (nativeTools: %s)",
    (nativeTools) => {
      const registerAgentHarness = vi.fn();
      plugin.register(
        createTestPluginApi({
          id: "vibe",
          registrationMode: "full",
          pluginConfig: nativeTools === undefined ? {} : { nativeTools },
          registerAgentHarness,
        }),
      );
      expect(registerAgentHarness).toHaveBeenCalledOnce();
      const [harness] = registerAgentHarness.mock.calls[0];
      expect(harness.executionEnvironment).toBe(nativeTools ? "host-only" : undefined);
      expect(harness.conversationToolPolicySupport).toBe(nativeTools ? undefined : "exact");
    },
  );

  it("keeps native tools off across restart without asking for native consent", async () => {
    const { run, requests, requestApproval } = setup({ idleReleaseMs: 20 });
    const first = await run({ prompt: "needs-approval", permissionMode: "full" });
    expect(first.assistantTexts).toEqual(["approval deny"]);
    await vi.waitFor(async () =>
      expect((await requests()).some((r) => r.method === "process/end")).toBe(true),
    );
    const next = await run({ prompt: "needs-approval", permissionMode: "full" });
    expect(next.assistantTexts).toEqual(["approval deny"]);
    expect(requestApproval).not.toHaveBeenCalled();
    const opens = (await requests()).filter((r) =>
      ["session/start", "session/resume"].includes(r.method),
    );
    expect(opens.map((r) => r.method)).toEqual(["session/start", "session/resume"]);
    for (const { params } of opens) {
      expect(params.agentConfig).toMatchObject({
        approvalPolicy: "ask",
        enabledTools: ["openclaw.*"],
        cwd: expect.stringContaining(join("vibe", "cwd")),
      });
    }
  });

  it("refreshes configured MCP tools on resume and rejects a disabled server's stale call", async ({
    codexAttemptRuntime,
    onTestFinished,
  }) => {
    if (!codexAttemptRuntime) {
      throw new Error("Missing session MCP runtime");
    }
    await codexAttemptRuntime.start();
    onTestFinished(() => codexAttemptRuntime.stop());
    const { run, requests, requestApproval } = setup({ tools: [lookupTool().tool] });
    const server = fileURLToPath(new URL("./src/test-support/mail.mjs", import.meta.url));
    const config = { mcp: { servers: { mail: { command: process.execPath, args: [server] } } } };
    const turn = { config, prompt: "call-tool-mcp", timeoutMs: 30000 };
    const first = await run(turn);
    expect(terminal(first).kind).toBe("ok");
    expect(first.assistantTexts).toEqual(["tool said mail: penguins"]);
    const disabled = await run({ ...turn, toolOverrides: { mcpServers: { mail: false } } });
    expect(disabled.assistantTexts).toEqual([
      expect.stringContaining("not available for this turn: mail__search_email"),
    ]);
    expect((await run(turn)).assistantTexts).toEqual(first.assistantTexts);
    expect(requestApproval).not.toHaveBeenCalled();
    const definitions = (await requests()).filter((r) => r.method === "initialize");
    expect(definitions.map((r) => r.params.capabilities)).toMatchObject([
      { clientToolDefinitions: [{ name: "lookup" }, { name: "mail__search_email" }] },
      { clientToolDefinitions: [{ name: "lookup" }] },
      { clientToolDefinitions: [{ name: "lookup" }, { name: "mail__search_email" }] },
    ]);
    const restricted = await run({ ...turn, toolsAllow: ["lookup"] });
    expect(restricted.assistantTexts).toEqual(disabled.assistantTexts);
    requestApproval.mockResolvedValueOnce({ decision: "deny" as const });
    const mail = {
      ...config.mcp.servers.mail,
      codex: { defaultToolsApprovalMode: "prompt" as const },
    };
    const denied = await run({ ...turn, config: { mcp: { servers: { mail } } } });
    expect(requestApproval).toHaveBeenCalledWith(
      expect.objectContaining({
        mcpTool: { server: "mail", tool: "search_email" },
      }),
    );
    expect(denied.assistantTexts).toEqual([expect.stringContaining("not approved")]);
  });

  it.each([false, true])("routes search once per turn (nativeTools: %s)", async (nativeTools) => {
    const { run, requests } = setup({
      nativeTools,
      tools: [lookupTool().tool, { ...lookupTool().tool, name: "web_search" }],
    });
    const policy = { allowed: true, persistentAllowed: true };
    await run({ preparedWebSearchPolicy: policy });
    await run({
      preparedWebSearchPolicy: policy,
      config: { tools: { web: { search: { provider: "firecrawl" } } } },
    });
    await run({
      preparedWebSearchPolicy: policy,
      config: { tools: { web: { search: { enabled: false } } } },
    });
    const frames = await requests();
    const opens = frames.filter((r) => ["session/start", "session/resume"].includes(r.method));
    expect(opens.map((r) => r.method)).toEqual([
      "session/start",
      "session/resume",
      "session/resume",
    ]);
    expect(opens.map((r) => r.params.agentConfig)).toMatchObject([
      nativeTools ? {} : { enabledTools: ["openclaw.*", "web_search"] },
      ...Array(2).fill(
        nativeTools ? { disabledTools: ["web_search"] } : { enabledTools: ["openclaw.*"] },
      ),
    ]);
    expect(
      frames.filter((r) => r.method === "initialize").map((r) => r.params.capabilities),
    ).toMatchObject([
      { clientToolDefinitions: [{ name: "lookup" }] },
      { clientToolDefinitions: [{ name: "lookup" }, { name: "web_search" }] },
      { clientToolDefinitions: [{ name: "lookup" }] },
    ]);
  });

  it("revokes native search on a restricted turn even without a managed search tool", async () => {
    const { run, requests } = setup();
    const policy = { allowed: true, persistentAllowed: true };
    await run({ preparedWebSearchPolicy: policy });
    await run({ preparedWebSearchPolicy: { ...policy, allowed: false } });
    await run({ preparedWebSearchPolicy: policy, toolsAllow: ["read"] });
    await run({
      preparedWebSearchPolicy: { ...policy, modelRef: { provider: "mistral", model: "other" } },
    });
    const opens = (await requests()).filter((r) =>
      ["session/start", "session/resume"].includes(r.method),
    );
    expect(opens.map((r) => r.params.agentConfig)).toMatchObject([
      { enabledTools: ["openclaw.*", "web_search"] },
      { enabledTools: ["openclaw.*"] },
    ]);
  });

  it("applies portable prompt hooks to each admitted input, including a resumed chat", async () => {
    const { run, requests } = setup({ idleReleaseMs: 20 });
    const end = vi.fn();
    const build = vi
      .fn()
      .mockImplementation(({ currentUserMessage }: { currentUserMessage: string }) => ({
        prependContext: "recall:" + currentUserMessage,
        appendSystemContext: "standing intent",
      }));
    initializeGlobalHookRunner(
      createMockPluginRegistry([
        { hookName: "before_prompt_build", handler: build },
        { hookName: "agent_end", handler: end },
      ]),
    );
    for (const prompt of ["first", "second"]) {
      const { recorder } = await correctionRecorder("admitted-" + prompt);
      const result = await run({
        prompt,
        currentInboundContext: { text: "quote-" + prompt },
        userTurnTranscriptRecorder: recorder,
      });
      expect(terminal(result).kind).toBe("ok");
      if (prompt === "first") {
        await vi.waitFor(async () =>
          expect((await requests()).some((r) => r.method === "process/end")).toBe(true),
        );
      }
    }
    const inputs = (await requests())
      .filter((r) => r.method === "turn/start")
      .map((r) => JSON.stringify(r.params.message));
    expect(build).toHaveBeenCalledTimes(2);
    for (const [index, prompt] of ["first", "second"].entries()) {
      expect(inputs[index]).toContain("recall:admitted-" + prompt);
      expect(inputs[index]).toContain("standing intent");
      expect(inputs[index]?.split("quote-" + prompt)).toHaveLength(2);
      expect(end.mock.calls[index]?.[0].messages).toMatchObject([
        { role: "user", content: "admitted-" + prompt },
        { role: "assistant" },
      ]);
    }
    expect(inputs[1]).not.toContain("recall:admitted-first");
  });

  it("refreshes changed workspace instructions without replaying unchanged files", async () => {
    const { run, requests } = setup();
    const workspaceDir = await mkdtemp(join(workspace, "refresh-"));
    const agents = join(workspaceDir, "AGENTS.md");
    const user = join(workspaceDir, "USER.md");
    await writeFile(agents, "original guideline");
    await writeFile(user, "stable preference");
    expect(terminal(await run({ workspaceDir })).kind).toBe("ok");
    await writeFile(agents, "replacement guideline");
    expect(terminal(await run({ workspaceDir })).kind).toBe("ok");
    expect(terminal(await run({ workspaceDir })).kind).toBe("ok");
    await rm(user);
    expect(terminal(await run({ workspaceDir })).kind).toBe("ok");
    const log = await requests();
    expect(log.filter((r) => r.method === "session/start")).toHaveLength(1);
    const inputs = log
      .filter((r) => r.method === "turn/start")
      .map((r) => JSON.stringify(r.params.message));
    expect(inputs[0]).toContain("original guideline");
    expect(inputs[0]).toContain("stable preference");
    expect(inputs[1]).toContain("replacement guideline");
    expect(inputs[1]).not.toContain("stable preference");
    expect(inputs[2]).not.toContain("workspace context");
    expect(inputs[3]).toContain("USER.md");
    expect(inputs[3]).not.toContain("stable preference");
  });

  it("checks automatic recall against the current turn's callable tools", async () => {
    const { tool } = lookupTool();
    const { run, requests } = setup({ tools: [tool] });
    const recall = vi
      .fn()
      .mockImplementation(
        (_event: unknown, ctx: { toolAuthority: { allows(name: string): boolean } }) =>
          ctx.toolAuthority.allows("lookup") ? { prependContext: "authorized recall" } : undefined,
      );
    initializeGlobalHookRunner(
      createMockPluginRegistry([
        { hookName: "before_prompt_build", requiresToolAuthority: true, handler: recall },
      ]),
    );
    for (const disableTools of [false, true]) {
      const result = await run({ disableTools });
      expect(terminal(result).kind).toBe("ok");
    }
    expect(recall).toHaveBeenCalledTimes(2);
    const inputs = (await requests()).filter((r) => r.method === "turn/start");
    expect(JSON.stringify(inputs[0]?.params.message)).toContain("authorized recall");
    expect(JSON.stringify(inputs[1]?.params.message)).not.toContain("authorized recall");
  });

  it("refuses a prompt-hook allowlist that cannot constrain Vibe's native tools", async () => {
    const { tool, execute } = lookupTool();
    const { run } = setup({ tools: [tool], nativeTools: true });
    initializeGlobalHookRunner(
      createMockPluginRegistry([
        { hookName: "before_prompt_build", handler: () => ({ toolsAllow: [] }) },
      ]),
    );
    const result = await run({ prompt: "call-tool" });
    expect(terminal(result)).toMatchObject({
      kind: "failed",
      error: expect.objectContaining({ message: expect.stringContaining("prompt-hook") }),
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it.each(["hello", "invalid-key"])(
    "reports a finalized %s turn to agent_end exactly once",
    async (prompt) => {
      const { tool } = lookupTool();
      const { run, params } = setup({ tools: [tool] });
      const end = vi.fn();
      initializeGlobalHookRunner(
        createMockPluginRegistry([{ hookName: "agent_end", handler: end }]),
      );
      const result = await run({ prompt, senderId: "test-requester", resolvedApiKey: "test-key" });
      expect(end).toHaveBeenCalledOnce();
      expect(end.mock.calls[0]?.[0]).toMatchObject({
        success: prompt === "hello",
        messages: result.messagesSnapshot,
        ...(prompt === "invalid-key" ? { error: expect.stringContaining("Mistral") } : {}),
      });
      expect(end.mock.calls[0]?.[1]).toMatchObject({
        sessionKey: params.sessionKey,
        readOnly: true,
        toolNames: ["lookup"],
        senderId: "test-requester",
      });
    },
  );

  it("skips catalog launches for a configured key until Vibe sign-in", async () => {
    const state = await mkdtemp(join(workspace, "catalog-"));
    vi.stubEnv("OPENCLAW_STATE_DIR", state);
    const { harness, requests } = setup();
    const load = () =>
      harness.loadModelCatalog?.({
        config: {
          models: {
            providers: {
              mistral: {
                baseUrl: "https://api.mistral.ai/v1",
                apiKey: { source: "file", provider: "test", id: "/key" },
                models: [],
              },
            },
          },
        },
        agentId: "main",
        agentDir: workspace,
        workspaceDir: workspace,
      });
    await expect(load()).resolves.toEqual([]);
    await expect(requests()).rejects.toMatchObject({ code: "ENOENT" });
    const login = join(state, "vibe", "login");
    await mkdir(login, { recursive: true });
    await writeFile(join(login, "oidc_tokens.json"), "{}");
    await expect(load()).resolves.toMatchObject([{ id: "mistral-5-0-nano" }]);
  });

  it("offers the signed-in model with its native thinking default instead of off", async () => {
    const { harness } = setup();
    const models = await harness.loadModelCatalog?.({
      config: {},
      agentId: "main",
      agentDir: workspace,
      workspaceDir: workspace,
    });
    expect(models).toMatchObject([
      {
        id: "mistral-5-0-nano",
        reasoning: true,
        compat: { thinkingLevels: ["low", "high", "max"], defaultThinkingLevel: "high" },
      },
    ]);
  });

  it("verifies the signed-in model before the workspace exists without starting a session", async () => {
    const { harness, requests } = setup();
    const ctx = {
      config: {},
      provider: "mistral",
      modelId: "mistral-5-0-nano",
      workspaceDir: join(workspace, "not-created"),
      signal: AbortSignal.timeout(10000),
      assertCurrent: vi.fn(),
    };
    await harness.verifySetup?.(ctx);
    await expect(harness.verifySetup?.({ ...ctx, modelId: "mistral-large-4-0" })).rejects.toThrow(
      "not available",
    );
    await expect(harness.verifySetup?.({ ...ctx, modelId: "mistral-local" })).rejects.toThrow(
      "not available",
    );
    expect((await requests()).map((r) => r.method)).not.toContain("session/start");
  });

  it.each([false, true])("compacts only the matching session (idle: %s)", async (idle) => {
    const { run, harness, params, bindings, requests } = setup(idle ? { idleReleaseMs: 20 } : {});
    await writeFile(join(workspace, "AGENTS.md"), "compact guideline");
    await run({ resolvedApiKey: "test" });
    const input = {
      sessionId: params.sessionId,
      sessionKey: params.sessionKey,
      sessionFile: params.sessionFile,
      workspaceDir: params.workspaceDir,
      model: params.modelId,
      provider: params.provider,
      currentTokenCount: 1234,
      customInstructions: "Keep decisions",
      resolvedApiKey: "test",
      hostCapabilities: {
        kind: "agent-harness-host-capability" as const,
        version: 1 as const,
        assertActive: vi.fn(),
        retainSourceAuthority: () => undefined,
      },
    };
    const saved = bindings.get(input.sessionId)?.sessionId;
    if (idle) {
      await vi.waitFor(async () =>
        expect((await requests()).some((request) => request.method === "process/end")).toBe(true),
      );
    }
    expect(await harness.compact?.({ ...input, model: "another-model" })).toMatchObject({
      ok: false,
      compacted: false,
    });
    expect(await harness.compact?.({ ...input, resolvedApiKey: "other" })).toMatchObject({
      ok: false,
      compacted: false,
    });
    expect(await harness.compact?.(input)).toMatchObject({
      ok: true,
      compacted: true,
      result: { summary: "Saved context", tokensBefore: 1234 },
    });
    if (idle) {
      expect(
        (await requests())
          .filter((r) => r.method === "session/resume")
          .map((r) => r.params.sessionId),
      ).toEqual([saved]);
    }
    await run({ resolvedApiKey: "test" });
    const calls = await requests();
    await rm(join(workspace, "AGENTS.md"));
    expect(
      JSON.stringify(calls.findLast((r) => r.method === "turn/start")?.params.message),
    ).toContain("compact guideline");
    expect(calls.filter((r) => r.method === "session/compact").map((r) => r.params)).toEqual([
      { sessionId: saved, extraInstructions: "Keep decisions" },
    ]);
    expect(calls.filter((r) => r.method === "session/start")).toHaveLength(1);
  });

  it("sends prepared images in order with the current prompt", async () => {
    const { run, requests } = setup();
    await run({
      prompt: "Compare",
      images: [
        { type: "image", mimeType: "image/png", data: "AQ==" },
        { type: "image", mimeType: "image/jpeg", data: "Ag==" },
      ],
    });
    expect(
      (await requests()).find((request) => request.method === "turn/start")?.params.message,
    ).toEqual([
      { type: "text", text: "Compare" },
      {
        type: "image",
        attachment: {
          alias: "image-1",
          mimeType: "image/png",
          source: { kind: "inline", data: "AQ==" },
        },
      },
      {
        type: "image",
        attachment: {
          alias: "image-2",
          mimeType: "image/jpeg",
          source: { kind: "inline", data: "Ag==" },
        },
      },
    ]);
  });

  it("only claims explicit vibe routes on Mistral's official endpoint", () => {
    const { harness } = setup();
    const supported = (modelProvider: Record<string, unknown>, requestedRuntime = "vibe") =>
      harness.supports({
        provider: "mistral",
        modelId: "mistral-large-4-0",
        requestedRuntime,
        modelProvider,
      }).supported;
    expect(supported({ endpointOverrides: "none" })).toBe(true);
    expect(supported({ endpointOverrides: "present", baseUrl: "https://proxy.example/v1" })).toBe(
      false,
    );
    expect(supported({ endpointOverrides: "none" }, "auto")).toBe(false);
  });

  it("shares one process across ten concurrent chats, with distinct sessions and warm turns", async () => {
    const { run, requests, bindings } = setup();
    const chats = Array.from({ length: 10 }, (_, n) => chat("chat-" + n));
    const replies = await Promise.all(
      chats.map((input) => run({ ...input, prompt: input.sessionKey })),
    );
    expect(replies.map((r) => r.assistantTexts)).toEqual(
      chats.map((c) => ["echo: " + c.sessionKey]),
    );
    expect(new Set((await requests()).map((r) => r.pid)).size).toBe(1);
    expect(new Set([...bindings.values()].map((b) => b.sessionId)).size).toBe(10);
    await Promise.all(chats.map((input) => run(input)));
    expect((await requests()).filter((r) => r.method === "initialize")).toHaveLength(10);
  }, 20000);

  it("does not share across API keys, profiles or workspaces", async () => {
    const { run, requests } = setup();
    const other = await mkdtemp(join(workspace, "other-"));
    await run({ ...chat("one"), resolvedApiKey: "a" });
    await run({ ...chat("two"), resolvedApiKey: "b" });
    await run({ ...chat("three"), resolvedApiKey: "b", authProfileId: "mistral:work" });
    await run({ ...chat("four"), resolvedApiKey: "a", workspaceDir: other });
    const starts = (await requests()).filter((r) => r.method === "session/start");
    expect(new Set(starts.map((r) => r.pid)).size).toBe(4);
  });

  it("routes concurrent tools and approvals with matching RPC ids to the correct chat", async () => {
    const { run, params, requests } = setup({ nativeTools: true });
    const invoke = (name: string, decision: "deny" | "allow-once", prompt: string) =>
      run({
        ...chat(name),
        prompt,
        hostCapabilities: {
          ...params.hostCapabilities,
          createToolSurfaceAsync: async () => [
            lookupTool(
              vi.fn(async () => ({
                content: [{ type: "text" as const, text: name }],
                details: {},
              })),
            ).tool,
          ],
          requestApproval: async () => ({ decision }),
        },
      });
    const pair = (prompt: string) =>
      Promise.all([invoke("one", "deny", prompt), invoke("two", "allow-once", prompt)]);
    const [first, second] = await pair("call-tool");
    expect(first.assistantTexts).toEqual(["tool said one"]);
    expect(second.assistantTexts).toEqual(["tool said two"]);
    const [a, b] = await pair("needs-approval");
    expect(a.assistantTexts).toEqual(["approval deny"]);
    expect(b.assistantTexts).toEqual(["approval approve"]);
    expect(new Set((await requests()).map((r) => r.pid)).size).toBe(1);
  });

  it("interrupts a parked turn without cutting off a sibling awaiting approval", async () => {
    const { run, requests, requestApproval, warn } = setup({
      interruptGraceMs: 200,
      nativeTools: true,
    });
    const approval = Promise.withResolvers<{ decision: "allow-once" }>();
    requestApproval.mockReturnValueOnce(approval.promise);
    const healthy = run({ ...chat("healthy"), prompt: "needs-approval" });
    await vi.waitFor(() => expect(requestApproval).toHaveBeenCalledOnce(), { timeout: 5000 });
    try {
      expect(terminal(await run({ prompt: "hang-parked", timeoutMs: 500 })).kind).toBe("timeout");
      const log = await requests();
      const interrupted = log.find((r) => r.method === "turn/interrupt");
      expect(interrupted).toBeDefined();
      expect(log.filter((r) => r.method === "session/resume")).toMatchObject([
        {
          pid: log[0].pid,
          params: { sessionId: interrupted?.params.sessionId, interruptLeftTurn: true },
        },
      ]);
      expect(log.filter((r) => r.method === "turn/start")).toHaveLength(2);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      approval.resolve({ decision: "allow-once" });
    }
    expect((await healthy).assistantTexts).toEqual(["approval approve"]);
    expect((await run()).assistantTexts).toEqual(["echo: hello"]);
    expect(new Set((await requests()).map((r) => r.pid)).size).toBe(1);
  });

  it.each(["foreign", "running"])(
    "retires the process if recovery returns a %s session",
    async (fault) => {
      const { run, requests } = setup({ interruptGraceMs: 200 });
      const sibling = chat("sibling");
      await run(sibling);
      const result = await run({ prompt: "hang-parked-" + fault, timeoutMs: 500 });
      expect(terminal(result).kind).toBe("timeout");
      expect((await run(sibling)).assistantTexts).toEqual(["echo: hello"]);
      const log = await requests();
      expect(log.some((r) => r.method === "session/resume" && r.pid === log[0].pid)).toBe(true);
      expect(
        log.some((r) => r.method === "session/stop" && r.params.sessionId === "another-session"),
      ).toBe(false);
      expect(log.at(-1)?.pid).not.toBe(log[0].pid);
    },
  );

  it("drains a healthy sibling while routing new turns away from an unresponsive channel", async () => {
    const { run, requests, requestApproval, warn } = setup({
      interruptGraceMs: 800,
      nativeTools: true,
    });
    const approval = Promise.withResolvers<{ decision: "allow-once" }>();
    requestApproval.mockReturnValueOnce(approval.promise);
    const warm = chat("warm");
    await run(warm);
    const healthy = run({ ...chat("healthy"), prompt: "needs-approval" });
    await vi.waitFor(() => expect(requestApproval).toHaveBeenCalledOnce());
    const stuck = run({ prompt: "hang-stop", timeoutMs: 500 });
    try {
      await vi.waitFor(() => expect(warn).toHaveBeenCalled(), { timeout: 3500 });
      expect((await run(warm)).assistantTexts).toEqual(["echo: hello"]);
    } finally {
      approval.resolve({ decision: "allow-once" });
    }
    expect((await healthy).assistantTexts).toEqual(["approval approve"]);
    expect(terminal(await stuck).kind).toBe("timeout");
    const log = await requests();
    const original = log[0].pid;
    expect(log.find((r) => r.method === "callback/result")?.pid).toBe(original);
    const resumes = log.filter((r) => r.method === "session/resume");
    expect(resumes).toHaveLength(1);
    expect(resumes[0].pid).not.toBe(original);
    expect(isPidDefinitelyDead(original)).toBe(true);
  });

  it("bounds retirement even if a sibling cannot finish", async () => {
    const { run, requests } = setup({ interruptGraceMs: 80 });
    const pending = run({ ...chat("blocked"), prompt: "slow" });
    await vi.waitFor(async () =>
      expect((await requests()).some((r) => r.method === "turn/start")).toBe(true),
    );
    const stuck = await run({ prompt: "freeze-process", timeoutMs: 500 });
    expect(terminal(stuck).kind).toBe("timeout");
    expect(terminal(await pending).kind).not.toBe("ok");
    expect(isPidDefinitelyDead((await requests())[0].pid)).toBe(true);
  }, 4000);

  it("retires a frozen process when session shutdown is not acknowledged and resumes on a fresh process", async () => {
    const { run, requests } = setup({ interruptGraceMs: 80 });
    const sibling = chat("sibling");
    await run(sibling);
    const stuck = await run({ prompt: "freeze-process", timeoutMs: 500 });
    expect(terminal(stuck).kind).toBe("timeout");
    expect((await run(sibling)).assistantTexts).toEqual(["echo: hello"]);
    const starts = (await requests()).filter((r) => r.method === "initialize");
    expect(starts).toHaveLength(3);
    expect(starts[0].pid).toBe(starts[1].pid);
    expect(starts[2].pid).not.toBe(starts[0].pid);
    expect((await requests()).some((r) => r.method === "session/resume")).toBe(true);
  });

  it("streams thinking before the first tool without repeating the completed text", async () => {
    const { run, events } = setup({ nativeTools: true });
    await run({ prompt: "think-first read-retry" });
    const activity = events.filter((e) => e.stream === "thinking" || e.stream === "item");
    expect(activity.slice(0, 3)).toEqual([
      { stream: "thinking", data: { itemId: "thought", text: "Check", delta: "Check" } },
      { stream: "thinking", data: { itemId: "thought", text: "Check sources", delta: " sources" } },
      expect.objectContaining({
        stream: "item",
        data: expect.objectContaining({ phase: "start" }),
      }),
    ]);
  });

  it("streams the reply, records it, and reuses the open Vibe session on the next turn", async () => {
    const { run, requests, events } = setup();
    const first = await run({ prompt: "hello" });
    expect(terminal(first).kind).toBe("ok");
    expect(first.assistantTexts).toEqual(["echo: hello"]);
    expect(
      events
        .filter((event) => event.stream === "assistant")
        .map((event) => event.data.delta)
        .join(""),
    ).toBe("echo: hello");
    expect(writes.append).toHaveBeenCalledWith(
      expect.objectContaining({
        messages: [
          expect.objectContaining({ message: expect.objectContaining({ role: "assistant" }) }),
        ],
      }),
    );
    const second = await run({ prompt: "again" });
    expect(second.assistantTexts).toEqual(["echo: again"]);
    const methods = (await requests()).map((request) => request.method);
    expect(methods.filter((method) => method === "initialize")).toHaveLength(1);
    expect(methods.filter((method) => method === "session/start")).toHaveLength(1);
    expect(methods.filter((method) => method === "turn/start")).toHaveLength(2);
  });

  it("fills notification gaps in order without repeating a tool or a turn", async () => {
    const { tool, execute } = lookupTool();
    const { run, requests, events } = setup({ tools: [tool] });
    const result = await run({ prompt: "call-tool fault-lost" });
    const answer = 'tool said found {"query":"penguins"}';
    expect(result.assistantTexts).toEqual([answer]);
    expect(
      events
        .filter((event) => event.stream === "assistant")
        .map((event) => event.data.delta)
        .join(""),
    ).toBe(answer);
    expect(execute).toHaveBeenCalledTimes(1);
    expect((await requests()).filter((r) => r.method === "turn/start")).toHaveLength(1);
    expect((await run({ prompt: "next" })).assistantTexts).toEqual(["echo: next"]);
  });

  it("ignores duplicate live deltas without reading history", async () => {
    const { run, requests } = setup();
    expect((await run({ prompt: "fault-duplicate" })).assistantTexts).toEqual([
      "echo: fault-duplicate",
    ]);
    expect((await requests()).some((r) => r.method === "events/read")).toBe(false);
  });

  it.each(["expired", "foreign"])(
    "rejects %s replay data and resumes on the next turn",
    async (fault) => {
      const { run, requests } = setup();
      const result = await run({ prompt: `fault-${fault}` });
      expect(terminal(result)).toMatchObject({
        kind: "failed",
        error: expect.objectContaining({ message: expect.stringContaining("missing Vibe events") }),
      });
      expect(result.assistantTexts).toEqual([]);
      expect((await run({ prompt: "next" })).assistantTexts).toEqual(["echo: next"]);
      expect((await requests()).filter((r) => r.method === "session/resume")).toHaveLength(1);
    },
  );

  it.skipIf(process.platform !== "linux")(
    "reaps a running child when the app server crashes",
    async () => {
      const { run, requests } = setup();
      const result = await run({ prompt: "crash-with-child" });
      expect(terminal(result).kind).toBe("failed");
      const pid = (await requests()).find((request) => request.method === "child")?.params.pid;
      if (typeof pid !== "number") {
        throw new Error("Vibe fixture did not start its command");
      }
      expect(isPidDefinitelyDead(pid)).toBe(true);
    },
  );

  it("separates per-turn tokens from the latest context and counts each model response once", async () => {
    const { run, params } = setup();
    const reportOutputTokens = vi.fn();
    for (const prompt of ["usage-check", "usage-check again"]) {
      const result = await run({
        prompt,
        hostCapabilities: { ...params.hostCapabilities, reportOutputTokens },
      });
      expect(result.contextTokens).toBe(128000);
      expect(writes.append).toHaveBeenLastCalledWith(
        expect.objectContaining({
          messages: [
            expect.objectContaining({
              message: expect.objectContaining({
                role: "assistant",
                usage: expect.objectContaining({ totalTokens: 280, cacheRead: 120 }),
              }),
            }),
          ],
        }),
      );
      expect(result.attemptUsage).toMatchObject({
        input: 140,
        output: 20,
        cacheRead: 120,
        total: 280,
        contextUsage: { state: "available", promptTokens: 160, totalTokens: 168 },
      });
    }
    expect(reportOutputTokens.mock.calls).toEqual([[12], [8], [12], [8]]);
  });

  it("reports a failed native read and its successful retry in live activity", async () => {
    const { run, events } = setup({ nativeTools: true });
    await run({ prompt: "read-retry" });
    expect(
      events.filter((e) => e.stream === "item" && e.data.phase === "end").map((e) => e.data.status),
    ).toEqual(["failed", "completed"]);
  });

  it("runs OpenClaw tools that Vibe calls through the turn's tool surface", async () => {
    const { tool, execute } = lookupTool();
    const { run, requests } = setup({ tools: [tool] });
    const result = await run({ prompt: "call-tool" });
    expect(terminal(result).kind).toBe("ok");
    expect(execute).toHaveBeenCalledWith(
      expect.any(String),
      { query: "penguins" },
      expect.anything(),
    );
    expect(result.assistantTexts).toEqual(['tool said found {"query":"penguins"}']);
    expect(result.toolMetas).toEqual([
      expect.objectContaining({ toolName: "lookup", isError: false }),
    ]);
    const initialize = (await requests()).find((request) => request.method === "initialize");
    expect(initialize?.params.capabilities).toMatchObject({
      clientTools: ["tools/call"],
      clientToolDefinitions: [expect.objectContaining({ namespace: "openclaw", name: "lookup" })],
    });
  });

  it("passes the transformed OpenClaw tool output back to Vibe", async () => {
    const realRunner = AgentHarnessRuntime.createAgentToolResultMiddlewareRunner;
    const middleware = vi.fn(() => ({
      result: { content: [{ type: "text" as const, text: "short result" }], details: {} },
    }));
    vi.spyOn(AgentHarnessRuntime, "createAgentToolResultMiddlewareRunner").mockImplementation(
      (ctx) => realRunner(ctx, [middleware]),
    );
    const { run, params } = setup({ tools: [lookupTool().tool] });
    const result = await run({ prompt: "call-tool" });
    expect(result.assistantTexts).toEqual(["tool said short result"]);
    expect(middleware).toHaveBeenCalledWith(
      expect.objectContaining({ toolName: "lookup", args: { query: "penguins" } }),
      expect.objectContaining({ runtime: "vibe", sessionId: params.sessionId, agentId: "main" }),
    );
  });

  it("runs OpenClaw tools inside the attempt's async context", async () => {
    const caller = new AsyncLocalStorage<string>();
    const seen: Array<string | undefined> = [];
    const { tool } = lookupTool(
      vi.fn(async () => {
        seen.push(caller.getStore());
        return { content: [{ type: "text" as const, text: "ok" }], details: {} };
      }),
    );
    const { run } = setup({ tools: [tool] });
    await caller.run("first-turn", () => run({ prompt: "warm up" }));
    await caller.run("second-turn", () => run({ prompt: "call-tool" }));
    expect(seen).toEqual(["second-turn"]);
  });

  it("requests approvals inside the attempt's async context", async () => {
    const caller = new AsyncLocalStorage<string>();
    const { run, requestApproval } = setup({ nativeTools: true });
    const seen: Array<string | undefined> = [];
    requestApproval.mockImplementation(async () => {
      seen.push(caller.getStore());
      return { decision: "allow-once" as const };
    });
    await caller.run("first-turn", () => run({ prompt: "warm up" }));
    await caller.run("second-turn", () => run({ prompt: "needs-approval" }));
    expect(seen).toEqual(["second-turn"]);
  });

  it("answers Vibe approvals with the OpenClaw decision", async () => {
    const allowed = setup({ nativeTools: true });
    const approved = await allowed.run({ prompt: "needs-approval" });
    expect(allowed.requestApproval).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Vibe: file_system.bash",
        description: "bash: rm -rf build",
      }),
    );
    expect(approved.assistantTexts).toEqual(["approval approve"]);
    const denied = setup({ nativeTools: true });
    denied.requestApproval.mockResolvedValueOnce({ decision: "deny" as const });
    const refused = await denied.run({ prompt: "needs-approval" });
    expect(refused.assistantTexts).toEqual(["approval deny"]);
  });

  it("releases an idle session and resumes the saved Vibe session on the next turn", async () => {
    const { run, requests, bindings, params } = setup({ idleReleaseMs: 20 });
    await run({ prompt: "first", currentInboundContext: { text: "quote-one" } });
    const saved = bindings.get(params.sessionId)?.sessionId;
    expect(saved).toMatch(/^vibe-session-/u);
    await vi.waitFor(async () =>
      expect((await requests()).some((request) => request.method === "process/end")).toBe(true),
    );
    const result = await run({ prompt: "second", currentInboundContext: { text: "thread-two" } });
    const inputs = (await requests())
      .filter((r) => r.method === "turn/start")
      .map((r) => JSON.stringify(r.params.message));
    expect(inputs[0]).toContain("quote-one");
    expect(inputs[1]).toContain("thread-two");
    expect(inputs[1]).not.toContain("quote-one");
    expect(result.assistantTexts).toEqual(["echo: second"]);
    const resume = (await requests()).find((request) => request.method === "session/resume");
    expect(resume?.params.sessionId).toBe(saved);
  });

  it("refuses a withdrawn steer before sending the next authorized input", async () => {
    let handle: Parameters<typeof AgentHarnessRuntime.setActiveEmbeddedRun>[1] | undefined;
    vi.spyOn(AgentHarnessRuntime, "setActiveEmbeddedRun").mockImplementation((_id, registered) => {
      handle = registered;
      return undefined;
    });
    const { run, params, requests } = setup();
    const started = Promise.withResolvers<void>();
    const running = run({
      prompt: "slow",
      model: { ...params.model, input: ["text", "image"] },
      onExecutionStarted: () => started.resolve(),
    });
    await Promise.race([started.promise, running]);
    const injection = handle?.messageInjectionV2;
    if (!injection?.isAvailable() || !injection.queueMessageAsync) {
      throw new Error("Missing asynchronous steering");
    }
    const { recorder } = await correctionRecorder("also this");
    const onQueueAccepted = vi.fn();
    const onQueueSettled = vi.fn();
    const authority = {
      prepareCurrent: vi
        .fn()
        .mockRejectedValueOnce(new Error("steer withdrawn"))
        .mockResolvedValue(undefined),
      assertCurrent: vi.fn(),
      compatAssertCurrent: vi.fn(),
    };
    await expect(
      injection.queueMessageAsync("withdrawn", { onQueueSettled }, authority, "run"),
    ).rejects.toThrow("steer withdrawn");
    expect(onQueueSettled).toHaveBeenCalledOnce();
    expect((await requests()).some((request) => request.method === "turn/steer")).toBe(false);
    const outcome = await injection.queueMessageAsync(
      "also this",
      {
        userTurnTranscriptRecorder: recorder,
        onQueueAccepted,
        currentInboundContext: { text: "steered quote" },
        images: [
          {
            type: "image",
            mimeType: "image/png",
            data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aA3sAAAAASUVORK5CYII=",
          },
        ],
      },
      authority,
      "run",
    );
    expect(authority.prepareCurrent).toHaveBeenCalledTimes(2);
    expect(outcome).toBeUndefined();
    expect(onQueueAccepted).toHaveBeenCalledWith(true);
    expect(recorder.persistApproved).toHaveBeenCalledOnce();
    const result = await running;
    expect(result.assistantTexts).toEqual(["echo: slow +steered quote\n\nalso this"]);
    expect(handle?.supportsQueueMessageImages).toBe(true);
    expect((await requests()).find((r) => r.method === "turn/steer")?.params.message).toMatchObject(
      [
        { type: "text", text: "steered quote\n\nalso this" },
        {
          type: "image",
          attachment: {
            mimeType: "image/png",
            source: { kind: "inline", data: expect.any(String) },
          },
        },
      ],
    );
    expect(injection.isAvailable()).toBe(false);
  });

  it.each(["mid-sentence", "two-corrections", "stop-with-steer"])(
    "keeps transcript order during %s",
    async (prompt) => {
      const end = vi.fn();
      initializeGlobalHookRunner(
        createMockPluginRegistry([{ hookName: "agent_end", handler: end }]),
      );
      let handle: Parameters<typeof AgentHarnessRuntime.setActiveEmbeddedRun>[1] | undefined;
      vi.spyOn(AgentHarnessRuntime, "setActiveEmbeddedRun").mockImplementation(
        (_id, registered) => {
          handle = registered;
          return undefined;
        },
      );
      const { run } = setup();
      const started = Promise.withResolvers<void>();
      const running = run({
        prompt,
        userTurnTranscriptRecorder: (await correctionRecorder("original")).recorder,
        onAgentEvent: async (event) => {
          if (event.stream === "assistant") {
            started.resolve();
          }
        },
      });
      await Promise.race([started.promise, running]);
      const injection = handle?.messageInjectionV2;
      const queueMessage = injection?.queueMessageAsync?.bind(injection);
      if (!queueMessage) {
        throw new Error("Missing steering");
      }
      const send = async (text: string) => {
        const { recorder, persistApproved } = await correctionRecorder(text);
        const accepted = Promise.withResolvers<void>();
        const saved = queueMessage(
          text,
          { userTurnTranscriptRecorder: recorder, onQueueAccepted: () => accepted.resolve() },
          {
            prepareCurrent: async () => {},
            assertCurrent: () => {},
            compatAssertCurrent: () => {},
          },
          "run",
        );
        await Promise.race([accepted.promise, running]);
        return { persistApproved, saved };
      };
      const first = await send("change");
      const corrections = [first];
      if (prompt === "two-corrections") {
        corrections.push(await send("again"));
      }
      if (prompt === "stop-with-steer") {
        handle?.cancel?.();
      }
      const result = await running;
      await Promise.all(corrections.map((c) => c.saved));
      let previous = writes.append.mock.invocationCallOrder[0];
      for (const { persistApproved } of corrections) {
        expect(persistApproved).toHaveBeenCalledOnce();
        expect(persistApproved.mock.invocationCallOrder[0]).toBeGreaterThan(previous);
        previous = persistApproved.mock.invocationCallOrder[0];
      }
      if (prompt === "stop-with-steer") {
        expect(result.lastAssistant?.stopReason).toBe("aborted");
        return;
      }
      expect(writes.append.mock.calls.map(([p]) => p.messages)).toMatchObject([
        [{ message: { content: [{ text: "Before correction." }] } }],
        [{ message: { content: [{ text: "After correction." }] } }],
      ]);
      expect(previous).toBeLessThan(writes.append.mock.invocationCallOrder[1]);
      expect(end.mock.calls[0]?.[0].messages).toMatchObject([
        { role: "user", content: "original" },
        { role: "assistant" },
        { role: "user", content: "change" },
        ...(prompt === "two-corrections" ? [{ role: "user", content: "again" }] : []),
        { role: "assistant" },
      ]);
    },
  );

  it("records a stopped partial reply as interrupted, not a successful answer", async () => {
    const { run } = setup();
    const controller = new AbortController();
    const result = await run({
      prompt: "stop-partial",
      abortSignal: controller.signal,
      onAgentEvent: async (event) => {
        if (event.stream === "assistant") {
          controller.abort();
        }
      },
    });
    expect(terminal(result).kind).toBe("aborted");
    expect(result.lastAssistant).toMatchObject({
      stopReason: "aborted",
      content: [{ text: "Before" }],
    });
    expect(result.currentAttemptCompletedAssistant).toBeUndefined();
  });

  it("completes a turn that Vibe finishes in the same write as accepting it", async () => {
    const { run } = setup();
    const result = await run({ prompt: "instant", timeoutMs: 3000 });
    expect(terminal(result).kind).toBe("ok");
    expect(result.assistantTexts).toEqual(["echo: instant"]);
  });

  it("tears down an unresponsive Vibe after an abort and serves the next turn", async () => {
    const { run, requests } = setup({ interruptGraceMs: 50 });
    const controller = new AbortController();
    const stuck = run({ prompt: "hang", abortSignal: controller.signal });
    await vi.waitFor(
      async () =>
        expect(
          (await requests().catch(() => [])).some((request) => request.method === "turn/start"),
        ).toBe(true),
      { timeout: 10_000 },
    );
    controller.abort();
    const aborted = await stuck;
    expect(terminal(aborted).kind).toBe("aborted");
    const next = await run({ prompt: "after" });
    expect(next.assistantTexts).toEqual(["echo: after"]);
  }, 20_000);

  it("updates session-only reasoning and refuses a level the model does not offer", async () => {
    const { run, requests } = setup();
    await run({ thinkLevel: "low" });
    await run({ thinkLevel: "high" });
    const changes = (await requests()).filter((r) => r.method === "config/model/write");
    expect(changes.map((r) => r.params)).toMatchObject([
      { reasoningEffort: "low", sessionOnly: true },
      { reasoningEffort: "high", sessionOnly: true },
    ]);
    const refused = await run({ thinkLevel: "off" });
    expect(terminal(refused)).toMatchObject({
      kind: "failed",
      error: expect.objectContaining({ message: expect.stringMatching(/off.*low.*high/u) }),
    });
    expect((await requests()).filter((r) => r.method === "turn/start")).toHaveLength(2);
  });

  it.each(["initialize", "session/start", "session/resume", "turn/start"])(
    "bounds cancellation during %s",
    async (method) => {
      const { run, requests, bindings, params } = setup({
        interruptGraceMs: 50,
        idleReleaseMs: 20,
      });
      await run();
      await vi.waitFor(
        async () => expect((await requests()).some((r) => r.method === "process/end")).toBe(true),
        { timeout: 1500 },
      );
      if (method === "session/start") {
        bindings.delete(params.sessionId);
      }
      vi.stubEnv("VIBE_FAKE_FREEZE", method);
      const controller = new AbortController();
      const pending = run({ abortSignal: controller.signal });
      await vi.waitFor(async () =>
        expect((await requests()).some((r) => r.method === "frozen")).toBe(true),
      );
      controller.abort();
      expect(terminal(await pending).kind).toBe("aborted");
      vi.stubEnv("VIBE_FAKE_FREEZE", undefined);
      expect((await run()).assistantTexts).toEqual(["echo: hello"]);
    },
  );
  it("times out before initialize replies", async () => {
    vi.stubEnv("VIBE_FAKE_FREEZE", "initialize");
    const { run } = setup({ interruptGraceMs: 50 });
    expect(terminal(await run({ timeoutMs: 500 })).kind).toBe("timeout");
  });
  it("keeps a sibling turn alive when a frozen chat is killed", async () => {
    const { run, requests } = setup({ interruptGraceMs: 50 });
    const siblingKey = "agent:main:sibling";
    const pending = run({
      prompt: "delayed",
      sessionId: crypto.randomUUID(),
      sessionKey: siblingKey,
      sessionTarget: {
        sessionKey: siblingKey,
        sessionId: "sibling",
        storePath: join(workspace, "sessions.json"),
      },
    });
    await vi.waitFor(async () =>
      expect((await requests()).some((r) => r.method === "turn/start")).toBe(true),
    );
    const stuck = await run({ prompt: "hang", timeoutMs: 500 });
    expect(terminal(stuck).kind).toBe("timeout");
    expect((await pending).assistantTexts).toEqual(["echo: delayed"]);
    expect((await requests()).filter((r) => r.method === "initialize")).toHaveLength(2);
  });

  it.each([
    ["mistral:test", "selected OpenClaw Mistral profile"],
    [undefined, "MISTRAL_API_KEY on the Gateway"],
  ])(
    "directs invalid key recovery to the OpenClaw credential (profile: %s)",
    async (authProfileId, hint) => {
      const { run } = setup();
      const result = await run({
        prompt: "invalid-key",
        authProfileId,
        resolvedApiKey: "test-key",
      });
      expect(terminal(result)).toMatchObject({
        kind: "failed",
        error: expect.objectContaining({
          message: expect.stringContaining(hint),
          cause: expect.objectContaining({ status: 401 }),
        }),
      });
    },
  );

  it("fails clearly when Vibe speaks another protocol version", async () => {
    vi.stubEnv("VIBE_FAKE_PROTOCOL", "2");
    const { run } = setup();
    const result = await run({ prompt: "hello" });
    expect(terminal(result)).toMatchObject({
      kind: "failed",
      error: expect.objectContaining({ message: expect.stringContaining("requires protocol 1") }),
    });
  });
});
