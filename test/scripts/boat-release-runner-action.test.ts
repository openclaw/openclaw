import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, expect, it } from "vitest";
import { cleanupTempDirs } from "../helpers/temp-dir.js";
import * as workflow from "./ci-workflow.test-support.js";

const roots: string[] = [];
afterEach(() => cleanupTempDirs(roots));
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
    register: { outputs: { runner: "public-runner-receipt" } },
  },
};

it("keeps recovery separate from allocation and uses each token for its owner", () => {
  const recover = step("Recover earlier Boat allocations");
  expect(recover.if).toBe("inputs.operation == 'recover'");
  expect(recover.env?.BOAT_WORKFLOW_TOKEN).toBe("${{ github.token }}");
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

it.skipIf(process.platform === "win32")(
  "writes only the VM receipt with owner-only file permissions",
  () => {
    const root = mkdtempSync(join(tmpdir(), "boat-receipt-test-"));
    roots.push(root);
    const file = join(root, "vm.json");
    const receipt = JSON.stringify({
      leaseID: "cbx_owned",
      id: "bx_owned",
      createdAt: "2026-01-01",
    });
    const save = step("Save Boat VM cleanup receipt");
    const result = workflow.runWorkflowShellScript(expectDefined(save.run, "VM receipt writer"), {
      env: { ...process.env, BOAT_VM_RECEIPT: receipt, BOAT_VM_RECEIPT_PATH: file },
    });
    expect(result.status).toBe(0);
    expect(readFileSync(file, "utf8")).toBe(receipt);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(`${result.stdout}${result.stderr}`).not.toContain(receipt);
  },
);

it("preserves available receipts after provisioning or registration fails", () => {
  const save = step("Save Boat VM cleanup receipt");
  const vm = step("Upload Boat VM cleanup receipt");
  const runner = step("Upload Actions runner cleanup receipt");
  for (const candidate of [save, vm, runner]) {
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
    workflow.evaluateWorkflow(`\${{ ${runner.if} }}`, {
      ...context,
      steps: { ...context.steps, register: { outputs: { runner: "" } } },
    }),
  ).toBe(false);
  for (const candidate of [save, runner]) {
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
  expect(steps.indexOf(register)).toBeLessThan(steps.indexOf(runner));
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
  expect(vm.with?.path).toBe(step("Save Boat VM cleanup receipt").env?.BOAT_VM_RECEIPT_PATH);
});
