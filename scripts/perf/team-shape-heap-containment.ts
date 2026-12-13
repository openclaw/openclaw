import { readFileSync, statfsSync } from "node:fs";
import { freemem } from "node:os";
import path from "node:path";
import { readProcessCgroupV2Snapshot } from "../lib/process-memory.mts";

type Boundary = {
  members: string;
  descendants: string;
  hardLimit: string | null;
  swapLimit: string;
  outsideHeadroom: number;
};
const decimal = (s: string | null) =>
  s !== null && /^\d+$/u.test(s.trim()) ? Number(s.trim()) : NaN;

// Pure policy: a soft or inherited limit does not isolate this process.
export function isDedicatedHeapBoundary(boundary: Boundary, pid: number) {
  const limit = decimal(boundary.hardLimit);
  return (
    Number.isSafeInteger(limit) &&
    limit > 0 &&
    Number.isSafeInteger(boundary.outsideHeadroom) &&
    boundary.outsideHeadroom > 0 &&
    limit <= boundary.outsideHeadroom / 2 &&
    boundary.members.trim() === String(pid) &&
    /^nr_descendants\s+0$/mu.test(boundary.descendants) &&
    decimal(boundary.swapLimit) === 0
  );
}

export function requireDedicatedHeapBoundary(): void {
  let verified = false;
  try {
    const hierarchy = readProcessCgroupV2Snapshot({}, { includeMemoryDetails: true });
    const leaf = hierarchy?.[0];
    if (leaf && hierarchy) {
      // Read from the process's mapped kernel controller, not from an env flag or a soft limit.
      const kernelFile = (directory: string, name: string) => {
        const file = path.join(directory, name);
        if (statfsSync(file).type !== 0x63677270) throw new Error("not cgroup2");
        return readFileSync(file, "utf8");
      };
      const hardLimit = kernelFile(leaf.directory, "memory.max");
      const root = hierarchy.at(-1);
      if (!root || root === leaf || statfsSync(root.directory).type !== 0x63677270) {
        throw new Error("incomplete memory hierarchy");
      }
      // A delegated namespace root can hide a tighter shared ancestor. Only the
      // actual unified root lacks cgroup.type; EACCES is not proof of absence.
      try {
        kernelFile(root.directory, "cgroup.type");
        throw new Error("hidden memory ancestry");
      } catch (err) {
        if (!(err instanceof Error && "code" in err && err.code === "ENOENT")) throw err;
      }
      let outsideHeadroom = freemem();
      for (const parent of hierarchy.slice(1, -1)) {
        const maximum = kernelFile(parent.directory, "memory.max").trim();
        if (maximum === "max") continue;
        outsideHeadroom = Math.min(
          outsideHeadroom,
          decimal(maximum) - decimal(kernelFile(parent.directory, "memory.current")),
        );
      }
      verified = isDedicatedHeapBoundary(
        {
          members: kernelFile(leaf.directory, "cgroup.procs"),
          descendants: kernelFile(leaf.directory, "cgroup.stat"),
          hardLimit,
          swapLimit: kernelFile(leaf.directory, "memory.swap.max"),
          outsideHeadroom,
        },
        process.pid,
      );
    }
  } catch {
    // Unavailable or ambiguous kernel evidence is not permission to allocate.
  }
  if (!verified)
    throw new Error("heap preload refused: dedicated hard memory containment not verified");
}
