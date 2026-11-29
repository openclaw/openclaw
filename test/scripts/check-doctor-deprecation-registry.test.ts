import { describe, expect, it, vi } from "vitest";
import {
  findExpiredDeprecatedDoctorRecords,
  main,
} from "../../scripts/check-doctor-deprecation-registry.js";
import * as registry from "../../src/commands/doctor/shared/deprecation-compat.js";
import { createCapturedIo } from "../helpers/captured-io.js";

const deadlineRecord = {
  code: "doctor-test-deadline",
  status: "deprecated",
  owner: "config",
  introduced: "2026-06-26",
  removeAfter: "2026-07-26",
  source: "legacy config key",
  migration: "doctor.ts",
  replacement: "canonical config key",
  docsPath: "/cli/doctor",
} as const;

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

  it("accepts the registry at the November 2026 deadline review", () => {
    const { io, readStderr } = createCapturedIo();
    expect(main(["--as-of", "2026-11-29"], io)).toBe(0);
    expect(readStderr()).toBe("");
  });

  it("prints every offending code and date with actionable guidance", () => {
    const offenders = [
      deadlineRecord,
      { ...deadlineRecord, code: "doctor-test-earlier-deadline", removeAfter: "2026-07-25" },
    ];
    using mock = vi.spyOn(registry, "listDoctorDeprecationCompatRecords");
    mock.mockReturnValueOnce(offenders);
    const { io, readStderr } = createCapturedIo();
    const exitCode = main(["--as-of", "2026-07-26"], io);
    const stderr = readStderr();

    expect(exitCode).toBe(1);
    for (const offender of offenders) {
      expect(stderr).toContain(`${offender.code}: removeAfter ${offender.removeAfter}`);
    }
    expect(stderr).toContain("Remove each migration after supported-upgrade proof");
    expect(stderr).toContain("move it to removal-pending with a documented blocker");
  });
});
