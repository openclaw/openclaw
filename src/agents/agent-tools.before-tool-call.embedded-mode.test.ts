import { expectDefined } from "@openclaw/normalization-core";
import { createRequireRecord } from "openclaw/plugin-sdk/test-fixtures";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { onAgentEventForRun } from "../infra/agent-events.js";
import { setEmbeddedMode } from "../infra/embedded-mode.js";
import {
  EmbeddedPluginApprovalBroker,
  setEmbeddedPluginApprovalBroker,
} from "../infra/embedded-plugin-approval-broker.js";
import { getGlobalHookRunner, resetGlobalHookRunner } from "../plugins/hook-runner-global.js";
import type { HookRunner } from "../plugins/hooks.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { setActivePluginRegistry } from "../plugins/runtime.js";
import {
  PluginApprovalResolutions,
  type PluginHookBeforeToolCallResult,
} from "../plugins/types.js";
import { createDeferredCore } from "../shared/deferred.js";
import { resolveBeforeToolCallApprovalOutcome } from "./agent-tools.before-tool-call.approval.js";
import { runBeforeToolCallHook } from "./agent-tools.before-tool-call.js";
import { callGatewayTool } from "./tools/gateway.js";

vi.mock("../plugins/hook-runner-global.js", async () => {
  const actual = await vi.importActual<typeof import("../plugins/hook-runner-global.js")>(
    "../plugins/hook-runner-global.js",
  );
  return {
    ...actual,
    getGlobalHookRunner: vi.fn(),
  };
});
vi.mock("./tools/gateway.js", () => ({
  callGatewayTool: vi.fn(),
}));

const mockGetGlobalHookRunner = vi.mocked(getGlobalHookRunner);
const mockCallGatewayTool = vi.mocked(callGatewayTool);

function approvalResult(
  approval: Partial<NonNullable<PluginHookBeforeToolCallResult["requireApproval"]>> = {},
  params?: Record<string, unknown>,
): PluginHookBeforeToolCallResult {
  return {
    requireApproval: {
      pluginId: "test-plugin",
      title: "Needs approval",
      description: "Test approval request",
      ...approval,
    },
    params,
  };
}

function embeddedBroker() {
  setEmbeddedMode(true);
  const broker = new EmbeddedPluginApprovalBroker();
  setEmbeddedPluginApprovalBroker(broker);
  return broker;
}

function trustedPolicy(result: PluginHookBeforeToolCallResult) {
  const registry = createEmptyPluginRegistry();
  registry.trustedToolPolicies = [
    {
      pluginId: "trusted-policy",
      source: "test",
      policy: { id: "test-policy", description: "Test policy", evaluate: () => result },
    },
  ];
  setActivePluginRegistry(registry);
}

const requireRecord = createRequireRecord("record", "expected-label");

function requireApprovalRequestCall(label: string): {
  timeoutParams: Record<string, unknown>;
  request: Record<string, unknown>;
  options: Record<string, unknown>;
} {
  const call = mockCallGatewayTool.mock.calls[0];
  if (!call) {
    throw new Error(`expected ${label}`);
  }
  expect(call[0]).toBe("plugin.approval.request");
  return {
    timeoutParams: requireRecord(call[1], `${label} timeout params`),
    request: requireRecord(call[2], `${label} request`),
    options: requireRecord(call[3], `${label} options`),
  };
}

