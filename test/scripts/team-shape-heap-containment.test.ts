import { spawnSync } from "node:child_process";
import { readFileSync, statfsSync, type StatsFs } from "node:fs";
import { freemem } from "node:os";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  hasLinuxMemoryContainment,
  readProcessCgroupV2Snapshot,
} from "../../scripts/lib/process-memory.mts";
import {
  measurementMemoryScope,
  requireDedicatedHeapBoundary,
} from "../../scripts/perf/team-shape-heap-containment.ts";

vi.mock("node:child_process", () => ({ spawnSync: vi.fn() }));
vi.mock("node:fs", () => ({ readFileSync: vi.fn(), statfsSync: vi.fn() }));
vi.mock("node:os", () => ({ freemem: vi.fn() }));
// mock-isolation: synthetic cgroup fixtures must not read the host memory hierarchy.
vi.mock("../../scripts/lib/process-memory.mts", () => ({
  hasLinuxMemoryContainment: vi.fn(),
  readProcessCgroupV2Snapshot: vi.fn(),
}));
const unit = "openclaw-check-00000000-0000-4000-8000-000000000000.scope";
const group = "/user.slice/" + unit;
const root = "/sys/fs/cgroup";
const fields = {
  ControlGroup: group,
  Transient: "yes",
  ActiveState: "active",
  MemoryMax: "268435456",
  MemorySwapMax: "0",
  OOMPolicy: "kill",
};
const files: Record<string, string> = {};
function manager(delta: Partial<typeof fields> = {}) {
  vi.mocked(spawnSync).mockReturnValue({
    pid: 1,
    output: [],
    stderr: "",
    status: 0,
    signal: null,
    stdout: Object.entries({ ...fields, ...delta })
      .map(([key, value]) => key + "=" + value)
      .join("\n"),
  });
}
beforeEach(() => {
  vi.stubEnv(
    "OPENCLAW_MANAGED_MEMORY_SCOPE",
    JSON.stringify({
      unit,
      maxBytes: 268435456,
      measurementPid: process.ppid,
      managerEnv: { XDG_RUNTIME_DIR: "/private/user-runtime" },
    }),
  );
  vi.mocked(hasLinuxMemoryContainment).mockReturnValue(true);
  vi.mocked(readProcessCgroupV2Snapshot).mockReturnValue([
    { directory: root + group, counters: {} },
    { directory: root + "/user.slice", counters: {} },
    { directory: root, counters: {} },
  ]);
  for (const key of Object.keys(files)) {
    delete files[key];
  }
  Object.assign(files, {
    "/proc/self/cgroup": "0::" + group + "\n",
    [root + group + "/memory.max"]: "268435456",
    [root + "/user.slice/memory.max"]: "max",
  });
  vi.mocked(freemem).mockReturnValue(2 ** 30);
  vi.mocked(statfsSync).mockReturnValue({ type: 0x63677270 } as StatsFs);
  vi.mocked(readFileSync).mockImplementation((file) => {
    if (!(String(file) in files)) {
      throw Object.assign(new Error("absent"), { code: "ENOENT" });
    }
    return files[String(file)]!;
  });
  manager();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});
it("hands a scope only from the direct launcher to the measurement and its Gateway", () => {
  const receipt = { unit, maxBytes: 268435456, launcherPid: process.ppid };
  vi.stubEnv("OPENCLAW_MANAGED_MEMORY_SCOPE", JSON.stringify(receipt));
  expect(JSON.parse(measurementMemoryScope()!)).toEqual({
    ...receipt,
    measurementPid: process.pid,
  });
  for (const stale of [
    { ...receipt, launcherPid: process.pid },
    { ...receipt, measurementPid: process.ppid },
    { unit, maxBytes: 268435456 },
  ]) {
    vi.stubEnv("OPENCLAW_MANAGED_MEMORY_SCOPE", JSON.stringify(stale));
    expect(measurementMemoryScope()).toBeUndefined();
  }
});
it.runIf(process.platform === "linux")(
  "accepts the externally owned scope without a PID-namespace census",
  () => {
    expect(() => requireDedicatedHeapBoundary()).not.toThrow();
    expect(spawnSync).toHaveBeenCalledWith(
      "systemctl",
      expect.any(Array),
      expect.objectContaining({
        env: expect.objectContaining({ XDG_RUNTIME_DIR: "/private/user-runtime" }),
      }),
    );
    expect(readFileSync).not.toHaveBeenCalledWith(
      expect.stringContaining("cgroup.procs"),
      expect.anything(),
    );
  },
);
it
  .runIf(process.platform === "linux")
  .each([
    { Transient: "no" },
    { ActiveState: "inactive" },
    { ControlGroup: "/another/" + unit },
    { MemoryMax: "max" },
    { MemorySwapMax: "max" },
    { OOMPolicy: "continue" },
  ])("refuses a claimed scope that the external manager does not confirm: %j", (delta) => {
  manager(delta);
  expect(() => requireDedicatedHeapBoundary()).toThrow("containment not verified");
});
it
  .runIf(process.platform === "linux")
  .each([
    "missing receipt",
    "enclosing job receipt",
    "other measurement",
    "wrong kernel scope",
    "hidden ancestor",
    "tight ancestor",
    "manager failed",
    "unverified hard limit",
    "non-kernel mount",
  ])("refuses %s before the preload can retain memory", (reason) => {
  if (reason === "missing receipt") {
    vi.stubEnv("OPENCLAW_MANAGED_MEMORY_SCOPE", "");
  }
  if (reason === "enclosing job receipt") {
    vi.stubEnv(
      "OPENCLAW_MANAGED_MEMORY_SCOPE",
      JSON.stringify({ unit, maxBytes: 268435456, launcherPid: process.ppid }),
    );
  }
  if (reason === "other measurement") {
    vi.stubEnv(
      "OPENCLAW_MANAGED_MEMORY_SCOPE",
      JSON.stringify({ unit, maxBytes: 268435456, measurementPid: process.pid }),
    );
  }
  if (reason === "wrong kernel scope") {
    files["/proc/self/cgroup"] = "0::/shared\n";
  }
  if (reason === "hidden ancestor") {
    files[root + "/cgroup.type"] = "domain";
  }
  if (reason === "tight ancestor") {
    files[root + "/user.slice/memory.max"] = "536870912";
    files[root + "/user.slice/memory.current"] = "300000000";
  }
  if (reason === "manager failed") {
    vi.mocked(spawnSync).mockReturnValue({
      pid: 1,
      output: [],
      stdout: "",
      stderr: "",
      status: 1,
      signal: null,
    });
  }
  if (reason === "unverified hard limit") {
    vi.mocked(hasLinuxMemoryContainment).mockReturnValue(false);
  }
  if (reason === "non-kernel mount") {
    vi.mocked(statfsSync).mockReturnValue({ type: 0xef53 } as StatsFs);
  }
  expect(() => requireDedicatedHeapBoundary()).toThrow("containment not verified");
});
