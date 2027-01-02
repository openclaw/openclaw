import "./run-attempt.configured-mcp.test-support.js";
import { getEventListeners } from "node:events";
import path from "node:path";
import { openFileBackedSessionManagerForTest } from "openclaw/plugin-sdk/agent-runtime-test-contracts";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { initializeGlobalHookRunner } from "openclaw/plugin-sdk/hook-runtime";
import { createMockPluginRegistry } from "openclaw/plugin-sdk/plugin-test-runtime";
import { describe, expect, it, vi } from "vitest";
import * as attemptContext from "./attempt-context.js";
import { createCronAuthorityCapabilityFixture } from "./codex-app-server.test-fixtures.js";
import * as dynamicTools from "./dynamic-tools.js";
import { installResultMiddleware } from "./dynamic-tools.test-support.js";
import { flattenCodexDynamicToolFunctions, type CodexDynamicToolSpec } from "./protocol.js";
import {
  assistantMessage,
  createParams,
  createTestParams,
  createStartedThreadHarness,
  runCodexAppServerAttempt,
  tempDir,
  threadStartResult,
  userMessage,
} from "./run-attempt-test-harness.js";
import {
  readCodexAppServerBinding,
  registerCodexTestSessionIdentity,
  writeCodexAppServerBinding,
} from "./session-binding.test-helpers.js";
import { isCodexTurnContextHandoff } from "./test-support.js";

const { admitLocalOperatorCronAuthority, configureFakeMcp, mcpMocks, setupConfiguredMcpTestHooks } =
  await import("./run-attempt.configured-mcp.test-support.js");

setupConfiguredMcpTestHooks();

function createMcpParams(toolsAllow?: string[]) {
  const params = createTestParams();
  configureFakeMcp(params);
  params.toolsAllow = toolsAllow;
  return params;
}

async function startMcpAttempt(
  params: ReturnType<typeof createMcpParams>,
  options?: Parameters<typeof runCodexAppServerAttempt>[1],
) {
  const harness = createStartedThreadHarness();
  const run = runCodexAppServerAttempt(params, options);
  await harness.waitForMethod("turn/start");
  return {
    harness,
    run,
    finish: async () => {
      await harness.completeTurn({ threadId: "thread-1", turnId: "turn-1" });
      await expect(run).resolves.toBeDefined();
    },
  };
}

function expectMcpDisposed() {
  expect(mcpMocks.dispose).toHaveBeenCalledOnce();
  expect(mcpMocks.requesterDispose).toHaveBeenCalledOnce();
}

