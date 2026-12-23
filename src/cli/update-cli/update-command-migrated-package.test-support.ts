import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, vi } from "vitest";
import { createConfigIO } from "../../config/io.js";
import * as nodeSqlite from "../../infra/node-sqlite.js";
import { createRetainedPackageSwap } from "../../infra/package-update-swap.test-support.js";
import { resolveSqliteDatabaseFilePath } from "../../infra/sqlite-database-admission.js";
import {
  createUpdateRun,
  finishUpdateRun,
  recordUpdateRunPhase,
} from "../../infra/update-run-ledger.js";
import * as childCommands from "../../process/exec-runner.js";
import { defaultRuntime } from "../../runtime.js";
import { OPENCLAW_STATE_SCHEMA_VERSION } from "../../state/openclaw-state-db-contract.js";
import { closeStateDatabaseForTest } from "../../test-utils/database-cleanup.js";
import { createCommandResult as processResult } from "../../test-utils/npm-spec-install-test-helpers.js";
import { expectNoCalls } from "../daemon-cli/lifecycle-assertions.test-support.js";
import type { UpdateCommandOptions } from "./shared.js";
import {
  finishParams,
  updateResult,
  updateStep,
} from "./update-command-maintenance-fixtures.test-support.js";
import type { MigratedUpdateFinalizationInput } from "./update-command-migrated-types.js";
import { continueMigratedUpdateInFreshProcess } from "./update-command-migrated.js";
import { readMigratedUpdateRunRow } from "./update-command-migrated.test-support.js";
import { taskRecovery } from "./update-command-post-update.test-support.js";
import {
  UpdateCommandFailure,
  UpdateCommandPendingRecoveryFailure,
} from "./update-command-result.js";
import { withUpdateCommandTerminalResult } from "./update-command-terminal.js";

export type MigratedPackageFinalizationCase = {
  pending: boolean;
  status: "ok" | "error" | "skipped";
  candidateStartAttempted?: boolean;
  backup?: boolean;
  windows?: boolean;
  handback?: boolean;
  completion?: "success" | "failure";
  restartPending?: boolean;
  recovered?: boolean;
  diagnostics?: "truncated" | "interrupted" | "incomplete";
};

export function observeMigratedStateOpens(databasePath: string, opened: string[]) {
  const location = nodeSqlite.resolveNodeSqliteLocation(databasePath);
  const open = nodeSqlite.openNodeSqliteDatabase;
  return vi.spyOn(nodeSqlite, "openNodeSqliteDatabase").mockImplementation((...args) => {
    if (nodeSqlite.resolveNodeSqliteLocation(resolveSqliteDatabaseFilePath(args[0])) === location) {
      opened.push(args[0]);
    }
    return open(...args);
  });
}

export function withMigratedTerminalResult(
  run: NonNullable<UpdateCommandOptions["run"]>,
  operation: () => ReturnType<typeof continueMigratedUpdateInFreshProcess>,
  onResult: UpdateCommandOptions["onResult"],
) {
  return withUpdateCommandTerminalResult(
    async (registerRun) => {
      registerRun(run);
      const result = await operation();
      if (result.preparedFailure) {
        throw result.preparedFailure;
      }
      return result;
    },
    { json: true, onResult },
  );
}

