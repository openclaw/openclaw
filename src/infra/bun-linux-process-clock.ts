import { createRequire } from "node:module";
import { getEnvironmentData, isMainThread, setEnvironmentData } from "node:worker_threads";

const key = "openclaw.bun.linux-process-clock.v1";

function monotonicReader(): () => bigint {
  // SAFETY: On Linux x64 clock_gettime writes two signed 64-bit longs to the caller's timespec.
  const ffi = createRequire(import.meta.url)("bun:ffi") as {
    dlopen(
      path: string,
      symbols: Record<string, { args: string[]; returns: string }>,
    ): { symbols: { clock_gettime(id: number, time: BigInt64Array): number } };
  };
  const libc = ffi.dlopen("libc.so.6", {
    clock_gettime: { args: ["i32", "ptr"], returns: "i32" },
  });
  const CLOCK_MONOTONIC = 1;
  const time = new BigInt64Array(2);
  return () => {
    if (libc.symbols.clock_gettime(CLOCK_MONOTONIC, time) !== 0) {
      throw new Error("Cannot read CLOCK_MONOTONIC for Bun workers");
    }
    return time[0]! * 1_000_000_000n + time[1]!;
  };
}

export function selectBunLinuxProcessClock(): (() => bigint) | undefined {
  if (process.platform !== "linux" || process.arch !== "x64") {
    return undefined;
  }
  const inherited: unknown = getEnvironmentData(key);
  if (inherited === "wall") {
    return undefined;
  }
  const owner = isMainThread && inherited === undefined;
  if (!owner && inherited !== "monotonic") {
    return () => {
      throw new Error("Bun worker did not inherit a process clock");
    };
  }
  try {
    const read = monotonicReader();
    read();
    if (owner) {
      setEnvironmentData(key, "monotonic");
    }
    return read;
  } catch (cause) {
    if (!owner) {
      return () => {
        throw new Error("Inherited CLOCK_MONOTONIC is unavailable", { cause });
      };
    }
    setEnvironmentData(key, "wall");
    return undefined;
  }
}
