import path from "node:path";
import { describe, expect, it } from "vitest";
import { pinDoctorDeprecationClock } from "../../scripts/lib/release-doctor-deprecation-clock.mjs";

const cwd = "/work/candidate";
const env = { OPENCLAW_RELEASE_DOCTOR_DEPRECATION_AS_OF: "2026-11-16" };

describe("release Doctor deprecation clock", () => {
  it("pins an argument-free registry check to the release source date", () => {
    const argv = ["node", path.join(cwd, "scripts/check-doctor-deprecation-registry.ts")];
    expect(pinDoctorDeprecationClock(argv, env, cwd)).toBe(true);
    expect(argv.slice(2)).toEqual(["--as-of", "2026-11-16"]);
  });

  it("accepts a cwd-relative registry entry", () => {
    const argv = ["node", "scripts/check-doctor-deprecation-registry.ts"];
    expect(pinDoctorDeprecationClock(argv, env, cwd)).toBe(true);
  });

  it.each([
    ["another script", ["node", path.join(cwd, "scripts/check.mts")], env],
    [
      "an explicit date",
      [
        "node",
        path.join(cwd, "scripts/check-doctor-deprecation-registry.ts"),
        "--as-of",
        "2026-12-01",
      ],
      env,
    ],
    [
      "a missing date",
      ["node", path.join(cwd, "scripts/check-doctor-deprecation-registry.ts")],
      {},
    ],
    [
      "a malformed date",
      ["node", path.join(cwd, "scripts/check-doctor-deprecation-registry.ts")],
      { OPENCLAW_RELEASE_DOCTOR_DEPRECATION_AS_OF: "today" },
    ],
  ])("leaves %s unchanged", (_label, argv, overrides) => {
    const before = [...argv];
    expect(pinDoctorDeprecationClock(argv, overrides, cwd)).toBe(false);
    expect(argv).toEqual(before);
  });
});
