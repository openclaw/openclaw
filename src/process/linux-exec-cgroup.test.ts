import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { createTestCheckpoint } from "../agents/entered-gate.test-support.js";
import { mockProcessPlatform } from "../test-utils/vitest-spies.js";
import { initializeGatewayExecCgroup } from "./linux-exec-cgroup-startup.js";
import {
  applyAgentExecMemoryBudget,
  getAgentExecCgroup,
  releaseAgentExecCgroupScope,
  reclaimAgentExecCgroup,
  reloadGatewayExecCgroup,
  resolveGatewayServiceCgroupDirectory,
  startAgentExecCgroupCleanup,
  sweepAgentExecCgroups,
  spawnInAgentExecCgroup,
} from "./linux-exec-cgroup.js";
import { createProcessSupervisor } from "./supervisor/supervisor.js";
import { createStubChildAdapter } from "./supervisor/supervisor.test-support.js";

const fixture = vi.hoisted(() => ({
  files: {} as Record<string, string>,
  memoryBytes: 1800 * 1024 ** 2,
  devices: ["9:127", "8:0"],
  deviceError: "",
  denied: "",
  writable: true,
  mkdir: vi.fn(),
  write: vi.fn<(file: string, value: string) => void>(),
  spawn: vi.fn(),
  remove: vi.fn<(directory: string) => void>(),
}));
function readFixtureFile(file: string): Buffer {
  const value = fixture.files[file];
  if (value === undefined) {
    throw Object.assign(new Error(`Missing ${file}`), { code: "ENOENT" });
  }
  return Buffer.from(value);
}

vi.mock("node:fs/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs/promises")>()),
  open: async (file: string) => {
    const content = readFixtureFile(file);
    let position = 0;
    return {
      async read(buffer: Buffer, offset: number, length: number) {
        const bytesRead = content.copy(buffer, offset, position, position + length);
        position += bytesRead;
        return { bytesRead, buffer };
      },
      async close() {},
    };
  },
}));
vi.mock("node:fs", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs")>();
  return {
    ...original,
    readFile: (
      file: string,
      { buffer }: { buffer: Buffer },
      callback: (error: unknown, content?: Buffer) => void,
    ) => {
      try {
        const content = readFixtureFile(file);
        if (content.length > buffer.length) {
          callback(Object.assign(new Error("Buffer too small"), { code: "ERR_INVALID_ARG_VALUE" }));
        } else {
          content.copy(buffer);
          callback(null, buffer.subarray(0, content.length));
        }
      } catch (error) {
        callback(error);
      }
    },
    default: {
      ...original,
      readFileSync: (file: string) => {
        const value = fixture.files[file];
        if (value === undefined) {
          throw Object.assign(new Error(`Missing ${file}`), { code: "ENOENT" });
        }
        return value;
      },
      writeFileSync: fixture.write,
      promises: {
        ...original.promises,
        writeFile: async (file: string, value: string) => fixture.write(file, value),
        rmdir: async (directory: string) => fixture.remove(directory),
        readdir: async (directory: string) =>
          Object.keys(fixture.files)
            .filter((file) => file.startsWith(`${directory}/`) && file.endsWith("/cgroup.events"))
            .map((file) => file.slice(directory.length + 1).split("/")[0]!),
      },
      mkdirSync: fixture.mkdir,
      accessSync: (file: string) => {
        if (!fixture.writable || file === fixture.denied) {
          throw Object.assign(new Error("Read-only delegated subtree"), { code: "EACCES" });
        }
      },
    },
  };
});
vi.mock("./linux-exec-cgroup-device.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./linux-exec-cgroup-device.js")>()),
  resolveExecIoDevices: () => {
    if (fixture.deviceError) {
      throw new Error(fixture.deviceError);
    }
    return fixture.devices;
  },
}));
vi.mock("./child-memory.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./child-memory.js")>()),
  getHostExecMemoryBudget: () => ({
    memoryBytes: fixture.memoryBytes,
    swapBytes: 0,
    throttleBytes: fixture.memoryBytes + 512 * 1024 ** 2,
  }),
}));
vi.mock("./supervisor/adapters/child.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./supervisor/adapters/child.js")>()),
  createChildAdapter: fixture.spawn,
}));

const root = "/sys/fs/cgroup/system.slice/openclaw.service";
const exec = `${root}/agent-exec`;
const unscoped = `${exec}/unscoped`;
const MiB = 1024 ** 2;
class CgroupWatcher extends EventEmitter implements fs.FSWatcher {
  close = vi.fn(() => this.removeAllListeners());
  ref() {
    return this;
  }
  unref() {
    return this;
  }
}
const watchers = new Map<string, CgroupWatcher>();
let cleanupController: AbortController;
const cleanupLog = { info: vi.fn() };
beforeEach(() => {
  cleanupController = new AbortController();
  startAgentExecCgroupCleanup(cleanupController.signal, cleanupLog);
  cleanupLog.info.mockClear();
  watchers.clear();
  vi.spyOn(fs, "watch").mockImplementation(
    (
      file: fs.PathLike,
      options: fs.WatchOptions | fs.WatchListener<string>,
      listener?: fs.WatchListener<string>,
    ) => {
      const watcher = new CgroupWatcher();
      const callback = typeof options === "function" ? options : listener;
      if (callback) {
        watcher.on("change", callback);
      }
      watchers.set(String(file), watcher);
      return watcher;
    },
  );
  mockProcessPlatform("linux");
  vi.spyOn(os, "totalmem").mockReturnValue(2400 * MiB);
  vi.spyOn(process, "constrainedMemory").mockReturnValue(0);
  vi.spyOn(process.memoryUsage, "rss").mockReturnValue(0);
  fixture.memoryBytes = 1800 * MiB;
  fixture.devices = ["9:127", "8:0"];
  fixture.deviceError = "";
  fixture.denied = "";
  fixture.writable = true;
  fixture.files = {
    "/proc/self/cgroup": "0::/system.slice/openclaw.service/gateway\n",
    [`${root}/cgroup.controllers`]: "cpu io memory pids\n",
    [`${root}/cgroup.procs`]: "",
  };
  fixture.write.mockImplementation((file, value) => {
    if (!fixture.writable || file === fixture.denied) {
      throw Object.assign(new Error("Read-only cgroup"), { code: "EROFS" });
    }
    fixture.files[file] = file.endsWith("cgroup.subtree_control")
      ? value.replaceAll("+", "")
      : value;
  });
  fixture.remove.mockImplementation((directory) => {
    for (const file of Object.keys(fixture.files)) {
      if (file.startsWith(`${directory}/`)) {
        delete fixture.files[file];
      }
    }
  });
});
afterEach(async () => {
  cleanupController.abort();
  fixture.files["/proc/self/cgroup"] = "0::/\n";
  await initializeGatewayExecCgroup("/state");
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  for (const mock of [fixture.write, fixture.mkdir, fixture.spawn, fixture.remove]) {
    mock.mockReset();
  }
});

