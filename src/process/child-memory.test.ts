import { AsyncLocalStorage } from "node:async_hooks";
import * as fs from "node:fs";
import os from "node:os";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { mockProcessPlatform } from "../test-utils/vitest-spies.js";
import {
  type HostExecMemoryUsage,
  getHostExecMemoryBudget,
  readCgroupMemoryUsage,
  watchHostExecMemory,
} from "./child-memory.js";

const procfs = vi.hoisted(() => ({
  readFile: vi.fn<(path: string) => Promise<string>>(),
  readdir: vi.fn<(path: string) => Promise<string[]>>(),
}));
vi.mock("../../node-version.mjs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../node-version.mjs")>();
  return {
    ...actual,
    parseNodeReleaseVersion: (version: string) =>
      actual.parseNodeReleaseVersion(version === process.versions.node ? "24.22.1" : version),
  };
});
vi.mock("node:fs/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs/promises")>()),
  readdir: procfs.readdir,
  open: async (file: string) => {
    const text = await procfs.readFile(file);
    const content = Buffer.from(file.endsWith("/status") ? `Name:\tfixture\n${text}` : text);
    let position = 0;
    return {
      async read(buffer: Buffer, offset: number, length: number) {
        const bytesRead = content.copy(buffer, offset, position, position + length);
        position += bytesRead;
        return { bytesRead };
      },
      async close() {},
    };
  },
}));
vi.mock("node:fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs")>()),
  readFile: (
    file: string,
    optionsOrCallback:
      | { buffer: Buffer }
      | ((error: unknown, content?: Buffer) => void)
      | undefined,
    callback?: (error: unknown, content?: Buffer) => void,
  ) => {
    const done = typeof optionsOrCallback === "function" ? optionsOrCallback : callback!;
    void procfs.readFile(file).then((text) => {
      const content = Buffer.from(file.endsWith("/status") ? `Name:\tfixture\n${text}` : text);
      if (!optionsOrCallback || typeof optionsOrCallback === "function") {
        done(null, content);
      } else if (content.length > optionsOrCallback.buffer.length) {
        done(Object.assign(new Error("buffer too small"), { code: "ERR_INVALID_ARG_VALUE" }));
      } else {
        content.copy(optionsOrCallback.buffer);
        done(null, optionsOrCallback.buffer.subarray(0, content.length));
      }
    }, done);
  },
}));

const stops: Array<() => void> = [];

beforeEach(() => {
  vi.useFakeTimers();
  mockProcessPlatform("linux");
  mockBudget(128 * 1024, 64 * 1024);
  procfs.readdir.mockResolvedValue([]);
});
afterEach(() => {
  stops.splice(0).forEach((stop) => stop());
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  procfs.readFile.mockReset();
  procfs.readdir.mockReset();
});

function watch(pid = 100) {
  const onLimit = vi.fn();
  const onDiagnostic = vi.fn();
  const stop = watchHostExecMemory({ pid, onLimit, onDiagnostic });
  stops.push(stop);
  return { onLimit, onDiagnostic, stop };
}

function mockBudget(memoryBytes: number, swapBytes: number) {
  vi.spyOn(os, "totalmem").mockReturnValue(4 * memoryBytes);
  vi.spyOn(process, "constrainedMemory").mockReturnValue(0);
  vi.spyOn(process.memoryUsage, "rss").mockReturnValue(2 * memoryBytes);
  vi.spyOn(fs, "readFileSync").mockImplementation((file) => {
    if (file !== "/proc/meminfo") {
      throw Object.assign(new Error("controller unavailable"), { code: "ENOENT" });
    }
    return `SwapTotal: ${swapBytes / 1024} kB\n`;
  });
}

function mockFiles(files: Record<string, string>, onRead = (_file: string) => {}, code = "ENOENT") {
  return procfs.readFile.mockImplementation(async (file) => {
    onRead(file);
    if (files[file] === undefined) {
      throw Object.assign(new Error("gone"), { code });
    }
    return files[file];
  });
}

it("reserves host and Gateway RAM instead of imposing a per-command quarter cap", () => {
  const GiB = 1024 ** 3;
  const meminfo = vi
    .spyOn(fs, "readFileSync")
    .mockReturnValue(`SwapTotal: ${(128 * GiB) / 1024} kB\n`);
  vi.spyOn(os, "totalmem").mockReturnValue(192 * GiB);
  const constrained = vi.spyOn(process, "constrainedMemory").mockReturnValue(0);
  const rss = vi.spyOn(process.memoryUsage, "rss").mockReturnValue(8 * GiB);
  expect(getHostExecMemoryBudget()?.memoryBytes).toBe(144 * GiB);
  expect(getHostExecMemoryBudget()?.swapBytes).toBe(48 * GiB);
  constrained.mockReturnValue(64 * GiB);
  expect(getHostExecMemoryBudget()?.memoryBytes).toBe(44 * GiB);
  expect(getHostExecMemoryBudget()?.swapBytes).toBe(16 * GiB);
  constrained.mockReturnValue(4 * GiB);
  rss.mockReturnValue(GiB);
  expect(getHostExecMemoryBudget()?.memoryBytes).toBe(2 * GiB);
  rss.mockReturnValue((9 * GiB) / 4);
  expect(getHostExecMemoryBudget()?.memoryBytes).toBe((7 * GiB) / 8);
  rss.mockReturnValue((9 * GiB) / 4 + 4096);
  expect(getHostExecMemoryBudget()?.memoryBytes).toBe(895 * 1024 ** 2);
  rss.mockReturnValue(GiB);
  meminfo.mockImplementation(() => {
    throw new Error("swap facts unavailable");
  });
  expect(getHostExecMemoryBudget()?.swapBytes).toBe(0);
  mockProcessPlatform("darwin");
  expect(getHostExecMemoryBudget()).toBeUndefined();
});

it("sizes the Gateway reserve from its RSS when each command starts, not from an earlier peak", async () => {
  const GiB = 1024 ** 3;
  vi.spyOn(os, "totalmem").mockReturnValue(8 * GiB);
  const rss = vi.spyOn(process.memoryUsage, "rss").mockReturnValue(2 * GiB);
  const files = {
    "/proc/100/status": "VmRSS:\t16 kB\n",
    "/proc/200/status": `VmRSS:\t${5 * 1024 ** 2} kB\n`,
  };
  mockFiles(files);
  watch(100).stop();
  rss.mockReturnValue(GiB);
  const settled = watch(200);
  await vi.advanceTimersByTimeAsync(1000);
  expect(settled.onLimit).not.toHaveBeenCalled();
  files["/proc/200/status"] = `VmRSS:\t${6 * 1024 ** 2} kB\n`;
  await vi.advanceTimersByTimeAsync(1000);
  expect(settled.onLimit).toHaveBeenCalledOnce();
  expect(settled.onDiagnostic).toHaveBeenCalledWith(expect.stringContaining("RAM 6144/5632 MiB"));
});

