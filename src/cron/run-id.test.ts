import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import { makeCronJob } from "./delivery.test-helpers.js";
import {
  createCronExecutionId,
  createCronSelfExecution,
  cronSelfExecutionEntry,
  digestCronReceiptId,
} from "./run-id.js";
import { createCronRunHandle } from "./service/run-history.js";
import { createCronServiceState } from "./service/state.js";
import type { CronRunReceiptHandle } from "./store/run-receipt.types.js";
import { createCronScheduledRunId } from "./store/run-request-id.js";

const storeKey = "/srv/openclaw/cron/jobs.json";
const jobId = "5f1c2b9e-0d4a-4c1e-9a77-2f0c6b1d8e33";
const startedAtMs = 1_798_649_840_447;

function runningJob(receiptId: string, runningAtMs = startedAtMs) {
  return { id: jobId, state: { runningAtMs, runningReceiptId: receiptId } };
}

describe("createCronSelfExecution", () => {
  it("names the occurrence without the receipt or the store path it embeds", () => {
    const receiptId = createCronScheduledRunId(storeKey, jobId, startedAtMs - 12);
    const execution = createCronSelfExecution(runningJob(receiptId));
    expect(execution?.startedAtMs).toBe(startedAtMs);
    expect(execution?.executionId).toMatch(
      new RegExp(`^cron:${jobId}:${startedAtMs}:[A-Za-z0-9_-]{22}$`),
    );
    expect(execution?.executionId).not.toContain("cron-slot");
    expect(execution?.executionId).not.toContain(receiptId);
    expect(execution?.executionId).not.toContain("/");
    expect(execution?.executionId).not.toContain(Buffer.from(storeKey).toString("base64url"));
  });

  it("keeps two runs that start in the same millisecond apart", () => {
    const first = createCronScheduledRunId(storeKey, jobId, startedAtMs);
    const retry = createCronScheduledRunId(storeKey, jobId, startedAtMs, "attempt-2");
    const a = createCronSelfExecution(runningJob(first));
    const b = createCronSelfExecution(runningJob(retry));
    expect(a?.executionId).not.toBe(b?.executionId);
    expect(a?.executionId.startsWith(`${createCronExecutionId(jobId, startedAtMs)}:`)).toBe(true);
    expect(b?.executionId.startsWith(`${createCronExecutionId(jobId, startedAtMs)}:`)).toBe(true);
  });

  it("is recomputable from the run id the run history records", () => {
    const receiptId = createCronScheduledRunId(storeKey, jobId, startedAtMs);
    const execution = createCronSelfExecution(runningJob(receiptId));
    const runReceipt: CronRunReceiptHandle = {
      agentId: "main",
      configRevision: "revision-1",
      jobId,
      ownerPid: 4242,
      ownerStartTime: null,
      receiptId,
      startedAtMs,
      storeKey,
    };
    const { runId } = createCronRunHandle({
      state: createCronServiceState({
        scheduler: createTestGatewayScheduler(),
        cronEnabled: true,
        storePath: "unused-cron-run-id.json",
        log: { debug() {}, info() {}, warn() {}, error() {} },
        enqueueSystemEvent: vi.fn(),
        runIsolatedAgentJob: vi.fn(async () => ({ status: "ok" as const })),
      }),
      job: makeCronJob({ id: jobId }),
      startedAt: startedAtMs,
      runReceipt,
    });
    const prefix = `${createCronExecutionId(jobId, startedAtMs)}:`;
    expect(runId.startsWith(prefix)).toBe(true);
    const recordedReceipt = runId.slice(prefix.length).split(":", 1)[0] ?? "";
    expect(recordedReceipt).toBe(receiptId);
    expect(execution?.executionId).toBe(`${prefix}${digestCronReceiptId(recordedReceipt)}`);
    expect(digestCronReceiptId(recordedReceipt)).toBe(
      createHash("sha256").update(recordedReceipt).digest("base64url").slice(0, 22),
    );
  });

  it.each([
    ["no start time", { id: jobId, state: { runningReceiptId: "r" } }],
    ["no receipt", { id: jobId, state: { runningAtMs: startedAtMs } }],
    ["a blank receipt", { id: jobId, state: { runningAtMs: startedAtMs, runningReceiptId: "  " } }],
    ["a fractional start", { id: jobId, state: { runningAtMs: 1.5, runningReceiptId: "r" } }],
  ])("returns nothing for a job with %s", (_label, job) => {
    expect(createCronSelfExecution(job)).toBeUndefined();
    expect(cronSelfExecutionEntry(job)).toEqual({});
  });
});
