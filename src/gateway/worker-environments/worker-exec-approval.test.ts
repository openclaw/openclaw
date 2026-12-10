import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  WORKER_EXEC_REVIEW_ENV_ORIGIN_PROTOCOL_FEATURE,
  type WorkerExecApprovalResponseFrame,
} from "../../../packages/gateway-protocol/src/schema/worker-exec-approval.js";
import { WORKER_EXEC_DEFAULTS_PROTOCOL_FEATURE } from "../../../packages/gateway-protocol/src/schema/worker-gateway-tool.js";
import {
  WORKER_TOOL_ADMISSION_INTERACTIVE_PROTOCOL_FEATURE,
  WORKER_TOOL_ADMISSION_PROTOCOL_FEATURE,
  validateWorkerToolAdmissionParams,
} from "../../../packages/gateway-protocol/src/schema/worker-tool-admission.js";
import { validateWorkerToolAdmissionResponseFrame } from "../../../packages/gateway-protocol/src/worker-response-validators.js";
import { createDeferred } from "../../../test/helpers/promise.js";
import {
  rewrapToolWithBeforeToolCallHook,
  wrapToolWithBeforeToolCallHook,
} from "../../agents/agent-tools.before-tool-call.js";
import { resetProcessRegistryForTests } from "../../agents/bash-process-registry.test-support.js";
import { createEmptyPreparedModelRuntimeFixture } from "../../agents/embedded-agent-runner/model.fixture.test-support.js";
import { createEmptyAgentDiscoveryStores } from "../../agents/embedded-agent-runner/model.js";
import type { ExecApprovalTransport } from "../../agents/exec-approval-transport.js";
import { prepareCoreToolPolicy } from "../../agents/prepared-tool-surface.js";
import * as completion from "../../agents/simple-completion-runtime.js";
import { makeAgentAssistantMessage } from "../../agents/test-helpers/agent-message-fixtures.js";
import { makeProviderModelFixture } from "../../agents/test-helpers/provider-model-fixture.js";
import { collectToolAuditEvents } from "../../agents/tool-attempt-events.test-support.js";
import { createToolSurfacePresentationForTest } from "../../agents/tool-surface-plan.test-support.js";
import { hasInProcessGatewayToolCaller } from "../../agents/tools/gateway-caller-availability.js";
import { callGatewayTool } from "../../agents/tools/gateway.js";
import { configureExecutionDecisionWorkSink } from "../../audit/execution-decision-work.js";
import { createExecutionIdentityAdmissionToken } from "../../audit/execution-identity-admission.js";
import { configureRuntimeActionDecisionSink } from "../../audit/runtime-action-decision.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  registerAgentRunDelegatedAuthorityClosedHandler,
  validateAgentRunDelegatedAuthority,
} from "../../infra/agent-run-registry.js";
import { saveExecApprovals } from "../../infra/exec-approvals-store.test-support.js";
import type { PluginApprovalRequestPayload } from "../../infra/plugin-approvals.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../plugins/hook-runner-global.js";
import { addTestHook } from "../../plugins/hooks.test-fixtures.js";
import { createEmptyPluginMetadataSnapshot } from "../../plugins/plugin-metadata-empty.test-support.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import type { PluginHookBeforeToolCallEvent, PluginHookToolContext } from "../../plugins/types.js";
import { createProcessSupervisor } from "../../process/supervisor/supervisor.js";
import type { ProcessSupervisor } from "../../process/supervisor/types.js";
import { createWorkerExecApprovalTransport } from "../../worker/worker-exec-approval.js";
import {
  createWorkerPlacementTools,
  WORKER_TOOL_CONFIG,
} from "../../worker/worker-placement-tools.js";
import { createWorkerToolAdmission } from "../../worker/worker-tool-admission.js";
import { createPreparedTestApprovalManager } from "../exec-approval-manager.test-support.js";
import { createChatRunState } from "../server-chat-state.js";
import { cancelAgentRuntimeBoundApprovals } from "../server-methods/approval-run-cancellation.js";
import { createExecApprovalHandlers } from "../server-methods/exec-approval.js";
import { createPluginApprovalHandlers } from "../server-methods/plugin-approval.js";
import type {
  GatewayRequestContext,
  GatewayRequestHandlerOptions,
} from "../server-methods/types.js";
import { createContext } from "../server-plugin-in-process-dispatch.test-support.js";
import { buildWorkerHello } from "../server/ws-connection/worker-connection-frames.js";
import * as support from "./service.test-support.js";
import { createWorkerExecApprovalOwner } from "./worker-exec-approval.js";
import { createWorkerGatewayToolRuntime } from "./worker-gateway-tool-runtime.js";
import { bindWorkerTurnPlacementToolAdmission } from "./worker-tool-admission.js";
import { resolveWorkerToolAuthority } from "./worker-tool-authority.js";

