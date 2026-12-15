import { expect, it } from "vitest";
import * as workflow from "./ci-workflow.test-support.js";

const watcher = workflow.readWorkflow(".github/workflows/full-release-state-watcher.yml");
const { provision, watch, cleanup } = watcher.jobs;
const context = {
  eventName: "workflow_dispatch" as const,
  workflowRef: "openclaw/openclaw/.github/workflows/full-release-validation.yml@refs/heads/main",
  inputs: { mode: "decision", source_admitted: true },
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
  expect(provision["runs-on"]).toBe("ubuntu-24.04");
  expect(cleanup["runs-on"]).toBe("ubuntu-24.04");
  expect(cleanup.needs).toEqual(["provision", "watch"]);
});

it.each(["decision", "drain"])("preserves %s admission and cleanup after failure", (mode) => {
  const admits = (job: typeof watch, overrides = {}) =>
    workflow.evaluateWorkflow(`\${{ ${job.if} }}`, {
      ...context,
      inputs: { mode, source_admitted: true },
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
    { inputs: { mode: "unknown", source_admitted: true } },
  ]) {
    expect(admits(provision, overrides)).toBe(false);
    expect(admits(watch, overrides)).toBe(false);
    expect(admits(cleanup, overrides)).toBe(false);
  }
});

it("does not allocate a runner for rejected tooling", () => {
  expect(
    workflow.evaluateWorkflow(`\${{ ${provision.if} }}`, {
      ...context,
      inputs: { mode: "decision", source_admitted: false },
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
  expect(guard.run).toContain("Re-run this watcher's Provision Boat watcher job");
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
  expect(setup.with).toMatchObject({ operation: "provision" });
  expect(teardown.with).toMatchObject({
    operation: "cleanup",
    vm: "${{ needs.provision.outputs.vm }}",
    runner: "${{ needs.provision.outputs.runner }}",
    "runner-attempt": "${{ needs.provision.outputs.attempt }}",
  });
  expect(teardown.if).toBe("always()");
});
