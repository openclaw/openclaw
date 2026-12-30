import { runInNewContext } from "node:vm";
import { expect, it } from "vitest";
import * as workflow from "./ci-workflow.test-support.js";

const watcher = workflow.readWorkflow(".github/workflows/full-release-state-watcher.yml");
const { provision, watch, startup, cleanup } = watcher.jobs;
const context = {
  eventName: "workflow_dispatch" as const,
  workflowRef: "openclaw/openclaw/.github/workflows/full-release-validation.yml@refs/heads/main",
  inputs: { mode: "decision", source_admitted: true, runner_label: "boat" },
  boatReleaseRunnerGroup: "boat-watchers",
  additionalNeeds: {
    provision: {
      result: "success" as const,
      outputs: { label: "owned-label", vm: "owned-vm", runner: "owned-runner", attempt: "1" },
    },
  },
};

it("runs the twelve-hour watcher on its own managed Boat runner", () => {
  expect(workflow.evaluateWorkflow(watch["runs-on"], context)).toEqual({
    group: "boat-watchers",
    labels: "owned-label",
  });
  expect(watch.needs).toEqual(["provision"]);
  expect(watch["timeout-minutes"]).toBe(720);
  const collect = workflow.requiredWorkflowStep(watch.steps, "Evaluate release state");
  const provisionResult = workflow.evaluateWorkflow(collect.env.PROVISION_RESULT, {
    ...context,
    inputs: { ...context.inputs, runner_label: "BOAT" },
  });
  const result = workflow.runWorkflowShellScript(collect.run, {
    env: {
      ...process.env,
      PROVISION_RESULT: String(provisionResult),
      HOSTED_DEADLINE: "",
      RELEASE_STATE_SCRIPT: "--version",
      FULL_RELEASE_STATE_MODE: "decision",
    },
  });
  expect(result.status).toBe(0);
  expect(result.stdout).toMatch(/^v\d+\./u);
  expect(provision["runs-on"]).toBe("ubuntu-24.04");
  expect(cleanup["runs-on"]).toBe("ubuntu-24.04");
  expect(cleanup.needs).toEqual(["provision", "watch"]);
});

it.each(["decision", "drain"])("preserves %s admission and cleanup after failure", (mode) => {
  const admits = (job: typeof watch, overrides = {}) =>
    workflow.evaluateWorkflow(`\${{ ${job.if} }}`, {
      ...context,
      inputs: { ...context.inputs, mode },
      ...overrides,
    });
  expect(admits(provision)).toBe(true);
  expect(admits(watch)).toBe(true);
  const failedProvision = {
    additionalNeeds: { provision: { result: "failure", outputs: { vm: "owned-vm" } } },
    failed: true,
  };
  expect(admits(watch, failedProvision)).toBe(false);
  expect(admits(cleanup, { ...failedProvision, cancelled: true })).toBe(true);
  expect(admits(provision, { cancelled: true })).toBe(false);
  for (const overrides of [
    { repository: "fork/openclaw" },
    { eventName: "pull_request" },
    { workflowRef: "openclaw/openclaw/.github/workflows/other.yml@refs/heads/main" },
    { inputs: { ...context.inputs, mode: "unknown" } },
  ]) {
    expect(admits(provision, overrides)).toBe(false);
    expect(admits(watch, overrides)).toBe(false);
    expect(admits(cleanup, overrides)).toBe(false);
  }
});

it.each(["decision", "drain"])("runs hosted %s without a Boat allocation", (mode) => {
  const hosted = {
    ...context,
    inputs: { ...context.inputs, mode, runner_label: "ubuntu-24.04" },
    additionalNeeds: { provision: { result: "skipped" as const, outputs: {} } },
  };
  const admits = (job: typeof watch, overrides = {}) =>
    workflow.evaluateWorkflow(`\${{ ${job.if} }}`, { ...hosted, ...overrides });
  for (const job of [provision, startup, cleanup]) {
    expect(admits(job)).toBe(false);
  }
  expect(admits(watch)).toBe(true);
  expect(workflow.evaluateWorkflow(watch["runs-on"], hosted)).toBe("ubuntu-24.04");
  expect(workflow.evaluateWorkflow(`\${{ ${watch.steps[0].if} }}`, hosted)).toBe(false);
  expect(admits(watch, { cancelled: true })).toBe(false);
  expect(admits(watch, { repository: "fork/openclaw" })).toBe(false);
  expect(admits(watch, { inputs: { ...hosted.inputs, source_admitted: false } })).toBe(false);
  expect(admits(watch, { additionalNeeds: context.additionalNeeds })).toBe(false);
  for (const runner_label of ["boat", "self-hosted"]) {
    expect(admits(watch, { inputs: { ...hosted.inputs, runner_label } })).toBe(false);
  }
});

