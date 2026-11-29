import { expect, it, onTestFinished, vi } from "vitest";
import * as sqlite from "../../infra/node-sqlite.js";
import { createUpdateRun } from "../../infra/update-run-ledger.js";
import { createTempHomeEnv } from "../../test-utils/temp-home.js";
import { withMockedPlatform } from "../../test-utils/vitest-spies.js";
import { executeMutableUpdate } from "./update-command-execution.js";
import {
  bindExecutionGuards,
  executionParams,
  mocks,
  successfulUpdate,
} from "./update-command-execution.test-support.js";
import * as schema from "./update-command-schema.js";

export function registerExecutionTimeoutTests() {
  it.each([
    { remaining: 95_000, refused: true },
    { remaining: 900_000, refused: false },
    { remaining: undefined, refused: false },
  ])(
    "preserves the serving Windows Gateway before a package switch ($remaining ms)",
    async ({ remaining, refused }) => {
      const params = executionParams("package");
      const captureOriginal = vi.fn(async () => {}).mockName("captureOriginal");
      if (refused) {
        const home = await createTempHomeEnv("windows-activation-budget-");
        onTestFinished(home.restore);
        const { runId } = createUpdateRun({ trigger: "cli" });
        params.opts.run = { runId, env: process.env, captureOriginal };
        // Service selection uses Windows semantics. The real SQLite ledger still
        // opens its file through the host VFS, including the readiness receipt.
        const host = process.platform;
        const { resolveExistingSqliteFileUri } = sqlite;
        vi.spyOn(sqlite, "resolveExistingSqliteFileUri").mockImplementation((file) =>
          resolveExistingSqliteFileUri(file, host),
        );
      }
      vi.spyOn(schema, "captureUpdateActivationSchemas").mockResolvedValue({
        previousSchemaVersions: undefined,
        schemaVersions: undefined,
        pendingMigrations: [],
      });
      mocks.runPackageUpdate.mockImplementation(async ({ beforeActivate }) => {
        await withMockedPlatform("win32", () => beforeActivate());
        return successfulUpdate;
      });
      const execution = await executeMutableUpdate(
        await bindExecutionGuards({
          ...params,
          timeoutMs: remaining,
          retainedRuntimeDurationMs: 147_000,
          shouldRestart: false,
        }),
      );
      expect(execution?.mutationStarted, JSON.stringify(execution?.result)).toBe(!refused);
      expect(mocks.serviceStopped).toBe(!refused);
      if (refused) {
        expect(execution?.result.reason, JSON.stringify(execution?.result)).toBe(
          "insufficient-activation-budget",
        );
        expect(mocks.maybeRestartService).not.toHaveBeenCalled();
        expect(captureOriginal).not.toHaveBeenCalled();
      }
    },
  );
  it.each(
    (["package", "git"] as const).flatMap((kind) =>
      [undefined, 30_000].map((timeoutMs) => ({ kind, timeoutMs })),
    ),
  )(
    "preserves aggregate work intent at $kind activation ($timeoutMs)",
    async ({ kind, timeoutMs }) => {
      // No installed service is part of this routing-only fixture. Retained-service
      // readiness and admitted-executor ownership are exercised by dedicated cases.
      mocks.maybeStopService.mockResolvedValue({
        stopped: false,
        inspected: true,
        runtimeInspected: true,
        running: false,
      });
      mocks.runPackageUpdate.mockImplementation(async ({ beforeActivate }) => {
        await beforeActivate();
        return successfulUpdate;
      });
      mocks.runGitUpdate.mockImplementation(
        async (
          params: Parameters<typeof import("./update-command-git.js").updateGitInstall>[0],
        ) => {
          if (!params.inspectGitTarget || !params.beforeGitMutation) {
            throw new Error("Expected both real Git admission callbacks");
          }
          const target = { schemaVersions: { state: 15, agent: 19 } };
          await params.inspectGitTarget(target);
          await params.beforeGitMutation(target);
          return { ...successfulUpdate, mode: "git" };
        },
      );

      const execution = await executeMutableUpdate(
        await bindExecutionGuards({
          ...executionParams(kind),
          timeoutMs,
          updateStepTimeoutMs: timeoutMs ?? 30 * 60_000,
        }),
      );

      expect(execution?.result.status, JSON.stringify(execution?.result)).toBe("ok");
      if (kind === "package") {
        expect(mocks.runPackageUpdate).toHaveBeenCalledWith(
          expect.objectContaining({
            timeoutMs: timeoutMs ?? 30 * 60_000,
            workTimeoutMs: timeoutMs ?? null,
          }),
        );
      }
      expect(execution?.mutationStarted).toBe(true);
      expect(mocks.prepareMutableUpdate).toHaveBeenCalledTimes(2);
      expect(mocks.prepareMutableUpdate.mock.calls.at(-1)?.[1]).toBe(timeoutMs);
    },
  );
}
