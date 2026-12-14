import { describe, expect, it } from "vitest";
import { toPublicUpdateRun } from "../../../src/infra/update-run-record.js";
import { createUpdateRunRecordFixture } from "../../../src/infra/update-run-record.test-support.js";
import { UpdateRunRecordSchema as LedgerRecordSchema } from "../../../src/infra/update-run-schema.js";
import {
  validateUpdateRunChangedEvent,
  validateUpdateRunRecord,
  validateUpdateRunResult,
  validateUpdateRunsGetParams,
  validateUpdateRunsGetResult,
  validateUpdateRunsListResult,
  validateUpdateStatusResult,
} from "./index.js";

const run = LedgerRecordSchema.parse(
  createUpdateRunRecordFixture("27d967ef-0485-4f98-a93a-229d50c75111", {}),
);

function expectWireRecord(record: unknown) {
  expect(validateUpdateRunRecord(record)).toBe(true);
  expect(validateUpdateRunsGetResult({ run: record })).toBe(true);
  expect(validateUpdateRunsListResult({ runs: [record] })).toBe(true);
  expect(
    validateUpdateStatusResult({ sentinel: null, updateAvailable: null, lastRun: record }),
  ).toBe(true);
}

describe("update.run response contract", () => {
  it.each([
    { name: "accepted", runId: run.runId, ok: true },
    { name: "recorded failure", runId: run.runId, ok: false },
    { name: "refused before run creation", runId: null, ok: false },
  ])("accepts a $name response", ({ runId, ok }) => {
    expect(validateUpdateRunResult({ runId, ok, result: { status: ok ? "ok" : "error" } })).toBe(
      true,
    );
  });

  it("requires a run ID field even when no run was created", () => {
    expect(validateUpdateRunResult({ ok: false, result: { status: "error" } })).toBe(false);
  });

  it.each(["", "not-a-run-id", 42])("rejects an invalid response run ID: %s", (runId) => {
    expect(validateUpdateRunResult({ runId, ok: false, result: { status: "error" } })).toBe(false);
  });

  it("rejects extra response fields", () => {
    expect(validateUpdateRunResult({ runId: null, ok: false, result: {}, unexpected: true })).toBe(
      false,
    );
  });

  it("keeps record, event and lookup run IDs non-null", () => {
    expect(validateUpdateRunRecord({ ...toPublicUpdateRun(run), runId: null })).toBe(false);
    expect(
      validateUpdateRunChangedEvent({
        runId: null,
        phase: run.phase,
        status: run.status,
        updatedAtMs: run.updatedAtMs,
      }),
    ).toBe(false);
    expect(validateUpdateRunsGetParams({ runId: null })).toBe(false);
  });
});

describe("update run wire contract", () => {
  it.each([true, false, undefined])("projects optional core readiness (%s)", (coreReady) => {
    const record = toPublicUpdateRun(
      LedgerRecordSchema.parse({
        ...run,
        verification: { ...run.verification, coreReady, readyz: false, channelsReady: false },
      }),
    );
    expect(record.verification.coreReady).toBe(coreReady);
    expectWireRecord(record);
  });

  it("carries snapshot capacity evidence through the wire projection", () => {
    const evidence = {
      snapshotCapacity: {
        reason: "state-volume",
        sqliteBytes: 1024,
        pluginBytes: 2048,
        requiredBytes: 8192,
        candidates: [{ kind: "system-tmpdir", directory: "/synthetic/tmp", availableBytes: null }],
        selection: { kind: "state-volume", directory: "/synthetic/state.update-captures" },
      },
    };
    const record = toPublicUpdateRun(
      LedgerRecordSchema.parse({
        ...run,
        steps: [{ step: "snapshot", status: "completed", ...evidence }],
      }),
    );
    expect(record.steps[0]).toMatchObject(evidence);
    expectWireRecord(record);
  });

  it("keeps candidate release admission evidence out of Gateway responses", () => {
    const releaseAdmission = {
      owner: "candidate",
      candidateVersion: "2100.1.0",
      verdict: "admit",
      warnings: [{ code: "configured-plugin-path-unavailable", message: "Plugin path is absent" }],
    };
    const stored = LedgerRecordSchema.parse({
      ...run,
      origin: { ...run.origin, releaseAdmission },
    });
    const record = toPublicUpdateRun(stored);
    expectWireRecord(record);
    expect(record.origin).not.toHaveProperty("releaseAdmission");
    expect(stored.origin.releaseAdmission).toEqual(releaseAdmission);
  });
});