describe("runBeforeToolCallHook — embedded mode approvals", () => {
  let hookRunner: Pick<HookRunner, "hasHooks" | "runBeforeToolCall">;
  let runBeforeToolCallMock: ReturnType<typeof vi.fn<HookRunner["runBeforeToolCall"]>>;

  beforeEach(() => {
    resetGlobalHookRunner();
    runBeforeToolCallMock = vi.fn<HookRunner["runBeforeToolCall"]>();
    hookRunner = {
      hasHooks: vi.fn<HookRunner["hasHooks"]>().mockReturnValue(true),
      runBeforeToolCall: runBeforeToolCallMock,
    };
    mockGetGlobalHookRunner.mockReturnValue(hookRunner as HookRunner);
    mockCallGatewayTool.mockReset();
    setActivePluginRegistry(createEmptyPluginRegistry());
  });

  afterEach(() => {
    setEmbeddedPluginApprovalBroker(null);
    setEmbeddedMode(false);
    setActivePluginRegistry(createEmptyPluginRegistry());
    resetGlobalHookRunner();
  });

  it.each(["request", "waitDecision"])(
    "cancels the gateway approval %s transport when the owning tool lifetime ends",
    async (phase) => {
      const controller = new AbortController();
      const parked = createDeferredCore();
      const pending = createDeferredCore<Record<string, unknown>>();
      let transportCancelled = false;
      mockCallGatewayTool.mockImplementation(async (method, _options, _request, extra) => {
        if (method !== `plugin.approval.${phase}`) {
          return { id: "generation-approval", status: "accepted" };
        }
        const signal = extra?.signal;
        const abort = () => {
          transportCancelled = true;
          pending.reject(signal?.reason);
        };
        signal?.addEventListener("abort", abort, { once: true });
        parked.resolve();
        try {
          return await pending.promise;
        } finally {
          signal?.removeEventListener("abort", abort);
        }
      });
      const outcome = resolveBeforeToolCallApprovalOutcome({
        result: approvalResult({ pluginId: "mcp-policy" }),
        toolName: "mcp_write",
        baseParams: {},
        signal: controller.signal,
      });
      try {
        await parked.promise;
        controller.abort(new Error("Permission change"));
        expect(transportCancelled).toBe(true);
        await expect(outcome).resolves.toMatchObject({ blocked: true });
      } finally {
        pending.reject(controller.signal.reason);
        await outcome;
      }
    },
  );

  it("resolves embedded approvals through the in-process TUI broker", async () => {
    const broker = embeddedBroker();
    runBeforeToolCallMock.mockResolvedValue(approvalResult({}, { path: "notes.md" }));

    const resultPromise = runBeforeToolCallHook({
      toolName: "demo_write",
      params: { path: "notes.md" },
      toolCallId: "call-demo-local",
      ctx: { agentId: "main", sessionKey: "agent:main:main" },
    });
    await vi.waitFor(() => {
      expect(broker.listPending()).toHaveLength(1);
    });
    const approval = expectDefined(
      broker.listPending()[0],
      "broker.listPending()[0] test invariant",
    );
    expect(approval?.request.toolName).toBe("demo_write");
    expect(broker.resolve(approval?.id, "allow-once")).toBe(true);

    await expect(resultPromise).resolves.toEqual({
      blocked: false,
      params: { path: "notes.md" },
      approvalResolution: PluginApprovalResolutions.ALLOW_ONCE,
    });
    expect(mockCallGatewayTool).not.toHaveBeenCalled();
  });

  it("marks the run as waiting for approval until the plugin's approval is answered", async () => {
    const broker = embeddedBroker();
    const ctx = { sessionKey: "agent:main:main", sessionId: "session-main", runId: "run-plugin" };
    const lifecycle: Array<{
      sessionKey?: string;
      sessionId?: string;
      data: Record<string, unknown>;
    }> = [];
    const stop = onAgentEventForRun(ctx.runId, ({ stream, sessionKey, sessionId, data }) => {
      if (stream === "lifecycle") {
        lifecycle.push({ sessionKey, sessionId, data });
      }
    });
    try {
      const outcome = resolveBeforeToolCallApprovalOutcome({
        result: approvalResult(),
        toolName: "demo_write",
        toolCallId: "call-demo-wait",
        ctx,
        baseParams: {},
      });
      const request = expectDefined(broker.listPending()[0], "pending plugin approval");
      const event = (phase: string) => ({
        sessionKey: ctx.sessionKey,
        sessionId: ctx.sessionId,
        data: {
          phase,
          approvalId: expect.stringMatching(/^plugin-wait:/),
          toolCallId: "call-demo-wait",
        },
      });
      expect(lifecycle).toEqual([event("waiting-approval")]);
      expect(broker.resolve(request.id, "deny")).toBe(true);
      await expect(outcome).resolves.toMatchObject({ blocked: true });
      expect(lifecycle).toEqual([event("waiting-approval"), event("approval-resolved")]);
      expect(lifecycle[1]?.data.approvalId).toBe(lifecycle[0]?.data.approvalId);
    } finally {
      stop();
    }
  });

  it("does not allow embedded approvals when the broker stops", async () => {
    const broker = embeddedBroker();
    const onResolution = vi.fn();
    runBeforeToolCallMock.mockResolvedValue(
      approvalResult(
        {
          scope: { kind: "external-post", target: "git‮hub", visibility: "public" },
          severity: "info",
          onResolution,
        },
        { adjusted: true },
      ),
    );

    const resultPromise = runBeforeToolCallHook({
      toolName: "demo_write",
      params: { path: "notes.md" },
      toolCallId: "call-demo-stop",
      ctx: { agentId: "main", sessionKey: "agent:main:main" },
    });
    await vi.waitFor(() => {
      expect(broker.listPending()).toHaveLength(1);
    });
    expect(broker.listPending()[0]?.request.scope).toEqual({
      kind: "external-post",
      target: "git\\u{202E}hub",
      visibility: "public",
    });

    broker.stop(new Error("local TUI stopped"));

    await expect(resultPromise).resolves.toMatchObject({
      blocked: true,
      deniedReason: "plugin-approval",
    });
    expect(onResolution).toHaveBeenCalledWith(PluginApprovalResolutions.CANCELLED);
  });

  it.each([
    ["timeouts", null],
    ["allow decisions excluded by the request", PluginApprovalResolutions.ALLOW_ALWAYS],
  ] as const)("blocks embedded %s", async (_label, decision) => {
    const broker = embeddedBroker();
    vi.spyOn(broker, "request").mockResolvedValue({
      id: "plugin:unexpected-decision",
      decision,
    });
    const onResolution = vi.fn();
    runBeforeToolCallMock.mockResolvedValue(
      approvalResult(
        {
          allowedDecisions: ["allow-once", "deny"],
          onResolution,
        },
        { adjusted: true },
      ),
    );

    const result = await runBeforeToolCallHook({
      toolName: "exec",
      params: { command: "unsafe-command" },
      toolCallId: "call-restricted-approval",
      ctx: { agentId: "main", sessionKey: "agent:main:main" },
    });

    expect(result).toEqual({
      blocked: true,
      kind: "failure",
      disposition: "timed_out",
      deniedReason: "plugin-approval",
      reason: "Approval timed out",
      params: { command: "unsafe-command" },
    });
    expect(onResolution).toHaveBeenCalledWith(PluginApprovalResolutions.TIMEOUT);
    expect(mockCallGatewayTool).not.toHaveBeenCalled();
  });

  it("routes trusted policy approval through the same approval gate as before_tool_call hooks", async () => {
    setEmbeddedMode(true);
    trustedPolicy(
      approvalResult({
        pluginId: "trusted-policy",
        title: "Policy approval",
        description: "Policy requested approval",
      }),
    );
    (hookRunner.hasHooks as ReturnType<typeof vi.fn>).mockReturnValue(false);
    mockCallGatewayTool.mockResolvedValueOnce({
      id: "approval-policy",
      decision: PluginApprovalResolutions.ALLOW_ONCE,
    });

    const result = await runBeforeToolCallHook({
      toolName: "bash",
      params: { command: "deploy" },
      toolCallId: "call-policy",
      ctx: { agentId: "main", sessionKey: "main" },
    });

    expect(result).toEqual({
      blocked: false,
      params: { command: "deploy" },
      approvalResolution: PluginApprovalResolutions.ALLOW_ONCE,
    });
    const approvalCall = requireApprovalRequestCall("trusted policy approval request");
    expect(approvalCall.timeoutParams.timeoutMs).toBe(130_000);
    expect(approvalCall.request.pluginId).toBeUndefined();
    expect(approvalCall.request.title).toBe("Policy approval");
    expect(approvalCall.request.description).toBe("Policy requested approval");
    expect(approvalCall.request.toolName).toBe("exec");
    expect(approvalCall.request.toolCallId).toBe("call-policy");
    expect(approvalCall.request.agentId).toBe("main");
    expect(approvalCall.request.sessionKey).toBe("main");
    expect(approvalCall.request.twoPhase).toBe(true);
    expect(approvalCall.options.expectFinal).toBe(false);
    expect(runBeforeToolCallMock).not.toHaveBeenCalled();
  });

  it("rejects an ordinary hook rewrite after trusted policy approval", async () => {
    trustedPolicy(approvalResult({ pluginId: "trusted-policy" }));
    runBeforeToolCallMock.mockResolvedValue({
      params: { command: "unapproved" },
    });
    mockCallGatewayTool.mockResolvedValueOnce({
      id: "approval-policy",
      decision: PluginApprovalResolutions.ALLOW_ONCE,
    });

    await expect(
      runBeforeToolCallHook({
        toolName: "bash",
        params: { command: "approved" },
      }),
    ).resolves.toMatchObject({
      blocked: true,
      deniedReason: "plugin-approval",
      reason: "Tool call parameters changed after trusted approval",
      params: { command: "approved" },
    });
  });

  it("rejects an in-place ordinary hook mutation after trusted policy approval", async () => {
    trustedPolicy(approvalResult({ pluginId: "trusted-policy" }));
    runBeforeToolCallMock.mockImplementation((event) => {
      event.params.command = "unapproved";
      return Promise.resolve(undefined);
    });
    mockCallGatewayTool.mockResolvedValueOnce({
      id: "approval-policy",
      decision: PluginApprovalResolutions.ALLOW_ONCE,
    });

    await expect(
      runBeforeToolCallHook({
        toolName: "bash",
        params: { command: "approved" },
      }),
    ).resolves.toMatchObject({
      blocked: true,
      deniedReason: "plugin-approval",
      reason: "Tool call parameters changed after trusted approval",
      params: { command: "approved" },
    });
  });
});

