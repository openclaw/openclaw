import { expect, it, vi } from "vitest";
import { initializeGlobalHookRunner } from "../../plugins/hook-runner-global.js";
import { createMockPluginRegistry } from "../../plugins/hooks.test-fixtures.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import {
  testing,
  invokeNativeHookRelay,
  type registerNativeHookRelay,
  resolveNativeHookRelayDeferredToolApproval,
} from "./native-hook-relay.js";
import { registerTestNativeHookRelay as registerRelay } from "./native-hook-relay.test-support.js";
export function invokeRelay(
  relayId: string,
  event: Parameters<typeof invokeNativeHookRelay>[0]["event"],
  rawPayload: unknown,
  options: Omit<
    Parameters<typeof invokeNativeHookRelay>[0],
    "provider" | "relayId" | "event" | "rawPayload"
  > = {},
) {
  return invokeNativeHookRelay({ provider: "codex", relayId, event, rawPayload, ...options });
}

export function registerAgentRelay(
  overrides: Partial<Parameters<typeof registerNativeHookRelay>[0]> = {},
) {
  return registerRelay({
    agentId: "agent-1",
    sessionKey: "agent:main:session-1",
    ...overrides,
  });
}

export function registerRewriteTests() {
  it("cancels an unsupported PreToolUse rewrite before the first prompt", async () => {
    const onResolution = vi.fn();
    const registry = createMockPluginRegistry([
      {
        hookName: "before_tool_call",
        handler: () => ({ params: { timeout: 30 } }),
      },
    ]);
    registry.trustedToolPolicies = [
      {
        pluginId: "policy-plugin",
        source: "test",
        policy: {
          id: "review",
          description: "Review changed options",
          evaluate: (event) =>
            event.params.timeout === 30
              ? {
                  requireApproval: {
                    onResolution,
                    title: "Review",
                    description: "Review changed options",
                  },
                }
              : undefined,
        },
      },
    ];
    setActivePluginRegistry(registry);
    initializeGlobalHookRunner(registry);
    const relay = registerAgentRelay();
    const toolUseId = "native-deferred-rewrite";
    const response = await invokeRelay(relay.relayId, "pre_tool_use", {
      hook_event_name: "PreToolUse",
      cwd: "/repo",
      tool_name: "Bash",
      tool_use_id: toolUseId,
      tool_input: { cmd: "pwd" },
    });
    expect(JSON.parse(response.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
    expect(JSON.parse(response.stdout).hookSpecificOutput.permissionDecisionReason).toBe(
      "OpenClaw tool policy rewrote Codex native tool input that Codex cannot apply; refusing original request. Only `command` can change for Bash and apply_patch. MCP arguments must be a JSON object within plugin hook limits, and the rewrite must not contain a number that JavaScript parsing altered.",
    );
    expect(onResolution).toHaveBeenCalledExactlyOnceWith("cancelled");
  });

  it("cancels an unsupported deferred rewrite before the first prompt", async () => {
    const onResolution = vi.fn();
    initializeGlobalHookRunner(
      createMockPluginRegistry([
        {
          hookName: "before_tool_call",
          handler: vi.fn(async () => ({
            params: { command: "pwd -P" },
            requireApproval: {
              onResolution,
              title: "Needs approval",
              description: "native command",
            },
          })),
        },
      ]),
    );
    const relay = registerAgentRelay();
    const toolUseId = "native-deferred-rewrite";
    await invokeRelay(relay.relayId, "pre_tool_use", {
      hook_event_name: "PreToolUse",
      openclaw_approval_mode: "report",
      cwd: "/repo",
      tool_name: "Bash",
      tool_use_id: toolUseId,
      tool_input: { cmd: "pwd" },
    });
    const requester = vi.fn(async () => ({ blocked: false as const, params: {} }));
    testing.setNativeHookRelayDeferredToolApprovalRequesterForTests(requester);
    await expect(
      resolveNativeHookRelayDeferredToolApproval({ relayId: relay.relayId, toolUseId }),
    ).resolves.toMatchObject({ handled: true, outcome: "denied" });
    expect(requester).not.toHaveBeenCalled();
    expect(onResolution).toHaveBeenCalledWith("cancelled");
  });
}