it("reserves hosted upload time even after a long setup and reports incomplete collection", () => {
  const budget = workflow.requiredWorkflowStep(watch.steps, "Set hosted collection deadline");
  const collect = workflow.requiredWorkflowStep(watch.steps, "Evaluate release state");
  const result = workflow.runWorkflowShellScript(
    `date() { echo 1000; }
     GITHUB_OUTPUT="$TMPDIR/budget"
     ${budget.run}
     source "$GITHUB_OUTPUT"
     HOSTED_DEADLINE="$deadline"
     date() { echo 1600; }
     timeout() { echo "$*"; return 124; }
     ${collect.run}`,
    {
      env: {
        ...process.env,
        PROVISION_RESULT: "skipped",
        RELEASE_STATE_SCRIPT: "collector.mjs",
        FULL_RELEASE_STATE_MODE: "drain",
      },
    },
  );
  expect(result.status).toBe(124);
  expect(result.stdout).toContain("19200s node collector.mjs drain");
  expect(result.stdout).toContain("12-hour Boat");
});

it("does not allocate a runner for rejected tooling", () => {
  expect(
    workflow.evaluateWorkflow(`\${{ ${provision.if} }}`, {
      ...context,
      inputs: { ...context.inputs, source_admitted: false },
    }),
  ).toBe(false);
  expect(
    workflow.evaluateWorkflow(`\${{ ${watch.if} }}`, {
      ...context,
      inputs: { ...context.inputs, source_admitted: false },
    }),
  ).toBe(false);
});

it("fails selective retries promptly instead of waiting for a deleted runner", () => {
  expect(workflow.evaluateWorkflow(watch["runs-on"], { ...context, runAttempt: 2 })).toBe(
    "ubuntu-24.04",
  );
  const guard = watch.steps[0];
  expect(workflow.evaluateWorkflow(`\${{ ${guard.if} }}`, { ...context, runAttempt: 2 })).toBe(
    true,
  );
  expect(guard.run).toContain("Re-run this watcher's Provision Boat decision watcher");
  const refused = workflow.runWorkflowCommand("bash", ["-c", guard.run]);
  expect(refused.status).toBe(1);
  expect(refused.stdout).toContain("previous attempt's Boat runner has been removed");
  expect(provision.outputs.attempt).toBe("${{ github.run_attempt }}");
});

it("passes matching role and same-run receipts to the existing lifecycle owner", () => {
  const setup = workflow.requiredWorkflowStep(provision.steps, "Provision Boat watcher");
  const teardown = workflow.requiredWorkflowStep(cleanup.steps, "Remove Boat watcher");
  expect(setup.uses).toBe("./.github/actions/boat-release-runner");
  expect(teardown.uses).toBe(setup.uses);
  for (const step of [setup, teardown]) {
    expect(step.with).toMatchObject({
      role: "${{ inputs.mode }}",
      "api-key": "${{ secrets.BOAT_API_KEY }}",
      "boat-org": "${{ vars.BOAT_ORG }}",
      "app-id": "${{ vars.BOAT_RUNNER_APP_ID }}",
      "app-private-key": "${{ secrets.BOAT_RUNNER_APP_PRIVATE_KEY }}",
    });
  }
  const plan = workflow.requiredWorkflowStep(provision.steps, "Require the release execution plan");
  expect(plan.uses).toMatch(/^actions\/download-artifact@/u);
  expect(plan.with.name).toBe("full-release-execution-plan-${{ github.run_id }}");
  expect(provision.steps.indexOf(plan)).toBeLessThan(provision.steps.indexOf(setup));
  for (const job of [provision, cleanup]) {
    const environment = workflow.requiredWorkflowStep(job.steps, "Setup Node environment");
    expect(environment.with["install-deps"]).toBe("false");
    const install = workflow.requiredWorkflowStep(job.steps, "Install runner tooling");
    expect(install.run).toContain(
      "--filter openclaw... --frozen-lockfile --prefer-offline --ignore-scripts",
    );
  }
  const recovery = workflow.requiredWorkflowStep(
    provision.steps,
    "Recover earlier Boat allocations",
  );
  expect(provision.name).toBe("Provision Boat ${{ inputs.mode }} watcher");
  expect(provision.permissions).toEqual({ actions: "read", contents: "read" });
  expect(provision["timeout-minutes"]).toBe(40);
  expect(recovery["timeout-minutes"]).toBe(10);
  expect(recovery.with).toMatchObject({
    operation: "recover",
    role: "${{ inputs.mode }}",
    "runner-group": "${{ vars.BOAT_RELEASE_RUNNER_GROUP }}",
  });
  expect(provision.steps.indexOf(recovery)).toBeLessThan(provision.steps.indexOf(setup));
  expect(recovery.uses).toBe(setup.uses);
  expect(recovery.if).toBeUndefined();
  expect(recovery["continue-on-error"]).toBeUndefined();
  expect(setup.if).toBeUndefined();
  expect(setup.with).toMatchObject({
    operation: "provision",
    "runner-token": "${{ steps.recovery.outputs.token }}",
  });
  expect(teardown.with).toMatchObject({
    operation: "cleanup",
    vm: "${{ needs.provision.outputs.vm }}",
    runner: "${{ needs.provision.outputs.runner }}",
    "runner-attempt": "${{ needs.provision.outputs.attempt }}",
  });
  for (const step of cleanup.steps) {
    expect(step.if).toBe("always()");
  }
});

