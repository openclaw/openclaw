import { MAX_DATE_TIMESTAMP_MS } from "@openclaw/normalization-core/number-coercion";
import { describe, expect, it } from "vitest";
import { resolveCronDeliveryPlan, resolveFailureDestination } from "../delivery-plan.js";
import { makeCronJob } from "../delivery.test-helpers.js";
import { projectCronJobThroughStorageCodec } from "../store/row-codec.js";
import type { CronJob, CronJobCreate, CronJobPatch, CronStoredJob } from "../types.js";
import { toPublicCronJob } from "../public-job.js";
import { stampSkillReferenceSemantics } from "../skill-reference-semantics.js";
import { applyDeclarativeJobSpec, applyJobPatch, createJob } from "./jobs.js";

function makeJob(overrides: Partial<CronStoredJob> = {}): CronStoredJob {
  return makeCronJob({
    wakeMode: "now",
    delivery: { mode: "announce", channel: "telegram", to: "-1001234567890" },
    ...overrides,
  });
}

function makeMainJob(delivery?: CronJob["delivery"]) {
  return makeJob({
    sessionTarget: "main",
    payload: { kind: "systemEvent", text: "tick" },
    delivery,
  });
}

const clearFailureDestination = { channel: null, to: null, accountId: null, mode: null };
const clearedFailureDestination = {
  channel: undefined,
  to: undefined,
  accountId: undefined,
  mode: undefined,
};
const failureDefaults = { channel: "slack", to: "C123", accountId: "bot-b" };

describe("applyJobPatch schedule retention", () => {
  it.each([
    { kind: "stream", command: ["true"], mode: "line" },
    { kind: "event", source: "custom-events", options: {} },
  ] satisfies CronJob["schedule"][])("resets cleanup between $kind and at", (schedule) => {
    const job = makeJob({ schedule });
    const at = { kind: "at", at: "2026-07-19T09:00:00.000Z" } as const;
    applyJobPatch(job, { schedule: at });
    expect(job.deleteAfterRun).toBe(true);
    applyJobPatch(job, { schedule });
    expect(job).not.toHaveProperty("deleteAfterRun");
    applyJobPatch(job, { schedule: at, deleteAfterRun: false });
    expect(job.deleteAfterRun).toBe(false);
  });

  it.each([undefined, false] as const)(
    "converts recurring to at with cleanup policy %s",
    (policy) => {
      const job =
        policy === undefined
          ? makeJob({ schedule: { kind: "cron", expr: "0 * * * *" } })
          : makeJob({ deleteAfterRun: true });
      applyJobPatch(job, {
        schedule: { kind: "at", at: "2026-07-19T09:00:00.000Z" },
        ...(policy === undefined ? {} : { deleteAfterRun: policy }),
      });
      expect(job).toMatchObject({ schedule: { kind: "at" }, deleteAfterRun: policy ?? true });
    },
  );

  it.each([
    { kind: "at", at: "2026-07-19T09:00:00.000Z" },
    { kind: "on-exit", command: "true" },
  ] as const)(
    "clears inherited $kind cleanup on recurring conversion but honors explicit policies",
    (previous) => {
      for (const deleteAfterRun of [undefined, false, true]) {
        const job = makeJob({ schedule: previous, deleteAfterRun: true });

        applyJobPatch(job, {
          schedule: { kind: "cron", expr: "0 * * * *" },
          ...(deleteAfterRun === undefined ? {} : { deleteAfterRun }),
        });

        expect(job.schedule.kind).toBe("cron");
        expect(job.deleteAfterRun).toBe(deleteAfterRun);
        expect(Object.hasOwn(job, "deleteAfterRun")).toBe(deleteAfterRun !== undefined);
      }
    },
  );
});

describe("schedule activation ownership", () => {
  it("ignores caller-supplied activation state during creation", () => {
    const now = Date.parse("2026-07-30T00:00:00.000Z");
    const input = {
      ...makeMainJob(),
      schedule: { kind: "cron", expr: "0 * * * *", tz: "UTC" },
      state: {
        scheduleActivatedAtMs: now - 60_000,
        runningScheduleChangeId: "caller-supplied-edit",
      },
    } as unknown as CronJobCreate;

    const job = createJob({ deps: { nowMs: () => now, defaultAgentId: "main" } }, input);

    expect([job.state.scheduleActivatedAtMs, job.state.runningScheduleChangeId]).toEqual([
      undefined,
      undefined,
    ]);
  });

  it("ignores caller-supplied activation state during updates", () => {
    const job = makeJob({
      state: { scheduleActivatedAtMs: 456, runningScheduleChangeId: "pending-run-edit" },
    });
    applyJobPatch(job, {
      state: { scheduleActivatedAtMs: 123, runningScheduleChangeId: null },
    } as unknown as CronJobPatch);
    expect(job.state).toMatchObject({
      scheduleActivatedAtMs: 456,
      runningScheduleChangeId: "pending-run-edit",
    });
  });

  it("rejects out-of-Date-range caller state for startupCatchupAtMs", () => {
    const job = makeJob({ enabled: false });
    const patch = { state: { startupCatchupAtMs: MAX_DATE_TIMESTAMP_MS + 1 } };
    expect(() => applyJobPatch(job, patch)).toThrow("cron state.startupCatchupAtMs");
    expect(job.state.startupCatchupAtMs).toBeUndefined();
  });
});

