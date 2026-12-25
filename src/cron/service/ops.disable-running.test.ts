import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createDueIsolatedJob,
  setupCronRegressionFixtures,
} from "../../../test/helpers/cron/service-regression-fixtures.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { createTestCronOperatorSource } from "../execution-context.test-support.js";
import { retireActiveCronTaskRunTracking } from "./active-run-cancellation.js";
import { resolveCronOperatorExecutionRevision } from "./jobs-tool-policy.js";
import { stop } from "./ops-lifecycle.js";
import { update } from "./ops-mutations.js";
import { run } from "./ops-run.js";
import { createCronRunFixture, createHeldCronRunner } from "./ops.test-support.js";

const fixtures = setupCronRegressionFixtures({ prefix: "cron-disable-running-" });
let profiles: OpenClawTestState | undefined;
let owners: { alice: string; bob: string };
beforeEach(async () => {
  profiles = await createOpenClawTestState({ scenario: "minimal" });
  owners = {
    alice: ensureProfileForEmail("alice@example.test").id,
    bob: ensureProfileForEmail("bob@example.test").id,
  };
});
afterEach(async () => {
  await profiles?.cleanup();
});

it.each([
  { enabled: false, patch: { enabled: false }, reason: "Cron job disabled by operator." },
  { enabled: false, patch: { ownerProfileId: "bob" }, reason: "Cron job ownership transferred." },
  { enabled: true, patch: { ownerProfileId: "bob" }, reason: "Cron job ownership transferred." },
])(
  "cancels an active job on $patch (enabled=$enabled), but not a display edit",
  async ({ enabled, patch, reason }) => {
    const nowMs = Date.parse("2026-02-06T10:05:00.000Z");
    const job = createDueIsolatedJob({
      id: "paused-force-disable",
      nowMs,
      nextRunAtMs: nowMs + 3_600_000,
    });
    job.enabled = enabled;
    job.ownerProfileId = owners.alice;
    const { snapshot } = createTestCronOperatorSource("agent:main:main").source;
    const source = {
      version: 1 as const,
      kind: "gateway" as const,
      agentId: "main",
      sourceRunId: "operator-run",
      snapshot: { ...snapshot, profileId: owners.alice },
    };
    const held = createHeldCronRunner();
    const { state, readJob } = await createCronRunFixture(fixtures.makeStorePath().storePath, job, {
      runIsolatedAgentJob: held.runner,
    });
    const running = run(state, job.id, "force");
    try {
      await held.started;
      const signal = held.runner.mock.calls[0]?.[0].abortSignal;
      expect(signal).toBeDefined();
      await update(state, job.id, {
        description: "Manually running",
        ownerProfileId: owners.alice,
      });
      expect(signal?.aborted).toBe(false);

      retireActiveCronTaskRunTracking();
      await update(
        state,
        job.id,
        "ownerProfileId" in patch ? { ownerProfileId: owners.bob } : patch,
      );
      if (enabled && "ownerProfileId" in patch) {
        expect(signal?.aborted).toBe(false);
        const offered = await readJob();
        expect(offered).toMatchObject({
          ownerProfileId: owners.alice,
          pendingOwnerProfileId: owners.bob,
          enabled: true,
        });
        if (!offered) {
          throw new Error("offered job missing");
        }
        await update(
          state,
          job.id,
          { ownerProfileId: owners.bob },
          {
            expectedOfferedOwner: owners.bob,
            operatorSourceCaptured: true,
            operatorSource: { ...source, snapshot: { ...snapshot, profileId: owners.bob } },
            operatorSourceExecutionRevision: resolveCronOperatorExecutionRevision(offered),
          },
        );
        expect(await readJob()).toMatchObject({ ownerProfileId: owners.bob, enabled: true });
      }
      expect(signal?.aborted).toBe(true);
      expect(signal?.reason).toBe(reason);
      await running;
      expect((await readJob())?.state.runningAtMs).toBeDefined();
      held.release.resolve({ status: "ok" });
      await vi.waitFor(async () => expect((await readJob())?.state.runningAtMs).toBeUndefined());
      if ("enabled" in patch) {
        const previousRuns = held.runner.mock.calls.length;
        await update(
          state,
          job.id,
          { enabled: true },
          {
            operatorSource: source,
            operatorSourceCaptured: true,
            operatorSourceExecutionRevision: resolveCronOperatorExecutionRevision(job),
          },
        );
        expect(signal?.aborted).toBe(true);
        expect(held.runner).toHaveBeenCalledTimes(previousRuns);
        await expect(run(state, job.id, "force")).resolves.toMatchObject({ ran: true });
        expect(held.runner).toHaveBeenCalledTimes(previousRuns + 1);
      }
    } finally {
      held.release.resolve({ status: "ok" });
      await running;
      stop(state);
    }
  },
);
