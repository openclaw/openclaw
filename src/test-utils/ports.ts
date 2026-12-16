// Allocates available local ports for tests that start servers.
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { platform } from "node:os";
import { isMainThread, threadId } from "node:worker_threads";
import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import { hasErrnoCode } from "../infra/errno.js";
import { FILE_LOCK_TIMEOUT_ERROR_CODE } from "../infra/file-lock.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { claimTestPortBlock } from "./port-claim-lock.js";

type PortProbe = { free: boolean; error?: NodeJS.ErrnoException };
type PortRange = { start: number; end: number };
type PortPool = { ranges: PortRange[]; excludesEphemeral: boolean };
type PortPoolRead = {
  controller: AbortController;
  waiters: number;
  promise: Promise<PortPool>;
};

// Nonprivileged ports blocked by Fetch; Gateway callers use HTTP and WebSockets.
// https://fetch.spec.whatwg.org/#port-blocking
const httpBlockedPorts = new Set([
  1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669,
  6679, 6697, 10080,
]);

const hostPortPool = resolveGlobalSingleton<{ value?: PortPool; pending?: PortPoolRead }>(
  Symbol.for("openclaw.testPortPool"),
  () => ({}),
);

async function readWindowsPortRange(signal: AbortSignal): Promise<string> {
  const result = Promise.withResolvers<{ error: Error | null; stdout: string }>();
  const child = execFile(
    "netsh.exe",
    ["int", "ipv4", "show", "dynamicport", "tcp"],
    {
      encoding: "utf8",
      windowsHide: true,
      signal,
    },
    (error, stdout) => result.resolve({ error, stdout }),
  );
  const [{ error, stdout }] = await Promise.all([
    result.promise,
    new Promise<void>((resolve) => {
      child.once("close", () => resolve());
    }),
  ]);
  if (error) {
    throw error;
  }
  return stdout;
}

async function getPortPool(signal?: AbortSignal): Promise<PortPool> {
  signal?.throwIfAborted();
  if (hostPortPool.value) {
    return hostPortPool.value;
  }
  const waiterSignal = signal ?? AbortSignal.timeout(5_000);
  while (hostPortPool.pending?.controller.signal.aborted) {
    await racePromiseWithAbortSignal(
      hostPortPool.pending.promise.catch(() => {}),
      waiterSignal,
      (aborted) => aborted.reason,
    );
  }
  if (hostPortPool.value) {
    waiterSignal.throwIfAborted();
    return hostPortPool.value;
  }
  if (!hostPortPool.pending) {
    const controller = new AbortController();
    const read: PortPoolRead = {
      controller,
      waiters: 0,
      promise: readPortPool(controller.signal).finally(() => {
        if (hostPortPool.pending === read) {
          delete hostPortPool.pending;
        }
      }),
    };
    hostPortPool.pending = read;
  }
  const read = hostPortPool.pending;
  read.waiters += 1;
  try {
    return await racePromiseWithAbortSignal(
      read.promise,
      waiterSignal,
      (aborted) => aborted.reason,
    );
  } finally {
    read.waiters -= 1;
    if (read.waiters === 0 && hostPortPool.pending === read) {
      read.controller.abort();
      await read.promise.catch(() => {});
    }
  }
}

async function readPortPool(signal: AbortSignal): Promise<PortPool> {
  signal.throwIfAborted();
  const host = platform();
  if (host !== "linux" && host !== "win32") {
    return (hostPortPool.value = {
      ranges: [{ start: 30_000, end: 64_999 }],
      excludesEphemeral: false,
    });
  }
  let raw: string;
  try {
    raw =
      host === "win32"
        ? await readWindowsPortRange(signal)
        : readFileSync("/proc/sys/net/ipv4/ip_local_port_range", "utf8");
    signal?.throwIfAborted();
  } catch (cause) {
    signal?.throwIfAborted();
    throw new Error(
      `failed to read ${host === "win32" ? "Windows" : "Linux"} ephemeral TCP port range`,
      {
        cause,
      },
    );
  }
  const values =
    host === "win32"
      ? [...raw.matchAll(/:\s*(\d+)\s*$/gmu)].map((match) => Number(match[1]))
      : /^\s*(\d+)\s+(\d+)\s*$/u.exec(raw)?.slice(1).map(Number);
  const low = values?.[0] ?? Number.NaN;
  const high =
    host === "win32" ? low + (values?.[1] ?? Number.NaN) - 1 : (values?.[1] ?? Number.NaN);
  if (values?.length !== 2 || low < 1 || high > 65535 || low > high) {
    throw new Error(`invalid ${host === "win32" ? "Windows" : "Linux"} ephemeral TCP port range`);
  }
  // A probe is not a lease: startup's outbound sockets can claim its port and
  // leave TIME_WAIT behind before the listener binds. Keep test listeners out
  // of the kernel's client-port pool, including derived ports and fallback.
  return (hostPortPool.value = {
    ranges: [
      { start: 1024, end: low - 1 },
      { start: Math.max(1024, high + 1), end: 65535 },
    ].filter((range) => range.start <= range.end),
    excludesEphemeral: true,
  });
}

export async function probeTestPort(port: number): Promise<PortProbe> {
  if (!Number.isFinite(port) || port <= 0 || port > 65535) {
    return { free: false };
  }
  return await new Promise((resolve) => {
    const server = createServer();
    server.once("error", (error: NodeJS.ErrnoException) => resolve({ free: false, error }));
    server.listen(port, "127.0.0.1", () => {
      server.close(() => resolve({ free: true }));
    });
  });
}

export async function isPortFree(port: number): Promise<boolean> {
  return (await probeTestPort(port)).free;
}