it.each([
  {
    name: "delegated leaf without memory files",
    group: "/system.slice/openclaw.service/gateway",
    high: false,
  },
  { name: "ancestor throttle", group: "/system.slice/openclaw.service/gateway", high: true },
  { name: "container namespace root", group: "/", high: false },
])("honors inherited RAM and swap constraints at a $name", ({ group, high }) => {
  const GiB = 1024 ** 3;
  const root = "/sys/fs/cgroup";
  const files: Record<string, string> = {
    "/proc/meminfo": `SwapTotal: ${(8 * GiB) / 1024} kB\n`,
    "/proc/self/cgroup": `0::${group}\n`,
    [`${root}/memory.max`]: String(8 * GiB),
    [`${root}/memory.high`]: "max",
    [`${root}/memory.swap.max`]: "0",
    [`${root}/system.slice/memory.max`]: String((high ? 6 : 4) * GiB),
    [`${root}/system.slice/memory.high`]: high ? String(4 * GiB) : "max",
    [`${root}/system.slice/memory.swap.max`]: String(GiB / 2),
    [`${root}/system.slice/openclaw.service/memory.max`]: String(5 * GiB),
    [`${root}/system.slice/openclaw.service/memory.high`]: "max",
    [`${root}/system.slice/openclaw.service/memory.swap.max`]: "max",
  };
  vi.spyOn(fs, "readFileSync").mockImplementation((file) => {
    const value = files[String(file)];
    if (value === undefined) {
      throw Object.assign(new Error("controller unavailable"), { code: "ENOENT" });
    }
    return value;
  });
  vi.spyOn(os, "totalmem").mockReturnValue(32 * GiB);
  vi.spyOn(process, "constrainedMemory").mockReturnValue(0);
  vi.spyOn(process.memoryUsage, "rss").mockReturnValue(128 * 1024 ** 2);
  expect(getHostExecMemoryBudget()).toEqual({
    memoryBytes: (group === "/" ? 6 : 3) * GiB,
    swapBytes: 0,
  });
  delete files[`${root}/memory.max`];
  delete files[`${root}/memory.swap.max`];
  if (group !== "/") {
    expect(getHostExecMemoryBudget()).toEqual({ memoryBytes: 3 * GiB, swapBytes: GiB / 2 });
  }
});

it("lets one command borrow unused capacity and cancels one large contributor after aggregate growth", async () => {
  const files = {
    "/proc/100/status": "VmRSS:\t96 kB\n",
    "/proc/200/status": "VmRSS:\t16 kB\n",
  };
  mockFiles(files);
  const context = new AsyncLocalStorage<string>();
  const large = context.run("large", () => watch(100));
  const small = watch(200);
  const contexts: Array<string | undefined> = [];
  large.onLimit.mockImplementation(() => contexts.push(context.getStore()));
  await vi.advanceTimersByTimeAsync(1000);
  expect(large.onLimit).not.toHaveBeenCalled();
  files["/proc/200/status"] = "VmRSS:\t48 kB\n";
  await vi.advanceTimersByTimeAsync(1000);
  expect(large.onLimit).toHaveBeenCalledOnce();
  expect(contexts).toEqual(["large"]);
  expect(large.onDiagnostic).toHaveBeenCalledWith(
    expect.stringContaining("shared host exec memory budget"),
  );
  expect(small.onLimit).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(5000);
  expect(small.onLimit).not.toHaveBeenCalled();
  large.stop();
  await vi.advanceTimersByTimeAsync(1000);
  expect(small.onLimit).not.toHaveBeenCalled();
});

it.each([
  { field: "VmRSS", limit: 128 },
  { field: "VmSwap", limit: 64 },
])(
  "checks $field every second under pressure and confirms suspected overruns immediately",
  async ({ field, limit }) => {
    const status = (kb: number) =>
      `VmRSS: ${field === "VmRSS" ? kb : 0} kB\nVmSwap: ${field === "VmSwap" ? kb : 0} kB\n`;
    const rollup = (kb: number) =>
      `rollup\nPss: ${field === "VmRSS" ? kb : 0} kB\nSwapPss: ${field === "VmSwap" ? kb : 0} kB\n`;
    const files = {
      "/proc/100/status": status(limit * 0.75),
      "/proc/200/status": status(limit * 0.25),
      "/proc/100/smaps_rollup": rollup(limit * 0.75),
      "/proc/200/smaps_rollup": rollup(limit * 0.25),
    };
    const reads = mockFiles(files);
    const large = watch(100);
    const small = watch(200);
    await vi.advanceTimersByTimeAsync(3000);
    expect(reads).not.toHaveBeenCalledWith(expect.stringContaining("smaps_rollup"));
    expect(reads.mock.calls.filter(([file]) => file.endsWith("/status"))).toHaveLength(6);
    files["/proc/100/status"] = status(limit);
    await vi.advanceTimersByTimeAsync(1000);
    expect(reads).toHaveBeenCalledWith("/proc/100/smaps_rollup");
    expect(large.onLimit).not.toHaveBeenCalled();
    expect(small.onLimit).not.toHaveBeenCalled();
    files["/proc/100/smaps_rollup"] = rollup(limit);
    await vi.advanceTimersByTimeAsync(1000);
    expect(large.onLimit).toHaveBeenCalledOnce();
    expect(small.onLimit).not.toHaveBeenCalled();
  },
);

it("rechecks understated RSS even when every command changes during sustained pressure", async () => {
  const reads = procfs.readFile.mockImplementation(async (file) => {
    if (file.endsWith("/status")) {
      return file === "/proc/200/status" ? "VmRSS: 63 kB\n" : "VmRSS: 64 kB\n";
    }
    return file === "/proc/300/smaps_rollup" ? "rollup\nPss: 65 kB\n" : "rollup\nPss: 64 kB\n";
  });
  const first = watch(100);
  const second = watch(200);
  await vi.advanceTimersByTimeAsync(2000);
  first.stop();
  const large = watch(300);
  await vi.advanceTimersByTimeAsync(2000);
  second.stop();
  const small = watch(400);
  await vi.advanceTimersByTimeAsync(1999);
  expect(reads).not.toHaveBeenCalledWith(expect.stringContaining("smaps_rollup"));
  await vi.advanceTimersByTimeAsync(1);
  expect(large.onLimit).toHaveBeenCalledOnce();
  expect(small.onLimit).not.toHaveBeenCalled();
});

