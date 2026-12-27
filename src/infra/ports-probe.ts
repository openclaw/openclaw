import net from "node:net";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { isErrno, toErrorObject } from "./errors.js";
import type { PortUsageStatus } from "./ports-types.js";

const PORT_PROBE_HOSTS = ["127.0.0.1", "0.0.0.0", "::1", "::"];
export const LOOPBACK_PORT_PROBE_HOSTS = ["127.0.0.1"] as const;

type ListenOnPortParams = {
  port: number;
  host?: string;
  exclusive?: boolean;
  signal?: AbortSignal;
};

export function tryListenOnPort(params: ListenOnPortParams & { port: 0 }): Promise<number>;
export function tryListenOnPort(params: ListenOnPortParams): Promise<void>;
export async function tryListenOnPort(params: ListenOnPortParams): Promise<number | void> {
  if (params.signal?.aborted) {
    throw params.signal.reason;
  }
  const listenOptions: net.ListenOptions = { port: params.port };
  if (params.host) {
    listenOptions.host = params.host;
  }
  if (typeof params.exclusive === "boolean") {
    listenOptions.exclusive = params.exclusive;
  }
  if (params.signal) {
    listenOptions.signal = params.signal;
  }
  return await new Promise<number | void>((resolve, reject) => {
    const clearAbort = () => params.signal?.removeEventListener("abort", onAbort);
    const onAbort = () => {
      clearAbort();
      reject(toErrorObject(params.signal?.reason, "Port check aborted"));
    };
    params.signal?.addEventListener("abort", onAbort, { once: true });
    const tester = net
      .createServer()
      .once("error", (error) => {
        clearAbort();
        reject(error);
      })
      .once("listening", () => {
        const address = tester.address();
        tester.close(() => {
          clearAbort();
          if (!address || typeof address === "string") {
            reject(new Error("expected TCP listener address"));
          } else {
            resolve(params.port === 0 ? address.port : undefined);
          }
        });
      })
      .listen(listenOptions);
  });
}

export async function probeTcpListener(
  port: number,
  host: string,
  signal?: AbortSignal,
  deadlineMs?: number,
): Promise<PortUsageStatus> {
  signal?.throwIfAborted();
  const timeoutMs =
    deadlineMs === undefined
      ? resolveTimeoutMs("infra.ports-probe.probe-tcp-listener", 250)
      : deadlineMs - Date.now();
  if (timeoutMs <= 0) {
    return "unknown";
  }
  return await new Promise<PortUsageStatus>((resolve) => {
    const socket = net.connect({ host, port });
    let result: PortUsageStatus = "unknown";
    const destroy = () => socket.destroy();
    signal?.addEventListener("abort", destroy, { once: true });
    socket.once("connect", () => {
      result = "busy";
      destroy();
    });
    socket.once("error", (error) => {
      result = isErrno(error) && error.code === "ECONNREFUSED" ? "free" : "unknown";
      destroy();
    });
    socket.setTimeout(timeoutMs, destroy);
    socket.once("close", () => {
      signal?.removeEventListener("abort", destroy);
      resolve(result);
    });
  });
}

async function isIpv6LoopbackUnavailable(signal?: AbortSignal): Promise<boolean> {
  try {
    await tryListenOnPort({ port: 0, host: "::1", ...(signal ? { signal } : {}) });
    return false;
  } catch (err) {
    return isErrno(err) && err.code === "EADDRNOTAVAIL";
  }
}

async function probePortOnHost(
  port: number,
  host: string,
  signal?: AbortSignal,
  deadlineMs?: number,
): Promise<PortUsageStatus | "skip"> {
  try {
    await tryListenOnPort({ port, host, exclusive: true, ...(signal ? { signal } : {}) });
    const confirmed = await probeTcpListener(port, host, signal, deadlineMs);
    if (confirmed === "unknown" && host === "::" && (await isIpv6LoopbackUnavailable(signal))) {
      return "free";
    }
    return confirmed;
  } catch (err) {
    signal?.throwIfAborted();
    if (isErrno(err) && err.code === "EADDRINUSE") {
      return "busy";
    }
    if (process.platform === "win32" && isErrno(err) && err.code === "EACCES") {
      return (await probeTcpListener(port, host, signal, deadlineMs)) === "busy"
        ? "busy"
        : "unknown";
    }
    if (isErrno(err) && (err.code === "EADDRNOTAVAIL" || err.code === "EAFNOSUPPORT")) {
      return "skip";
    }
    return "unknown";
  }
}

export async function probePortUsage(
  port: number,
  probeHosts: readonly string[] | { requiredHosts: readonly string[] } = PORT_PROBE_HOSTS,
  signal?: AbortSignal,
  deadlineMs?: number,
): Promise<PortUsageStatus> {
  signal?.throwIfAborted();
  let sawUnknown = false;
  const required = "requiredHosts" in probeHosts;
  for (const host of required ? probeHosts.requiredHosts : probeHosts) {
    const result = await probePortOnHost(port, host, signal, deadlineMs);
    signal?.throwIfAborted();
    if (result === "busy") {
      return "busy";
    }
    if (result === "unknown" || (required && result === "skip")) {
      sawUnknown = true;
    }
  }
  return sawUnknown ? "unknown" : "free";
}
