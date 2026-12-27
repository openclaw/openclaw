import { spawnSync } from "node:child_process";
import { once } from "node:events";

export async function stopProcessGroup(
  child,
  { graceMs, foreground = false, ignoreSignalErrors = false, requireCleanExit = false },
) {
  if (foreground || requireCleanExit) {
    const { finalizeManagedChild } = await import("../../lib/managed-child-process.mts");
    const requested = child.exitCode === null && child.signalCode === null && child.kill("SIGTERM");
    await finalizeManagedChild(child, undefined, {
      platform: process.platform,
      runTaskkill: spawnSync,
      drainTimeoutMs: graceMs * 2,
    });
    if (requireCleanExit && !requested) {
      throw new Error(`Process exited before shutdown: ${child.exitCode ?? child.signalCode}`);
    }
    if (requireCleanExit && (child.exitCode !== 0 || child.signalCode !== null)) {
      throw new Error(`Process shutdown failed: ${child.signalCode ?? child.exitCode}`);
    }
    return;
  }
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  const exited = once(child, "exit");
  const signal = (name) => {
    try {
      process.kill(-child.pid, name);
    } catch (error) {
      if (!ignoreSignalErrors && error.code !== "ESRCH") {
        throw error;
      }
    }
  };
  signal("SIGTERM");
  const killTimer = setTimeout(() => signal("SIGKILL"), graceMs);
  try {
    await exited;
  } finally {
    clearTimeout(killTimer);
  }
}
