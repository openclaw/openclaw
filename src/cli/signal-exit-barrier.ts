import { createDeferredCore } from "../shared/deferred.js";
import { resolveGlobalSet, resolveGlobalSingleton } from "../shared/global-singleton.js";

type SignalExitBarrier = () => Promise<void>;
const cliSignalExitCodes = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 };
type CliExitSignal = keyof typeof cliSignalExitCodes;

type SignalExitOwner = (code: number | string, reason?: string) => void;
// Process custody outlives the Gateway generations that reset ordinary barriers.
const processExitOwner = resolveGlobalSingleton<{ current?: SignalExitOwner }>(
  Symbol.for("openclaw.signalExitOwner"),
  () => ({}),
);

/** An exclusive process owner handles output failure through its normal shutdown. */
export function registerSignalExitOwner(owner: SignalExitOwner): () => void {
  if (processExitOwner.current) {
    throw new Error("A process signal exit owner is already registered");
  }
  processExitOwner.current = owner;
  let active = true;
  return () => {
    if (!active) {
      return;
    }
    active = false;
    if (processExitOwner.current === owner) {
      processExitOwner.current = undefined;
    }
  };
}

// Gates let bounded mutations finish before signal cleanup begins; barriers
// then prevent one cleanup from exiting while another still owns state.
const activeBarriers = resolveGlobalSet<SignalExitBarrier>(
  Symbol.for("openclaw.signalExitBarriers"),
  "close-and-restart",
);
const activeGates = resolveGlobalSet<{
  finished: Promise<void>;
  interrupt?: (signal?: CliExitSignal, reason?: string) => void;
}>(Symbol.for("openclaw.signalExitGates"), "close-and-restart");
const activeFinalizers = resolveGlobalSet<SignalExitBarrier>(
  Symbol.for("openclaw.signalExitFinalizers"),
  "close-and-restart",
);
const signalObservers = resolveGlobalSet<unknown>(
  Symbol.for("openclaw.signalExitObservers"),
  "close-and-restart",
);

/** SIGINT/SIGTERM listeners added by `start` only redraw; the CLI owner keeps the exit. */
export function startSignalObserver(start: () => void): () => void {
  const before = new Set([...process.listeners("SIGINT"), ...process.listeners("SIGTERM")]);
  start();
  const added = [...process.listeners("SIGINT"), ...process.listeners("SIGTERM")].filter(
    (listener) => !before.has(listener),
  );
  for (const listener of added) {
    signalObservers.add(listener);
  }
  return () => added.forEach((listener) => signalObservers.delete(listener));
}

export function registerSignalExitGate(
  finished: Promise<void>,
  interrupt?: (signal?: CliExitSignal, reason?: string) => void,
): () => void {
  const gate = { finished, interrupt };
  activeGates.add(gate);
  return () => activeGates.delete(gate);
}

export function registerSignalExitBarrier(barrier: SignalExitBarrier): () => void {
  activeBarriers.add(barrier);
  return () => activeBarriers.delete(barrier);
}

/** Temporary artifacts remain available until other shutdown owners have drained. */
export function registerSignalExitFinalizer(finalizer: SignalExitBarrier): () => void {
  activeFinalizers.add(finalizer);
  return () => activeFinalizers.delete(finalizer);
}

let pendingSignalExitDrain: Promise<void> | undefined;
let pendingProcessExit: Promise<number | string> | undefined;

/** Broken output must not bypass a maintenance owner's asynchronous recovery. */
export function exitAfterSignalExitBarriers(code: number | string, reason?: string): void {
  if (processExitOwner.current) {
    processExitOwner.current(code, reason);
    return;
  }
  if (pendingProcessExit) {
    return;
  }
  if (activeGates.size === 0 && activeBarriers.size === 0 && activeFinalizers.size === 0) {
    process.exitCode = code;
    pendingProcessExit = Promise.resolve(code);
    return;
  }
  pendingProcessExit = waitForSignalExitBarriers(undefined, reason)
    .then(() => code)
    // The output stream may itself be broken; cleanup owners report their own failures.
    .catch(() => (code === 0 || code === "0" ? 1 : code))
    .then((exitCode) => {
      const outcome = process.exitCode;
      const finalCode =
        (exitCode === 0 || exitCode === "0") && outcome != null ? outcome : exitCode;
      if (processExitOwner.current) {
        processExitOwner.current(finalCode, reason);
      } else {
        process.exitCode = finalCode;
      }
      return finalCode;
    });
}

