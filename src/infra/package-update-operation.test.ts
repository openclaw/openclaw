import fs from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { withTestDir } from "../test-helpers/temp-dir.js";
import { runGlobalPackageUpdateSteps } from "./package-update-steps.js";
import {
  createNpmUpdateOptions,
  packageUpdateStepResult,
  stagedNpmPrefix,
  writePackageRoot,
} from "./package-update-steps.test-support.js";
import { prepareUpdateFailureReport } from "./update-failure-report-prepare.js";
import { failedUpdateRun } from "./update-failure-report.test-support.js";
import { updateRunStepsFromResultStep } from "./update-run-step.js";
import { normalizeFallbackFailureReason } from "./update-runner-command.js";

it.each(["package-install", "package-verify"])("reports EBUSY from %s", async (operation) => {
  await withTestDir({ prefix: "openclaw-update-operation-" }, async (base) => {
    const root = path.join(base, "lib", "node_modules");
    const live = path.join(root, "openclaw");
    await writePackageRoot(live, "1.0.0");
    const failure = Object.assign(new Error("EBUSY token=fixture-private-token"), {
      code: "EBUSY",
      path: live,
    });
    const result = await runGlobalPackageUpdateSteps({
      ...createNpmUpdateOptions(root),
      async runStep(step) {
        if (operation === "package-install") {
          throw failure;
        }
        await writePackageRoot(
          path.join(stagedNpmPrefix(step.argv), "lib/node_modules/openclaw"),
          "2.0.0",
        );
        return packageUpdateStepResult(step);
      },
      async validateCandidate() {
        throw failure;
      },
    });
    expect(result.failedStep).toMatchObject({
      name: operation,
      failureFacts: expect.arrayContaining([
        expect.objectContaining({ check: operation, code: "EBUSY" }),
      ]),
    });
    const reason = result.reason ?? normalizeFallbackFailureReason(result.failedStep!.name);
    expect(reason).toBe("global-install-failed");
    const report = await prepareUpdateFailureReport(
      failedUpdateRun({
        reason,
        target: { kind: "package", installationMethod: "npm-global" },
        steps: result.steps.flatMap(updateRunStepsFromResultStep),
      }),
      { env: {}, stateDir: base },
    );
    expect(report.title).toContain(`Update failure: ${operation} (`);
    expect(report.body).toContain(`Failing check ${operation} (EBUSY)`);
    expect(report.body).not.toContain("fixture-private-token");
    expect(report.body).not.toContain(base);
    expect(result.recovery).toEqual({ serviceRestartSafe: true, version: "1.0.0" });
    expect(await fs.readdir(root)).toEqual(["openclaw"]);
  });
});