it.each([true, false])(
  "preserves the pressure deadline across command turnover (quiet peer: %s)",
  async (withPeer) => {
    procfs.readFile.mockImplementation(async (file) => {
      if (file.startsWith("/proc/100/")) {
        return file.endsWith("/status") ? "VmRSS: 1 kB\n" : "rollup\nPss: 1 kB\n";
      }
      return file.endsWith("/status") ? "VmRSS: 127 kB\n" : "rollup\nPss: 129 kB\n";
    });
    const quiet = withPeer ? watch(100) : undefined;
    for (let pid = 200; pid < 205; pid++) {
      const transient = watch(pid);
      await vi.advanceTimersByTimeAsync(1000);
      expect(transient.onLimit).not.toHaveBeenCalled();
      transient.stop();
    }
    const replacement = watch(205);
    await vi.advanceTimersByTimeAsync(1000);
    expect(replacement.onLimit).toHaveBeenCalledOnce();
    if (quiet) {
      expect(quiet.onLimit).not.toHaveBeenCalled();
    }
  },
);

it("does not lose a confirmed charge while a peer's proportional read is pending", async () => {
  const slow = createDeferred<string>();
  procfs.readFile.mockImplementation(async (file) => {
    if (file.endsWith("/status")) {
      return "VmRSS: 60 kB\n";
    }
    return file === "/proc/200/smaps_rollup" ? slow.promise : "rollup\nPss: 65 kB\n";
  });
  const fast = watch(100);
  const larger = watch(200);
  await vi.advanceTimersByTimeAsync(7200);
  expect(fast.onLimit).not.toHaveBeenCalled();
  slow.resolve("rollup\nPss: 66 kB\n");
  await vi.advanceTimersByTimeAsync(0);
  expect(larger.onLimit).toHaveBeenCalledOnce();
  expect(fast.onLimit).not.toHaveBeenCalled();
});

it("includes a child started before a delayed durable charge triggers confirmation", async () => {
  const usage = createDeferred<HostExecMemoryUsage>();
  const files = {
    "/proc/100/status": "VmRSS: 60 kB\n",
    "/proc/100/smaps_rollup": "rollup\nPss: 60 kB\n",
    "/proc/100/task/100/children": "",
    "/proc/101/smaps_rollup": "rollup\nPss: 80 kB\n",
  };
  mockFiles(files);
  procfs.readdir.mockImplementation(async (dir) => (dir === "/proc/100/task" ? ["100"] : []));
  const tree = watch();
  const onLimit = vi.fn();
  stops.push(
    watchHostExecMemory({ readUsage: () => usage.promise, onLimit, onDiagnostic: vi.fn() }),
  );
  await vi.advanceTimersByTimeAsync(1100);
  files["/proc/100/task/100/children"] = "101";
  usage.resolve({ memoryBytes: 72 * 1024, swapBytes: 0 });
  await vi.advanceTimersByTimeAsync(0);
  expect(tree.onLimit).toHaveBeenCalledOnce();
  expect(onLimit).not.toHaveBeenCalled();
});

it.each([116, 120])(
  "confirms a %i kB estimate before a delayed durable unit can win",
  async (rss) => {
    mockFiles({
      "/proc/100/status": `VmRSS: ${rss} kB\n`,
      "/proc/100/smaps_rollup": "rollup\nPss: 135 kB\n",
    });
    const usage = createDeferred<HostExecMemoryUsage>();
    const tree = watch();
    const onLimit = vi.fn();
    stops.push(
      watchHostExecMemory({ readUsage: () => usage.promise, onLimit, onDiagnostic: vi.fn() }),
    );
    await vi.advanceTimersByTimeAsync(1100);
    usage.resolve({ memoryBytes: 130 * 1024, swapBytes: 0 });
    await vi.advanceTimersByTimeAsync(0);
    expect(tree.onLimit).toHaveBeenCalledOnce();
    expect(onLimit).not.toHaveBeenCalled();
  },
);

it("keeps a near-limit tree in the ranking while its next regular poll is in flight", async () => {
  const status = createDeferred<string>();
  const pending = createDeferred<HostExecMemoryUsage>();
  let polling = false;
  procfs.readFile.mockImplementation(async (file) => {
    if (file.endsWith("/status")) {
      return polling ? status.promise : "VmRSS: 88 kB\n";
    }
    return "rollup\nPss: 105 kB\n";
  });
  const tree = watch();
  const onLimit = vi.fn();
  for (const bytes of [100, 30]) {
    stops.push(
      watchHostExecMemory({
        readUsage: async () => {
          if (polling) {
            await pending.promise;
          }
          return { memoryBytes: polling ? bytes * 1024 : 0, swapBytes: 0 };
        },
        onLimit,
        onDiagnostic: vi.fn(),
      }),
    );
  }
  await vi.advanceTimersByTimeAsync(1000);
  polling = true;
  await vi.advanceTimersByTimeAsync(1000);
  pending.resolve({ memoryBytes: 0, swapBytes: 0 });
  await vi.advanceTimersByTimeAsync(200);
  expect(onLimit).not.toHaveBeenCalled();
  status.resolve("VmRSS: 88 kB\n");
  await vi.advanceTimersByTimeAsync(0);
  expect(tree.onLimit).toHaveBeenCalledOnce();
  expect(onLimit).not.toHaveBeenCalled();
});

it("keeps a slow tree's proportional check due while a durable unit samples", async () => {
  const blocked = createDeferred<string[]>();
  procfs.readdir.mockReturnValueOnce(blocked.promise);
  mockFiles({
    "/proc/100/status": "VmRSS: 63 kB\n",
    "/proc/100/smaps_rollup": "rollup\nPss: 65 kB\n",
  });
  const durableLimit = vi.fn();
  stops.push(
    watchHostExecMemory({
      readUsage: async () => ({ memoryBytes: 64 * 1024, swapBytes: 0 }),
      onLimit: durableLimit,
      onDiagnostic: vi.fn(),
    }),
  );
  await vi.advanceTimersByTimeAsync(1000);
  const tree = watch();
  await vi.advanceTimersByTimeAsync(5200);
  expect(procfs.readdir).toHaveBeenCalledOnce();
  blocked.resolve([]);
  await vi.advanceTimersByTimeAsync(1000);
  expect(tree.onLimit).toHaveBeenCalledOnce();
  expect(durableLimit).not.toHaveBeenCalled();
});

