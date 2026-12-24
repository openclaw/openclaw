import { describe, expect, it } from "vitest";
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
    ["x".repeat(2000), `${"x".repeat(2000)}\n\nKept local versions.`],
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
    expect(history.detail).toMatchObject(result.result ? { result: result.result } : {});
    const restartResume = { receiptId: "receipt", sessionId: "session", phase: "running" as const };
    const resumed: CronJob = { ...job, state: { restartResume } };
    expect(cronRunResultHistory("store", job, { ...result, job: resumed }).summary).toBe(
      ["Resumed after restart.", summary && `\n${summary}`, "\n\nKept local versions."]
        .filter(Boolean)
        .join(""),
    );
  });
});
