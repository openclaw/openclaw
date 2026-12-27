import { describe, expect, it, vi } from "vitest";
import { createCronRegressionState } from "../../../test/helpers/cron/service-regression-fixtures.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { makeCronJob } from "../delivery.test-helpers.js";
import {
  unadmittedScheduledOccurrence,
  type ScheduledOccurrence,
} from "../scheduled-occurrence.js";
import { stampSkillReferenceSemantics } from "../skill-reference-semantics.js";
import type { CronStoredJob } from "../types.js";
import type { CronServiceDeps } from "./state.js";
import { executeJobCore } from "./timer-execution.js";

type CronExecutorDep = Extract<
  keyof CronServiceDeps,
  `run${string}` | `evaluate${string}` | `enqueue${string}`
>;
const EXECUTOR_ADMISSION = {
  evaluateCronTrigger: "occurrence",
  runScriptJob: "occurrence",
  runIsolatedAgentJob: "occurrence",
  runSessionEvent: "occurrence",
  runCommandJob: "occurrence",
  enqueueSystemEvent: "not-admitted",
  enqueueSessionEvent: "not-admitted",
  runSchedulerOwned: "not-admitted",
  runCronFailureRepair: "not-admitted",
} as const satisfies Record<CronExecutorDep, "occurrence" | "not-admitted">;

type OccurrenceExecutor = {
  [K in keyof typeof EXECUTOR_ADMISSION]: (typeof EXECUTOR_ADMISSION)[K] extends "occurrence"
    ? K
    : never;
}[keyof typeof EXECUTOR_ADMISSION];
type RequiresOccurrence<K extends OccurrenceExecutor> = Parameters<
  NonNullable<CronServiceDeps[K]>
>[0] extends { occurrence: ScheduledOccurrence }
  ? true
  : false;
const executorsRequireOccurrence: { [K in OccurrenceExecutor]: RequiresOccurrence<K> } = {
  evaluateCronTrigger: true,
  runScriptJob: true,
  runIsolatedAgentJob: true,
  runSessionEvent: true,
  runCommandJob: true,
};

type PayloadKind = CronStoredJob["payload"]["kind"];

function payloadFor(kind: PayloadKind): CronStoredJob["payload"] {
  switch (kind) {
    case "agentTurn":
      return { kind, message: "work" };
    case "systemEvent":
      return { kind, text: "check in" };
    case "command":
      return { kind, argv: ["true"] };
    case "script":
      return { kind, script: "return {}" };
  }
  throw new Error(`unclassified payload kind ${String(kind)}`);
}

const PAYLOAD_KINDS: readonly PayloadKind[] = ["agentTurn", "systemEvent", "command", "script"];
const SESSION_TARGETS: readonly CronStoredJob["sessionTarget"][] = [
  "isolated",
  "current",
  "session:agent:main:dashboard:parent",
  "main",
];

function harness() {
  const admitted: ScheduledOccurrence[] = [];
  const release = vi.fn();
  const seen: Array<{ executor: string; occurrence: unknown }> = [];
  const record =
    (executor: string, result: Record<string, unknown> = { status: "ok" }) =>
    async (params: { occurrence?: unknown }) => {
      seen.push({ executor, occurrence: params.occurrence });
      return result as never;
    };
  const state = createCronRegressionState({
    storePath: "/tmp/cron-occurrence-matrix.json",
    admitScheduledOccurrence: vi.fn(async () => {
      const occurrence = { ...unadmittedScheduledOccurrence("matrix"), release };
      admitted.push(occurrence);
      return occurrence;
    }),
    evaluateCronTrigger: record("evaluateCronTrigger", { kind: "evaluated", fire: true }),
    runScriptJob: record("runScriptJob"),
    runIsolatedAgentJob: record("runIsolatedAgentJob"),
    runSessionEvent: record("runSessionEvent"),
    runCommandJob: record("runCommandJob"),
  });
  return { state, admitted, release, seen };
}

const MATRIX = PAYLOAD_KINDS.flatMap((kind) =>
  SESSION_TARGETS.flatMap((sessionTarget) =>
    [false, true].map((withTrigger) => ({ kind, sessionTarget, withTrigger })),
  ),
);