it.each([true, false])(
  "reuses service discovery across exec start/release (delegated=%s)",
  async (delegated) => {
    if (!delegated) {
      fixture.files[`${root}/cgroup.controllers`] = "memory pids";
    }
    await initializeGatewayExecCgroup("/state");
    const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    await applyAgentExecMemoryBudget();
    getAgentExecCgroup("warmup");
    const reads = vi.spyOn(fs, "readFileSync");
    const access = vi.spyOn(fs, "accessSync");
    fixture.write.mockClear();
    const supervisor = createProcessSupervisor();
    fixture.spawn.mockImplementation(async () => {
      const adapter = createStubChildAdapter();
      adapter.pid = undefined;
      adapter.settle(0);
      return { adapter, ready: Promise.resolve() };
    });
    try {
      for (let index = 0; index < 3; index++) {
        const scope = `cycle-${index}`;
        const directory = getAgentExecCgroup(scope);
        expect(Boolean(directory)).toBe(delegated);
        const run = await supervisor.spawn({
          mode: "child",
          argv: ["fixture"],
          executionIntent: "agent-tool",
        });
        expect((await run.wait()).exitCode).toBe(0);
        await releaseAgentExecCgroupScope(scope);
      }
      expect(reads.mock.calls.filter(([file]) => file !== `${exec}/io.max`)).toEqual([]);
      expect(access).not.toHaveBeenCalled();
      expect(fixture.write.mock.calls.filter(([file]) => file === `${exec}/memory.high`)).toEqual(
        [],
      );
    } finally {
      await supervisor.shutdown();
      warning.mockRestore();
    }
  },
);

it.each(["cpu memory pids", "cpu pids"])(
  "isolates CPU without IO delegation (%s)",
  async (controllers) => {
    fixture.files[`${root}/cgroup.controllers`] = controllers;
    const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    const diagnostic = await initializeGatewayExecCgroup("/state");
    expect(diagnostic).toContain("cpu.weight=10");
    expect(diagnostic).toContain("IO controller unavailable");
    // Rootless Podman requires the existing full delegation before selecting a user scope.
    expect(resolveGatewayServiceCgroupDirectory()).toBeUndefined();
    expect(warning).toHaveBeenCalledWith(
      expect.stringContaining("IO ceiling skipped: IO controller unavailable"),
    );
    const directory = getAgentExecCgroup("cpu-only");
    expect(directory).toMatch(new RegExp(`^${exec}/session-[a-f0-9]{32}$`));
    expect(fixture.files[`${exec}/cpu.weight`]).toBe("10");
    expect(fixture.files[`${root}/cgroup.subtree_control`]).toBe(controllers.replace(" pids", ""));
    expect(fixture.write.mock.calls.some(([file]) => file.endsWith("/io.max"))).toBe(false);
    expect(fixture.files[`${exec}/cgroup.subtree_control`]).toBe(controllers.replace(" pids", ""));
    const handle = { pid: 321 };
    expect(spawnInAgentExecCgroup(directory, () => handle)).toBe(handle);
    expect(fixture.write).toHaveBeenLastCalledWith(`${root}/gateway/cgroup.procs`, "0");
    await applyAgentExecMemoryBudget();
    expect(fixture.files[`${exec}/memory.high`]).toBe(
      controllers.includes("memory") ? String(fixture.memoryBytes + 512 * MiB) : undefined,
    );
    fixture.files[`${directory}/cgroup.events`] = "populated 0\n";
    fixture.files[`${directory}/cgroup.procs`] = "";
    if (controllers.includes("memory")) {
      fixture.files[`${directory}/memory.current`] = "0";
    }
    await reclaimAgentExecCgroup(directory);
    expect(fixture.remove).toHaveBeenCalledWith(directory);
  },
);

it("retires a leaf that is populated at command close and becomes idle later", async () => {
  vi.useFakeTimers();
  await initializeGatewayExecCgroup("/state");
  const directory = getAgentExecCgroup("late-idle")!;
  fixture.files[`${directory}/cgroup.events`] = "populated 1\n";
  fixture.files[`${directory}/cgroup.procs`] = "123\n";
  fixture.files[`${directory}/memory.current`] = String(2 * 1024 ** 3);
  fixture.write.mockImplementation((file) => {
    expect(file).toBe(`${directory}/memory.reclaim`);
    fixture.files[`${directory}/memory.current`] = "0";
  });
  await reclaimAgentExecCgroup(directory);
  expect(fixture.remove).not.toHaveBeenCalled();
  fixture.files[`${directory}/cgroup.events`] = "populated 0\n";
  fixture.files[`${directory}/cgroup.procs`] = "";
  watchers.get(`${directory}/cgroup.events`)?.emit("change", "change", "cgroup.events");
  await vi.runAllTimersAsync();
  expect(fixture.remove).toHaveBeenCalledWith(directory);
  expect(watchers.get(`${directory}/cgroup.events`)?.close).toHaveBeenCalledOnce();
  expect(cleanupLog.info).toHaveBeenLastCalledWith(
    expect.stringContaining(
      "source=watcher reclaimed=1 removed=1 skippedPopulated=0 errors=0 watching=0",
    ),
  );
});

function markIdle(directory: string): void {
  fixture.files[`${directory}/cgroup.events`] = "populated 0\n";
  fixture.files[`${directory}/cgroup.procs`] = "";
  fixture.files[`${directory}/memory.current`] = "0";
}

function watcherFor(directory: string): CgroupWatcher {
  return expectDefined(watchers.get(`${directory}/cgroup.events`), "session watcher");
}

async function watchPopulatedLeaf(scope: string): Promise<string> {
  const directory = getAgentExecCgroup(scope)!;
  fixture.files[`${directory}/cgroup.events`] = "populated 1\n";
  fixture.files[`${directory}/memory.current`] = "0";
  await reclaimAgentExecCgroup(directory);
  return directory;
}

it("keeps a recreated cgroup and retires the other idle leaf in the same watcher batch", async () => {
  vi.useFakeTimers();
  await initializeGatewayExecCgroup("/state");
  const retired = getAgentExecCgroup("retiring")!;
  const live = await watchPopulatedLeaf("other");
  markIdle(retired);
  vi.spyOn(fs.promises, "rmdir").mockImplementationOnce(async () => {
    // Queue both events behind the completion that is removing the first leaf.
    markIdle(live);
    for (const directory of [retired, live]) {
      watcherFor(directory).emit("change", "change", "cgroup.events");
    }
    await vi.runAllTimersAsync();
    fixture.remove(retired);
    // The next exec prepared a new leaf and has not joined it yet.
    markIdle(retired);
  });
  await reclaimAgentExecCgroup(retired);
  await vi.runAllTimersAsync();

  expect(fixture.remove.mock.calls).toEqual([[retired], [live]]);
  expect(fixture.files[`${retired}/cgroup.events`]).toBe("populated 0\n");
});

it.each(["completion", "sweep"])(
  "keeps a recreated cgroup when an earlier %s was queued before removal",
  async (source) => {
    await initializeGatewayExecCgroup("/state");
    const directory = getAgentExecCgroup("retiring")!;
    const other = getAgentExecCgroup("other")!;
    markIdle(directory);
    markIdle(other);
    fixture.write.mockClear();
    vi.spyOn(fs.promises, "rmdir").mockImplementationOnce(async () => {
      fixture.remove(directory);
      markIdle(directory);
      fixture.files[`${directory}/memory.current`] = String(2 * MiB);
    });
    const retiring = reclaimAgentExecCgroup(directory);
    const queued =
      source === "sweep"
        ? sweepAgentExecCgroups()
        : Promise.all([directory, other].map(reclaimAgentExecCgroup));
    await Promise.all([retiring, queued]);

    expect(fixture.write).not.toHaveBeenCalled();
    expect(fixture.remove.mock.calls).toEqual([[directory], [other]]);
    markIdle(directory);
    await reclaimAgentExecCgroup(directory);
    expect(fixture.remove.mock.calls).toEqual([[directory], [other], [directory]]);
  },
);

