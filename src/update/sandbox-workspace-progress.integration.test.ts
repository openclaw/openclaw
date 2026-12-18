import { expect, it } from "vitest";
import { acquireSandboxGatewayOwner } from "../agents/sandbox/registry.test-support.js";
import { getUpdateRunAsync } from "../infra/update-run-reader.js";
import { createUpdateRunAsync, finishUpdateRunAsync } from "../infra/update-run-write.async.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { VERSION } from "../version.js";
import { createSandboxWorkspaceUpdateReporter } from "./sandbox-workspace-progress.js";
import { writeTrial } from "./store.js";

it("keeps post-core workspace progress on its original successful update", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    using owner = acquireSandboxGatewayOwner(state.stateDir);
    owner.assertCurrent();
    const run = await createUpdateRunAsync({ trigger: "cli" });
    await writeTrial({
      v: 2,
      runId: run.runId,
      phase: "committed",
      target: "releases/current/openclaw",
      previous: "releases/previous/openclaw",
      version: VERSION,
      createdAt: Date.now(),
      attempts: 1,
    });
    const context = captureOpenClawStateWorkerContext();
    const report = await createSandboxWorkspaceUpdateReporter(context);
    expect(report).toBeDefined();
    await report?.({ state: "pending", completed: 0, remaining: 1, warnings: [] });
    await finishUpdateRunAsync(run.runId, { status: "succeeded" });
    await report?.({
      state: "blocked",
      completed: 0,
      remaining: 1,
      warnings: ["Restore original engine"],
    });
    let stored = await getUpdateRunAsync(run.runId);
    expect(stored?.status).toBe("succeeded");
    expect(stored?.steps.find((step) => step.step === "sandbox-workspaces")).toMatchObject({
      status: "in_progress",
      detail: expect.stringContaining("Restore original engine"),
    });
    await report?.({ state: "completed", completed: 1, remaining: 0, warnings: [] });
    stored = await getUpdateRunAsync(run.runId);
    const finished = stored?.steps.find((step) => step.step === "sandbox-workspaces");
    expect(stored?.status).toBe("succeeded");
    expect(finished).toMatchObject({ status: "completed", endedAtMs: expect.any(Number) });
    expect(await createSandboxWorkspaceUpdateReporter(context)).toBeUndefined();
    expect(
      (await getUpdateRunAsync(run.runId))?.steps.find(
        (step) => step.step === "sandbox-workspaces",
      ),
    ).toEqual(finished);
  });
});
