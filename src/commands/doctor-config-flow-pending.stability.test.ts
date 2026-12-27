import { describe, expect, it } from "vitest";
import { traceConfigFlowPendingInputs } from "./doctor-config-flow-pending.js";

describe("freeze: what Doctor asks before deciding it has work", () => {
  it("asks these checks in this order (holds steady)", async () => {
    const steps: string[] = [];
    await traceConfigFlowPendingInputs(
      (step) => {
        steps.push(step.replace(/^config-flow\./u, ""));
        return undefined;
      },
      { env: {} },
    );
    expect(steps).toEqual([
      "state-write-admission",
      "legacy-state-dir",
      "legacy-config",
      "state-schema",
      "retired-state",
      "session-entry-state",
      "plugin-convergence",
      "plugin-obligations",
      "cron",
      "legacy-state-detection",
      "agent-databases",
      "legacy-state-steps.config-machine-state",
      "legacy-state-steps.transcript-directives",
      "legacy-state-steps.worker-placement-execution-mode",
      "legacy-state-steps.orphan-session-keys",
      "legacy-state-steps.shared-auth-store",
      "legacy-state-steps.delivery-queues",
      "legacy-state-steps.workspace-aliases",
      "legacy-state-steps.skill-workshop",
      "legacy-state-steps.acp-session-metadata",
      "a2ui-widgets",
      "former-agent-databases",
      "relative-session-stores",
      "update-history",
      "config-repairs",
      "config-flow",
    ]);
  });
});