it("keeps a queued completion when the previous removal lost a race with a new exec", async () => {
  await initializeGatewayExecCgroup("/state");
  const directory = getAgentExecCgroup("busy")!;
  markIdle(directory);
  vi.spyOn(fs.promises, "rmdir").mockRejectedValueOnce(
    Object.assign(new Error("new exec joined"), { code: "EBUSY" }),
  );
  await Promise.all([reclaimAgentExecCgroup(directory), reclaimAgentExecCgroup(directory)]);
  expect(fixture.remove.mock.calls).toEqual([[directory]]);
});

it("skips a watcher retired while an earlier leaf in its batch is being removed", async () => {
  vi.useFakeTimers();
  await initializeGatewayExecCgroup("/state");
  const first = await watchPopulatedLeaf("first");
  const retired = await watchPopulatedLeaf("retiring");
  vi.spyOn(fs.promises, "rmdir").mockImplementationOnce(async () => {
    fixture.remove(first);
    watcherFor(retired).emit("error", Object.assign(new Error("removed"), { code: "ENOENT" }));
  });
  for (const directory of [first, retired]) {
    markIdle(directory);
    watcherFor(directory).emit("change", "change", "cgroup.events");
  }
  await vi.runAllTimersAsync();

  expect(fixture.remove.mock.calls).toEqual([[first]]);
  expect(watcherFor(retired).close).toHaveBeenCalledOnce();
});

it("leaves the cgroup alone when its watcher retires during the idle check", async () => {
  vi.useFakeTimers();
  await initializeGatewayExecCgroup("/state");
  const directory = await watchPopulatedLeaf("retiring");
  markIdle(directory);
  fixture.files[`${directory}/memory.current`] = String(2 * MiB);
  fixture.write.mockClear();
  const watcher = watcherFor(directory);
  Object.defineProperty(fixture.files, `${directory}/cgroup.procs`, {
    configurable: true,
    get() {
      watcher.emit("error", Object.assign(new Error("removed"), { code: "ENOENT" }));
      return "";
    },
  });
  watcher.emit("change", "change", "cgroup.events");
  await vi.runAllTimersAsync();

  expect(watcher.close).toHaveBeenCalledOnce();
  expect(fixture.write).not.toHaveBeenCalled();
  expect(fixture.remove).not.toHaveBeenCalled();
});

it("sweeps orphaned session leaves without touching live or shared cgroups", async () => {
  vi.useFakeTimers();
  await initializeGatewayExecCgroup("/state");
  const dead = getAgentExecCgroup("orphan")!;
  const live = getAgentExecCgroup("active")!;
  for (const directory of [dead, live, unscoped, exec]) {
    fixture.files[`${directory}/cgroup.events`] =
      directory === live ? "populated 1\n" : "populated 0\n";
    fixture.files[`${directory}/cgroup.procs`] = "";
    fixture.files[`${directory}/memory.current`] = "0";
  }
  await sweepAgentExecCgroups();
  expect(fixture.remove.mock.calls).toEqual([[dead]]);
  expect(cleanupLog.info).toHaveBeenLastCalledWith(
    expect.stringContaining(
      "source=sweep reclaimed=0 removed=1 skippedPopulated=1 errors=0 watching=1",
    ),
  );
});

it("deduplicates and caps watches, rotates sweep overflow, and closes on shutdown", async () => {
  await initializeGatewayExecCgroup("/state");
  const directories = Array.from(
    { length: 257 },
    (_, i) => `${exec}/session-${i.toString(16).padStart(32, "0")}`,
  );
  for (const directory of directories) {
    fixture.files[`${directory}/cgroup.events`] = "populated 1\n";
    fixture.files[`${directory}/cgroup.procs`] = "";
    fixture.files[`${directory}/memory.current`] = "0";
  }
  await Promise.all(directories.map(reclaimAgentExecCgroup));
  await reclaimAgentExecCgroup(directories[0]);
  expect(fs.watch).toHaveBeenCalledTimes(256);
  const overflow = directories[256]!;
  fixture.files[`${overflow}/cgroup.events`] = "populated 0\n";
  await sweepAgentExecCgroups();
  expect(fixture.remove).not.toHaveBeenCalled();
  await sweepAgentExecCgroups();
  expect(fixture.remove.mock.calls).toEqual([[overflow]]);
  cleanupController.abort();
  expect([...watchers.values()].every((watcher) => watcher.close.mock.calls.length === 1)).toBe(
    true,
  );
  await reclaimAgentExecCgroup(directories[0]);
  expect(fs.watch).toHaveBeenCalledTimes(256);
});

it("reclaims after exec extinction without blocking completion or shutdown", async ({ signal }) => {
  vi.useFakeTimers();
  await initializeGatewayExecCgroup("/state");
  const directory = getAgentExecCgroup("completed-session")!;
  fixture.files[`${directory}/cgroup.procs`] = "";
  fixture.files[`${directory}/cgroup.events`] = "populated 0\nfrozen 0\n";
  fixture.files[`${directory}/memory.current`] = "19219978649";
  const operations: string[] = [];
  const entered = createDeferred();
  const release = createDeferred();
  vi.spyOn(fs.promises, "writeFile").mockImplementation(async (file, value) => {
    if (file === `${directory}/memory.reclaim`) {
      if (typeof value !== "string") {
        throw new Error("Expected a byte count");
      }
      operations.push(`reclaim ${value}`);
      entered.resolve();
      await release.promise;
      fixture.files[`${directory}/memory.current`] = "0";
    }
  });
  fixture.remove.mockImplementation((target) => {
    expect(target).toBe(directory);
    operations.push("remove");
  });
  const adapter = createStubChildAdapter();
  adapter.pid = undefined;
  fixture.spawn.mockResolvedValue({ adapter, ready: Promise.resolve() });
  const supervisor = createProcessSupervisor();
  const run = await supervisor.spawn({
    mode: "child",
    argv: ["fixture"],
    executionIntent: "agent-tool",
    executionScopeKey: "completed-session",
  });
  expect(operations).toEqual([]);
  adapter.settle(0);
  try {
    await withinTest(entered.promise, signal);
    await withinTest(
      Promise.all([run.wait(), run.waitForExtinction?.(), supervisor.shutdown()]),
      signal,
    );
    expect(operations).toEqual(["reclaim 19219978649"]);
  } finally {
    release.resolve();
    await vi.runAllTimersAsync();
  }
  expect(operations).toEqual(["reclaim 19219978649", "remove"]);
});

