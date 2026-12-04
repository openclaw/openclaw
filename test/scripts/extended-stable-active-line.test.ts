import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { parse } from "yaml";
import { validateActiveExtendedStableLine } from "../../scripts/openclaw-npm-extended-stable-release.mjs";
import { resolveTestNodeExecPath } from "../../src/test-utils/node-process.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const nodeExecutable = resolveTestNodeExecPath();
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

it("keeps only the trailing completed month eligible across the year boundary", () => {
  expect(() => validateActiveExtendedStableLine("2026.12.34", "2027.1.1")).not.toThrow();
  expect(() => validateActiveExtendedStableLine("2026.12.34", "2027.2.1")).toThrow(
    "only the trailing completed month",
  );
});

it("keeps the newly retired line eligible for two weeks after main advances", () => {
  const december = (day: number) => Date.UTC(2026, 11, day);
  expect(() =>
    validateActiveExtendedStableLine("2026.10.35", "2026.12.1", undefined, december(1)),
  ).not.toThrow();
  expect(() =>
    validateActiveExtendedStableLine("2026.10.35", "2026.12.1", undefined, december(14) + 1),
  ).not.toThrow();
  expect(() =>
    validateActiveExtendedStableLine("2026.10.35", "2026.12.1", undefined, december(15)),
  ).toThrow("only the trailing completed month");
  expect(() =>
    validateActiveExtendedStableLine("2026.9.40", "2026.12.1", undefined, december(1)),
  ).toThrow("only the trailing completed month");
  expect(() =>
    validateActiveExtendedStableLine("2026.10.35", "2026.12.1", undefined, Date.UTC(2026, 10, 30)),
  ).toThrow("only the trailing completed month");
});

it.skipIf(process.platform === "win32").each([
  ["2026.8.1", 42, ""],
  ["2026.9.1", 1, "only the trailing completed month"],
  ["unavailable", 1, "fixture main API unavailable"],
] as const)(
  "checks live main %s before entering the parent's mutation-capable publication phase",
  (mainVersion, expectedStatus, expectedError) => {
    const root = tempDirs.make("extended-stable-dispatch-");
    const bin = join(root, "bin");
    const harness = join(root, ".release-harness/scripts");
    mkdirSync(bin);
    mkdirSync(join(harness, "lib"), { recursive: true });
    for (const script of [
      "openclaw-npm-extended-stable-release.mjs",
      "plugin-sdk-api-release-evidence.mjs",
      "lib/release-version.mjs",
    ]) {
      copyFileSync(join("scripts", script), join(harness, script));
    }
    // Stop at the next phase boundary: prove admission without publishing.
    writeFileSync(
      join(harness, "lib/release-publish-children.sh"),
      `${readFileSync("scripts/lib/release-publish-children.sh", "utf8")}\nverify_release_tag_target() { echo admitted >> "$EVENTS"; exit 42; }\n`,
    );
    const events = join(root, "events");
    const executable = (name: string, source: string) =>
      writeFileSync(join(bin, name), source, { mode: 0o755 });
    writeFileSync(events, "");
    executable("node", `#!/bin/sh\nexec "${nodeExecutable}" "$@"\n`);
    executable(
      "gh",
      `#!${nodeExecutable}
const fs = require("node:fs");
const args = process.argv.slice(2);
require("node:assert/strict").equal(args[1], "repos/openclaw/openclaw/contents/package.json?ref=refs/heads/main");
fs.appendFileSync(process.env.EVENTS, "main-read\\n");
if (${JSON.stringify(mainVersion)} === "unavailable") {
  throw new Error("fixture main API unavailable");
}
process.stdout.write(${JSON.stringify(Buffer.from(JSON.stringify({ version: mainVersion })).toString("base64"))});
`,
    );
    const workflow = parse(
      readFileSync(".github/workflows/openclaw-release-publish.yml", "utf8"),
    ) as { jobs: Record<string, { steps?: { name?: string; run?: string }[] }> };
    const dispatch = Object.values(workflow.jobs)
      .flatMap((job) => job.steps ?? [])
      .find((step) => step.name === "Dispatch publish workflows");
    expect(dispatch?.run).toBeTruthy();
    // GitHub resolves expressions before passing the run body to bash.
    const run = dispatch!.run!.replaceAll(/\$\{\{[^}]*\}\}/gu, "fixture");
    const result = spawnSync("/bin/bash", ["--noprofile", "--norc", "-c", run], {
      cwd: root,
      encoding: "utf8",
      timeout: 15_000,
      env: {
        PATH: `${bin}:/usr/bin:/bin`,
        EVENTS: events,
        GITHUB_WORKSPACE: root,
        GITHUB_REPOSITORY: "openclaw/openclaw",
        GITHUB_REF: "refs/tags/release-publish/bbbbbbbbbbbb-123",
        GITHUB_STEP_SUMMARY: join(root, "summary"),
        PARENT_WORKFLOW_SHA: "b".repeat(40),
        CHILD_WORKFLOW_REF: "release-publish/bbbbbbbbbbbb-123",
        RELEASE_TAG: "v2026.7.34",
        TARGET_SHA: "a".repeat(40),
        RELEASE_NPM_DIST_TAG: "extended-stable",
        PUBLISH_OPENCLAW_NPM: "true",
        CLAWHUB_ONLY: "false",
        RUNNER_TEMP: root,
        BYPASS_EXTENDED_STABLE_GUARD: "true",
      },
    });
    expect(result.status, result.stderr).toBe(expectedStatus);
    if (expectedError) {
      expect(result.stderr).toContain(expectedError);
    }
    const calls = readFileSync(events, "utf8").trim().split("\n");
    expect(calls).toEqual(expectedStatus === 42 ? ["main-read", "admitted"] : ["main-read"]);
  },
);

it("requires a scoped reason only for genuinely retired extended-stable lines", () => {
  expect(() =>
    validateActiveExtendedStableLine("2026.9.37", "2026.11.2", "Named retirement decision"),
  ).not.toThrow();
  for (const [release, main, reason] of [
    ["2026.10.37", "2026.11.2", "Not retired"],
    ["2026.12.37", "2026.11.2", "Future"],
    ["2026.9.37", "invalid", "Missing live main"],
    ["2026.9.37", "2026.11.2", ""],
    ["2026.9.37", "2026.11.2", "line\nbreak"],
  ]) {
    expect(() => validateActiveExtendedStableLine(release, main, reason)).toThrow();
  }
});