describe("applyJobPatch delivery merge", () => {
  it.each([
    {
      channel: null,
      to: null,
      threadId: null,
      accountId: null,
      completionDestination: null,
      failureDestination: null,
    },
    { mode: "none", channel: "telegram", to: "123", threadId: 0, accountId: "bot-a" },
  ] satisfies NonNullable<CronJobPatch["delivery"]>[])(
    "preserves main-session no-delivery semantics for %j",
    (delivery) => {
      const job = makeMainJob();

      applyJobPatch(job, { delivery });

      expect(job.delivery).toBeUndefined();
      expect(resolveCronDeliveryPlan(job).mode).toBe("none");
    },
  );

  it.each([
    { mode: "announce" },
    { completionDestination: { mode: "webhook", to: "https://example.com/completed" } },
  ] satisfies NonNullable<CronJobPatch["delivery"]>[])(
    "rejects authored main delivery %j",
    (delivery) => {
      const job = makeMainJob();

      expect(() => applyJobPatch(job, { delivery })).toThrow(
        'cron channel delivery config is only supported for sessionTarget="isolated"',
      );
    },
  );

  it("clears inherited announce delivery when retargeting to main with bestEffort", () => {
    const job = makeJob();
    applyJobPatch(job, {
      sessionTarget: "main",
      payload: { kind: "systemEvent", text: "tick" },
      delivery: { bestEffort: false },
    });
    expect(job).toMatchObject({ sessionTarget: "main", delivery: undefined });
  });

  it("preserves inherited main-session webhook mode in a partial delivery update", () => {
    const job = makeMainJob({ mode: "webhook", to: "https://example.com/old", bestEffort: true });

    applyJobPatch(job, {
      delivery: { to: "https://example.com/new", bestEffort: false },
    });

    expect(job.delivery).toEqual({
      mode: "webhook",
      to: "https://example.com/new",
      bestEffort: false,
    });
  });

  it.each(["isolated", "main"] as const)(
    "clears %s failure routes as global opt-outs",
    (target) => {
      const job = target === "main" ? makeMainJob() : makeJob();
      if (job.delivery) {
        job.delivery.failureDestination = { mode: "announce", ...failureDefaults };
      }
      applyJobPatch(job, { delivery: { failureDestination: clearFailureDestination } });

      expect(job.delivery?.failureDestination).toStrictEqual(clearedFailureDestination);
      if (target === "main") {
        expect(job.delivery?.mode).toBe("none");
      }
      const accountId = target === "main" ? "bot-a" : "bot-b";
      expect(resolveFailureDestination(job, { ...failureDefaults, accountId })).toBeNull();
    },
  );

  it.each([
    [{ to: "-1002222222222" }, undefined],
    [{ to: "-1002222222222", threadId: 42 }, 42],
    [{ to: "-1001111111111" }, 41],
  ] as const)(
    "keeps failure topics with their recipient after %j",
    (failureDestination, threadId) => {
      const job = makeJob({
        delivery: {
          mode: "none",
          failureDestination: { channel: "telegram", to: "-1001111111111", threadId: 41 },
        },
      });

      applyJobPatch(job, { delivery: { failureDestination } });

      const stored = projectCronJobThroughStorageCodec(job);
      expect(stored.delivery?.failureDestination?.threadId).toBe(threadId);
      expect(resolveFailureDestination(stored)).toEqual({
        mode: "announce",
        channel: "telegram",
        to: failureDestination.to,
        accountId: undefined,
        ...(threadId === undefined ? {} : { threadId }),
      });
    },
  );

  it("keeps unspecified failure destination fields inheriting global defaults", () => {
    const job = makeJob();

    applyJobPatch(job, { delivery: { failureDestination: { to: "C123" } } });

    expect(job.delivery?.failureDestination).toEqual({ to: "C123" });
    expect(Object.hasOwn(job.delivery?.failureDestination ?? {}, "channel")).toBe(false);
    expect(resolveFailureDestination(job, { channel: "slack", accountId: "bot-a" })).toEqual({
      mode: "announce",
      channel: "slack",
      to: "C123",
      accountId: "bot-a",
    });
  });
});

