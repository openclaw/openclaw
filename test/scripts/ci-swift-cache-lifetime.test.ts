import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import {
  evaluateWorkflowCondition,
  evaluateWorkflowExpression,
  evaluateWorkflow,
  readCiWorkflow,
  readWorkflowOutputs,
  requiredWorkflowStep,
  runWorkflowCommand,
  type WorkflowStep,
} from "./ci-workflow.test-support.js";
import { requireSwiftCacheToolchain } from "./swift-build-cache.test-support.js";

const job = readCiWorkflow().jobs["macos-swift"];
const steps: WorkflowStep[] = job.steps;
const temps = useAutoCleanupTempDirTracker(afterEach);
const step = (name: string) => requiredWorkflowStep(steps, name);
const clock = step("Start Swift cache clock");
const budget = step("Check Swift cache save budget");
const packageSave = step("Save SwiftPM cache");
const metadata = step("Record Swift build input timestamps");
const buildSave = step("Save Swift build directory cache");
const saves = [packageSave, metadata, buildSave];
const wallOffset = 1_700_000_000;

function runClockStep(
  owner: WorkflowStep,
  now: number | undefined,
  context: Context = {},
  nativeRecorder = false,
) {
  const cwd = temps.make("swift-cache-budget-");
  const output = path.join(cwd, "output");
  if (owner === metadata) {
    mkdirSync(path.join(cwd, "apps/macos/.build"), { recursive: true });
    mkdirSync(path.join(cwd, ".ci-harness"));
    const scripts = path.join(cwd, ".ci-harness/scripts");
    if (nativeRecorder) {
      symlinkSync(path.resolve("scripts"), scripts, "dir");
    } else {
      mkdirSync(scripts);
      writeFileSync(
        path.join(scripts, "swift-build-cache-metadata.mjs"),
        'if (process.argv.slice(2).join(" ") !== "record") process.exit(2);',
      );
    }
  }
  const completedRecord = nativeRecorder
    ? 'raise "metadata missing before save budget" unless File.file?("apps/macos/.build/ci-input-metadata.json")\n'
    : "";
  const code =
    now === undefined
      ? owner.run!
      : owner.run!.replace(
          "<<'RUBY'",
          `<<'RUBY'
${completedRecord}raise "clock inherited ambient variables" if ENV.key?("SWIFT_CLOCK_TEST_AMBIENT")
# Other hosts exercise the same Darwin clock call with a synthetic clock id.
Process.const_set(:CLOCK_UPTIME_RAW, :uptime) unless Process.const_defined?(:CLOCK_UPTIME_RAW)
Process.define_singleton_method(:clock_gettime) { |id| raise unless id == Process::CLOCK_UPTIME_RAW; ${now}.to_f }
Time.define_singleton_method(:now) { Time.at(${wallOffset + now}) }`,
        );
  const env = Object.fromEntries(
    Object.entries(owner.env ?? {}).map(([key, expression]) => [
      key,
      String(evaluateWorkflow(expression, workflowContext(context))),
    ]),
  );
  const result = runWorkflowCommand("bash", ["-e", "-c", code], {
    cwd,
    env: { ...process.env, ...env, GITHUB_OUTPUT: output, SWIFT_CLOCK_TEST_AMBIENT: "ambient" },
  });
  expect(result.status, result.stderr).toBe(0);
  if (nativeRecorder) {
    expect(result.stdout).toContain("record: 0 verified input timestamps");
  }
  return readWorkflowOutputs(output);
}

type Context = Partial<
  Record<"allowed" | "cutoff" | "minutes" | "started" | "phase" | "primary", string> &
    Record<"authorized" | "historical" | "hit" | "packageHit", boolean> & {
      eventName: "push" | "schedule" | "workflow_dispatch";
      metadataOutcome: "success" | "failure" | "cancelled" | "skipped" | "";
    }
