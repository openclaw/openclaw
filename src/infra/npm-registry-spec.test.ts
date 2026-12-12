// Tests npm registry spec parsing for packages, tags, and versions.
import { describe, expect, it } from "vitest";
import {
  compareOpenClawReleaseVersions,
  compareSemverStrings,
  formatPrereleaseResolutionError,
  isExactRegistryVersion,
  isExactSemverVersion,
  isPrereleaseSemverVersion,
  isPrereleaseResolutionAllowed,
  parseRegistryNpmSpec,
  resolveOpenClawReleaseCohortVersion,
  validateRegistryNpmSpec,
} from "./npm-registry-spec.js";

it.each([
  ["2026.6.5", "2026.6.6-beta.1", -1],
  ["2026.6.6", "2026.6.6-beta.1", 1],
  ["2026.6.6-beta.2", "2026.6.6-beta.1", 1],
  ["v2026.6.6", "2026.6.6", 0],
  ["2026.6.6.beta.2", "2026.6.6-beta.1", 1],
  ["2026.5.3", "2026.5.3-1", -1],
  ["2026.5.3-1", "2026.5.3", 1],
  ["2026.5.3-2", "2026.5.3-1", 1],
  ["v2026.5.3-2", "2026.5.3", 1],
  ["2026.5.3.beta.1", "2026.5.3-2", -1],
  ["v2026.5.3-2", "v2026.5.3.beta.1", 1],
  ["1.0", "1.0.0", null],
  ["latest", "1.0.0", null],
  ["V2026.5.3-2", "V2026.5.3", 1],
  ["V2026.5.3.beta.1", "2026.5.3-2", -1],
  ["V1.2.3", "1.2.3", null],
  ["V2026.5.3+build", "2026.5.3", null],
  ["V2026.13.1", "2026.13.1", null],
  ["V2026.5.3-beta.foo", "2026.5.3", null],
] as const)("compares %s against %s as %s", (a, b, expected) => {
  expect(compareSemverStrings(a, b)).toBe(expected);
});

it("orders update versions transitively across build metadata and calendar corrections", () => {
  const versions = [
    "2026.9.6-beta.1",
    "2026.9.6-beta.foo",
    "2026.9.6",
    "v2026.9.6+build",
    "2026.9.6-1",
    "2026.9.6-1+build",
    "2026.9.6-2",
    "V2026.9.6-2",
  ];
  for (const left of versions) {
    for (const right of versions) {
      expect(compareSemverStrings(left, right)! + compareSemverStrings(right, left)!).toBe(0);
      for (const last of versions) {
        if (compareSemverStrings(left, right)! <= 0 && compareSemverStrings(right, last)! <= 0) {
          expect(compareSemverStrings(left, last)).toBeLessThanOrEqual(0);
        }
      }
    }
  }
  expect(compareSemverStrings("2026.9.6+build", "2026.9.6-1")).toBe(-1);
  expect(compareSemverStrings("2026.9.6-1+build", "2026.9.6-1")).toBe(0);
  expect(compareSemverStrings("1.2.3-1", "1.2.3")).toBe(-1);
});

function parseSpecOrThrow(spec: string) {
  const parsed = parseRegistryNpmSpec(spec);
  if (parsed === null) {
    throw new Error(`Expected ${spec} to parse`);
  }
  return parsed;
}

describe("npm registry spec validation", () => {
  it.each(["@openclaw/voice-call@1.2.3"])("accepts %s", (spec) => {
    expect(validateRegistryNpmSpec(spec)).toBeNull();
  });

  it.each([
    ["@openclaw/voice-call@^1.2.3", "exact version or dist-tag"],
    ["https://npmjs.org/pkg.tgz", "URLs are not allowed"],
    ["@openclaw/voice-call@", "missing version/tag after @"],
    ["@openclaw/voice-call@../beta", "invalid version/tag"],
  ])("rejects %s", (spec, expected) => {
    expect(validateRegistryNpmSpec(spec)).toContain(expected);
  });
});

describe("npm registry spec parsing helpers", () => {
  it.each([
    ["2026.12.3", true],
    ["v2026.12.3-beta.1", true],
    ["2026.12.3+build.1", true],
    ["2026.12.3-a.tgz", false],
    ["2026.12.3-a.tar", false],
    ["2026.12.3+a.TAR.GZ", false],
    ["latest", false],
    ["file:2026.12.3.tgz", false],
  ])("detects exact registry versions for %s", (value, expected) => {
    expect(isExactRegistryVersion(value)).toBe(expected);
  });

  it.each([["v1.2.3", true]])("detects exact semver versions for %s", (value, expected) => {
    expect(isExactSemverVersion(value)).toBe(expected);
  });

  it.each([["2026.5.3-beta.1", true]])(
    "detects prerelease semver versions for %s",
    (value, expected) => {
      expect(isPrereleaseSemverVersion(value)).toBe(expected);
    },
  );

  it.each([["2026.5.3-0", "2026.5.3", null]])(
    "compares OpenClaw release versions for %s and %s",
    (left, right, expected) => {
      expect(compareOpenClawReleaseVersions(left, right)).toBe(expected);
    },
  );

  it.each([
    [" 2026.7.1-1 ", "2026.7.1"],
    ["2026.7.1-beta.3", "2026.7.1-beta.3"],
  ])("resolves the OpenClaw release cohort for %s", (version, expected) => {
    expect(resolveOpenClawReleaseCohortVersion(version)).toBe(expected);
  });
});

describe("npm prerelease resolution policy", () => {
  it.each([
    ["@openclaw/voice-call", "1.2.3-beta.1", false],
    ["@openclaw/voice-call@latest", "1.2.3-rc.1", false],
    ["@openclaw/voice-call@latest", "2026.5.3-1", true],
    ["@openclaw/voice-call@1.2.3-beta.1", "1.2.3-beta.1", true],
  ])("decides prerelease resolution for %s -> %s", (spec, resolvedVersion, expected) => {
    expect(
      isPrereleaseResolutionAllowed({
        spec: parseSpecOrThrow(spec),
        resolvedVersion,
      }),
    ).toBe(expected);
  });

  it.each([
    ["@openclaw/voice-call", "1.2.3-beta.1", `Use "npm:@openclaw/voice-call@beta"`],
    [
      "@openclaw/voice-call@beta",
      "1.2.3-rc.1",
      "Use an explicit prerelease tag or exact prerelease version",
    ],
  ])("formats prerelease guidance for %s", (spec, resolvedVersion, expected) => {
    expect(
      formatPrereleaseResolutionError({
        spec: parseSpecOrThrow(spec),
        resolvedVersion,
      }),
    ).toContain(expected);
  });
});