describe("applyJobPatch failure alert merge", () => {
  it("clears explicit fields, preserves omitted fields, and persists the result", () => {
    const kept = { channel: "telegram", includeSkipped: true, mode: "announce" as const };
    const cleared = {
      after: undefined,
      to: undefined,
      cooldownMs: undefined,
      accountId: undefined,
    };
    const job = makeJob({
      failureAlert: { ...kept, after: 2, to: "123456", cooldownMs: 60_000, accountId: "bot-a" },
    });

    applyJobPatch(job, {
      failureAlert: { after: null, to: null, cooldownMs: null, accountId: null },
    });

    expect(job.failureAlert).toEqual({ ...kept, ...cleared });
    expect(projectCronJobThroughStorageCodec(job).failureAlert).toEqual(kept);

    applyJobPatch(job, {
      failureAlert: { channel: null, includeSkipped: null, mode: null },
    });
    expect(projectCronJobThroughStorageCodec(job).failureAlert).toEqual({});
  });

  it("clears the whole override only for explicit null", () => {
    const original = { after: 2, channel: "telegram" as const };
    const job = makeJob({ failureAlert: original });

    applyJobPatch(job, {});
    expect(job.failureAlert).toEqual(original);

    applyJobPatch(job, { failureAlert: null });
    expect(job.failureAlert).toBeUndefined();
    expect(projectCronJobThroughStorageCodec(job).failureAlert).toBeUndefined();
  });
});

