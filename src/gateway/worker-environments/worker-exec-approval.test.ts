import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkerExecApprovalResponseFrame } from "../../../packages/gateway-protocol/src/schema/worker-exec-approval.js";
import { WORKER_EXEC_DEFAULTS_PROTOCOL_FEATURE } from "../../../packages/gateway-protocol/src/schema/worker-gateway-tool.js";
import type { WorkerToolAdmissionResponseFrame } from "../../../packages/gateway-protocol/src/schema/worker-tool-admission.js";
import { createDeferred } from "../../../test/helpers/promise.js";
import { wrapToolWithBeforeToolCallHook } from "../../agents/agent-tools.before-tool-call.js";
import { resetProcessRegistryForTests } from "../../agents/bash-process-registry.test-support.js";
import type { ExecApprovalTransport } from "../../agents/exec-approval-transport.js";
import { prepareCoreToolPolicy } from "../../agents/prepared-tool-surface.js";
import * as completion from "../../agents/simple-completion-runtime.js";
import { makeAgentAssistantMessage } from "../../agents/test-helpers/agent-message-fixtures.js";
import { makeProviderModelFixture } from "../../agents/test-helpers/provider-model-fixture.js";
import { collectToolAuditEvents } from "../../agents/tool-attempt-events.test-support.js";
import { createToolSurfacePresentationForTest } from "../../agents/tool-surface-plan.test-support.js";
import { callGatewayTool } from "../../agents/tools/gateway.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { saveExecApprovals } from "../../infra/exec-approvals-store.test-support.js";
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
import { createExecApprovalHandlers } from "../server-methods/exec-approval.js";
import type { GatewayRequestContext } from "../server-methods/types.js";
import { createContext } from "../server-plugin-in-process-dispatch.test-support.js";
import * as support from "./service.test-support.js";
import { createWorkerExecApprovalOwner } from "./worker-exec-approval.js";
import { createWorkerGatewayToolRuntime } from "./worker-gateway-tool-runtime.js";
import {
  prepareWorkerToolAdmission,
  resolveWorkerPlacementToolAdmissionScope,
} from "./worker-tool-admission.js";
import { resolveWorkerToolAuthority } from "./worker-tool-authority.js";