it.each([
  { pss: 48, walks: 24 },
  { pss: 24, walks: 6 },
])(
  "walks shared trees only once per due tick after a false RSS alarm at $pss kB PSS",
  async ({ pss, walks }) => {
    const rollup = `rollup\nPss: ${pss} kB\n`;
    const reads = mockFiles({
      "/proc/100/status": "VmRSS: 80 kB\n",
      "/proc/200/status": "VmRSS: 80 kB\n",
      "/proc/100/smaps_rollup": rollup,
      "/proc/200/smaps_rollup": rollup,
    });
    const first = watch(100);
    const second = watch(200);
    await vi.advanceTimersByTimeAsync(1000);
    reads.mockClear();
    procfs.readdir.mockClear();
    await vi.advanceTimersByTimeAsync(12_000);
    expect(procfs.readdir).toHaveBeenCalledTimes(walks);
    expect(reads.mock.calls.filter(([file]) => file.endsWith("/smaps_rollup"))).toHaveLength(walks);
    expect(first.onLimit).not.toHaveBeenCalled();
    expect(second.onLimit).not.toHaveBeenCalled();
  },
);

it.each([1, 2])(
  "resumes status reads when %i processes retain a smaller swapped mapping",
  async (remaining) => {
    let shared = true;
    procfs.readdir.mockImplementation(async (dir) => (dir === "/proc/100/task" ? ["100"] : []));
    const reads = procfs.readFile.mockImplementation(async (file) => {
      if (file.endsWith("/children")) {
        return "101 102 103";
      }
      const mapped = Number(file.split("/")[2]) < 100 + remaining;
      return file.endsWith("/status")
        ? `VmRSS: 4 kB\nVmSwap: ${shared ? 24 : mapped ? 24 / remaining : 0} kB\n`
        : `rollup\nRss: 4 kB\nPss: 4 kB\nSwapPss: ${shared ? 6 : mapped ? 24 / remaining ** 2 : 0} kB\n`;
    });
    const { onLimit } = watch();
    await vi.advanceTimersByTimeAsync(2000);
    shared = false;
    await vi.advanceTimersByTimeAsync(5000);
    reads.mockClear();
    await vi.advanceTimersByTimeAsync(5000);
    expect(reads.mock.calls.filter(([file]) => file.endsWith("/status"))).toHaveLength(4);
    expect(reads).not.toHaveBeenCalledWith(expect.stringContaining("smaps_rollup"));
    expect(onLimit).not.toHaveBeenCalled();
  },
);

it.each([
  { pids: 2, ram: 4, swap: 48, proportion: 24, ticks: 12 },
  { pids: 4, ram: 20, swap: 24, proportion: 6, ticks: 12 },
  { pids: 4, ram: 4, swap: 24, proportion: 6, ticks: 4 },
])(
  "traverses each process once per due tick with $pids PIDs sharing swap at $ram kB RSS",
  async ({ pids, ram, swap, proportion, ticks }) => {
    procfs.readdir.mockImplementation(async (dir) =>
      pids === 4 && dir === "/proc/100/task" ? ["100"] : [],
    );
    const reads = procfs.readFile.mockImplementation(async (file) => {
      if (file.endsWith("/children")) {
        return "101 102 103";
      }
      return file.endsWith("/status")
        ? `VmRSS: ${ram} kB\nVmSwap: ${swap} kB\n`
        : `rollup\nRss: ${ram} kB\nPss: ${ram} kB\nSwapPss: ${proportion} kB\n`;
    });
    const first = watch(100);
    const second = pids === 2 ? watch(200) : undefined;
    await vi.advanceTimersByTimeAsync(1000);
    reads.mockClear();
    procfs.readdir.mockClear();
    await vi.advanceTimersByTimeAsync(12_000);
    expect(procfs.readdir).toHaveBeenCalledTimes(ticks * pids);
    if (ticks === 12) {
      expect(reads).not.toHaveBeenCalledWith(expect.stringContaining("/status"));
    }
    expect(reads.mock.calls.filter(([file]) => file.endsWith("/smaps_rollup"))).toHaveLength(
      ticks * pids,
    );
    expect(first.onLimit).not.toHaveBeenCalled();
    if (second) {
      expect(second.onLimit).not.toHaveBeenCalled();
    }
  },
);

it("keeps a shared swap tree on rollups after one proportional share changes", async () => {
  let share = 6;
  procfs.readdir.mockImplementation(async (dir) => (dir === "/proc/100/task" ? ["100"] : []));
  const reads = procfs.readFile.mockImplementation(async (file) => {
    if (file.endsWith("/children")) {
      return "101 102 103";
    }
    return file.endsWith("/status")
      ? "VmRSS: 20 kB\nVmSwap: 24 kB\n"
      : `rollup\nRss: 20 kB\nPss: 20 kB\nSwap: 24 kB\nSwapPss: ${file.startsWith("/proc/100/") ? share : 6} kB\n`;
  });
  const { onLimit } = watch();
  await vi.advanceTimersByTimeAsync(2000);
  share = 7;
  await vi.advanceTimersByTimeAsync(2000);
  reads.mockClear();
  await vi.advanceTimersByTimeAsync(3000);
  expect(reads.mock.calls.filter(([file]) => file.endsWith("/smaps_rollup"))).toHaveLength(12);
  expect(reads).not.toHaveBeenCalledWith(expect.stringContaining("/status"));
  expect(onLimit).not.toHaveBeenCalled();
});

it.each([1, 8, "redistributed"] as const)(
  "resumes regular pressure checks when swap becomes %s",
  async (mode) => {
    let shared = true;
    procfs.readdir.mockImplementation(async (dir) => (dir === "/proc/100/task" ? ["100"] : []));
    const reads = procfs.readFile.mockImplementation(async (file) => {
      if (file.endsWith("/children")) {
        return "101 102 103";
      }
      const retained = typeof mode === "number" ? mode : file.startsWith("/proc/100/") ? 24 : 0;
      const swap = shared ? 24 : retained;
      return file.endsWith("/status")
        ? `VmRSS: 20 kB\nVmSwap: ${swap} kB\n`
        : `rollup\nRss: 20 kB\nPss: 20 kB\nSwap: ${swap} kB\nSwapPss: ${shared ? 6 : retained} kB\n`;
    });
    const { onLimit } = watch();
    await vi.advanceTimersByTimeAsync(2000);
    shared = false;
    await vi.advanceTimersByTimeAsync(1000);
    reads.mockClear();
    await vi.advanceTimersByTimeAsync(2000);
    expect(reads.mock.calls.filter(([file]) => file.endsWith("/status"))).toHaveLength(8);
    expect(reads).not.toHaveBeenCalledWith(expect.stringContaining("smaps_rollup"));
    expect(onLimit).not.toHaveBeenCalled();
  },
);