async function isPortBlockFree(start: number, offsets: number[]): Promise<boolean> {
  if (offsets.some((offset) => httpBlockedPorts.has(start + offset))) {
    return false;
  }
  // Probes bind real sockets too. Share the fixture's claim before probing so a
  // contender cannot occupy a port during its owner's socket handoff.
  let claim;
  try {
    claim = await claimTestPortBlock(start, offsets);
  } catch (error) {
    if (hasErrnoCode(error, FILE_LOCK_TIMEOUT_ERROR_CODE)) {
      return false;
    }
    throw error;
  }
  try {
    const probes = await Promise.all(offsets.map((offset) => probeTestPort(start + offset)));
    for (const probe of probes) {
      // Windows can deny individual candidates; port-zero allocation still surfaces global failures.
      if (
        probe.error?.code === "EPERM" ||
        (probe.error?.code === "EACCES" && platform() !== "win32")
      ) {
        throw probe.error;
      }
    }
    return probes.every((probe) => probe.free);
  } finally {
    await claim.release();
  }
}

export async function getFreePort(host = "127.0.0.1"): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, host, () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close();
        reject(new Error("failed to acquire free port"));
        return;
      }
      const port = addr.port;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

let nextTestPortOffset = 0;

/**
 * Allocate a deterministic per-worker port block.
 *
 * Motivation: many tests spin up gateway + related services that use derived ports
 * (e.g. +1/+2/+3/+4). If each test just grabs an OS free port, parallel test runs
 * can collide on derived ports and get flaky EADDRINUSE.
 */
export async function getDeterministicFreePortBlock(params?: {
  offsets?: number[];
  signal?: AbortSignal;
}): Promise<number> {
  return allocateDeterministicPortBlock(params?.offsets ?? [0, 1, 2, 3, 4], false, params?.signal);
}

async function allocateDeterministicPortBlock(
  offsets: number[],
  allowPermissionFallback: boolean,
  signal?: AbortSignal,
): Promise<number> {
  signal?.throwIfAborted();
  if (
    offsets.length === 0 ||
    offsets.some((offset) => !Number.isInteger(offset) || offset < 0 || offset > 65535 - 1024)
  ) {
    throw new Error(
      "test port offsets must be nonnegative integers within nonprivileged TCP bounds",
    );
  }
  const maxOffset = Math.max(...offsets);

  const workerIdRaw = process.env.VITEST_WORKER_ID ?? process.env.VITEST_POOL_ID ?? "";
  const workerId = Number.parseInt(workerIdRaw, 10);
  const processShard = Math.abs(process.pid);
  const shard = Number.isFinite(workerId)
    ? Math.max(0, workerId) + processShard
    : isMainThread
      ? processShard
      : processShard + Math.abs(threadId);

  const pool = await getPortPool(signal);
  const canUseBlock = async (start: number): Promise<boolean> => {
    signal?.throwIfAborted();
    try {
      const free = await isPortBlockFree(start, offsets);
      signal?.throwIfAborted();
      return free;
    } catch (err) {
      signal?.throwIfAborted();
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (
        allowPermissionFallback &&
        platform() === "linux" &&
        pool.excludesEphemeral &&
        (code === "EPERM" || code === "EACCES")
      ) {
        // Socket-denied callers still need the same safe pool and HTTP checks.
        // Retain this candidate without attempting another denied probe.
        return true;
      }
      throw err;
    }
  };
  const rangeSize = Math.max(1000, maxOffset + 1);
  const shards = pool.ranges.flatMap((range) => {
    const ranges: PortRange[] = [];
    for (let start = range.start; start <= range.end; start += rangeSize) {
      const end = Math.min(start + rangeSize - 1, range.end);
      if (end - start >= maxOffset) {
        ranges.push({ start, end });
      }
    }
    return ranges;
  });
  const shardIndex = Math.abs(shard) % shards.length;
  const primary = shards[shardIndex];
  if (!primary) {
    throw new Error("no nonprivileged test port block fits outside the ephemeral TCP range");
  }
  const usable = primary.end - primary.start + 1 - maxOffset;

  // Allocate in blocks to avoid derived-port overlaps (e.g. port+3).
  const blockSize = Math.max(maxOffset + 1, 8);

  // Scan in block-size steps. Tests consume neighboring derived ports (+1/+2/...),
  // so probing every single offset is wasted work and slows large suites.
  for (let attempt = 0; attempt < usable; attempt += blockSize) {
    const start = primary.start + ((nextTestPortOffset + attempt) % usable);
    const ok = await canUseBlock(start);
    if (!ok) {
      continue;
    }
    nextTestPortOffset = (nextTestPortOffset + attempt + blockSize) % usable;
    return start;
  }

  // Try other safe worker shards on Linux. Asking its kernel for port zero
  // would put the fallback straight back into the excluded ephemeral range.
  for (let attempt = 0; attempt < 25; attempt += 1) {
    const alternative = shards[(shardIndex + attempt + 1) % shards.length];
    if (!alternative) {
      break;
    }
    const available = alternative.end - alternative.start + 1 - maxOffset;
    const port = pool.excludesEphemeral
      ? alternative.start + ((nextTestPortOffset + attempt * blockSize) % available)
      : await getFreePort();
    const ok = await canUseBlock(port);
    if (ok) {
      return port;
    }
  }

  if (platform() === "win32") {
    await getFreePort();
  }
  throw new Error("failed to acquire a free port block");
}

export async function getFreePortBlockWithPermissionFallback(params: {
  offsets: number[];
  fallbackBase: number;
  signal?: AbortSignal;
}): Promise<number> {
  try {
    return await allocateDeterministicPortBlock(params.offsets, true, params.signal);
  } catch (err) {
    params.signal?.throwIfAborted();
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "EPERM" || code === "EACCES") {
      return params.fallbackBase + (process.pid % 10_000);
    }
    throw err;
  }
}
