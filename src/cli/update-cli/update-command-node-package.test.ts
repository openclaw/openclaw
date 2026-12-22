import "./update-command-execution.test-support.js";
import { expect, it, vi } from "vitest";
import { createPnpmTarget } from "../../infra/package-update-steps.test-support.js";
import type { PackageUpdateTransaction } from "../../infra/package-update-swap-contract.js";
import { createUpdateRun, getUpdateRun } from "../../infra/update-run-ledger.js";
import { ABANDONED_UPDATE_RUN_MS } from "../../infra/update-run-timeouts.js";
import { createTempHomeEnv } from "../../test-utils/temp-home.js";
import { readTrial, writeTrial, type Trial } from "../../update/store.js";
import * as cohort from "./update-command-cohort.js";
import { executeNodePackageUpdate } from "./update-command-execution.js";
import type { PackageInstallUpdateParams } from "./update-command-package.js";
import { recordUpdatePackageCompletion } from "./update-command-terminal.js";

const { bindExecutionGuards, executionParams, mocks, successfulUpdate } =
  await import("./update-command-execution.test-support.js");

it.each(["recent", "abandoned"] as const)(
  "checks a %s Gateway trial before activating a staged pnpm package",
  async (age) => {
    const home = await createTempHomeEnv("node-package-activation-");
    try {
      const params = executionParams("package");
      const target = createPnpmTarget("/opt", params.root);
      const clock =
        age === "abandoned"
          ? vi.spyOn(Date, "now").mockReturnValue(Date.now() - ABANDONED_UPDATE_RUN_MS - 1_000)
          : undefined;
      const trial: Trial = {
        v: 2,
        runId: createUpdateRun({ trigger: "cli" }).runId,
        phase: "pending",
        target: "releases/staged/openclaw",
        previous: params.root,
        version: "1.0.1",
        createdAt: 0,
        attempts: 0,
      };
      clock?.mockRestore();
      await writeTrial(trial);
      params.opts.run = {
        runId: createUpdateRun({ trigger: "cli" }).runId,
        env: process.env,
        nodeOnlyTrial: trial,
      };
      params.opts.restart = params.shouldRestart = false;
      vi.spyOn(cohort, "createUpdateCommandRollbackCapture").mockResolvedValue({
        observeCandidate: async () => {},
        capture: async () => undefined,
      });
      const transaction: PackageUpdateTransaction = {
        backupRoot: "/backup",
        rollback: vi.fn(),
        complete: vi.fn(async () => {}),
      };
      const run = vi.fn(async (install: PackageInstallUpdateParams) => {
        await install.beforeActivate();
        await install.onTransaction(transaction);
        return { ...successfulUpdate, mode: "pnpm" as const };
      });
      const guarded = await bindExecutionGuards(params);
      guarded.executionGuards.recordPhase = vi.fn();
      const execution = await executeNodePackageUpdate({
        ...guarded,
        updateInstallKind: "package",
        packageInstallTarget: target,
        stagedPackage: { root: "/staged", run, close: vi.fn() },
      });
      expect(run).toHaveBeenCalledOnce();
      expect(run.mock.calls[0]?.[0].installTarget).toBe(target);
      expect(run.mock.calls[0]?.[0].installSpec).toBe(params.packageInstallSpec);
      expect(mocks.runPackageUpdate).not.toHaveBeenCalled();
      expect(await readTrial()).toEqual(trial);
      if (age === "recent") {
        expect(execution).toMatchObject({
          mutationStarted: false,
          result: { status: "error", reason: "update-running" },
        });
        expect(mocks.serviceStopped).toBe(false);
        return;
      }
      if (!execution) {
        throw new Error("Missing activation result");
      }
      expect(execution.result).toMatchObject({ status: "ok" });
      await recordUpdatePackageCompletion(
        { ...params, packageTransaction: execution.packageTransaction },
        execution.result,
        () => {},
      );
      expect(await readTrial()).toBeNull();
      expect(getUpdateRun(trial.runId)).toMatchObject({ status: "failed", reason: "interrupted" });
    } finally {
      await home.restore();
    }
  },
);
