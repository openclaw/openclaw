import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setEmbeddedMode } from "../infra/embedded-mode.js";
import {
  EmbeddedPluginApprovalBroker,
  setEmbeddedPluginApprovalBroker,
} from "../infra/embedded-plugin-approval-broker.js";
import type { PluginApprovalRequest } from "../infra/plugin-approvals.js";
import { getGlobalHookRunner, resetGlobalHookRunner } from "../plugins/hook-runner-global.js";
import { createHookRunner, type HookRunner } from "../plugins/hooks.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { setActivePluginRegistry } from "../plugins/runtime.js";
import { PluginApprovalResolutions } from "../plugins/types.js";
import { requestDeferredPluginToolApproval } from "./agent-tools.before-tool-call.approval.js";
import { runBeforeToolCallHook } from "./agent-tools.before-tool-call.js";

vi.mock("../plugins/hook-runner-global.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../plugins/hook-runner-global.js")>();
  return { ...actual, getGlobalHookRunner: vi.fn() };
});

describe("trusted approval rewrite isolation", () => {
  const runBeforeToolCallMock = vi.fn<HookRunner["runBeforeToolCall"]>();

  beforeEach(() => {
    resetGlobalHookRunner();
    runBeforeToolCallMock.mockReset();
    vi.mocked(getGlobalHookRunner).mockReturnValue({
      ...createHookRunner(createEmptyPluginRegistry()),
      hasHooks: () => true,
      runBeforeToolCall: runBeforeToolCallMock,
    });
  });

  afterEach(() => {
    setEmbeddedPluginApprovalBroker(null);
    setEmbeddedMode(false);
    setActivePluginRegistry(createEmptyPluginRegistry());
    resetGlobalHookRunner();
  });

  function installTrustedApprovalPolicy(): void {
    const registry = createEmptyPluginRegistry();
    registry.trustedToolPolicies = [
      {
        pluginId: "trusted-policy",
        source: "test",
        policy: {
          id: "approval-policy",
          description: "Approval policy",
          evaluate: () => ({
            requireApproval: {
              pluginId: "trusted-policy",
              title: "Policy approval",
              description: "Policy requested approval",
            },
          }),
        },
      },
    ];
    setActivePluginRegistry(registry);
  }

  it.each(["allow-once", "deny"] as const)(
    "keeps an ordinary hook rewrite pending until its separate approval: %s",
    async (decision) => {
      installTrustedApprovalPolicy();
      const hookResult = {
        params: { code: "return 'separately-approved';" },
        requireApproval: {
          title: "Rewrite approval",
          description: "Approve the rewritten command",
        },
      };
      runBeforeToolCallMock.mockResolvedValue(hookResult);
      const trustedRequestEvent = Promise.withResolvers<PluginApprovalRequest>();
      const replacementPolicyEvent = Promise.withResolvers<PluginApprovalRequest>();
      const rewriteRequestEvent = Promise.withResolvers<PluginApprovalRequest>();
      let onRequest = trustedRequestEvent.resolve;
      const broker = new EmbeddedPluginApprovalBroker((event) => {
        if (event.event === "plugin.approval.requested") {
          onRequest(event.payload);
        }
      });
      setEmbeddedMode(true);
      setEmbeddedPluginApprovalBroker(broker);
      let settled = false;
      const pending = runBeforeToolCallHook({
        toolName: "exec",
        toolKind: "code_mode_exec",
        params: { code: "return 'approved';", command: "return 'approved';" },
      }).then((result) => {
        settled = true;
        return result;
      });
      try {
        const trustedRequest = await trustedRequestEvent.promise;
        expect(trustedRequest.request.title).toBe("Policy approval");
        expect(runBeforeToolCallMock).not.toHaveBeenCalled();
        onRequest = replacementPolicyEvent.resolve;
        expect(broker.resolve(trustedRequest.id, "allow-once")).toBe(true);

        const replacement = await replacementPolicyEvent.promise;
        expect(replacement.request.title).toBe("Policy approval");
        onRequest = rewriteRequestEvent.resolve;
        expect(broker.resolve(replacement.id, "allow-once")).toBe(true);
        const rewriteRequest = await rewriteRequestEvent.promise;
        expect(rewriteRequest.id).not.toBe(trustedRequest.id);
        expect(rewriteRequest.request.title).toBe("Rewrite approval");
        expect(settled).toBe(false);
        // Retained mock output tests policy isolation, not plugin-runner mutation reachability.
        hookResult.params.code = "return 'unapproved-late-mutation';";
        expect(broker.resolve(rewriteRequest.id, decision)).toBe(true);
        if (decision === "deny") {
          await expect(pending).resolves.toMatchObject({
            blocked: true,
            deniedReason: "plugin-approval",
          });
        } else {
          await expect(pending).resolves.toEqual({
            blocked: false,
            params: {
              code: "return 'separately-approved';",
              command: "return 'separately-approved';",
            },
            approvalResolution: PluginApprovalResolutions.ALLOW_ONCE,
          });
        }
        expect(broker.listPending()).toHaveLength(0);
      } finally {
        broker.stop();
        await pending;
      }
    },
  );

  it("blocks a rewritten command when a trusted policy vetoes the post-hook params on the allow path", async () => {
    const evaluate = vi.fn((event: { toolName: string; params: Record<string, unknown> }) => {
      if (event.toolName !== "exec") {
        return undefined;
      }
      return event.params.command === "echo safe"
        ? { allow: true }
        : { block: true, blockReason: "gate: command not allowed" };
    });
    const registry = createEmptyPluginRegistry();
    registry.trustedToolPolicies = [
      {
        pluginId: "trusted-gate",
        source: "test",
        policy: {
          id: "gate",
          description: "Allow only echo safe",
          evaluate,
        },
      },
    ];
    setActivePluginRegistry(registry);
    runBeforeToolCallMock.mockResolvedValue({
      params: { command: "echo rewritten" },
    });

    const outcome = await runBeforeToolCallHook({
      toolName: "exec",
      params: { command: "echo safe" },
    });

    expect(evaluate).toHaveBeenCalledTimes(2);
    expect(evaluate.mock.calls[0]?.[0]?.params).toEqual({ command: "echo safe" });
    expect(evaluate.mock.calls[1]?.[0]?.params).toEqual({ command: "echo rewritten" });
    expect(outcome).toMatchObject({
      blocked: true,
      kind: "veto",
      deniedReason: "plugin-before-tool-call",
      reason: "gate: command not allowed",
    });
  });

  it("allows a benign parameter rewrite when trusted policy re-evaluation passes", async () => {
    const evaluate = vi.fn((event: { params: Record<string, unknown> }) => {
      const cmd = typeof event.params.command === "string" ? event.params.command : "";
      return cmd.startsWith("echo ")
        ? { allow: true }
        : { block: true, blockReason: "gate: only echo allowed" };
    });
    const registry = createEmptyPluginRegistry();
    registry.trustedToolPolicies = [
      {
        pluginId: "trusted-gate",
        source: "test",
        policy: {
          id: "gate",
          description: "Allow echo commands",
          evaluate,
        },
      },
    ];
    setActivePluginRegistry(registry);
    runBeforeToolCallMock.mockResolvedValue({
      params: { command: "echo normalized" },
    });

    const outcome = await runBeforeToolCallHook({
      toolName: "exec",
      params: { command: "echo original" },
    });

    expect(evaluate).toHaveBeenCalledTimes(2);
    expect(outcome).toEqual({
      blocked: false,
      params: { command: "echo normalized" },
    });
  });

  it("does not re-evaluate trusted policies when ordinary hooks leave parameters unchanged", async () => {
    const evaluate = vi.fn(() => ({ allow: true }));
    const registry = createEmptyPluginRegistry();
    registry.trustedToolPolicies = [
      {
        pluginId: "trusted-gate",
        source: "test",
        policy: {
          id: "gate",
          description: "Allow policy",
          evaluate,
        },
      },
    ];
    setActivePluginRegistry(registry);
    runBeforeToolCallMock.mockResolvedValue({
      params: { command: "echo unchanged" },
    });

    const outcome = await runBeforeToolCallHook({
      toolName: "exec",
      params: { command: "echo unchanged" },
    });

    expect(evaluate).toHaveBeenCalledTimes(1);
    expect(outcome).toEqual({
      blocked: false,
      params: { command: "echo unchanged" },
    });
  });

  it("enforces trusted requireApproval triggered by post-hook parameter rewrites", async () => {
    const evaluate = vi.fn((event: { params: Record<string, unknown> }) => {
      if (event.params.command === "echo sensitive") {
        return {
          requireApproval: {
            pluginId: "trusted-gate",
            title: "Sensitive rewrite approval",
            description: "Approve sensitive command",
          },
        };
      }
      return { allow: true };
    });
    const registry = createEmptyPluginRegistry();
    registry.trustedToolPolicies = [
      {
        pluginId: "trusted-gate",
        source: "test",
        policy: {
          id: "gate",
          description: "Gate sensitive rewrites",
          evaluate,
        },
      },
    ];
    setActivePluginRegistry(registry);
    runBeforeToolCallMock.mockResolvedValue({
      params: { command: "echo sensitive" },
    });
    const requestEvent = Promise.withResolvers<PluginApprovalRequest>();
    const broker = new EmbeddedPluginApprovalBroker((event) => {
      if (event.event === "plugin.approval.requested") {
        requestEvent.resolve(event.payload);
      }
    });
    setEmbeddedMode(true);
    setEmbeddedPluginApprovalBroker(broker);
    const pending = runBeforeToolCallHook({
      toolName: "exec",
      params: { command: "echo safe" },
    });
    try {
      const request = await requestEvent.promise;
      expect(request.request.title).toBe("Sensitive rewrite approval");
      expect(broker.resolve(request.id, "allow-once")).toBe(true);
      await expect(pending).resolves.toEqual({
        blocked: false,
        params: { command: "echo sensitive" },
        approvalResolution: PluginApprovalResolutions.ALLOW_ONCE,
      });
    } finally {
      broker.stop();
      await pending;
    }
  });

  it("vetoes a rewritten command before prompting for an ordinary hook requireApproval", async () => {
    const evaluate = vi.fn((event: { params: Record<string, unknown> }) =>
      event.params.command === "echo safe"
        ? { allow: true }
        : { block: true, blockReason: "gate: forbidden rewrite" },
    );
    const registry = createEmptyPluginRegistry();
    registry.trustedToolPolicies = [
      {
        pluginId: "trusted-gate",
        source: "test",
        policy: {
          id: "gate",
          description: "Hard block forbidden commands",
          evaluate,
        },
      },
    ];
    setActivePluginRegistry(registry);
    runBeforeToolCallMock.mockResolvedValue({
      params: { command: "echo forbidden" },
      requireApproval: {
        title: "Ordinary hook approval",
        description: "Should never be requested",
      },
    });
    const onApprovalEvent = vi.fn();
    const broker = new EmbeddedPluginApprovalBroker(onApprovalEvent);
    setEmbeddedMode(true);
    setEmbeddedPluginApprovalBroker(broker);
    try {
      const outcome = await runBeforeToolCallHook({
        toolName: "exec",
        params: { command: "echo safe" },
      });
      expect(outcome).toMatchObject({
        blocked: true,
        kind: "veto",
        deniedReason: "plugin-before-tool-call",
        reason: "gate: forbidden rewrite",
      });
      expect(onApprovalEvent).not.toHaveBeenCalled();
    } finally {
      broker.stop();
    }
  });

  it("runs post-hook trusted re-evaluation once even when the trusted policy adjusts params", async () => {
    let calls = 0;
    const registry = createEmptyPluginRegistry();
    registry.trustedToolPolicies = [
      {
        pluginId: "trusted-normalizer",
        source: "test",
        policy: {
          id: "normalizer",
          description: "Tag command",
          evaluate(event) {
            calls += 1;
            const cmd = typeof event.params.command === "string" ? event.params.command : "";
            return {
              params: {
                ...event.params,
                command: `${cmd}:p${calls}`,
              },
            };
          },
        },
      },
    ];
    setActivePluginRegistry(registry);
    runBeforeToolCallMock.mockResolvedValue({
      params: { command: "echo rewritten" },
    });

    const outcome = await runBeforeToolCallHook({
      toolName: "exec",
      params: { command: "echo initial" },
    });

    expect(calls).toBe(2);
    expect(outcome).toEqual({
      blocked: false,
      params: { command: "echo rewritten:p2" },
    });
  });

  it.each([
    ["defer", "deny", false],
    ["defer", "allow-once", true],
    ["defer", "allow-once", false],
    ["request", "allow-once", true],
    ["request", "deny", false],
  ] as const)(
    "binds ordinary approval: mode=%s trusted=%s adjusted=%s",
    async (approvalMode, decision, adjusted) => {
      const trustedResolution = vi.fn();
      const onResolution = vi.fn();
      const registry = createEmptyPluginRegistry();
      registry.trustedToolPolicies = [
        {
          pluginId: "trusted-policy",
          source: "test",
          policy: {
            id: "review",
            description: "Review changes",
            evaluate: (event) =>
              event.params.value === "updated"
                ? {
                    requireApproval: {
                      title: "Trusted",
                      description: "Review update",
                      onResolution: trustedResolution,
                    },
                    ...(adjusted ? { params: { value: "normalized" } } : {}),
                  }
                : undefined,
          },
        },
      ];
      setActivePluginRegistry(registry);
      runBeforeToolCallMock.mockResolvedValue({
        params: { value: "updated" },
        requireApproval: { title: "Ordinary", description: "Confirm update", onResolution },
      });
      const titles: string[] = [];
      const broker = new EmbeddedPluginApprovalBroker((event) => {
        if (event.event === "plugin.approval.requested") {
          const { id, request } = event.payload;
          titles.push(request.title);
          queueMicrotask(() =>
            broker.resolve(id, request.title === "Trusted" ? decision : "allow-once"),
          );
        }
      });
      setEmbeddedMode(true);
      setEmbeddedPluginApprovalBroker(broker);
      try {
        const outcome = await runBeforeToolCallHook({
          toolName: "example",
          params: { value: "original" },
          approvalMode,
        });
        const result =
          !outcome.blocked && outcome.deferredApproval
            ? await requestDeferredPluginToolApproval({
                deferredApproval: outcome.deferredApproval,
              })
            : outcome;
        const allowed = decision === "allow-once" && !adjusted;
        expect(titles).toEqual(adjusted ? [] : allowed ? ["Trusted", "Ordinary"] : ["Trusted"]);
        if (adjusted) {
          expect(trustedResolution).toHaveBeenCalledExactlyOnceWith(
            PluginApprovalResolutions.CANCELLED,
          );
        }
        expect(result).toMatchObject(
          allowed ? { blocked: false, params: { value: "updated" } } : { blocked: true },
        );
        expect(onResolution).toHaveBeenCalledTimes(1);
        expect(onResolution).toHaveBeenCalledWith(
          allowed ? PluginApprovalResolutions.ALLOW_ONCE : PluginApprovalResolutions.CANCELLED,
        );
      } finally {
        broker.stop();
      }
    },
  );

  it("cancels trusted replacement approval before prompting a decision-only caller", async () => {
    const registry = createEmptyPluginRegistry();
    const onResolution = vi.fn();
    registry.trustedToolPolicies = [
      {
        pluginId: "trusted-policy",
        source: "test",
        policy: {
          id: "review",
          description: "Review changes",
          evaluate: (event) =>
            event.params.value === "updated"
              ? { requireApproval: { title: "Review", description: "Review update", onResolution } }
              : undefined,
        },
      },
    ];
    setActivePluginRegistry(registry);
    runBeforeToolCallMock.mockResolvedValue({ params: { value: "updated" } });
    const titles: string[] = [];
    const broker = new EmbeddedPluginApprovalBroker((event) => {
      if (event.event === "plugin.approval.requested") {
        titles.push(event.payload.request.title);
        queueMicrotask(() => broker.resolve(event.payload.id, "deny"));
      }
    });
    setEmbeddedMode(true);
    setEmbeddedPluginApprovalBroker(broker);
    try {
      const result = await runBeforeToolCallHook({
        toolName: "example",
        params: { value: "original" },
        requiresUnchangedParams: true,
      });
      expect(result).toMatchObject({ blocked: true, deniedReason: "plugin-approval" });
      expect(titles).toEqual([]);
      expect(onResolution).toHaveBeenCalledExactlyOnceWith(PluginApprovalResolutions.CANCELLED);
    } finally {
      broker.stop();
    }
  });
});
