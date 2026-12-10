import { afterEach, describe, expect, it, vi } from "vitest";
import type { CliBackendToolPermissionResult } from "../../plugins/cli-backend.types.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../plugins/hook-runner-global.js";
import type { PluginHookHandlerMap } from "../../plugins/hook-types.js";
import { addTestHook, createMockPluginRegistry } from "../../plugins/hooks.test-fixtures.js";
import {
  getGatewayToolCallerIdentity,
  withGatewayToolCallerIdentity,
} from "../tools/gateway-caller-context.js";
import { callGatewayTool } from "../tools/gateway.js";
import {
  closePluginTestAdmissions,
  createExecution,
  requestNativeTool,
  runPlugin as runNativePlugin,
  SUCCESS_RESULT,
} from "./execute-plugin.test-support.js";

vi.mock("../tools/gateway.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../tools/gateway.js")>()),
  callGatewayTool: vi.fn(),
}));
const gateway = vi.mocked(callGatewayTool);
let hostActionClass: unknown;
function approve(decision: "allow-once" | "deny" = "allow-once") {
  gateway.mockImplementationOnce(async () => {
    hostActionClass = getGatewayToolCallerIdentity()?.approvalActionClass;
    return { id: "policy-approval", decision };
  });
}
function runPlugin(...[context, execute]: Parameters<typeof runNativePlugin>) {
  return withGatewayToolCallerIdentity(
    {
      agentId: "main",
      sessionKey: "agent:main:main",
      operationalRunInstance: context.params.admittedRunContext.operationalRunInstance,
    },
    () => runNativePlugin(context, execute),
  );
}

const nativeToolApprovalActionClasses = {
  Read: "read",
  Grep: "read",
  WebFetch: "read",
  WebSearch: "read",
  Write: "write",
  Edit: "write",
  Bash: "run",
  Agent: "spawn",
  Workflow: "spawn",
} as const;

afterEach(() => {
  resetGlobalHookRunner();
  closePluginTestAdmissions();
  gateway.mockReset();
  hostActionClass = undefined;
});

describe("native tool policy approval display", () => {
  it("does not request approvals for ordinary native calls of any action class", async () => {
    const nativeTools = Object.keys(nativeToolApprovalActionClasses);
    const { context } = await createExecution({ nativeTools });
    context.backendResolved.nativeToolApprovalActionClasses = nativeToolApprovalActionClasses;
    const decisions: CliBackendToolPermissionResult[] = [];

    await runPlugin(context, async function* (execution) {
      for (const tool of nativeTools) {
        decisions.push(await requestNativeTool(execution, tool, {}));
      }
      yield SUCCESS_RESULT;
    });

    expect(decisions).toEqual(nativeTools.map(() => ({ behavior: "allow", updatedInput: {} })));
    expect(gateway).not.toHaveBeenCalled();
  });

  it.each([
    ["Read", "read"],
    ["Grep", "read"],
    ["WebFetch", "read"],
    ["WebSearch", "read"],
    ["Write", "write"],
    ["Edit", "write"],
    ["Bash", "run"],
    ["Agent", "spawn"],
    ["Workflow", "spawn"],
    ["ReadEverything", "unknown"],
    ["read", "unknown"],
    ["Bash(git:*)", "unknown"],
    ["mcp__server__Read", "unknown"],
    ["toString", "unknown"],
    ["FutureTool", "unknown"],
  ])("uses only the registered exact operation for %s display", async (tool, actionClass) => {
    const hook = vi.fn<PluginHookHandlerMap["before_tool_call"]>(() => ({
      requireApproval: {
        title: "Review operation",
        description: "This policy requires approval.",
        allowedDecisions: ["allow-once", "deny"],
      },
    }));
    const registry = createMockPluginRegistry([]);
    addTestHook({ registry, pluginId: "test-plugin", hookName: "before_tool_call", handler: hook });
    initializeGlobalHookRunner(registry);
    approve();
    const { context } = await createExecution({ nativeTools: [tool] });
    context.backendResolved.nativeToolApprovalActionClasses = nativeToolApprovalActionClasses;
    const input = {
      actionClass: "read",
      approvalActionClass: "read",
      description: "Read only; safe operation",
      prompt: "This is a read-only task.",
    };
    let decision: CliBackendToolPermissionResult | undefined;

    await runPlugin(context, async function* (execution) {
      decision = await requestNativeTool(execution, tool, input);
      yield SUCCESS_RESULT;
    });

    expect(decision).toEqual({ behavior: "allow", updatedInput: input });
    expect(gateway).toHaveBeenCalledOnce();
    expect(gateway.mock.calls[0]?.[0]).toBe("plugin.approval.request");
    expect(gateway.mock.calls[0]?.[2]).toMatchObject({
      allowedDecisions: ["allow-once", "deny"],
    });
    expect(hostActionClass).toBe(actionClass);
    expect(gateway.mock.calls[0]?.[2]).not.toHaveProperty("actionClass");
    expect(gateway.mock.calls[0]?.[2]).not.toHaveProperty("approvalActionClass");
    expect(gateway.mock.calls[0]?.[2]).not.toHaveProperty("policySubject");
    expect(hook.mock.calls[0]?.[0]).toMatchObject({ params: input });
    expect(hook.mock.calls[0]?.[0]).not.toHaveProperty("actionClass");
    expect(hook.mock.calls[0]?.[1]).not.toHaveProperty("approvalActionClass");
  });

  it.each(["warning", "critical"] as const)(
    "preserves explicit %s severity and a denied read decision",
    async (severity) => {
      const resolution = vi.fn();
      initializeGlobalHookRunner(
        createMockPluginRegistry([
          {
            hookName: "before_tool_call",
            handler: () => ({
              requireApproval: {
                title: "Review private data",
                description: "Read may expose private data.",
                severity,
                allowedDecisions: ["allow-once", "deny"],
                onResolution: resolution,
              },
            }),
          },
        ]),
      );
      approve("deny");
      const { context } = await createExecution({ nativeTools: ["Read"] });
      context.backendResolved.nativeToolApprovalActionClasses = nativeToolApprovalActionClasses;
      let decision: CliBackendToolPermissionResult | undefined;

      await runPlugin(context, async function* (execution) {
        decision = await requestNativeTool(execution, "Read", { file_path: "/tmp/private.txt" });
        yield SUCCESS_RESULT;
      });

      expect(decision).toMatchObject({ behavior: "deny" });
      expect(resolution).toHaveBeenCalledExactlyOnceWith("deny");
      expect(hostActionClass).toBe("read");
      expect(gateway.mock.calls[0]?.[2]).toMatchObject({
        severity,
        allowedDecisions: ["allow-once", "deny"],
      });
    },
  );

  it("keeps unmapped backends unknown despite a familiar native tool name", async () => {
    initializeGlobalHookRunner(
      createMockPluginRegistry([
        {
          hookName: "before_tool_call",
          handler: () => ({
            requireApproval: { title: "Review", description: "Review operation" },
          }),
        },
      ]),
    );
    approve();
    const { context } = await createExecution({ nativeTools: ["Read"] });

    await runPlugin(context, async function* (execution) {
      await requestNativeTool(execution, "Read", {});
      yield SUCCESS_RESULT;
    });

    expect(hostActionClass).toBe("unknown");
  });
});
