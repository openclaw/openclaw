import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import "../test-utils/prepare-compiled-subprocesses.js";
import {
  assertManagedHandoffTestConsumer,
  createManagedHandoffTestBinding,
} from "../../test/helpers/managed-handoff-isolation.js";
import { withUpdateCommandExecutor } from "../cli/update-cli/update-command-executor.js";
import { useExecutorFixture } from "../cli/update-cli/update-command-executor.test-support.js";
import { runUtf8CommandWithTimeout } from "../process/exec.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { readPackageVersion } from "./package-json.js";
import { runtimeProcessEntrypoints } from "./runtime-process-entrypoints.js";
import { resolveRuntimeWorkerArgv, resolveRuntimeWorkerUrl } from "./runtime-worker-url.js";
import { UPDATE_RUN_ID_ENV } from "./update-control-plane-sentinel.js";
import { readBuiltGatewayBuildId } from "./update-git-runtime.js";
import { createUpdatePackageRuntime } from "./update-package-runtime.test-support.js";
import type { PluginCohortRecovery } from "./update-plugin-cohort-schema.js";
import { createUpdateRun } from "./update-run-ledger.js";
import type { UpdateRecoveryRecord } from "./update-run-recovery-schema.js";
import {
  beginPluginCohortRecovery,
  loadPluginCohortRecovery,
} from "./update-run-recovery-store.js";

const fixture = useExecutorFixture("post-ready-cohort-commit-");

it.each([false, true])(
  "the real commit worker requires current native custody and the actual candidate build (wrong build=%s)",
  async (wrongBuild) => {
    const { root: installKey, control } = fixture();
    const binding = createManagedHandoffTestBinding(control);
    // The prepared generation deliberately is not an installation root. Copy its
    // actual graph and build metadata together so checkout dist cannot supply the
    // expected identity while a different compiled generation executes the guard.
    const { root: runtimeRoot } = createUpdatePackageRuntime((prefix) =>
      fs.mkdtempSync(path.join(installKey, prefix)),
    );
    const worker = resolveRuntimeWorkerUrl({
      ...runtimeProcessEntrypoints.updateMigratedFinalize,
      root: runtimeRoot,
    });
    const version = await readPackageVersion(runtimeRoot);
    if (!version) {
      throw new Error("Commit worker fixture has no package version");
    }
    const buildId = await readBuiltGatewayBuildId(runtimeRoot);
    if (!buildId) {
      throw new Error("Commit worker fixture has no compiled build identity");
    }
    await withOpenClawTestState(
      { label: "post-ready-cohort-commit", env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" } },
      async (state) => {
        await state.writeConfig({ plugins: { enabled: false } });
        const temporary = state.path("tmp");
        fs.mkdirSync(temporary, { mode: 0o1700 });
        const { runId } = createUpdateRun({ trigger: "api" }, { env: state.env });
        const reservation: UpdateRecoveryRecord = {
          runId,
          transactionId: randomUUID(),
          revision: 0,
          claimId: randomUUID(),
          claimKind: "initial",
          handoff: null,
          source: { stateDir: state.stateDir, configPath: state.configPath },
          from: {
            root: installKey,
            nodePath: process.execPath,
            version: "2026.10.8",
            buildId: "prior",
          },
          to: {
            root: runtimeRoot,
            nodePath: process.execPath,
            version,
            buildId: wrongBuild ? "unmatched-fixture-build" : buildId,
          },
          createdAtMs: 1,
          updatedAtMs: 1,
          effects: [],
          restore: null,
          verification: null,
          primaryFailure: null,
        };
        const cohort: PluginCohortRecovery = {
          runId,
          transactionId: reservation.transactionId,
          revision: 0,
          disposition: "pending",
          installKey,
          priorArtifacts: [],
          artifacts: [],
          publications: [],
          settledPublications: 0,
        };
        beginPluginCohortRecovery(reservation, cohort, { assertCurrent() {} }, { env: state.env });
        const invoke = () =>
          runUtf8CommandWithTimeout(
            [
              process.execPath,
              // Native type stripping loads the binding without tsx's esbuild
              // child, so process-tree cleanup measures the compiled worker.
              binding.nodeOption,
              ...resolveRuntimeWorkerArgv(worker),
              "--commit-plugin-cohort",
            ],
            {
              cwd: runtimeRoot,
              baseEnv: {},
              env: {
                ...state.env,
                TMPDIR: temporary,
                TMP: temporary,
                TEMP: temporary,
                [UPDATE_RUN_ID_ENV]: runId,
              },
              input: JSON.stringify({ runId, transactionId: cohort.transactionId, installKey }),
              timeoutMs: 30_000,
              killProcessTree: true,
              requireProcessTreeExtinction: true,
              maxOutputBytes: { stdout: 64 * 1024, stderr: 64 * 1024 },
            },
          );
        if (!wrongBuild) {
          await withUpdateCommandExecutor(randomUUID(), async (executor) => {
            await executor.enter(installKey);
            const blocked = await invoke();
            expect(blocked.code).not.toBe(0);
            expect(blocked.cleanup).toBe("normal");
            expect(blocked.termination).toBe("exit");
            expect(blocked.stderr).toContain("Another update executor owns this installation");
            assertManagedHandoffTestConsumer(binding, blocked.pid, runtimeRoot);
            expect(loadPluginCohortRecovery(runId, { env: state.env })).toBeDefined();
          });
        }
        const result = await invoke();
        expect(result.cleanup, JSON.stringify(result)).toBe("normal");
        expect(result.termination).toBe("exit");
        if (wrongBuild) {
          expect(result.code).not.toBe(0);
          expect(result.stderr).toContain("candidate version and build");
          expect(loadPluginCohortRecovery(runId, { env: state.env })?.cohort.disposition).toBe(
            "pending",
          );
        } else {
          expect(result.code, result.stderr).toBe(0);
          assertManagedHandoffTestConsumer(binding, result.pid, runtimeRoot);
          expect(JSON.parse(result.stdout)).toEqual({
            runId,
            transactionId: cohort.transactionId,
            configPaths: [],
          });
          expect(loadPluginCohortRecovery(runId, { env: state.env })).toBeUndefined();
        }
      },
    );
  },
);
