import fs from "node:fs/promises";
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

// Little-endian /proc/net/tcp addresses the Gateway binds to serve 127.0.0.1, most specific first.
const PROC_LOOPBACK_BINDS = ["0100007F", "00000000"];

export async function processHoldsLoopbackPort(pid: number, port: number): Promise<boolean> {
  if (process.platform !== "linux") {
    return false;
  }
  try {
    const procPort = port.toString(16).toUpperCase().padStart(4, "0");
    const listening = (await fs.readFile("/proc/net/tcp", "utf8"))
      .split("\n")
      .map((line) => line.trim().split(/\s+/u))
      .filter((fields) => fields[3] === "0A");
    const listeners =
      PROC_LOOPBACK_BINDS.map((address) =>
        listening.filter((fields) => fields[1] === `${address}:${procPort}`),
      ).find((matches) => matches.length > 0) ?? [];
    const fds = await fs.readdir(`/proc/${pid}/fd`);
    const held = new Set(
      await Promise.all(fds.map((fd) => fs.readlink(`/proc/${pid}/fd/${fd}`).catch(() => ""))),
    );
    return listeners.length > 0 && listeners.every((fields) => held.has(`socket:[${fields[9]}]`));
  } catch {
    return false;
  }
}
