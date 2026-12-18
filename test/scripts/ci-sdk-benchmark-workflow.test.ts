import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  readWorkflow,
  readWorkflowOutputs,
  requiredWorkflowStep,
  runWorkflowShellScript,
  type WorkflowStep,
} from "./ci-workflow.test-support.js";

const workflow = readWorkflow(".github/workflows/ci-planner-benchmark.yml");
const baseline = "fc78e3da5bce33ace117fbc8e2565df435241d26";
const candidate = "e8eb02a60ec548539044ddded949ae9ab1c8b699";

describe("SDK benchmark dispatch", () => {
  it("preserves planner defaults and requires an explicit SDK selection", () => {
    expect(workflow.on.workflow_dispatch.inputs.benchmark.default).toBe("planner");
    expect(workflow.jobs.measure.if).toContain("inputs.benchmark != 'sdk'");
    expect(workflow.permissions).toEqual({ contents: "read" });
  });

  it("uses five independent cold jobs before five fresh warm consumers", () => {
    for (const cohort of ["cold", "warm"]) {
      const job = workflow.jobs[`sdk-${cohort}`];
      expect(job.if).toContain("inputs.benchmark == 'sdk'");
      expect(job.if).toContain("github.repository == 'openclaw/openclaw'");
      expect(job["runs-on"]).toBe("ubuntu-24.04");
      expect(job.strategy).toEqual({
        "fail-fast": false,
        "max-parallel": 5,
        matrix: { stripe: [1, 2, 3, 4, 5] },
      });
      expect(job.env.SDK_COHORT).toBe(cohort);
    }
    expect(workflow.jobs["sdk-cold"].needs).toBeUndefined();
    expect(workflow.jobs["sdk-warm"].needs).toBe("sdk-cold");
  });

  it.skipIf(process.platform === "win32")("rejects unreviewed workload selections", () => {
    const steps: WorkflowStep[] = workflow.jobs["sdk-cold"].steps;
    const selection = requiredWorkflowStep(steps, "Validate SDK workload selection");
    const scratch = mkdtempSync(path.join(tmpdir(), "sdk-selection-"));
    try {
      for (const [variant, status, sha] of [
        ["baseline", 0, baseline],
        ["candidate", 0, candidate],
        ["main", 1, undefined],
        ["candidate; exit 0", 1, undefined],
      ] as const) {
        const output = path.join(
          scratch,
          variant === "baseline" ? "base" : String(status) + variant.length,
        );
        rmSync(output, { force: true });
        const result = runWorkflowShellScript(selection.run!, {
          cwd: scratch,
          env: { SDK_VARIANT: variant, GITHUB_OUTPUT: output },
        });
        expect(result.status).toBe(status);
        expect(readWorkflowOutputs(output)).toEqual(sha ? { sha } : {});
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")(
    "propagates measured statuses and stops watchdog or recorder failures",
    () => {
      const steps: WorkflowStep[] = workflow.jobs["sdk-cold"].steps;
      const scratch = mkdtempSync(path.join(tmpdir(), "sdk-core-status-"));
      try {
        for (const name of [
          "Measure candidate core before SDK restore",
          "Measure baseline core after SDK restore",
        ]) {
          const step = requiredWorkflowStep(steps, name);
          for (const status of [0, 1, 124, 125, 137]) {
            const output = path.join(scratch, "output");
            rmSync(output, { force: true });
            const result = runWorkflowShellScript(
              `node() { return "$SIMULATED_STATUS"; }\n${step.run}`,
              {
                cwd: scratch,
                env: {
                  GITHUB_OUTPUT: output,
                  GITHUB_WORKSPACE: scratch,
                  SDK_STRIPE: "1",
                  SDK_SAMPLE: "core-status",
                  SIMULATED_STATUS: String(status),
                },
              },
            );
            expect(result.status, `${name}: ${status}`).toBe(status);
            expect(readWorkflowOutputs(output)).toEqual({
              continue: String(status < 124),
            });
          }
        }
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    },
  );
});

describe.each(["cold", "warm"])("SDK %s cohort", (cohort) => {
  const job = workflow.jobs[`sdk-${cohort}`];
  const steps: WorkflowStep[] = job.steps;
  const step = (name: string) => requiredWorkflowStep(steps, name);
  const index = (name: string) => steps.indexOf(step(name));

  it("binds isolated caches to the run, exact workload and native identity", () => {
    const namespace = step("Bind isolated SDK cache namespace");
    expect(namespace.run).toContain(
      "ci-sdk-benchmark-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT-$WORKLOAD_SHA-$RUNNER_OS-$RUNNER_ARCH-$NATIVE_KEY",
    );
    const restore = step("Restore isolated SDK cache");
    expect(restore.with).toEqual({
      path: "workload/.artifacts/ci-sdk-declarations/sdk.json.gz",
      key: "${{ steps.sdk_cache.outputs.key }}",
    });
    expect(steps.some((item) => item.uses?.includes("sdk-declarations"))).toBe(false);
    const warm = step("Require exact warm SDK cache");
    expect(warm.if).toContain("env.SDK_COHORT == 'warm'");
    expect(warm.run).toBe('test "$CACHE_HIT" = true');
    const admission = step("Measure restored SDK admission");
    expect(admission.if).toBe("steps.restore_cache.outputs.cache-hit == 'true'");
    expect(admission.run).toContain("--sdk-phase restore");
    expect(admission.run).not.toContain("--sdk-phase validate");
    expect(index(warm.name!)).toBeLessThan(index(admission.name!));
  });

  it("preserves each revision's publication ordering", () => {
    const restore = index("Restore isolated SDK cache");
    expect(index("Measure candidate core before SDK restore")).toBeLessThan(restore);
    expect(restore).toBeLessThan(index("Measure baseline core after SDK restore"));
    const extensions = index("Measure embedded extension stripe");
    expect(index("Measure early producer preparation")).toBeLessThan(extensions);
    expect(index("Publish isolated early SDK cache")).toBeLessThan(extensions);
    expect(extensions).toBeLessThan(index("Publish isolated baseline SDK cache"));
    for (const name of [
      "Measure early producer preparation",
      "Measure early producer packing",
      "Publish isolated early SDK cache",
      "Measure baseline producer packing",
      "Publish isolated baseline SDK cache",
    ]) {
      expect(step(name).if).toContain("env.SDK_COHORT == 'cold'");
      expect(step(name).if).toContain("matrix.stripe == 1");
      expect(step(name).if).toContain("steps.restore_cache.outputs.cache-hit != 'true'");
    }
  });

  it("keeps ordinary diagnostics but stops hard failures and fails incomplete runs", () => {
    for (const name of [
      "Measure candidate core before SDK restore",
      "Measure baseline core after SDK restore",
    ]) {
      expect(step(name)["continue-on-error"]).toBe(true);
      expect(step(name).run).toContain("status >= 124");
      expect(step(name).run).toContain("continue=false");
      expect(step(name).run).toContain('exit "$status"');
    }
    expect(step("Measure embedded extension stripe").if).toContain(
      "steps.candidate_core.outputs.continue != 'false'",
    );
    expect(step("Measure embedded extension stripe").if).toContain(
      "steps.baseline_core.outputs.continue != 'false'",
    );
    const fail = step("Fail incomplete SDK workloads");
    expect(fail.if).toBe("always()");
    expect(fail.run).toContain('test "$CORE_OUTCOME" = success');
    expect(fail.run).toContain('test "$EXTENSION_OUTCOME" = success');
    expect(step("Upload SDK evidence including failed workloads").if).toContain("always()");
  });

  it("pins source and runtime before frozen installs and preserves timing evidence", () => {
    const verify = step("Verify SDK source and toolchain identities");
    expect(verify.run).toContain('test "$(git rev-parse HEAD)" = "$WORKLOAD_SHA"');
    expect(verify.run).toContain('test "$(git -C ../harness rev-parse HEAD)" = "$HARNESS_SHA"');
    expect(verify.run).toContain('test "$(node --version)" = v24.22.1');
    expect(index(verify.name!)).toBeLessThan(index("Install SDK workload from frozen lockfile"));
    expect(step("Setup pinned SDK Bun runtime").with).toEqual({ "cache-mode": "off" });
    const metadata = step("Mark SDK workload end and preserve cache outcome");
    expect(metadata.if).toBe("always()");
    expect(metadata.run).toContain("openclaw-ci-sdk-stripe.v1");
    expect(metadata.run).toContain("phaseOutcomes");
    expect(metadata.run).toContain("window-start.txt");
    expect(metadata.run).toContain("window-end.txt");
    expect(step("Bound SDK evidence upload").run).toContain("64 * 1024 * 1024");
    expect(readFileSync(".github/workflows/ci-planner-benchmark.yml", "utf8")).not.toContain(
      "restore-keys:",
    );
  });
});