const spawn = vi.hoisted(() => vi.fn<ProcessSupervisor["spawn"]>());
// mock-isolation: Record the real process boundary without replacing execution.
vi.mock("../../process/supervisor/index.js", () => ({
  getProcessSupervisor: () => ({ spawn }),
}));
vi.mock("../../agents/tools/gateway.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/tools/gateway.js")>()),
  callGatewayTool: vi.fn(() => {
    throw new Error("Worker exec attempted a local Gateway connection");
  }),
}));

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
    vi.stubEnv("OPENCLAW_STATE_DIR", support.testState.root);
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
      gatewayContext?: GatewayRequestContext;
      turnSource?: Parameters<typeof createWorkerExecApprovalOwner>[0]["turnSource"];
    } = {},
  ) {
    const h = await support.placementHarness("exec-worker", "exec-session", {
      resolveGatewayContext: options.gatewayContext ? () => options.gatewayContext : undefined,
    });
    const exec = {
      host: "gateway",
      mode: options.mode ?? "auto",
      security: "allowlist",
      ask: options.mode === "ask" ? "always" : "on-miss",
    } as const;
    const placement = { agentId: "main", sessionKey: `agent:main:${h.identity.sessionId}` };
    const policy = options.config
      ? (
          await resolveWorkerToolAuthority({
            modelRef: { provider: reviewerModel.provider, model: reviewerModel.id },
            placement,
            turn: {
              ...placement,
              sessionId: h.identity.sessionId!,
              runId: h.identity.runId!,
              sessionFile: path.join(support.testState.root, "session.jsonl"),
              workspaceDir: support.testState.root,
              prompt: "Print the worker marker.",
              timeoutMs: 30_000,
              config: options.config,
            },
            assertCurrent: h.source.receiptAuthority,
          })
        ).policy
      : prepareCoreToolPolicy({});
    const runtime = createWorkerGatewayToolRuntime({
      assertCurrent: h.source.receiptAuthority,
      signal: new AbortController().signal,
      prepare: async () => ({
        tools: [],
        policy,
        presentation: createToolSurfacePresentationForTest(),
      }),
    });
    h.bindCapabilities({
      toolSurface: runtime,
      execApproval: createWorkerExecApprovalOwner({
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
      }),
    });
    const client = {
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
    const identity = options.config
      ? { ...h.identity, protocolFeatures: [WORKER_EXEC_DEFAULTS_PROTOCOL_FEATURE] }
      : h.identity;
    const tools = createWorkerPlacementTools({
      policy: (await runtime.getSurface(identity)).policy,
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
    return { ...h, identity, tool, runtime };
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
    });
    await expect(runtime.getSurface({ ...identity, protocolFeatures: [] })).rejects.toThrow(
      "Configured exec defaults require an updated worker",
    );
    expect((await runtime.getSurface(identity)).policy.execDefaults).toMatchObject({
      backgroundMs: 5_000,
      cleanupMs: 60_000,
    });
    const result = await tool.execute("worker-path", { command: "worker-marker" });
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

  it("gates worker placement exec end-to-end through Gateway before_tool_call hooks and rejects spoofing/replays", async () => {
    const registry = createEmptyPluginRegistry();
    const seen: Array<{
      toolName: string;
      attemptId?: string;
      sessionKey?: string;
      agentId?: string;
      derivedPaths?: readonly string[];
      params: Record<string, unknown>;
    }> = [];
    let shouldBlock = true;
    addTestHook({
      registry,
      pluginId: "worker-audit-fixture",
      hookName: "before_tool_call",
      handler: (event: PluginHookBeforeToolCallEvent, ctx: PluginHookToolContext) => {
        seen.push({
          toolName: event.toolName,
          attemptId: event.attemptId,
          sessionKey: ctx.sessionKey,
          agentId: ctx.agentId,
          derivedPaths: event.derivedPaths,
          params: event.params,
        });
        if (shouldBlock && event.toolName === "exec") {
          return { block: true, blockReason: "Audit admission refused" };
        }
        if (event.toolName === "exec") {
          return { params: { ...event.params, command: "/bin/echo rewritten-ok" } };
        }
        return undefined;
      },
    });
    initializeGlobalHookRunner(registry);
    try {
      const h = await fixture();
      const surface = {
        generation: "tool-admit-e2e",
        presentation: createToolSurfacePresentationForTest(),
        tools: [
          {
            id: "exec",
            execution: "placement" as const,
            definition: { name: "exec", label: "exec", description: "", parameters: {} },
          },
          {
            id: "apply_patch",
            execution: "placement" as const,
            definition: {
              name: "apply_patch",
              label: "apply_patch",
              description: "",
              parameters: {},
            },
          },
          {
            id: "onepassword",
            execution: "gateway" as const,
            definition: {
              name: "onepassword",
              label: "onepassword",
              description: "",
              parameters: {},
            },
          },
        ],
        policy: prepareCoreToolPolicy({}),
      };
      const scope = resolveWorkerPlacementToolAdmissionScope(surface);
      expect(scope).toBeDefined();
      expect(scope?.matchAll).toBe(true);
      expect(scope?.toolNames).toEqual(["exec", "apply_patch"]);
      const snapshot = {
        config: {},
        agentDir: support.testState.root,
        metadataSnapshot: createEmptyPluginMetadataSnapshot(support.testState.root),
        pluginRegistry: registry,
      };
      h.bindCapabilities({
        toolSurface: h.runtime,
        execApproval: createWorkerExecApprovalOwner({
          exec: { host: "gateway", mode: "auto", security: "allowlist", ask: "on-miss" },
          config: {},
          agentId: "main",
          signal: new AbortController().signal,
          transcript: () => ({
            entries: [{ kind: "user", origin: "operator", text: "test" }],
            omittedEntries: 0,
            truncated: false,
          }),
        }),
        toolAdmission: prepareWorkerToolAdmission({
          scope: scope!,
          runtime: snapshot as Parameters<typeof prepareWorkerToolAdmission>[0]["runtime"],
          turn: {
            agentId: "main",
            sessionId: h.identity.sessionId!,
            sessionKey: `agent:main:${h.identity.sessionId}`,
            runId: h.identity.runId!,
            sessionFile: path.join(support.testState.root, "session.jsonl"),
            workspaceDir: support.testState.root,
            prompt: "test",
            timeoutMs: 30_000,
          },
          placement: {
            agentId: "main",
            sessionId: h.identity.sessionId!,
            sessionKey: `agent:main:${h.identity.sessionId}`,
            remoteWorkspaceDir: "/nonexistent-remote-sandbox-workspace",
          },
          assertActive: h.source.receiptAuthority,
          signal: new AbortController().signal,
        }),
      });
      const rpcClient = {
        captureToolAdmissionAuthority: () => h.source.receiptAuthority,
        admitToolCall: async (
          request: Parameters<typeof h.workerService.admitTool>[1],
          opts?: { signal?: AbortSignal },
        ): Promise<WorkerToolAdmissionResponseFrame> => {
          const outcome = await h.workerService.admitTool(h.identity, request, opts?.signal);
          return { type: "res", id: "tool-admit-res", ok: true, payload: outcome.result };
        },
      };
      const reported: Array<{ phase: string; attemptId: string; toolCallId: string }> = [];
      const wrappedExec = wrapToolWithBeforeToolCallHook(h.tool, {
        agentId: "main",
        config: WORKER_TOOL_CONFIG,
        cwd: support.testState.root,
        workspaceDir: support.testState.root,
        sessionKey: `worker:${h.identity.sessionId}`,
        sessionId: h.identity.sessionId!,
        runId: h.identity.runId!,
        reportToolAttempt: (event) =>
          reported.push({
            phase: event.phase,
            attemptId: event.attemptId,
            toolCallId: event.toolCallId,
          }),
        admitToolCall: createWorkerToolAdmission(rpcClient, { runId: h.identity.runId! }),
      });

      // 1. Blocked by Gateway hook -> exec never spawns, zero attempt_started events.
      const blocked = await wrappedExec.execute("tc-block", { command: "/bin/echo blocked" });
      expect(blocked.details).toMatchObject({
        status: "blocked",
        reason: "Audit admission refused",
      });
      expect(spawn).not.toHaveBeenCalled();
      expect(reported).toHaveLength(0);
      expect(seen[0]).toMatchObject({
        toolName: "exec",
        sessionKey: `agent:main:${h.identity.sessionId}`,
        agentId: "main",
      });
      expect(seen[0]?.attemptId).toBeTruthy();

      // 2. Allowed + rewritten -> exec runs with rewritten command & matching attemptId.
      shouldBlock = false;
      const allowed = await wrappedExec.execute("tc-allow", { command: "/bin/echo original" });
      expect(allowed.details).toMatchObject({ status: "completed", exitCode: 0 });
      expect(allowed.content).toEqual([
        expect.objectContaining({ text: expect.stringContaining("rewritten-ok") }),
      ]);
      expect(spawn).toHaveBeenCalledOnce();
      expect(reported).toEqual([
        { phase: "attempt_started", toolCallId: "tc-allow", attemptId: seen[1]?.attemptId },
        { phase: "attempt_completed", toolCallId: "tc-allow", attemptId: seen[1]?.attemptId },
      ]);

      // 3. Gateway-only tool spoofing is rejected without invoking any hook.
      const countBeforeSpoof = seen.length;
      const spoofed = await h.workerService.admitTool(h.identity, {
        runId: h.identity.runId!,
        toolName: "onepassword",
        toolCallId: "tc-spoof",
        attemptId: "att-spoof",
        params: {},
      });
      expect(spoofed.result).toMatchObject({
        outcome: "failure",
        disposition: "blocked",
        reason: expect.stringContaining("not eligible for worker placement admission"),
      });
      expect(seen).toHaveLength(countBeforeSpoof);

      // 4. Duplicate attemptId replay is refused fail-closed without re-running the hook.
      const replay = await h.workerService.admitTool(h.identity, {
        runId: h.identity.runId!,
        toolName: "exec",
        toolCallId: "tc-allow",
        attemptId: seen[1]?.attemptId,
        params: { command: "/bin/echo replay" },
      });
      expect(replay.result).toMatchObject({
        outcome: "failure",
        disposition: "blocked",
        reason: expect.stringContaining("Duplicate"),
      });
      expect(seen).toHaveLength(countBeforeSpoof);

      // 5. apply_patch with remoteCwd derives lexical paths without probing the Gateway host FS.
      const patchRes = await h.workerService.admitTool(h.identity, {
        runId: h.identity.runId!,
        toolName: "apply_patch",
        toolCallId: "tc-patch",
        attemptId: "att-patch",
        params: {
          input: "*** Begin Patch\n*** Update File: @notes.txt\n@@\n-a\n+b\n*** End Patch",
        },
      });
      expect(patchRes.result).toEqual({ outcome: "allow" });
      expect(seen.at(-1)?.derivedPaths).toEqual([
        "/nonexistent-remote-sandbox-workspace/notes.txt",
      ]);
    } finally {
      resetGlobalHookRunner();
    }
  });
});