it.each(["ENOENT", "ESRCH"])(
  "drops a departed child's swap on a regular pressure poll (%s)",
  async (code) => {
    const gone = Object.assign(new Error("gone"), { code });
    let phase = "warm";
    let childStatusReads = 0;
    procfs.readdir.mockImplementation(async (dir) => {
      if (dir === "/proc/100/task") {
        return ["100"];
      }
      throw gone;
    });
    procfs.readFile.mockImplementation(async (file) => {
      if (file === "/proc/100/task/100/children") {
        return phase === "exit" ? "101" : "";
      }
      if (file === "/proc/101/status" && ++childStatusReads === 1) {
        return "VmRSS: 4 kB\nVmSwap: 80 kB\n";
      }
      if (file === "/proc/101/smaps_rollup" && code === "ESRCH") {
        return "rollup\nPss: 4 kB\nSwapPss: 80 kB\n";
      }
      if (file.startsWith("/proc/101/")) {
        throw gone;
      }
      const rss = phase === "growth" ? 160 : 80;
      return file.endsWith("/status") ? `VmRSS: ${rss} kB\n` : `rollup\nPss: ${rss} kB\n`;
    });
    const { onLimit, onDiagnostic } = watch();
    await vi.advanceTimersByTimeAsync(1000);
    phase = "exit";
    await vi.advanceTimersByTimeAsync(1000);
    expect(onLimit).not.toHaveBeenCalled();
    expect(onDiagnostic).not.toHaveBeenCalled();
    expect(childStatusReads).toBe(code === "ENOENT" ? 2 : 1);
    phase = "growth";
    await vi.advanceTimersByTimeAsync(1000);
    expect(onLimit).toHaveBeenCalledOnce();
  },
);

it("does not confirm cached swap charges for children that exited during a quiet poll", async () => {
  let exiting = false;
  let exited = false;
  procfs.readdir.mockImplementation(async (dir) => (dir === "/proc/100/task" ? ["100"] : []));
  procfs.readFile.mockImplementation(async (file) => {
    if (file.endsWith("/children")) {
      return exited ? "101" : "101 102 103";
    }
    if (exiting && file.endsWith("/smaps_rollup")) {
      exited = true;
    }
    if (exited && (file.startsWith("/proc/102/") || file.startsWith("/proc/103/"))) {
      throw Object.assign(new Error("gone"), { code: "ENOENT" });
    }
    return file.endsWith("/status")
      ? "VmRSS: 4 kB\nVmSwap: 24 kB\n"
      : `rollup\nRss: 4 kB\nPss: 4 kB\nSwapPss: ${exited ? 12 : 6} kB\n`;
  });
  const { onLimit } = watch();
  await vi.advanceTimersByTimeAsync(7000);
  exiting = true;
  await vi.advanceTimersByTimeAsync(5000);
  expect(exited).toBe(true);
  expect(onLimit).not.toHaveBeenCalled();
});

it("lets a quiet tree use headroom not needed by durable watches", async () => {
  let rss = 30;
  procfs.readdir.mockImplementation(async (dir) => (dir === "/proc/100/task" ? ["100"] : []));
  const reads = procfs.readFile.mockImplementation(async (file) => {
    if (file.endsWith("/children")) {
      return "101 102 103 104";
    }
    return file.endsWith("/status") ? `VmRSS: ${rss} kB\n` : `rollup\nRss: ${rss} kB\nPss: 3 kB\n`;
  });
  const { onLimit } = watch();
  for (let i = 0; i < 3; i++) {
    stops.push(
      watchHostExecMemory({
        readUsage: async () => ({ memoryBytes: 1024, swapBytes: 0 }),
        onLimit,
        onDiagnostic: vi.fn(),
      }),
    );
  }
  await vi.advanceTimersByTimeAsync(2000);
  rss = 12;
  await vi.advanceTimersByTimeAsync(5000);
  reads.mockClear();
  await vi.advanceTimersByTimeAsync(5000);
  expect(reads.mock.calls.filter(([file]) => file.endsWith("/status"))).toHaveLength(5);
  expect(reads).not.toHaveBeenCalledWith(expect.stringContaining("smaps_rollup"));
  expect(onLimit).not.toHaveBeenCalled();
});

it("enforces a confirmed swap overrun without waiting for optional status metadata", async () => {
  const blocked = createDeferred<string>();
  const { onLimit } = watch();
  mockFiles({ "/proc/100/status": "VmRSS: 80 kB\n" });
  await vi.advanceTimersByTimeAsync(5000);
  procfs.readFile.mockImplementation(async (file) =>
    file.endsWith("/status")
      ? blocked.promise
      : "rollup\nRss: 80 kB\nPss: 80 kB\nSwap: 80 kB\nSwapPss: 80 kB\n",
  );
  await vi.advanceTimersByTimeAsync(1000);
  expect(onLimit).toHaveBeenCalledOnce();
  blocked.resolve("VmRSS: 80 kB\nVmSwap: 80 kB\n");
});

it.each([
  { ram: 0, swap: 96 },
  { ram: 512, swap: 0 },
])(
  "does not delay a confirmed $ram kB RAM and $swap kB swap charge for an 80 kB RAM-only peer",
  async ({ ram, swap }) => {
    const blocked = createDeferred<string>();
    const usage = createDeferred<HostExecMemoryUsage>();
    procfs.readFile.mockImplementation(async (file) =>
      file.endsWith("/status") ? "VmRSS: 80 kB\n" : blocked.promise,
    );
    const ordinary = watch();
    const onLimit = vi.fn();
    stops.push(
      watchHostExecMemory({ readUsage: () => usage.promise, onLimit, onDiagnostic: vi.fn() }),
    );
    await vi.advanceTimersByTimeAsync(1000);
    usage.resolve({ memoryBytes: ram * 1024, swapBytes: swap * 1024 });
    await vi.advanceTimersByTimeAsync(0);
    expect(onLimit).toHaveBeenCalledOnce();
    expect(ordinary.onLimit).not.toHaveBeenCalled();
    blocked.resolve("rollup\nPss: 80 kB\n");
  },
);

