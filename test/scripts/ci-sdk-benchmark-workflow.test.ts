import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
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
const candidate = "45259e29c0065ab52d6200fa722842baa8aa1285";

describe("SDK root preparation", () => {
  it.skipIf(process.platform === "win32")(
    "selects only the two pinned workloads on first attempts",
    () => {
      const job = workflow.jobs["sdk-root"];
      expect(job.if).toContain("inputs.benchmark == 'sdk-roots'");
      expect(workflow.jobs.measure.if).toContain("inputs.benchmark != 'sdk-roots'");
      const step = requiredWorkflowStep(job.steps, "Select pinned SDK root workload");
      const root = mkdtempSync(path.join(tmpdir(), "sdk-root-selection-"));
      try {
        for (const [variant, sha] of [
          ["baseline", "d68369eb37a70940db4e0a1b955d16a5aa54a4d3"],
          ["candidate", "11bd412ded0bfa39f33769fbbc1de58040429616"],
        ]) {
          const output = path.join(root, variant!);
          expect(
            runWorkflowShellScript(step.run!, {
              cwd: root,
              env: { SDK_VARIANT: variant!, GITHUB_RUN_ATTEMPT: "1", GITHUB_OUTPUT: output },
            }).status,
          ).toBe(0);
          expect(readWorkflowOutputs(output).sha).toBe(sha);
        }
        expect(
          runWorkflowShellScript(step.run!, {
            cwd: root,
            env: {
              SDK_VARIANT: "candidate",
              GITHUB_RUN_ATTEMPT: "2",
              GITHUB_OUTPUT: path.join(root, "retry"),
            },
          }).status,
        ).not.toBe(0);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "runs cold and warm native preparation and rejects incomplete evidence",
    () => {
      const step = requiredWorkflowStep(
        workflow.jobs["sdk-root"].steps,
        "Measure artifact-cold and warm SDK preparation",
      );
      const root = mkdtempSync(path.join(tmpdir(), "sdk-root-protocol-"));
      try {
        const harness = path.join(root, "harness/scripts/perf");
        const workload = path.join(root, "workload");
        const cgroup = path.join(root, "cgroup");
        mkdirSync(harness, { recursive: true });
        mkdirSync(cgroup);
        mkdirSync(path.join(workload, "scripts/lib"), { recursive: true });
        const preload = path.join(root, "preload.mjs");
        writeFileSync(
          preload,
          "import os from 'node:os';import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';Object.defineProperty(process,'arch',{value:'x64'});os.availableParallelism=()=>4;const read=fs.readFileSync;fs.readFileSync=(file,...args)=>file==='/proc/meminfo'?'SwapTotal: '+(process.env.SDK_HOST_SWAP==='1'?'1024':'0')+' kB\\n':read.call(fs,file,...args);syncBuiltinESMExports();",
        );
        writeFileSync(
          path.join(workload, "scripts/generate-kysely-types.mts"),
          "export async function ensureKyselyTypes() {}\n",
        );
        writeFileSync(
          path.join(workload, "scripts/lib/process-memory.mts"),
          "export function readProcessMemoryCapacity(){return {capacityBytes:8*1024**3,unresolved:false};}export function readProcessCgroupV2Snapshot(){return [{directory:process.env.SDK_RESOURCE}];}\n",
        );
        writeFileSync(
          path.join(harness, "ci-sdk-run-report.mjs"),
          "export async function readSdkOutputIdentity(){return {digest:'fixture',files:100};}\n",
        );
        writeFileSync(
          path.join(harness, "ci-sdk-phase-measure.mjs"),
          `
import fs from 'node:fs';import path from 'node:path';
export async function measureSdkPhase([phase,,sample]) {
  fs.appendFileSync(process.env.SDK_TRACE,phase+':'+sample+'\\n');
  const output=path.join('.artifacts/ci-sdk-benchmark',sample);fs.mkdirSync(output,{recursive:true});
  const warm=sample.endsWith('-warm');
  fs.writeFileSync(path.join(output,phase+'.json'),JSON.stringify({resourceCaptureComplete:process.env.SDK_GAP!=='1',sdkEmits:warm&&process.env.SDK_REBUILD!=='1'?[]:[100],sdkFreshChecks:warm?1:0}));
  if(process.env.SDK_AFTER_SWAP==='1') fs.writeFileSync(path.join(process.env.SDK_RESOURCE,'memory.swap.current'),'1');
  return 0;
}
`,
        );
        writeFileSync(path.join(workload, ".gitignore"), ".artifacts/\n");
        expect(
          runWorkflowShellScript("git -c core.hooksPath=/dev/null init -q && git add .", {
            cwd: workload,
          }).status,
        ).toBe(0);
        for (const failure of [
          "none",
          "gap",
          "rebuild",
          "cgroup-swap",
          "enabled-swap",
          "after-swap",
          "limited-job",
          "late-job",
        ]) {
          rmSync(path.join(workload, ".artifacts"), { recursive: true, force: true });
          writeFileSync(
            path.join(cgroup, "memory.swap.max"),
            failure === "enabled-swap" ? "max" : "0",
          );
          writeFileSync(path.join(cgroup, "memory.swap.current"), "0");
          const jobDeadline = Date.now() + (failure === "late-job" ? -60_000 : 5 * 60_000);
          writeFileSync(path.join(root, "sdk-root-deadline.txt"), String(jobDeadline));
          const trace = path.join(root, failure);
          const result = runWorkflowShellScript(step.run!, {
            cwd: workload,
            env: {
              GITHUB_WORKSPACE: root,
              RUNNER_TEMP: root,
              SDK_VARIANT: "baseline",
              SDK_TRACE: trace,
              SDK_GAP: failure === "gap" ? "1" : "0",
              SDK_AFTER_SWAP: failure === "after-swap" ? "1" : "0",
              SDK_REBUILD: failure === "rebuild" ? "1" : "0",
              SDK_HOST_SWAP: failure.endsWith("swap") ? "1" : "0",
              SDK_RESOURCE: cgroup,
              NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
            },
          });
          const succeeds = ["none", "cgroup-swap", "limited-job"].includes(failure);
          expect(result.status, result.stderr).toBe(succeeds ? 0 : 1);
          if (failure === "enabled-swap" || failure === "late-job") {
            expect(() => readFileSync(trace)).toThrow();
            if (failure === "enabled-swap") {
              const preflight = JSON.parse(
                readFileSync(path.join(workload, ".artifacts/ci-sdk-root/preflight.json"), "utf8"),
              );
              expect(preflight.initialSwap.hostTotal).toBe(1024);
              expect(preflight.initialSwap.groups[0].max).toBe("max");
            }
            continue;
          }
          for (const endpoint of ["before", "after"]) {
            expect(
              JSON.parse(
                readFileSync(
                  path.join(workload, `.artifacts/ci-sdk-root/cold-prepare-swap-${endpoint}.json`),
                  "utf8",
                ),
              ),
            ).toHaveProperty("hostTotal");
          }
          if (succeeds) {
            const selected = JSON.parse(
              readFileSync(path.join(workload, ".artifacts/ci-sdk-root/selection.json"), "utf8"),
            );
            expect(selected.workDeadline).toBe(jobDeadline);
            expect(selected.jobDeadline).toBe(jobDeadline);
            for (const cohort of ["cold", "warm"]) {
              expect(
                Number(
                  readFileSync(
                    path.join(
                      workload,
                      `.artifacts/ci-sdk-benchmark/root-baseline-${cohort}/deadline.txt`,
                    ),
                    "utf8",
                  ),
                ),
              ).toBe(selected.workDeadline);
            }
          }
          const calls = readFileSync(trace, "utf8").trim().split("\n");
          expect(calls).toEqual(
            ["gap", "after-swap"].includes(failure)
              ? ["prepare:root-baseline-cold"]
              : [
                  "prepare:root-baseline-cold",
                  "validate:root-baseline-cold",
                  "prepare:root-baseline-warm",
                  "validate:root-baseline-warm",
                ],
          );
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});

describe("SDK companion consumers", () => {
  it("validates before one isolated producer and four fresh bounded consumers", () => {
    const producer = workflow.jobs["sdk-producer"];
    const consumer = workflow.jobs["sdk-consumer"];
    expect(workflow.on.workflow_dispatch.inputs.benchmark.options).toContain("sdk-consumers");
    expect(workflow.jobs.validate.if).toContain("inputs.benchmark == 'sdk-consumers'");
    expect(workflow.jobs.measure.if).toContain("inputs.benchmark != 'sdk-consumers'");
    expect(producer.needs).toBe("validate");
    expect(consumer.needs).toBe("sdk-producer");
    expect(consumer.strategy).toEqual({
      "fail-fast": false,
      "max-parallel": 4,
      matrix: { consumer: ["central", "boundary"], cohort: ["absent", "exact"] },
    });
    for (const job of [producer, consumer]) {
      expect(job.if).toContain("inputs.benchmark == 'sdk-consumers'");
      expect(job.if).toContain("github.repository == 'openclaw/openclaw'");
      expect(job["runs-on"]).toBe("ubuntu-24.04");
      expect(job["timeout-minutes"]).toBe(60);
      expect(job.env.FORMAT_CHECK).toBe("false");
      expect(job.env.NARROW_CHECK_PATHS_JSON).toBe("");
      expect(job.env.OPENCLAW_CI_SHARED_SDK).toBeUndefined();
      expect(job.env.OPENCLAW_EXTENSION_BOUNDARY_CONCURRENCY).toBe("16");
      const selection = requiredWorkflowStep(job.steps, "Validate SDK workload selection");
      expect(selection.run).toContain(baseline);
      expect(selection.run).toContain(candidate);
      expect(selection.run).toContain('"$GITHUB_RUN_ATTEMPT" != 1');
    }
    expect(producer.env.SDK_SAMPLE).toBe("sdk-producer-1");
    expect(consumer.env.SDK_SAMPLE).toBe(
      "sdk-consumer-${{ matrix.consumer }}-${{ matrix.cohort }}",
    );
  });

  it("restores only exact consumers and retains native full-scope commands", () => {
    const steps = workflow.jobs["sdk-consumer"].steps;
    const restore = requiredWorkflowStep(steps, "Restore exact consumer SDK archive");
    const publish = requiredWorkflowStep(
      workflow.jobs["sdk-producer"].steps,
      "Publish exact consumer SDK archive",
    );
    expect(restore.if).toBe("env.SDK_COHORT == 'exact' && steps.cache_budget.outcome == 'success'");
    expect(restore.with?.["restore-keys"]).toBeUndefined();
    expect(restore.with?.path).toBe("workload/.artifacts/ci-sdk-declarations/sdk.json.gz");
    expect(publish.if).toBe(
      "env.SDK_CONSUMER == 'producer' && steps.pack.outcome == 'success' && steps.cache_budget.outcome == 'success'",
    );
    for (const transfer of [restore, publish]) {
      expect(transfer["timeout-minutes"]).toBe(
        "${{ fromJSON(steps.cache_budget.outputs.minutes) }}",
      );
    }
    expect(steps.some((step: WorkflowStep) => step.uses?.startsWith("actions/cache/save@"))).toBe(
      false,
    );
    const admission = requiredWorkflowStep(steps, "Require and validate exact consumer archive");
    expect(admission.run).toContain('test "$CACHE_HIT" = true');
    expect(admission.run).toContain('--sdk-phase restore "$SDK_STRIPE" "$SDK_SAMPLE"');
    const native = requiredWorkflowStep(steps, "Measure complete scheduled consumer");
    expect(native.run).toContain("phases=(extensions scripts); stripe=6");
    expect(native.run).toContain("phases=(boundary-compile boundary-canary); stripe=1");
    expect(native.run).toContain("status >= 124");
    expect(requiredWorkflowStep(steps, "Mark SDK workload start").run).toContain(
      "started + 40 * 60_000",
    );
    for (const name of [
      "Stop consumer resource window",
      "Restore SDK runner memory settings",
      "Record effective consumer result",
    ]) {
      expect(requiredWorkflowStep(steps, name).if).toContain("always()");
    }
  });

  it.skipIf(process.platform === "win32")(
    "refuses late transfers and caps admitted transfers at the remaining whole minutes",
    () => {
      const step = requiredWorkflowStep(
        workflow.jobs["sdk-consumer"].steps,
        "Require remaining cache transfer budget",
      );
      const root = mkdtempSync(path.join(tmpdir(), "sdk-transfer-budget-"));
      try {
        const sample = "sdk-consumer-central-exact";
        const output = path.join(root, ".artifacts/ci-sdk-benchmark", sample);
        mkdirSync(output, { recursive: true });
        const clock = path.join(root, "clock.mjs");
        const now = 1_000_000;
        writeFileSync(clock, `Date.now = () => ${now};\n`);
        for (const remaining of [30_000, 125_000]) {
          const resultFile = path.join(root, String(remaining));
          writeFileSync(path.join(output, "deadline.txt"), String(now + remaining));
          const result = runWorkflowShellScript(step.run!, {
            cwd: root,
            env: {
              SDK_SAMPLE: sample,
              GITHUB_OUTPUT: resultFile,
              NODE_OPTIONS: `--import=${pathToFileURL(clock).href}`,
            },
          });
          expect(result.status).toBe(remaining < 60_000 ? 1 : 0);
          const minutes = readWorkflowOutputs(resultFile).minutes;
          if (remaining < 60_000) {
            expect(minutes).toBeUndefined();
          } else {
            expect(Number(minutes)).toBe(2);
          }
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "keeps sibling measurements after diagnostics and stops on recorder failures",
    () => {
      const step = requiredWorkflowStep(
        workflow.jobs["sdk-consumer"].steps,
        "Measure complete scheduled consumer",
      );
      const root = mkdtempSync(path.join(tmpdir(), "sdk-sibling-status-"));
      try {
        writeFileSync(
          path.join(root, "node"),
          '#!/bin/bash\nprintf "%s\\n" "$3" >> "$TRACE"\ncase "$3" in extensions|boundary-compile) exit "$FIRST_EXIT" ;; esac\n',
          { mode: 0o755 },
        );
        for (const consumer of ["central", "boundary"]) {
          for (const status of [0, 1, 2, 124, 125, 137]) {
            const trace = path.join(root, `${consumer}-${status}`);
            const result = runWorkflowShellScript(step.run!, {
              cwd: root,
              env: {
                PATH: `${root}:${process.env.PATH}`,
                TRACE: trace,
                FIRST_EXIT: String(status),
                SDK_CONSUMER: consumer,
                SDK_SAMPLE: "fixture",
                GITHUB_WORKSPACE: root,
              },
            });
            expect(result.status).toBe(status);
            const phases =
              consumer === "central"
                ? ["extensions", "scripts"]
                : ["boundary-compile", "boundary-canary"];
            expect(readFileSync(trace, "utf8").trim().split("\n")).toEqual(
              status >= 124 ? phases.slice(0, 1) : phases,
            );
          }
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "fails the effective result when a boundary phase is missing",
    () => {
      const step = requiredWorkflowStep(
        workflow.jobs["sdk-consumer"].steps,
        "Record effective consumer result",
      );
      const root = mkdtempSync(path.join(tmpdir(), "sdk-consumer-result-"));
      try {
        const sample = "sdk-consumer-boundary-exact";
        const output = path.join(root, ".artifacts/ci-sdk-benchmark", sample);
        mkdirSync(output, { recursive: true });
        writeFileSync(path.join(output, "window-start.txt"), "2026-12-18T00:00:00.000Z\n");
        for (const phase of ["key", "restore", "boundary-compile"]) {
          writeFileSync(
            path.join(output, `${phase}.json`),
            JSON.stringify({ status: 0, captureComplete: true }),
          );
        }
        const result = runWorkflowShellScript(step.run!, {
          cwd: root,
          env: {
            SDK_SAMPLE: sample,
            SDK_CONSUMER: "boundary",
            SDK_COHORT: "exact",
            SDK_STRIPE: "1",
            SDK_VARIANT: "candidate",
            FORMAT_CHECK: "false",
            JOB_STATUS: "success",
            WINDOW_OUTCOME: "success",
            SDK_FRESH: "false",
            SDK_OUTPUT_DIGEST: "a".repeat(64),
            SDK_OUTPUT_FILES: "10",
            GITHUB_OUTPUT: path.join(root, "outputs"),
          },
        });
        expect(result.status).toBe(0);
        expect(readWorkflowOutputs(path.join(root, "outputs")).status).toBe("failure");
        const selection = JSON.parse(readFileSync(path.join(output, "selection.json"), "utf8"));
        expect(selection.phaseOutcomes["boundary-canary"]).toBe("failure");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});

describe("SDK benchmark dispatch", () => {
  it.skipIf(process.platform === "win32")(
    "uses the recorded effective result at the final gate",
    () => {
      const step = requiredWorkflowStep(
        workflow.jobs["sdk-cold"].steps,
        "Fail incomplete SDK workloads",
      );
      expect(step.env?.RESULT_STATUS).toBe("${{ steps.sdk_result.outputs.status }}");
      for (const status of ["success", "failure", "cancelled", ""]) {
        expect(runWorkflowShellScript(step.run!, { env: { RESULT_STATUS: status } }).status).toBe(
          status === "success" ? 0 : 1,
        );
      }
    },
  );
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

  it.skipIf(process.platform === "win32")(
    "rejects unreviewed selections and retried cohorts",
    () => {
      const steps: WorkflowStep[] = workflow.jobs["sdk-cold"].steps;
      const selection = requiredWorkflowStep(steps, "Validate SDK workload selection");
      const scratch = mkdtempSync(path.join(tmpdir(), "sdk-selection-"));
      try {
        for (const [variant, attempt, status, sha] of [
          ["baseline", "1", 0, baseline],
          ["candidate", "1", 0, candidate],
          ["baseline", "2", 1, undefined],
          ["candidate", "2", 1, undefined],
          ["main", "1", 1, undefined],
          ["candidate; exit 0", "1", 1, undefined],
        ] as const) {
          const output = path.join(
            scratch,
            variant === "baseline" ? "base" : String(status) + variant.length,
          );
          rmSync(output, { force: true });
          const result = runWorkflowShellScript(selection.run!, {
            cwd: scratch,
            env: { SDK_VARIANT: variant, GITHUB_OUTPUT: output, GITHUB_RUN_ATTEMPT: attempt },
          });
          expect(result.status).toBe(status);
          expect(readWorkflowOutputs(output)).toEqual(sha ? { sha } : {});
          if (attempt !== "1") {
            expect(result.stderr).toContain("dispatch a new SDK benchmark run");
          }
        }
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    },
  );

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

  it.skipIf(process.platform === "win32")(
    "records continued core failures and cancellation before uploading evidence",
    () => {
      const steps: WorkflowStep[] = workflow.jobs["sdk-cold"].steps;
      const metadata = requiredWorkflowStep(
        steps,
        "Mark SDK workload end and preserve cache outcome",
      );
      const scratch = mkdtempSync(path.join(tmpdir(), "sdk-metadata-status-"));
      const sample = "metadata-status";
      const directory = path.join(scratch, ".artifacts/ci-sdk-benchmark", sample);
      mkdirSync(directory, { recursive: true });
      writeFileSync(path.join(directory, "window-start.txt"), "2026-01-01T00:00:00.000Z\n");
      const proof = {
        WINDOW_OUTCOME: "success",
        SDK_FRESH: "false",
        SDK_OUTPUT_DIGEST: "a".repeat(64),
        SDK_OUTPUT_FILES: "15362",
      };
      try {
        for (const [prerequisite, core, extensions, expected] of [
          ["success", "success", "success", "success"],
          ["success", "failure", "success", "failure"],
          ["failure", "success", "success", "failure"],
          ["cancelled", "failure", "skipped", "cancelled"],
          ["success", "cancelled", "skipped", "cancelled"],
          ["success", "success", "skipped", "failure"],
        ]) {
          const result = runWorkflowShellScript(metadata.run!, {
            cwd: scratch,
            env: {
              ...proof,
              PATH: process.env.PATH,
              SDK_SAMPLE: sample,
              SDK_VARIANT: "candidate",
              SDK_COHORT: "cold",
              SDK_STRIPE: "1",
              CORE_OUTCOME: core,
              EXTENSION_OUTCOME: extensions,
              JOB_STATUS: prerequisite,
            },
          });
          expect(result.status, result.stderr).toBe(0);
          expect(
            JSON.parse(readFileSync(path.join(directory, "selection.json"), "utf8")),
          ).toMatchObject({
            jobStatus: expected,
            prerequisiteJobStatus: prerequisite,
            phaseOutcomes: { core, extensions },
          });
        }
        for (const missing of [
          { WINDOW_OUTCOME: "failure" },
          { SDK_FRESH: "true" },
          { SDK_OUTPUT_DIGEST: "" },
          { SDK_OUTPUT_FILES: "0" },
        ]) {
          const result = runWorkflowShellScript(metadata.run!, {
            cwd: scratch,
            env: {
              PATH: process.env.PATH,
              SDK_SAMPLE: sample,
              ...proof,
              CORE_OUTCOME: "success",
              EXTENSION_OUTCOME: "success",
              JOB_STATUS: "success",
              ...missing,
            },
          });
          expect(result.status, result.stderr).toBe(0);
          expect(
            JSON.parse(readFileSync(path.join(directory, "selection.json"), "utf8")).jobStatus,
          ).toBe("failure");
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
    expect(fail.run).toContain('test "$RESULT_STATUS" = success');
    expect(step("Upload SDK evidence including failed workloads").if).toContain("always()");
  });

  it("pins source and runtime before frozen installs and preserves timing evidence", () => {
    const verify = step("Verify SDK source and toolchain identities");
    expect(verify.run).toContain('test "$(git rev-parse HEAD)" = "$WORKLOAD_SHA"');
    expect(verify.run).toContain('test "$(git -C ../harness rev-parse HEAD)" = "$HARNESS_SHA"');
    expect(verify.run).toContain('test "$(node --version)" = v24.24.0');
    expect(step("Setup Node").with?.["node-version"]).toBe("24.24.0");
    expect(step("Setup SDK pnpm").uses).toBe("./workload/.github/actions/setup-pnpm-store-cache");
    expect(step("Setup SDK pnpm").with).toMatchObject({
      "package-manager-file": "workload/package.json",
      "lockfile-path": "workload/pnpm-lock.yaml",
      "node-version": "24.24.0",
    });
    expect(step("Setup pinned SDK Bun runtime").uses).toBe(
      "./workload/.github/actions/setup-test-bun",
    );
    expect(verify.run).toContain("requirePinnedBun(process.env, { preparedOnly: true })");
    expect(verify.run).not.toContain("cmp ");
    expect(job.env.OPENCLAW_CI_STATIC_EVIDENCE).toBe("1");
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
