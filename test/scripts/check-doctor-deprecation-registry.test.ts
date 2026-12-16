import { describe, expect, it, vi } from "vitest";
import {
  findExpiredDeprecatedDoctorRecords,
  main,
} from "../../scripts/check-doctor-deprecation-registry.js";
import type * as DeprecationCompat from "../../src/commands/doctor/shared/deprecation-compat.js";
import { createCapturedIo } from "../helpers/captured-io.js";

const { deadlineRecord } = vi.hoisted(() => ({
  deadlineRecord: {
    code: "doctor-test-deadline",
    status: "deprecated",
    removeAfter: "2026-07-26",
  } as const,
}));
vi.mock("../../src/commands/doctor/shared/deprecation-compat.js", async (importOriginal) => ({
  ...(await importOriginal<typeof DeprecationCompat>()),
  listDoctorDeprecationCompatRecords: () => [
    deadlineRecord,
    { ...deadlineRecord, code: "doctor-test-pending", status: "removal-pending" },
    ...[
      ["blank", "  "],
      ["bridge", "Upgrade through v2026.9.5 first."],
      ["writer", "A supported release still writes this input."],
      ["absent", undefined],
    ].map(([code, notes]) => ({
      code: "doctor-test-" + code,
      status: "removal-pending",
      removeAfter: "2026-07-25",
      notes,
    })),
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

  it("advises on due reviews without notes and keeps the check green", () => {
    const { io, readStderr, readStdout } = createCapturedIo();
    expect(main(["--as-of", "2026-07-25"], io)).toBe(0);
    expect(readStderr()).toBe("");
    const stdout = readStdout();
    expect(stdout).toContain("2 pending review(s) without retention notes");
    expect(stdout.match(/doctor-test-\w+/gu)).toEqual(["doctor-test-absent", "doctor-test-blank"]);
    expect(stdout).toContain("2026-07-25");
    expect(stdout).toContain("OK as of");
  });

  it("rejects invalid calendar dates before reporting any reviews", () => {
    const { io, readStderr, readStdout } = createCapturedIo();
    expect(main(["--as-of", "2026-02-29"], io)).toBe(2);
    expect(readStderr()).toContain("Usage:");
    expect(readStdout()).toBe("");
  });

  it("prints every offending code and date with actionable guidance", () => {
    const { io, readStderr, readStdout } = createCapturedIo();
    const exitCode = main(["--as-of", "9999-12-31"], io);
    const stderr = readStderr();

    expect(exitCode).toBe(1);
    expect(readStdout()).toContain("doctor-test-pending");
    expect(readStdout()).not.toContain("OK as of");
    expect(stderr).toContain("1 deprecated record(s) reached removeAfter by 9999-12-31");
    expect(stderr).toContain("doctor-test-deadline: removeAfter 2026-07-26");
    expect(stderr).not.toContain("doctor-test-pending");
    expect(stderr).toContain("Remove each migration after supported-upgrade proof");
    expect(stderr).toContain("move it to removal-pending with a documented blocker");
  });
});
