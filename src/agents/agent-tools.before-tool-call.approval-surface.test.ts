import { expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { resolveApprovalInitiatingSurfaceStateAsync } from "../infra/exec-approval-surface.js";
import { resolveBeforeToolCallApprovalOutcome } from "./agent-tools.before-tool-call.approval.js";
import { prepareEmbeddedAttemptTimeout } from "./embedded-agent-runner/run/attempt-timeout-prepare.js";
import { callGatewayTool } from "./tools/gateway.js";

vi.mock("../infra/exec-approval-surface.js", async (original) => ({
  ...(await original<typeof import("../infra/exec-approval-surface.js")>()),
  resolveApprovalInitiatingSurfaceStateAsync: vi.fn(),
}));
vi.mock("./tools/gateway.js", async (original) => ({
  ...(await original<typeof import("./tools/gateway.js")>()),
  callGatewayTool: vi.fn(),
}));

function startRunBudget(run: { runId: string; sessionId: string }) {
  const abortRun = vi.fn();
  const timer = prepareEmbeddedAttemptTimeout({
    attempt: { ...run, timeoutMs: 100 },
    activeSession: { isCompacting: false, isStreaming: false },
    compactionState: { isCompacting: () => false },
    compactionTimeoutMs: 200,
    runAbortSignal: new AbortController().signal,
    isProbeSession: true,
    abortRun,
    markTimedOutDuringCompaction: () => {},
    markTimedOutByRunBudget: () => {},
  });
  return { abortRun, timer };
}

function requestReadApproval(run: { runId: string; sessionId: string }) {
  return resolveBeforeToolCallApprovalOutcome({
    result: {
      requireApproval: { pluginId: "policy", title: "Read a note", description: "Allow?" },
    },
    toolName: "read",
    toolCallId: "read-1",
    baseParams: { path: "notes.md" },
    ctx: { ...run, trigger: "user", turnSourceChannel: "telegram" },
  });
}

it("charges channel availability lookup to the run until a user can be asked", async () => {
  const lookup =
    createDeferred<Awaited<ReturnType<typeof resolveApprovalInitiatingSurfaceStateAsync>>>();
  vi.mocked(resolveApprovalInitiatingSurfaceStateAsync).mockReturnValueOnce(lookup.promise);
  vi.useFakeTimers();
  const run = { runId: "surface-run", sessionId: "surface-session" };
  const { abortRun, timer } = startRunBudget(run);
  try {
    const outcome = requestReadApproval(run);
    await vi.advanceTimersByTimeAsync(150);
    const firedDuringLookup = abortRun.mock.calls.length;
    lookup.resolve({ kind: "disabled", channel: "telegram", channelLabel: "Telegram" });
    await expect(outcome).resolves.toMatchObject({
      blocked: true,
      deniedReason: "plugin-approval-unavailable",
    });
    expect(callGatewayTool).not.toHaveBeenCalled();
    expect(firedDuringLookup).toBe(1);
  } finally {
    timer.clearTimers();
    vi.useRealTimers();
  }
});

it("pauses the run from the two-phase request, whose prompt can reach a reviewer before it returns", async () => {
  vi.mocked(resolveApprovalInitiatingSurfaceStateAsync).mockResolvedValueOnce({
    kind: "enabled",
    channel: "telegram",
    channelLabel: "Telegram",
  });
  const registered = createDeferred<{ id: string }>();
  const answer = createDeferred<{ id: string; decision: string }>();
  vi.mocked(callGatewayTool).mockImplementation(async (method) =>
    method === "plugin.approval.request" ? registered.promise : answer.promise,
  );
  vi.useFakeTimers();
  const run = { runId: "prompt-run", sessionId: "prompt-session" };
  const { abortRun, timer } = startRunBudget(run);
  try {
    const outcome = requestReadApproval(run);
    await vi.advanceTimersByTimeAsync(150);
    const firedWhileDelivering = abortRun.mock.calls.length;
    registered.resolve({ id: "request-1" });
    await vi.advanceTimersByTimeAsync(150);
    const firedWhileDeciding = abortRun.mock.calls.length;
    answer.resolve({ id: "request-1", decision: "allow-once" });
    await expect(outcome).resolves.toMatchObject({ blocked: false });
    expect(vi.mocked(callGatewayTool).mock.calls.map(([method]) => method)).toEqual([
      "plugin.approval.request",
      "plugin.approval.waitDecision",
    ]);
    expect({ firedWhileDelivering, firedWhileDeciding }).toEqual({
      firedWhileDelivering: 0,
      firedWhileDeciding: 0,
    });
  } finally {
    timer.clearTimers();
    vi.useRealTimers();
  }
});
