import { expect, it } from "vitest";
import { preparePublicUpdateFailureIdentifiers } from "./update-failure-public-identifiers.js";
import { prepareUpdateFailureReport } from "./update-failure-report-prepare.js";
import { finishUpdateRunRecord, type UpdateRunRecord } from "./update-run-record.js";

function running(steps: UpdateRunRecord["steps"] = []): UpdateRunRecord {
  return {
    runId: "6631ecee-adbf-41e8-a0e3-1b88b28b0a59",
    createdAtMs: 1,
    updatedAtMs: 1,
    trigger: "cli",
    phase: "staging",
    status: "running",
    reason: null,
    origin: {},
    target: { kind: "package" },
    before: { version: "2026.11.3" },
    after: {},
    steps,
    verification: {},
    repair: [],
    confirmedAtMs: null,
    finishedAtMs: null,
    downtimeMs: null,
  };
}

it.each<{
  label: string;
  steps?: UpdateRunRecord["steps"];
  result: Parameters<typeof finishUpdateRunRecord>[1];
  cause: string;
}>([
  {
    label: "unwritable prefix",
    result: { status: "failed", reason: "prefix-not-writable" },
    cause: "permission-denied",
  },
  {
    label: "insufficient install space",
    result: { status: "failed", reason: "insufficient-install-space" },
    cause: "disk-full",
  },
  {
    label: "Node compatibility check",
    result: { status: "failed", reason: "node-engine-mismatch" },
    cause: "node-unsupported",
  },
  {
    label: "failed service start without a rollback",
    steps: [
      {
        step: "verify",
        status: "failed",
        failureFacts: [{ check: "gateway", code: "service-not-running" }],
      },
    ],
    result: { status: "failed", reason: "state-migrated-no-rollback" },
    cause: "service-failed",
  },
  {
    label: "success",
    result: { status: "succeeded" },
    cause: "none",
  },
  {
    label: "Node refusal",
    result: { status: "failed", reason: "preflight-node-runtime-incompatible" },
    cause: "node-unsupported",
  },
  {
    label: "npm ENOSPC behind a generic install failure",
    steps: [
      {
        step: "package-install",
        status: "failed",
        failureFacts: [{ check: "npm", code: "global-install-failed", npmErrorCode: "ENOSPC" }],
      },
    ],
    result: { status: "failed", reason: "global-install-failed" },
    cause: "disk-full",
  },
  {
    label: "unrecognized failure",
    result: { status: "failed", reason: "something-new" },
    cause: "unknown",
  },
  {
    label: "prototype-named reason",
    result: { status: "failed", reason: "constructor" },
    cause: "unknown",
  },
  {
    label: "prototype-named failure fact",
    steps: [
      {
        step: "package-install",
        status: "failed",
        failureFacts: [{ check: "npm", code: "toString" }],
      },
    ],
    result: { status: "failed", reason: "global-install-failed" },
    cause: "install-failed",
  },
])("records the $label cause on the terminal record", ({ steps, result, cause }) => {
  const record = running(steps);
  finishUpdateRunRecord(record, result);
  expect(record.phase).toBe("finished");
  expect(record.origin.cause).toBe(cause);
});

it("names the real cause in the reviewed report even when the step text is redacted", async () => {
  await preparePublicUpdateFailureIdentifiers();
  const record = running([
    {
      step: "package install",
      status: "failed",
      exitCode: 1,
      failureFacts: [{ check: "npm", code: "global-install-failed", npmErrorCode: "ENOSPC" }],
      stderrTail: "npm error nospc /private/customer/lib/node_modules",
    },
  ]);
  finishUpdateRunRecord(record, { status: "failed", reason: "global-install-failed" });
  const prepared = await prepareUpdateFailureReport(record, {
    env: {},
    stateDir: "/report-test-state",
  });
  expect(prepared.body).toContain("- Reason code: global-install-failed");
  expect(prepared.body).toContain("- Cause: disk-full");
  expect(prepared.body).not.toContain("/private/customer");
});

it.each<{
  label: string;
  fence: UpdateRunRecord["steps"][number]["status"];
  result: Parameters<typeof finishUpdateRunRecord>[1];
  downtimeMs: number | null;
}>([
  {
    label: "recorded fence on success",
    fence: "completed",
    result: { status: "succeeded", downtimeMs: 7 },
    downtimeMs: 3_000,
  },
  {
    label: "unfinished fence",
    fence: "in_progress",
    result: { status: "succeeded", downtimeMs: 7 },
    downtimeMs: 7,
  },
  {
    label: "rolled-back run",
    fence: "completed",
    result: { status: "failed", reason: "trial-failed" },
    downtimeMs: null,
  },
])("measures downtime for a $label", ({ fence, result, downtimeMs }) => {
  const record = running([
    {
      step: "waiting-for-active-work",
      status: fence,
      ...(fence === "completed" ? { endedAtMs: 1_000 } : {}),
    },
    { step: "restarting", status: "completed", endedAtMs: 4_000 },
  ]);
  finishUpdateRunRecord(record, result);
  expect(record.downtimeMs).toBe(downtimeMs);
});
