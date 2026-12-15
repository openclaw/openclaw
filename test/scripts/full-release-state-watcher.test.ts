import { expect, it } from "vitest";
import * as workflow from "./ci-workflow.test-support.js";

const watcher = workflow.readWorkflow(".github/workflows/full-release-state-watcher.yml");
const { provision, watch, cleanup } = watcher.jobs;
const context = {
  eventName: "workflow_dispatch" as const,
  workflowRef: "openclaw/openclaw/.github/workflows/full-release-validation.yml@refs/heads/main",
  inputs: { mode: "decision" },
  boatReleaseRunnerGroup: "boat-watchers",
  additionalNeeds: {
    provision: {
      result: "success" as const,
      outputs: { label: "owned-label", vm: "owned-vm", runner: "owned-runner" },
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
      inputs: { mode },
      ...overrides,
    });
  expect(admits(provision)).toBe(true);
  expect(admits(watch)).toBe(true);
  const failedProvision = {
    additionalNeeds: { provision: { result: "failure", outputs: {} } },
    failed: true,
  };
  expect(admits(watch, failedProvision)).toBe(false);
  expect(admits(cleanup, { ...failedProvision, cancelled: true })).toBe(true);
  expect(admits(provision, { cancelled: true })).toBe(false);
  for (const overrides of [
    { repository: "fork/openclaw" },
    { eventName: "pull_request" },
    { workflowRef: "openclaw/openclaw/.github/workflows/other.yml@refs/heads/main" },
    { inputs: { mode: "unknown" } },
  ]) {
    expect(admits(provision, overrides)).toBe(false);
    expect(admits(watch, overrides)).toBe(false);
    expect(admits(cleanup, overrides)).toBe(false);
  }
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
  });
  expect(teardown.if).toBe("always()");
});