describe("skill reference semantics marker", () => {
  const createInput = (
    message: string,
    sessionTarget: CronJobCreate["sessionTarget"] = "isolated",
  ): CronJobCreate => ({
    name: "Daily",
    enabled: true,
    schedule: { kind: "cron", expr: "0 9 * * *", tz: "UTC" },
    sessionTarget,
    wakeMode: "now",
    payload: { kind: "agentTurn", message },
  });

  it("stamps newly created agentTurn jobs and survives the storage codec", () => {
    const job = createJob(
      { deps: { nowMs: () => 1_700_000_000_000, defaultAgentId: "main" } },
      createInput("Run $manual-skill."),
    );
    expect(job.skillReferenceSemantics).toMatch(/^explicit-v1:/);
    expect(projectCronJobThroughStorageCodec(job).skillReferenceSemantics).toBe(job.skillReferenceSemantics);
    expect(toPublicCronJob(job)).not.toHaveProperty("skillReferenceSemantics");
  });

  it("does not stamp a legacy job for name, schedule, or same-message edits", () => {
    const job = makeJob({ payload: { kind: "agentTurn", message: "Run $manual-skill." } });
    applyJobPatch(job, { name: "Renamed" });
    expect(job.skillReferenceSemantics).toBeUndefined();
    applyJobPatch(job, { schedule: { kind: "cron", expr: "0 10 * * *", tz: "UTC" } });
    expect(job.skillReferenceSemantics).toBeUndefined();
    applyJobPatch(job, { payload: { kind: "agentTurn", message: "Run $manual-skill." } });
    expect(job.skillReferenceSemantics).toBeUndefined();
  });

  it("stamps a legacy job when the message is deliberately edited", () => {
    const job = makeJob({ payload: { kind: "agentTurn", message: "Run $manual-skill." } });
    applyJobPatch(job, { payload: { kind: "agentTurn", message: "Run $manual-skill now." } });
    expect(job.skillReferenceSemantics).toMatch(/^explicit-v1:/);
  });

  it("stamps when the payload becomes an agentTurn on a detached job", () => {
    const job = makeJob({ payload: { kind: "systemEvent", text: "tick" } });
    applyJobPatch(job, { payload: { kind: "agentTurn", message: "Run $manual-skill." } });
    expect(job.skillReferenceSemantics).toMatch(/^explicit-v1:/);
  });

  it.each(["main", "session:agent:main:main"] as const)(
    "does not stamp a newly created %s agentTurn job",
    (sessionTarget) => {
      const job = createJob(
        { deps: { nowMs: () => 1_700_000_000_000, defaultAgentId: "main" } },
        createInput("Run $manual-skill.", sessionTarget),
      );
      expect(job.skillReferenceSemantics).toBeUndefined();
    },
  );

  it("stamps a newly created current-target agentTurn job", () => {
    const job = createJob(
      { deps: { nowMs: () => 1_700_000_000_000, defaultAgentId: "main" } },
      createInput("Run $manual-skill.", "current"),
    );
    expect(job.skillReferenceSemantics).toMatch(/^explicit-v1:/);
  });

  it("retargeting to isolated without a message edit does not stamp", () => {
    const job = createJob(
      { deps: { nowMs: () => 1_700_000_000_000, defaultAgentId: "main" } },
      createInput("Run $manual-skill.", "main"),
    );
    applyJobPatch(job, { sessionTarget: "isolated" });
    expect(job.skillReferenceSemantics).toBeUndefined();
    applyJobPatch(job, { payload: { kind: "agentTurn", message: "Run $manual-skill now." } });
    expect(job.skillReferenceSemantics).toMatch(/^explicit-v1:/);
  });

  it("message edit on a main job does not stamp, even after later retarget", () => {
    const job = makeJob({
      sessionTarget: "main",
      payload: { kind: "agentTurn", message: "Run $manual-skill." },
    });
    applyJobPatch(job, { payload: { kind: "agentTurn", message: "Run $manual-skill now." } });
    expect(job.skillReferenceSemantics).toBeUndefined();
    applyJobPatch(job, { sessionTarget: "isolated" });
    expect(job.skillReferenceSemantics).toBeUndefined();
  });

  it.each(["main", "session:agent:main:main"] as const)(
    "invalidates the opt-in when the message is replaced while %s (patch)",
    (sessionTarget) => {
      const job = makeJob({
        sessionTarget: "isolated",
        skillReferenceSemantics: stampSkillReferenceSemantics("Run $manual-skill."),
        payload: { kind: "agentTurn", message: "Run $manual-skill." },
      });
      applyJobPatch(job, { sessionTarget });
      expect(job.skillReferenceSemantics).toMatch(/^explicit-v1:/);
      applyJobPatch(job, { payload: { kind: "agentTurn", message: "Run $hidden-skill." } });
      expect(job.skillReferenceSemantics).toBeUndefined();
      applyJobPatch(job, { sessionTarget: "isolated" });
      expect(job.skillReferenceSemantics).toBeUndefined();
    },
  );

  it("keeps the opt-in when a session-targeted edit leaves the message unchanged", () => {
    const job = makeJob({
      sessionTarget: "main",
      skillReferenceSemantics: stampSkillReferenceSemantics("Run $manual-skill."),
      payload: { kind: "agentTurn", message: "Run $manual-skill." },
    });
    applyJobPatch(job, { name: "Renamed" });
    applyJobPatch(job, { payload: { kind: "agentTurn", message: "Run $manual-skill." } });
    expect(job.skillReferenceSemantics).toMatch(/^explicit-v1:/);
  });

  it("invalidates the opt-in when the payload stops being an agentTurn", () => {
    const job = makeJob({
      skillReferenceSemantics: stampSkillReferenceSemantics("Run $manual-skill."),
      payload: { kind: "agentTurn", message: "Run $manual-skill." },
    });
    applyJobPatch(job, { payload: { kind: "command", argv: ["true"] } });
    expect(job.skillReferenceSemantics).toBeUndefined();
  });

  it("declarative replacement while session-targeted invalidates the opt-in", () => {
    const job = makeJob({
      sessionTarget: "main",
      skillReferenceSemantics: stampSkillReferenceSemantics("Run $manual-skill."),
      payload: { kind: "agentTurn", message: "Run $manual-skill." },
    });
    const opts = { enabledExplicit: false, nowMs: 1_700_000_000_000 };
    applyDeclarativeJobSpec(job, createInput("Run $manual-skill.", "main"), opts);
    expect(job.skillReferenceSemantics).toMatch(/^explicit-v1:/);
    applyDeclarativeJobSpec(job, createInput("Run $hidden-skill.", "main"), opts);
    expect(job.skillReferenceSemantics).toBeUndefined();
  });

  it("declarative sync stamps only on message change", () => {
    const job = makeJob({ payload: { kind: "agentTurn", message: "Run $manual-skill." } });
    const opts = { enabledExplicit: false, nowMs: 1_700_000_000_000 };
    applyDeclarativeJobSpec(job, createInput("Run $manual-skill."), opts);
    expect(job.skillReferenceSemantics).toBeUndefined();
    applyDeclarativeJobSpec(job, createInput("Run $manual-skill now."), opts);
    expect(job.skillReferenceSemantics).toMatch(/^explicit-v1:/);
  });
});
