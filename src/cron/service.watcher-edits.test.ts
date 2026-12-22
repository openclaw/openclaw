import { describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { operatorRecoverySnapshotFixture } from "../gateway/server/client-fixtures.test-support.js";
import {
  createHarness,
  evaluated,
  completeWatcherRun,
  installHarnessCleanup,
  pendingWatcher,
  readHistory,
  readStoredJob,
  watcher,
} from "./service.trigger-eval.test-support.js";
import { resolveCronOperatorExecutionRevision } from "./service/jobs-tool-policy.js";
import { mergeCronPayload } from "./service/payload-merge.js";
import type { CronAddOptions } from "./service/state.js";
import type { CronJobCreate, CronJobPatch } from "./types.js";
describe("once watcher edits", () => {
  installHarnessCleanup();
  it.each<[string, CronJobPatch, boolean?]>([
    ["timeout", { payload: { kind: "agentTurn", timeoutSeconds: 240 } }],
    ["model", { payload: { kind: "agentTurn", model: "fixture/other" } }],
    ["fallbacks", { payload: { kind: "agentTurn", fallbacks: ["fixture/fallback"] } }],
    ["thinking", { payload: { kind: "agentTurn", thinking: "high" } }],
    ["context", { payload: { kind: "agentTurn", lightContext: true } }],
    ["scratch gating", { payload: { kind: "agentTurn", skipIfScratchEmpty: true } }],
    ["reasoning output", { payload: { kind: "agentTurn", includeReasoning: true } }],
    ["command timeout", { payload: { kind: "command", timeoutSeconds: 240 } }],
    ["command silence limit", { payload: { kind: "command", noOutputTimeoutSeconds: 60 } }],
    ["command output limit", { payload: { kind: "command", outputMaxBytes: 4096 } }],
    ["name", { name: "renamed watcher" }],
    ["active hours", { activeHours: { start: "00:00", end: "24:00", timezone: "UTC" } }],
    ["idle gating", { idleOnly: true }],
    ["wake mode", { wakeMode: "next-heartbeat" }],
    ["retention", { deleteAfterRun: true }],
    ["pacing", { pacing: { min: "30s", max: "5m" } }],
    [
      "pacing and failure notification",
      {
        pacing: { min: "30s", max: "5m" },
        delivery: {
          mode: "none",
          failureDestination: { mode: "webhook", to: "https://example.invalid/failure" },
        },
      },
    ],
    ["new prompt", { payload: { kind: "agentTurn", message: "different task" } }, true],
    ["new command", { payload: { kind: "command", argv: ["other"] } }, true],
    ["tool policy", { payload: { kind: "agentTurn", toolsAllow: ["read"] } }, true],
  ])(
    "preserves once completion ownership after a %s edit",
    async (_label, patch, replacement = false) => {
      const pending = await pendingWatcher({
        schedule: { kind: "every", everyMs: 60_000 },
        payload:
          patch.payload?.kind === "command"
            ? { kind: "command", argv: ["check"], timeoutSeconds: 120 }
            : { kind: "agentTurn", message: "base message", timeoutSeconds: 120 },
      });
      const { h, jobId } = pending;
      await h.cron.update(jobId, patch);
      await completeWatcherRun(pending);

      const saved = await readStoredJob(h.storePath, jobId);
      expect(saved).toMatchObject({
        ...patch,
        enabled: replacement,
        state: { lastRunStatus: "ok" },
      });
      expect(readHistory(h.storePath, jobId)).toEqual([
        expect.objectContaining({ status: "ok", completionStatus: "succeeded" }),
      ]);
      if (replacement) {
        expect(saved?.state.nextRunAtMs).toBeGreaterThan(Date.now());
      } else {
        expect(saved?.state.nextRunAtMs).toBeUndefined();
        vi.setSystemTime(Date.now() + 60_000);
        expect(await h.cron.run(jobId, "due")).toMatchObject({ ran: false });
      }
    },
  );

  it.each(["model", "fallbacks"] as const)(
    "does not impose an old provider's reset after changing %s",
    async (field) => {
      const retryAt = Date.now() + 3_600_000;
      const pending = await pendingWatcher(
        { payload: { kind: "agentTurn", message: "base message", model: "fixture/old" } },
        undefined,
        { status: "error", error: "429 rate limited", rateLimitResetAt: retryAt },
      );
      const { h, jobId } = pending;
      const selection =
        field === "model" ? { model: "fixture/new" } : { fallbacks: ["fixture/new"] };
      await h.cron.update(jobId, { payload: { kind: "agentTurn", ...selection } });
      await completeWatcherRun(pending);
      const saved = await readStoredJob(h.storePath, jobId);
      expect(saved).toMatchObject({
        enabled: true,
        payload: selection,
        state: { lastRunStatus: "error" },
      });
      expect(saved?.state.nextRunAtMs).toBeGreaterThan(Date.now());
      expect(saved?.state.nextRunAtMs).toBeLessThan(retryAt);
    },
  );

  it.each(["early manual run", "explicit future check"] as const)(
    "preserves once completion ownership for an %s",
    async (scenario) => {
      const futureCheck = scenario === "explicit future check";
      const started = createDeferred();
      const completed = createDeferred();
      const models: Array<string | undefined> = [];
      const h = await createHarness({
        evaluateCronTrigger: async () => evaluated(true),
        runIsolatedAgentJob: async ({ job }) => {
          if (job.payload.kind !== "agentTurn") {
            throw new Error("expected agent payload");
          }
          models.push(job.payload.model);
          if (models.length === 1) {
            started.resolve();
            await completed.promise;
          }
          return { status: "ok", summary: "done", ...(!futureCheck && { delivered: true }) };
        },
      });
      const job = await h.cron.add(
        watcher({
          schedule: { kind: "cron", expr: "* * * * *", tz: "UTC", staggerMs: 0 },
          trigger: { script: "fire", once: true },
          payload: { kind: "agentTurn", message: "base message", model: "fixture/old" },
          delivery: futureCheck ? { mode: "none" } : delivery,
        }),
        { operatorSource: writeSource, directGatewayCapture: true },
      );
      const initialDue = job.state.nextRunAtMs!;
      expect(initialDue).toBeGreaterThan(Date.now());
      if (futureCheck) {
        vi.setSystemTime(initialDue);
      }
      const run = h.cron.run(job.id, futureCheck ? "due" : "force");
      h.beforeStop.push(async () => {
        completed.resolve();
        await run;
      });
      await started.promise;
      const nextCheck = futureCheck ? Date.now() + 270_000 : initialDue;
      const patch = {
        payload: { kind: "agentTurn", model: "fixture/new" },
        ...(futureCheck ? { state: { nextRunAtMs: nextCheck } } : retarget),
      } satisfies CronJobPatch;
      const current = h.cron.getJob(job.id)!;
      const edited = await h.cron.update(job.id, patch, {
        operatorSource: { ...writeSource, sourceRunId: "save" },
        directGatewayCapture: true,
        operatorSourceExecutionRevision: resolveCronOperatorExecutionRevision({
          ...current,
          ...patch,
          payload: mergeCronPayload(current.payload, patch.payload),
        }),
      });
      expect(edited).toMatchObject(patch);
      expect(edited.state.nextRunAtMs).toBe(nextCheck);
      completed.resolve();
      expect(await run).toEqual({ ok: true, ran: true });
      const afterFirst = await readStoredJob(h.storePath, job.id);
      expect(afterFirst?.enabled).toBe(futureCheck);
      expect(afterFirst?.state.nextRunAtMs).toBe(futureCheck ? nextCheck : undefined);
      vi.setSystemTime(nextCheck);
      expect(await h.cron.run(job.id, "due")).toMatchObject({ ran: futureCheck });
      expect(models).toEqual(futureCheck ? ["fixture/old", "fixture/new"] : ["fixture/old"]);
      expect(readHistory(h.storePath, job.id)).toEqual(
        models.map(() => expect.objectContaining({ status: "ok", completionStatus: "succeeded" })),
      );
      const final = await readStoredJob(h.storePath, job.id);
      expect(final?.enabled).toBe(false);
      expect(final?.state.nextRunAtMs).toBeUndefined();
    },
  );

  it("keeps a task replacement after later settings and prompt restoration", async () => {
    const pending = await pendingWatcher({});
    const { h, jobId } = pending;
    await h.cron.update(jobId, { payload: { kind: "agentTurn", message: "different task" } });
    await h.cron.update(jobId, { payload: { kind: "agentTurn", model: "fixture/new" } });
    await h.cron.update(jobId, { payload: { kind: "agentTurn", message: "base message" } });
    await completeWatcherRun(pending);
    const saved = await readStoredJob(h.storePath, jobId);
    expect(saved).toMatchObject({ enabled: true, state: { lastRunStatus: "ok" } });
    expect(saved?.state.nextRunAtMs).toBeGreaterThan(Date.now());
  });

  it.each([
    ["before", "model", false],
    ["after", "model", false],
    ["replacement", "model", true],
    ["before", "primary", true],
    ["after", "primary", true],
    ["before", "failure", false],
    ["after", "failure", false],
  ] as const)(
    "preserves completion scope for %s timing and %s edits",
    async (order, kind, remainsArmed) => {
      const pending = await pendingWatcher({
        schedule: { kind: "every", everyMs: 60_000 },
        ...(kind === "model" ? {} : { delivery }),
      });
      const { h, jobId } = pending;
      const settings: CronJobPatch =
        kind === "primary"
          ? { delivery: { ...delivery, to: "new-room" } }
          : kind === "failure"
            ? {
                delivery: {
                  ...delivery,
                  failureDestination: { mode: "webhook", to: "https://example.invalid/failure" },
                },
              }
            : { payload: { kind: "agentTurn", model: "fixture/new" } };
      const timing: CronJobPatch = { schedule: { kind: "every", everyMs: 120_000 } };
      const edits =
        order === "before"
          ? [settings, timing]
          : order === "after"
            ? [timing, settings]
            : [timing, { schedule: { kind: "every" as const, everyMs: 180_000 } }, settings];
      for (const patch of edits) {
        await h.cron.update(jobId, patch);
      }
      await completeWatcherRun(pending);
      const saved = await readStoredJob(h.storePath, jobId);
      expect(saved?.enabled).toBe(remainsArmed);
      if (remainsArmed) {
        expect(saved?.state.nextRunAtMs).toBeGreaterThan(Date.now());
      } else {
        expect(saved?.state.nextRunAtMs).toBeUndefined();
      }
    },
  );

  const writeSource = {
    version: 1,
    kind: "gateway",
    agentId: "main",
    sourceRunId: "create",
    snapshot: operatorRecoverySnapshotFixture("owner", "device", { scopes: ["operator.write"] }),
  } as const;

  async function finishAfterEdit(
    pending: Awaited<ReturnType<typeof pendingWatcher>>,
    patch:
      | Pick<CronJobCreate, "schedule">
      | Pick<CronJobCreate, "delivery">
      | Pick<CronJobCreate, "payload">
      | Pick<CronJobCreate, "pacing">,
    renewed = writeSource,
  ) {
    const { h, jobId } = pending;
    const current = h.cron.getJob(jobId)!;
    await h.cron.update(jobId, patch, {
      operatorSource: { ...renewed, sourceRunId: "save" },
      directGatewayCapture: true,
      operatorSourceExecutionRevision: resolveCronOperatorExecutionRevision({
        ...current,
        ...patch,
        payload:
          "payload" in patch ? mergeCronPayload(current.payload, patch.payload) : current.payload,
      }),
    });
    await completeWatcherRun(pending);
    expect(readHistory(h.storePath, jobId)[0]?.completionStatus).toBe("succeeded");
    const saved = (await h.cron.readJob(jobId))!;
    expect(saved).toMatchObject(patch);
    return saved;
  }

  it.each(["interval", "pacing"] as const)(
    "keeps legacy scoped-source attachment limited to interval edits (%s)",
    async (edit) => {
      const pending = await pendingWatcher({ schedule: { kind: "every", everyMs: 60_000 } });
      const patch =
        edit === "interval"
          ? { schedule: { kind: "every" as const, everyMs: 90_000 } }
          : { pacing: { min: "30s", max: "5m" } };
      const scoped = {
        ...writeSource,
        snapshot: {
          ...writeSource.snapshot,
          grant: { pluginId: "fixture", grantId: "new-scope" },
        },
      };
      const saved = await finishAfterEdit(pending, patch, scoped);
      expect(saved.enabled).toBe(edit === "pacing");
      if (edit === "pacing") {
        expect(saved.state.nextRunAtMs).toBeGreaterThan(Date.now());
      } else {
        expect(saved.state.nextRunAtMs).toBeUndefined();
      }
    },
  );

  async function expectOneCommandAfterCronEdit(options: CronAddOptions) {
    const pending = await pendingWatcher(
      { payload: { kind: "command", argv: ["check"] } },
      options,
    );
    const saved = await finishAfterEdit(pending, {
      schedule: { kind: "cron", expr: "*/2 * * * * *", staggerMs: 0 },
    });
    expect(saved.enabled).toBe(false);
    expect(saved.state.nextRunAtMs).toBeUndefined();
    vi.setSystemTime(Date.now() + 30_000);
    expect(await pending.h.cron.run(saved.id, "due")).toMatchObject({ ran: false });
  }

  it("does not repeat a successful once command after a cron expression edit", async () => {
    await expectOneCommandAfterCronEdit({
      operatorSource: writeSource,
      directGatewayCapture: true,
    });
  });

  it("disarms a pre-upgrade watcher after the same client edits its cron expression", async () => {
    await expectOneCommandAfterCronEdit({ operatorSource: writeSource });
  });

  const delivery = { mode: "announce", channel: "matrix", to: "old-room" } as const;
  const retarget = { delivery: { ...delivery, to: "new-room" } };

  it("disarms an older scoped watcher after a destination-only save", async () => {
    const scoped = {
      ...writeSource,
      snapshot: { ...writeSource.snapshot, grant: { pluginId: "fixture", grantId: "unchanged" } },
    };
    const pending = await pendingWatcher({ delivery }, { operatorSource: scoped });
    const saved = await finishAfterEdit(pending, retarget, scoped);
    expect(saved.enabled).toBe(false);
    expect(saved.state.nextRunAtMs).toBeUndefined();
  });

  it.each(["destination", "settings"] as const)(
    "keeps the watcher armed when a %s edit reduces permissions",
    async (edit) => {
      const pending = await pendingWatcher(
        { delivery, schedule: { kind: "every", everyMs: 60_000 } },
        {
          operatorSource: {
            ...writeSource,
            snapshot: { ...writeSource.snapshot, scopes: ["operator.admin"] },
          },
          directGatewayCapture: true,
        },
      );
      const patch =
        edit === "destination"
          ? retarget
          : {
              payload: { kind: "agentTurn" as const, message: "base message", timeoutSeconds: 240 },
            };
      const saved = await finishAfterEdit(pending, patch);
      expect(saved.enabled).toBe(true);
      expect(saved.state.nextRunAtMs).toBeGreaterThan(Date.now());
    },
  );

  it("keeps the watcher armed when a destination edit replaces an inherited source", async () => {
    const pending = await pendingWatcher(
      { delivery },
      {
        operatorSource: writeSource,
        directGatewayCapture: false,
      },
    );
    const saved = await finishAfterEdit(pending, retarget);
    expect(saved.enabled).toBe(true);
    expect(saved.state.nextRunAtMs).toBeGreaterThan(Date.now());
  });
});
