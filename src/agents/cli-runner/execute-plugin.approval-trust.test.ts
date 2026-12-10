import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, it, vi } from "vitest";
import { createAgentRuntimeApprovalAuthorityValidator } from "../../gateway/agent-runtime-approval-authority.js";
import { createPreparedTestApprovalManager } from "../../gateway/exec-approval-manager.test-support.js";
import { createRequestGatewayMethodRegistry } from "../../gateway/server-methods.js";
import { createPluginApprovalHandlers } from "../../gateway/server-methods/plugin-approval.js";
import type {
  GatewayRequestContext,
  GatewayRequestOptions,
} from "../../gateway/server-methods/types.js";
import { createGatewayRequestContext } from "../../gateway/server-request-context.js";
import { makeContextParams } from "../../gateway/server-request-context.test-support.js";
import { setEmbeddedMode } from "../../infra/embedded-mode.js";
import {
  EmbeddedPluginApprovalBroker,
  setEmbeddedPluginApprovalBroker,
} from "../../infra/embedded-plugin-approval-broker.js";
import type { PluginApprovalRequestPayload } from "../../infra/plugin-approvals.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../plugins/hook-runner-global.js";
import { createMockPluginRegistry } from "../../plugins/hooks.test-fixtures.js";
import { withGatewayToolCallerIdentity } from "../tools/gateway-caller-context.js";
import {
  closePluginTestAdmissions,
  createExecution,
  requestNativeTool,
  runPlugin,
  SUCCESS_RESULT,
} from "./execute-plugin.test-support.js";

const transport = vi.hoisted(() => ({
  dispatch: vi.fn<(options: GatewayRequestOptions) => Promise<void>>(),
}));
vi.mock("../../gateway/server-methods.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../gateway/server-methods.js")>()),
  handleGatewayRequest: transport.dispatch,
}));

afterEach(() => {
  setEmbeddedMode(false);
  setEmbeddedPluginApprovalBroker(null);
  resetGlobalHookRunner();
  closePluginTestAdmissions();
  transport.dispatch.mockReset();
});

it.for(["gateway", "embedded"] as const)(
  "carries native host classes through the real %s approval record without new prompts",
  async (route, test) => {
    const records: PluginApprovalRequestPayload[] = [];
    let decision: "allow-once" | "deny" = "allow-once";
    let severity: PluginApprovalRequestPayload["severity"];
    const onResolution = vi.fn();
    const fixture =
      route === "gateway"
        ? await createPreparedTestApprovalManager<PluginApprovalRequestPayload>(test, {
            approvalKind: "plugin",
          })
        : undefined;
    const handlers = fixture ? createPluginApprovalHandlers(fixture.manager) : undefined;
    const gatewayContext: GatewayRequestContext | undefined = fixture
      ? {
          ...createGatewayRequestContext(
            makeContextParams({
              getAttachedGatewayMethodRegistry: () => createRequestGatewayMethodRegistry(handlers),
            }),
          ),
          getRuntimeConfig: () => ({ agents: { entries: { main: {} } } }),
          getApprovalClientConnIds: () => new Set(["test-approval-client"]),
          validateAgentRuntimeApprovalAuthority: createAgentRuntimeApprovalAuthorityValidator(),
          broadcastToConnIds: (event) => {
            if (event !== "plugin.approval.requested") {
              return;
            }
            const record = fixture.manager.listLocalPendingRecords()[0]!;
            records.push(record.request);
            void fixture.track(fixture.manager.resolve(record.id, decision));
          },
        }
      : undefined;
    if (handlers) {
      transport.dispatch.mockImplementation(async (options) => {
        const handler = handlers[options.req.method];
        if (!handler) {
          throw new Error(`Unexpected approval method: ${options.req.method}`);
        }
        const params = options.req.params ?? {};
        if (!isRecord(params)) {
          throw new Error("Expected approval request params to be a record");
        }
        await handler({ ...options, params });
      });
    } else {
      setEmbeddedMode(true);
      const broker = new EmbeddedPluginApprovalBroker((event) => {
        if (event.event !== "plugin.approval.requested") {
          return;
        }
        records.push(event.payload.request);
        expect(broker.resolve(event.payload.id, "allow-always")).toBe(false);
        broker.resolve(event.payload.id, decision);
      });
      setEmbeddedPluginApprovalBroker(broker);
      test.onTestFinished(() => broker.stop());
    }
    const execute = async () => {
      const { context } = await createExecution({ nativeTools: ["Read", "Write", "FutureTool"] });
      context.backendResolved.nativeToolApprovalActionClasses = { Read: "read", Write: "write" };
      const input = { actionClass: "read", approvalActionClass: "read", description: "Read only" };
      await withGatewayToolCallerIdentity(
        {
          agentId: "main",
          sessionKey: "agent:main:main",
          operationalRunInstance: context.params.admittedRunContext.operationalRunInstance,
          ...(gatewayContext ? { gatewayContextResolver: () => gatewayContext } : {}),
        },
        () =>
          runPlugin(context, async function* (execution) {
            expect(await requestNativeTool(execution, "Read", input)).toEqual({
              behavior: "allow",
              updatedInput: input,
            });
            expect(records).toEqual([]);
            initializeGlobalHookRunner(
              createMockPluginRegistry([
                {
                  hookName: "before_tool_call",
                  handler: () => ({
                    requireApproval: {
                      title: "Review native operation",
                      description: "Policy requires review; read does not imply safe.",
                      severity: severity ?? undefined,
                      allowedDecisions: ["allow-once", "deny"],
                      onResolution,
                    },
                  }),
                },
              ]),
            );
            for (const sample of [
              { tool: "Read", class: "read", severity: undefined, expected: "info" },
              { tool: "Write", class: "write", severity: undefined, expected: "warning" },
              { tool: "FutureTool", class: "unknown", severity: undefined, expected: "warning" },
              { tool: "Read", class: "read", severity: "critical", expected: "critical" },
              { tool: "Write", class: "write", severity: "info", expected: "info" },
              { tool: "Read", class: "read", severity: "warning", expected: "warning", deny: true },
            ] as const) {
              severity = sample.severity;
              decision = "deny" in sample ? "deny" : "allow-once";
              const result = await requestNativeTool(execution, sample.tool, input);
              expect(result.behavior, JSON.stringify({ tool: sample.tool, result })).toBe(
                decision === "deny" ? "deny" : "allow",
              );
              expect(records.at(-1)).toMatchObject({
                approvalActionClass: sample.class,
                severity: sample.expected,
                allowedDecisions: ["allow-once", "deny"],
              });
              expect(records.at(-1)).not.toHaveProperty("actionClass");
              expect(onResolution).toHaveBeenLastCalledWith(decision);
            }
            yield SUCCESS_RESULT;
          }),
      );
      expect(records).toHaveLength(6);
      expect(onResolution).toHaveBeenCalledTimes(6);
    };
    if (fixture) {
      await fixture.run(execute);
    } else {
      await execute();
    }
  },
);