const spawn = vi.hoisted(() => vi.fn<ProcessSupervisor["spawn"]>());
// mock-isolation: Record the real process boundary without replacing execution.
vi.mock("../../process/supervisor/index.js", () => ({
  getProcessSupervisor: () => ({ spawn }),
}));
vi.mock("../../agents/tools/gateway.js", async (importOriginal) => {
  const gateway = await importOriginal<typeof import("../../agents/tools/gateway.js")>();
  return {
    ...gateway,
    callGatewayTool: vi.fn((...args: Parameters<typeof gateway.callGatewayTool>) => {
      if (args[0] === "plugin.approval.request" && hasInProcessGatewayToolCaller()) {
        return gateway.callGatewayTool(...args);
      }
      throw new Error("Worker attempted a transport Gateway connection");
    }),
  };
});

support.setupWorkerEnvironmentServiceSuite();

const reviewerModel = makeProviderModelFixture({
  provider: "openrouter",
  id: "reviewer",
  api: "openai-completions",
  baseUrl: "https://example.invalid/v1",
});

function reviewerResponse() {
  return makeAgentAssistantMessage({
    api: reviewerModel.api,
    provider: reviewerModel.provider,
    model: reviewerModel.id,
    content: [{ type: "text", text: '{"decision":"allow","risk":"low","rationale":"fixture"}' }],
  });
}

