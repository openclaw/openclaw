import { readFileSync } from "node:fs";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path/posix";
import { decodeMountInfoPath } from "@openclaw/normalization-core/mountinfo-path";

const HOST_VM_INFO = 2;
const HOST_VM_INFO_COUNT = 14;
const FREE_COUNT_INDEX = 0;
const INACTIVE_COUNT_INDEX = 2;
const PURGEABLE_COUNT_INDEX = 12;

type MachVmSymbols = {
  mach_host_self: () => number;
  host_statistics: (host: number, flavor: number, info: Uint32Array, count: Uint32Array) => number;
  getpagesize: () => number;
};

let machVmSymbols: MachVmSymbols | undefined;

function readMachAvailableMemoryBytes(): number {
  if (!machVmSymbols) {
    // SAFETY: Bun's built-in FFI binds only these libSystem Mach VM statistics calls.
    const ffi = createRequire(import.meta.url)("bun:ffi") as {
      dlopen(
        path: string,
        symbols: Record<string, { args: string[]; returns: string }>,
      ): { symbols: MachVmSymbols };
    };
    machVmSymbols = ffi.dlopen("/usr/lib/libSystem.B.dylib", {
      mach_host_self: { args: [], returns: "u32" },
      host_statistics: { args: ["u32", "i32", "ptr", "ptr"], returns: "i32" },
      getpagesize: { args: [], returns: "i32" },
    }).symbols;
  }
  const counters = new Uint32Array(HOST_VM_INFO_COUNT);
  const count = new Uint32Array([HOST_VM_INFO_COUNT]);
  if (
    machVmSymbols.host_statistics(machVmSymbols.mach_host_self(), HOST_VM_INFO, counters, count) !==
    0
  ) {
    return 0;
  }
  return (
    (counters[FREE_COUNT_INDEX]! +
      counters[INACTIVE_COUNT_INDEX]! +
      counters[PURGEABLE_COUNT_INDEX]!) *
    machVmSymbols.getpagesize()
  );
}

function readProcessAvailableMemoryBytes(): number {
  return process.platform === "darwin" && process.versions.bun
    ? readMachAvailableMemoryBytes()
    : process.availableMemory();
}

export function readHostFreeMemoryBytes(): number {
  if (process.platform !== "darwin") {
    return os.freemem();
  }
  const available = readProcessAvailableMemoryBytes();
  return available > 0 ? available : os.freemem();
}