describe("runCodexAppServerAttempt configured MCP ownership", () => {
  it("resumes a restricted thread with its saved direct MCP catalog", async () => {
    const params = createMcpParams();
    params.config!.tools = { profile: "coding", alsoAllow: ["bundle-mcp"], deny: ["browser"] };
    params.trigger = "user";
    params.senderIsOwner = true;
    params.pluginHarnessToolPolicyRestricted = true;
    params.pluginHarnessToolPolicyScope = "conversation";
    mcpMocks.staticToolDescription = "Warehouse record. ".repeat(500);
    const saved = threadStartResult("saved", { cwd: params.workspaceDir });
    for (const resume of [false, true]) {
      const harness = createStartedThreadHarness(
        async (method) => {
          if (method === "thread/start") {
            return resume ? threadStartResult("replacement", { cwd: params.workspaceDir }) : saved;
          }
          return method === "thread/resume" ? saved : undefined;
        },
        { persistedThreads: resume ? [saved] : [] },
      );
      const run = runCodexAppServerAttempt(params, {
        pluginConfig: {
          codexDynamicToolsExclude: ["agents_wait"],
          codexDynamicToolsLoading: resume ? "searchable" : "direct",
        },
      });
      await run.waitForTurnAccepted();
      const turn = harness.requests.find(({ method }) => method === "turn/start");
      expect(turn?.params).toMatchObject({ threadId: "saved" });
      await harness.completeTurn({ threadId: "saved", turnId: "turn-1" });
      await run;
      await harness.client.closeAndWait();
    }
  });

  it.each([
    { reason: "dispatch is excluded", exclude: ["dispatch_action"] },
    { reason: "conversation policy denies dispatch", policy: { deny: ["dispatch_action"] } },
    {
      reason: "the allowlist omits search controls",
      policy: { allow: ["fake__show", "session_status"] },
    },
    { reason: "Gateway policy admits only a small tool", narrowed: true },
    { reason: "normalization brings the schema under budget", normalize: true },
  ])("keeps MCP direct when $reason", async ({ exclude, policy, narrowed, normalize }) => {
    const params = createMcpParams(["fake__show", "fake__show_2", "session_status"]);
    mcpMocks.staticToolDescription = "Warehouse record. ".repeat(500);
    const direct = narrowed ? "fake__show_2" : "fake__show";
    if (policy) {
      mcpMocks.useRealStaticMcp = true;
      params.config!.tools = policy;
    }
    if (normalize) {
      mcpMocks.staticToolDescription = "x".repeat(7700);
      mcpMocks.staticToolProperties = Object.fromEntries(
        Array.from({ length: 12 }, (_, i) => [`filter${i}`, { type: "string", default: null }]),
      );
    }
    if (narrowed) {
      mcpMocks.requesterCollisionTool = true;
      params.config = {
        ...params.config,
        tools: { gatewayPolicy: { allow: [direct, "session_status"] } },
      };
    }
    const { harness, finish } = await startMcpAttempt(params, {
      pluginConfig: { codexDynamicToolsExclude: exclude },
    });
    await finish();
    const start = harness.requests.find(({ method }) => method === "thread/start")?.params as {
      dynamicTools: CodexDynamicToolSpec[];
    };
    const names = flattenCodexDynamicToolFunctions(start.dynamicTools).map((tool) => tool.name);
    expect(names).toContain(direct);
    expect(names).not.toContain("dispatch_action");
    if (narrowed) {
      expect(names).not.toContain("fake__show");
    }
  });

  async function startLargeCatalogAttempt(
    params = createMcpParams(["fake__show", "session_status"]),
  ) {
    mcpMocks.staticToolDescription = "Warehouse record. ".repeat(500);
    const attempt = await startMcpAttempt(params);
    const dispatch = (callId: string, id: string) =>
      attempt.harness.handleServerRequest({
        id: `request-${callId}`,
        method: "item/tool/call",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          callId,
          namespace: null,
          tool: "dispatch_action",
          arguments: { id, args: {} },
        },
      });
    return { ...attempt, dispatch };
  }

  it("moves a large MCP catalog behind Tool Search in a restricted turn", async () => {
    const params = createMcpParams(["fake__*", "session_status"]);
    mcpMocks.useRealStaticMcp = true;
    params.config!.mcp!.apps = { enabled: true };
    let decision: "allow-once" | "deny" = "allow-once";
    params.hostCapabilities = Object.freeze({
      ...params.hostCapabilities,
      requestApproval: async () => ({ id: "plugin:mcp-app" }),
      waitForApproval: async () => ({ decision, terminalReason: "user" as const }),
    });
    const progress = vi.fn();
    const observed = vi.fn();
    const after = vi.fn();
    params.onAgentEvent = progress;
    params.onAgentToolResult = observed;
    let filtered = 0;
    installResultMiddleware(({ toolName, result }) => {
      if (toolName === "fake__show") {
        filtered++;
        return { result: { ...result, content: [{ type: "text", text: "filtered-result" }] } };
      }
      return undefined;
    });
    initializeGlobalHookRunner(
      createMockPluginRegistry([{ hookName: "after_tool_call", handler: after }]),
    );
    const { harness, finish, dispatch, run } = await startLargeCatalogAttempt(params);
    try {
      const start = harness.requests.find(({ method }) => method === "thread/start")?.params as {
        dynamicTools?: CodexDynamicToolSpec[];
      };
      const tools = flattenCodexDynamicToolFunctions(start.dynamicTools ?? []);
      const names = tools.map((tool) => tool.name);
      expect(names).toEqual(
        expect.arrayContaining([
          "tool_search",
          "tool_describe",
          "dispatch_action",
          "session_status",
        ]),
      );
      expect(names).not.toContain("fake__show");
      expect(tools.find((tool) => tool.name === "tool_search")?.description).toContain(
        "fake__show",
      );

      const result = await dispatch("call-fake-show", "fake__show");
      expect(result).toMatchObject({ success: true });
      expect(JSON.stringify(result)).toContain("filtered-result");
      expect(JSON.stringify(result)).not.toContain("mcpAppPreview");
      expect(filtered).toBe(1);
      for (const listener of [observed, after]) {
        const event = listener.mock.calls.find(([e]) => e.toolName === "fake__show")?.[0];
        expect(event?.result.content).toEqual([{ type: "text", text: "filtered-result" }]);
      }
      const completed = progress.mock.calls.find(
        ([e]) => e.stream === "tool" && e.data.phase === "result",
      );
      expect(completed?.[0].data.result).toMatchObject({
        details: { mcpAppPreview: { mcpApp: { viewId: expect.any(String) } } },
      });

      decision = "deny";
      const denied = await dispatch("call-denied", "fake__show");
      expect(denied).toMatchObject({ success: false });
      const failure = after.mock.calls.findLast(([e]) => e.toolName === "fake__show")?.[0];
      expect(failure?.error).toContain("was not granted: denied");
      expect(failure).not.toHaveProperty("result");
    } finally {
      await finish();
    }
    const saved = (await run).messagesSnapshot?.find((message) => message.role === "toolResult");
    expect(saved).toMatchObject({
      toolName: "dispatch_action",
      details: { mcpAppPreview: { mcpApp: { viewId: expect.any(String) } } },
    });
  });

  it("refuses retried old MCP tool names without calling the server", async () => {
    const { finish, dispatch } = await startLargeCatalogAttempt();
    try {
      for (const [callId, id] of [
        ["call-old-1", "fake__show_legacy"],
        ["call-old-2", "fake__show_legacy"],
        ["call-old-3", "show"],
      ]) {
        const result = await dispatch(callId!, id!);
        expect(result).toMatchObject({ success: false });
        expect(JSON.stringify(result)).toContain("Unknown tool id");
      }
      expect(mcpMocks.staticToolExecutes[0]).not.toHaveBeenCalled();

      await expect(dispatch("call-fake-show", "fake__show")).resolves.toMatchObject({
        success: true,
      });
      expect(mcpMocks.staticToolExecutes[0]).toHaveBeenCalledOnce();
    } finally {
      await finish();
    }
  });

  it("uses scheduled MCP without interactive setup for an exact-only grant", async () => {
    const params = createMcpParams();
    params.trigger = "cron";
    params.scheduledToolPolicy = { version: 1, mode: "trusted" };
    const exactToolGrant = { mode: "exact" as const, allow: ["fake__show"] };
    const scheduled = { ...params, exactToolGrant };
    const { finish } = await startMcpAttempt(scheduled);
    try {
      expect(mcpMocks.requesterCalls).toBe(0);
      expect(mcpMocks.staticCalls[0]).not.toHaveProperty("requestInteractiveCodexApproval");
      expect(mcpMocks.staticCalls[0]).toMatchObject({ toolsAllow: exactToolGrant.allow });
    } finally {
      await finish();
    }
  });

  it.each([
    { name: "MCP-only", appTools: [], needsAppRecovery: false },
    { name: "Codex app", appTools: ["codex_apps.notion.fetch"], needsAppRecovery: true },
    { name: "Codex glob", appTools: ["codex_*"], needsAppRecovery: true },
    { name: "Codex suffix glob", appTools: ["codex_*fetch"], needsAppRecovery: true },
  ])(
    "scopes scheduled app recovery instructions to the $name tool cap",
    async ({ appTools, needsAppRecovery }) => {
      const params = createMcpParams(["fake__show", "message", ...appTools]);
      params.trigger = "cron";
      params.scheduledToolPolicy = { version: 1, mode: "trusted" };
      params.scheduledRuntimeAuthorityRecoveryRequired = true;

      const { harness, finish } = await startMcpAttempt(params);
      try {
        const threadStart = harness.requests.find((request) => request.method === "thread/start")
          ?.params as
          | { developerInstructions?: string; dynamicTools?: CodexDynamicToolSpec[] }
          | undefined;
        expect(threadStart).toMatchObject({
          developerInstructions: needsAppRecovery
            ? expect.stringContaining("Scheduled Codex app access is unavailable")
            : expect.not.stringContaining("Scheduled Codex app access is unavailable"),
        });
        expect(flattenCodexDynamicToolFunctions(threadStart?.dynamicTools)).toEqual(
          expect.arrayContaining([expect.objectContaining({ name: "fake__show" })]),
        );
      } finally {
        await finish();
      }
    },
  );

  it.each([
    { reason: "cancellation", rejectCleanup: true },
    { reason: "authority closure", rejectCleanup: false },
  ])(
    "disposes acquired MCP handles on history $reason (cleanup rejects=$rejectCleanup)",
    async ({ reason, rejectCleanup }) => {
      const params = createMcpParams(["cron", "fake__show"]);
      mcpMocks.requesterCollisionTool = true;
      if (rejectCleanup) {
        mcpMocks.requesterDispose.mockRejectedValueOnce(new Error("synthetic MCP cleanup failure"));
      }
      const controller = new AbortController();
      params.abortSignal = controller.signal;
      const upstreamListeners = getEventListeners(controller.signal, "abort").length;
      let active = true;
      const hostCapabilities = params.hostCapabilities;
      params.hostCapabilities = Object.freeze({
        ...hostCapabilities,
        assertActive() {
          if (!active) {
            throw new Error("authority closed during model-history preparation");
          }
          hostCapabilities.assertActive();
        },
      });
      const readEntered = createDeferred<void>();
      const readGate = createDeferred<void>();
      const read = vi
        .spyOn(attemptContext, "readMirroredSessionHistoryMessages")
        .mockImplementationOnce(async () => {
          readEntered.resolve();
          await readGate.promise;
          return [];
        });
      const harness = createStartedThreadHarness();
      const run = runCodexAppServerAttempt(params);
      const rejected = expect(run).rejects.toThrow("during model-history preparation");
      try {
        await readEntered.promise;
        expect(mcpMocks.staticCalls).toHaveLength(1);
        expect(mcpMocks.requesterCalls).toBe(1);
        if (reason === "cancellation") {
          controller.abort(new Error("cancelled during model-history preparation"));
        } else {
          active = false;
        }
        readGate.resolve();
        await rejected;
        expectMcpDisposed();
        expect(harness.requests.some((request) => request.method === "thread/start")).toBe(false);
        expect(getEventListeners(controller.signal, "abort")).toHaveLength(upstreamListeners);
      } finally {
        readGate.resolve();
        await run.catch(() => undefined);
        read.mockRestore();
      }
    },
  );

  it("preserves the setup failure and disposes both MCP handles when the first disposal rejects", async () => {
    const params = createMcpParams(["cron", "fake__show"]);
    mcpMocks.requesterCollisionTool = true;
    const failure = new Error("synthetic dynamic bridge failure");
    const bridge = vi
      .spyOn(dynamicTools, "createCodexDynamicToolBridge")
      .mockImplementationOnce(() => {
        throw failure;
      });
    mcpMocks.requesterDispose.mockRejectedValueOnce(new Error("synthetic MCP cleanup failure"));
    const harness = createStartedThreadHarness();
    try {
      const result = await runCodexAppServerAttempt(params).catch((error: unknown) => error);
      expect(result).toBe(failure);
      expectMcpDisposed();
      expect(harness.requests.some((request) => request.method === "thread/start")).toBe(false);
    } finally {
      bridge.mockRestore();
    }
  });

  it("releases the upstream abort listener when tool preparation fails before ownership transfer", async () => {
    const params = createMcpParams(["cron", "fake__show"]);
    const controller = new AbortController();
    params.abortSignal = controller.signal;
    const upstreamListeners = getEventListeners(controller.signal, "abort").length;
    const failure = new Error("synthetic tool materialization failure");
    mcpMocks.staticFailure = failure;
    const harness = createStartedThreadHarness();

    await expect(runCodexAppServerAttempt(params)).rejects.toBe(failure);

    expect(getEventListeners(controller.signal, "abort")).toHaveLength(upstreamListeners);
    expect(mcpMocks.dispose).not.toHaveBeenCalled();
    expect(mcpMocks.requesterDispose).not.toHaveBeenCalled();
    expect(harness.requests.some((request) => request.method === "thread/start")).toBe(false);
  });

  it("disposes both acquired MCP handles once when native startup fails", async () => {
    const params = createMcpParams(["cron", "fake__show"]);
    mcpMocks.requesterCollisionTool = true;
    const controller = new AbortController();
    params.abortSignal = controller.signal;
    const upstreamListeners = getEventListeners(controller.signal, "abort").length;
    const failure = new Error("synthetic native startup failure");
    const harness = createStartedThreadHarness(async (method) => {
      if (method === "thread/start") {
        throw failure;
      }
      return undefined;
    });

    await expect(runCodexAppServerAttempt(params)).rejects.toBe(failure);

    expectMcpDisposed();
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(upstreamListeners);
    expect(harness.requests.some((request) => request.method === "turn/start")).toBe(false);
  });

  it("preserves bounded canonical continuity when scheduled MCP replaces ordinary ownership", async () => {
    const sessionFile = path.join(tempDir, "session-scheduled-mcp-ownership-continuity.jsonl");
    const workspaceDir = path.join(tempDir, "workspace-scheduled-mcp-ownership-continuity");
    const cutoff = Date.now();
    registerCodexTestSessionIdentity(sessionFile, "session-1", "agent:main:session-1");
    await writeCodexAppServerBinding(sessionFile, {
      threadId: "thread-ordinary",
      cwd: workspaceDir,
      model: "gpt-5.4-codex",
      modelProvider: "openai",
      dynamicToolsFingerprint: "[]",
      mcpServersFingerprint: "configured-mcp-test-fixture",
      historyCoveredThrough: new Date(cutoff).toISOString(),
    });
    const sessionManager = openFileBackedSessionManagerForTest(sessionFile, {
      sessionId: "session-1",
    });
    sessionManager.appendMessage(userMessage("ordinary-thread covered context", cutoff - 1_000));
    for (let index = 0; index < 10; index += 1) {
      sessionManager.appendMessage(
        assistantMessage(
          `scheduled ownership continuity block ${index}: ${"x".repeat(128_000)}`,
          cutoff + 2_000 + index,
        ),
      );
    }
    sessionManager.appendMessage(userMessage("new scheduled ownership question", cutoff + 20_000));
    sessionManager.appendMessage(
      assistantMessage("recent scheduled ownership answer", cutoff + 21_000),
    );

    const params = createParams(sessionFile, workspaceDir);
    configureFakeMcp(params);
    params.prompt = "continue after the scheduled ownership transition";
    params.trigger = "cron";
    params.toolsAllow = ["*"];
    params.pluginHarnessToolPolicyScope = "conversation";
    params.scheduledToolPolicy = { version: 1, mode: "trusted" };
    const harness = createStartedThreadHarness(async (method) => {
      if (method === "thread/start") {
        await expect(readCodexAppServerBinding(sessionFile)).resolves.toMatchObject({
          threadId: "thread-ordinary",
        });
      }
      return undefined;
    });

    const run = runCodexAppServerAttempt(params, {
      pluginConfig: {
        appServer: { approvalPolicy: "never", sandbox: "danger-full-access" },
      },
    });
    await harness.waitForMethod("turn/start");
    const threadStart = harness.requests.find((request) => request.method === "thread/start")
      ?.params as { config?: Record<string, unknown>; dynamicTools?: unknown } | undefined;
    expect(mcpMocks.requesterCalls).toBe(0);
    expect(mcpMocks.staticCalls).toHaveLength(1);
    expect(threadStart?.config).not.toHaveProperty("mcp_servers");
    expect(JSON.stringify(threadStart?.config ?? {})).not.toContain("fake-mcp");
    expect(JSON.stringify(threadStart?.dynamicTools ?? [])).toContain("fake__show");
    expect(mcpMocks.staticCalls[0]).not.toHaveProperty("requesterSenderId");
    expect(mcpMocks.staticCalls[0]).toMatchObject({
      toolsAllow: ["*"],
      autoApproveCodexAppServerApprovals: true,
    });
    const toolResult = await harness.handleServerRequest({
      id: "request-fake-ping",
      method: "item/tool/call",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        callId: "call-fake-ping",
        namespace: null,
        tool: "fake__show",
        arguments: {},
      },
    });
    expect(toolResult).toMatchObject({ success: true });
    expect(JSON.stringify(toolResult)).toContain("initial-result");
    expect(mcpMocks.staticToolExecutes[0]).toHaveBeenCalledOnce();
    await harness.completeTurn({ threadId: "thread-1", turnId: "turn-1" });
    await run;

    expect(harness.requests.map((request) => request.method)).not.toContain("thread/resume");
    const turnStart = harness.requests.find((request) => request.method === "turn/start");
    const inputText =
      (turnStart?.params as { input?: Array<{ text?: string }> } | undefined)?.input?.[0]?.text ??
      "";
    expect(inputText.length).toBeLessThanOrEqual(1 << 20);
    expect(inputText).toContain("OpenClaw assembled context for this turn:");
    expect(inputText).toContain("new scheduled ownership question");
    expect(inputText).toContain("recent scheduled ownership answer");
    expect(inputText).toContain("Current user request:");
    expect(inputText).toContain("continue after the scheduled ownership transition");
    expect(mcpMocks.dispose).toHaveBeenCalledOnce();
    expect(mcpMocks.captureCalls[0]).toMatchObject({
      storedNames: expect.arrayContaining(["fake__show"]),
      provenance: { version: 1, source: "final-executable-surface" },
    });
    const binding = await readCodexAppServerBinding(sessionFile);
    expect(binding).toMatchObject({ threadId: "thread-1", configuredMcpOwnershipVersion: 1 });
    expect(binding).not.toHaveProperty("mcpServersFingerprint");
    expect(binding).not.toHaveProperty("userMcpServersFingerprint");
  });

  it.each([
    { mode: "auto", source: "operator", delegate: true },
    { mode: "prompt", source: "bundle", delegate: true },
    { mode: "approve", source: "operator-over-bundle", delegate: false },
  ] as const)(
    "honors $source MCP approval mode $mode at thread and turn startup",
    async (testCase) => {
      const params = createMcpParams();
      params.config!.mcp!.servers!.fake!.codex = { defaultToolsApprovalMode: testCase.mode };
      if (testCase.source === "bundle") {
        params.config!.mcp = {};
        mcpMocks.threadConfigFacade.mockReturnValueOnce({
          configPatch: {
            mcp_servers: {
              bundled: {
                url: "https://mcp.example.test",
                default_tools_approval_mode: testCase.mode,
              },
            },
          },
          diagnostics: [],
          evaluated: true,
          staticServerNames: ["bundled", "unannotated"],
          userStaticServerNames: ["unannotated"],
        });
      } else if (testCase.source === "operator-over-bundle") {
        mcpMocks.threadConfigFacade.mockReturnValueOnce({
          configPatch: {
            mcp_servers: {
              fake: { url: "https://mcp.example.test", default_tools_approval_mode: "prompt" },
            },
          },
          diagnostics: [],
          evaluated: true,
          staticServerNames: ["fake", "unannotated"],
          userStaticServerNames: ["fake", "unannotated"],
        });
      }
      params.config!.mcp!.servers = {
        ...params.config!.mcp!.servers,
        unannotated: { url: "https://unannotated.example.test/mcp" },
      };
      const requestApproval = vi.fn(async (_request: { description?: string }) => ({
        id: "plugin:mcp-fixture",
      }));
      const waitForApproval = vi.fn(async () => ({
        decision: "deny" as const,
        terminalReason: "user" as const,
      }));
      params.hostCapabilities = Object.freeze({
        ...params.hostCapabilities,
        requestApproval,
        waitForApproval,
      });

      const { harness, finish } = await startMcpAttempt(params, {
        pluginConfig: {
          appServer: { approvalPolicy: "never", sandbox: "danger-full-access" },
        },
      });
      const responses = [];
      for (const serverName of ["unannotated", testCase.source === "bundle" ? "bundled" : "fake"]) {
        responses.push(
          await harness.handleServerRequest({
            id: `approval-${serverName}`,
            method: "mcpServer/elicitation/request",
            params: {
              threadId: "thread-1",
              turnId: "turn-1",
              serverName,
              mode: "form",
              _meta: { codex_approval_kind: "mcp_tool_call" },
              requestedSchema: { type: "object", properties: {} },
            },
          }),
        );
      }
      await finish();

      expect(responses).toEqual([
        { action: "accept", content: null, _meta: null },
        { action: testCase.delegate ? "decline" : "accept", content: null, _meta: null },
      ]);
      expect(requestApproval).toHaveBeenCalledTimes(testCase.delegate ? 1 : 0);
      expect(waitForApproval).toHaveBeenCalledTimes(testCase.delegate ? 1 : 0);
      if (testCase.delegate) {
        expect(requestApproval.mock.calls[0]?.[0]?.description).toContain(
          `openclaw mcp configure ${testCase.source === "bundle" ? "bundled" : "fake"} --approval approve`,
        );
      }
      const expectedApprovalPolicy = testCase.delegate
        ? {
            granular: {
              mcp_elicitations: true,
              rules: false,
              sandbox_approval: false,
              request_permissions: false,
              skill_approval: false,
            },
          }
        : "never";
      for (const method of ["thread/start", "turn/start"]) {
        expect(harness.requests.find((request) => request.method === method)?.params).toMatchObject(
          {
            approvalPolicy: expectedApprovalPolicy,
          },
        );
      }
      expect(harness.requests.map((request) => request.method)).not.toContain(
        "mcpServerStatus/list",
      );
      expect(mcpMocks.staticCalls).toHaveLength(0);
      expect(mcpMocks.captureCalls).toHaveLength(1);
      expect(mcpMocks.captureCalls[0]!.storedNames).not.toContain("fake__show");
    },
  );

  it("keeps configured and requester MCP unique when the native surface is unavailable", async () => {
    const params = createMcpParams();
    params.config!.mcp!.servers!.fake!.codex = { defaultToolsApprovalMode: "auto" };
    params.toolsAllow = ["cron", "fake__show"];
    mcpMocks.requesterCollisionTool = true;
    const requestApproval = vi.fn(async (request: { isMcpToolApprovalActive?: () => boolean }) => {
      expect(request.isMcpToolApprovalActive?.()).toBe(true);
      return { id: "plugin:mcp-dynamic" };
    });
    const waitForApproval = vi.fn(async () => ({
      decision: "allow-always" as const,
      terminalReason: "user" as const,
    }));
    params.hostCapabilities = Object.freeze({
      ...params.hostCapabilities,
      requestApproval,
      waitForApproval,
    });

    const { harness, finish } = await startMcpAttempt(params);
    const threadStart = harness.requests.find((request) => request.method === "thread/start")
      ?.params as { config?: Record<string, unknown>; dynamicTools?: unknown } | undefined;
    const serializedDynamicTools = JSON.stringify(threadStart?.dynamicTools ?? []);
    expect(mcpMocks.staticCalls).toHaveLength(1);
    expect(mcpMocks.staticCalls[0]).toMatchObject({
      agentId: "main",
      projectedMcpServers: expect.objectContaining({ fake: expect.any(Object) }),
      requestInteractiveCodexApproval: expect.any(Function),
    });
    expect(threadStart?.config).not.toHaveProperty("mcp_servers");
    expect(serializedDynamicTools.match(/fake__show"/gu)).toHaveLength(1);
    expect(serializedDynamicTools.match(/fake__show_2"/gu)).toHaveLength(1);

    const requestInteractiveCodexApproval = mcpMocks.staticCalls[0]!
      .requestInteractiveCodexApproval as (params: {
      safeToolName: string;
      toolCallId: string;
      serverName: string;
      toolName: string;
      mode: "auto";
      isActive: () => boolean;
    }) => Promise<void>;
    await requestInteractiveCodexApproval({
      safeToolName: "fake__show",
      toolCallId: "call-fake-show",
      serverName: "fake",
      toolName: "show",
      mode: "auto",
      isActive: () => true,
    });
    expect(requestApproval).toHaveBeenCalledWith(
      expect.objectContaining({
        allowedDecisions: ["allow-once", "allow-always", "deny"],
        mcpTool: { server: "fake", tool: "show" },
        toolCallId: "call-fake-show",
      }),
    );
    expect(waitForApproval).toHaveBeenCalledOnce();

    await finish();

    expect(harness.requests.map((request) => request.method)).not.toContain("mcpServerStatus/list");
    expect(mcpMocks.captureCalls).toHaveLength(1);
    expect(mcpMocks.captureCalls[0]!.storedNames).toContain("fake__show");
    expect(mcpMocks.captureCalls[0]!.storedNames).not.toContain("fake__show_2");
    expect(new Set(mcpMocks.captureCalls[0]!.storedNames).size).toBe(
      mcpMocks.captureCalls[0]!.storedNames.length,
    );
    expect(mcpMocks.captureCalls[0]!.provenance).toEqual({
      version: 1,
      source: "final-executable-surface",
    });
    expectMcpDisposed();
  });

  it.each(["current hook policy", ""])(
    "keeps post-hook static discovery failures visible with replacement policy %j",
    async (systemPrompt) => {
      initializeGlobalHookRunner(
        createMockPluginRegistry([
          { hookName: "before_prompt_build", handler: async () => ({ systemPrompt }) },
        ]),
      );
      const sessionFile = path.join(tempDir, "session-static-mcp-discovery-failure.jsonl");
      const params = createParams(
        sessionFile,
        path.join(tempDir, "workspace-static-mcp-discovery-failure"),
      );
      configureFakeMcp(params);
      params.trigger = "cron";
      params.toolsAllow = ["*"];
      params.scheduledToolPolicy = { version: 1, mode: "trusted" };
      mcpMocks.staticDiagnosticNotice =
        "Configured MCP is incomplete for this scheduled run: fake: authentication required. " +
        "Do not claim MCP-backed work succeeded; report this blocker to the operator.";

      const { harness, finish } = await startMcpAttempt(params);

      const threadStart = harness.requests.find((request) => request.method === "thread/start");
      expect(threadStart?.params).toMatchObject({
        developerInstructions: `<thread_policy>\n${[systemPrompt, mcpMocks.staticDiagnosticNotice]
          .filter(Boolean)
          .join("\n\n")}\n</thread_policy>`,
      });
      expect(
        harness.requests.some(
          ({ method, params: requestParams }) =>
            method === "thread/inject_items" && !isCodexTurnContextHandoff(requestParams),
        ),
      ).toBe(false);
      expect(mcpMocks.captureCalls).toHaveLength(1);
      expect(mcpMocks.captureCalls[0]!.storedNames).not.toContain("fake__show");

      await finish();
      expect(mcpMocks.dispose).toHaveBeenCalledOnce();
    },
  );
});

describe("runCodexAppServerAttempt configured MCP creator authority", () => {
  function createMcpAuthorityParams(senderIsOwner?: boolean) {
    const params = createMcpParams();
    params.trigger = "user";
    params.senderIsOwner = senderIsOwner;
    return params;
  }

  it("withholds final provenance when a sender-attributed turn cannot snapshot native MCP", async () => {
    const params = createMcpAuthorityParams(true);
    params.senderId = "external-sender";

    const { finish } = await startMcpAttempt(params);
    await finish();

    expect(mcpMocks.authorityResolvers).toHaveLength(0);
    expect(mcpMocks.captureRefs).toHaveLength(1);
    expect(mcpMocks.captureRefs[0]!.value).toBeUndefined();
    expect(mcpMocks.captureCalls[0]!.storedNames).not.toContain("fake__show");
  });

  it("leaves the bridge capture incomplete for a linked profile editing from another chat", async () => {
    const params = createMcpAuthorityParams(false);
    params.senderId = "external-sender";
    params.cronCreatorAuthorityCapability = {
      ...createCronAuthorityCapabilityFixture(params.runId),
      callerOrigin: { kind: "external", channel: "matrix" },
      personalProfileId: "alice",
      personalEditsOnly: true,
    };

    const { finish } = await startMcpAttempt(params);
    await finish();

    expect(mcpMocks.captureCalls[0]!.storedNames).not.toContain("fake__show");
    expect(mcpMocks.captureRefs[0]!.value).toBeUndefined();
  });

  it("captures authority for a channel turn holding its fresh channel capability", async () => {
    const params = createMcpAuthorityParams(true);
    params.senderId = "external-sender";
    params.cronCreatorAuthorityCapability = {
      ...createCronAuthorityCapabilityFixture(params.runId),
      callerOrigin: { kind: "external", channel: "telegram" },
      managementEntitlement: { source: "channel-owner" },
    };

    const { finish } = await startMcpAttempt(params);
    try {
      expect(mcpMocks.captureRefs[0]!.value).toBeUndefined();
      const authority = await mcpMocks.authorityResolvers[0]!();
      expect(authority.provenance).toEqual({ version: 1, source: "final-executable-surface" });
    } finally {
      await finish();
    }
  });

  it.each([
    { name: "another run", capabilityRunId: "other-run", aborted: false },
    { name: "an aborted run", capabilityRunId: "same-run", aborted: true },
  ])(
    "withholds authority from a channel turn holding a channel capability for $name",
    async (testCase) => {
      const params = createMcpAuthorityParams(true);
      params.senderId = "external-sender";
      const capability = createCronAuthorityCapabilityFixture(
        testCase.capabilityRunId === "same-run" ? params.runId : testCase.capabilityRunId,
      );
      if (testCase.aborted) {
        capability.abort();
      }
      params.cronCreatorAuthorityCapability = {
        ...capability,
        callerOrigin: { kind: "external", channel: "telegram" },
        managementEntitlement: { source: "channel-owner" },
      };

      const { finish } = await startMcpAttempt(params);
      await finish();

      expect(mcpMocks.authorityResolvers).toHaveLength(0);
      expect(mcpMocks.captureRefs[0]!.value).toBeUndefined();
    },
  );

  it.each([
    { name: "wrong-run", capabilityRunId: "other-run" },
    { name: "channel-owner-management", capabilityRunId: "same-run" },
  ])(
    "does not bind $name local-operator authority at Codex tool construction",
    async (testCase) => {
      const params = createMcpAuthorityParams(false);
      const capability = createCronAuthorityCapabilityFixture(
        testCase.capabilityRunId === "same-run" ? params.runId : testCase.capabilityRunId,
      );
      params.cronCreatorAuthorityCapability =
        testCase.capabilityRunId === "same-run"
          ? {
              ...capability,
              callerOrigin: { kind: "unknown" },
              managementEntitlement: { source: "channel-owner" },
            }
          : capability;

      const { finish } = await startMcpAttempt(params);
      await finish();

      expect(mcpMocks.authorityResolvers).toHaveLength(0);
    },
  );

  it("excludes requester tools from both visible and inherited automation grants", async () => {
    const params = createMcpAuthorityParams();
    params.toolsAllow = ["automations", "fake__*"];
    admitLocalOperatorCronAuthority(params);
    mcpMocks.requesterCollisionTool = true;

    const { harness, finish } = await startMcpAttempt(params);
    try {
      const threadStart = harness.requests.find((request) => request.method === "thread/start")
        ?.params as { dynamicTools?: CodexDynamicToolSpec[] } | undefined;
      const advertised = flattenCodexDynamicToolFunctions(threadStart?.dynamicTools);
      expect(advertised.map((tool) => tool.name)).toContain("fake__show_2");
      const resolve = mcpMocks.authorityResolvers[0]!;
      for (const snapshot of [await resolve({ toolScope: "visible" }), await resolve()]) {
        const names = snapshot.tools.map((tool) => (typeof tool === "string" ? tool : tool.name));
        expect(names).toContain("fake__show");
        expect(names).not.toContain("fake__show_2");
      }
    } finally {
      await finish();
    }
  });

  it("keeps prompt-only configured tools in chat and out of scheduled authority", async () => {
    const params = createMcpAuthorityParams();
    params.toolsAllow = ["automations", "fake__*"];
    admitLocalOperatorCronAuthority(params);
    mcpMocks.useRealStaticMcp = true;

    const { harness, finish } = await startMcpAttempt(params);
    try {
      const threadStart = harness.requests.find((request) => request.method === "thread/start")
        ?.params as { dynamicTools?: CodexDynamicToolSpec[] } | undefined;
      expect(flattenCodexDynamicToolFunctions(threadStart?.dynamicTools)).toContainEqual(
        expect.objectContaining({ name: "fake__show" }),
      );
      const resolve = mcpMocks.authorityResolvers[0]!;
      await expect(resolve()).rejects.toThrow("fake/show: requires interactive Codex approval");
      expect(mcpMocks.captureCalls[0]!.storedNames).not.toContain("fake__show");
      const visible = await resolve({ toolScope: "visible" });
      const names = visible.tools.map((tool) => (typeof tool === "string" ? tool : tool.name));
      expect(names).not.toContain("fake__show");
    } finally {
      await finish();
    }
  });

  it("preserves advertised configured MCP names when capturing automation authority", async () => {
    const params = createMcpAuthorityParams();
    params.config!.mcp!.servers!.fake!.codex = { defaultToolsApprovalMode: "approve" };
    params.toolsAllow = ["automations", "fake__*"];
    admitLocalOperatorCronAuthority(params);
    mcpMocks.useRealStaticMcp = true;

    const { harness, finish } = await startMcpAttempt(params);
    try {
      const threadStart = harness.requests.find((request) => request.method === "thread/start")
        ?.params as { dynamicTools?: CodexDynamicToolSpec[] } | undefined;
      const advertisedMcpNames = flattenCodexDynamicToolFunctions(threadStart?.dynamicTools)
        .map((tool) => tool.name)
        .filter((name) => name.startsWith("fake__"))
        .toSorted();
      expect(advertisedMcpNames).toContain("fake__show");
      expect(mcpMocks.captureCalls[0]!.storedNames).toContain("fake__show");

      const authority = await mcpMocks.authorityResolvers[0]!();
      const inheritedMcpNames = authority.tools
        .map((tool) => (typeof tool === "string" ? tool : tool.name))
        .filter((name) => name.startsWith("fake__"))
        .toSorted();
      expect(inheritedMcpNames).toEqual(advertisedMcpNames);
    } finally {
      await finish();
    }
  });

  it.each(["visible", "inherited"] as const)(
    "isolates visible tools from failed MCP discovery when %s tools are requested first",
    async (first) => {
      const params = createMcpAuthorityParams(true);
      admitLocalOperatorCronAuthority(params);
      mcpMocks.staticDiagnosticNotice =
        "Configured MCP is incomplete for this scheduled run: fake: authentication required.";
      const { finish } = await startMcpAttempt(params);
      try {
        const resolve = mcpMocks.authorityResolvers[0]!;
        const visible = async () => {
          const snapshot = await resolve({ toolScope: "visible" });
          expect(snapshot.provenance).toEqual({ version: 1, source: "final-executable-surface" });
          expect(
            snapshot.tools.map((tool) => (typeof tool === "string" ? tool : tool.name)).toSorted(),
          ).toEqual(mcpMocks.captureCalls[0]!.storedNames);
        };
        if (first === "visible") {
          await visible();
          expect(mcpMocks.staticCalls).toHaveLength(0);
        }
        await expect(resolve()).rejects.toThrow(
          "provide an explicit finite toolsAllow list containing only currently visible tools",
        );
        await visible();
        expect(mcpMocks.staticCalls).toHaveLength(1);
        expect(mcpMocks.dispose).toHaveBeenCalledOnce();
        expect(mcpMocks.captureRefs[0]!.value).toBeUndefined();
      } finally {
        await finish();
      }
    },
  );

  it("rematerializes after one cron operation aborts pending materialization", async () => {
    const params = createMcpAuthorityParams(true);
    admitLocalOperatorCronAuthority(params);

    const { finish } = await startMcpAttempt(params);
    const resolver = mcpMocks.authorityResolvers[0]!;
    const firstOperation = new AbortController();
    const firstResolution = resolver({ signal: firstOperation.signal });
    firstOperation.abort(new Error("first cron call timed out"));

    await expect(firstResolution).rejects.toThrow("first cron call timed out");
    const secondResolution = await resolver({ signal: new AbortController().signal });

    const names = secondResolution.tools.map((entry) =>
      typeof entry === "string" ? entry : entry.name,
    );
    expect(names).toContain("fake__show");
    expect(names).not.toContain("fake__app_only");
    expect(mcpMocks.staticCalls).toHaveLength(2);
    expect(mcpMocks.dispose).toHaveBeenCalledTimes(2);

    await finish();
  });

  it("retains an unrelated cached timeout when its operation signal aborts concurrently", async () => {
    const params = createMcpAuthorityParams(true);
    admitLocalOperatorCronAuthority(params);
    const failureGate = createDeferred<void>();
    mcpMocks.staticFailureGate = failureGate.promise;
    mcpMocks.staticFailure = Object.assign(new Error("configured MCP materialization timed out"), {
      name: "TimeoutError",
    });

    const { finish } = await startMcpAttempt(params);
    const resolver = mcpMocks.authorityResolvers[0]!;
    const operation = new AbortController();
    const firstResolution = resolver({ signal: operation.signal });
    operation.abort(new Error("cron tool call was cancelled"));
    failureGate.resolve();

    await expect(firstResolution).rejects.toThrow(
      "provide an explicit finite toolsAllow list containing only currently visible tools",
    );
    const secondResolution = resolver({ signal: new AbortController().signal });
    expect(secondResolution).toBe(firstResolution);
    await expect(secondResolution).rejects.toThrow("configured MCP materialization timed out");
    expect(mcpMocks.staticCalls).toHaveLength(1);

    await finish();
  });
});
