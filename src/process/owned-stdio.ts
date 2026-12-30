import type { Writable } from "node:stream";
import { formatErrorMessage } from "@openclaw/normalization-core/error-coercion";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { settlesWithin } from "../shared/settle-within.js";
import { recordUnobservedProcessExecution } from "./process-execution-witness.js";
import { createChildAdapter, type ChildAdapter } from "./supervisor/adapters/child.js";
import type {
  AwaitedStdoutConsumer,
  ProcessCleanupResult,
  SpawnSecretInput,
} from "./supervisor/types.js";

export type OwnedStdioProcess = ChildAdapter;

const relayStartupFailures = new WeakSet<Error>();

export function isOwnedStdioRelayFailure(error: unknown): boolean {
  return error instanceof Error && relayStartupFailures.has(error);
}

export class OwnedStdioCleanupError extends Error {}

export type OwnedStdioProcessOptions = {
  argv: string[];
  argv0?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  exactEnv?: true;
  windowsShell?: true;
  abortSignal?: AbortSignal;
  stderrDestination?: Writable;
  secretInput?: SpawnSecretInput;
  assertCurrent?: () => void;
  prepareTargetSpawn?: () => void | Promise<void>;
  terminateOnHostLoss?: true;
  stdoutConsumption?: "awaited";
};

export function createOwnedStdioProcess(
  params: OwnedStdioProcessOptions & { stdoutConsumption: "awaited" },
): Promise<OwnedStdioProcess & AwaitedStdoutConsumer>;
export function createOwnedStdioProcess(
  params: OwnedStdioProcessOptions,
): Promise<OwnedStdioProcess>;
export async function createOwnedStdioProcess(
  params: OwnedStdioProcessOptions,
): Promise<OwnedStdioProcess> {
  recordUnobservedProcessExecution();
  let startingRelay = process.platform !== "win32";
  let startupCleanup: Promise<{ failure?: unknown }> | undefined;
  try {
    const { adapter, ready } = await createChildAdapter({
      ...params,
      ownProcessTree: true,
      stdinMode: "pipe-open",
      onSpawnCleanup: (cleanup) => {
        startupCleanup = cleanup.then(
          () => ({}),
          (failure: unknown) => ({ failure }),
        );
      },
    });
    startingRelay = false;
    await ready;
    return adapter;
  } catch (error) {
    if (startingRelay && error instanceof Error) {
      relayStartupFailures.add(error);
    }
    if (!startupCleanup) {
      throw error;
    }
    const cleanupMs = resolveTimeoutMs("process.owned-stdio.startup-cleanup", 5_000);
    const cleanup = (await settlesWithin(startupCleanup, cleanupMs))
      ? await startupCleanup
      : { failure: new Error(`stdio startup cleanup did not settle within ${cleanupMs / 1000}s`) };
    if (!("failure" in cleanup)) {
      throw error;
    }
    throw new OwnedStdioCleanupError(
      `${formatErrorMessage(error)}; stdio startup cleanup also did not confirm closure, so restart the Gateway before retrying`,
      { cause: new AggregateError([error, cleanup.failure], formatErrorMessage(error)) },
    );
  }
}

export async function closeOwnedStdioProcess(
  process: OwnedStdioProcess,
  options: { graceMs?: number; force?: boolean } = {},
): Promise<ProcessCleanupResult | undefined> {
  const settled = Promise.allSettled([
    process.wait(),
    process.waitForExtinction?.() ??
      Promise.reject(new Error("stdio process cleanup cannot confirm descendant extinction")),
  ]);
  try {
    if (!options.force) {
      try {
        process.stdin?.end();
      } catch {
        process.kill("SIGTERM");
      }
      const graceMs =
        options.graceMs ?? resolveTimeoutMs("process.owned-stdio.close-owned-stdio-process", 2_000);
      if (!(await settlesWithin(settled, graceMs))) {
        process.kill("SIGTERM");
        if (!(await settlesWithin(settled, graceMs))) {
          process.kill("SIGKILL");
        }
      }
    } else {
      process.kill("SIGKILL");
    }
    const failure = (await settled).find(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    if (failure) {
      throw failure.reason;
    }
    return process.cleanupResult;
  } finally {
    process.dispose();
  }
}