export async function expectMigratedPackageFinalization(
  base: string,
  {
    pending,
    status,
    candidateStartAttempted,
    backup,
    windows = false,
    handback = false,
    completion,
    restartPending,
    recovered = false,
    diagnostics,
  }: MigratedPackageFinalizationCase,
) {
  const exitCode = status === "error" ? 1 : 0;
  const reason =
    status === "ok"
      ? "updated"
      : status === "skipped"
        ? "gateway-readiness-unverified"
        : "doctor-failed";
  const { transaction, packageRoot } = await createRetainedPackageSwap(base);
  const env = { OPENCLAW_STATE_DIR: path.join(base, "state") };
  const runtime = path.join(env.OPENCLAW_STATE_DIR, "node-runtime");
  const selected = path.join(runtime, "current.previous");
  const retained = path.join(runtime, "releases", "2026.12.2-beta.1");
  if (completion || restartPending) {
    await fs.mkdir(retained, { recursive: true });
    await fs.symlink(retained, selected, process.platform === "win32" ? "junction" : "dir");
  }
  const run = {
    runId: createUpdateRun({ trigger: "cli" }, { env }).runId,
    env,
    activationTimeoutMs: 90_000,
    ...(restartPending
      ? { completionOwner: "gateway-restart" as const, gatewayRestartRequired: true as const }
      : {}),
  };
  const configSnapshot = await createConfigIO({ env, observe: false }).readConfigFileSnapshot();
  const windowsRecovery = taskRecovery();
  const settlePackage = transaction.complete.bind(transaction);
  const complete = vi.spyOn(transaction, "complete");
  const rollback = vi.spyOn(transaction, "rollback");
  vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
  const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  const stderrChunks: Buffer[] = [];
  if (diagnostics) {
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      return false;
    });
  }
  const progress = Buffer.from("finalizing 🦊\n");
  const cancellation = Buffer.from("finalizer interrupted\n");
  const padding = diagnostics === "truncated" ? "x".repeat(1024 * 1024) : "";
  const incomplete = Buffer.from([0xf0, 0x9f]);
  const expectedProgress = Buffer.concat([
    progress,
    Buffer.from(padding),
    ...(diagnostics === "incomplete" ? [incomplete] : []),
  ]);
  let observedProgress = Buffer.alloc(0);
  const onResult = vi.fn();
  const expectPublished = (expectedStatus: string) => {
    expect(stdout).toHaveBeenCalledExactlyOnceWith("candidate finalization result\n");
    expect(onResult).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ status: expectedStatus }),
    );
  };
  if (recovered) {
    windowsRecovery.complete.mockImplementationOnce(async () => {
      expectNoCalls(stdout, onResult);
    });
  }
  let candidateRow: unknown;
  const oldRuntimeOpens: string[] = [];
  const databasePath = path.join(env.OPENCLAW_STATE_DIR, "state", "openclaw.sqlite");
  const readCandidateRow = () => readMigratedUpdateRunRow(databasePath, run.runId);
  if (completion) {
    complete.mockImplementation(async (...args) => {
      expect.soft([stdout.mock.calls, onResult.mock.calls]).toEqual([[], []]);
      if (completion === "failure") {
        throw new Error("fixture package completion unavailable");
      }
      return await settlePackage(...args);
    });
  }
  vi.spyOn(childCommands, "runUtf8CommandBuffersWithTimeout").mockImplementation(
    async (_argv, options) => {
      if (typeof options === "number" || typeof options.input !== "string") {
        throw new Error("Expected serialized finalization input");
      }
      const input: MigratedUpdateFinalizationInput = JSON.parse(options.input);
      expect(input.params).not.toHaveProperty("databaseBackup");
      expect(input.params.deferNodeRuntimeSelection).toBe(true);
      if (diagnostics) {
        expect(options.onOutputChunk?.(progress.subarray(0, 12), "stderr")).toBeUndefined();
        expect(options.onOutputChunk?.(progress.subarray(12), "stderr")).toBeUndefined();
        if (padding) {
          options.onOutputChunk?.(Buffer.from(padding), "stderr");
        }
        if (diagnostics === "incomplete") {
          options.onOutputChunk?.(incomplete, "stderr");
        }
        observedProgress = Buffer.concat(stderrChunks);
        const captured = Buffer.concat([expectedProgress, cancellation]);
        const tail = captured.subarray(-1024 * 1024);
        return {
          ...processResult({ code: 124, killed: true, termination: "timeout" }),
          stdout: Buffer.alloc(0),
          stderr: tail,
          windowsEncoding: null,
          stderrTruncatedBytes: captured.byteLength - tail.byteLength,
          cleanup: "cooperative",
        };
      }
      const result = {
        ...input.params.result,
        status,
        reason,
        runId: run.runId,
        recovery: recovered
          ? { serviceRestartSafe: true, version: "2.0.0", service: "healthy" }
          : undefined,
        steps: pending
          ? [
              updateStep("gateway verification", {
                cwd: packageRoot,
                durationMs: 90_000,
                exitCode: 0,
                termination: "timeout",
                advisory: {
                  kind: "recoverable-maintenance",
                  message:
                    "Gateway is still starting after 90000ms; left running with readiness unverified.",
                },
              }),
            ]
          : [],
      };
      if (restartPending) {
        recordUpdateRunPhase(run.runId, "restarting", undefined, { env });
      } else {
        finishUpdateRun(
          run.runId,
          {
            status: status === "ok" ? "succeeded" : status === "skipped" ? "skipped" : "failed",
            reason,
          },
          { env },
        );
      }
      if (completion) {
        candidateRow = readCandidateRow();
        await closeStateDatabaseForTest();
        const migrated = new DatabaseSync(databasePath);
        migrated.exec(`PRAGMA user_version = ${OPENCLAW_STATE_SCHEMA_VERSION + 1}`);
        migrated.close();
        observeMigratedStateOpens(databasePath, oldRuntimeOpens);
      }
      await fs.writeFile(
        input.resultPath,
        JSON.stringify({
          result,
          exitCode,
          ...(restartPending ? { restartRunId: run.runId } : { terminalRunId: run.runId }),
          candidateStartAttempted,
        }),
      );
      return {
        ...processResult(),
        stdout: Buffer.from("candidate finalization result\n"),
        stderr: Buffer.alloc(0),
        windowsEncoding: null,
        cleanup: "normal",
      };
    },
  );

  let continuedResult: Awaited<ReturnType<typeof continueMigratedUpdateInFreshProcess>> | undefined;
  const continueUpdate = async () =>
    (continuedResult = await continueMigratedUpdateInFreshProcess(
      finishParams({
        result: updateResult({ root: packageRoot }),
        root: packageRoot,
        configSnapshot,
        opts: { json: true, run, ...(completion || restartPending ? { tag: "2.0.0" } : {}) },
        preManagedServiceStop: {
          stopped: true,
          inspected: true,
          runtimeInspected: true,
          running: true,
          serviceEnv: env,
          windowsTaskAutoStartRecovery: windows ? windowsRecovery : undefined,
        },
        packageTransaction: transaction,
        databaseBackup: backup
          ? {
              directory: path.join(transaction.backupRoot, "databases"),
              databases: [],
              missingPaths: [],
              sourcePaths: [],
              sourceGenerations: {},
              warnings: [],
            }
          : undefined,
        packageUpdateNodeRunner: process.execPath,
        updateStepTimeoutMs: 90_000,
      }),
      [],
    ));
  const operation = diagnostics
    ? continueUpdate()
    : withMigratedTerminalResult(run, continueUpdate, onResult);
  const settled = await operation.catch((error: unknown) => error);
  if (restartPending) {
    expect(readCandidateRow()).toMatchObject({ status: "running", phase: "restarting" });
    expect(await fs.realpath(selected)).toBe(await fs.realpath(retained));
  }
  if (diagnostics) {
    expect(observedProgress).toEqual(expectedProgress);
    expect(Buffer.concat(stderrChunks)).toEqual(Buffer.concat([expectedProgress, cancellation]));
    expect(settled).toBeInstanceOf(Error);
    expectNoCalls(stdout, onResult, complete, rollback);
    await expect(fs.access(transaction.backupRoot)).resolves.toBeUndefined();
    return;
  }
  if (completion) {
    expect.soft(readCandidateRow()).toEqual(candidateRow);
    expect.soft(candidateRow).toMatchObject({ status: "succeeded", reason: "updated" });
    expect.soft(oldRuntimeOpens).toEqual([]);
    expect(rollback).not.toHaveBeenCalled();
    if (completion === "failure") {
      expect(await fs.realpath(selected)).toBe(await fs.realpath(retained));
      expect.soft(settled).toBeInstanceOf(UpdateCommandPendingRecoveryFailure);
      expect.soft(settled).toMatchObject({
        cause: { result: { reason: "package-backup-retention-failed" } },
      });
      expectNoCalls(stdout, onResult);
      await expect(fs.access(transaction.backupRoot)).resolves.toBeUndefined();
    } else {
      await expect(fs.lstat(selected)).rejects.toMatchObject({ code: "ENOENT" });
      expect((await fs.stat(retained)).isDirectory()).toBe(true);
      expect(settled).toMatchObject({ exitCode: 0, result: { status: "ok" } });
      expectPublished("ok");
    }
    return;
  }
  if (exitCode !== 0 && !handback) {
    expect(settled).toBeInstanceOf(UpdateCommandFailure);
    expect(settled).not.toBeInstanceOf(UpdateCommandPendingRecoveryFailure);
  } else {
    expect(settled).toBe(continuedResult);
  }
  const outcome = continuedResult!;
  expect(outcome).toMatchObject({ exitCode, result: { status, reason } });
  expect(outcome.candidateStartAttempted).toBe(candidateStartAttempted);
  expect(outcome.databaseRollbackAvailable).toBe(handback ? true : undefined);
  if (handback) {
    expectNoCalls(stdout, onResult);
  } else {
    expectPublished(status);
  }
  if (pending || handback || restartPending) {
    expect(complete).not.toHaveBeenCalled();
  } else {
    expect(complete).toHaveBeenCalledExactlyOnceWith(
      { activationVerified: false },
      expect.any(Function),
    );
  }
  expect(rollback).not.toHaveBeenCalled();
  if (windows) {
    expect(windowsRecovery.complete).toHaveBeenCalledWith(pending || recovered);
    expect(windowsRecovery.complete).not.toHaveBeenCalledWith(!(pending || recovered));
  } else {
    expect(windowsRecovery.complete).not.toHaveBeenCalled();
  }
  await expect(
    fs.readFile(path.join(transaction.backupRoot, "package.json"), "utf8"),
  ).resolves.toContain('"version":"1.0.0"');
  await expect(fs.readFile(path.join(packageRoot, "package.json"), "utf8")).resolves.toContain(
    '"version":"2.0.0"',
  );
  if (handback) {
    await expect(transaction.rollback(() => {})).resolves.toMatchObject({ exitCode: 0 });
    await expect(fs.readFile(path.join(packageRoot, "package.json"), "utf8")).resolves.toContain(
      '"version":"1.0.0"',
    );
  }
}
