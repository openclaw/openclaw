import { readFileSync, statSync } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";
import { decodeMountInfoPath } from "@openclaw/normalization-core/mountinfo-path";
import { resolveStateDir } from "../config/state-dir.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { toErrorObject } from "./errors.js";
import { LruCache } from "./lru-cache.js";

const DEFAULT_IO_THREADS = 4;
const VOLUMES_FRESH_MS = 1_000;

type Slot = { volume: string; start: () => void };

const volumeIo = resolveGlobalSingleton(Symbol.for("openclaw.volumeIo"), () => {
  const threads = Number(process.env.UV_THREADPOOL_SIZE) || DEFAULT_IO_THREADS;
  const mountPoints: string[] = [];
  return {
    perVolume: Math.max(1, Math.floor(threads / 2)),
    total: Math.max(1, threads - 1),
    running: new Set<Slot>(),
    waiting: new Set<Slot>(),
    stateVolumeDirectories: new LruCache<true>(1_024),
    mountPoints,
    mountTable: undefined as string | undefined,
    stateVolume: "",
    readAt: Number.NEGATIVE_INFINITY,
  };
});

function volumeOf(filePath: string): string {
  return (
    volumeIo.mountPoints.find(
      (mount) => mount === "/" || filePath === mount || filePath.startsWith(`${mount}/`),
    ) ??
    (process.platform === "darwin" ? /^\/Volumes\/[^/]+/u.exec(filePath)?.[0] : undefined) ??
    path.parse(filePath).root
  );
}

function readMountTable(): string | undefined {
  if (process.platform !== "linux") {
    return undefined;
  }
  try {
    return readFileSync("/proc/self/mountinfo", "utf8");
  } catch {
    return undefined;
  }
}

function refreshVolumes(): void {
  const now = performance.now();
  if (now - volumeIo.readAt < VOLUMES_FRESH_MS) {
    return;
  }
  volumeIo.readAt = now;
  const mountTable = readMountTable();
  if (mountTable === undefined || mountTable !== volumeIo.mountTable) {
    volumeIo.stateVolumeDirectories.clear();
    volumeIo.mountTable = mountTable;
    volumeIo.mountPoints = (mountTable ?? "")
      .split("\n")
      .flatMap((line) => line.split(" ", 5)[4] ?? [])
      .map(decodeMountInfoPath)
      .toSorted((left, right) => right.length - left.length);
  }
  volumeIo.stateVolume = volumeOf(resolveStateDir());
}

function hasCapacity(volume: string): boolean {
  const { perVolume, running, stateVolume, total } = volumeIo;
  if (running.size >= total) {
    return false;
  }
  if (volume === stateVolume) {
    return true;
  }
  let used = 0;
  for (const slot of running) {
    used += Number(slot.volume === volume);
  }
  return used < perVolume;
}

export async function runVolumeIo<T>(
  filePath: string,
  task: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  signal?.throwIfAborted();
  const { running, waiting } = volumeIo;
  refreshVolumes();
  const slot: Slot = { volume: volumeOf(path.resolve(filePath)), start: () => undefined };
  if (hasCapacity(slot.volume)) {
    running.add(slot);
  } else {
    await new Promise<void>((resolve, reject) => {
      const abort = () => {
        waiting.delete(slot);
        reject(toErrorObject(signal?.reason, "Volume I/O aborted"));
      };
      slot.start = () => {
        waiting.delete(slot);
        signal?.removeEventListener("abort", abort);
        running.add(slot);
        resolve();
      };
      waiting.add(slot);
      signal?.addEventListener("abort", abort, { once: true });
    });
  }
  try {
    return await task();
  } finally {
    running.delete(slot);
    for (const waiter of waiting) {
      if (hasCapacity(waiter.volume)) {
        waiter.start();
      }
    }
  }
}

export function isOnStateVolume(filePath: string): boolean {
  refreshVolumes();
  return volumeIo.stateVolumeDirectories.get(path.dirname(filePath)) === true;
}

export async function runKnownDirectoryIo<T>(
  filePath: string,
  task: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  return isOnStateVolume(filePath) ? await task() : await runVolumeIo(filePath, task, signal);
}

export async function runRealPathIo<T>(
  realPath: string,
  task: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (isOnStateVolume(realPath)) {
    return await task();
  }
  return await runVolumeIo(
    realPath,
    async () => {
      const result = await task();
      const directory = path.dirname(realPath);
      const device = (await stat(directory).catch(() => undefined))?.dev;
      const stateDevice = statSync(resolveStateDir(), { throwIfNoEntry: false })?.dev;
      if (device !== undefined && device === stateDevice) {
        volumeIo.stateVolumeDirectories.set(directory, true);
      }
      return result;
    },
    signal,
  );
}