>;
function workflowContext(context: Context) {
  const outputs = (value: Record<string, string>) => ({ outputs: value });
  return {
    eventName: context.eventName ?? ("schedule" as const),
    repository: "openclaw/openclaw",
    runAttempt: 1,
    preflightOutputs: { cache_write_allowed: String(context.authorized ?? true) },
    matrix: { phase: context.phase ?? "tests" },
    env: {
      MACOS_PRIMARY_PHASE: context.primary ?? "tests",
      HISTORICAL_TARGET: String(context.historical ?? false),
    },
    steps: {
      "swift-cache-clock": outputs({ started: context.started ?? "1000" }),
      "swift-cache-budget": outputs({
        allowed: context.allowed ?? "true",
        build_cutoff: context.cutoff ?? "3100",
      }),
      "swiftpm-cache": outputs({ "cache-hit": String(context.packageHit ?? context.hit ?? false) }),
      "swift-build-cache": outputs({ "cache-hit": String(context.hit ?? false) }),
      "record-swift-build-cache-metadata": {
        outputs: { minutes: context.minutes ?? "2" },
        outcome:
          context.metadataOutcome === "" ? undefined : (context.metadataOutcome ?? "success"),
      },
    },
  };
}
function selected(owner: WorkflowStep, context: Context = {}) {
  return evaluateWorkflowCondition(owner.if ?? "true", workflowContext(context));
}

it("bounds the optional cache tail after required Swift work", () => {
  expect(steps[0]).toBe(clock);
  expect(clock).toMatchObject({ "continue-on-error": true, "timeout-minutes": 1 });
  const outputs = runClockStep(clock, 1234.5);
  const started = outputs.started;
  expect(started).toBe("1234.5");
  expect(runClockStep(budget, 1235, { started }).allowed).toBe("true");
  const tail = steps.slice(steps.indexOf(budget));
  expect(steps.indexOf(step("Swift test"))).toBeLessThan(steps.indexOf(budget));
  const minutes = tail.reduce((sum, owner) => {
    expect(owner["continue-on-error"], owner.name).toBe(true);
    const cap = owner["timeout-minutes"];
    const limit = typeof cap === "number" ? cap : evaluateWorkflow(cap, workflowContext({}));
    expect(limit, owner.name).toBeGreaterThan(0);
    return sum + limit;
  }, 0);
  const timeout = evaluateWorkflow(job["timeout-minutes"], {
    preflightOutputs: { validation_tier: "main" },
    matrix: { phase: "tests" },
  });
  expect(20 + minutes).toBeLessThanOrEqual(timeout - 5);
  expect(
    evaluateWorkflow(step("Swift test").env?.MACOS_SWIFT_JOB_DEADLINE, {
      steps: { "swift-cache-clock": { outputs } },
    }),
  ).toBe(String(wallOffset + 1234 + timeout * 60));
});

it.skipIf(process.platform !== "darwin")("shares Darwin uptime across processes", () => {
  const sample = () => {
    const result = runWorkflowCommand("ruby", [
      "--disable=gems",
      "-e",
      "puts Process.clock_gettime(Process::CLOCK_UPTIME_RAW)",
    ]);
    expect(result.status, result.stderr).toBe(0);
    return Number(result.stdout);
  };
  const before = sample();
  const started = Number(runClockStep(clock, undefined).started);
  expect(started).toBeGreaterThanOrEqual(before);
  expect(started).toBeLessThanOrEqual(sample());
});