class SignalCleanupError extends AggregateError {}

export function waitForSignalExitBarriers(signal?: CliExitSignal, reason?: string): Promise<void> {
  // The first drain owns cancellation's cause; a later signal can still own the exit code.
  pendingSignalExitDrain ??= drainSignalExitBarriers(signal, reason).finally(() => {
    pendingSignalExitDrain = undefined;
  });
  if (signal && !cliSignalExit) {
    const code = cliSignalExitCodes[signal];
    // Specialized update owners share this accepted outcome with the outer
    // finalizer, even when cancellation unwinds through a later command error.
    cliSignalExit = pendingSignalExitDrain.then(
      () => code,
      () => code,
    );
  }
  return pendingSignalExitDrain;
}

async function drainSignalExitBarriers(signal?: CliExitSignal, reason?: string): Promise<void> {
  const gates = [...activeGates];
  for (const gate of gates) {
    gate.interrupt?.(signal, reason);
  }
  const gateResults = await Promise.allSettled(gates.map((gate) => gate.finished));
  const barrierResults = await Promise.allSettled(
    [...activeBarriers].map((barrier) => Promise.resolve().then(barrier)),
  );
  const finalizerResults = await Promise.allSettled(
    [...activeFinalizers].map((finalizer) => Promise.resolve().then(finalizer)),
  );
  const failures = [...gateResults, ...barrierResults, ...finalizerResults]
    .filter((result): result is PromiseRejectedResult => result.status === "rejected")
    .map((result) => result.reason);
  if (failures.length > 0) {
    throw [...barrierResults, ...finalizerResults].some((result) => result.status === "rejected")
      ? new SignalCleanupError(failures, "Signal exit cleanup failed")
      : new AggregateError(failures, "Signal exit cleanup failed");
  }
}

let cliSignalExit: Promise<number> | undefined;
let cliSignalOwners = 0;
let cliDoctorSignalOwner = false;

function handleCliSignal(signal: CliExitSignal): void {
  if (cliSignalExit) {
    return;
  }
  if (
    !cliDoctorSignalOwner &&
    process
      .listeners(signal)
      .some((existing) => existing !== cliSignalListeners[signal] && !signalObservers.has(existing))
  ) {
    // Run first and relinquish the fallback synchronously: signal-exit observers
    // must see their original listener count, and custom owners retain their drain.
    detachCliSignalExitHandlers();
    return;
  }
  const currentExitCode = Number(process.exitCode ?? 0);
  const initialExitCode =
    Number.isInteger(currentExitCode) && currentExitCode !== 0 ? currentExitCode : undefined;
  process.stderr.write(`Command interrupted by ${signal}. Waiting for cleanup before exiting.\n`);
  if (cliDoctorSignalOwner && initialExitCode === undefined) {
    process.exitCode = cliSignalExitCodes[signal];
  }
  cliSignalExit = waitForSignalExitBarriers(signal)
    .catch((error: unknown) => {
      process.stderr.write(
        "CLI signal cleanup did not complete. Retry the command to reclaim interrupted snapshots.\n",
      );
      return error instanceof SignalCleanupError ? 1 : undefined;
    })
    .then((cleanupCode) => {
      const code = initialExitCode ?? cleanupCode ?? cliSignalExitCodes[signal];
      process.exitCode = code;
      return code;
    });
}

const cliSignalListeners = {
  SIGINT: () => handleCliSignal("SIGINT"),
  SIGTERM: () => handleCliSignal("SIGTERM"),
  SIGHUP: () => handleCliSignal("SIGHUP"),
};
// Any EPIPE write raises SIGPIPE, including a child's closed stdin, so the
// signal only keeps Node's ignore disposition; EPIPE on our output decides exit.
const onCliSigpipe = () => {};
const onCliOutputError = (error: NodeJS.ErrnoException) => {
  if (error.code === "EPIPE" && cliSignalOwners > 0) {
    exitAfterSignalExitBarriers(141, "output pipe closed (EPIPE)");
  }
};

/** Doctor keeps termination custody when progress spinners observe signals.
 * Retain SIGPIPE until exit: removing its last listener restores SIG_DFL, not SIG_IGN. */
