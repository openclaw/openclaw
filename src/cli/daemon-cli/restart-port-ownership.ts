import { readProcessAncestry } from "@openclaw/proc-safe/identity";
import type { PortUsage } from "../../infra/ports.js";

export function hasListenerAttributionGap(portUsage: PortUsage): boolean {
  if (portUsage.status !== "busy") {
    return false;
  }
  if (portUsage.listeners.length > 0) {
    return (
      process.platform !== "win32" &&
      portUsage.listeners.every((listener) => listener.pid === undefined)
    );
  }
  if (portUsage.errors?.length) {
    return true;
  }
  return portUsage.hints.some((hint) => hint.includes("process details are unavailable"));
}

export function listenerOwnedByRuntimePid({
  listener: { pid, ppid },
  runtimePid,
}: {
  listener: PortUsage["listeners"][number];
  runtimePid: number;
}): boolean {
  if (pid === runtimePid || ppid === runtimePid) {
    return true;
  }
  if (pid === undefined) {
    return false;
  }
  try {
    return readProcessAncestry(pid, { throughPid: runtimePid })?.stoppedBy === "through-pid";
  } catch {
    return false;
  }
}

export function allListenersOwnedByRuntimePid(
  listeners: PortUsage["listeners"],
  runtimePid: number,
): boolean {
  return (
    listeners.length > 0 &&
    listeners.every((listener) => listenerOwnedByRuntimePid({ listener, runtimePid }))
  );
}