it("refreshes the root's shared charge when a child only permits status reads", async () => {
  const files = {
    "/proc/100/status": "VmRSS: 120 kB\n",
    "/proc/100/smaps_rollup": "rollup\nRss: 120 kB\nPss: 40 kB\n",
    "/proc/100/task/100/children": "101",
    "/proc/101/status": "VmRSS: 16 kB\n",
  };
  const reads = mockFiles(files, undefined, "EACCES");
  procfs.readdir.mockImplementation(async (dir) => (dir === "/proc/100/task" ? ["100"] : []));
  const { onLimit } = watch();
  await vi.advanceTimersByTimeAsync(2000);
  files["/proc/100/status"] = "VmRSS: 40 kB\n";
  files["/proc/100/smaps_rollup"] = "rollup\nRss: 40 kB\nPss: 40 kB\n";
  await vi.advanceTimersByTimeAsync(5000);
  reads.mockClear();
  await vi.advanceTimersByTimeAsync(5000);
  expect(reads).toHaveBeenCalledWith("/proc/101/status");
  expect(reads).not.toHaveBeenCalledWith(expect.stringContaining("smaps_rollup"));
  expect(onLimit).not.toHaveBeenCalled();
});

it.each([0, 96])(
  "resumes cheap reads after processes release pages with %i kB of backing shmem swap",
  async (shmem) => {
    let rss = 80;
    const reads = procfs.readFile.mockImplementation(async (file) =>
      file.endsWith("/status")
        ? `VmRSS: ${rss} kB\n`
        : `rollup\nRss: ${rss} kB\nPss: 24 kB\nSwap: ${shmem} kB\nSwapPss: 0 kB\n`,
    );
    watch(100);
    watch(200);
    await vi.advanceTimersByTimeAsync(2000);
    rss = 24;
    await vi.advanceTimersByTimeAsync(5000);
    reads.mockClear();
    await vi.advanceTimersByTimeAsync(5000);
    expect(reads.mock.calls).toEqual([["/proc/100/status"], ["/proc/200/status"]]);
  },
);

it.each([
  { count: 1, rss: 127, total: 132, peerPss: 129 },
  { count: 2, rss: 63, total: 132, peerPss: 129 },
  { count: 2, rss: 65, total: 132, peerPss: 131 },
  { count: 3, rss: 44, total: 135, peerPss: 133 },
  { count: 2, rss: 64, total: 140, peerPss: 138 },
  { count: 2, rss: 65, total: 140, peerPss: 138 },
])(
  "confirms an understated command with $count PIDs at $rss kB each before stopping a smaller peer",
  async ({ count, rss, total, peerPss }) => {
    const peer = createDeferred<string>();
    const tree = createDeferred<string>();
    procfs.readdir.mockImplementation(async (dir) =>
      count > 1 && dir === "/proc/100/task" ? ["100"] : [],
    );
    procfs.readFile.mockImplementation(async (file) => {
      if (file.endsWith("/children")) {
        return count === 3 ? "101 102" : "101";
      }
      if (file.startsWith("/proc/200/")) {
        return file.endsWith("/status") ? `VmRSS: ${Math.max(131, peerPss)} kB\n` : peer.promise;
      }
      return file.endsWith("/status") ? `VmRSS: ${rss} kB\n` : tree.promise;
    });
    const larger = watch(100);
    const smaller = watch(200);
    await vi.advanceTimersByTimeAsync(1000);
    peer.resolve(`rollup\nPss: ${peerPss} kB\n`);
    await vi.advanceTimersByTimeAsync(200);
    expect(smaller.onLimit).not.toHaveBeenCalled();
    tree.resolve(`rollup\nPss: ${total / count} kB\n`);
    await vi.advanceTimersByTimeAsync(0);
    expect(larger.onLimit).toHaveBeenCalledOnce();
    expect(smaller.onLimit).not.toHaveBeenCalled();
  },
);

it("keeps peers on status reads and forgets overcount when the shared tree changes", async () => {
  const files = {
    "/proc/100/status": "VmRSS: 80 kB\n",
    "/proc/100/smaps_rollup": "rollup\nPss: 24 kB\n",
    "/proc/100/task/100/children": "",
    "/proc/101/status": "VmRSS: 4 kB\n",
    "/proc/200/status": "VmRSS: 56 kB\n",
    "/proc/200/smaps_rollup": "rollup\nPss: 55 kB\n",
  };
  procfs.readdir.mockImplementation(async (dir) => (dir === "/proc/100/task" ? ["100"] : []));
  const reads = mockFiles(files);
  watch(100);
  watch(200);
  await vi.advanceTimersByTimeAsync(1000);
  reads.mockClear();
  files["/proc/100/task/100/children"] = "101";
  files["/proc/100/status"] = "VmRSS: 24 kB\n";
  await vi.advanceTimersByTimeAsync(1000);
  expect(reads).toHaveBeenCalledWith("/proc/100/smaps_rollup");
  expect(reads).not.toHaveBeenCalledWith("/proc/200/smaps_rollup");
  expect(reads).toHaveBeenCalledWith("/proc/200/status");
  reads.mockClear();
  await vi.advanceTimersByTimeAsync(1000);
  expect(reads).toHaveBeenCalledWith("/proc/100/status");
  expect(reads).not.toHaveBeenCalledWith(expect.stringContaining("smaps_rollup"));
});

it("charges proportional shares of shared pages and still cancels proportional growth", async () => {
  const rollup = (pss: number, swapPss: number) =>
    `00400000-ffffffffff601000 ---p 00000000 00:00 0 [rollup]\nRss:\t256 kB\nPss:\t${pss} kB\nSwapPss:\t${swapPss} kB\n`;
  const files = {
    "/proc/100/smaps_rollup": rollup(48, 0),
    "/proc/100/status": "VmRSS:\t256 kB\n",
  };
  mockFiles(files);
  const { onLimit, onDiagnostic } = watch();
  await vi.advanceTimersByTimeAsync(1000);
  expect(onLimit).not.toHaveBeenCalled();
  files["/proc/100/smaps_rollup"] = rollup(192, 96);
  await vi.advanceTimersByTimeAsync(5000);
  expect(onLimit).toHaveBeenCalledOnce();
  expect(onDiagnostic).toHaveBeenCalledWith(expect.stringContaining("swap 1/1 MiB"));
});

