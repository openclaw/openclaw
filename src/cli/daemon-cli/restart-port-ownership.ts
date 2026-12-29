import fs from "node:fs/promises";
import os from "node:os";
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

// /proc/net/tcp prints each local address as a native-endian 32-bit integer
// (kernel net/ipv4/tcp_ipv4.c), so 127.0.0.1 is "0100007F" on little-endian x86 and
// "7F000001" on big-endian hosts such as s390x. Derive both encodings from the running host.
export function loopbackListenHexAddresses(endianness: "LE" | "BE" = os.endianness()): string[] {
  const toHex = (ipv4: string) => {
    const octets = Buffer.from(ipv4.split(".").map(Number));
    const value = endianness === "LE" ? octets.readUInt32LE(0) : octets.readUInt32BE(0);
    return value.toString(16).toUpperCase().padStart(8, "0");
  };
  // 127.0.0.1 (loopback) first, then 0.0.0.0 (wildcard, same in both byte orders).
  return [toHex("127.0.0.1"), toHex("0.0.0.0")];
}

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
      loopbackListenHexAddresses()
        .map((address) => listening.filter((fields) => fields[1] === `${address}:${procPort}`))
        .find((matches) => matches.length > 0) ?? [];
    const fds = await fs.readdir(`/proc/${pid}/fd`);
    const held = new Set(
      await Promise.all(fds.map((fd) => fs.readlink(`/proc/${pid}/fd/${fd}`).catch(() => ""))),
    );
    return listeners.length > 0 && listeners.every((fields) => held.has(`socket:[${fields[9]}]`));
  } catch {
    return false;
  }
}
