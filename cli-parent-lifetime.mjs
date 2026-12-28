import { isLocalAgentExecCommandArgv } from "./cli-root-options.mjs";
import { GATEWAY_SHUTDOWN_RESERVE_MS } from "./gateway-shutdown-budget.mjs";

const parentKey = Symbol.for("openclaw.cliRespawnParent");
export const CLI_RESPAWN_PARENT_ENV = "OPENCLAW_CLI_RESPAWN_PARENT";
// Compiled executables cannot run a preload. Consume its one-child equivalent
// before any detached worker can inherit it, and reject a different parent.
const inheritedParent = process.env[CLI_RESPAWN_PARENT_ENV];
delete process.env[CLI_RESPAWN_PARENT_ENV];
if (inheritedParent === String(process.ppid)) {
  globalThis[parentKey] = { pid: process.ppid };
}
// Consume the private preload so later detached workers cannot inherit this contract.
export const CLI_PARENT_BOUND_PRELOAD = `data:text/javascript,${encodeURIComponent(`
  globalThis[Symbol.for("openclaw.cliRespawnParent")] = { pid: process.ppid };
  process.execArgv = process.execArgv.filter((arg, index, args) =>
    arg !== import.meta.url && !(arg === "--import" && args[index + 1] === import.meta.url));
`)}`;

/** Only the respawn producer opts in; detached update drivers keep independent custody. */
export function getCliParentPid() {
  return globalThis[parentKey]?.pid;
}

export function isAgentExecParentSignal(message) {
  return (
    message?.type === "openclaw.cli.agent-exec.cancel" &&
    (message.signal === "SIGINT" || message.signal === "SIGTERM")
  );
}

// The supervised command owns its cleanup allowance. Wrapping runtime launchers
// relay the same absolute deadline, so extra wrappers never add another interval.
export function publishAgentExecCleanupDeadline(deadline) {
  if (getCliParentPid() === process.ppid && process.connected) {
    process.send?.({ type: "openclaw.cli.agent-exec.cleanup-deadline", deadline }, () => {});
  }
}

export function createAgentExecLauncherBackstop(child, graceMs, expire, forward = false) {
  let timer;
  let started = false;
  let deadline = 0;
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(
      () => {
        child.off("message", observe);
        expire();
      },
      Math.min(2 ** 31 - 1, Math.max(1, deadline - Date.now())),
    );
    timer.unref();
  };
  const observe = (message) => {
    if (
      message?.type === "openclaw.cli.agent-exec.cleanup-deadline" &&
      Number.isSafeInteger(message.deadline) &&
      message.deadline > Math.max(Date.now(), deadline)
    ) {
      deadline = message.deadline;
      if (forward) {
        publishAgentExecCleanupDeadline(deadline);
      }
      if (started) {
        arm();
      }
    }
  };
  child.on("message", observe);
  return {
    start() {
      if (started) {
        return;
      }
      started = true;
      deadline = Math.max(deadline, Date.now() + graceMs);
      arm();
    },
    dispose() {
      clearTimeout(timer);
      child.off("message", observe);
    },
  };
}

export function forwardAgentExecSignal(child, signal) {
  // Win32 child.kill terminates immediately. Give the verified CLI replacement
  // its ordinary cancellation and recovery interval before the launcher's backstop.
  if (
    process.platform === "win32" &&
    child.connected &&
    (signal === "SIGINT" || signal === "SIGTERM")
  ) {
    child.send({ type: "openclaw.cli.agent-exec.cancel", signal }, () => {});
  } else {
    child.kill(signal);
  }
}

export function bindAgentExecParentSignals(receive) {
  watchCliRespawnParent();
  const parent = globalThis[parentKey];
  if (!parent?.agentExecSignalOwner) {
    return () => {};
  }
  parent.receiveSignal = receive;
  if (parent.pendingSignal) {
    receive(parent.pendingSignal);
  }
  return () => {
    if (parent.receiveSignal === receive) {
      delete parent.receiveSignal;
    }
  };
}

let terminating = false;
export function requestCliParentTermination(
  signal = () => {
    if (!process.emit("SIGTERM")) {
      process.kill(process.pid, "SIGTERM");
    }
  },
) {
  if (terminating) {
    return;
  }
  terminating = true;
  // Doctor's signal gate cancels work and settles rollback/restoration before exit.
  setTimeout(() => process.kill(process.pid, "SIGKILL"), GATEWAY_SHUTDOWN_RESERVE_MS).unref();
  signal();
}

export function watchCliRespawnParent() {
  const parent = globalThis[parentKey];
  if (!parent || parent.watching) {
    return;
  }
  // Node clears the channel before emitting disconnect. Late startup must still
  // terminate, while a Node process that never had IPC has connected === undefined.
  if (process.connected === false) {
    requestCliParentTermination();
    return;
  }
  if (!process.channel) {
    return;
  }
  parent.watching = true;
  if (process.platform === "win32" && isLocalAgentExecCommandArgv(process.argv)) {
    parent.agentExecSignalOwner = true;
    process.on("message", (message) => {
      if (isAgentExecParentSignal(message) && !parent.pendingSignal) {
        parent.pendingSignal = message.signal;
        parent.receiveSignal?.(message.signal);
      }
    });
  }
  process.once("disconnect", requestCliParentTermination);
  process.channel.unref();
}