it.each(["process", "descendant", "busy race", "missing reclaim", "partial reclaim", "macOS"])(
  "handles session cgroup teardown with %s",
  async (mode) => {
    vi.useFakeTimers();
    await initializeGatewayExecCgroup("/state");
    const directory = getAgentExecCgroup("teardown")!;
    fixture.files[`${directory}/cgroup.procs`] = mode === "process" ? "123\n" : "";
    fixture.files[`${directory}/cgroup.events`] =
      `populated ${mode === "descendant" ? 1 : 0}\nfrozen 0\n`;
    fixture.files[`${directory}/memory.current`] = String(2 * 1024 ** 3);
    const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    const reclaims: string[] = [];
    fixture.write.mockImplementation((file, value) => {
      if (file !== `${directory}/memory.reclaim`) {
        throw new Error(`Unexpected write ${file}`);
      }
      reclaims.push(value);
      if (mode === "missing reclaim") {
        throw Object.assign(new Error("unsupported"), { code: "ENOENT" });
      }
      if (mode === "partial reclaim") {
        throw Object.assign(new Error("partial reclaim"), { code: "EAGAIN" });
      }
      fixture.files[`${directory}/memory.current`] = "0";
    });
    fixture.remove.mockImplementation(() => {
      if (mode === "busy race") {
        throw Object.assign(new Error("new exec joined"), { code: "EBUSY" });
      }
    });
    if (mode === "macOS") {
      mockProcessPlatform("darwin");
    }
    const cleanup = reclaimAgentExecCgroup(directory);
    await vi.runAllTimersAsync();
    await cleanup;
    const untouched = ["process", "descendant", "macOS"].includes(mode);
    expect(reclaims).toHaveLength(untouched ? 0 : mode === "partial reclaim" ? 5 : 1);
    expect(fixture.remove).toHaveBeenCalledTimes(untouched ? 0 : 1);
    expect(warning).toHaveBeenCalledTimes(mode === "missing reclaim" ? 1 : 0);
  },
);

it.each(["process", "descendant"])(
  "pauses reclaim when a %s joins during teardown and resumes on idle",
  async (kind) => {
    vi.useFakeTimers();
    await initializeGatewayExecCgroup("/state");
    const directory = getAgentExecCgroup("rejoin")!;
    const events = `${directory}/cgroup.events`;
    const procs = `${directory}/cgroup.procs`;
    const current = `${directory}/memory.current`;
    fixture.files[events] = "populated 0\n";
    fixture.files[procs] = "";
    fixture.files[current] = String(2 * MiB);
    fixture.write.mockClear();
    fixture.write.mockImplementation(() => {
      if (kind === "process") {
        fixture.files[procs] = "123\n";
        throw Object.assign(new Error("partial reclaim"), { code: "EAGAIN" });
      }
      fixture.files[events] = "populated 1\n";
    });
    const cleanup = reclaimAgentExecCgroup(directory);
    await vi.runAllTimersAsync();
    await cleanup;
    expect(fixture.write).toHaveBeenCalledExactlyOnceWith(
      `${directory}/memory.reclaim`,
      String(2 * MiB),
    );
    expect(fixture.remove).not.toHaveBeenCalled();
    expect(cleanupLog.info).toHaveBeenLastCalledWith(
      expect.stringContaining("removed=0 skippedPopulated=1 errors=0 watching=1"),
    );

    fixture.files[events] = "populated 0\n";
    fixture.files[procs] = "";
    fixture.files[current] = "0";
    watchers.get(events)?.emit("change", "change", "cgroup.events");
    await vi.runAllTimersAsync();
    expect(fixture.remove).toHaveBeenCalledExactlyOnceWith(directory);
    expect(watchers.get(events)?.close).toHaveBeenCalledOnce();
  },
);

it.each(["process", "descendant", "deadline"] as const)(
  "rechecks %s before reclaim after reading memory.current",
  async (change) => {
    vi.useFakeTimers();
    await initializeGatewayExecCgroup("/state");
    const directory = getAgentExecCgroup("recheck")!;
    const events = `${directory}/cgroup.events`;
    const procs = `${directory}/cgroup.procs`;
    fixture.files[events] = "populated 0\n";
    fixture.files[procs] = "";
    let reads = 0;
    Object.defineProperty(fixture.files, `${directory}/memory.current`, {
      configurable: true,
      enumerable: true,
      get() {
        reads++;
        if (change === "process") {
          fixture.files[procs] = "123\n";
        } else if (change === "descendant") {
          fixture.files[events] = "populated 1\n";
        } else {
          vi.advanceTimersByTime(250);
        }
        return String(32 * MiB);
      },
    });
    fixture.write.mockClear();
    const cleanup = reclaimAgentExecCgroup(directory);
    await vi.runAllTimersAsync();
    await cleanup;
    expect(reads).toBe(1);
    expect(fixture.write).not.toHaveBeenCalled();
    expect(fixture.remove).toHaveBeenCalledTimes(change === "deadline" ? 1 : 0);
  },
);

it.each(["threshold", "deadline", "smaller charge", "rejoin"] as const)(
  "backs off only for a possible reclaim retry after EAGAIN (%s)",
  async (change) => {
    vi.useFakeTimers();
    await initializeGatewayExecCgroup("/state");
    const directory = getAgentExecCgroup("backoff")!;
    const current = `${directory}/memory.current`;
    const events = `${directory}/cgroup.events`;
    fixture.files[events] = "populated 0\n";
    fixture.files[`${directory}/cgroup.procs`] = "";
    fixture.files[current] = String(8 * MiB);
    const writes: string[] = [];
    fixture.write.mockImplementation((file, value) => {
      expect(file).toBe(`${directory}/memory.reclaim`);
      writes.push(value);
      if (writes.length === 1) {
        fixture.files[current] = String(change === "threshold" ? MiB : 4 * MiB);
        if (change === "deadline") {
          vi.advanceTimersByTime(250);
        } else if (change === "smaller charge" || change === "rejoin") {
          setTimeout(() => {
            fixture.files[current] = String(2 * MiB);
            if (change === "rejoin") {
              fixture.files[events] = "populated 1\n";
            }
          }, 25);
        }
        throw Object.assign(new Error("short reclaim"), { code: "EAGAIN" });
      }
      fixture.files[current] = "0";
    });
    const start = Date.now();
    const cleanup = reclaimAgentExecCgroup(directory);
    await vi.runAllTimersAsync();
    await cleanup;
    expect(writes).toEqual(
      change === "smaller charge" ? [String(8 * MiB), String(2 * MiB)] : [String(8 * MiB)],
    );
    expect(fixture.remove).toHaveBeenCalledTimes(change === "rejoin" ? 0 : 1);
    expect(Date.now() - start).toBe(change === "deadline" ? 250 : change === "threshold" ? 0 : 50);
  },
);

it("serializes reclamation across completed sessions", async () => {
  vi.useFakeTimers();
  await initializeGatewayExecCgroup("/state");
  const directories = [getAgentExecCgroup("first")!, getAgentExecCgroup("second")!];
  for (const directory of directories) {
    fixture.files[`${directory}/cgroup.procs`] = "";
    fixture.files[`${directory}/cgroup.events`] = "populated 0\n";
    fixture.files[`${directory}/memory.current`] = String(2 * 1024 ** 3);
  }
  const entered = createDeferred();
  const release = createDeferred();
  const writes: string[] = [];
  vi.spyOn(fs.promises, "writeFile").mockImplementation(async (file) => {
    if (typeof file !== "string") {
      throw new Error("Expected a cgroup path");
    }
    writes.push(file);
    if (writes.length === 1) {
      entered.resolve();
      await release.promise;
    }
    fixture.files[file.replace("memory.reclaim", "memory.current")] = "0";
  });
  const start = Date.now();
  const cleanups = directories.map(reclaimAgentExecCgroup);
  await entered.promise;
  expect(writes).toEqual([`${directories[0]}/memory.reclaim`]);
  release.resolve();
  await vi.runAllTimersAsync();
  await Promise.all(cleanups);
  expect(Date.now() - start).toBe(0);
  expect(writes).toEqual(directories.map((directory) => `${directory}/memory.reclaim`));
  expect(fixture.remove.mock.calls).toEqual(directories.map((directory) => [directory]));
});

