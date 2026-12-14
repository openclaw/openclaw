import { spawnSync } from "node:child_process";
import { readFileSync, statfsSync } from "node:fs";
import { freemem } from "node:os";
import path from "node:path";
import { hasLinuxMemoryContainment, readProcessCgroupV2Snapshot } from "../lib/process-memory.mts";

const decimal = (s: string) => (/^\d+$/u.test(s.trim()) ? Number(s.trim()) : Number.NaN);

export function measurementMemoryScope(): string | undefined {
  try {
    const receipt: unknown = JSON.parse(process.env.OPENCLAW_MANAGED_MEMORY_SCOPE ?? "null");
    if (
      !receipt ||
      typeof receipt !== "object" ||
      !("launcherPid" in receipt) ||
      receipt.launcherPid !== process.ppid ||
      "measurementPid" in receipt
    ) {
      return undefined;
    }
    return JSON.stringify({ ...receipt, measurementPid: process.pid });
  } catch {
    return undefined;
  }
}

export function requireDedicatedHeapBoundary(): void {
  try {
    const receipt: unknown = JSON.parse(process.env.OPENCLAW_MANAGED_MEMORY_SCOPE ?? "null");
    if (
      process.platform !== "linux" ||
      !receipt ||
      typeof receipt !== "object" ||
      !("measurementPid" in receipt) ||
      receipt.measurementPid !== process.ppid ||
      !("unit" in receipt) ||
      typeof receipt.unit !== "string" ||
      !/^openclaw-check-[0-9a-f-]{36}\.scope$/u.test(receipt.unit) ||
      !("maxBytes" in receipt) ||
      typeof receipt.maxBytes !== "number" ||
      !Number.isSafeInteger(receipt.maxBytes) ||
      receipt.maxBytes <= 0 ||
      !hasLinuxMemoryContainment(receipt.maxBytes, {}, receipt.unit)
    ) {
      throw new Error("missing launcher scope");
    }
    const managerEnv: NodeJS.ProcessEnv = { PATH: process.env.PATH };
    if (
      !("managerEnv" in receipt) ||
      !receipt.managerEnv ||
      typeof receipt.managerEnv !== "object"
    ) {
      throw new Error("missing manager endpoint");
    }
    for (const key of ["XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"] as const) {
      const value: unknown = Reflect.get(receipt.managerEnv, key);
      if (value !== undefined && typeof value !== "string") {
        throw new Error("invalid manager endpoint");
      }
      if (typeof value === "string") {
        managerEnv[key] = value;
      }
    }
    const manager = spawnSync(
      "systemctl",
      [
        "--user",
        "show",
        receipt.unit,
        "--property=ControlGroup",
        "--property=Transient",
        "--property=ActiveState",
        "--property=MemoryMax",
        "--property=MemorySwapMax",
        "--property=OOMPolicy",
      ],
      {
        encoding: "utf8",
        timeout: 5_000,
        killSignal: "SIGKILL",
        env: managerEnv,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const fields = Object.fromEntries(
      (manager.stdout ?? "")
        .trim()
        .split("\n")
        .map((line) => line.split("=")),
    );
    if (
      manager.error ||
      manager.status !== 0 ||
      fields.Transient !== "yes" ||
      fields.ActiveState !== "active" ||
      fields.MemoryMax !== String(receipt.maxBytes) ||
      fields.MemorySwapMax !== "0" ||
      fields.OOMPolicy !== "kill" ||
      !fields.ControlGroup?.endsWith("/" + receipt.unit) ||
      readFileSync("/proc/self/cgroup", "utf8").trim() !== "0::" + fields.ControlGroup
    ) {
      throw new Error("launcher scope does not match manager");
    }
    const hierarchy = readProcessCgroupV2Snapshot({}, { includeMemoryDetails: true });
    const leaf = hierarchy?.[0];
    const root = hierarchy?.at(-1);
    if (!hierarchy || !leaf || !root || root === leaf) {
      throw new Error("incomplete memory hierarchy");
    }
    const kernelFile = (directory: string, name: string) => {
      const file = path.join(directory, name);
      if (statfsSync(file).type !== 0x63677270) {
        throw new Error("not cgroup2");
      }
      return readFileSync(file, "utf8");
    };
    try {
      kernelFile(root.directory, "cgroup.type");
      throw new Error("hidden memory ancestry");
    } catch (err) {
      if (!(err instanceof Error && "code" in err && err.code === "ENOENT")) {
        throw err;
      }
    }
    let outsideHeadroom = freemem();
    for (const parent of hierarchy.slice(1, -1)) {
      const maximum = kernelFile(parent.directory, "memory.max").trim();
      if (maximum === "max") {
        continue;
      }
      outsideHeadroom = Math.min(
        outsideHeadroom,
        decimal(maximum) - decimal(kernelFile(parent.directory, "memory.current")),
      );
    }
    const limit = decimal(kernelFile(leaf.directory, "memory.max"));
    if (
      limit !== receipt.maxBytes ||
      !Number.isSafeInteger(outsideHeadroom) ||
      outsideHeadroom <= 0 ||
      limit > outsideHeadroom / 2
    ) {
      throw new Error("insufficient memory outside scope");
    }
  } catch {
    throw new Error("heap preload refused: launcher-owned hard memory containment not verified");
  }
}
