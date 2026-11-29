import { describe, expect, it, vi } from "vitest";
import {
  findExpiredDeprecatedDoctorRecords,
  main,
} from "../../scripts/check-doctor-deprecation-registry.js";
import { createCapturedIo } from "../helpers/captured-io.js";

const deadlineRecord = {
  code: "doctor-test-deadline",
  status: "deprecated",
  removeAfter: "2026-07-26",
} as const;

// The live registry may hold no deprecated records; the guard's output is checked
// against a fixed inventory instead.
vi.mock("../../src/commands/doctor/shared/deprecation-compat.js", () => ({
  listDoctorDeprecationCompatRecords: () => [
    { code: "doctor-test-deadline", status: "deprecated", removeAfter: "2026-07-26" },
    { code: "doctor-test-pending", status: "removal-pending", removeAfter: "2026-07-26" },
  ],
}));

describe("doctor deprecation registry guard", () => {
  it.each([
    ["before", "2026-07-25", 0],
    ["on", "2026-07-26", 1],
    ["after", "2026-07-27", 1],
  ])("handles the %s-deadline date", (_label, asOf, expectedCount) => {
    expect(findExpiredDeprecatedDoctorRecords([deadlineRecord], asOf)).toHaveLength(expectedCount);
  });

  it("leaves removal-pending records in the explicit review queue", () => {
    expect(
      findExpiredDeprecatedDoctorRecords(
        [{ ...deadlineRecord, status: "removal-pending" }],
        "2026-08-08",
      ),
    ).toEqual([]);
  });

  it("prints every offending code and date with actionable guidance", () => {
    const { io, readStderr } = createCapturedIo();
    const exitCode = main(["--as-of", "9999-12-31"], io);
    const stderr = readStderr();

    expect(exitCode).toBe(1);
    expect(stderr).toContain("1 deprecated record(s) reached removeAfter by 9999-12-31");
    expect(stderr).toContain("doctor-test-deadline: removeAfter 2026-07-26");
    expect(stderr).not.toContain("doctor-test-pending");
    expect(stderr).toContain("Remove each migration after supported-upgrade proof");
    expect(stderr).toContain("move it to removal-pending with a documented blocker");
  });
});