it.each(["current", "cold broker without session IO"] as const)(
  "recreates an empty session leaf removed between launch preparation and broker join (%s)",
  async (state) => {
    await initializeGatewayExecCgroup("/state");
    const directory = getAgentExecCgroup("joining-session")!;
    if (state !== "current") {
      fixture.files[`${exec}/cgroup.subtree_control`] = "cpu";
      delete fixture.files[`${directory}/io.max`];
      fixture.denied = `${directory}/io.max`;
      reloadGatewayExecCgroup();
    }
    const write = fixture.write.getMockImplementation()!;
    let joined = false;
    let removed = true;
    fixture.mkdir.mockClear();
    fixture.write.mockImplementation((file, value) => {
      if (file === `${directory}/cgroup.procs`) {
        if (removed) {
          removed = false;
          throw Object.assign(new Error("retired before join"), { code: "ENOENT" });
        }
        joined = true;
      }
      write(file, value);
    });
    const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    spawnInAgentExecCgroup(directory, () => expect(joined).toBe(true));
    expect(fixture.mkdir).toHaveBeenCalledWith(directory, { recursive: true });
    expect(warning).not.toHaveBeenCalled();
  },
);

it.each(["owned", "internal", "external", "nested Gateway", "write failure"])(
  "applies cache protection above the sampled budget before native construction for %s",
  async (mode) => {
    await initializeGatewayExecCgroup("/state");
    const io = fixture.files[`${exec}/io.max`];
    const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    if (mode === "write failure") {
      fixture.denied = `${exec}/memory.high`;
    }
    const supervisor = createProcessSupervisor();
    const observed: string[] = [];
    fixture.spawn.mockImplementation(async () => {
      observed.push(expectDefined(fixture.files[`${exec}/memory.high`], "memory.high policy"));
      const adapter = createStubChildAdapter();
      adapter.pid = undefined;
      adapter.settle(0);
      return { adapter, ready: Promise.resolve() };
    });
    try {
      for (
        let attempt = 0;
        attempt < (mode === "owned" || mode === "nested Gateway" ? 2 : 1);
        attempt++
      ) {
        if (attempt) {
          if (mode === "nested Gateway") {
            fixture.files["/proc/self/cgroup"] =
              "0::/system.slice/openclaw.service/agent-exec/unscoped\n";
            expect(await initializeGatewayExecCgroup("/nested-state")).toContain("unavailable");
          } else {
            await initializeGatewayExecCgroup("/state");
            expect(fixture.files[`${exec}/memory.high`]).toBe("max");
          }
        }
        const run = await supervisor.spawn({
          mode: "child",
          argv: ["fixture"],
          executionIntent: mode === "internal" ? "gateway-internal" : "agent-tool",
          ...(mode === "external" ? { cleanupOwnership: "external" } : {}),
        });
        expect((await run.wait()).exitCode).toBe(0);
      }
      const throttle = String(2312 * MiB);
      expect(observed).toEqual(
        mode === "owned" || mode === "nested Gateway" ? [throttle, throttle] : ["max"],
      );
      expect(fixture.files[`${exec}/io.max`]).toBe(io);
      expect(fixture.files[`${exec}/memory.max`]).toBeUndefined();
      expect(warning.mock.calls.length).toBe(mode === "write failure" ? 1 : 0);
    } finally {
      await supervisor.shutdown();
    }
  },
);

it.for(["cancellation", "authority revocation"])(
  "preserves the active scope during a pending cache write and %s",
  async (event, { signal }) => {
    await initializeGatewayExecCgroup("/state");
    const supervisor = createProcessSupervisor();
    const cleanup = supervisor.acquireScopeCleanup("scope", { processTree: "transport-only" });
    const survivor = createStubChildAdapter();
    const successor = createStubChildAdapter();
    successor.settle(0);
    survivor.pid = successor.pid = undefined;
    fixture.spawn
      .mockResolvedValueOnce({ adapter: survivor, ready: Promise.resolve() })
      .mockResolvedValueOnce({ adapter: successor, ready: Promise.resolve() });
    const input = {
      mode: "child" as const,
      argv: ["fixture"],
      executionIntent: "agent-tool" as const,
      scopeKey: "scope",
    };
    const active = await supervisor.spawn(input);
    fixture.memoryBytes += MiB;
    const entered = createTestCheckpoint();
    const release = createDeferred();
    vi.spyOn(fs.promises, "writeFile").mockImplementationOnce(async (file, value) => {
      if (typeof file !== "string" || typeof value !== "string") {
        throw new Error("Expected a cgroup policy path and text");
      }
      expect(file).toBe(`${exec}/memory.high`);
      entered.resolve();
      await release.promise;
      fixture.write(file, value);
    });
    let current = true;
    const pending = supervisor.spawn({
      ...input,
      runId: "pending",
      replaceExistingScope: true,
      assertCurrent: () => {
        if (!current) {
          throw new Error("execution authority revoked");
        }
      },
    });
    try {
      await entered.waitBefore(pending, "cache write was not awaited", signal);
      expect(fixture.spawn).toHaveBeenCalledOnce();
      expect(survivor.killMock).not.toHaveBeenCalled();
      if (event === "cancellation") {
        supervisor.cancel("pending");
      } else {
        current = false;
      }
      release.resolve();
      if (event === "cancellation") {
        await expect((await pending).wait()).resolves.toMatchObject({ reason: "manual-cancel" });
      } else {
        await expect(pending).rejects.toThrow("execution authority revoked");
      }
      expect(fixture.spawn).toHaveBeenCalledOnce();
      expect(survivor.killMock).not.toHaveBeenCalled();
      survivor.settle(0);
      await active.wait();
      await cleanup();
      const valid = await supervisor.spawn(input);
      await expect(valid.wait()).resolves.toMatchObject({ reason: "exit", exitCode: 0 });
      expect(fixture.spawn).toHaveBeenCalledTimes(2);
    } finally {
      release.resolve();
      survivor.settle(0);
      await Promise.allSettled([pending]);
      await supervisor.shutdown();
    }
  },
);

it("preserves half of inherited ceilings on both solid-state and rotational disks", async () => {
  fixture.files["/sys/dev/block/9:127/queue/rotational"] = "0\n";
  fixture.files["/sys/dev/block/8:0/queue/rotational"] = "1\n";
  fixture.files[`${root}/io.max`] =
    "9:127 rbps=1048576 wbps=max riops=200 wiops=max\n8:0 rbps=max wbps=131072 riops=max wiops=max";
  fixture.files["/sys/fs/cgroup/system.slice/io.max"] =
    "9:127 rbps=524288 wbps=524288 riops=max wiops=160";
  expect(await initializeGatewayExecCgroup("/state")).toContain("isolation active");
  expect(getAgentExecCgroup()).toBe(unscoped);
  expect(fixture.files[`${exec}/memory.high`]).toBe("max");
  expect(fixture.files[`${exec}/memory.max`]).toBeUndefined();
  expect(fixture.files[`${exec}/cpu.weight`]).toBe("10");
  const limits = fixture.write.mock.calls
    .filter(([file]) => file === `${exec}/io.max`)
    .map(([, line]) => {
      const [device, ...fields] = line.split(" ");
      return Object.assign({ device }, Object.fromEntries(fields.map((field) => field.split("="))));
    });
  expect(limits).toEqual([
    { device: "9:127", rbps: "262144", wbps: "262144", riops: "100", wiops: "80" },
    { device: "8:0", rbps: "524288", wbps: "65536", riops: "128", wiops: "128" },
  ]);
  expect(
    fixture.write.mock.calls.every(
      ([file]) => file === `${root}/cgroup.subtree_control` || file.startsWith(`${exec}/`),
    ),
  ).toBe(true);
});

