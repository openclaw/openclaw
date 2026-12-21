import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { validateWorkloadDefinition } from "../../scripts/lib/node-cache-workload-inputs.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import {
  evaluateWorkflow,
  evaluateWorkflowRunner,
  runWorkflowCommand,
} from "./ci-workflow.test-support.js";

const WORKFLOW = ".github/workflows/openclaw-performance.yml";
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const posixIt = it.skipIf(process.platform === "win32");

type WorkflowStep = {
  name?: string;
  id?: string;
  if?: string;
  run?: string;
  env?: Record<string, string>;
  uses?: string;
  with?: Record<string, string>;
  "continue-on-error"?: boolean | string;
  "timeout-minutes"?: number;
};

type WorkflowJob = {
  name?: string;
  concurrency?: { group: string; "cancel-in-progress": boolean; queue: string };
  env?: Record<string, string>;
  if?: string;
  needs?: string | string[];
  outputs?: Record<string, string>;
  permissions?: Record<string, string>;
  "runs-on"?: string;
  "timeout-minutes"?: number | string;
  steps?: WorkflowStep[];
  strategy?: {
    matrix?: {
      include?: Array<Record<string, string>>;
    };
  };
};

type Workflow = {
  env?: Record<string, string>;
  jobs?: Record<string, WorkflowJob>;
  on?: {
    workflow_dispatch?: {
      inputs?: Record<
        string,
        {
          default?: boolean | string;
          options?: string[];
          required?: boolean;
          type?: string;
        }
      >;
    };
  };
};

function readWorkflow(): Workflow {
  return parse(readFileSync(WORKFLOW, "utf8")) as Workflow;
}

function findStep(name: string, job = "qa_lab"): WorkflowStep {
  const steps = readWorkflow().jobs?.[job]?.steps ?? [];
  const step = steps.find((candidate) => candidate.name === name);
  expect(step).toBeDefined();
  return step as WorkflowStep;
}

function runCandidateTrustClassification({
  candidateSha,
  eventName,
  ref,
  workflowSha,
}: {
  candidateSha: string;
  eventName: "schedule" | "workflow_dispatch";
  ref: string;
  workflowSha: string;
}) {
  const step = findStep("Classify performance candidate trust", "resolve_target");
  const root = tempDirs.make("openclaw-performance-candidate-trust-");
  const output = join(root, "output");
  const result = runWorkflowCommand("bash", ["-c", step.run ?? ""], {
    env: {
      ...process.env,
      CANDIDATE_SHA: candidateSha,
      DEFAULT_BRANCH: "main",
      GITHUB_EVENT_NAME: eventName,
      GITHUB_OUTPUT: output,
      GITHUB_REF: ref,
      WORKFLOW_SHA: workflowSha,
    },
  });
  const outputs = Object.fromEntries(
    existsSync(output)
      ? readFileSync(output, "utf8")
          .trim()
          .split("\n")
          .map((line) => {
            const separator = line.indexOf("=");
            return [line.slice(0, separator), line.slice(separator + 1)];
          })
      : [],
  );
  return { outputs, result };
}

