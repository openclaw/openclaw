import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as acpTurns from "../acp/control-plane/active-turns.js";
import * as backgroundExec from "../agents/bash-process-registry.js";
import * as mediaRuns from "../agents/media-generation-activity.js";
import * as replies from "../auto-reply/reply/dispatcher-registry.js";
import * as cronJobs from "../cron/active-jobs.js";
import * as cronTasks from "../cron/service/active-run-cancellation.js";
import * as queue from "../process/command-queue.js";
import * as gatewayWork from "../process/gateway-work-admission.js";
import {
  beginSessionEffect,
  runSessionMutation,
} from "../sessions/session-controller.lifecycle.js";
import * as sessionRuns from "../sessions/session-controller.queries.js";
import * as agentRuns from "./agent-run-registry.js";
import { beginLifecycleWriteCustody } from "./lifecycle-write-custody.js";
import {
  createSafeGatewayRestartPreflight,
  scheduleSafeGatewayRestart,
} from "./restart-coordinator.js";

const scheduleGatewayRestart = vi.hoisted(() => vi.fn());

// mock-isolation: Observe restart scheduling without signaling the test process.
vi.mock("./restart.js", () => ({ scheduleGatewayRestart }));

vi.mock("../acp/control-plane/active-turns.js", { spy: true });
vi.mock("../agents/bash-process-registry.js", { spy: true });
vi.mock("../agents/media-generation-activity.js", { spy: true });
vi.mock("../auto-reply/reply/dispatcher-registry.js", { spy: true });
vi.mock("../process/command-queue.js", { spy: true });
vi.mock("../sessions/session-controller.queries.js", { spy: true });
vi.mock("./agent-run-registry.js", { spy: true });

const restart = {
  ok: true,
  pid: 123,
  signal: "SIGUSR2",
  delayMs: 0,
  mode: "emit",
  coalesced: false,
  cooldownMsApplied: 0,
};

beforeEach(() => {
  gatewayWork.resetGatewayWorkAdmission();
  scheduleGatewayRestart.mockReset().mockReturnValue(restart);
  vi.mocked(queue.getTotalQueueSize).mockReturnValue(0);
  vi.mocked(replies.getTotalPendingReplies).mockReturnValue(0);
  vi.mocked(sessionRuns.getActiveSessionRunCount).mockReturnValue(0);
  vi.mocked(backgroundExec.getActiveBackgroundExecSessionCount).mockReturnValue(0);
  vi.mocked(agentRuns.getActiveAgentRunContextCount).mockReturnValue(0);
  vi.mocked(acpTurns.getActiveAcpTurnCount).mockReturnValue(0);
  vi.mocked(mediaRuns.getActiveMediaGenerationRunCount).mockReturnValue(0);
  vi.spyOn(cronJobs, "getActiveCronJobCount").mockReturnValue(0);
  vi.spyOn(cronTasks, "getSuspensionVisibleCronTaskRunCount").mockReturnValue(0);
});

afterEach(() => {
  gatewayWork.resetGatewayWorkAdmission();
  vi.restoreAllMocks();
});

it("counts an admitted spawn handoff while excluding the preflight request", async () => {
  const handoff = gatewayWork.tryBeginGatewayRootWorkAdmission("subagents:spawn-handoff");
  const request = gatewayWork.tryBeginGatewayRootWorkAdmission("ws:gateway.restart");
  expect(handoff).not.toBeNull();
  expect(request).not.toBeNull();

  try {
    await request?.run(async () => {
      const preflight = createSafeGatewayRestartPreflight();
      expect(preflight.safe).toBe(false);
      expect(preflight.counts).toMatchObject({ rootRequests: 1, totalActive: 1 });
      expect(preflight.summary).toBe("1 active gateway request(s): subagents:spawn-handoff");
      expect(preflight.blockers).toEqual([
        {
          kind: "root-request",
          count: 1,
          message: "1 active gateway request(s): subagents:spawn-handoff",
        },
      ]);
    });
  } finally {
    request?.release();
    handoff?.release();
  }
});

it.each(["backup", "migration"] as const)("defers for a %s write until release", (phase) => {
  const release = beginLifecycleWriteCustody(phase);
  try {
    expect(scheduleSafeGatewayRestart()).toMatchObject({
      status: "deferred",
      preflight: {
        safe: false,
        counts: { lifecycleWrites: 1, totalActive: 1 },
        blockers: [],
        summary: `1 active ${phase} write(s)`,
      },
    });
    vi.mocked(queue.getTotalQueueSize).mockReturnValue(1);
    const mixed = createSafeGatewayRestartPreflight();
    expect(mixed.counts.totalActive).toBe(2);
    expect(mixed.summary).toContain(`1 queued or active operation(s); 1 active ${phase} write(s)`);
  } finally {
    release();
  }
  vi.mocked(queue.getTotalQueueSize).mockReturnValue(0);
  expect(createSafeGatewayRestartPreflight().safe).toBe(true);
});

it.each(["admission", "mutation"] as const)(
  "reports session-only %s work until release",
  async (kind) => {
    const target = { scope: "restart-preflight.sqlite", identities: [kind] };
    const check = async () => {
      const result = scheduleSafeGatewayRestart();
      expect(result.status).toBe("deferred");
      expect(result.preflight).toMatchObject({
        safe: false,
        counts: {
          sessionAdmissions: kind === "admission" ? 1 : 0,
          sessionMutations: kind === "mutation" ? 1 : 0,
          totalActive: 1,
        },
        blockers: [
          { kind: kind === "admission" ? "session-admission" : "session-mutation", count: 1 },
        ],
      });
      expect(result.preflight.summary).toBe(result.preflight.blockers[0]?.message);
    };
    if (kind === "admission") {
      const admission = await beginSessionEffect(target);
      try {
        await check();
      } finally {
        admission.release();
      }
    } else {
      await runSessionMutation({ ...target, policy: "wait", run: check });
    }
    expect(createSafeGatewayRestartPreflight()).toMatchObject({
      safe: true,
      counts: { sessionAdmissions: 0, sessionMutations: 0, totalActive: 0 },
      blockers: [],
      summary: "safe to restart now",
    });
  },
);

it.each([
  { status: "deferred", active: 1, skipDeferral: false, coalesced: false },
  { status: "coalesced", active: 0, skipDeferral: false, coalesced: true },
  { status: "coalesced", active: 1, skipDeferral: false, coalesced: true },
  { status: "scheduled", active: 1, skipDeferral: true, coalesced: false },
])("reports $status with $active queued", ({ status, active, skipDeferral, coalesced }) => {
  scheduleGatewayRestart.mockReturnValueOnce({
    ...restart,
    coalesced,
    delayMs: coalesced ? 500 : 0,
  });
  vi.mocked(queue.getTotalQueueSize).mockReturnValue(active);
  const result = scheduleSafeGatewayRestart({
    reason: coalesced ? undefined : "test.safe",
    skipDeferral,
  });
  expect(result).toMatchObject({ status, preflight: { safe: active === 0 } });
  if (active) {
    expect(result.preflight.summary).toBe("1 queued or active operation(s)");
  } else {
    expect(result.preflight).toMatchObject({
      counts: { totalActive: 0 },
      blockers: [],
      summary: "safe to restart now",
    });
  }
  expect(scheduleGatewayRestart).toHaveBeenCalledWith({
    delayMs: 0,
    reason: coalesced ? "gateway.restart.safe" : "test.safe",
    ...(skipDeferral ? { preservePendingEmitHooksOnDeferralBypass: true, skipDeferral: true } : {}),
  });
});