describe("scheduled occurrence admission", () => {
  it.each([false, true])("checks the recorded owner (warm=%s)", async (prepareProfileCatalog) => {
    await withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog }, async () => {
      const { state, seen } = harness();
      const owner = ensureProfileForEmail("owner@example.test");
      const job: CronStoredJob = {
        ...makeCronJob({ payload: payloadFor("command") }),
        ownerProfileId: owner.id,
        trigger: { script: "return { fire: true }" },
      };
      const result = await executeJobCore(state, job);
      expect(result.status, result.error).toBe("ok");
      await expect(
        executeJobCore(state, { ...job, ownerProfileId: "deleted-profile" }),
      ).resolves.toMatchObject({
        status: "error",
        error: expect.stringContaining(
          "OpenClaw did not run this automation. The automation's human owner no longer exists.",
        ),
        executionStarted: false,
      });
      expect(seen.map(({ executor }) => executor)).toEqual([
        "evaluateCronTrigger",
        "runCommandJob",
      ]);
    });
  });

  it.each(MATRIX)(
    "$kind on $sessionTarget (trigger: $withTrigger) runs every executor with one admitted occurrence",
    async ({ kind, sessionTarget, withTrigger }) => {
      const { state, admitted, release, seen } = harness();
      const job: CronStoredJob = {
        ...makeCronJob({ payload: payloadFor(kind), sessionTarget }),
        ...(withTrigger ? { trigger: { script: "return { fire: true }" } } : {}),
      };

      await executeJobCore(state, job);

      expect(admitted).toHaveLength(1);
      for (const call of seen) {
        expect(call, call.executor).toEqual({ executor: call.executor, occurrence: admitted[0] });
      }
      expect(release).toHaveBeenCalledOnce();
    },
  );

  it("reaches every admitted executor across the matrix", async () => {
    const reached = new Set<string>();
    for (const { kind, sessionTarget, withTrigger } of MATRIX) {
      const { state, seen } = harness();
      await executeJobCore(state, {
        ...makeCronJob({ payload: payloadFor(kind), sessionTarget }),
        ...(withTrigger ? { trigger: { script: "return { fire: true }" } } : {}),
      });
      for (const call of seen) {
        reached.add(call.executor);
      }
    }
    expect([...reached].toSorted()).toEqual(Object.keys(executorsRequireOccurrence).toSorted());
  });

  it("admits before trigger evaluation, so a trigger that does not fire still consumes it", async () => {
    const { state, admitted, release } = harness();
    state.deps.evaluateCronTrigger = vi.fn(async () => ({
      kind: "evaluated" as const,
      fire: false,
    }));
    await executeJobCore(state, {
      ...makeCronJob({ payload: payloadFor("agentTurn") }),
      trigger: { script: "return { fire: false }" },
    });
    expect(admitted).toHaveLength(1);
    expect(state.deps.evaluateCronTrigger).toHaveBeenCalledWith(
      expect.objectContaining({ occurrence: admitted[0] }),
    );
    expect(release).toHaveBeenCalledOnce();
  });

  it.each(MATRIX)(
    "a paused $kind occurrence on $sessionTarget (trigger: $withTrigger) runs nothing",
    async ({ kind, sessionTarget, withTrigger }) => {
      const { state, seen } = harness();
      const pause = {
        reason: "archived" as const,
        parentSessionKey: "agent:main:dashboard:parent",
      };
      state.deps.admitScheduledOccurrence = async () => ({
        ...unadmittedScheduledOccurrence("paused"),
        pause,
      });
      const result = await executeJobCore(state, {
        ...makeCronJob({ payload: payloadFor(kind), sessionTarget }),
        ...(withTrigger ? { trigger: { script: "return { fire: true }" } } : {}),
      });
      if (kind === "command") {
        expect(result).not.toHaveProperty("parentUnavailable");
        if (sessionTarget !== "main") {
          expect(seen.map((call) => call.executor)).toContain("runCommandJob");
        }
        return;
      }
      expect(seen).toEqual([]);
      expect(result).toMatchObject({
        status: "skipped",
        parentUnavailable: pause,
        executionStarted: false,
      });
    },
  );

  it("gives every run a fail context when no admitter is configured", async () => {
    const { state, seen } = harness();
    delete state.deps.admitScheduledOccurrence;
    await executeJobCore(state, makeCronJob({ payload: payloadFor("agentTurn") }));
    const occurrence = seen[0]?.occurrence as ScheduledOccurrence;
    expect(
      (
        await occurrence.mint({
          cfg: {},
          agentId: "main",
          runId: "run",
          runSessionKey: "agent:main:cron:job",
        })
      ).result,
    ).toEqual({ status: "fail", error: "occurrence admission is not configured" });
  });
});

describe("trigger saved-message wiring", () => {
  it("passes the saved message separately from condition and stream appends", async () => {
    const { state } = harness();
    const saved = "Run $manual-skill on the incoming data.";
    const captured: Array<{ message?: string; savedMessage?: string }> = [];
    state.deps.evaluateCronTrigger = vi.fn(async () => ({
      kind: "evaluated" as const,
      fire: true,
      message: "Condition data: $hidden-skill",
    }));
    const runIsolatedAgentJob: CronServiceDeps["runIsolatedAgentJob"] = async (params) => {
      captured.push({ message: params.message, savedMessage: params.savedMessage });
      return { status: "ok" };
    };
    state.deps.runIsolatedAgentJob = vi.fn(runIsolatedAgentJob);
    const job: CronStoredJob = {
      ...makeCronJob({ payload: { kind: "agentTurn", message: saved } }),
      skillReferenceSemantics: stampSkillReferenceSemantics(saved),
      trigger: { script: "return { fire: true }" },
    };
    const result = await executeJobCore(state, job, undefined, {
      streamBatch: "Stream data: /hidden_skill",
    });
    expect(result.status, result.error).toBe("ok");
    expect(captured).toHaveLength(1);
    expect(captured[0]?.savedMessage).toBe(saved);
    expect(captured[0]?.message).toContain(saved);
    expect(captured[0]?.message).toContain("Condition data: $hidden-skill");
    expect(captured[0]?.message).toContain("Stream data: /hidden_skill");
    expect(job.payload).toEqual({ kind: "agentTurn", message: saved });
  });
});