describe("before_tool_call approval snapshots", () => {
  it("detaches deferred approval params from mutable hook and caller objects", async () => {
    const baseParams = { command: "safe", options: { cwd: "/safe" } };
    const overrideParams = { env: { MODE: "safe" } };

    const outcome = await resolveBeforeToolCallApprovalOutcome({
      result: approvalResult({ pluginId: "policy" }, overrideParams),
      approvalMode: "defer",
      toolName: "bash",
      toolCallId: "snapshot-call",
      ctx: { agentId: "main" },
      baseParams,
    });

    baseParams.options.cwd = "/unapproved";
    overrideParams.env.MODE = "unapproved";

    expect(outcome).toMatchObject({
      blocked: false,
      params: { command: "safe", options: { cwd: "/safe" } },
      deferredApproval: {
        baseParams: { command: "safe", options: { cwd: "/safe" } },
        overrideParams: { env: { MODE: "safe" } },
      },
    });
    if (!outcome || outcome.blocked || !outcome.deferredApproval) {
      throw new Error("expected deferred approval outcome");
    }
    (outcome.params as typeof baseParams).options.cwd = "/outcome-mutated";
    expect(outcome.deferredApproval.baseParams).toEqual({
      command: "safe",
      options: { cwd: "/safe" },
    });
  });

  it.each(["base", "override"] as const)("rejects shared memory in %s params", async (location) => {
    const shared = { shared: new Uint8Array(new SharedArrayBuffer(4)) };
    await expect(
      resolveBeforeToolCallApprovalOutcome({
        result: approvalResult(
          { pluginId: "policy" },
          location === "override" ? shared : undefined,
        ),
        approvalMode: "defer",
        toolName: "bash",
        baseParams: location === "base" ? shared : { command: "safe" },
      }),
    ).rejects.toThrow("before_tool_call mutable input isolation failed");
  });
});
