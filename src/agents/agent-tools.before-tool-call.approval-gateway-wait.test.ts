import { expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { observeAgentRunApprovalWait } from "./agent-run-approval-wait.js";
import { resolveBeforeToolCallApprovalOutcome } from "./agent-tools.before-tool-call.approval.js";
import { hasInProcessGatewayToolCaller } from "./tools/gateway-caller-availability.js";
import { callGatewayTool } from "./tools/gateway.js";

vi.mock("./tools/gateway-caller-availability.js", async (original) => ({
  ...(await original<typeof import("./tools/gateway-caller-availability.js")>()),
  hasInProcessGatewayToolCaller: vi.fn(),
}));
vi.mock("./tools/gateway.js", async (original) => ({
  ...(await original<typeof import("./tools/gateway.js")>()),
  callGatewayTool: vi.fn(),
}));

it.each([true, false])(
  "marks the run waiting from the approval request until its decision on a Gateway plugin transport (hosted=%s)",
  async (hosted) => {
    const ctx = {
      runId: `hosted-${hosted}`,
      sessionId: "session-1",
      trigger: "user",
      approvalReviewerDeviceId: "device",
    };
    const observer = observeAgentRunApprovalWait(ctx);
    const entered = createDeferred();
    const answer = createDeferred<{ id: string; decision: string | null }>();
    const pendingAtCall: string[] = [];
    vi.mocked(hasInProcessGatewayToolCaller).mockReturnValue(hosted);
    vi.mocked(callGatewayTool).mockImplementation(async (method) => {
      pendingAtCall.push(`${method}: ${observer.pending}`);
      if (method === "plugin.approval.request" && !hosted) {
        return { id: "request-1" };
      }
      entered.resolve();
      return answer.promise;
    });
    try {
      const outcome = resolveBeforeToolCallApprovalOutcome({
        result: {
          requireApproval: { pluginId: "policy", title: "Read a note", description: "Allow?" },
        },
        toolName: "read",
        toolCallId: "read-1",
        baseParams: { path: "notes.md" },
        ctx,
      });
      await entered.promise;
      expect(observer.pending).toBe(true);
      answer.resolve({ id: "request-1", decision: hosted ? "deny" : null });
      await expect(outcome).resolves.toMatchObject({
        blocked: true,
        ...(hosted ? {} : { disposition: "timed_out" }),
      });
      expect(observer.pending).toBe(false);
      expect(pendingAtCall).toEqual(
        hosted
          ? ["plugin.approval.request: true"]
          : ["plugin.approval.request: true", "plugin.approval.waitDecision: true"],
      );
    } finally {
      observer.dispose();
    }
  },
);