describe("OpenClaw performance workflow", () => {
  it("routes memory-cap dispatches to the delegated mock Gateway benchmark", () => {
    const job = "gateway_concurrency";
    const workflow = readWorkflow();
    expect(workflow.jobs?.[job]?.if).toContain("inputs.lane == 'gateway-memory-caps'");
    expect(workflow.jobs?.qa_lab?.if).toContain("inputs.lane == 'runtime'");
    expect(findStep("Set up Gateway concurrency environment", job).with?.["semantic-checks"]).toBe(
      "${{ inputs.lane == 'gateway-memory-caps' }}",
    );
    const caps = findStep("Run Gateway under 2 and 4 GiB caps", job);
    expect(caps.if).toBe("${{ inputs.lane == 'gateway-memory-caps' }}");
    expect(caps.run).toContain("for cap in 2 4");
    expect(caps.run).toContain("--property='Delegate=cpu memory'");
    expect(caps.run).toContain('--gateway-memory-gib "$cap"');
    expect(caps.run).not.toContain("--provider");
    expect(findStep("Run live Gateway concurrency", job).if).toContain(
      "inputs.lane == 'gateway-concurrency'",
    );
  });

  posixIt("admits only the mock lane for Gateway cold-turn calibration", () => {
    const root = tempDirs.make("openclaw-qa_lab-calibration-");
    const mode = "gateway-cold-turn-calibration";
    const workflow = readWorkflow();
    const run = findStep("Run QA Lab performance");
    const decide = (findStep("Decide lane").run ?? "")
      .replaceAll("${{ github.event_name }}", "workflow_dispatch")
      .replaceAll("${{ inputs.deep_profile || 'false' }}", "true")
      .replaceAll("${{ inputs.live_openai_candidate || 'false' }}", "true");

    for (const entry of workflow.jobs?.qa_lab?.strategy?.matrix?.include ?? []) {
      const lane = expectDefined(entry.lane, "QA Lab lane");
      const output = join(root, lane);
      const result = runWorkflowCommand("bash", ["-c", decide], {
        env: {
          ...process.env,
          GITHUB_OUTPUT: output,
          LANE_ID: lane,
          PERFORMANCE_LANE: mode,
        },
      });
      expect(result.status, result.stderr).toBe(0);
      expect(readFileSync(output, "utf8").trim()).toBe(`run=${lane === "mock-provider"}`);
    }

    const context = {
      eventName: "workflow_dispatch",
      inputs: {
        lane: mode,
        dispatch_id: "full-release-validation-calibration",
        publish_reports: true,
      },
      releaseRunnerGroup: "release-only",
    } as const;
    for (const name of ["resolve_target", "qa_lab"]) {
      expect(evaluateWorkflowRunner(workflow.jobs?.[name]?.["runs-on"], context)).toBe(
        "ubuntu-24.04",
      );
    }
    for (const name of ["publish", "source_performance", "seal_release_child_evidence"]) {
      expect(evaluateWorkflow(workflow.jobs?.[name]?.if, context)).toBe(false);
    }
    expect(run.run).toContain("lane=gateway-cold-turn-calibration");
    expect(run.run).toContain('--lane "$lane"');
  });

  it("keeps Vitest pair benchmarking opt-in and exact-head bound", () => {
    const workflow = readWorkflow();
    const inputs = workflow.on?.workflow_dispatch?.inputs;
    const benchmark = workflow.jobs?.vitest_pair;
    const validation = findStep("Validate Vitest pair request", "vitest_pair");
    const helper = findStep("Checkout Vitest pair helper", "vitest_pair");
    const candidate = findStep("Checkout Vitest pair candidate", "vitest_pair");
    const baseline = findStep("Checkout Vitest pair baseline", "vitest_pair");
    const run = findStep("Run Vitest pair benchmark", "vitest_pair");
    const finalize = findStep("Finalize Vitest pair artifact", "vitest_pair");
    const upload = findStep("Upload Vitest pair artifact", "vitest_pair");

    expect(inputs?.lane).toMatchObject({
      default: "runtime",
      required: false,
      type: "choice",
      options: [
        "runtime",
        "mock-provider",
        "mock-deep-profile",
        "live-openai-candidate",
        "source",
        "vitest-pair",
        "ui-worker-pilot",
        "node-cache-diagnostics",
        "node-cache-workload-qualification",
        "node-cache-qualified-measurement",
        "gateway-concurrency",
        "gateway-memory-caps",
        "gateway-cold-turn-calibration",
      ],
    });
    expect(inputs?.baseline_ref).toMatchObject({
      default: "",
      required: false,
      type: "string",
    });
    expect(benchmark?.if).toBe(
      "${{ github.event_name == 'workflow_dispatch' && inputs.lane == 'vitest-pair' }}",
    );
    expect(evaluateWorkflowRunner(benchmark?.["runs-on"])).toBe("ubuntu-24.04");
    expect(benchmark?.["timeout-minutes"]).toBe(180);
    expect(benchmark?.permissions).toEqual({ contents: "read" });
    expect(JSON.stringify(benchmark)).not.toContain("secrets.");
    expect(JSON.stringify(benchmark)).not.toContain("cache-mode");
    expect(validation.run).toContain('[[ "$RUN_ATTEMPT" == "1" ]]');
    expect(validation.run).toContain('[[ "$BASELINE_REF" =~ ^[0-9a-f]{40}$ ]]');
    expect(validation.run).toContain('[[ "$TARGET_REF" =~ ^[0-9a-f]{40}$ ]]');
    expect(validation.run).toContain('[[ "$TARGET_REF" == "$WORKFLOW_SHA" ]]');
    for (const checkout of [helper, candidate, baseline]) {
      expect(checkout.with?.["persist-credentials"]).toBe(false);
      expect(checkout.with?.["fetch-depth"]).toBe(1);
    }
    expect(helper.with?.ref).toBe("${{ github.workflow_sha }}");
    expect(candidate.with?.ref).toBe("${{ github.workflow_sha }}");
    expect(baseline.with?.ref).toBe("${{ inputs.baseline_ref }}");
    expect(run.run).toContain("extensions/qa-lab/src/performance-cli.mts");
    expect(run.run).toContain("--baseline-sha");
    expect(run.run).toContain("--candidate-sha");
    expect(run.run).toContain('--scratch "$VITEST_PAIR_ROOT/scratch"');
    expect(finalize.if).toBe("${{ always() }}");
    expect(upload.if).toBe("${{ always() }}");
    expect(upload.with?.name).toBe("vitest-pair-${{ github.run_id }}-${{ github.run_attempt }}");
    expect(upload.with?.name).not.toContain("inputs.");
    expect(upload.with?.["if-no-files-found"]).toBe("error");
    expect(upload.with?.["retention-days"]).toBe(30);
  });

  it("isolates native cache diagnostics from live, publishing, and release jobs", () => {
    const workflow = readWorkflow();
    const context = {
      eventName: "workflow_dispatch",
      inputs: {
        lane: "node-cache-diagnostics",
        dispatch_id: "full-release-validation-cache-diagnostics",
        publish_reports: true,
        live_openai_candidate: true,
        deep_profile: true,
      },
      releaseRunnerGroup: "release-only",
    } as const;
    for (const [name, job] of Object.entries(workflow.jobs ?? {})) {
      expect(evaluateWorkflow(job.if, context), name).toBe(name === "node_cache_diagnostics");
    }
    const job = workflow.jobs?.node_cache_diagnostics;
    expect(job?.needs).toBeUndefined();
    expect(job?.env).toBeUndefined();
    expect(evaluateWorkflowRunner(job?.["runs-on"], context)).toBe("ubuntu-24.04");
    expect(job?.["timeout-minutes"]).toBe(5);
    expect(job?.permissions).toEqual({ contents: "read" });
    expect(JSON.stringify(job)).not.toMatch(/secrets\.|pnpm|npm install|cache\/restore/u);
    const checkout = findStep("Checkout diagnostic helper", "node_cache_diagnostics");
    expect(checkout.with).toMatchObject({
      ref: "${{ github.workflow_sha }}",
      "fetch-depth": 1,
      "persist-credentials": false,
    });
    const setup = findStep("Set up diagnostic Node", "node_cache_diagnostics");
    expect(setup.with).toEqual({
      "node-version": "24.22.1",
      "check-latest": false,
      "package-manager-cache": false,
    });
    const run = findStep("Qualify native Node cache diagnostics", "node_cache_diagnostics");
    expect(run.env).toEqual({
      NODE_CACHE_DIAGNOSTIC_OUTPUT: "${{ runner.temp }}/node-cache-diagnostics",
      TARGET_REF: "${{ inputs.target_ref }}",
      WORKFLOW_SHA: "${{ github.workflow_sha }}",
    });
    expect(run.run).toContain('"$TARGET_REF" != "$WORKFLOW_SHA"');
    expect(run.run).toContain('"$(git rev-parse HEAD)" != "$WORKFLOW_SHA"');
    expect(run.run).toContain("--lane node-cache-diagnostics");
    const finalize = findStep("Finalize diagnostic artifact", "node_cache_diagnostics");
    const upload = findStep("Upload diagnostic artifact", "node_cache_diagnostics");
    expect(finalize.env?.NODE_CACHE_DIAGNOSTIC_OUTPUT).toBe(
      "${{ runner.temp }}/node-cache-diagnostics",
    );
    expect(finalize.if).toBe("${{ always() }}");
    expect(upload.if).toBe("${{ always() }}");
    expect(upload.with?.name).toBe(
      "node-cache-diagnostics-${{ github.run_id }}-${{ github.run_attempt }}",
    );
    expect(upload.with?.["if-no-files-found"]).toBe("error");
    expect(upload.with?.path).toBe("${{ runner.temp }}/node-cache-diagnostics");
    expect(upload.with?.["retention-days"]).toBe(30);
  });

  it.each(["node-cache-workload-qualification", "node-cache-qualified-measurement"])(
    "isolates %s from live, publishing, and release jobs",
    (mode) => {
      const workflow = readWorkflow();
      const context = {
        eventName: "workflow_dispatch",
        inputs: {
          lane: mode,
          profile: "release",
          dispatch_id: "full-release-validation-workload-controls",
          publish_reports: true,
          live_openai_candidate: true,
          deep_profile: true,
        },
      } as const;
      for (const [name, job] of Object.entries(workflow.jobs ?? {})) {
        expect(evaluateWorkflow(job.if, context), name).toBe(name === "node_cache_workload");
      }
      const job = workflow.jobs?.node_cache_workload;
      expect(JSON.stringify(job?.env)).not.toMatch(/\brunner(?:\.|\[)/u);
      expect(evaluateWorkflow(job?.if, { eventName: "schedule" })).toBe(false);
      expect(job?.needs).toBeUndefined();
      expect(job?.permissions).toEqual({ contents: "read" });
      expect(job?.["runs-on"]).toBe("ubuntu-24.04");
      expect(evaluateWorkflow(job?.["timeout-minutes"], context)).toBe(
        mode === "node-cache-qualified-measurement" ? 240 : 75,
      );
      expect(JSON.stringify(job)).not.toMatch(/secrets\.|cache\/restore/u);
      for (const [name, minutes] of [
        ["Validate workload control request", 1],
        ["Checkout workload control harness", 5],
        ["Checkout fixed Node cache workload", 5],
        ["Set up workload control Node", 5],
        ["Record and verify workload control runtime", 2],
        ["Set up fixed workload pnpm", 5],
      ] as const) {
        expect(findStep(name, "node_cache_workload")["timeout-minutes"]).toBe(minutes);
      }
      for (const [name, ref] of [
        ["Checkout workload control harness", "${{ github.sha }}"],
        ["Checkout fixed Node cache workload", "8cfbac51a27a1195176a3564f6d7cfd7d6994c85"],
      ] as const) {
        expect(findStep(name, "node_cache_workload").with).toMatchObject({
          ref,
          "fetch-depth": 1,
          "persist-credentials": false,
        });
      }
      expect(findStep("Set up workload control Node", "node_cache_workload").with).toEqual({
        "node-version": "24.22.1",
        "check-latest": false,
        "package-manager-cache": false,
      });
      expect(
        findStep("Set up fixed workload pnpm", "node_cache_workload").with?.["cache-mode"],
      ).toBe("off");
      const run = findStep("Qualify prepared workload Node cache controls", "node_cache_workload");
      expect(run.run).toContain("--lane node-cache-workload-qualification");
      expect(run.run).toContain('--harness-sha "$NODE_CACHE_HARNESS_SHA"');
      expect(run.run).toContain('--timeout-ms "$timeout_ms" --run-attempt "$GITHUB_RUN_ATTEMPT"');
      const upload = findStep("Upload workload control artifact", "node_cache_workload");
      expect(upload.if).toBe("${{ always() }}");
      expect(upload.with?.path).toBe("${{ runner.temp }}/node-cache-workload-results");
    },
  );

  it("measures only successful controls before either artifact is finalized", () => {
    const steps = readWorkflow().jobs?.node_cache_workload?.steps ?? [];
    const measure = findStep("Measure qualified workload Node cache pairs", "node_cache_workload");
    const context = { inputs: { lane: "node-cache-qualified-measurement" } };
    expect(evaluateWorkflow(measure.if, context)).toBe(true);
    expect(evaluateWorkflow(measure.if, { ...context, failed: true })).toBe(false);
    expect(evaluateWorkflow(measure.if, { ...context, cancelled: true })).toBe(false);
    expect(
      evaluateWorkflow(measure.if, { inputs: { lane: "node-cache-workload-qualification" } }),
    ).toBe(false);
    const index = (name: string) => steps.findIndex((step) => step.name === name);
    expect(index("Qualify prepared workload Node cache controls")).toBeLessThan(
      index("Measure qualified workload Node cache pairs"),
    );
    for (const kind of ["control", "measurement"]) {
      const finalize = findStep(`Finalize workload ${kind} artifact`, "node_cache_workload");
      const upload = findStep(`Upload workload ${kind} artifact`, "node_cache_workload");
      expect(index("Measure qualified workload Node cache pairs")).toBeLessThan(
        index(`Finalize workload ${kind} artifact`),
      );
      expect(evaluateWorkflow(finalize.if, { ...context, failed: true })).toBe(true);
      expect(evaluateWorkflow(upload.if, { ...context, failed: true })).toBe(true);
      expect(evaluateWorkflow(upload.if, { ...context, cancelled: true })).toBe(true);
    }
    const upload = findStep("Upload workload measurement artifact", "node_cache_workload");
    expect(upload.with).toMatchObject({
      name: "node-cache-measurement-${{ github.run_id }}-${{ github.run_attempt }}",
      path: "${{ runner.temp }}/node-cache-measurement-results",
      "if-no-files-found": "error",
      "include-hidden-files": true,
    });
    expect(
      evaluateWorkflow(upload.if, { inputs: { lane: "node-cache-workload-qualification" } }),
    ).toBe(false);
  });

  posixIt(
    "anchors preparation and work ceilings before checkout without creating measurement paths",
    () => {
      const root = tempDirs.make("node-cache-clock-");
      const githubEnv = join(root, "github-env");
      const validation = findStep("Validate workload control request", "node_cache_workload");
      const result = runWorkflowCommand(
        "bash",
        ["-c", `date() { printf '1000\n'; }\n${validation.run}`],
        {
          env: {
            ...process.env,
            GITHUB_RUN_ATTEMPT: "1",
            NODE_CACHE_HARNESS_SHA: "a".repeat(40),
            NODE_CACHE_LANE: "node-cache-qualified-measurement",
            TARGET_REF: "",
            GITHUB_ENV: githubEnv,
            RUNNER_TEMP: root,
          },
        },
      );
      expect(result.status, result.stderr).toBe(0);
      const clock = JSON.parse(
        readFileSync(join(root, "node-cache-preparation/workflow-clock.json"), "utf8"),
      );
      expect(clock).toEqual({
        anchor: "first-owned-step",
        startedAtEpochSeconds: 1000,
        preparationDeadlineEpochSeconds: 3400,
        workDeadlineEpochSeconds: 14800,
      });
      const env = Object.fromEntries(
        readFileSync(githubEnv, "utf8")
          .trim()
          .split("\n")
          .map((line) => line.split("=")),
      );
      expect(env.NODE_CACHE_PREPARATION_DEADLINE).toBe("3400");
      expect(env.NODE_CACHE_WORK_DEADLINE).toBe("14800");
      expect(env.NODE_CACHE_MEASUREMENT_OUTPUT).toBe(join(root, "node-cache-measurement-results"));
      expect(env.NODE_CACHE_MEASUREMENT_SCRATCH).toBe(join(root, "node-cache-measurement-scratch"));
      expect(existsSync(env.NODE_CACHE_MEASUREMENT_OUTPUT)).toBe(false);
      expect(existsSync(env.NODE_CACHE_MEASUREMENT_SCRATCH)).toBe(false);
    },
  );

  posixIt.each([
    [
      "Qualify prepared workload Node cache controls",
      "node-cache-workload-qualification",
      1000,
      1800000,
    ],
    [
      "Qualify prepared workload Node cache controls",
      "node-cache-qualified-measurement",
      2200,
      1199000,
    ],
    [
      "Measure qualified workload Node cache pairs",
      "node-cache-qualified-measurement",
      13000,
      9000000,
    ],
    [
      "Measure qualified workload Node cache pairs",
      "node-cache-qualified-measurement",
      2200,
      1199000,
    ],
  ] as const)(
    "caps %s for %s at the remaining work budget (%s)",
    (name, mode, deadline, expectedTimeout) => {
      const root = tempDirs.make("node-cache-phase-");
      const capture = join(root, "argv");
      const step = findStep(name, "node_cache_workload");
      const result = runWorkflowCommand(
        "bash",
        [
          "-c",
          `date() { printf '1000\n'; }\nnode() { printf '%s\n' "$@" > "$CAPTURE"; }\n${step.run}`,
        ],
        {
          env: {
            ...process.env,
            NODE_CACHE_LANE: mode,
            NODE_CACHE_WORK_DEADLINE: String(deadline),
            NODE_CACHE_HARNESS: join(root, "harness"),
            NODE_CACHE_WORKLOAD: join(root, "workload"),
            NODE_CACHE_HARNESS_SHA: "a".repeat(40),
            NODE_CACHE_PNPM: join(root, "pnpm"),
            NODE_CACHE_OUTPUT: join(root, "controls"),
            NODE_CACHE_SCRATCH: join(root, "control-scratch"),
            NODE_CACHE_MEASUREMENT_OUTPUT: join(root, "measurements"),
            NODE_CACHE_MEASUREMENT_SCRATCH: join(root, "measurement-scratch"),
            GITHUB_RUN_ATTEMPT: "1",
            CAPTURE: capture,
          },
        },
      );
      expect(result.status, result.stderr).toBe(0);
      const argv = readFileSync(capture, "utf8").trim().split("\n");
      expect(argv[0]).toBe(join(root, "harness/extensions/qa-lab/src/performance-cli.mts"));
      expect(argv[1]).toBe("--lane");
      expect(argv[3]).toBe("--");
      const nativeArgs = argv.slice(4);
      const args = {
        "--lane": argv[2],
        ...Object.fromEntries(
          Array.from({ length: nativeArgs.length / 2 }, (_, i) => [
            nativeArgs[i * 2],
            nativeArgs[1 + i * 2],
          ]),
        ),
      };
      expect(args).toMatchObject({
        "--definition": join(root, "harness/scripts/node-cache-workload-definition.json"),
        "--workload": join(root, "workload"),
        "--harness-sha": "a".repeat(40),
        "--pnpm-bin": join(root, "pnpm"),
        "--timeout-ms": String(expectedTimeout),
        "--run-attempt": "1",
      });
      if (name.startsWith("Measure")) {
        expect(args).toMatchObject({
          "--lane": "node-cache-qualified-measurement",
          "--qualification": join(root, "controls"),
          "--output": join(root, "measurements"),
          "--scratch": join(root, "measurement-scratch"),
        });
        expect(args).not.toHaveProperty("--seed");
        expect(args).not.toHaveProperty("--manifest");
      } else {
        expect(args).toMatchObject({
          "--lane": "node-cache-workload-qualification",
          "--output": join(root, "controls"),
          "--scratch": join(root, "control-scratch"),
        });
      }
    },
  );

  posixIt.each([
    "Prepare fixed workload dependencies and generated types",
    "Qualify prepared workload Node cache controls",
    "Measure qualified workload Node cache pairs",
  ])("rejects exhausted %s before starting a command", (name) => {
    const step = findStep(name, "node_cache_workload");
    const result = runWorkflowCommand(
      "bash",
      [
        "-c",
        `date() { printf '1000\n'; }\nnode() { echo unexpected-command; }\ngit() { echo unexpected-command; }\n${step.run}`,
      ],
      {
        env: {
          ...process.env,
          NODE_CACHE_LANE: "node-cache-qualified-measurement",
          NODE_CACHE_WORK_DEADLINE: "1000",
          NODE_CACHE_PREPARATION_DEADLINE: "1000",
        },
      },
    );
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("budget exhausted");
    expect(result.stdout).not.toContain("unexpected-command");
  });

  posixIt.each([
    [0, 1000, 0],
    [7, 1000, 7],
    [0, 1600, 1],
  ] as const)(
    "bounds installer and Kysely together with exit %s and finish time %s",
    (installExit, finishedAt, expectedExit) => {
      const root = tempDirs.make("node-cache-preparation-");
      const clock = join(root, "clock");
      writeFileSync(clock, "1000\n");
      const bin = join(root, "bin");
      const workload = join(root, "workload");
      const corepack = join(root, "corepack");
      const native = join(corepack, "v1/pnpm/12.15.0/node_modules/@pnpm/exe.linux-x64");
      mkdirSync(bin);
      mkdirSync(native, { recursive: true });
      mkdirSync(join(workload, ".github/actions/setup-node-env"), { recursive: true });
      const executable = (file: string, body: string) => {
        writeFileSync(file, `#!/bin/sh\n${body}\n`);
        chmodSync(file, 0o755);
      };
      executable(join(native, "pnpm"), "exit 99");
      executable(
        join(bin, "git"),
        `case "$2" in *workload) echo 8cfbac51a27a1195176a3564f6d7cfd7d6994c85;; *) echo ${"a".repeat(40)};; esac`,
      );
      executable(
        join(bin, "node"),
        `test -f '${root}/timeout-active' || exit 43\nprintf 'kysely\n' >> '${root}/events'`,
      );
      executable(
        join(bin, "timeout"),
        `printf '%s\n' "$1" "$2" "$3" > '${root}/timeout-args'\nshift 3\ntouch '${root}/timeout-active'\n"$@"\nstatus=$?\nprintf '${finishedAt}\n' > '${clock}'\nrm '${root}/timeout-active'\nexit "$status"`,
      );
      writeFileSync(
        join(workload, ".github/actions/setup-node-env/install-dependencies.sh"),
        `printf 'install\n' >> '${root}/events'\nexit ${installExit}\n`,
      );
      const step = findStep(
        "Prepare fixed workload dependencies and generated types",
        "node_cache_workload",
      );
      const result = runWorkflowCommand("bash", ["-c", `date() { cat '${clock}'; }\n${step.run}`], {
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          COREPACK_HOME: corepack,
          NODE_CACHE_LANE: "node-cache-qualified-measurement",
          NODE_CACHE_PREPARATION_DEADLINE: "1600",
          NODE_CACHE_WORK_DEADLINE: "14800",
          NODE_CACHE_HARNESS: join(root, "harness"),
          NODE_CACHE_HARNESS_SHA: "a".repeat(40),
          NODE_CACHE_WORKLOAD: workload,
          NODE_CACHE_PREPARATION: join(root, "preparation"),
          PNPM_CONFIG_STORE_DIR: join(root, "store"),
          PNPM_CONFIG_CACHE_DIR: join(root, "cache"),
          GITHUB_ENV: join(root, "github-env"),
        },
      });
      expect(result.status, result.stderr).toBe(expectedExit);
      expect(existsSync(join(root, "github-env"))).toBe(expectedExit === 0);
      expect(readFileSync(join(root, "timeout-args"), "utf8")).toBe(
        "--signal=TERM\n--kill-after=30s\n570s\n",
      );
      expect(readFileSync(join(root, "events"), "utf8")).toBe(
        installExit === 0 ? "install\nkysely\n" : "install\n",
      );
    },
  );

  posixIt.each([true, false])(
    "preserves measurement terminal evidence when present=%s",
    (present) => {
      const root = tempDirs.make("node-cache-measurement-finalize-");
      const output = join(root, "measurements");
      mkdirSync(output);
      const terminal = '{"status":"failure","error":"original measurement failure"}\n';
      if (present) {
        writeFileSync(join(output, "terminal-manifest.json"), terminal);
      }
      const finalize = findStep("Finalize workload measurement artifact", "node_cache_workload");
      const result = runWorkflowCommand("bash", ["-c", finalize.run ?? ""], {
        env: { ...process.env, NODE_CACHE_MEASUREMENT_OUTPUT: output, JOB_STATUS: "failure" },
      });
      expect(result.status, result.stderr).toBe(0);
      const retained = readFileSync(join(output, "terminal-manifest.json"), "utf8");
      if (present) {
        expect(retained).toBe(terminal);
      } else {
        expect(JSON.parse(retained)).toEqual({
          version: 1,
          status: "failure",
          phase: "workflow",
          jobStatus: "failure",
        });
      }
    },
  );

  it("keeps the fixed workload definition public and independently pinned", () => {
    const raw = JSON.parse(readFileSync("scripts/node-cache-workload-definition.json", "utf8"));
    expect(raw).toEqual(validateWorkloadDefinition(raw));
    expect(raw.workloadSha).toBe("8cfbac51a27a1195176a3564f6d7cfd7d6994c85");
    expect(raw.workloadTree).toBe("d2ac3496b32ec041292ec25b188b670e6f0cf460");
    expect(raw.expected).toHaveLength(20);
    expect(raw.sourceIdentities).toHaveLength(5);
    expect(raw).not.toHaveProperty("oracleProvenance");
  });

  posixIt.each(["2", "1"])(
    "rejects an invalid workload request before setup (attempt %s)",
    (attempt) => {
      const validation = findStep("Validate workload control request", "node_cache_workload");
      const root = tempDirs.make("node-cache-request-");
      const githubEnv = join(root, "github-env");
      const result = runWorkflowCommand("bash", ["-c", validation.run ?? ""], {
        env: {
          ...process.env,
          GITHUB_RUN_ATTEMPT: attempt,
          NODE_CACHE_HARNESS_SHA: "a".repeat(40),
          TARGET_REF: "b".repeat(40),
          GITHUB_ENV: githubEnv,
          RUNNER_TEMP: root,
        },
      });
      expect(result.status).toBe(1);
      expect(result.stdout).toContain(attempt === "2" ? "fresh run" : "target_ref");
      expect(existsSync(githubEnv)).toBe(false);
    },
  );

  posixIt(
    "retains the observed runtime fingerprint before rejecting a fixed-runtime mismatch",
    () => {
      const root = tempDirs.make("node-cache-runtime-");
      mkdirSync(join(root, "scripts"));
      writeFileSync(
        join(root, "scripts/node-cache-workload-definition.json"),
        JSON.stringify({ runtime: { node: "v0.0.0" } }),
      );
      const prep = join(root, "preparation");
      const record = findStep("Record and verify workload control runtime", "node_cache_workload");
      const result = runWorkflowCommand("bash", ["-c", record.run ?? ""], {
        env: { ...process.env, NODE_CACHE_HARNESS: root, NODE_CACHE_PREPARATION: prep },
      });
      expect(result.status).toBe(1);
      const actual = JSON.parse(readFileSync(join(prep, "runtime.json"), "utf8"));
      expect(actual).toMatchObject({
        node: expect.stringMatching(/^v\d+/u),
        v8: expect.any(String),
        platform: expect.any(String),
        architecture: expect.any(String),
        executableSha256: expect.stringMatching(/^[0-9a-f]{64}$/u),
      });
      const log = readFileSync(join(prep, "runtime.log"), "utf8");
      expect(log).toContain(JSON.stringify(actual));
      expect(log).toContain("Hosted Node runtime differs from the fixed workload definition");
    },
  );

  posixIt.each([true, false])("preserves workload terminal evidence when present=%s", (present) => {
    const root = tempDirs.make("node-cache-workflow-finalize-");
    const output = join(root, "results");
    const prep = join(root, "preparation");
    mkdirSync(output);
    mkdirSync(prep);
    const terminal = '{"status":"failure","error":"original control failure"}\n';
    if (present) {
      writeFileSync(join(output, "terminal-manifest.json"), terminal);
    }
    writeFileSync(join(prep, "install.log"), "preparation evidence\n");
    writeFileSync(join(prep, "runtime.json"), '{"node":"observed-runtime"}\n');
    const finalize = findStep("Finalize workload control artifact", "node_cache_workload");
    expect(finalize.if).toBe("${{ always() }}");
    expect(finalize.env).toMatchObject({
      NODE_CACHE_PREPARATION: "${{ runner.temp }}/node-cache-preparation",
      NODE_CACHE_OUTPUT: "${{ runner.temp }}/node-cache-workload-results",
    });
    const result = runWorkflowCommand("bash", ["-c", finalize.run ?? ""], {
      env: {
        ...process.env,
        NODE_CACHE_OUTPUT: output,
        NODE_CACHE_PREPARATION: prep,
        JOB_STATUS: "failure",
      },
    });
    expect(result.status, result.stderr).toBe(0);
    const retained = readFileSync(join(output, "terminal-manifest.json"), "utf8");
    if (present) {
      expect(retained).toBe(terminal);
    } else {
      expect(JSON.parse(retained)).toMatchObject({
        status: "failure",
        phase: "workflow",
        jobStatus: "failure",
      });
    }
    expect(readFileSync(join(output, "preparation.log"), "utf8")).toBe("preparation evidence\n");
    expect(readFileSync(join(output, "runtime.json"), "utf8")).toBe(
      '{"node":"observed-runtime"}\n',
    );
  });

  posixIt("refuses a mismatched diagnostic target before running Node", () => {
    const root = tempDirs.make("node-cache-diagnostic-target-");
    const marker = join(root, "node-ran");
    writeFileSync(join(root, "node"), `#!/bin/sh\ntouch '${marker}'\n`);
    chmodSync(join(root, "node"), 0o755);
    const run = findStep("Qualify native Node cache diagnostics", "node_cache_diagnostics");
    const result = runWorkflowCommand("bash", ["-c", run.run ?? ""], {
      env: {
        ...process.env,
        PATH: `${root}:${process.env.PATH}`,
        TARGET_REF: "a".repeat(40),
        WORKFLOW_SHA: "b".repeat(40),
      },
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("requires the exact workflow checkout and target_ref");
    expect(existsSync(marker)).toBe(false);
  });

  posixIt("retains a terminal manifest when slash-containing refs fail validation", () => {
    const validation = findStep("Validate Vitest pair request", "vitest_pair");
    const root = tempDirs.make("vitest-pair-invalid-ref-");
    const output = join(root, "results");
    mkdirSync(output);
    const target = "a".repeat(40);
    const result = runWorkflowCommand("bash", ["-c", validation.run ?? ""], {
      env: {
        ...process.env,
        BASELINE_REF: "refs/heads/main",
        RUN_ATTEMPT: "1",
        TARGET_REF: target,
        VITEST_PAIR_OUTPUT: output,
        WORKFLOW_SHA: target,
      },
    });

    expect(result.status).toBe(1);
    expect(JSON.parse(readFileSync(join(output, "terminal-manifest.json"), "utf8"))).toMatchObject({
      status: "failure",
      phase: "input-validation",
      error: "baseline_ref must be an exact lowercase 40-character SHA",
    });
  });

  it("fully isolates Vitest pair mode from QA Lab and publication", () => {
    const jobs = readWorkflow().jobs;
    const guard = jobs?.vitest_pair_guard;
    const verify = findStep("Verify isolated Vitest pair result", "vitest_pair_guard");

    expect(jobs?.resolve_target?.if).toContain("inputs.lane != 'vitest-pair'");
    for (const name of [
      "qa_lab",
      "source_performance",
      "publish",
      "artifact_only_guard",
    ] as const) {
      expect(jobs?.[name]?.if).toContain("inputs.lane == 'runtime'");
    }
    expect(guard?.needs).toEqual([
      "resolve_target",
      "qa_lab",
      "source_performance",
      "publish",
      "artifact_only_guard",
      "vitest_pair",
    ]);
    expect(guard?.permissions).toEqual({ contents: "read" });
    expect(verify.run).toContain('"$result" != "skipped"');
    expect(verify.run).toContain('"$VITEST_PAIR_RESULT" != "success"');
  });

  it("keeps arbitrary performance candidates secretless and cacheless", () => {
    const workflow = readWorkflow();
    const trust = findStep("Classify performance candidate trust", "resolve_target");
    const decideLane = findStep("Decide lane");
    const qa_labHarness = findStep("Prepare trusted QA harness");
    const qa_labStage = findStep("Stage trusted setup action graph");
    const qa_labSetup = findStep("Set up Node environment");
    const sourceSetup = findStep("Set up source performance environment", "source_performance");
    const publisherHarness = findStep("Checkout performance publisher helper", "publish");

    expect(workflow.jobs?.resolve_target?.outputs).toMatchObject({
      secret_eligible: "${{ steps.candidate_trust.outputs.secret_eligible }}",
      cache_write_allowed: "${{ steps.candidate_trust.outputs.cache_write_allowed }}",
    });
    expect(trust.env).toMatchObject({
      CANDIDATE_SHA: "${{ steps.resolve.outputs.tested_sha }}",
      DEFAULT_BRANCH: "${{ github.event.repository.default_branch }}",
      WORKFLOW_SHA: "${{ github.workflow_sha }}",
    });

    for (const harness of [qa_labHarness]) {
      expect(harness.env?.WORKFLOW_SHA).toBe("${{ github.workflow_sha }}");
      expect(harness.run).toContain('fetch(source, os.environ["WORKFLOW_SHA"]');
    }
    expect(publisherHarness.with?.ref).toBe("${{ github.workflow_sha }}");
    expect(publisherHarness.with?.["persist-credentials"]).toBe(false);
    for (const setup of [qa_labSetup]) {
      expect(setup.uses).toBe("./.artifacts/performance-workflow/.github/actions/setup-node-env");
      expect(setup.with?.["cache-mode"]).toBe(
        "${{ needs.resolve_target.outputs.cache_write_allowed == 'true' && 'restore' || 'off' }}",
      );
    }
    const qa_labSteps = workflow.jobs?.qa_lab?.steps ?? [];
    expect(qa_labSteps.findIndex((step) => step.name === qa_labStage.name)).toBeLessThan(
      qa_labSteps.findIndex((step) => step.name === qa_labSetup.name),
    );
    expect(sourceSetup.uses).toBe("actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1");
    expect(sourceSetup.with?.["package-manager-cache"]).toBe(false);
    expect(qa_labSetup.if).toContain("matrix.live == 'true'");
    for (const checkout of [
      findStep("Checkout OpenClaw"),
      findStep("Checkout OpenClaw source target", "source_performance"),
    ]) {
      expect(checkout.with?.ref).toBe("${{ github.workflow_sha }}");
    }
    expect(findStep("Run isolated QA Lab performance").if).toContain("matrix.live != 'true'");
    expect(
      findStep("Run OpenClaw source performance probes", "source_performance").env,
    ).toMatchObject({
      ISOLATED_LANE: "source",
      WORKFLOW_SHA: "${{ github.workflow_sha }}",
    });
    expect(decideLane.run).toContain(
      'if [[ "$LANE_ID" == "live-openai-candidate" && "$run_lane" == "true" && "$SECRET_ELIGIBLE" != "true" ]]; then',
    );
    expect(decideLane.run).toContain('reason="candidate is not eligible for live credentials"');

    const trustedSha = "a".repeat(40);
    for (const eventName of ["schedule", "workflow_dispatch"] as const) {
      const trusted = runCandidateTrustClassification({
        candidateSha: trustedSha,
        eventName,
        ref: "refs/heads/main",
        workflowSha: trustedSha,
      });
      expect(trusted.result.status, trusted.result.stderr).toBe(0);
      expect(trusted.outputs).toEqual({
        secret_eligible: "true",
        cache_write_allowed: "true",
      });
    }

    for (const candidate of [
      {
        candidateSha: "b".repeat(40),
        eventName: "workflow_dispatch" as const,
        ref: "refs/heads/main",
        workflowSha: trustedSha,
      },
      {
        candidateSha: trustedSha,
        eventName: "workflow_dispatch" as const,
        ref: "refs/heads/release/2026.8.1",
        workflowSha: trustedSha,
      },
    ]) {
      const untrusted = runCandidateTrustClassification(candidate);
      expect(untrusted.result.status, untrusted.result.stderr).toBe(0);
      expect(untrusted.outputs).toEqual({
        secret_eligible: "false",
        cache_write_allowed: "false",
      });
    }
  });

  it("replaces candidate-owned nested setup actions with the trusted workflow copy", () => {
    const stages = [
      findStep("Stage trusted setup action graph"),
      findStep("Stage trusted Gateway concurrency setup", "gateway_concurrency"),
    ];

    for (const stage of stages) {
      const root = tempDirs.make("openclaw-performance-action-graph-");
      const workspace = join(root, "candidate");
      const helper = join(root, "workflow");
      const candidateAction = join(workspace, ".github/actions/setup-pnpm-store-cache/action.yml");
      const candidateEnsureNode = join(
        workspace,
        ".github/actions/setup-pnpm-store-cache/ensure-node.sh",
      );
      const trustedAction = join(helper, ".github/actions/setup-pnpm-store-cache/action.yml");
      const trustedEnsureNode = join(
        helper,
        ".github/actions/setup-pnpm-store-cache/ensure-node.sh",
      );
      mkdirSync(join(workspace, ".github/actions/setup-pnpm-store-cache"), {
        recursive: true,
      });
      mkdirSync(join(helper, ".github/actions/setup-pnpm-store-cache"), {
        recursive: true,
      });
      writeFileSync(candidateAction, "candidate action\n");
      writeFileSync(candidateEnsureNode, "candidate script\n");
      writeFileSync(trustedAction, "trusted action\n");
      writeFileSync(trustedEnsureNode, "trusted script\n");

      const result = runWorkflowCommand("bash", ["-c", stage.run ?? ""], {
        env: {
          ...process.env,
          GITHUB_WORKSPACE: workspace,
          PERFORMANCE_HELPER_DIR: helper,
        },
      });

      expect(result.status, result.stderr).toBe(0);
      expect(readFileSync(candidateAction, "utf8")).toBe("trusted action\n");
      expect(readFileSync(candidateEnsureNode, "utf8")).toBe("trusted script\n");
    }
  });

  it("uses the QA-owned process lifecycle without an external service manager", () => {
    expect(readFileSync(WORKFLOW, "utf8")).not.toMatch(
      /OCM_VERSION|Install OCM|isolated-service-manager/,
    );
  });

  it("isolates required publication in a fresh artifact-consuming job", () => {
    const workflow = readWorkflow();
    const publisher = workflow.jobs?.publish;
    const qa_labSteps = workflow.jobs?.qa_lab?.steps ?? [];
    const publishSteps = publisher?.steps ?? [];
    const artifactIndex = publishSteps.findIndex((step) => step.name === "Resolve QA Lab artifact");
    const downloadIndex = publishSteps.findIndex(
      (step) => step.name === "Download QA Lab artifacts",
    );
    const prepareIndex = publishSteps.findIndex(
      (step) => step.name === "Prepare clawgrit report commit",
    );
    const pushIndex = publishSteps.findIndex((step) => step.name === "Publish to clawgrit reports");

    expect(publisher?.needs).toEqual(["resolve_target", "qa_lab", "source_performance"]);
    expect(publisher?.if).toBe(
      "${{ always() && (github.event_name == 'schedule' || inputs.lane == 'runtime') && needs.resolve_target.outputs.secret_eligible == 'true' && (github.event_name == 'schedule' || (github.event_name == 'workflow_dispatch' && inputs.publish_reports == true)) && needs.resolve_target.result == 'success' && needs.qa_lab.result != 'cancelled' && needs.source_performance.result != 'cancelled' }}",
    );
    expect(evaluateWorkflowRunner(publisher?.["runs-on"])).toBe("ubuntu-24.04");
    expect(publisher?.permissions?.actions).toBe("read");
    expect(publisher?.env?.REPORT_PUBLISH_REQUIRED).toBe(
      "${{ github.event_name == 'schedule' || inputs.profile == 'release' }}",
    );
    expect(qa_labSteps.some((step) => step.name === "Upload QA Lab artifacts")).toBe(true);
    expect(qa_labSteps.some((step) => step.name === "Run OpenClaw source performance probes")).toBe(
      false,
    );
    expect(
      workflow.jobs?.source_performance?.steps?.some(
        (step) => step.name === "Run OpenClaw source performance probes",
      ),
    ).toBe(true);
    expect(JSON.stringify(qa_labSteps)).not.toContain("CLAWSWEEPER_APP_PRIVATE_KEY");
    expect(artifactIndex).toBeGreaterThanOrEqual(0);
    expect(downloadIndex).toBeGreaterThan(artifactIndex);
    expect(prepareIndex).toBeGreaterThan(downloadIndex);
    expect(pushIndex).toBeGreaterThan(prepareIndex);
  });

  it("keeps report publication opt-out artifact-only for final release validation", () => {
    const workflowText = readFileSync(WORKFLOW, "utf8");
    const fullReleaseText = readFileSync(".github/workflows/full-release-validation.yml", "utf8");
    const publisher = readWorkflow().jobs?.publish;

    expect(workflowText).toContain("publish_reports:");
    expect(workflowText).toContain("default: true");
    expect(publisher?.if).toContain("inputs.publish_reports == true");
    expect(fullReleaseText).toContain("-f publish_reports=false");
    expect(fullReleaseText).toContain("Report publication: disabled (artifacts only)");
  });

  it("fails closed when artifact-only mode does not keep the publisher skipped", () => {
    const guard = readWorkflow().jobs?.artifact_only_guard;
    const verify = findStep("Verify report publisher stayed disabled", "artifact_only_guard");

    expect(guard?.needs).toEqual(["resolve_target", "qa_lab", "publish"]);
    expect(guard?.if).toBe(
      "${{ always() && github.event_name == 'workflow_dispatch' && inputs.lane == 'runtime' && inputs.publish_reports != true }}",
    );
    expect(guard?.permissions?.contents).toBe("read");
    expect(verify.env?.PUBLISH_RESULT).toBe("${{ needs.publish.result }}");
    expect(verify.run).toContain('[[ "$PUBLISH_RESULT" != "skipped" ]]');
    expect(verify.run).toContain("Artifact-only performance lane requires");
  });

  it("queues all report publishers targeting the same branch across lanes and runs", () => {
    expect(readWorkflow().jobs?.publish?.concurrency).toEqual({
      group: "openclaw-performance-publish-clawgrit-reports-main",
      "cancel-in-progress": false,
      queue: "max",
    });
  });

  it("publishes reports through repository-scoped pull requests", () => {
    const publish = findStep("Publish to clawgrit reports", "publish");
    expect(publish.uses).toBe("./.github/actions/publish-generated-pr");
    expect(publish.with).toMatchObject({
      repository: "clawgrit-reports",
      "contents-client-id": "Iv23liOECG0slfuhz093",
      "contents-private-key": "${{ secrets.CLAWSWEEPER_APP_PRIVATE_KEY }}",
      "pull-request-client-id": "Iv23liOECG0slfuhz093",
      "pull-request-private-key": "${{ secrets.CLAWSWEEPER_APP_PRIVATE_KEY }}",
      "working-directory": "${{ steps.prepare.outputs.reports_root }}",
      "base-branch": "main",
      "head-branch":
        "perf/openclaw-${{ github.run_id }}-${{ steps.artifact.outputs.producer_attempt }}-${{ matrix.lane }}",
      "generated-paths":
        "${{ steps.prepare.outputs.dest_rel }}\n${{ steps.prepare.outputs.latest_rel }}\n",
      "overlap-policy": "fail",
      "auto-merge": "true",
    });
    expect(publish.if).toContain("steps.prepare.outputs.already_published != 'true'");
  });

  it("keeps manual non-release publication advisory", () => {
    const continuation = "${{ env.REPORT_PUBLISH_REQUIRED != 'true' }}";
    const steps = [
      findStep("Resolve QA Lab artifact", "publish"),
      findStep("Download QA Lab artifacts", "publish"),
      findStep("Prepare clawgrit report commit", "publish"),
      findStep("Publish to clawgrit reports", "publish"),
    ];

    for (const step of steps) {
      expect(step["continue-on-error"]).toBe(continuation);
    }
    for (const step of steps.filter(
      (candidate) => candidate.run && candidate.name !== "Publish to clawgrit reports",
    )) {
      expect(step.run).toContain(
        'annotation="$([[ "$REPORT_PUBLISH_REQUIRED" == "true" ]] && printf error || printf warning)"',
      );
    }
  });

  it("keeps app credentials out of artifact processing and scopes them to report Git operations", () => {
    const workflow = readWorkflow();
    const qa_labJob = workflow.jobs?.qa_lab;
    const artifact = findStep("Resolve QA Lab artifact", "publish");
    const paths = findStep("Create isolated publisher paths", "publish");
    const download = findStep("Download QA Lab artifacts", "publish");
    const prepare = findStep("Prepare clawgrit report commit", "publish");
    const publish = findStep("Publish to clawgrit reports", "publish");

    expect(JSON.stringify(qa_labJob)).not.toContain("CLAWSWEEPER_APP_PRIVATE_KEY");
    expect(artifact.env?.GH_TOKEN).toBe("${{ github.token }}");
    expect(artifact.run).toContain("gh api --paginate");
    expect(paths.run).toContain('mktemp -d "${RUNNER_TEMP}/clawgrit-input.XXXXXX"');
    expect(paths.run).toContain('mktemp -d "${RUNNER_TEMP}/clawgrit-reports.XXXXXX"');
    expect(download.uses).toBe(
      "actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333",
    );
    expect(download.with?.["artifact-ids"]).toBe("${{ steps.artifact.outputs.ids }}");
    expect(download.with?.name).toBeUndefined();
    expect(download.with?.path).toBe("${{ steps.paths.outputs.input_root }}");
    expect(JSON.stringify(artifact.env ?? {})).not.toContain("clawgrit_app_token.outputs.token");
    expect(JSON.stringify(download.env ?? {})).not.toContain("clawgrit_app_token.outputs.token");
    expect(JSON.stringify(prepare.env ?? {})).not.toContain("clawgrit_app_token.outputs.token");
    expect(prepare.env?.TESTED_SHA).toBe("${{ needs.resolve_target.outputs.tested_sha }}");
    expect(prepare.env?.PRODUCER_ATTEMPT).toBe("${{ steps.artifact.outputs.producer_attempt }}");
    expect(prepare.env?.SOURCE_PRODUCER_ATTEMPT).toBe(
      "${{ steps.artifact.outputs.source_producer_attempt }}",
    );
    expect(prepare.run).toContain('find "$input_root" -type f -name qa-performance.json');
    expect(prepare.run).toContain(
      'source_path="${input_root}/openclaw-performance-source-${GITHUB_RUN_ID}-${SOURCE_PRODUCER_ATTEMPT}/${LANE_ID}"',
    );
    expect(prepare.run).toContain('run_slug="${GITHUB_RUN_ID}-${PRODUCER_ATTEMPT}"');
    expect(prepare.run).toContain('ls-tree --name-only HEAD -- "${dest_rel}/qa-performance.json"');
    expect(prepare.run).toContain('echo "already_published=true"');
    expect(prepare.run).toContain('input_root="$(realpath "$INPUT_ROOT")"');
    expect(prepare.run).toContain('find "$input_root" -type f -name');
    expect(prepare.run).toContain("contains a symlink or special file");
    expect(prepare.run).toContain("config core.hooksPath /dev/null");
    expect(prepare.run).toContain(
      'remote add origin "https://github.com/openclaw/clawgrit-reports.git"',
    );
    expect(publish.if).toContain("steps.prepare.outputs.already_published != 'true'");
    expect(readFileSync(WORKFLOW, "utf8")).not.toContain("https://x-access-token:");
  });

  it("reuses the producing artifact when only publisher jobs rerun", () => {
    const artifact = findStep("Resolve QA Lab artifact", "publish");
    const root = mkdtempSync(join(realpathSync(tmpdir()), "openclaw-artifact-resolver-"));
    const bin = join(root, "bin");
    const output = join(root, "output");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "gh"),
      `#!/bin/sh
printf '%s\\n' \
  '101	qa-performance-mock-provider-9001-1' \
  '202	openclaw-performance-source-9001-2' \
  '303	qa-performance-mock-provider-9001-3'
`,
    );
    chmodSync(join(bin, "gh"), 0o755);

    try {
      const result = runWorkflowCommand("bash", ["-c", artifact.run ?? ""], {
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH ?? ""}`,
          GITHUB_OUTPUT: output,
          GITHUB_REPOSITORY: "openclaw/openclaw",
          GITHUB_RUN_ATTEMPT: "2",
          GITHUB_RUN_ID: "9001",
          LANE_ID: "mock-provider",
          REPORT_PUBLISH_REQUIRED: "true",
        },
      });
      expect(result.status).toBe(0);
      expect(readFileSync(output, "utf8")).toBe(
        "id=101\nids=101,202\nproducer_attempt=2\nsource_producer_attempt=2\n",
      );
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  posixIt.each([
    { selected: "mock-provider", eligible: "false" },
    { selected: "mock-deep-profile", eligible: "false" },
    { selected: "live-openai-candidate", eligible: "false" },
    { selected: "live-openai-candidate", eligible: "true" },
  ])("runs only the explicit $selected subset (trusted=$eligible)", ({ selected, eligible }) => {
    const root = tempDirs.make("qa-performance-subset-");
    const workflow = readWorkflow();
    const context = { eventName: "workflow_dispatch", inputs: { lane: selected } } as const;
    expect(evaluateWorkflow(workflow.jobs?.qa_lab?.if, context)).toBe(true);
    expect(evaluateWorkflow(workflow.jobs?.source_performance?.if, context)).toBe(false);
    const decide = findStep("Decide lane")
      .run!.replaceAll("${{ github.event_name }}", "workflow_dispatch")
      .replaceAll("${{ inputs.deep_profile || 'false' }}", "false")
      .replaceAll("${{ inputs.live_openai_candidate || 'false' }}", "false");
    for (const lane of ["mock-provider", "mock-deep-profile", "live-openai-candidate"]) {
      const output = join(root, lane);
      const result = runWorkflowCommand("bash", ["-c", decide], {
        env: {
          ...process.env,
          PERFORMANCE_LANE: selected,
          LANE_ID: lane,
          SECRET_ELIGIBLE: eligible,
          GITHUB_OUTPUT: output,
          GITHUB_STEP_SUMMARY: join(root, "summary"),
        },
      });
      if (lane === selected && lane === "live-openai-candidate" && eligible !== "true") {
        expect(result.status).toBe(1);
        expect(result.stdout).toContain("Explicit live QA performance requires");
        continue;
      }
      expect(result.status, result.stderr).toBe(0);
      const expected =
        lane === selected && (lane !== "live-openai-candidate" || eligible === "true");
      expect(readFileSync(output, "utf8").trim()).toBe(`run=${expected}`);
    }
  });

  posixIt.each(["runtime", "mock-provider", "source"])(
    "does not silently drop a publication request for %s",
    (lane) => {
      const run = findStep("Admit selected QA subset", "resolve_target").run!;
      for (const publish of ["true", "false"]) {
        const result = runWorkflowCommand("bash", ["-c", run], {
          env: { ...process.env, SELECTED_LANE: lane, PUBLISH_REPORTS: publish },
        });
        expect(result.status).toBe(lane !== "runtime" && publish === "true" ? 1 : 0);
        if (result.status) {
          expect(result.stdout).toContain("set publish_reports=false");
        }
      }
    },
  );

  posixIt.each([
    { lane: "mock-provider", live: "true", deep: "false" },
    { lane: "mock-provider", live: "false", deep: "true" },
    { lane: "source", live: "true", deep: "false" },
    { lane: "live-openai-candidate", live: "false", deep: "true" },
  ])("rejects incompatible subset toggles ($lane/$live/$deep)", ({ lane, live, deep }) => {
    const run = findStep("Admit selected QA subset", "resolve_target").run!;
    const result = runWorkflowCommand("bash", ["-c", run], {
      env: {
        ...process.env,
        SELECTED_LANE: lane,
        PUBLISH_REPORTS: "false",
        LIVE_REQUESTED: live,
        DEEP_PROFILE: deep,
      },
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("select lane=runtime");
  });

  it("selects co-versioned QA lanes without evaluator overrides", () => {
    const workflow = readWorkflow();
    const inputs = workflow.on?.workflow_dispatch?.inputs ?? {};
    expect(workflow.jobs?.artifact_only_guard?.name).toBe("Verify artifact-only report mode");
    expect(Object.keys(inputs)).toEqual([
      "lane",
      "target_ref",
      "baseline_ref",
      "profile",
      "repeat",
      "deep_profile",
      "live_openai_candidate",
      "fail_on_regression",
      "publish_reports",
      "dispatch_id",
    ]);
    expect(
      workflow.jobs?.qa_lab?.strategy?.matrix?.include?.map(({ lane, title }) => ({ lane, title })),
    ).toEqual([
      { lane: "mock-provider", title: "QA Lab mock provider performance" },
      { lane: "mock-deep-profile", title: "QA Lab mock provider deep profile" },
      { lane: "live-openai-candidate", title: "QA Lab live OpenAI agent turn" },
    ]);
    expect(findStep("Install trusted QA dependencies").run).toContain(
      'pnpm --dir "$PERFORMANCE_HELPER_DIR" install --frozen-lockfile',
    );
    expect(findStep("Run OpenClaw source performance probes", "source_performance").run).toBe(
      findStep("Run isolated QA Lab performance").run,
    );
  });

  posixIt.each([
    { lane: "mock-provider", workflowLane: "runtime", live: false, gate: false, repeat: "3" },
    { lane: "mock-deep-profile", workflowLane: "runtime", live: false, gate: true, repeat: "1" },
    { lane: "live-openai-candidate", workflowLane: "runtime", live: true, gate: true, repeat: "1" },
    {
      lane: "mock-provider",
      workflowLane: "gateway-cold-turn-calibration",
      live: false,
      gate: false,
      repeat: "3",
    },
  ])("executes native QA CLI with exact lane arguments ($lane/$workflowLane)", (entry) => {
    const root = tempDirs.make("qa-performance-invocation-");
    const bin = join(root, "bin");
    const output = join(root, "output");
    const capture = join(root, "capture.json");
    mkdirSync(bin);
    mkdirSync(join(root, "harness"));
    writeFileSync(join(bin, "python3"), '#!/bin/sh\nprintf "%s\\n" "$EXPECTED_TESTED_SHA"\n', {
      mode: 0o755,
    });
    writeFileSync(
      join(bin, "node"),
      `#!${process.execPath}
const fs=require("node:fs");
fs.writeFileSync(process.env.CAPTURE,JSON.stringify(process.argv.slice(2)));
fs.writeFileSync(process.env.CAPTURE+".env",JSON.stringify({cwd:process.cwd(),config:process.env.TSX_TSCONFIG_PATH}));
`,
      { mode: 0o755 },
    );
    writeFileSync(
      join(bin, "sudo"),
      `#!${process.execPath}
require("node:fs").writeFileSync(process.env.CAPTURE,JSON.stringify(process.argv.slice(2)));
`,
      { mode: 0o755 },
    );
    mkdirSync(join(root, "target/scripts"), { recursive: true });
    writeFileSync(join(root, "target/scripts/openclaw-performance-crabbox.sh"), "fixture runner\n");
    const run = findStep(entry.live ? "Run QA Lab performance" : "Run isolated QA Lab performance");
    const result = runWorkflowCommand("bash", ["-c", run.run ?? ""], {
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        CAPTURE: capture,
        CI_GIT_OWNER: "fixture",
        PERFORMANCE_HELPER_DIR: join(root, "harness"),
        GITHUB_WORKSPACE: join(root, "target"),
        EXPECTED_TESTED_SHA: "a".repeat(40),
        WORKFLOW_SHA: "a".repeat(40),
        MATRIX_LIVE: String(entry.live),
        OPENAI_API_KEY: entry.live ? "fixture" : "",
        REQUESTED_REPEAT: "3",
        MATRIX_REPEAT: entry.repeat === "3" ? "input" : entry.repeat,
        LANE_ID: entry.lane,
        ISOLATED_LANE: entry.lane,
        ISOLATED_OUTPUT: output,
        SOURCE_PERF_BASELINE_DIR: "",
        HOME: root,
        RUNNER_TEMP: join(root, "temp"),
        PERFORMANCE_LANE: entry.workflowLane,
        REPORT_DIR: output,
        PROFILE: "release",
        PERFORMANCE_MODEL_ID: "fixture-model",
        FAIL_ON_REGRESSION: String(entry.gate),
      },
    });
    expect(result.status, result.stderr).toBe(0);
    if (!entry.live) {
      const args = JSON.parse(readFileSync(capture, "utf8"));
      expect(args.slice(0, 5)).toEqual([
        "/usr/bin/env",
        "-i",
        "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
        "/bin/bash",
        "-c",
      ]);
      expect(args[6]).toMatch(/^\/usr\/local\/libexec\/openclaw-performance-[a-f0-9]{64}\.sh$/u);
      expect(args.slice(7, 9)).toEqual([
        join(root, "target/scripts/openclaw-performance-crabbox.sh"),
        args[6],
      ]);
      expect(args.slice(9)).toEqual([
        entry.workflowLane === "gateway-cold-turn-calibration" ? entry.workflowLane : entry.lane,
        "a".repeat(40),
        "a".repeat(40),
        "release",
        entry.repeat,
        String(entry.gate),
        output,
        "",
        root,
        join(root, "temp"),
        "fixture-model",
        join(root, "target"),
      ]);
      return;
    }
    expect(JSON.parse(readFileSync(capture, "utf8"))).toEqual([
      "--import",
      join(root, "harness/scripts/tsx.mjs"),
      join(root, "harness/extensions/qa-lab/src/performance-cli.mts"),
      "--target-root",
      join(root, "target"),
      "--output-dir",
      output,
      "--profile",
      "release",
      "--repeat",
      entry.repeat,
      "--lane",
      entry.workflowLane === "gateway-cold-turn-calibration" ? entry.workflowLane : entry.lane,
      "--model",
      entry.live ? "openai/fixture-model" : "fixture-model",
      ...(entry.gate ? ["--gate"] : []),
    ]);
    expect(JSON.parse(readFileSync(capture + ".env", "utf8"))).toEqual({
      cwd: join(root, "harness"),
      config: join(root, "harness/tsconfig.json"),
    });
  });

  posixIt("fails a selected live lane before execution without credentials", () => {
    const root = tempDirs.make("qa-performance-live-auth-");
    const bin = join(root, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "python3"), '#!/bin/sh\nprintf "%s\\n" "$EXPECTED_TESTED_SHA"\n', {
      mode: 0o755,
    });
    const run = findStep("Run QA Lab performance");
    const result = runWorkflowCommand("bash", ["-c", run.run ?? ""], {
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        CI_GIT_OWNER: "fixture",
        PERFORMANCE_HELPER_DIR: root,
        EXPECTED_TESTED_SHA: "a".repeat(40),
        WORKFLOW_SHA: "a".repeat(40),
        MATRIX_LIVE: "true",
        OPENAI_API_KEY: "",
      },
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("requires OPENAI_API_KEY");
  });
  posixIt.each([
    ["qa_lab", "Finalize QA Lab execution", "REPORT_DIR"],
    ["source_performance", "Finalize source performance execution", "SOURCE_PERF_DIR"],
  ])("retains a terminal artifact when %s setup fails", (job, name, variable) => {
    const root = tempDirs.make("qa-performance-setup-failure-");
    const step = findStep(name, job);
    expect(step.if).toContain("always()");
    const output = join(root, "reports");
    const result = runWorkflowCommand("bash", ["-c", step.run ?? ""], {
      env: {
        ...process.env,
        [variable]: output,
        JOB_STATUS: "failure",
        EXPECTED_TESTED_SHA: "a".repeat(40),
        WORKFLOW_SHA: "b".repeat(40),
      },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(readFileSync(join(output, "execution.json"), "utf8"))).toEqual({
      jobStatus: "failure",
      targetSha: "a".repeat(40),
      harnessSha: "b".repeat(40),
    });
    expect(existsSync(join(output, "qa-performance.json"))).toBe(false);
  });
});