it.each(["throw", "reject"])(
  "retries a failed cancellation on the next sample: %s",
  async (mode) => {
    mockFiles({ "/proc/100/status": "VmRSS:\t256 kB\n" });
    const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    const { onLimit } = watch();
    onLimit.mockImplementationOnce(() => {
      if (mode === "throw") {
        throw new Error("manager unavailable");
      }
      return Promise.reject(new Error("manager unavailable"));
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(onLimit).toHaveBeenCalledOnce();
    expect(warning).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1000);
    expect(onLimit).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(5000);
    expect(onLimit).toHaveBeenCalledTimes(2);
  },
);

it.each(["ENOENT", "ESRCH"])(
  "counts large thread children/status files and enforces swap through %s",
  async (code) => {
    mockFiles(
      {
        "/proc/100/status": "VmRSS:\t16 kB\n",
        "/proc/100/task/100/children": "",
        "/proc/100/task/101/children": `${"200 ".repeat(1024)}400`,
        "/proc/200/status": "VmRSS:\t16 kB\n",
        "/proc/200/task/200/children": "300",
        "/proc/300/status": "VmRSS:\t16 kB\n",
        "/proc/400/status": `${"Other:\t0 kB\n".repeat(400)}VmRSS:\t16 kB\nVmSwap:\t96 kB\n`,
      },
      undefined,
      code,
    );
    procfs.readdir.mockImplementation(async (dir) =>
      dir === "/proc/100/task" ? ["100", "102", "101"] : ["200"],
    );
    const { onLimit, onDiagnostic } = watch();
    await vi.advanceTimersByTimeAsync(1000);
    expect(onLimit).toHaveBeenCalledOnce();
    expect(onDiagnostic).toHaveBeenCalledWith(expect.stringContaining("swap 1/1 MiB"));
  },
);

it("deduplicates overlapping roots and shares procfs reads without scanning unrelated processes", async () => {
  const files = {
    "/proc/100/status": "VmRSS:\t16 kB\n",
    "/proc/100/task/100/children": "200",
    "/proc/200/status": "VmRSS:\t16 kB\n",
    "/proc/200/task/200/children": "300",
    "/proc/300/status": "VmRSS:\t16 kB\n",
    "/proc/400/status": "VmRSS:\t32 kB\n",
  };
  mockFiles(files);
  procfs.readdir.mockImplementation(async (dir) =>
    dir === "/proc" ? ["9999"] : [dir.split("/")[2]!],
  );
  mockBudget(64 * 1024, 0);
  const parent = watch(100);
  const child = watch(200);
  await vi.advanceTimersByTimeAsync(1000);
  expect(parent.onLimit).not.toHaveBeenCalled();
  expect(child.onLimit).not.toHaveBeenCalled();
  expect(procfs.readFile.mock.calls.filter(([file]) => file === "/proc/300/status")).toHaveLength(
    1,
  );
  expect(procfs.readdir).not.toHaveBeenCalledWith("/proc");
  const other = watch(400);
  await vi.advanceTimersByTimeAsync(1000);
  expect(parent.onLimit).toHaveBeenCalledOnce();
  expect(child.onLimit).not.toHaveBeenCalled();
  expect(other.onLimit).not.toHaveBeenCalled();
});

it("max-merges RAM and swap separately while overlapping roots settle independently", async () => {
  const MiB = 1024 ** 2;
  mockBudget(128 * MiB, 64 * MiB);
  const blocked = createDeferred<string>();
  const rollup = (memory: number, swap: number) =>
    `rollup\nPss:\t${memory * 1024} kB\nSwapPss:\t${swap * 1024} kB\n`;
  let secondSample = false;
  procfs.readFile.mockImplementation(async (file) => {
    if (file === "/proc/100/smaps_rollup") {
      return secondSample ? blocked.promise : rollup(30, 4);
    }
    if (file === "/proc/200/smaps_rollup") {
      return secondSample ? rollup(20, 40) : rollup(50, 10);
    }
    return "200";
  });
  procfs.readdir.mockImplementation(async (dir) => (dir === "/proc/100/task" ? ["100"] : []));
  const parent = watch(100);
  const child = watch(200);
  await vi.advanceTimersByTimeAsync(1000);

  secondSample = true;
  const durableLimit = vi.fn();
  const durableUsage = createDeferred<{ memoryBytes: number; swapBytes: number }>();
  stops.push(
    watchHostExecMemory({
      readUsage: () => durableUsage.promise,
      onLimit: durableLimit,
      onDiagnostic: vi.fn(),
    }),
  );
  await vi.advanceTimersByTimeAsync(1000);
  durableUsage.resolve({ memoryBytes: 52 * MiB, swapBytes: MiB });
  await vi.advanceTimersByTimeAsync(0);
  expect(parent.onLimit).toHaveBeenCalledOnce();
  expect(parent.onDiagnostic).toHaveBeenCalledWith(
    expect.stringContaining("RAM 132/128 MiB; swap 45/64 MiB"),
  );
  expect(child.onLimit).not.toHaveBeenCalled();
  expect(durableLimit).not.toHaveBeenCalled();
  parent.stop();
  blocked.resolve(rollup(30, 4));
  await vi.advanceTimersByTimeAsync(1000);
  expect(parent.onLimit).toHaveBeenCalledOnce();
  expect(child.onLimit).not.toHaveBeenCalled();
  expect(durableLimit).not.toHaveBeenCalled();
});

it("accounts disjoint durable cgroup usage alongside ordinary trees, including swapped descendants without a MainPID", async () => {
  const directory = "/sys/fs/cgroup/unit";
  const files = {
    "/proc/100/status": "VmRSS:\t80 kB\n",
    [`${directory}/memory.current`]: String(32 * 1024),
    [`${directory}/memory.swap.current`]: "0",
  };
  mockFiles(files);
  const ordinary = watch();
  const onLimit = vi.fn();
  stops.push(
    watchHostExecMemory({
      readUsage: () => readCgroupMemoryUsage(directory),
      onLimit,
      onDiagnostic: vi.fn(),
    }),
  );
  await vi.advanceTimersByTimeAsync(1000);
  expect(ordinary.onLimit).not.toHaveBeenCalled();
  files[`${directory}/memory.swap.current`] = String(96 * 1024);
  await vi.advanceTimersByTimeAsync(1000);
  expect(onLimit).toHaveBeenCalledOnce();
  expect(ordinary.onLimit).not.toHaveBeenCalled();
});

it.each(["half the budget", "new descendants"])(
  "samples quiet trees every five seconds and returns to one second at %s",
  async (growth) => {
    vi.setSystemTime(0);
    const files = {
      "/proc/100/status": "VmRSS:\t32 kB\n",
      "/proc/100/task/100/children": "",
      "/proc/200/status": "VmRSS:\t16 kB\n",
    };
    const at: number[] = [];
    mockFiles(files, (file) => {
      if (file === "/proc/100/status") {
        at.push(Date.now());
      }
    });
    procfs.readdir.mockImplementation(async (dir) => (dir === "/proc/100/task" ? ["100"] : []));
    const { onLimit } = watch();
    await vi.advanceTimersByTimeAsync(5999);
    expect(at).toEqual([1000]);
    if (growth === "half the budget") {
      files["/proc/100/status"] = "VmRSS:\t64 kB\n";
    } else {
      files["/proc/100/task/100/children"] = "200";
    }
    await vi.advanceTimersByTimeAsync(1);
    expect(at).toEqual([1000, 6000]);
    files["/proc/100/status"] = "VmRSS:\t256 kB\n";
    await vi.advanceTimersByTimeAsync(1000);
    expect(onLimit).toHaveBeenCalledOnce();
  },
);

it("shares a single timer across a burst of new watches and their quiet samples", async () => {
  const readUsage = vi.fn(async () => ({ memoryBytes: 1, swapBytes: 0 }));
  const timer = vi.spyOn(globalThis, "setTimeout");
  try {
    for (let i = 0; i < 32; i++) {
      stops.push(watchHostExecMemory({ readUsage, onDiagnostic: vi.fn(), onLimit: vi.fn() }));
    }
    expect(timer).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(1000);
    await Promise.all(readUsage.mock.results.map(({ value }) => value));
    expect(readUsage).toHaveBeenCalledTimes(32);
    expect(timer).toHaveBeenCalledTimes(2);
    stops.splice(0).forEach((stop) => stop());
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    timer.mockRestore();
  }
});

it("advances a quiet timer for a new watch and restores it when that watch stops", async () => {
  const quiet = vi.fn(async () => ({ memoryBytes: 1, swapBytes: 0 }));
  const peer = vi.fn(async () => ({ memoryBytes: 1, swapBytes: 0 }));
  const add = (readUsage: typeof quiet) => {
    const stop = watchHostExecMemory({ readUsage, onDiagnostic: vi.fn(), onLimit: vi.fn() });
    stops.push(stop);
    return stop;
  };
  add(quiet);
  await vi.advanceTimersByTimeAsync(1000);
  add(peer);
  await vi.advanceTimersByTimeAsync(1000);
  expect(peer).toHaveBeenCalledOnce();
  expect(quiet).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(2500);
  add(peer)();
  await vi.advanceTimersByTimeAsync(1499);
  expect(quiet).toHaveBeenCalledOnce();
  expect(peer).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  expect(quiet).toHaveBeenCalledTimes(2);
});

it("retries failed samples and cancels pending reads without retaining callbacks", async () => {
  const blocked = createDeferred<string>();
  const denied = Object.assign(new Error("denied"), { code: "EACCES" });
  procfs.readFile
    .mockRejectedValueOnce(denied)
    .mockRejectedValueOnce(denied)
    .mockImplementation(() => blocked.promise);
  const { onLimit, onDiagnostic, stop } = watch();
  await vi.advanceTimersByTimeAsync(2000);
  expect(onDiagnostic).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining("protection is degraded"),
  );
  expect(procfs.readFile).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(5000);
  expect(procfs.readFile).toHaveBeenCalledTimes(3);
  stop();
  blocked.resolve("VmRSS:\t256 kB\n");
  await vi.advanceTimersByTimeAsync(1000);
  expect(onLimit).not.toHaveBeenCalled();
});

