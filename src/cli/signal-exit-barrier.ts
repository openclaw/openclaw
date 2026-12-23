import { createDeferredCore } from "../shared/deferred.js";
import { resolveGlobalSet, resolveGlobalSingleton } from "../shared/global-singleton.js";

type SignalExitBarrier = () => Promise<void>;
const cliSignalExitCodes = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 };
type CliExitSignal = keyof typeof cliSignalExitCodes;

type SignalExitOwner = (code: number | string, reason?: string) => void;
const processExitOwner = resolveGlobalSingleton<{ current?: SignalExitOwner }>(
  Symbol.for("openclaw.signalExitOwner"),
  () => ({}),
);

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

export async function runWithSignalExitAbort<T>(
  options: { reason?: unknown; hangup?: boolean },
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const finished = createDeferredCore();
  const releaseGate = registerSignalExitGate(finished.promise, () =>
    controller.abort(options.reason),
  );
  if (options.hangup) {
    process.prependListener("SIGHUP", cliSignalListeners.SIGHUP);
  }
  try {
    return await run(controller.signal);
  } finally {
    if (options.hangup) {
      process.off("SIGHUP", cliSignalListeners.SIGHUP);
    }
    releaseGate();
    finished.resolve();
  }
}

export function registerSignalExitBarrier(barrier: SignalExitBarrier): () => void {
  activeBarriers.add(barrier);
  return () => activeBarriers.delete(barrier);
}

export function registerSignalExitFinalizer(finalizer: SignalExitBarrier): () => void {
  activeFinalizers.add(finalizer);
  return () => activeFinalizers.delete(finalizer);
}

let pendingSignalExitDrain: Promise<void> | undefined;
let pendingProcessExit: Promise<number | string> | undefined;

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

export function waitForSignalExitBarriers(signal?: CliExitSignal, reason?: string): Promise<void> {
  pendingSignalExitDrain ??= drainSignalExitBarriers(signal, reason).finally(() => {
    pendingSignalExitDrain = undefined;
  });
  if (signal && !cliSignalExit) {
    const code = cliSignalExitCodes[signal];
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
    throw new AggregateError(failures, "Signal exit cleanup failed");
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
    detachCliSignalExitHandlers();
    return;
  }
  process.stderr.write(`Command interrupted by ${signal}. Waiting for cleanup before exiting.\n`);
  if (cliDoctorSignalOwner) {
    process.exitCode = cliSignalExitCodes[signal];
  }
  cliSignalExit = waitForSignalExitBarriers(signal)
    .catch(() => {
      process.stderr.write(
        "CLI signal cleanup did not complete. Retry the command to reclaim interrupted snapshots.\n",
      );
    })
    .then(() => {
      const code = cliSignalExitCodes[signal];
      process.exitCode = code;
      return code;
    });
}

const cliSignalListeners = {
  SIGINT: () => handleCliSignal("SIGINT"),
  SIGTERM: () => handleCliSignal("SIGTERM"),
  SIGHUP: () => handleCliSignal("SIGHUP"),
};
const onCliSigpipe = () => {};
const onCliOutputError = (error: NodeJS.ErrnoException) => {
  if (error.code === "EPIPE" && cliSignalOwners > 0) {
    exitAfterSignalExitBarriers(141, "output pipe closed (EPIPE)");
  }
};

export function installCliDoctorSignalExitHandlers(): void {
  if (cliSignalOwners === 0 || cliDoctorSignalOwner) {
    return;
  }
  cliDoctorSignalOwner = true;
  process.prependListener("SIGHUP", cliSignalListeners.SIGHUP);
  if (!process.listeners("SIGPIPE").includes(onCliSigpipe)) {
    process.on("SIGPIPE", onCliSigpipe);
    process.stdout.prependListener("error", onCliOutputError);
    process.stderr.prependListener("error", onCliOutputError);
  }
}

function detachCliSignalExitHandlers(): void {
  for (const [signal, listener] of Object.entries(cliSignalListeners)) {
    process.off(signal, listener);
  }
}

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

export function getGatewayStartupStopExitCode(): number | undefined {
  const stop = gatewayStartupSignals.handOff ? gatewayStartupSignals.stop : undefined;
  return stop ? cliSignalExitCodes[stop] : undefined;
}

export function handOffGatewayStartupSignals(): void {
  gatewayStartupSignals.handOff?.();
}

export async function waitForCliSignalExit(): Promise<number | string | undefined> {
  const signalExit = cliSignalExit;
  const requestedExit = pendingProcessExit;
  const [signalCode, requestedCode] = await Promise.all([signalExit, requestedExit]);
  if (cliSignalExit === signalExit) {
    cliSignalExit = undefined;
  }
  if (pendingProcessExit === requestedExit) {
    pendingProcessExit = undefined;
  }
  if ((requestedCode === 0 || requestedCode === "0") && signalCode !== undefined) {
    return signalCode;
  }
  return requestedCode ?? signalCode;
}
