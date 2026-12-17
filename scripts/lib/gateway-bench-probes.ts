import { spawnSync, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:net";
import { performance } from "node:perf_hooks";
import { asFiniteNumber } from "../../packages/normalization-core/src/number-coercion.ts";
import { readProcessCgroupV2Snapshot } from "./process-memory.mts";
export { readProcessTreeCpuMs } from "../../src/process/process-tree-metrics.ts";

export type GatewayRpc = <T>(method: string, params: unknown, timeoutMs?: number) => Promise<T>;

export type GatewayMemorySample = {
  atMs: number;
  heapTotalMb: number;
  heapUsedMb: number;
  rssMb: number;
  externalMb?: number;
  arrayBuffersMb?: number;
};

const PROBE_REQUEST_TIMEOUT_MS = 100;

export function readGatewayBenchHostCounters() {
  const read = (file: string) => {
    try {
      return readFileSync(file, "utf8");
    } catch {
      return null;
    }
  };
  const cgroups = readProcessCgroupV2Snapshot();
  for (const snapshot of cgroups ?? []) {
    snapshot.counters["memory.stat"] = read(`${snapshot.directory}/memory.stat`);
  }
  return {
    atEpochMs: performance.timeOrigin + performance.now(),
    atMonotonicMicros: Number(process.hrtime.bigint() / 1_000n),
    platform: process.platform,
    counters: Object.fromEntries(
      [
        "stat",
        "loadavg",
        "meminfo",
        "vmstat",
        "pressure/cpu",
        "pressure/memory",
        "pressure/io",
      ].map((name) => [name, process.platform === "linux" ? read(`/proc/${name}`) : null]),
    ),
    cgroups,
  };
}

export async function readGatewayMemory(
  rpc: GatewayRpc,
  runStartedAt: number,
): Promise<GatewayMemorySample> {
  const result = await rpc<{
    processMemory?: {
      heapTotalBytes?: number;
      heapUsedBytes?: number;
      rssBytes?: number;
      externalBytes?: number;
      arrayBuffersBytes?: number;
    };
  }>("status", { includeChannelSummary: false });
  const memory = result.processMemory;
  const heapTotalBytes = asFiniteNumber(memory?.heapTotalBytes);
  const heapUsedBytes = asFiniteNumber(memory?.heapUsedBytes);
  const rssBytes = asFiniteNumber(memory?.rssBytes);
  const externalBytes = asFiniteNumber(memory?.externalBytes);
  const arrayBuffersBytes = asFiniteNumber(memory?.arrayBuffersBytes);
  if (heapTotalBytes === undefined || heapUsedBytes === undefined || rssBytes === undefined) {
    throw new Error("Gateway status did not report process memory");
  }
  const toMb = (bytes: number) => bytes / 1024 / 1024;
  return {
    atMs: performance.now() - runStartedAt,
    heapTotalMb: toMb(heapTotalBytes),
    heapUsedMb: toMb(heapUsedBytes),
    rssMb: toMb(rssBytes),
    ...(externalBytes === undefined ? {} : { externalMb: toMb(externalBytes) }),
    ...(arrayBuffersBytes === undefined ? {} : { arrayBuffersMb: toMb(arrayBuffersBytes) }),
  };
}

export async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("failed to allocate port")));
        return;
      }
      const { port } = address;
      server.close(() => resolve(port));
    });
  });
}

export async function requestProbeStatus(
  port: number,
  pathname: string,
): Promise<{ errorKind: string | null; status: number | null }> {
  try {
    const status = await requestStatus(port, pathname);
    return {
      errorKind: status === 200 ? null : `http-${status}`,
      status,
    };
  } catch (error) {
    return {
      errorKind: classifyProbeErrorKind(error),
      status: null,
    };
  }
}

function classifyProbeErrorKind(error: unknown): string {
  if (typeof error === "object" && error !== null) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && code.trim()) {
      return code.trim().toLowerCase();
    }
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string" && message.toLowerCase().includes("probe timeout")) {
      return "timeout";
    }
    const name = (error as { name?: unknown }).name;
    if (typeof name === "string" && name.trim()) {
      return name.trim().toLowerCase();
    }
  }
  return "error";
}

export function readProcessRssMb(pid: number | undefined): number | null {
  if (!pid) {
    return null;
  }
  if (process.platform === "win32") {
    return readWindowsProcessMetrics(pid)?.rssMb ?? null;
  }
  const result = spawnSync("ps", ["-o", "rss=", "-p", String(pid)], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (result.status !== 0) {
    return null;
  }
  const rssKb = parseProcessRssKb(result.stdout);
  return rssKb === null ? null : rssKb / 1024;
}

export function startGatewayRssSampling(child: Pick<ChildProcess, "pid">) {
  let maxRssMb: number | null = null;
  const sample = () => {
    const rssMb = readProcessRssMb(child.pid);
    if (rssMb != null) {
      maxRssMb = maxRssMb == null ? rssMb : Math.max(maxRssMb, rssMb);
    }
    return maxRssMb;
  };
  let timer: ReturnType<typeof setTimeout>;
  const tick = () => {
    sample();
    timer = setTimeout(tick, 100);
    timer.unref?.();
  };
  tick();
  return { sample, stop: () => clearTimeout(timer) };
}

export function parseProcessRssKb(raw: string): number | null {
  const value = raw.trim();
  if (!/^[1-9][0-9]*$/u.test(value)) {
    return null;
  }
  const rssKb = Number(value);
  return Number.isSafeInteger(rssKb) ? rssKb : null;
}

function readWindowsProcessMetrics(pid: number): { cpuMs: number; rssMb: number } | null {
  const command = [
    "$ErrorActionPreference = 'Stop'",
    "[System.Globalization.CultureInfo]::CurrentCulture = [System.Globalization.CultureInfo]::InvariantCulture",
    `$process = Get-Process -Id ${pid}`,
    "[Console]::Out.Write(('{0:R},{1}' -f $process.CPU, $process.WorkingSet64))",
  ].join("; ");
  const result = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", command],
    {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 1_000,
      windowsHide: true,
    },
  );
  if (result.status !== 0) {
    return null;
  }
  const match = /^([0-9]+(?:\.[0-9]+)?),([1-9][0-9]*)$/u.exec(result.stdout.trim());
  if (!match) {
    return null;
  }
  const cpuSeconds = Number(match[1]);
  const rssBytes = Number(match[2]);
  if (!Number.isFinite(cpuSeconds) || !Number.isSafeInteger(rssBytes)) {
    return null;
  }
  return { cpuMs: cpuSeconds * 1_000, rssMb: rssBytes / (1024 * 1024) };
}

function requestStatus(port: number, pathname: string): Promise<number> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (run: () => void) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      run();
    };
    const req = request({ host: "127.0.0.1", method: "HEAD", path: pathname, port }, (res) => {
      const status = res.statusCode ?? 0;
      settle(() => resolve(status));
    });
    req.on("error", (error) => settle(() => reject(error)));
    const timer = setTimeout(() => {
      const error = new Error("probe timeout");
      settle(() => reject(error));
      req.destroy(error);
    }, PROBE_REQUEST_TIMEOUT_MS);
    timer.unref?.();
    req.end();
  });
}