export function readLinuxFreeSwapBytes(): number {
  if (process.platform !== "linux") {
    return 0;
  }
  try {
    const meminfo = readFileSync("/proc/meminfo", "utf8");
    const free = /^SwapFree:[ \t]+(\d+)[ \t]+kB$/mu.exec(meminfo);
    let available = Number(free?.[1] ?? 0) * 1024;
    if (!available) {
      return 0;
    }
    const groups = readFileSync("/proc/self/cgroup", "utf8");
    const membership = parseCgroupV2Membership(groups);
    if (!membership) {
      const legacy = groups
        .trimEnd()
        .split("\n")
        .every((line) => /^[1-9]\d*:[^:]+:\//u.test(line));
      return legacy ? available : 0;
    }
    const view = readCgroupV2View(membership);
    if (!view?.verified || !view.leaf || view.directories[0] !== view.leaf) {
      return 0;
    }
    for (const directory of view.directories) {
      const max = readCgroupV2File(directory, "memory.swap.max", view.overmounts)?.trim();
      if (max === "max") {
        continue;
      }
      if (
        max === undefined &&
        directory === CGROUP_V2_MOUNT &&
        !view.delegated &&
        !view.overmounts.has(path.join(directory, "memory.swap.max"))
      ) {
        continue;
      }
      if (!max || !/^\d+$/u.test(max)) {
        return 0;
      }
      const limit = Number(max);
      const used = readCgroupV2Number(directory, "memory.swap.current", view.overmounts);
      if (used === undefined || used >= limit) {
        return 0;
      }
      available = Math.min(available, limit - used);
    }
    return available;
  } catch {
    return 0;
  }
}

let processCgroup: { membership: string; view: ReturnType<typeof readCgroupV2View> } | undefined;

function readProcessCgroupV2View() {
  if (process.platform !== "linux" || process.versions.bun) {
    return undefined;
  }
  const membership = readCgroupV2Membership();
  if (membership && processCgroup?.membership !== membership) {
    processCgroup = { membership, view: readCgroupV2View(membership) };
  }
  return membership ? processCgroup?.view : undefined;
}

export type ProcessMemory = { limitBytes: number; availableBytes: number | undefined };

function readProcessMemoryIn(
  view: ReturnType<typeof readCgroupV2View>,
  files?: MemorySnapshot,
): ProcessMemory {
  const leaf = view?.verified ? readLeafCgroupMemory(view, files) : undefined;
  const memory =
    leaf && (view?.delegated || leaf.availableBytes !== undefined)
      ? leaf
      : {
          limitBytes: process.constrainedMemory(),
          availableBytes: readProcessAvailableMemoryBytes(),
        };
  for (const directory of view?.verified ? view.directories : []) {
    if (directory === view?.leaf) {
      continue;
    }
    const limit = readCgroupV2Limit(directory, view?.overmounts, files);
    if (!Number.isFinite(limit)) {
      continue;
    }
    memory.limitBytes = Math.min(memory.limitBytes || Infinity, limit);
    const current = readCgroupV2Number(directory, "memory.current", view?.overmounts, files);
    memory.availableBytes =
      current === undefined || memory.availableBytes === undefined
        ? undefined
        : Math.min(
            memory.availableBytes,
            Math.max(
              0,
              limit - cgroupV2WorkingSetBytes(directory, current, view?.overmounts, files),
            ),
          );
  }
  return memory;
}

export function readProcessMemory(): ProcessMemory {
  return readProcessMemoryIn(readProcessCgroupV2View());
}

type MemorySnapshot = ReadonlyMap<string, string>;

async function readKernelFile(pathname: string) {
  try {
    return await fs.readFile(pathname, "utf8");
  } catch {
    return undefined;
  }
}

export async function readProcessMemoryAsync(): Promise<ProcessMemory> {
  if (process.platform !== "linux" || process.versions.bun) {
    return readProcessMemoryIn(undefined);
  }
  const membership = parseCgroupV2Membership((await readKernelFile("/proc/self/cgroup")) ?? "");
  if (!membership) {
    return readProcessMemoryIn(undefined);
  }
  const view = parseCgroupV2View(membership, await readKernelFile("/proc/self/mountinfo"));
  if (!view?.verified) {
    return readProcessMemoryIn(undefined);
  }
  const files = new Map<string, string>();
  const capture = async (pathname: string) => {
    if (!view.overmounts.has(pathname)) {
      const data = await readKernelFile(pathname);
      if (data !== undefined) {
        files.set(pathname, data);
      }
    }
  };
  await capture("/proc/self/limits");
  for (const directory of view.directories) {
    await Promise.all([capture(`${directory}/memory.high`), capture(`${directory}/memory.max`)]);
    if (Number.isFinite(readCgroupV2Limit(directory, view.overmounts, files))) {
      await Promise.all([
        capture(`${directory}/memory.current`),
        capture(`${directory}/memory.stat`),
      ]);
    }
  }
  return readProcessMemoryIn(view, files);
}

export function readProcessMemoryLimitBytes(): number {
  const view = readProcessCgroupV2View();
  if (!view?.verified) {
    return process.constrainedMemory();
  }
  const processLimit = view.delegated ? readLibuvMemoryRlimit() : process.constrainedMemory();
  let limit = processLimit || Infinity;
  for (const directory of view.directories) {
    limit = Math.min(limit, readCgroupV2Limit(directory, view.overmounts));
  }
  return Number.isFinite(limit) ? limit : processLimit;
}

export function isMemoryPressureHigh(): boolean {
  const view = readProcessCgroupV2View();
  const { limitBytes, availableBytes } = readProcessMemoryIn(view);
  if (
    Number.isSafeInteger(limitBytes) &&
    limitBytes > 0 &&
    availableBytes !== undefined &&
    availableBytes <= limitBytes * 0.2
  ) {
    return true;
  }
  if (process.platform !== "linux" || process.versions.bun) {
    return false;
  }
  const free = readHostFreeMemoryBytes();
  return (free > 0 && free <= os.totalmem() * 0.2) || isCgroupV2AncestorPressured(view);
}

const CGROUP_V2_MOUNT = "/sys/fs/cgroup";

function parseCgroupV2Membership(groups: string): string | undefined {
  return /^0::(\/.*)$/mu.exec(groups)?.[1];
}

function readCgroupV2Membership(): string | undefined {
  try {
    return parseCgroupV2Membership(readFileSync("/proc/self/cgroup", "utf8"));
  } catch {
    return undefined;
  }
}

function directoriesToMount(start: string): string[] {
  let directory = start;
  const directories = [directory];
  while (directory !== CGROUP_V2_MOUNT) {
    directory = path.dirname(directory);
    directories.push(directory);
  }
  return directories;
}

function readCgroupV2View(
  membership = process.platform === "linux" ? readCgroupV2Membership() : undefined,
) {
  if (!membership) {
    return undefined;
  }
  let mountinfo: string | undefined;
  try {
    mountinfo = readFileSync("/proc/self/mountinfo", "utf8");
  } catch {}
  return parseCgroupV2View(membership, mountinfo);
}

function parseCgroupV2View(membership: string, mountinfo: string | undefined) {
  const overmounts = new Set<string>();
  if (mountinfo === undefined) {
    if (membership.split("/").includes("..")) {
      return undefined;
    }
    const leaf = path.resolve(CGROUP_V2_MOUNT, `.${membership}`);
    return {
      leaf,
      directories: directoriesToMount(leaf),
      overmounts,
      verified: false,
      delegated: false,
    };
  }
  const views = [
    ...mountinfo.matchAll(
      /^(\d+) (\d+) (\d+:\d+) (\S+) (\/sys\/fs\/cgroup(?:\/\S*)?) .*? - (\S+) /gmu,
    ),
  ].map(([, id, parent, device, root, point, type]) => ({
    id,
    parent,
    device,
    root: decodeMountInfoPath(root!),
    point: decodeMountInfoPath(point!),
    type,
  }));
  const atMount = views.filter(({ point }) => point === CGROUP_V2_MOUNT);
  const visible = atMount.filter(({ id }) => !atMount.some(({ parent }) => parent === id));
  const controller = visible.length === 1 ? visible[0] : undefined;
  if (
    !controller ||
    controller.type !== "cgroup2" ||
    !controller.root.startsWith("/") ||
    controller.root.split("/").includes("..")
  ) {
    return undefined;
  }
  const relative = path.relative(controller.root, membership);
  const delegated = controller.root !== "/";
  if (membership.split("/").includes("..") || relative.split("/")[0] === "..") {
    return { leaf: undefined, directories: [], overmounts, verified: true, delegated };
  }
  const leaf = path.join(CGROUP_V2_MOUNT, relative);
  const directories = directoriesToMount(leaf);
  const visibleParents = [controller];
  for (const current of visibleParents) {
    const children = views.filter(({ parent, id }) => parent === current.id && id !== current.id);
    const points = new Set(children.map(({ point }) => point));
    for (const child of children) {
      if (
        directoriesToMount(child.point)
          .slice(1)
          .some((ancestor) => points.has(ancestor))
      ) {
        continue;
      }
      const expected = path.join(controller.root, path.relative(CGROUP_V2_MOUNT, child.point));
      if (
        child.type === "cgroup2" &&
        child.device === controller.device &&
        child.root === expected
      ) {
        visibleParents.push(child);
      } else {
        overmounts.add(child.point);
      }
    }
  }
  return {
    leaf,
    directories: directories.slice(
      directories.findLastIndex((directory) => overmounts.has(directory)) + 1,
    ),
    overmounts,
    verified: true,
    delegated,
  };
}

function readCgroupV2File(
  directory: string,
  file: string,
  overmounts?: ReadonlySet<string>,
  files?: MemorySnapshot,
): string | undefined {
  const pathname = path.join(directory, file);
  if (overmounts?.has(pathname)) {
    return undefined;
  }
  if (files) {
    return files.get(pathname);
  }
  try {
    return readFileSync(pathname, "utf8");
  } catch {
    return undefined;
  }
}

function readCgroupV2Number(
  directory: string,
  file: string,
  overmounts?: ReadonlySet<string>,
  files?: MemorySnapshot,
): number | undefined {
  const value = readCgroupV2File(directory, file, overmounts, files)?.trim();
  return value !== undefined && /^\d+$/u.test(value) ? Number(value) : undefined;
}

function readCgroupV2Limit(
  directory: string,
  overmounts?: ReadonlySet<string>,
  files?: MemorySnapshot,
): number {
  return Math.min(
    readCgroupV2Number(directory, "memory.high", overmounts, files) ?? Infinity,
    readCgroupV2Number(directory, "memory.max", overmounts, files) ?? Infinity,
  );
}

function readLibuvMemoryRlimit(files?: MemorySnapshot) {
  const [major = 0, minor = 0, patch = 0] = process.versions.uv.split(".").map(Number);
  let limit = Infinity;
  if (major < 1 || (major === 1 && (minor < 52 || (minor === 52 && patch < 1)))) {
    return limit;
  }
  try {
    const limits = files
      ? (files.get("/proc/self/limits") ?? "")
      : readFileSync("/proc/self/limits", "utf8");
    for (const match of limits.matchAll(/^Max (?:address space|data size)\s+(\d+)\s+/gmu)) {
      const soft = Number(match[1]);
      if (Number.isSafeInteger(soft) && soft > 0) {
        limit = Math.min(limit, soft);
      }
    }
  } catch {}
  return limit;
}

function readLeafCgroupMemory(
  view: NonNullable<ReturnType<typeof readCgroupV2View>>,
  files?: MemorySnapshot,
) {
  const leaf = view.leaf && view.directories.includes(view.leaf) ? view.leaf : undefined;
  const high = leaf && readCgroupV2File(leaf, "memory.high", view.overmounts, files)?.trim();
  const max = leaf && readCgroupV2File(leaf, "memory.max", view.overmounts, files)?.trim();
  const limits = [high, max].map((value) =>
    value === "max" ? Infinity : value && /^\d+$/u.test(value) ? Number(value) : undefined,
  );
  const limitBytes = Math.min(...limits.map((limit) => limit ?? Infinity));
  let availableBytes: number | undefined;
  if (leaf && limits.every((limit) => limit !== undefined) && limitBytes > 0) {
    if (limitBytes > os.totalmem()) {
      availableBytes = os.freemem();
    } else {
      const current = readCgroupV2Number(leaf, "memory.current", view.overmounts, files);
      if (current !== undefined) {
        availableBytes = Math.max(
          0,
          limitBytes - cgroupV2WorkingSetBytes(leaf, current, view.overmounts, files),
        );
      }
    }
  }
  return {
    limitBytes: Math.min(limitBytes || Infinity, readLibuvMemoryRlimit(files)),
    availableBytes,
  };
}

export function readCgroupV2MemoryLimits(files: readonly string[]): Record<string, number> {
  const limits: Record<string, number> = {};
  const view = readCgroupV2View();
  for (const directory of view?.directories ?? []) {
    for (const file of files) {
      const value = readCgroupV2Number(directory, file, view?.overmounts);
      if (value !== undefined) {
        limits[file] = Math.min(limits[file] ?? Infinity, value);
      }
    }
  }
  return limits;
}

export function captureCgroupV2WorkingSetReader(): (() => number | undefined) | undefined {
  const view = readCgroupV2View();
  if (!view) {
    return undefined;
  }
  let found: { directory: string; limit: number } | undefined;
  for (const directory of view.directories) {
    const limit = readCgroupV2Number(directory, "memory.max", view.overmounts);
    if (limit !== undefined && (!found || limit < found.limit)) {
      found = { directory, limit };
    }
  }
  if (!found) {
    return undefined;
  }
  const { directory } = found;
  return () => {
    const current = readCgroupV2Number(directory, "memory.current", view.overmounts);
    return current === undefined
      ? undefined
      : cgroupV2WorkingSetBytes(directory, current, view.overmounts);
  };
}

function isCgroupV2AncestorPressured(view: ReturnType<typeof readCgroupV2View>): boolean {
  if (!view?.verified) {
    return false;
  }
  return view.directories.some((directory) => {
    if (directory === view.leaf) {
      return false;
    }
    const limit = readCgroupV2Limit(directory, view.overmounts);
    if (!Number.isFinite(limit)) {
      return false;
    }
    const threshold = limit * 0.8;
    const current = readCgroupV2Number(directory, "memory.current", view.overmounts);
    return (
      current !== undefined &&
      current >= threshold &&
      cgroupV2WorkingSetBytes(directory, current, view.overmounts) >= threshold
    );
  });
}

function cgroupV2WorkingSetBytes(
  directory: string,
  current: number,
  overmounts?: ReadonlySet<string>,
  files?: MemorySnapshot,
): number {
  const stat = readCgroupV2File(directory, "memory.stat", overmounts, files);
  const inactiveFile = Number(stat?.match(/^inactive_file (\d+)$/mu)?.[1] ?? 0);
  return Math.max(0, current - inactiveFile);
}

export function readEffectiveMemoryLimit() {
  const total = os.totalmem();
  const cgroup = readCgroupV2MemoryLimits(["memory.max"])["memory.max"];
  return {
    memoryLimitBytes: cgroup === undefined ? total : Math.min(total, cgroup),
    memoryLimitSource:
      cgroup !== undefined && cgroup <= total ? ("cgroup-v2" as const) : ("host" as const),
  };
}