it.each([
  [1199, "1000", 65, true, 2],
  [1200, "1000", 5, false, 2],
  [30 * 60 + 13, "1000", 5, false, 2],
  [33 * 60 + 43, "1000", 5, false, 1],
  [33 * 60 + 43, "1000", 18, false, 0],
  [34 * 60, "1000", 0, false, 1],
  [34 * 60 + 0.001, "1000", null, false, 0],
  [34 * 60 + 53, "1000", null, false, 0],
  [-1, "1000", null, false, 0],
  [1, "", null, false, 0],
  [1, "broken", null, false, 0],
  [1, "0x3e8", null, false, 0],
  [1, "nan", null, false, 0],
] as const)(
  "budgets elapsed %s / clock %s / work seconds %s",
  (elapsed, started, work, early, limit) => {
    const now = 1000 + elapsed;
    const { allowed, build_cutoff } = runClockStep(budget, now, { started });
    const context = { allowed, cutoff: build_cutoff ?? "", packageHit: true };
    expect(selected(packageSave, { ...context, packageHit: false })).toBe(early);
    expect(selected(metadata, context)).toBe(work !== null);
    const minutes = work === null ? "" : runClockStep(metadata, now + work, context).minutes;
    const after = { ...context, minutes };
    expect(selected(buildSave, after)).toBe(limit > 0);
    if (limit) {
      expect(evaluateWorkflow(buildSave["timeout-minutes"], workflowContext(after))).toBe(limit);
    }
  },
);

it.skipIf(process.platform === "win32")(
  "records metadata before writing the remaining save budget",
  (context) => {
    requireSwiftCacheToolchain(context);
    expect(runClockStep(metadata, 1200, { cutoff: "1300" }, true).minutes).toBe("1");
  },
);

it.each(saves)("guards $name cache writes", (owner) => {
  for (const context of [
    { authorized: false },
    { hit: true },
    { allowed: "", cutoff: "", minutes: "" },
  ]) {
    expect(selected(owner, context), JSON.stringify(context)).toBe(false);
  }
  expect(owner.if).not.toMatch(/always\(|failure\(|cancelled\(/);
});

it.each([true, false])("uses the cache writer's inputs for historical=%s", (historical) => {
  const targetInput = "scripts/swift-build-cache-metadata.py";
  const stagedInput = ".ci-harness/scripts/swift-build-cache-metadata.mjs";
  const key = step("Detect Swift toolchain cache key").env?.METADATA_KEY;
  expect(key).toContain(
    "hashFiles('scripts/swift-build-cache-metadata.py', 'scripts/swift-build-cache-metadata.mjs', 'scripts/lib/swift-build-cache-posix.c')",
  );
  expect(key).toContain(
    "hashFiles('.ci-harness/scripts/swift-build-cache-metadata.mjs', '.ci-harness/scripts/lib/swift-build-cache-posix.c')",
  );
  for (const digest of ["matched", ""]) {
    const fileHashes = {
      [targetInput]: historical ? digest : "other",
      [stagedInput]: historical ? "other" : digest,
    };
    expect(
      evaluateWorkflowExpression(key, { ...workflowContext({ historical }), fileHashes }),
    ).toBe(digest);
  }
});

it("retains phase ownership and historical metadata compatibility", () => {
  expect(selected(budget, { phase: "packages" })).toBe(false);
  expect(selected(packageSave, { primary: "release" })).toBe(false);
  expect(selected(packageSave, { primary: "release", phase: "release" })).toBe(true);
  expect(selected(buildSave, { primary: "release" })).toBe(true);
  expect(selected(metadata, { historical: true })).toBe(false);
  expect(selected(buildSave, { historical: true, metadataOutcome: "skipped" })).toBe(true);
  for (const context of [
    { eventName: "workflow_dispatch" },
    { eventName: "workflow_dispatch", phase: "release" },
    { historical: true },
  ] as const) {
    expect(runClockStep(budget, 1000 + 23 * 60, context)).toEqual({ allowed: "false" });
  }
});

it.each(["failure", "cancelled", "skipped", ""] as const)(
  "refuses current metadata outcome %s",
  (outcome) => {
    expect(selected(buildSave, { metadataOutcome: outcome })).toBe(false);
  },
);

it("saves the restored cache paths and primary keys", () => {
  for (const [restoreName, save] of [
    ["Restore SwiftPM cache", packageSave],
    ["Restore Swift build directory cache", buildSave],
  ] as const) {
    const restore = step(restoreName);
    expect(save.with?.path).toBe(restore.with?.path);
    expect(save.with?.key).toBe(`\${{ steps.${restore.id}.outputs.cache-primary-key }}`);
  }
});
