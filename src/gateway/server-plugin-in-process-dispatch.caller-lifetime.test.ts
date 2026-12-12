import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  runWithSessionMcpToolCallAuthority,
  withSessionMcpCallerAuthority,
} from "../agents/agent-bundle-mcp-request-context.js";
import { createAdmittedHostCapabilityTestFixture } from "../agents/harness/host-capability.test-support.js";
import type { AnyAgentTool } from "../agents/tools/common.js";
import { getGatewayToolCallerIdentity } from "../agents/tools/gateway-caller-context.js";
import { composePreparedOnlySessionSource } from "../config/sessions/session-source-authority.js";
import { pluginInvocationContext } from "../plugins/plugin-instance-scope.js";
import { createTestInstance } from "../plugins/plugin-instance.test-support.js";
import { PluginInvocationScope } from "../plugins/plugin-invocation-scope.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { createDeferredCore } from "../shared/deferred.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { dispatchGatewayMethodInProcess } from "./server-plugin-in-process-dispatch.js";
import { createContext } from "./server-plugin-in-process-dispatch.test-support.js";

const startTurn = vi.hoisted(() => vi.fn());

// mock-isolation: Keep real dispatch/caller owners; control only turn acceptance and settlement.
vi.mock("./agent-turn/agent-turn-service.js", () => ({
  createAgentTurnService: () => ({ startTurn }),
}));

describe("in-process agent caller lifetime", () => {
  beforeEach(() => {
    startTurn.mockReset();
  });

  it("starts a child outside the spawning plugin invocation", async () => {
    const context = createContext();
    const registry = createEmptyPluginRegistry();
    const instance = createTestInstance("child-scope-probe");
    const parent = new PluginInvocationScope(registry, [instance]);
    let childEffect: (() => string) | undefined;
    const tool = instance.wrap(() => "child tool completed");
    startTurn.mockImplementation(async ({ io }) => {
      const childScope = pluginInvocationContext.getStore();
      childEffect = () =>
        childScope ? (childScope.lookup(instance)?.run(tool) ?? tool()) : tool();
      io.emitAcceptance([true, { runId: "scope-child", status: "accepted" }, undefined]);
    });
    await parent.run(() =>
      dispatchGatewayMethodInProcess(
        "agent",
        { message: "probe", idempotencyKey: "scope-child" },
        { forceSyntheticClient: true, resolveGatewayContext: () => context },
      ),
    );
    parent.release();
    expect(childEffect).toBeDefined();
    expect(childEffect!()).toBe("child tool completed");
  });

  it("keeps configured MCP calls of an accepted agent turn independent of the launching tool call", async () => {
    await withOpenClawTestState({ label: "agent-mcp-handoff" }, async () => {
      const context = createContext();
      const release = createDeferredCore();
      const serverRequest = vi.fn(async () => "fixture result");
      const expired = (current: () => boolean) => () => {
        if (!current()) {
          throw new Error("Tool call authorization expired");
        }
      };
      let continuation: Promise<string> | undefined;
      let launchingCallCurrent = true;
      startTurn.mockImplementation(({ io }) => {
        continuation = (async () => {
          io.emitAcceptance([true, { runId: "mcp-child", status: "accepted" }, undefined]);
          await release.promise;
          // The child's own revoked authority still refuses its configured-server requests.
          await expect(
            runWithSessionMcpToolCallAuthority(
              expired(() => false),
              async () => await withSessionMcpCallerAuthority(serverRequest)(),
            ),
          ).rejects.toThrow("Tool call authorization expired");
          // The child's configured-server runtime binds requests to the ambient call authority.
          return await withSessionMcpCallerAuthority(serverRequest)();
        })();
        void continuation.catch(() => {});
        return continuation;
      });
      try {
        const launchingCall = expired(() => launchingCallCurrent);
        await runWithSessionMcpToolCallAuthority(launchingCall, () =>
          dispatchGatewayMethodInProcess(
            "agent",
            { message: "probe", idempotencyKey: "mcp-child", sessionKey: "agent:main:target" },
            { forceSyntheticClient: true, resolveGatewayContext: () => context },
          ),
        );
        // The launching turn ends and its loopback grant is revoked.
        launchingCallCurrent = false;
        // The revoked launching call itself stays refused.
        await expect(
          runWithSessionMcpToolCallAuthority(
            launchingCall,
            async () => await withSessionMcpCallerAuthority(serverRequest)(),
          ),
        ).rejects.toThrow("Tool call authorization expired");
        release.resolve();
        await expect(continuation).resolves.toBe("fixture result");
        expect(serverRequest).toHaveBeenCalledOnce();
      } finally {
        release.resolve();
        await Promise.allSettled(continuation ? [continuation] : []);
      }
    });
  });

  it.each(["host", "admission"] as const)(
    "detaches an accepted agent turn from the caller's %s lifetime",
    async (owner) => {
      await withOpenClawTestState({ label: "agent-caller-handoff" }, async (state) => {
        const context = createContext();
        const host = await createAdmittedHostCapabilityTestFixture({
          runId: `caller-${owner}`,
          agentId: "main",
          sessionKey: "agent:main:requester",
          workspaceDir: state.workspaceDir,
        });
        const release = createDeferredCore();
        let continuation: Promise<ReturnType<typeof getGatewayToolCallerIdentity>> | undefined;
        const accepted = { runId: `target-${owner}`, status: "accepted" };
        startTurn.mockImplementation(({ io }) => {
          continuation = (async () => {
            io.emitAcceptance([true, accepted, undefined]);
            await release.promise;
            // Tool-catalog construction captures this same original assertion.
            composePreparedOnlySessionSource(getGatewayToolCallerIdentity())?.();
            return getGatewayToolCallerIdentity();
          })();
          void continuation.catch(() => {});
          return continuation;
        });
        const tool: AnyAgentTool = {
          name: "launch_probe",
          label: "Launch probe",
          description: "Launch a synthetic agent turn",
          parameters: { type: "object", properties: {} },
          execute: async () => {
            const caller = getGatewayToolCallerIdentity();
            expect(caller?.operationalRunInstance).toBe(
              host.admittedRunContext.operationalRunInstance,
            );
            const result = await dispatchGatewayMethodInProcess(
              "agent",
              {
                message: "handoff probe",
                idempotencyKey: accepted.runId,
                sessionKey: "agent:main:target",
              },
              { forceSyntheticClient: true, resolveGatewayContext: () => context },
            );
            expect(result).toEqual(accepted);
            expect(getGatewayToolCallerIdentity()).toBe(caller);
            return { content: [], details: {} };
          },
        };
        try {
          const [bound] = host.hostCapabilities.bindToolSurface([tool]);
          await bound!.execute("launch-probe", {});
          if (owner === "host") {
            host.closeHost();
          } else {
            host.closeAdmission();
          }
          release.resolve();
          expect(continuation).toBeDefined();
          await expect(continuation).resolves.toBeUndefined();
        } finally {
          release.resolve();
          await Promise.allSettled(continuation ? [continuation] : []);
          host.closeHost();
          host.closeAdmission();
        }
      });
    },
  );
});
