import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { resolveBoundedVitestInvocations } from "../../scripts/run-vitest.mts";
import {
  buildFullSuiteVitestRunPlans,
  createVitestRunSpecs,
} from "../../scripts/test-projects.test-support.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const replyDir = "src/auto-reply/reply";
const replyConfig = "test/vitest/vitest.auto-reply-reply.config.ts";
const aggregateConfig = "test/vitest/vitest.auto-reply.config.ts";

afterEach(() => vi.unstubAllEnvs());

function createReplyTests() {
  const cwd = tempDirs.make("auto-reply-test-processes-");
  const targets = Array.from(
    { length: 65 },
    (_, index) => `${replyDir}/case-${String(index).padStart(2, "0")}.test.ts`,
  );
  for (const file of [
    ...targets,
    `${replyDir}/opt-in.live.test.ts`,
    `${replyDir}/opt-in.e2e.test.ts`,
    "src/auto-reply/outside-reply.test.ts",
  ]) {
    const absolute = path.join(cwd, file);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, "");
  }
  return { cwd, targets };
}

function expectBoundedCoverage(batches: string[][], targets: string[]) {
  expect(batches.length).toBeGreaterThan(1);
  expect(batches.every((batch) => batch.length <= 32)).toBe(true);
  expect(batches.flat().toSorted()).toEqual(targets.toSorted());
}

it("batches the reply project in the local full-suite plan", () => {
  const { cwd, targets } = createReplyTests();
  vi.stubEnv("CI", "");
  vi.stubEnv("GITHUB_ACTIONS", "");
  vi.stubEnv("OPENCLAW_VITEST_INCLUDE_FILE", undefined);
  const plans = buildFullSuiteVitestRunPlans([], cwd).filter(
    ({ config }) => config === replyConfig,
  );
  expectBoundedCoverage(
    plans.map(({ timingTargets }) => timingTargets ?? []),
    targets,
  );
});

it("batches local folder runs without widening the routed selection", () => {
  const { cwd, targets } = createReplyTests();
  const specs = createVitestRunSpecs([replyDir], { cwd, baseEnv: {} }).filter(
    ({ config }) => config === aggregateConfig,
  );
  expectBoundedCoverage(
    specs.map(({ timingTargets }) => timingTargets ?? []),
    targets,
  );
});

it("batches direct local reply runs and preserves exclusions and other options", () => {
  const { cwd, targets } = createReplyTests();
  const excluded = targets[0]!;
  const args = [
    "run",
    "--config",
    replyConfig,
    "--exclude",
    path.posix.relative("src/auto-reply", excluded),
    "--maxWorkers",
    "1",
  ];
  const calls = resolveBoundedVitestInvocations(args, { cwd, env: {} });
  for (const call of calls) {
    expect(call.slice(0, args.length)).toEqual(args);
  }
  expectBoundedCoverage(
    calls.map((call) => call.slice(args.length)),
    targets.slice(1),
  );
});

it("preserves invocations that own CI grouping, sharding, or an include-file override", () => {
  const { cwd } = createReplyTests();
  const args = ["run", "--config", replyConfig];
  expect(resolveBoundedVitestInvocations(args, { cwd, env: { CI: "true" } })).toEqual([args]);
  const sharded = [...args, "--shard=1/2"];
  expect(resolveBoundedVitestInvocations(sharded, { cwd, env: {} })).toEqual([sharded]);
  expect(
    resolveBoundedVitestInvocations(args, {
      cwd,
      env: { OPENCLAW_VITEST_INCLUDE_FILE: path.join(cwd, "include.json") },
    }),
  ).toEqual([args]);
});
