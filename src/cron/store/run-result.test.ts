import { describe, expect, it } from "vitest";
import { parseAutomationResult } from "../automation-result.js";
import type { CronJob } from "../types.js";
import { cronRunResultEvent, cronRunResultHistory } from "./run-result.js";
import type { CronRunFinalizationOutcome } from "./runtime-worker.types.js";

describe("finished cron run identity", () => {
  it.each([
    [undefined, "admitted-task", "admitted-task"],
    ["public-manual", "admitted-task", "public-manual"],
    [undefined, undefined, undefined],
  ])("retains public %s or admitted %s identity", (manualRunId, taskRunId, expected) => {
    const job = { id: "scheduled-job", state: {} } as CronJob;
    const result: Omit<CronRunFinalizationOutcome, "errorReason"> = {
      jobId: job.id,
      job,
      taskRunId,
      status: "error",
      completionStatus: "failed",
      deliveryState: { status: "not-delivered", failureNotification: { status: "not-delivered" } },
      startedAt: 100,
      endedAt: 120,
      sessionId: "unrelated-session",
      ...(manualRunId
        ? { request: { runId: manualRunId, preserveCadence: false, scheduleOwnershipAtMs: 100 } }
        : {}),
    };
    const event = cronRunResultEvent(job, result);
    expect(event.runId).toBe(expected);
    expect(event.runId).not.toBe(result.sessionId);
    expect(event.status).toBe("error");
  });

  it.each([
    ["Report sent.", "Report sent.\n\nKept local versions."],
    [undefined, "Kept local versions."],
  ])("adds a conflict notice to the history of %s but not to its event", (summary, recorded) => {
    const job = { id: "scheduled-job", state: {} } as CronJob;
    const result: CronRunFinalizationOutcome = {
      jobId: job.id,
      job,
      status: "ok",
      completionStatus: "succeeded",
      deliveryState: { status: "delivered", failureNotification: { status: "not-requested" } },
      startedAt: 100,
      endedAt: 120,
      errorReason: undefined,
      conflictNotice: "Kept local versions.",
      ...(summary ? { summary, result: { outcome: "progress", summary } } : {}),
    };
    expect(cronRunResultEvent(job, result)).toMatchObject({ summary, result: result.result });
    const history = cronRunResultHistory("store", job, result);
    expect(history.summary).toBe(recorded);
    expect(history.detail).toMatchObject(summary ? { result: { summary: recorded } } : {});
  });

  it("keeps a structured result valid when a conflict notice follows a long summary", () => {
    const job = { id: "scheduled-job", state: {} } as CronJob;
    const history = cronRunResultHistory("store", job, {
      jobId: job.id,
      job,
      status: "ok",
      completionStatus: "succeeded",
      deliveryState: { status: "delivered", failureNotification: { status: "not-requested" } },
      startedAt: 100,
      endedAt: 120,
      errorReason: undefined,
      conflictNotice: "Kept local versions.",
      result: { outcome: "blocked", summary: "x".repeat(2000) },
    });
    const recorded = parseAutomationResult((history.detail as { result?: unknown }).result);
    expect(recorded?.outcome).toBe("blocked");
    expect(recorded?.summary).toMatch(/x\n\nKept local versions\.$/);
  });
});
