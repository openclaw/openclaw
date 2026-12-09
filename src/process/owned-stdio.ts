import type { Writable } from "node:stream";
import { formatErrorMessage } from "@openclaw/normalization-core/error-coercion";
import { isPidDefinitelyDead } from "../shared/pid-alive.js";
import { settlesWithin } from "../shared/settle-within.js";
import { recordUnobservedProcessExecution } from "./process-execution-witness.js";
import { createChildAdapter } from "./supervisor/adapters/child.js";
import { isOwnedProcessGroupGone } from "./supervisor/service-child-group-ownership.js";
import type {
  AwaitedStdoutConsumer,
  ProcessCleanupResult,
  SpawnProcessAdapter,
  SpawnSecretInput,
} from "./supervisor/types.js";

export type OwnedStdioProcess = SpawnProcessAdapter<NodeJS.Signals | null> &
  Required<Pick<SpawnProcessAdapter<NodeJS.Signals | null>, "onExit" | "onError">>;

export class OwnedStdioCleanupError extends Error {}

export type OwnedStdioProcessOptions = {
  argv: string[];
  argv0?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  exactEnv?: true;
  /** Preserve the configured Windows wrapper's shipped Node shell launch contract. */
  windowsShell?: true;
  abortSignal?: AbortSignal;
  /** Consume stderr through a native pipe instead of callback observation. */
  stderrDestination?: Writable;
  secretInput?: SpawnSecretInput;
  assertCurrent?: () => void;
  prepareTargetSpawn?: () => void | Promise<void>;
  /** Require explicit stdin.end(); host loss kills the child before input EOF. */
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
    await ready;
    return adapter;
  } catch (error) {
    if (!startupCleanup) {
      throw error;
    }
    // Spawn admission can fail while the process owner is still reclaiming a
    // loaded native process tree. Keep the uncertainty boundary bounded, but
    // allow the same shutdown window used by ordinary owned-stdio cleanup.
    const cleanup = (await settlesWithin(startupCleanup, 5_000))
      ? await startupCleanup
      : { failure: new Error("stdio startup cleanup did not settle within 5s") };
    if (!("failure" in cleanup)) {
      throw error;
    }
    // The startup failure is the diagnosis; unconfirmed cleanup is secondary.
    throw new OwnedStdioCleanupError(
      `${formatErrorMessage(error)}; stdio startup cleanup also did not confirm closure, so restart the Gateway before retrying`,
      { cause: new AggregateError([error, cleanup.failure], formatErrorMessage(error)) },
    );
  }
}

/** Observe a previously recorded scope. Unknown or still-live owners retain their resources. */
export async function isOwnedStdioTreeRetired(scope: unknown): Promise<boolean> {
  if (!scope || typeof scope !== "object" || !("kind" in scope)) {
    return false;
  }
  try {
    if (scope.kind === "posix-group" && process.platform !== "win32") {
      if (
        !("groupPid" in scope) ||
        !("supervisorPid" in scope) ||
        !isPositivePid(scope.groupPid) ||
        !isPositivePid(scope.supervisorPid)
      ) {
        return false;
      }
      return isPidDefinitelyDead(scope.supervisorPid) && isOwnedProcessGroupGone(scope.groupPid);
    }
    if (
      process.platform === "win32" &&
      scope.kind === "windows-job" &&
      "launcherPid" in scope &&
      isPositivePid(scope.launcherPid) &&
      isPidDefinitelyDead(scope.launcherPid) &&
      "name" in scope &&
      typeof scope.name === "string" &&
      /^Local\\OpenClawTooling-[0-9a-f-]{36}$/u.test(scope.name)
    ) {
      const { isSupported, WindowsJob } = await import("@openclaw/proc-safe/windows-job");
      if (isSupported()) {
        using job = WindowsJob.open(scope.name);
        return job === null;
      }
    }
  } catch {
    // A failed observation never authorizes cleanup.
  }
  return false;
}

function isPositivePid(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** Protocol EOF requests shutdown; only the spawn owner can certify descendant extinction. */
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
        // Broken input cannot prevent the spawn owner from reclaiming the process tree.
        process.kill("SIGTERM");
      }
      const graceMs = options.graceMs ?? 2_000;
      if (!(await settlesWithin(settled, graceMs))) {
        process.kill("SIGTERM");
        if (!(await settlesWithin(settled, graceMs))) {
          process.kill("SIGKILL");
        }
      }
    } else {
      process.kill("SIGKILL");
    }
    // Hard cancellation has a terminal deadline at the process owner. Join it
    // rather than imposing a shorter wait that can discard valid late cleanup.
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
