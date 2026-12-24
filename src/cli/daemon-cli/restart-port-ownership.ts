import fs from "node:fs/promises";
import { ignoreMissingPath } from "../../infra/errno.js";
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

export function listenerOwnedByRuntimePid(params: {
  listener: PortUsage["listeners"][number];
  runtimePid: number;
}): boolean {
  return params.listener.pid === params.runtimePid || params.listener.ppid === params.runtimePid;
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

/** Linux only: checks /proc for hosts where no installed tool can name the listener. */
export async function processHoldsPortListeners(pid: number, port: number): Promise<boolean> {
  if (process.platform !== "linux") {
    return false;
  }
  try {
    const tables = await Promise.all([
      fs.readFile("/proc/net/tcp", "utf8"),
      // Absent when IPv6 is disabled.
      fs.readFile("/proc/net/tcp6", "utf8").catch(ignoreMissingPath),
    ]);
    const localPort = `:${port.toString(16).toUpperCase().padStart(4, "0")}`;
    const listeners = tables
      .flatMap((table) => table?.split("\n") ?? [])
      .map((line) => line.trim().split(/\s+/u))
      .filter((fields) => fields[3] === "0A" && fields[1]?.endsWith(localPort))
      .map((fields) => `socket:[${fields[9]}]`);
    const fds = await fs.readdir(`/proc/${pid}/fd`);
    const held = new Set(
      await Promise.all(fds.map((fd) => fs.readlink(`/proc/${pid}/fd/${fd}`).catch(() => ""))),
    );
    return listeners.length > 0 && listeners.every((listener) => held.has(listener));
  } catch {
    return false;
  }
}
