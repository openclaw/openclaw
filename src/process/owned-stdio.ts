import nodeProcess from "node:process";
import type { Writable } from "node:stream";
import { formatErrorMessage } from "@openclaw/normalization-core/error-coercion";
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
    const cleanup = (await settlesWithin(startupCleanup, 5_000))
      ? await startupCleanup
      : { failure: new Error("stdio startup cleanup did not settle within 5s") };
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
  const groupLeaderPid =
    nodeProcess.platform !== "win32" ? (process.memoryRootPid ?? process.pid) : undefined;
  const settled = Promise.allSettled([
    process.wait(),
    process.waitForExtinction?.() ??
      Promise.reject(new Error("stdio process cleanup cannot confirm descendant extinction")),
  ]);
  const graceMs = options.graceMs ?? 2_000;
  try {
    let settledWithinGrace: boolean;
    if (!options.force) {
      try {
        process.stdin?.end();
      } catch {
        process.kill("SIGTERM");
      }
      settledWithinGrace = await settlesWithin(settled, graceMs);
      if (!settledWithinGrace) {
        process.kill("SIGTERM");
        settledWithinGrace = await settlesWithin(settled, graceMs);
        if (!settledWithinGrace) {
          process.kill("SIGKILL");
          settledWithinGrace = await settlesWithin(settled, graceMs);
        }
      }
    } else {
      process.kill("SIGKILL");
      settledWithinGrace = await settlesWithin(settled, graceMs);
    }
    if (!settledWithinGrace && groupLeaderPid) {
      try {
        nodeProcess.kill(-groupLeaderPid, "SIGKILL");
      } catch {}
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