it("stops Watch on cancellation while cleanup waits for termination", () => {
  const cancelled = { ...context, cancelled: true };
  expect(workflow.evaluateWorkflow(`\${{ ${watch.if} }}`, cancelled)).toBe(false);
  expect(workflow.evaluateWorkflow(`\${{ ${startup.if} }}`, cancelled)).toBe(false);
  expect(workflow.evaluateWorkflow(`\${{ ${cleanup.if} }}`, cancelled)).toBe(true);
  expect(cleanup.needs).toEqual(["provision", "watch"]);
  expect(workflow.evaluateWorkflow(`\${{ ${startup.if} }}`, context)).toBe(true);
  expect(workflow.evaluateWorkflow(`\${{ ${startup.if} }}`, { ...context, runAttempt: 2 })).toBe(
    false,
  );
});

it.each([
  "running",
  "transient",
  "completed",
  "offline",
  "inflight",
  "retained-sibling",
  "missing",
  "missing-sibling",
  "foreign",
  "ambiguous",
  "unreadable",
] as const)("bounds startup with %s watcher evidence", async (scenario) => {
  let now = 0;
  let cancellationRequested = false;
  let reads = 0;
  const failures: string[] = [];
  const job = {
    name: "release_decision / Watch",
    head_sha: scenario === "foreign" ? "other-source" : "source",
    labels: ["owned-label"],
    status:
      scenario === "completed"
        ? "completed"
        : ["running", "transient"].includes(scenario)
          ? "in_progress"
          : "queued",
    runner_id: ["running", "transient"].includes(scenario) ? 7 : 0,
    runner_name: ["running", "transient"].includes(scenario) ? "owned-label" : "",
  };
  const step = workflow.requiredWorkflowStep(startup.steps, "Bound the Boat watcher queue");
  const listJobs = Symbol("listJobsForWorkflowRun");
  await runInNewContext(`(async () => { ${step.with.script} })()`, {
    context: { repo: { owner: "openclaw", repo: "openclaw" }, runId: 123, sha: "source" },
    process: {
      env: { GITHUB_RUN_ATTEMPT: "2", WATCHER_LABEL: "owned-label" },
    },
    Date: { now: () => now },
    setTimeout: (callback: () => void, delay: number) => {
      now += delay;
      callback();
    },
    core: { warning: () => {}, setFailed: (message: string) => failures.push(message) },
    github: {
      paginate: async (method: unknown, request: unknown) => {
        expect(method).toBe(listJobs);
        expect(request).toMatchObject({
          run_id: 123,
          filter: "all",
          per_page: 100,
          request: { timeout: 10_000 },
        });
        reads++;
        if (scenario === "unreadable" || (scenario === "transient" && reads === 1)) {
          throw new Error("GitHub unavailable");
        }
        // The matching job can follow a full first page of unrelated jobs.
        const unrelated = Array.from({ length: 100 }, () => ({ ...job, labels: ["other-label"] }));
        return [
          {
            name: "Release Decision / Provision Boat decision watcher",
            head_sha: "source",
            labels: [],
            status: "completed",
            run_attempt: 2,
          },
          ...(scenario === "missing-sibling"
            ? []
            : [
                {
                  name: "Diagnostic Drain / Provision Boat drain watcher",
                  head_sha: "source",
                  labels: [],
                  status: "completed",
                  run_attempt: 1,
                },
              ]),
          ...(["missing-sibling", "retained-sibling"].includes(scenario)
            ? []
            : [
                {
                  name: "Diagnostic Drain / Provision Boat drain watcher",
                  head_sha: "source",
                  labels: [],
                  status: scenario === "inflight" && now < 305_000 ? "in_progress" : "completed",
                  run_attempt: 2,
                },
              ]),
          ...unrelated,
          ...(scenario === "missing" ? [] : [job]),
          ...(scenario === "ambiguous" ? [job] : []),
        ];
      },
      rest: {
        actions: {
          listJobsForWorkflowRun: listJobs,
          cancelWorkflowRun: async (request: unknown) => {
            expect(request).toMatchObject({ run_id: 123, request: { timeout: 10_000 } });
            cancellationRequested = true;
            return { status: 202 };
          },
        },
      },
    },
  });
  const accepted = ["running", "transient", "completed"].includes(scenario);
  expect(cancellationRequested).toBe(
    ["offline", "inflight", "retained-sibling"].includes(scenario),
  );
  if (cancellationRequested) {
    expect(failures[0]).toContain("Requested cancellation");
    expect(failures[0]).toContain("Confirm Watch has stopped");
  }
  expect(failures).toHaveLength(accepted ? 0 : 1);
  expect(now).toBe(
    scenario === "transient"
      ? 5_000
      : accepted
        ? 0
        : scenario === "inflight"
          ? 305_000
          : ["offline", "retained-sibling"].includes(scenario)
            ? 300_000
            : 2_700_000,
  );
  expect(reads).toBeGreaterThan(0);
});