it.each([2400 * MiB, 201828433920])(
  "gives each non-rotational disk 250 MiB/s and 40,960 IOPS independent of host RAM (%s bytes)",
  async (memory) => {
    vi.mocked(os.totalmem).mockReturnValue(memory);
    for (const device of fixture.devices) {
      fixture.files[`/sys/dev/block/${device}/queue/rotational`] = "0\n";
    }
    expect(await initializeGatewayExecCgroup("/state")).toContain("isolation active");
    expect(fixture.write.mock.calls.filter(([file]) => file === `${exec}/io.max`)).toEqual([
      [`${exec}/io.max`, "9:127 rbps=262144000 wbps=262144000 riops=40960 wiops=40960"],
      [`${exec}/io.max`, "8:0 rbps=262144000 wbps=262144000 riops=40960 wiops=40960"],
    ]);
  },
);

it.each(["missing controllers", "populated root", "denied IO policy"])(
  "keeps isolation inactive after %s without failing startup",
  async (failure) => {
    if (failure === "missing controllers") {
      fixture.files[`${root}/cgroup.controllers`] = "memory pids";
    } else if (failure === "populated root") {
      fixture.files[`${root}/cgroup.procs`] = "123";
    } else {
      fixture.denied = `${exec}/io.max`;
    }
    expect(await initializeGatewayExecCgroup("/state")).toContain("isolation unavailable");
    expect(getAgentExecCgroup()).toBeUndefined();
    if (failure === "denied IO policy") {
      expect(fixture.files[`${exec}/memory.high`]).toBe("max");
    }
  },
);

it.each(["flat service", "foreign scope", "missing controllers", "unwritable", "unwritable leaf"])(
  "preserves IO and placement for %s while lifting an accessible legacy throttle",
  async (failure) => {
    fixture.files[`${exec}/memory.high`] = "1024";
    fixture.files[`${exec}/io.max`] = "9:127 rbps=1024 wbps=1024";
    fixture.files[`${root}/cgroup.subtree_control`] = "cpu io memory";
    if (failure === "flat service") {
      fixture.files["/proc/self/cgroup"] = "0::/system.slice/openclaw.service\n";
    } else if (failure === "foreign scope") {
      fixture.files["/proc/self/cgroup"] = "0::/system.slice/other.scope/gateway\n";
    } else if (failure === "missing controllers") {
      fixture.files[`${root}/cgroup.controllers`] = "memory pids";
    } else if (failure === "unwritable") {
      fixture.writable = false;
    } else {
      fixture.denied = `${exec}/cgroup.procs`;
    }
    const before = { ...fixture.files };
    expect(await initializeGatewayExecCgroup("/state")).toContain("isolation unavailable");
    const lifted = failure !== "foreign scope" && failure !== "unwritable";
    expect(fixture.files).toEqual({
      ...before,
      ...(lifted ? { [`${exec}/memory.high`]: "max" } : {}),
    });
    expect(fixture.write.mock.calls).toEqual(
      failure === "foreign scope" ? [] : [[`${exec}/memory.high`, "max"]],
    );
    expect(fixture.mkdir).not.toHaveBeenCalled();
    expect(getAgentExecCgroup()).toBeUndefined();
  },
);

it("preserves working IO and helper placement when state-device resolution is unavailable", async () => {
  await initializeGatewayExecCgroup("/state");
  expect(getAgentExecCgroup()).toBe(unscoped);
  fixture.devices = [];
  expect(await initializeGatewayExecCgroup("/state")).toContain("isolation active");
  expect(getAgentExecCgroup()).toBe(unscoped);
});

it("keeps session IO ceilings when only the memory controller is missing", async () => {
  fixture.files[`${root}/cgroup.controllers`] = "cpu io pids";
  fixture.devices = ["9:127"];
  fixture.files["/sys/dev/block/9:127/queue/rotational"] = "0";
  expect(await initializeGatewayExecCgroup("/state")).toContain("cpu.weight=10");
  expect(resolveGatewayServiceCgroupDirectory()).toBeUndefined();
  const directory = getAgentExecCgroup("with-io");
  expect(fixture.files[`${directory}/io.max`]).toContain("rbps=131072000");
  await applyAgentExecMemoryBudget();
  expect(fixture.write.mock.calls.some(([file]) => file.endsWith("/memory.high"))).toBe(false);
});

it.each(["no device", "legacy throttle"] as const)(
  "reports a one-sided retained IO policy with %s without changing it",
  async (reason) => {
    fixture.devices = ["8:0"];
    await initializeGatewayExecCgroup("/state");
    const policy = "8:0 rbps=1048576 wbps=max riops=max wiops=max";
    fixture.files[`${exec}/io.max`] = policy;
    if (reason === "no device") {
      fixture.deviceError = "State filesystem tmpfs has no block device";
    } else {
      fixture.files[`${exec}/memory.high`] = "1024";
      fixture.denied = `${exec}/memory.high`;
    }
    const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    const diagnostic = await initializeGatewayExecCgroup("/state");
    expect(diagnostic).toContain("Gateway exec cgroup has no IO limit for writes");
    expect(diagnostic).toContain(reason === "no device" ? "tmpfs" : "memory.high throttle");
    expect(warning).toHaveBeenCalledWith(expect.stringContaining("no IO limit for writes"));
    expect(fixture.files[`${exec}/io.max`]).toBe(policy);
  },
);

it("keeps the enabled CPU and IO policy when memory becomes available during a failed refresh", async () => {
  fixture.files[`${root}/cgroup.controllers`] = "cpu io pids";
  await initializeGatewayExecCgroup("/state");
  const original = getAgentExecCgroup();
  expect(original).toBe(unscoped);

  fixture.files[`${root}/cgroup.controllers`] = "cpu io memory pids";
  fixture.deviceError = "State device unavailable";
  await initializeGatewayExecCgroup("/state");
  expect(getAgentExecCgroup()).toBe(original);
  await applyAgentExecMemoryBudget();
  expect(fixture.files[`${exec}/memory.high`]).toBeUndefined();
  expect(fixture.files[`${exec}/cgroup.subtree_control`]).toBe("cpu io");
});

