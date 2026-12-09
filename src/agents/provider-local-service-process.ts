import type { ChildProcess } from "node:child_process";
import { racePromiseWithAbortSignal, sleepWithAbort } from "@openclaw/retry";
import {
  isChildProcessTreeAlive,
  isChildProcessTreeAliveAsync,
  isProcessGroupGoneByKernel,
  signalChildProcessTree,
} from "../process/child-process-tree.js";
import { createDeferredCore } from "../shared/deferred.js";
import { monotonicNow } from "../shared/monotonic-time.js";

const DEFAULT_PROBE_TIMEOUT_MS = 2_000;
const PROCESS_TREE_EXIT_POLL_MS = 25;

export type ManagedLocalServiceProcess = {
  child: ChildProcess;
  issuedLeases: number;
  closed: boolean;
  windowsRootGone?: boolean;
  pendingSignals: Map<"SIGTERM" | "SIGKILL", Promise<void>>;
};

export function trackLocalServiceProcess(child: ChildProcess): ManagedLocalServiceProcess {
  const owned: ManagedLocalServiceProcess = {
    child,
    issuedLeases: 0,
    closed: false,
    pendingSignals: new Map(),
  };
  child.once("close", () => {
    owned.closed = true;
  });
  return owned;
}

export function unrefLocalServiceOutput(child: ChildProcess): void {
  for (const stream of [child.stdout, child.stderr]) {
    // SAFETY: Child stdio exposes an optional native-handle unref omitted by Readable's types.
    (stream as { unref?: () => void } | null)?.unref?.();
  }
}

function drainLocalServiceOutput(child: ChildProcess): void {
  child.stdout?.removeAllListeners("data");
  child.stderr?.removeAllListeners("data");
  child.stdout?.resume();
  child.stderr?.resume();
  unrefLocalServiceOutput(child);
}

function isLocalServiceProcessTreeAlive(owned: ManagedLocalServiceProcess): boolean {
  const windows = process.platform === "win32";
  if (windows && (owned.windowsRootGone || hasLocalServiceProcessExited(owned.child))) {
    owned.windowsRootGone = true;
    return false;
  }
  const alive = isChildProcessTreeAlive(owned.child);
  if (windows && !alive) {
    // A later live numeric PID cannot restore authority over the original child.
    owned.windowsRootGone = true;
  }
  return alive;
}

async function isLocalServiceProcessTreeAliveAsync(
  owned: ManagedLocalServiceProcess,
): Promise<boolean> {
  if (process.platform === "win32") {
    return isLocalServiceProcessTreeAlive(owned);
  }
  return await isChildProcessTreeAliveAsync(owned.child);
}

async function isLocalServiceProcessSettled(owned: ManagedLocalServiceProcess): Promise<boolean> {
  return (
    owned.closed &&
    !(await isLocalServiceProcessTreeAliveAsync(owned)) &&
    owned.pendingSignals.size === 0
  );
}

function signalLocalServiceProcess(
  owned: ManagedLocalServiceProcess,
  signal: "SIGTERM" | "SIGKILL",
) {
  if (
    owned.pendingSignals.has(signal) ||
    (process.platform === "win32"
      ? !isLocalServiceProcessTreeAlive(owned)
      : typeof owned.child.pid === "number" && isProcessGroupGoneByKernel(owned.child.pid))
  ) {
    return;
  }
  const completion = createDeferredCore();
  owned.pendingSignals.set(signal, completion.promise);
  const complete = () => {
    owned.pendingSignals.delete(signal);
    completion.resolve();
  };
  try {
    signalChildProcessTree(owned.child, signal, complete);
  } catch (error) {
    complete();
    throw error;
  }
}

export function forceStopLocalServiceProcess(owned: ManagedLocalServiceProcess): void {
  if (!isLocalServiceProcessTreeAlive(owned)) {
    return;
  }
  drainLocalServiceOutput(owned.child);
  signalLocalServiceProcess(owned, "SIGKILL");
}

export async function stopLocalServiceProcess(owned: ManagedLocalServiceProcess): Promise<void> {
  if (await isLocalServiceProcessSettled(owned)) {
    return;
  }
  drainLocalServiceOutput(owned.child);
  // Grace and final-exit budgets are consumed by sleepWithAbort polls on the
  // monotonic clock; the deadlines must live there too, or a wall-clock step
  // (NTP correction, VM resume) stretches the stop window past its bound.
  const gracefulDeadline = monotonicNow() + DEFAULT_PROBE_TIMEOUT_MS;
  if (owned.pendingSignals.size === 0 && (await isLocalServiceProcessTreeAliveAsync(owned))) {
    signalLocalServiceProcess(owned, "SIGTERM");
  }
  await waitForChildProcessTreeExit(owned, gracefulDeadline);
  if (!(await isLocalServiceProcessSettled(owned))) {
    if (await isLocalServiceProcessTreeAliveAsync(owned)) {
      signalLocalServiceProcess(owned, "SIGKILL");
    }
    // Windows taskkill owns its bounded completion deadline. Join every helper
    // before timing final exit observation, even if the service already closed.
    await Promise.all(owned.pendingSignals.values());
    await waitForChildProcessTreeExit(owned, monotonicNow() + DEFAULT_PROBE_TIMEOUT_MS);
  }
  if (!(await isLocalServiceProcessSettled(owned))) {
    throw new Error(`Local model service process tree ${owned.child.pid} did not stop`);
  }
}

async function waitForChildProcessTreeExit(
  owned: ManagedLocalServiceProcess,
  deadline: number,
): Promise<void> {
  while (!(await isLocalServiceProcessSettled(owned))) {
    const remainingMs = deadline - monotonicNow();
    if (remainingMs <= 0) {
      return;
    }
    await sleepWithAbort(Math.min(PROCESS_TREE_EXIT_POLL_MS, remainingMs));
  }
}

/** Return whether a child process has already reported an exit code or signal. */
export function hasLocalServiceProcessExited(
  child: Pick<ChildProcess, "exitCode" | "signalCode">,
): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

export function toAbortError(signal?: AbortSignal | null): Error {
  if (signal?.reason instanceof Error) {
    return signal.reason;
  }
  const error = new Error("The operation was aborted.");
  error.name = "AbortError";
  return error;
}

export function throwIfAborted(signal?: AbortSignal | null): void {
  if (signal?.aborted) {
    throw toAbortError(signal);
  }
}

export function isAbortForSignal(error: unknown, signal?: AbortSignal | null): boolean {
  return (
    Boolean(signal?.aborted) &&
    (error === signal?.reason || (error instanceof Error && error.name === "AbortError"))
  );
}

export function waitForAbort<T>(promise: Promise<T>, signal?: AbortSignal | null): Promise<T> {
  throwIfAborted(signal);
  if (!signal) {
    return promise;
  }
  return racePromiseWithAbortSignal(promise, signal, toAbortError);
}

export function waitForSpawnResult(
  child: ChildProcess,
  signal?: AbortSignal | null,
): Promise<Error | undefined> {
  throwIfAborted(signal);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      child.off("error", onError);
      child.off("spawn", onSpawn);
      signal?.removeEventListener("abort", onAbort);
      resolve(error);
    };
    const onError = (error: Error) => finish(error);
    const onSpawn = () => finish();
    const onAbort = () => finish(toAbortError(signal));
    child.once("error", onError);
    child.once("spawn", onSpawn);
    signal?.addEventListener("abort", onAbort, { once: true });
    setImmediate(() => {
      if (child.pid) {
        finish();
      }
    });
  });
}