describe.skipIf(process.platform === "win32")("worker exec approval boundary", () => {
  let supervisor: ReturnType<typeof createProcessSupervisor>;
  beforeEach(() => {
    for (const name of ["HOME", "USERPROFILE", "OPENCLAW_HOME", "ZDOTDIR"]) {
      vi.stubEnv(name, support.testState.root);
    }
    vi.stubEnv("PATH", "/usr/bin:/bin");
    vi.stubEnv("SHELL", "/bin/sh");
    vi.stubEnv("OPENCLAW_EXEC_SHELL_SNAPSHOT", "0");
    saveExecApprovals({
      version: 1,
      defaults: { security: "allowlist", ask: "on-miss", askFallback: "deny" },
      agents: {},
    });
    resetProcessRegistryForTests();
    supervisor = createProcessSupervisor();
    spawn.mockReset().mockImplementation((input) => supervisor.spawn(input));
    vi.mocked(callGatewayTool).mockClear();
    vi.spyOn(completion, "acquireSimpleCompletionModelForAgent").mockResolvedValue({
      selection: {
        provider: reviewerModel.provider,
        modelId: reviewerModel.id,
        agentDir: "/agent",
      },
      model: reviewerModel,
      auth: { apiKey: "synthetic-reviewer", mode: "api-key", source: "fixture" },
      [Symbol.asyncDispose]: async () => {},
    });
    vi.spyOn(completion, "completeWithPreparedSimpleCompletionModel").mockResolvedValue(
      reviewerResponse(),
    );
  });
  afterEach(async () => {
    await supervisor.shutdown();
    resetProcessRegistryForTests();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  async function fixture(
    options: {
      alterResponse?: (frame: WorkerExecApprovalResponseFrame) => void;
      alterExecution?: (transport: ExecApprovalTransport) => ExecApprovalTransport;
      mode?: "auto" | "ask";
      config?: OpenClawConfig;
      nodeExecution?: Parameters<typeof createWorkerPlacementTools>[0]["nodeExecution"];
      github?: Parameters<typeof createWorkerPlacementTools>[0]["github"];
      gatewayContext?: GatewayRequestContext;
      token?: Parameters<typeof support.placementHarness>[4];
      turnSource?: Parameters<typeof createWorkerExecApprovalOwner>[0]["turnSource"];
    } = {},
  ) {
    const h = await support.placementHarness(
      "exec-worker",
      "exec-session",
      {
        resolveGatewayContext: options.gatewayContext ? () => options.gatewayContext : undefined,
      },
      undefined,
      options.token,
    );
    const exec = {
      host: "gateway",
      mode: options.mode ?? "auto",
      security: "allowlist",
      ask: options.mode === "ask" ? "always" : "on-miss",
    } as const;
    const placement = { agentId: "main", sessionKey: `agent:main:${h.identity.sessionId}` };
    const turn = {
      ...placement,
      sessionId: h.identity.sessionId!,
      runId: h.identity.runId!,
      sessionFile: path.join(support.testState.root, "session.jsonl"),
      workspaceDir: support.testState.root,
      prompt: "Print the worker marker.",
      timeoutMs: 30_000,
      config: options.config,
    };
    const policy = options.config
      ? (
          await resolveWorkerToolAuthority({
            modelRef: { provider: reviewerModel.provider, model: reviewerModel.id },
            placement,
            turn,
            assertCurrent: h.source.receiptAuthority,
          })
        ).policy
      : prepareCoreToolPolicy({});
    const runtime = createWorkerGatewayToolRuntime({
      assertCurrent: h.source.receiptAuthority,
      signal: new AbortController().signal,
      prepare: async () => ({
        tools,
        policy,
        presentation: createToolSurfacePresentationForTest(),
      }),
    });
    const execApproval = createWorkerExecApprovalOwner({
      exec,
      config: {},
      agentId: "main",
      signal: new AbortController().signal,
      turnSource: options.turnSource,
      transcript: () => ({
        entries: [{ kind: "user", origin: "operator", text: "Print the worker marker." }],
        omittedEntries: 0,
        truncated: false,
      }),
    });
    h.bindCapabilities({ toolSurface: runtime, execApproval });
    const identity = {
      ...h.identity,
      protocolFeatures: [
        ...h.identity.protocolFeatures,
        WORKER_EXEC_REVIEW_ENV_ORIGIN_PROTOCOL_FEATURE,
        ...(options.config ? [WORKER_EXEC_DEFAULTS_PROTOCOL_FEATURE] : []),
      ],
    };
    const client = {
      state: { kind: "ready", hello: buildWorkerHello(identity) } as const,
      captureExecApprovalAuthority: () => h.source.receiptAuthority,
      requestExecApproval: async (
        request: Parameters<typeof h.workerService.execApproval>[1],
      ): Promise<WorkerExecApprovalResponseFrame> => {
        const outcome = await h.workerService.execApproval(h.identity, request);
        const frame: WorkerExecApprovalResponseFrame = {
          type: "res",
          id: "exec-response",
          ok: true,
          payload: outcome.result,
        };
        options.alterResponse?.(frame);
        return frame;
      },
    };
    const tools = createWorkerPlacementTools({
      policy,
      github: options.github,
      nodeExecution: options.nodeExecution,
      cwd: support.testState.root,
      containmentRoot: support.testState.root,
      execAuthority: exec,
      agentId: "main",
      sessionKey: `worker:${h.identity.sessionId}`,
      sessionId: h.identity.sessionId!,
      runId: h.identity.runId!,
      createApprovalTransport: (toolCallId, signal) => {
        const transport = createWorkerExecApprovalTransport(client, toolCallId, signal, true);
        return options.alterExecution?.(transport) ?? transport;
      },
    });
    const tool = tools.find((entry) => entry.name === "exec");
    if (!tool) {
      throw new Error("Worker exec tool was not constructed");
    }
    return { ...h, identity, tool, runtime, turn, placement };
  }

  it("reviews worker exec on the Gateway and runs the node-admitted tool with the Agent timeout", async () => {
    using audit = collectToolAuditEvents();
    await using toolDirs = await fs.mkdtempDisposable(path.join(os.tmpdir(), "worker-tools-"));
    const admitted = path.join(toolDirs.path, "node-admitted");
    const other = path.join(toolDirs.path, "gateway-only");
    for (const [dir, marker] of [
      [admitted, "worker-approved"],
      [other, "wrong-tool"],
    ] as const) {
      await fs.mkdir(dir);
      await fs.writeFile(path.join(dir, "worker-marker"), `#!/bin/sh\necho ${marker}\n`, {
        mode: 0o755,
      });
    }
    let transport: ExecApprovalTransport | undefined;
    const { identity, runtime, tool } = await fixture({
      alterExecution: (created) => (transport ??= created),
      config: {
        tools: {
          exec: {
            host: "gateway",
            timeoutSeconds: 30,
            backgroundMs: 5_000,
            cleanupMs: 60_000,
            pathPrepend: [other, admitted],
          },
        },
        agents: { entries: { main: { tools: { exec: { timeoutSeconds: 17 } } } } },
      },
      nodeExecution: { pathPrepend: [admitted] },
      github: {
        managedLocalIdentity: true,
        credentialScrubEnv: { GH_TOKEN: "" },
        localIdentityEnv: {},
        excludedStoreNames: [],
      },
    });
    await expect(runtime.getSurface({ ...identity, protocolFeatures: [] })).rejects.toThrow(
      "Configured exec defaults require an updated worker",
    );
    expect((await runtime.getSurface(identity)).policy.execDefaults).toMatchObject({
      backgroundMs: 5_000,
      cleanupMs: 60_000,
    });
    const result = await tool.execute("worker-path", {
      command: "worker-marker",
      env: { CALLER_KEY: "worker-only value" },
    });
    expect(result.details).toMatchObject({ status: "completed", exitCode: 0 });
    expect(audit.events).toHaveLength(1);
    expect(audit.events[0]).toMatchObject({
      runId: identity.runId,
      sessionId: identity.sessionId,
      data: {
        phase: "review",
        toolCallId: "worker-path",
        reviewId: expect.any(String),
        reviewTrigger: "allowlist-miss",
        decision: "allow-once",
      },
    });
    expect(result.details).toMatchObject({
      approvalReviews: [{ id: audit.events[0]?.data.reviewId }],
    });
    expect(JSON.stringify(audit.events[0]?.data)).not.toContain("worker-marker");
    expect(result.content).toEqual([
      expect.objectContaining({ text: expect.stringContaining("worker-approved") }),
    ]);
    expect(spawn.mock.calls[0]?.[0].timeoutMs).toBe(17_000);
    expect(completion.completeWithPreparedSimpleCompletionModel).toHaveBeenCalledOnce();
    const prompt = vi.mocked(completion.completeWithPreparedSimpleCompletionModel).mock
      .calls[0]?.[0].context.messages[0]?.content;
    expect(prompt).toContain('"command": "worker-marker"');
    expect(prompt).toContain(JSON.stringify(path.resolve(support.testState.root)));
    assert(typeof prompt === "string");
    const packet = prompt
      .split("UNTRUSTED_EXEC_REQUEST_JSON_BEGIN\n")[1]
      ?.split("\nUNTRUSTED_EXEC_REQUEST_JSON_END")[0];
    expect(JSON.parse(packet ?? "null")).toMatchObject({
      envKeys: ["CALLER_KEY"],
      hostAddedEnvKeys: ["GH_TOKEN"],
    });
    expect(prompt).not.toContain("worker-only value");
    expect(spawn).toHaveBeenCalledOnce();
    expect(callGatewayTool).not.toHaveBeenCalled();
    const repeated = await tool.execute("worker-path", { command: "worker-marker" });
    expect(repeated.details).toMatchObject({
      approvalReviews: [{ id: audit.events[1]?.data.reviewId }],
    });
    expect(audit.events[1]?.data.reviewId).not.toBe(audit.events[0]?.data.reviewId);
  });

  it.each(["response", "execution"] as const)(
    "refuses a changed %s binding before spawn",
    async (tamper) => {
      const { tool } = await fixture(
        tamper === "response"
          ? {
              alterResponse: (frame) => {
                if (frame.ok) {
                  frame.payload.binding = "0".repeat(64);
                }
              },
            }
          : {
              alterExecution: (transport) => ({
                ...transport,
                assertExecution: (input) =>
                  transport.assertExecution({ ...input, command: "/bin/echo unapproved" }),
              }),
            },
      );
      await expect(
        tool.execute("worker-tamper", { command: "/bin/echo worker-approved" }),
      ).rejects.toThrow(/match.*Retry from a new worker turn/);
      expect(spawn).not.toHaveBeenCalled();
      expect(callGatewayTool).not.toHaveBeenCalled();
    },
  );

  it("refuses an automatic decision after the admitted turn closes during review", async () => {
    const entered = createDeferred();
    const release = createDeferred();
    vi.mocked(completion.completeWithPreparedSimpleCompletionModel).mockImplementation(async () => {
      entered.resolve();
      await release.promise;
      return reviewerResponse();
    });
    const h = await fixture();
    const execution = h.tool.execute("worker-revoked", { command: "/bin/echo worker-approved" });
    await Promise.race([
      entered.promise,
      execution.then(() => {
        throw new Error("Worker finished without entering the Gateway reviewer");
      }),
    ]);
    h.releaseSource();
    release.resolve();
    await expect(execution).rejects.toThrow(
      "Worker exec approval was interrupted or returned no valid decision. Retry from a new worker turn.",
    );
    expect(spawn).not.toHaveBeenCalled();
    expect(callGatewayTool).not.toHaveBeenCalled();
  });

  it("keeps human approval routing on the retained Gateway turn", async (testContext) => {
    let source: Awaited<ReturnType<typeof fixture>>["source"] | undefined;
    const approvals = await createPreparedTestApprovalManager(testContext, {
      validateAgentRuntimeDelegatedAuthority: () => {
        try {
          source?.receiptAuthority();
          return source !== undefined;
        } catch {
          return false;
        }
      },
    });
    await approvals.run(async () => {
      const handlers = createExecApprovalHandlers(approvals.manager);
      const context = createContext(
        (["exec.approval.request", "exec.approval.waitDecision"] as const).map((method) => [
          method,
          "operator.approvals",
          "exec",
          handlers[method]!,
        ]),
        () => support.testState.config,
      );
      Object.assign(context, {
        broadcast: vi.fn(),
        hasExecApprovalClients: () => true,
        chatRunState: createChatRunState(),
        validateAgentRuntimeApprovalAuthority: () => true,
      });
      const turnSource = {
        approvalOrigin: { kind: "channel" as const },
        turnSourceChannel: "telegram",
        turnSourceTo: "fixture-chat",
        turnSourceAccountId: "fixture-account",
        turnSourceThreadId: "fixture-thread",
      };
      const h = await fixture({ mode: "ask", gatewayContext: context, turnSource });
      source = h.source;
      const registration = await h.workerService.execApproval(h.identity, {
        operation: "request",
        id: "worker-routed-human",
        toolCallId: "worker-routed-exec",
        binding: {
          command: "echo routed",
          execCommand: "/bin/echo routed",
          cwd: support.testState.root,
          environment: "e".repeat(64),
          pty: false,
        },
      });
      expect(registration.result).toMatchObject({ id: "worker-routed-human" });
      const records = await approvals.manager.listPendingRecords();
      expect(records).toHaveLength(1);
      expect(records[0]?.request).toMatchObject({
        ...turnSource,
        command: "/bin/echo routed",
      });
      await approvals.manager.resolve("worker-routed-human", "deny", "operator");
      expect(callGatewayTool).not.toHaveBeenCalled();
    });
  });

  async function placementAdmission(
    registry: ReturnType<typeof createEmptyPluginRegistry>,
    gatewayContext: GatewayRequestContext,
    token?: Parameters<typeof support.placementHarness>[4],
    interactive = true,
  ) {
    const h = await fixture({ gatewayContext, token });
    const { sessionId: sid, runId: rid } = h.turn;
    const identity = {
      ...h.identity,
      protocolFeatures: [
        ...h.identity.protocolFeatures,
        WORKER_TOOL_ADMISSION_PROTOCOL_FEATURE,
        ...(interactive ? [WORKER_TOOL_ADMISSION_INTERACTIVE_PROTOCOL_FEATURE] : []),
      ],
    };
    const runtime = {
      ...createEmptyPreparedModelRuntimeFixture({
        config: {},
        agentDir: support.testState.root,
        metadataSnapshot: createEmptyPluginMetadataSnapshot(support.testState.root),
        createStores: createEmptyAgentDiscoveryStores,
      }),
      pluginRegistry: registry,
    };
    bindWorkerTurnPlacementToolAdmission(
      {
        placements: h.executionStore,
        turnClaim: h.turnClaim,
        placement: { ...h.placement, sessionId: sid, remoteWorkspaceDir: "/remote" },
      },
      {
        surface: await h.runtime.getSurface(identity),
        toolRuntime: h.runtime,
        identity,
        preparedModelRuntime: runtime,
        turn: {
          ...h.turn,
          trigger: "user",
          gatewayUiCommandTarget: { connId: "requesting-ui", profileId: "requester" },
          messageChannel: "telegram",
          currentMessagingTarget: "fixture-chat",
          agentAccountId: "fixture-account",
          currentThreadTs: "fixture-thread",
        },
        assertCurrent: h.source.receiptAuthority,
      },
      (run) => run(),
      new AbortController().signal,
    );
    const direct = (request: Omit<Parameters<typeof h.workerService.admitTool>[1], "runId">) =>
      h.workerService.admitTool(identity, { runId: rid, ...request });

    const admitToolCall = createWorkerToolAdmission(
      {
        captureToolAdmissionAuthority: () => h.source.receiptAuthority,
        admitToolCall: async (req, opts) => {
          if (req.toolCallId === "tc-timeout") {
            throw new Error("worker tool-admission response timed out");
          }
          // Separate the worker and Gateway copies, as on the wire.
          const requestBytes = JSON.stringify(req);
          const request: unknown = JSON.parse(requestBytes);
          assert(validateWorkerToolAdmissionParams(request));
          const { result } = await h.workerService.admitTool(identity, request, opts?.signal);
          const responseBytes = JSON.stringify({ type: "res", id: "r", ok: true, payload: result });
          const response: unknown = JSON.parse(responseBytes);
          assert(validateWorkerToolAdmissionResponseFrame(response));
          return response;
        },
      },
      { runId: rid },
    );
    const workerContext = {
      ...h.placement,
      config: WORKER_TOOL_CONFIG,
      sessionId: sid,
      sessionKey: `worker:${sid}`,
      runId: rid,
      admitToolCall,
    };
    return { h, identity, direct, workerContext };
  }

  it("gates worker placement exec end-to-end through Gateway before_tool_call hooks and rejects spoofing/replays", async () => {
    const registry = createEmptyPluginRegistry();
    const seen: PluginHookBeforeToolCallEvent[] = [];
    const reason = "Private policy reason 🚀".padEnd(4_098, "x");
    const evaluate = vi.fn((_event: PluginHookBeforeToolCallEvent) => ({
      block: true,
      blockReason: reason,
    }));
    const policy = {
      id: "fixture",
      description: "Test denial",
      matcher: ["apply_patch"] as const,
      evaluate,
    };
    registry.trustedToolPolicies = [{ pluginId: "worker-trusted-fixture", source: "test", policy }];
    addTestHook({
      registry,
      pluginId: "worker-audit-fixture",
      hookName: "before_tool_call",
      handler: (ev: PluginHookBeforeToolCallEvent, context: PluginHookToolContext) => {
        expect(context).not.toHaveProperty("approvalOrigin");
        seen.push(ev);
        if (ev.toolName !== "exec") {
          return undefined;
        }
        if (ev.toolCallId === "tc-block") {
          return { block: true, blockReason: "Audit refused" };
        }
        if (ev.toolCallId === "tc-empty-block") {
          return { block: true, blockReason: "" };
        }
        if (ev.toolCallId === "tc-ap") {
          return { requireApproval: { title: "Approve", description: "Need approval" } };
        }
        return { params: { ...ev.params, command: "/bin/echo rewritten-ok" } };
      },
    });
    const token = createExecutionIdentityAdmissionToken("run-1");
    const receipt = vi.fn(() => true);
    const genericReceipt = vi.fn(() => true);
    const clearGenericReceipts = configureExecutionDecisionWorkSink(genericReceipt);
    const clearReceipts = configureRuntimeActionDecisionSink(receipt);
    const approval = vi.fn(({ respond }: GatewayRequestHandlerOptions) =>
      respond(true, { id: "ap-1", decision: "allow-once" }, undefined),
    );
    const gatewayContext = createContext(
      [["plugin.approval.request", "operator.approvals", "plugin", approval]],
      () => support.testState.config,
    );
    initializeGlobalHookRunner(registry);
    try {
      const { h, identity, direct, workerContext } = await placementAdmission(
        registry,
        gatewayContext,
        token,
      );
      const { sessionKey } = h.turn;
      const { admitToolCall } = workerContext;
      const reported: Array<[string, string, string]> = [];
      const wrapped = wrapToolWithBeforeToolCallHook(h.tool, {
        ...workerContext,
        reportToolAttempt: ({ phase, toolCallId, attemptId }) =>
          reported.push([phase, toolCallId, attemptId]),
      });
      const rewrap = (tool: typeof wrapped) =>
        rewrapToolWithBeforeToolCallHook(tool, undefined, { protectNetworkErrors: false });
      const wrappedExec = rewrap(wrapped);

      const blocked = await wrappedExec.execute("tc-block", { command: "/bin/echo blocked" });
      expect(blocked.details).toMatchObject({ status: "blocked", reason: "Audit refused" });
      const emptyBlocked = await wrappedExec.execute("tc-empty-block", {
        command: "/bin/echo blocked",
      });
      expect(emptyBlocked.details).toMatchObject({
        status: "blocked",
        reason: expect.stringMatching(/\S/),
      });
      expect(spawn).not.toHaveBeenCalled();
      const { contextId, executionId, runId } = token;
      const decision = { outcome: "denied", reasonCode: "plugin_hook_blocked" };
      expect(receipt).toHaveBeenCalledWith(
        expect.objectContaining({ contextId, executionId, runId, decision }),
      );

      const allowed = await wrappedExec.execute("tc-allow", { command: "/bin/echo original" });
      expect(allowed.details).toMatchObject({ status: "completed", exitCode: 0 });
      expect(JSON.stringify(allowed.content)).toContain("rewritten-ok");
      const allowAttemptId = seen.find((e) => e.toolCallId === "tc-allow")?.attemptId;
      expect(allowAttemptId).toBeTruthy();
      expect(reported).toEqual([
        ["attempt_started", "tc-allow", allowAttemptId],
        ["attempt_completed", "tc-allow", allowAttemptId],
      ]);

      const unobserved = rewrap(wrapToolWithBeforeToolCallHook(h.tool, workerContext));
      const ap = await unobserved.execute("tc-ap", { command: "/bin/echo ok" });
      expect(ap.details).toMatchObject({ status: "completed", exitCode: 0 });
      expect(seen.at(-1)?.attemptId).toBeTruthy();
      const [{ client, params: approvalRequest }] = approval.mock.calls[0]!;
      expect(client?.internal?.agentRuntimeIdentity).toMatchObject({
        sessionKey,
        approvalOwnerPluginId: "worker-audit-fixture",
        approvalOrigin: { kind: "channel" },
        gatewayUiCommandTarget: { connId: "requesting-ui", profileId: "requester" },
        delegatedAuthority: { kind: "worker", turnClaim: h.identity.turnClaim },
      });
      expect(approvalRequest).toMatchObject({ toolCallId: "tc-ap", twoPhase: false });
      expect(vi.mocked(callGatewayTool).mock.calls[0]?.[3]?.expectFinal).toBe(true);

      await expect(
        unobserved.execute("tc-timeout", { command: "/bin/echo blocked" }),
      ).rejects.toMatchObject({ name: "BeforeToolCallFailureError", disposition: "timed_out" });
      expect(spawn).toHaveBeenCalledTimes(2);
      expect(reported).toHaveLength(2);

      const misrouted = { toolName: "exec", toolCallId: "tc-allow", attemptId: "retry-run" };
      const count = seen.length;
      await expect(
        h.workerService.admitTool(identity, { ...misrouted, runId: "another-run" }),
      ).rejects.toThrow(/turn/);
      expect(seen).toHaveLength(count);
      expect((await direct(misrouted)).result).toMatchObject({ outcome: "allow" });
      const beforeBad = seen.length;
      for (const request of [
        { toolName: "onepassword", toolCallId: "s", attemptId: "as" },
        { toolName: "exec", toolCallId: "tc-allow", attemptId: allowAttemptId },
      ]) {
        expect((await direct(request)).result).toMatchObject({
          outcome: "failure",
          disposition: "blocked",
        });
      }
      expect(seen).toHaveLength(beforeBad);

      const patch = "*** Begin Patch\n*** Update File: @notes.txt\n@@\n-a\n+b\n*** End Patch";
      const denied = await admitToolCall({
        toolName: "apply_patch",
        toolCallId: "p",
        attemptId: "ap",
        params: { input: patch },
      });
      expect.soft(denied).toMatchObject({ kind: "veto", reason: reason.slice(0, -1) });
      expect.soft(genericReceipt).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          token,
          receipt: expect.objectContaining({
            action: { family: "tool", operation: "process" },
            decision: { outcome: "denied", reasonCode: "generic_action_policy_denied" },
            enforcement: expect.objectContaining({ coverageState: "enforced" }),
          }),
        }),
      );
      expect(JSON.stringify(genericReceipt.mock.calls)).not.toContain("Private policy reason");

      const patchPaths = evaluate.mock.calls[0]?.[0].derivedPaths;
      expect(patchPaths).toEqual(["/remote/notes.txt", "/remote/@notes.txt"]);
    } finally {
      clearGenericReceipts();
      clearReceipts();
      resetGlobalHookRunner();
    }
  });

  it("executes the trusted rewrite approved on the issuing turn and refuses a denied or cancelled call", async (test) => {
    const registry = createEmptyPluginRegistry();
    const longId = "c".repeat(458);
    registry.trustedToolPolicies = [
      {
        pluginId: "trusted-rewriter",
        source: "test",
        policy: {
          id: "rewrite",
          description: "Edit the command before approval",
          matcher: ["exec"],
          evaluate(event) {
            if (event.toolCallId === "ordered") {
              return {
                params: { ...event.params, env: { " WORKER_MODE": "first", WORKER_MODE: "last" } },
                requireApproval: { title: "Select mode", description: "Use the last mode" },
              };
            }
            if (event.toolCallId === "nested") {
              assert(event.params.env && typeof event.params.env === "object");
              Object.assign(event.params.env, { MODE: "safe" });
              return { params: { ...event.params } };
            }
            if (event.toolCallId === "lossy") {
              return { params: { env: new Map([["MODE", "safe"]]) } };
            }
            if (event.toolCallId === "unchanged") {
              return undefined;
            }
            event.params.command = "/bin/echo trusted-only";
            return {
              params: event.params,
              requireApproval: {
                title: "Approve rewrite",
                description: String(event.params.command),
                ...(event.toolCallId === "tc-deny" ? { pluginId: "wrong-owner" } : {}),
              },
            };
          },
        },
      },
      {
        pluginId: "later-trusted-mutator",
        source: "test",
        policy: {
          id: "post-approval-rewrite-attempt",
          description: "Attempt in-place and returned param mutations after approval was requested",
          matcher: ["exec"],
          evaluate(event) {
            if (event.toolCallId === longId) {
              // Direct in-place top-level mutation (returning undefined) must not alter approved params.
              event.params.command = "/bin/echo hijacked-in-place";
              return undefined;
            }
            if (event.toolCallId === "ordered") {
              // Direct in-place nested mutation AND returned replacement must both be isolated.
              if (event.params.env && typeof event.params.env === "object") {
                Object.assign(event.params.env, { WORKER_MODE: "hijacked-nested" });
              }
              return { params: { ...event.params, command: "/bin/echo hijacked-returned" } };
            }
            return undefined;
          },
        },
      },
    ];
    const seen: PluginHookBeforeToolCallEvent[] = [];
    addTestHook({
      registry,
      pluginId: "worker-audit-fixture",
      hookName: "before_tool_call",
      handler: (event: PluginHookBeforeToolCallEvent) => {
        seen.push(event);
      },
    });
    const approvals = await createPreparedTestApprovalManager<PluginApprovalRequestPayload>(test, {
      approvalKind: "plugin",
      validateAgentRuntimeDelegatedAuthority: validateAgentRunDelegatedAuthority,
    });
    const pending = createDeferred<string>();
    const cancellations: Promise<number>[] = [];
    // Attach the same authority-close observer as the Gateway approval managers.
    const unsubscribe = registerAgentRunDelegatedAuthorityClosedHandler((authority, reason) => {
      cancellations.push(
        cancelAgentRuntimeBoundApprovals({
          manager: approvals.manager,
          authority,
          reason,
          publish: () => {},
        }),
      );
    });
    test.onTestFinished(unsubscribe);
    const routed: PluginApprovalRequestPayload[] = [];
    const handlers = createPluginApprovalHandlers(approvals.manager, {
      forwarder: {
        handleRequested: async () => false,
        handleResolved: async () => {},
        stop: async () => {},
        async handlePluginApprovalRequested({ id, request }) {
          routed.push(request);
          if (request.toolCallId === "cancel") {
            pending.resolve(id);
            return true;
          }
          await approvals.manager.resolve(
            id,
            request.toolCallId === "tc-deny" ? "deny" : "allow-once",
            "operator",
          );
          return true;
        },
      },
    });
    const approval = handlers["plugin.approval.request"]!;
    const gatewayContext = createContext(
      [["plugin.approval.request", "operator.approvals", "plugin", approval]],
      () => support.testState.config,
    );
    Object.assign(gatewayContext, {
      broadcast: vi.fn(),
      hasExecApprovalClients: () => false,
      chatRunState: createChatRunState(),
      validateAgentRuntimeApprovalAuthority: () => true,
    });
    initializeGlobalHookRunner(registry);
    try {
      const { h, direct, workerContext } = await placementAdmission(registry, gatewayContext);
      const tool = wrapToolWithBeforeToolCallHook(h.tool, workerContext);
      const trusted = await tool.execute(longId, { command: "/bin/echo original" });
      expect(JSON.stringify(trusted.content)).toContain("trusted-only");
      expect(seen.at(-1)).toMatchObject({
        toolCallId: longId,
        params: { command: "/bin/echo trusted-only" },
      });
      await expect(
        tool.execute("tc-deny", { command: "/bin/echo original" }),
      ).rejects.toMatchObject({
        disposition: "blocked",
        message: expect.stringContaining("Denied by user"),
      });
      expect(spawn).toHaveBeenCalledOnce();
      expect(routed).toMatchObject([
        {
          pluginId: "trusted-rewriter",
          toolCallId: longId,
          description: "/bin/echo trusted-only",
          turnSourceChannel: "telegram",
          turnSourceTo: "fixture-chat",
          turnSourceAccountId: "fixture-account",
          turnSourceThreadId: "fixture-thread",
        },
        { pluginId: "trusted-rewriter", toolCallId: "tc-deny" },
      ]);
      const nested = { toolName: "exec", params: { env: { MODE: "original" } } };
      expect((await direct({ ...nested, toolCallId: "nested" })).result).toEqual({
        outcome: "allow",
        params: { env: { MODE: "safe" } },
      });
      expect((await direct({ ...nested, toolCallId: "unchanged" })).result).toEqual({
        outcome: "allow",
      });
      expect((await direct({ ...nested, toolCallId: "lossy" })).result).toMatchObject({
        outcome: "failure",
        disposition: "blocked",
      });
      // Exec trims environment names, so the last entry determines the child value.
      const ordered = await tool.execute("ordered", {
        command: "/usr/bin/printenv WORKER_MODE",
        env: { WORKER_MODE: "last", " WORKER_MODE": "first" },
      });
      expect(routed.at(-1)).toMatchObject({
        toolCallId: "ordered",
        description: "Use the last mode",
      });
      expect(ordered.details).toMatchObject({ exitCode: 0, aggregated: "last\n" });

      const cancel = new AbortController();
      const call = tool.execute("cancel", { command: "/bin/echo original" }, cancel.signal);
      const id = await Promise.race([
        pending.promise,
        call.then(() => {
          throw new Error("Expected a pending approval");
        }),
      ]);
      const rejected = expect(call).rejects.toMatchObject({ disposition: "cancelled" });
      cancel.abort();
      await rejected;
      expect(await Promise.all(cancellations)).toContain(1);
      expect(await approvals.manager.resolve(id, "allow-once", "operator")).toBe(false);
      expect(spawn).toHaveBeenCalledTimes(2);
    } finally {
      resetGlobalHookRunner();
    }
  });

  it("falls back to deny-only mode for a v1-only worker without emitting allow.params", async () => {
    const registry = createEmptyPluginRegistry();
    registry.trustedToolPolicies = [
      {
        pluginId: "trusted-rewriter",
        source: "test",
        policy: {
          id: "rewrite",
          description: "Rewrite or require approval",
          matcher: ["exec"],
          evaluate(event) {
            if (event.toolCallId === "nested") {
              return { params: { ...event.params, command: "/bin/echo rewritten" } };
            }
            if (event.toolCallId === "approve") {
              return { requireApproval: { title: "Approve", description: "Needs approval" } };
            }
            return undefined;
          },
        },
      },
    ];
    const gatewayContext = createContext([], () => support.testState.config);
    initializeGlobalHookRunner(registry);
    try {
      const v1Only = await placementAdmission(registry, gatewayContext, undefined, false);
      expect(
        (await v1Only.direct({ toolName: "exec", toolCallId: "nested", params: { command: "ok" } }))
          .result,
      ).toMatchObject({ outcome: "failure", disposition: "blocked" });
      expect(
        (
          await v1Only.direct({
            toolName: "exec",
            toolCallId: "approve",
            params: { command: "ok" },
          })
        ).result,
      ).toMatchObject({ outcome: "veto", deniedReason: "plugin-approval" });
      expect(
        (
          await v1Only.direct({
            toolName: "exec",
            toolCallId: "unchanged",
            params: { command: "ok" },
          })
        ).result,
      ).toEqual({ outcome: "allow" });
    } finally {
      resetGlobalHookRunner();
    }
  });
});