it.each(["placement", "first sweep"] as const)(
  "uses the retained session controller set for %s when memory is enabled only on the aggregate",
  async (operation) => {
    fixture.files[`${root}/cgroup.controllers`] = "cpu io pids";
    await initializeGatewayExecCgroup("/state");
    const directory = getAgentExecCgroup("retained")!;
    expect(directory).toMatch(/\/session-[a-f0-9]{32}$/u);
    const original = fixture.files[`${directory}/io.max`];

    fixture.files[`${root}/cgroup.controllers`] = "cpu io memory pids";
    fixture.files[`${root}/cgroup.subtree_control`] = "cpu io memory";
    fixture.deviceError = "State device unavailable";
    await initializeGatewayExecCgroup("/state");
    expect(fixture.files[`${exec}/cgroup.subtree_control`]).toBe("cpu io");
    if (operation === "first sweep") {
      fixture.files[`${directory}/cgroup.events`] = "populated 0\n";
      fixture.files[`${directory}/cgroup.procs`] = "";
      await sweepAgentExecCgroups();
      expect(fixture.remove).toHaveBeenCalledWith(directory);
      return;
    }
    delete fixture.files[`${directory}/io.max`];
    expect(getAgentExecCgroup("retained")).toBe(directory);
    expect(fixture.files[`${directory}/io.max`]).toBe(original);
    await applyAgentExecMemoryBudget();
    expect(fixture.files[`${exec}/memory.high`]).toBeDefined();
  },
);

it.each(["10", "100"])(
  "retires only idle CPU leaves after a failed refresh with weight %s",
  async (weight) => {
    fixture.files[`${root}/cgroup.controllers`] = "cpu pids";
    await initializeGatewayExecCgroup("/state");
    const idle = expectDefined(getAgentExecCgroup("idle"), "idle session");
    const busy = expectDefined(getAgentExecCgroup("busy"), "busy session");
    fixture.files[`${idle}/cgroup.events`] = "populated 0\n";
    fixture.files[`${idle}/cgroup.procs`] = "";
    fixture.files[`${busy}/cgroup.events`] = "populated 1\n";
    fixture.files[`${busy}/cgroup.procs`] = "42\n";
    fixture.files[`${root}/cgroup.controllers`] = "cpu memory pids";
    fixture.files[`${exec}/cpu.weight`] = weight;
    fixture.denied = `${exec}/cgroup.subtree_control`;
    fixture.write.mockClear();
    const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    const result = await initializeGatewayExecCgroup("/state");
    expect(fixture.files[`${exec}/cpu.weight`]).toBe(weight);
    if (weight === "10") {
      expect(result).toContain("retaining cpu.weight=10");
      expect(result).toContain("refresh");
      expect(warning).toHaveBeenCalledWith(expect.stringContaining("refresh"));
      expect(fixture.write).not.toHaveBeenCalledWith(`${exec}/cpu.weight`, "100");
      expect(getAgentExecCgroup("busy")).toBe(busy);
    } else {
      expect(result).toContain("isolation unavailable");
      expect(getAgentExecCgroup("busy")).toBeUndefined();
    }
    expect(fixture.files[`${exec}/cgroup.subtree_control`]).toBe("cpu");
    expect(fixture.files[`${root}/cgroup.subtree_control`]).toBe("cpu memory");

    await sweepAgentExecCgroups();

    expect(fixture.remove).toHaveBeenCalledExactlyOnceWith(idle);
    expect(fixture.files[`${busy}/cgroup.procs`]).toBe("42\n");
    expect(fixture.write.mock.calls.some(([file]) => file.endsWith("/memory.reclaim"))).toBe(false);
  },
);

it("warns when the current mount cannot be matched to a retained IO limit", async () => {
  await initializeGatewayExecCgroup("/state");
  const limits = fixture.files[`${exec}/io.max`];
  expect(limits).toContain("rbps=");
  expect(limits).toContain("wbps=");
  fixture.files[`${exec}/cgroup.subtree_control`] = "cpu";
  fixture.deviceError = "State filesystem zfs has no block device";
  const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
  const diagnostic = await initializeGatewayExecCgroup("/state");
  expect(warning).toHaveBeenCalledWith(
    expect.stringContaining("cannot verify IO coverage for the current state directory"),
  );
  expect(diagnostic).toContain("State filesystem zfs has no block device");
  expect(diagnostic).toContain("retaining existing aggregate IO limits");
  expect(diagnostic).not.toContain("session IO");
  expect(fixture.files[`${exec}/io.max`]).toBe(limits);
});

it("reports missing coverage after a device change when a legacy throttle cannot be lifted", async () => {
  await initializeGatewayExecCgroup("/state");
  fixture.files[`${exec}/io.max`] = "8:0 rbps=1048576 wbps=1048576";
  fixture.files[`${exec}/memory.high`] = "1024";
  fixture.denied = `${exec}/memory.high`;
  fixture.devices = ["8:16"];
  const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
  const diagnostic = await initializeGatewayExecCgroup("/state");
  expect(diagnostic).toContain("memory.high throttle");
  expect(warning).toHaveBeenCalledWith(expect.stringContaining("no IO limit for reads or writes"));
  expect(fixture.files[`${exec}/io.max`]).toBe("8:0 rbps=1048576 wbps=1048576");
});

it("keeps CPU weight and memory protection when the state filesystem has no block device", async () => {
  fixture.deviceError = "State filesystem zfs has no block device for IO throttling";
  fixture.files[`${exec}/io.max`] = "";
  const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
  const diagnostic = await initializeGatewayExecCgroup("/state");
  expect(warning).toHaveBeenCalledWith(expect.stringContaining("IO ceiling skipped"));
  expect(diagnostic).toContain("isolation active: cpu.weight=10");
  expect(diagnostic).toContain(
    "IO ceiling skipped: Error: State filesystem zfs has no block device",
  );
  expect(fixture.files[`${exec}/cpu.weight`]).toBe("10");
  expect(fixture.write.mock.calls.filter(([file]) => file.endsWith("/io.max"))).toEqual([]);
  const session = getAgentExecCgroup("agent:main:zfs");
  expect(session).toMatch(new RegExp(`^${exec}/session-[a-f0-9]{32}$`));
  await applyAgentExecMemoryBudget();
  expect(fixture.files[`${exec}/memory.high`]).toBe(String(fixture.memoryBytes + 512 * MiB));
});

it("discovers helper placement once and refreshes only through startup", async () => {
  expect(getAgentExecCgroup()).toBeUndefined();
  await initializeGatewayExecCgroup("/state");
  expect(getAgentExecCgroup()).toBe(unscoped);
  fixture.files["/proc/self/cgroup"] = "0::/system.slice/openclaw.service/agent-exec\n";
  expect(getAgentExecCgroup()).toBe(unscoped);
  fixture.writable = false;
  await initializeGatewayExecCgroup("/state");
  expect(getAgentExecCgroup()).toBeUndefined();
});

it("shares one half-budget across a session's commands and keeps other sessions separate", async () => {
  fixture.devices = ["9:127"];
  fixture.files["/sys/dev/block/9:127/queue/rotational"] = "0";
  await initializeGatewayExecCgroup("/state");
  const parentPolicy = fixture.files[`${exec}/io.max`];
  const first = getAgentExecCgroup("agent:main:first");
  expect(first).toMatch(new RegExp(`^${exec}/session-[a-f0-9]{32}$`));
  expect(getAgentExecCgroup(" agent:main:first ")).toBe(first);
  const second = getAgentExecCgroup("agent:main:second");
  expect(second).not.toBe(first);
  for (const directory of [first, second, getAgentExecCgroup()]) {
    expect(fixture.files[`${directory}/io.max`]).toBe(
      "9:127 rbps=131072000 wbps=131072000 riops=20480 wiops=20480",
    );
  }
  expect(fixture.files[`${exec}/io.max`]).toBe(parentPolicy);
  expect(fixture.files[`${exec}/cgroup.subtree_control`]).toBe("cpu io memory");
  fixture.files["/proc/self/cgroup"] = `0::${first!.slice("/sys/fs/cgroup".length)}\n`;
  expect(getAgentExecCgroup("agent:main:first")).toBe(first);
  const handle = { pid: 321 };
  expect(spawnInAgentExecCgroup(first, () => handle)).toBe(handle);
  expect(fixture.write).toHaveBeenLastCalledWith(`${root}/gateway/cgroup.procs`, "0");
});

