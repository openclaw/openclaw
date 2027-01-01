import { expect, it } from "vitest";
import * as workflow from "./ci-workflow.test-support.js";

const action = workflow.readWorkflow(".github/actions/boat-release-runner/action.yml");
const steps: workflow.WorkflowStep[] = action.runs.steps;
const step = (name: string) => workflow.requiredWorkflowStep(steps, name);
const context = {
  runId: 123,
  runAttempt: 2,
  runnerTemp: "/runner-temp",
  inputs: { operation: "provision", role: "nightly" },
  steps: {
    provision: { outputs: { vm: "public-vm-receipt" } },
    vm_receipt: { outputs: {}, outcome: "success" as const },
    runner_receipt: { outputs: {}, outcome: "success" as const },
    register: { outputs: { runner: "public-runner-receipt" } },
  },
};

it("keeps recovery separate from allocation and uses each token for its owner", () => {
  const recover = step("Recover earlier Boat allocations");
  expect(recover.if).toBe("inputs.operation == 'recover'");
  expect(recover["continue-on-error"]).toBeUndefined();
  expect(recover.env?.BOAT_WORKFLOW_TOKEN).toBe("${{ github.token }}");
  expect(recover.env?.JOB_CONTEXT).toBe("${{ toJSON(job) }}");
  expect(recover.env?.BOAT_RUNNER_GROUP).toBe("${{ inputs.runner-group }}");
  expect(recover.env?.GH_TOKEN).toBe("${{ inputs.runner-token || steps.token.outputs.token }}");
  expect(recover.run).toContain("scripts/boat-release-runner.mjs recover");
  for (const name of ["Provision Boat VM", "Register ephemeral runner"]) {
    expect(
      workflow.evaluateWorkflow(`\${{ ${step(name).if} }}`, {
        ...context,
        inputs: { operation: "recover", role: "nightly" },
      }),
    ).toBe(false);
  }
});

it("reuses the recovery token without another App request during allocation", () => {
  const token = step("Create organization runner token");
  expect(token.if).toBe("inputs.runner-token == ''");
  expect(
    workflow.evaluateWorkflow(`\${{ ${token.if} }}`, {
      ...context,
      inputs: { ...context.inputs, "runner-token": "scoped-token" },
    }),
  ).toBe(false);
  expect(action.outputs.token.value).toBe(
    "${{ inputs.runner-token || steps.token.outputs.token }}",
  );
  expect(step("Register ephemeral runner").env?.GH_TOKEN).toBe(action.outputs.token.value);
});

it("authenticates artifact receipts on the hosted provisioner", () => {
  for (const [name, kind] of [
    ["Save Boat VM cleanup receipt", "vm"],
    ["Save Actions runner cleanup receipt", "runner"],
  ] as const) {
    const save = step(name);
    expect(save.run).toContain(`scripts/boat-release-runner.mjs seal-${kind}`);
    expect(save.env?.BOAT_API_KEY).toBe("${{ inputs.api-key }}");
    expect(save.env?.BOAT_RUNNER_ROLE).toBe("${{ inputs.role }}");
  }
});

it("preserves available receipts after provisioning or registration fails", () => {
  const save = step("Save Boat VM cleanup receipt");
  const vm = step("Upload Boat VM cleanup receipt");
  const saveRunner = step("Save Actions runner cleanup receipt");
  const runner = step("Upload Actions runner cleanup receipt");
  for (const candidate of [save, vm, saveRunner, runner]) {
    expect(workflow.evaluateWorkflow(`\${{ ${candidate.if} }}`, { ...context, failed: true })).toBe(
      true,
    );
    expect(
      workflow.evaluateWorkflow(`\${{ ${candidate.if} }}`, { ...context, cancelled: true }),
    ).toBe(true);
  }
  expect(
    workflow.evaluateWorkflow(`\${{ ${save.if} }}`, {
      ...context,
      steps: { ...context.steps, provision: { outputs: { vm: "" } } },
    }),
  ).toBe(false);
  expect(
    workflow.evaluateWorkflow(`\${{ ${vm.if} }}`, {
      ...context,
      steps: { ...context.steps, vm_receipt: { outputs: {}, outcome: "failure" } },
    }),
  ).toBe(false);
  expect(
    workflow.evaluateWorkflow(`\${{ ${saveRunner.if} }}`, {
      ...context,
      steps: { ...context.steps, register: { outputs: { runner: "" } } },
    }),
  ).toBe(false);
  expect(
    workflow.evaluateWorkflow(`\${{ ${runner.if} }}`, {
      ...context,
      steps: { ...context.steps, runner_receipt: { outputs: {}, outcome: "failure" } },
    }),
  ).toBe(false);
  for (const candidate of [save, saveRunner]) {
    expect(
      workflow.evaluateWorkflow(`\${{ ${candidate.if} }}`, {
        ...context,
        inputs: { operation: "cleanup", role: "nightly" },
      }),
    ).toBe(false);
  }
});

it("archives the VM before registration and scopes each artifact to its allocation", () => {
  const vm = step("Upload Boat VM cleanup receipt");
  const runner = step("Upload Actions runner cleanup receipt");
  const register = step("Register ephemeral runner");
  expect(steps.indexOf(step("Save Boat VM cleanup receipt"))).toBeLessThan(steps.indexOf(vm));
  expect(steps.indexOf(vm)).toBeLessThan(steps.indexOf(register));
  const saveRunner = step("Save Actions runner cleanup receipt");
  expect(steps.indexOf(register)).toBeLessThan(steps.indexOf(saveRunner));
  expect(steps.indexOf(saveRunner)).toBeLessThan(steps.indexOf(runner));
  for (const [candidate, kind] of [
    [vm, "vm"],
    [runner, "runner"],
  ] as const) {
    expect(candidate.uses).toBe(workflow.UPLOAD_ARTIFACT_V7);
    expect(candidate.with?.["if-no-files-found"]).toBe("error");
    expect(candidate.with?.["retention-days"]).toBe(30);
    for (const role of ["nightly", "decision", "drain"]) {
      const scoped = { ...context, inputs: { operation: "provision", role } };
      expect(workflow.evaluateWorkflow(candidate.with?.name, scoped)).toBe(
        `boat-release-123-2-${role}-${kind}`,
      );
      expect(workflow.evaluateWorkflow(candidate.with?.path, scoped)).toBe(
        `/runner-temp/boat-${role}-${kind}.json`,
      );
    }
  }
});