export function installCliDoctorSignalExitHandlers(): void {
  if (cliSignalOwners === 0 || cliDoctorSignalOwner) {
    return;
  }
  cliDoctorSignalOwner = true;
  process.prependListener("SIGHUP", cliSignalListeners.SIGHUP);
  if (!process.listeners("SIGPIPE").includes(onCliSigpipe)) {
    process.on("SIGPIPE", onCliSigpipe);
    // Run before console capture's generic EPIPE exit so closed output reports 141.
    process.stdout.prependListener("error", onCliOutputError);
    process.stderr.prependListener("error", onCliOutputError);
  }
}

function detachCliSignalExitHandlers(): void {
  for (const [signal, listener] of Object.entries(cliSignalListeners)) {
    process.off(signal, listener);
  }
}

/** Executable CLI commands share one signal owner; Gateway and update handlers
 * keep their specialized lifecycle and use these same barriers. */
export function installCliSignalExitHandlers(): () => void {
  if (cliSignalOwners++ === 0) {
    process.prependListener("SIGINT", cliSignalListeners.SIGINT);
    process.prependListener("SIGTERM", cliSignalListeners.SIGTERM);
  }
  let active = true;
  return () => {
    if (!active) {
      return;
    }
    active = false;
    if (--cliSignalOwners === 0) {
      cliDoctorSignalOwner = false;
      detachCliSignalExitHandlers();
    }
  };
}

// Gateway run keeps its run loop's signal handling, which needs state custody. Until that
// loop holds custody and installs its handlers, startup shares the CLI owner: a stop then
// unwinds startup instead of taking the default action with state locks still held.
const gatewayStartupSignals = resolveGlobalSingleton<{
  stop?: CliExitSignal;
  handOff?: () => void;
}>(Symbol.for("openclaw.gatewayStartupSignals"), () => ({}));

export async function withGatewayStartupSignalOwner<T>(run: () => T | Promise<T>): Promise<T> {
  const finished = createDeferredCore();
  const releaseSignals = installCliSignalExitHandlers();
  process.prependListener("SIGHUP", cliSignalListeners.SIGHUP);
  const releaseGate = registerSignalExitGate(finished.promise, (signal) => {
    gatewayStartupSignals.stop ??= signal;
  });
  const handOff = () => {
    if (gatewayStartupSignals.handOff !== handOff) {
      return;
    }
    gatewayStartupSignals.handOff = undefined;
    gatewayStartupSignals.stop = undefined;
    releaseGate();
    process.off("SIGHUP", cliSignalListeners.SIGHUP);
    releaseSignals();
    finished.resolve();
  };
  gatewayStartupSignals.handOff = handOff;
  gatewayStartupSignals.stop = undefined;
  try {
    return await run();
  } finally {
    handOff();
  }
}

/** Exit status of a stop accepted before the Gateway run loop owned signals. */
export function getGatewayStartupStopExitCode(): number | undefined {
  const stop = gatewayStartupSignals.handOff ? gatewayStartupSignals.stop : undefined;
  return stop ? cliSignalExitCodes[stop] : undefined;
}

/** Call in the same turn the run loop installs its handlers, so no stop goes unowned. */
export function handOffGatewayStartupSignals(): void {
  gatewayStartupSignals.handOff?.();
}

export function hasCliSignalExit(): boolean {
  return cliSignalExit !== undefined || pendingProcessExit !== undefined;
}

/** Command error/output finalization cannot race an accepted signal's cleanup. */
export async function waitForCliSignalExit(): Promise<number | string | undefined> {
  const signalExit = cliSignalExit;
  const requestedExit = pendingProcessExit;
  const [signalCode, requestedCode] = await Promise.all([signalExit, requestedExit]);
  // The outer finalizer consumes the recorded terminal decision, so a queued
  // successful command cannot overwrite an accepted signal or output failure.
  if (cliSignalExit === signalExit) {
    cliSignalExit = undefined;
  }
  if (pendingProcessExit === requestedExit) {
    pendingProcessExit = undefined;
  }
  // A queued success cannot erase an accepted signal. Explicit failure
  // requests still keep their status when both shutdown paths share a drain.
  if ((requestedCode === 0 || requestedCode === "0") && signalCode !== undefined) {
    return signalCode;
  }
  return requestedCode ?? signalCode;
}
