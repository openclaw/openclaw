import "./run-attempt.configured-mcp.test-support.js";
import { getEventListeners } from "node:events";
import path from "node:path";
import { invokeNativeHookRelay } from "openclaw/plugin-sdk/agent-harness-runtime";
import { openFileBackedSessionManagerForTest } from "openclaw/plugin-sdk/agent-runtime-test-contracts";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { initializeGlobalHookRunner } from "openclaw/plugin-sdk/hook-runtime";
import { createMockPluginRegistry } from "openclaw/plugin-sdk/plugin-test-runtime";
import { describe, expect, it, vi } from "vitest";
import { codexAppInventoryResponse } from "./app-inventory.test-helpers.js";
import * as attemptContext from "./attempt-context.js";
import { createCronAuthorityCapabilityFixture } from "./codex-app-server.test-fixtures.js";
import * as dynamicTools from "./dynamic-tools.js";
import {
  appInfo,
  appSummary,
  curatedPlugin,
  pluginDetail,
  pluginInstalled,
  pluginSummary,
} from "./plugin-inventory.test-helpers.js";
import {
  flattenCodexDynamicToolFunctions,
  isJsonObject,
  type CodexDynamicToolSpec,
} from "./protocol.js";
import { itemNotification } from "./protocol.test-helpers.js";
import { CodexAppServerLocalRequestCancellationError } from "./rpc-error.js";
import {
  assistantMessage,
  createParams,
  createTestParams,
  createStartedThreadHarness,
  extractRelayIdFromThreadRequest,
  runCodexAppServerAttempt,
  tempDir,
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
  await run.waitForTurnAccepted();
  return {
    harness,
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
  it.each([
    "connected",
    "disconnected",
    "native-only",
    "timeout",
    "inactive-sibling",
    "unreadable-sibling",
  ] as const)(
    "preserves native plugin MCP approval policy with %s inventory while scheduled hosted apps are disabled",
    async (inventory) => {
      const params = createMcpParams(["*"]);
      params.trigger = "cron";
      params.scheduledToolPolicy = { version: 1, mode: "trusted" };
      const hasSibling = inventory === "inactive-sibling" || inventory === "unreadable-sibling";
      const notes = pluginSummary("notes", {
        installed: true,
        enabled: inventory === "unreadable-sibling",
        availability: inventory === "inactive-sibling" ? "DISABLED_BY_ADMIN" : "AVAILABLE",
      });
      const harness = createStartedThreadHarness(async (method, requestParams) => {
        if (method === "plugin/installed") {
          if (inventory === "timeout") {
            throw new CodexAppServerLocalRequestCancellationError(method, "timed out", true);
          }
          return pluginInstalled([
            pluginSummary("calendar", { installed: true, enabled: true }),
            ...(hasSibling ? [notes] : []),
          ]);
        }
        if (method === "plugin/read") {
          if (isJsonObject(requestParams) && requestParams.pluginName === "notes") {
            if (inventory === "unreadable-sibling") {
              throw new Error("Fixture plugin details are unreadable");
            }
            const detail = pluginDetail("notes", [], { mcpServers: ["notes-mcp"] });
            return { plugin: { ...detail.plugin, summary: notes } };
          }
          return pluginDetail(
            "calendar",
            inventory === "native-only" ? [] : [appSummary("calendar-app")],
            {
              mcpServers: ["calendar-mcp"],
            },
          );
        }
        if (method === "app/installed" || method === "app/read") {
          return codexAppInventoryResponse(method, [
            appInfo("calendar-app", inventory === "connected"),
          ]);
        }
        return undefined;
      });
      const run = runCodexAppServerAttempt(params, {
        pluginConfig: {
          appServer: { approvalPolicy: "never", sandbox: "danger-full-access" },
          codexPlugins: {
            enabled: true,
            plugins: {
              calendar: curatedPlugin("calendar", { allow_destructive_actions: hasSibling }),
              ...(hasSibling
                ? { notes: curatedPlugin("notes", { allow_destructive_actions: true }) }
                : {}),
            },
          },
        },
      });
      await harness.waitForMethod("turn/start");
      try {
        expect(
          harness.requests.find((request) => request.method === "thread/start")?.params,
        ).toMatchObject({ config: { "features.apps": false } });
        const requestApproval = async (pluginId: string) => {
          const item = {
            id: `${pluginId}-call`,
            type: "mcpToolCall",
            server: `${pluginId}-mcp`,
            tool: "edit",
            arguments: {},
            pluginId,
          };
          await harness.notify(itemNotification("item/started", { ...item, status: "inProgress" }));
          const response = await harness.handleServerRequest({
            id: `${pluginId}-approval`,
            method: "mcpServer/elicitation/request",
            params: {
              threadId: "thread-1",
              turnId: "turn-1",
              serverName: item.server,
              mode: "form",
              message: "Approve this action?",
              _meta: { codex_approval_kind: "mcp_tool_call" },
              requestedSchema: { type: "object", properties: {} },
            },
          });
          await harness.notify(
            itemNotification("item/completed", { ...item, status: "completed" }),
          );
          return response;
        };
        await expect(requestApproval("calendar")).resolves.toMatchObject({
          action: hasSibling ? "accept" : "decline",
        });
        if (hasSibling) {
          await expect(requestApproval("notes")).resolves.toMatchObject({ action: "decline" });
        }
        const configured = await harness.handleServerRequest({
          id: "configured-mcp-call",
          method: "item/tool/call",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            callId: "configured-mcp-call",
            namespace: null,
            tool: "fake__show",
            arguments: {},
          },
        });
        expect(configured).toMatchObject({ success: true });
        expect(mcpMocks.staticToolExecutes[0]).toHaveBeenCalledOnce();
      } finally {
        await harness.completeTurn({ threadId: "thread-1", turnId: "turn-1" });
        await expect(run).resolves.toBeDefined();
      }
    },
  );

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
    { name: "all tools", appTools: ["*"], needsAppRecovery: true },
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
          | {
              developerInstructions?: string;
              dynamicTools?: CodexDynamicToolSpec[];
              config?: Record<string, unknown>;
            }
          | undefined;
        expect(threadStart).toMatchObject({
          config: {
            "features.apps": false,
            apps: { _default: { enabled: false } },
          },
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

  it.each([undefined, false])(
    "disables scheduled hosted apps without a saved grant (recovery marker=%s)",
    async (recoveryRequired) => {
      const params = createMcpParams(["*"]);
      params.trigger = "cron";
      params.scheduledToolPolicy = { version: 1, mode: "trusted" };
      params.scheduledRuntimeAuthorityRecoveryRequired = recoveryRequired;
      const { harness, finish } = await startMcpAttempt(params);
      try {
        expect(
          harness.requests.find((request) => request.method === "thread/start")?.params,
        ).toMatchObject({
          config: {
            "features.apps": false,
            apps: { _default: { enabled: false } },
          },
        });
      } finally {
        await finish();
      }
    },
  );

  it("keeps full native tools while disabling inherited scheduled app access", async () => {
    const params = createMcpParams(["*"]);
    params.pluginHarnessToolPolicySafeDeniedTools = ["_openclaw_scheduled_hosted_apps"];
    const { harness, finish } = await startMcpAttempt(params);
    try {
      expect(
        harness.requests.find((request) => request.method === "thread/start")?.params,
      ).toMatchObject({
        config: {
          "features.apps": false,
          "features.code_mode": { enabled: true },
          apps: { _default: { enabled: false } },
        },
      });
    } finally {
      await finish();
    }
  });

  it("runs a text-only automation when managed Codex allows only never approvals", async () => {
    const params = createTestParams();
    params.trigger = "cron";
    params.toolsAllow = ["*"];
    params.scheduledToolPolicy = { version: 1, mode: "trusted" };
    const harness = createStartedThreadHarness(async (method, requestParams) => {
      if (method === "configRequirements/read") {
        return { requirements: { allowedApprovalPolicies: ["never"] } };
      }
      if (method === "turn/start") {
        if (!isJsonObject(requestParams) || requestParams.approvalPolicy !== "never") {
          throw new Error("managed Codex approval policy must be never");
        }
      }
      return undefined;
    });
    const run = runCodexAppServerAttempt(params, {
      pluginConfig: { appServer: { approvalPolicy: "never", sandbox: "danger-full-access" } },
    });
    await run.waitForTurnAccepted();
    expect(
      harness.requests.find((request) => request.method === "thread/start")?.params,
    ).toMatchObject({
      approvalPolicy: "never",
    });
    await harness.completeTurn({ threadId: "thread-1", turnId: "turn-1" });
    await expect(run).resolves.toBeDefined();
  });

  it.each(["requirements", "managed file", "MDM"] as const)(
    "rejects %s that enable scheduled apps without a saved grant",
    async (source) => {
      const params = createMcpParams(["*"]);
      params.trigger = "cron";
      params.scheduledToolPolicy = { version: 1, mode: "trusted" };
      const harness = createStartedThreadHarness(async (method) => {
        if (method === "configRequirements/read") {
          return {
            requirements:
              source === "requirements" ? { featureRequirements: { apps: true } } : null,
          };
        }
        if (method === "config/read" && source !== "requirements") {
          const metadata = {
            name:
              source === "managed file"
                ? {
                    type: "legacyManagedConfigTomlFromFile",
                    file: "/fixture/managed_config.toml",
                  }
                : { type: "legacyManagedConfigTomlFromMdm" },
            version: "sha256:managed-apps-enabled",
          };
          const config = { features: { apps: true }, apps: { calendar: { enabled: true } } };
          return {
            config,
            origins: { "features.apps": metadata },
            layers: [{ ...metadata, config }],
          };
        }
        if (method === "thread/start" || method === "thread/resume") {
          throw new Error("unexpected scheduled thread start");
        }
        return undefined;
      });
      await expect(
        runCodexAppServerAttempt(params, {
          pluginConfig: { codexPlugins: { enabled: true, allow_all_plugins: true } },
        }),
      ).rejects.toThrow("reauthorize the automation from a fresh owner turn");
      expect(harness.requests.map((request) => request.method)).not.toContain("thread/start");
      expect(harness.requests.map((request) => request.method)).not.toContain("thread/resume");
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
        const item = {
          id: `ordinary-${serverName}`,
          type: "mcpToolCall",
          server: serverName,
          tool: "show",
          arguments: {},
          status: "inProgress",
          pluginId: null,
        };
        await harness.notify(itemNotification("item/started", item));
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
        await harness.notify(itemNotification("item/completed", { ...item, status: "completed" }));
      }
      if (testCase.delegate) {
        const item = {
          id: "unadmitted-native",
          type: "mcpToolCall",
          server: "outside",
          tool: "write",
          arguments: {},
          status: "inProgress",
          pluginId: "outside@fixture",
        };
        await harness.notify(itemNotification("item/started", item));
        await expect(
          harness.handleServerRequest({
            id: "outside-approval",
            method: "mcpServer/elicitation/request",
            params: {
              threadId: "thread-1",
              turnId: "turn-1",
              serverName: item.server,
              mode: "form",
              _meta: { codex_approval_kind: "mcp_tool_call" },
              requestedSchema: { type: "object", properties: {} },
            },
          }),
        ).resolves.toMatchObject({ action: "decline" });
        await harness.notify(itemNotification("item/completed", { ...item, status: "completed" }));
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

  it.each([
    { explicitlyDisabled: true, scheduled: false, sandbox: "danger-full-access" },
    { explicitlyDisabled: false, scheduled: false, sandbox: "danger-full-access" },
    { explicitlyDisabled: false, scheduled: true, sandbox: "danger-full-access" },
    { explicitlyDisabled: true, scheduled: false, sandbox: "workspace-write" },
    { explicitlyDisabled: false, scheduled: true, sandbox: "workspace-write" },
  ] as const)(
    "handles received MCP approvals (native plugins explicitly disabled=$explicitlyDisabled, scheduled=$scheduled, sandbox=$sandbox)",
    async ({ explicitlyDisabled, scheduled, sandbox }) => {
      const params = createMcpParams(scheduled ? ["*"] : undefined);
      if (scheduled || explicitlyDisabled) {
        delete params.config!.mcp!.servers!.fake!.codex;
      }
      if (scheduled) {
        params.trigger = "cron";
        params.scheduledToolPolicy = { version: 1, mode: "trusted" };
      }
      const requestApproval = vi.fn(async () => ({ id: "plugin:unverified" }));
      const waitForApproval = vi.fn(async () => ({
        decision: "allow-once" as const,
        terminalReason: undefined,
      }));
      params.hostCapabilities = Object.freeze({
        ...params.hostCapabilities,
        requestApproval,
        waitForApproval,
      });
      const { harness, finish } = await startMcpAttempt(params, {
        pluginConfig: {
          appServer: { approvalPolicy: "never", sandbox },
          ...(explicitlyDisabled ? { codexPlugins: { enabled: false } } : {}),
        },
      });
      try {
        for (const method of ["thread/start", "turn/start"]) {
          expect(
            harness.requests.find((request) => request.method === method)?.params,
          ).toMatchObject({
            approvalPolicy:
              scheduled || explicitlyDisabled ? "never" : { granular: { mcp_elicitations: true } },
          });
        }
        const relayId = extractRelayIdFromThreadRequest(
          harness.requests.find((request) => request.method === "thread/start")?.params,
        );
        await expect(
          invokeNativeHookRelay({
            provider: "codex",
            relayId,
            event: "permission_request",
            rawPayload: {
              hook_event_name: "PermissionRequest",
              session_id: "thread-1",
              turn_id: "turn-1",
              tool_name: "mcp__native__show",
              tool_use_id: "hook-approval",
              tool_input: {},
            },
          }),
        ).resolves.toEqual({ stdout: "", stderr: "", exitCode: 0 });
        expect(requestApproval).not.toHaveBeenCalled();
        const requiresUser = !explicitlyDisabled && !scheduled;
        const approval = {
          threadId: "thread-1",
          turnId: "turn-1",
          serverName: "native",
          mode: "form",
          _meta: { codex_approval_kind: "mcp_tool_call" },
          requestedSchema: { type: "object", properties: {} },
        };
        await expect(
          harness.handleServerRequest({
            id: "unverified-approval",
            method: "mcpServer/elicitation/request",
            params: approval,
          }),
        ).resolves.toMatchObject({ action: requiresUser ? "accept" : "decline" });
        expect(requestApproval).toHaveBeenCalledTimes(requiresUser ? 1 : 0);
        const item = {
          id: "standalone-native",
          type: "mcpToolCall",
          server: "native",
          tool: "show",
          arguments: {},
          status: "inProgress",
          pluginId: null,
        };
        await harness.notify(itemNotification("item/started", item));
        await expect(
          harness.handleServerRequest({
            id: "standalone-approval",
            method: "mcpServer/elicitation/request",
            params: approval,
          }),
        ).resolves.toMatchObject({ action: "accept" });
        expect(requestApproval).toHaveBeenCalledTimes(
          Number(requiresUser) + Number(sandbox === "workspace-write"),
        );
      } finally {
        await finish();
      }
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
    expect(mcpMocks.captureCalls[0]!.storedNames).toEqual(
      expect.arrayContaining(["fake__show", "fake__show_2"]),
    );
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

  it("offers explicit finite tools when inherited configured MCP discovery is incomplete", async () => {
    const params = createMcpAuthorityParams(true);
    admitLocalOperatorCronAuthority(params);
    mcpMocks.staticDiagnosticNotice =
      "Configured MCP is incomplete for this scheduled run: fake: authentication required.";

    const { finish } = await startMcpAttempt(params);

    await expect(mcpMocks.authorityResolvers[0]!()).rejects.toThrow(
      "provide an explicit finite toolsAllow list containing only currently visible tools",
    );
    expect(mcpMocks.dispose).toHaveBeenCalledOnce();

    await finish();
  });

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
