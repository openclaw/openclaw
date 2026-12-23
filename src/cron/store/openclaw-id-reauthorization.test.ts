import { expect, it } from "vitest";
import { resolveCronJobConfigRevision } from "../config-revision.js";
import { pluginCommandSchedule } from "../plugin-command-schedule.test-support.js";
import { PLUGIN_COMMAND_SCHEDULE_MESSAGE } from "../plugin-command-schedule.types.js";
import { resolveCronOperatorExecutionRevision } from "../service/jobs-tool-policy.js";
import { requiresCronRecreation } from "../service/openclaw-id-impact.js";
import {
  makeCronStreamOperatorSnapshot,
  makeCronStreamSandboxTarget,
} from "../stream-sandbox.test-support.js";
import type { CronStoredJob } from "../types.js";
import { planCronJobMutation } from "./job-mutations.js";

it("checks each reviewed definition again inside the recovery transaction", () => {
  const source = {
    kind: "gateway",
    version: 1,
    agentId: "main",
    sourceRunId: "new",
    snapshot: makeCronStreamOperatorSnapshot(),
  } as const;
  const lineage = { v: 2, clawId: "test", generation: "previous" } as const;
  const previousSource = {
    ...source,
    sourceRunId: "old",
    snapshot: makeCronStreamOperatorSnapshot({
      openclawIdPrincipal: {
        kind: "owner",
        peerKey: `iroh:${"af".repeat(32)}`,
        authority: { ...lineage, grantId: "old" },
      },
    }),
  };
  const original: CronStoredJob = {
    id: "timer",
    name: "timer",
    enabled: false,
    createdAtMs: 1,
    updatedAtMs: 2,
    agentId: "main",
    sessionTarget: "isolated",
    wakeMode: "now",
    payload: { kind: "agentTurn", message: "test" },
    schedule: { kind: "every", everyMs: 60000 },
    state: {},
    operatorSource: { source: previousSource, executionRevision: "old" },
    openClawIdSuspension: { ...lineage, wasEnabled: true },
  };
  expect(() =>
    planCronJobMutation(
      { version: 1, jobs: [original] },
      {
        kind: "update",
        id: original.id,
        patch: {
          ownerProfileId: source.snapshot.profileId,
          payload: { kind: "agentTurn", message: "Reviewed edit" },
        },
        options: {
          executionAccount: "self",
          captured: false,
          reauthorizeOpenClawId: true,
          operatorSourceCaptured: true,
          operatorSource: source,
        },
      },
      { nowMs: 10, defaultAgentId: "main", cronConfig: { triggers: { enabled: false } } },
    ),
  ).toThrow("OpenClaw ID reset review");
  expect(original.payload).toEqual({ kind: "agentTurn", message: "test" });
  const jobs: CronStoredJob[] = [
    original,
    {
      ...original,
      id: "command",
      pluginCommand: pluginCommandSchedule(1),
      payload: {
        kind: "agentTurn",
        message: PLUGIN_COMMAND_SCHEDULE_MESSAGE,
        toolsAllow: ["sessions_spawn", "agents_wait"],
      },
      state: { pluginCommandRuns: 0 },
    },
    { ...original, id: "changed" },
    { ...original, id: "event", schedule: { kind: "event", source: "mcp-events", options: {} } },
    { ...original, id: "running", state: { runningAtMs: 3 } },
    {
      ...original,
      id: "different",
      operatorSource: {
        source: {
          ...previousSource,
          snapshot: { ...previousSource.snapshot, profileId: "elsewhere" },
        },
        executionRevision: "old",
      },
    },
    {
      ...original,
      id: "sandbox",
      schedule: { kind: "stream", command: ["echo"] },
      streamSandbox: makeCronStreamSandboxTarget(),
    },
    { ...original, id: "no-process-source", schedule: { kind: "stream", command: ["echo"] } },
    { ...original, id: "disabled", openClawIdSuspension: { ...lineage, wasEnabled: false } },
  ];
  expect(jobs.filter(requiresCronRecreation).map((job) => job.id)).toEqual(["sandbox"]);
  const reviewed = jobs.map((job) => ({
    id: job.id,
    revision: resolveCronJobConfigRevision(job),
    operatorSource: source,
    operatorSourceExecutionRevision: resolveCronOperatorExecutionRevision(job),
  }));
  const current = structuredClone(jobs);
  for (const job of current) {
    if (job.id === "changed") {
      job.name = "edited";
    }
  }
  const plan = planCronJobMutation(
    { version: 1, jobs: current },
    { kind: "reauthorize-openclaw-id", jobs: reviewed },
    { nowMs: 10, defaultAgentId: "main", cronConfig: { triggers: { enabled: false } } },
  );
  expect(plan.reauthorization).toEqual({
    restored: [
      { id: "timer", enabled: true },
      { id: "disabled", enabled: false },
    ],
    skipped: [
      { id: "command", reason: "approval-required" },
      { id: "changed", reason: "changed" },
      { id: "event", reason: "approval-required" },
      { id: "running", reason: "running" },
      { id: "different", reason: "unavailable" },
      { id: "sandbox", reason: "approval-required" },
      { id: "no-process-source", reason: "approval-required" },
    ],
  });
  expect(plan.next.jobs[0]?.state.nextRunAtMs).toBeGreaterThan(10);
  expect(plan.next.jobs.at(-1)?.state.nextRunAtMs).toBeUndefined();
  expect(plan.next.jobs.slice(1, -1)).toEqual(current.slice(1, -1));
  expect(original.openClawIdSuspension).toBeDefined();
});