it("keeps a stalled tree from blocking a peer's aggregate enforcement", async () => {
  const blocked = createDeferred<string>();
  procfs.readFile.mockImplementation(async (file) =>
    file === "/proc/100/status" ? blocked.promise : "VmRSS:\t256 kB\n",
  );
  const stalled = watch(100);
  const peer = watch(200);
  await vi.advanceTimersByTimeAsync(2000);
  expect(peer.onLimit).toHaveBeenCalledOnce();
  expect(stalled.onLimit).not.toHaveBeenCalled();
  stalled.stop();
  blocked.resolve("VmRSS:\t16 kB\n");
  await vi.advanceTimersByTimeAsync(0);
});

it.each(["larger", "smaller", "failed", "stalled", "stopped", "outweighed"] as const)(
  "ranks a late confirmed peer against a pending tree (%s)",
  async (outcome) => {
    const rollup = createDeferred<string>();
    const peer = createDeferred<HostExecMemoryUsage>();
    const nextPeer = createDeferred<HostExecMemoryUsage>();
    procfs.readdir.mockResolvedValue(["1"]);
    procfs.readFile.mockImplementation(async (file) => {
      if (file.endsWith("/children")) {
        return file.startsWith("/proc/100/") ? "101 102" : "";
      }
      if (file.endsWith("/status")) {
        return "VmRSS: 60 kB\n";
      }
      return rollup.promise;
    });
    const tree = watch();
    const onLimit = vi.fn();
    stops.push(
      watchHostExecMemory({
        readUsage: vi.fn(() => nextPeer.promise).mockReturnValueOnce(peer.promise),
        onLimit,
        onDiagnostic: vi.fn(),
      }),
    );
    await vi.advanceTimersByTimeAsync(1000);
    expect(procfs.readFile).toHaveBeenCalledWith("/proc/100/smaps_rollup");
    peer.resolve({ memoryBytes: (outcome === "outweighed" ? 200 : 140) * 1024, swapBytes: 0 });
    await vi.advanceTimersByTimeAsync(1);
    if (outcome === "outweighed") {
      expect(onLimit).toHaveBeenCalledOnce();
      expect(tree.onLimit).not.toHaveBeenCalled();
      return;
    }
    expect(onLimit).not.toHaveBeenCalled();
    expect(tree.onLimit).not.toHaveBeenCalled();

    if (outcome === "failed") {
      procfs.readFile.mockRejectedValue(new Error("unavailable"));
      rollup.reject(new Error("unavailable"));
    } else if (outcome === "stopped") {
      tree.stop();
    } else if (outcome === "stalled") {
      await vi.advanceTimersByTimeAsync(1000);
    } else {
      rollup.resolve(`Rss: 60 kB\nPss: ${outcome === "larger" ? 60 : 30} kB\n`);
    }
    await vi.advanceTimersByTimeAsync(1);
    expect(
      procfs.readFile.mock.calls.filter(([path]) => path === "/proc/100/smaps_rollup"),
    ).toHaveLength(1);
    expect(tree.onLimit).toHaveBeenCalledTimes(outcome === "larger" ? 1 : 0);
    expect(onLimit).toHaveBeenCalledTimes(outcome === "larger" ? 0 : 1);
  },
);