it("keeps failed session policy setup inside the prepared shared budget", async () => {
  await initializeGatewayExecCgroup("/state");
  const session = getAgentExecCgroup("agent:main:first");
  fixture.denied = `${session}/io.max`;
  const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
  expect(getAgentExecCgroup("agent:main:first")).toBe(unscoped);
  expect(warning).toHaveBeenCalledWith(expect.stringContaining("shared exec budget"));
});

it.each([
  "limited",
  "wrong CPU weight",
  "CPU disabled",
  "no controller",
  "no device",
  "no limit",
  "changed device",
  "partial coverage",
  "reads only",
  "writes only",
] as const)("retains a populated flat aggregate without moving commands (%s)", async (policy) => {
  const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
  if (policy === "no controller") {
    fixture.files[`${root}/cgroup.controllers`] = "cpu memory pids";
  }
  await initializeGatewayExecCgroup("/state");
  if (policy === "no device") {
    fixture.deviceError = "State filesystem tmpfs has no block device for IO throttling";
    fixture.files[`${exec}/io.max`] = "";
  } else if (policy === "no limit") {
    fixture.files[`${exec}/io.max`] = "";
  } else if (policy === "limited" || policy === "wrong CPU weight" || policy === "CPU disabled") {
    fixture.files[`${exec}/io.max`] = "9:127 rbps=1048576 wiops=200\n8:0 riops=100 wbps=1048576";
  } else if (policy === "reads only" || policy === "writes only") {
    fixture.devices = ["9:127"];
    fixture.files[`${exec}/io.max`] =
      policy === "reads only" ? "9:127 rbps=1048576 wbps=max" : "9:127 riops=max wiops=200";
  } else if (policy === "changed device" || policy === "partial coverage") {
    fixture.files[`${exec}/io.max`] = "8:0 rbps=1048576\n8:16 rbps=max wbps=max";
    fixture.devices = policy === "changed device" ? ["8:16"] : ["8:0", "8:16"];
  }
  fixture.files[`${exec}/cgroup.subtree_control`] = "";
  fixture.files[`${exec}/cgroup.procs`] = "123";
  if (policy === "wrong CPU weight") {
    fixture.files[`${exec}/cpu.weight`] = "100";
  } else if (policy === "CPU disabled") {
    fixture.files[`${root}/cgroup.subtree_control`] = "io memory";
    delete fixture.files[`${exec}/cpu.weight`];
  }
  fixture.write.mockClear();
  warning.mockClear();
  const result = await initializeGatewayExecCgroup("/state");
  expect(result).toContain("shared sampler");
  if (policy === "wrong CPU weight" || policy === "CPU disabled") {
    expect(warning).toHaveBeenCalledWith(expect.stringContaining("New commands"));
    expect(result).toContain("outside the retained exec cgroup");
    expect(result).toContain("without its IO limits");
    expect(warning).toHaveBeenCalledWith(expect.stringContaining("without its IO limits"));
    expect(getAgentExecCgroup("agent:main:first")).toBeUndefined();
    expect(fixture.write).not.toHaveBeenCalled();
    return;
  }
  if (policy === "limited") {
    expect(resolveGatewayServiceCgroupDirectory()).toBe(root);
    expect(warning).not.toHaveBeenCalled();
  } else {
    expect(warning).toHaveBeenCalledWith(expect.stringContaining("IO ceiling skipped"));
    expect(result).not.toContain("disk IO is not capped");
    const reasons = {
      "no controller": "IO controller unavailable",
      "no device": "State filesystem tmpfs has no block device",
      "no limit": "no IO limit",
      "partial coverage": "no IO limit",
      "changed device": "no IO limit",
      "reads only": "no IO limit for writes",
      "writes only": "no IO limit for reads",
    };
    expect(result).toContain(reasons[policy]);
    expect(warning).toHaveBeenCalledWith(expect.stringContaining(reasons[policy]));
    if (policy === "reads only" || policy === "writes only") {
      expect(result).toContain("Gateway exec cgroup has no IO limit for");
    }
  }
  expect(fixture.write).not.toHaveBeenCalled();
  expect(getAgentExecCgroup("agent:main:first")).toBe(exec);
});

it("preserves the spawned handle and reports a failed broker return to the Gateway leaf", () => {
  fixture.denied = `${root}/gateway/cgroup.procs`;
  const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
  const handle = { pid: 321 };
  const spawn = vi.fn(() => handle);
  expect(spawnInAgentExecCgroup(exec, spawn)).toBe(handle);
  expect(spawn).toHaveBeenCalledOnce();
  expect(warning).toHaveBeenCalledWith(expect.stringContaining("could not return"));
});

it.each(["no controller", "no device", "new device"] as const)(
  "keeps CPU placement after a failed memory reset without an existing IO ceiling (%s)",
  async (mode) => {
    if (mode === "no controller") {
      fixture.files[`${root}/cgroup.controllers`] = "cpu memory pids";
    } else {
      fixture.deviceError = "State filesystem tmpfs has no block device";
      fixture.files[`${exec}/io.max`] = "";
    }
    const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    await initializeGatewayExecCgroup("/state");
    const directory = getAgentExecCgroup("retained");
    expect(directory).toBeDefined();
    if (mode === "new device") {
      fixture.deviceError = "";
    }
    fixture.files[`${exec}/memory.high`] = "1024";
    fixture.denied = `${exec}/memory.high`;
    warning.mockClear();
    fixture.write.mockClear();

    const diagnostic = await initializeGatewayExecCgroup("/state");

    expect(diagnostic).toContain("isolation active");
    expect(diagnostic).toContain("cpu.weight=10");
    expect(diagnostic).toContain("memory.high throttle could not be removed");
    expect(diagnostic).toContain("IO ceiling skipped");
    expect(diagnostic).not.toContain("session IO policies");
    expect(warning).toHaveBeenCalledWith(expect.stringContaining("IO ceiling skipped"));
    expect(fixture.write.mock.calls).toEqual([[`${exec}/memory.high`, "max"]]);
    expect(getAgentExecCgroup("retained")).toBe(directory);
  },
);

it("reports a legacy memory throttle that could not be removed while preserving IO", async () => {
  await initializeGatewayExecCgroup("/state");
  fixture.files[`${exec}/memory.high`] = "1024";
  fixture.denied = `${exec}/memory.high`;
  const diagnostic = await initializeGatewayExecCgroup("/state");
  expect(diagnostic).toContain("isolation active");
  expect(diagnostic).toContain("memory.high throttle could not be removed");
  expect(fixture.files[`${exec}/memory.high`]).toBe("1024");
  expect(getAgentExecCgroup()).toBe(unscoped);
});

it("keeps Gateway startup available when procfs placement facts cannot be read", async () => {
  delete fixture.files["/proc/self/cgroup"];
  expect(await initializeGatewayExecCgroup("/state")).toContain("sampled memory protection");
  expect(fixture.write).not.toHaveBeenCalled();
  expect(getAgentExecCgroup()).toBeUndefined();
});
