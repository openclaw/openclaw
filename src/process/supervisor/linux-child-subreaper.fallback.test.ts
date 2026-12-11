import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as identity from "../../shared/pid-alive.js";
import { mockProcessPlatform } from "../../test-utils/vitest-spies.js";
import { acquireLinuxChildSubreaper } from "./linux-child-subreaper.js";
import { sendReservedProcessSignal, type ProcessSignalReservation } from "./process-signals.js";

const SELF = process.pid;

const fs = vi.hoisted(() => ({
  readdir: vi.fn<(path: string) => string[]>(),
  readFile: vi.fn<(path: string) => string>(),
}));

vi.mock("node:fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs")>()),
  readdirSync: (path: string) => fs.readdir(path),
  readFileSync: (path: string) => fs.readFile(path),
}));

const native = vi.hoisted(() => {
  const world = { zombies: new Set<number>(), reaped: new Set<number>() };
  return {
    world,
    becomeChildSubreaper: vi.fn(),
    isChildSubreaper: vi.fn(() => true),
    inspectChildWaitState: vi.fn((pid?: number) => {
      const retained = [...world.zombies].filter((candidate) => !world.reaped.has(candidate));
      if (pid === undefined) {
        return retained.length > 0 ? { kind: "exited" } : { kind: "none" };
      }
      return retained.includes(pid) ? { kind: "exited" } : { kind: "none" };
    }),
    reapChild: vi.fn((pid: number) => {
      world.reaped.add(pid);
      return true;
    }),
  };
});
vi.mock("@openclaw/proc-safe/reaper", () => ({
  becomeChildSubreaper: native.becomeChildSubreaper,
  isChildSubreaper: native.isChildSubreaper,
  inspectChildWaitState: native.inspectChildWaitState,
  reapChild: native.reapChild,
}));

const execArgv = process.execArgv;
beforeEach(() => {
  vi.clearAllMocks();
  native.world.zombies.clear();
  native.world.reaped.clear();
  mockProcessPlatform("linux");
  process.execArgv = [];
  vi.stubEnv("NODE_OPTIONS", "");
  vi.stubEnv("BUN_BE_BUN", undefined);
  vi.stubGlobal("__openclawStandaloneRootUrl", undefined);
});
afterEach(() => {
  process.execArgv = execArgv;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function enoent(): never {
  throw Object.assign(new Error("no such file or directory"), { code: "ENOENT" });
}

/**
 * A /proc without CONFIG_PROC_CHILDREN: thread directories exist, per-thread
 * children files never do, and stat lines remain the only parent map. The
 * returned rows model processes that appear after admission.
 */
function installProcWithoutChildrenFiles(): Map<number, string> {
  const rows = new Map<number, string>();
  fs.readdir.mockImplementation((path) =>
    path === "/proc/self/task" ? ["1"] : ["1", "self", "cpuinfo", SELF, ...rows.keys()].map(String),
  );
  fs.readFile.mockImplementation((path) => {
    if (path === "/proc/self/task/1/children") {
      enoent();
    }
    if (path === `/proc/${SELF}/stat`) {
      return `${SELF} (anchor) S 999 999 999 0 -1 0 0 0 0 0`;
    }
    if (path === "/proc/1/stat") {
      return "1 (systemd) S 0 1 1 0 -1 0 0 0 0 0";
    }
    const row = /^\/proc\/(\d+)\/stat$/u.exec(path);
    const stat = row === null ? undefined : rows.get(Number(row[1]));
    if (stat === undefined) {
      enoent();
    }
    return stat;
  });
  return rows;
}

it("drains adopted zombies when per-thread children files are unavailable", () => {
  const rows = installProcWithoutChildrenFiles();
  const owner = acquireLinuxChildSubreaper();
  rows.set(1234, `1234 (esbuild --servi) Z ${SELF} 1234 1234 0 -1 0 0 0 0 0`);
  native.world.zombies.add(1234);
  expect(owner.drain()).toBe(true);
  expect(native.reapChild).toHaveBeenCalledWith(1234);
});

it("enumerates by parent id from stat lines whose comm contains spaces and parentheses", () => {
  const rows = installProcWithoutChildrenFiles();
  const owner = acquireLinuxChildSubreaper();
  rows.set(2222, `2222 (helper ) two (3) S ${SELF} 2222 2222 0 -1 0 0 0 0 0`);
  rows.set(3333, `3333 (plain) S 1 3333 3333 0 -1 0 0 0 0 0`);
  rows.set(4444, `4444 (x)name)) Z ${SELF} 4444 4444 0 -1 0 0 0 0 0`);
  native.world.zombies.add(2222);
  native.world.zombies.add(4444);
  expect(owner.children()).toEqual([2222, 4444]);
});

it("keeps per-thread children files as the enumeration source when available", () => {
  fs.readdir.mockImplementation((path) => (path === "/proc/self/task" ? ["1"] : []));
  fs.readFile.mockImplementationOnce(() => "").mockImplementation(() => "777");
  const owner = acquireLinuxChildSubreaper();
  native.world.zombies.add(777);
  expect(owner.drain()).toBe(true);
  expect(native.reapChild).toHaveBeenCalledWith(777);
  expect(fs.readFile.mock.calls.filter(([path]) => path.endsWith("/stat"))).toEqual([]);
});

it("refuses admission when a stat enumeration finds pre-existing children", () => {
  const rows = installProcWithoutChildrenFiles();
  rows.set(555, `555 (preexisting) S ${SELF} 555 555 0 -1 0 0 0 0 0`);
  expect(() => acquireLinuxChildSubreaper()).toThrow(/dedicated owner without existing children/u);
});

it("fails loudly when neither enumeration method observes any process stat", () => {
  fs.readdir.mockImplementation((path) => (path === "/proc/self/task" ? ["1"] : ["cpuinfo"]));
  fs.readFile.mockImplementation(() => enoent());
  expect(() => acquireLinuxChildSubreaper()).toThrow(/could not enumerate its children/u);
});

it("tolerates an ESRCH stat read for a retiring foreign process before an adopted child", () => {
  const rows = installProcWithoutChildrenFiles();
  const retiring = 9999;
  fs.readdir.mockImplementation((path) =>
    path === "/proc/self/task"
      ? ["1"]
      : ["1", "self", "cpuinfo", String(retiring), SELF, ...rows.keys()].map(String),
  );
  const census = fs.readFile.getMockImplementation()!;
  fs.readFile.mockImplementation((path) => {
    if (path === `/proc/${retiring}/stat`) {
      // The kernel opened the stat file, but the task was gone by the read.
      throw Object.assign(new Error("no such process"), { code: "ESRCH" });
    }
    return census(path);
  });
  const owner = acquireLinuxChildSubreaper();
  rows.set(1234, `1234 (esbuild --servi) Z ${SELF} 1234 1234 0 -1 0 0 0 0 0`);
  native.world.zombies.add(1234);
  expect(owner.drain()).toBe(true);
  expect(native.reapChild).toHaveBeenCalledWith(1234);
});

it("still fails when the owner's own stat read reports ESRCH", () => {
  fs.readdir.mockImplementation((path) =>
    path === "/proc/self/task" ? ["1"] : ["1", "cpuinfo", SELF].map(String),
  );
  fs.readFile.mockImplementation((path) => {
    if (path === "/proc/self/task/1/children") {
      enoent();
    }
    if (path === `/proc/${SELF}/stat`) {
      throw Object.assign(new Error("no such process"), { code: "ESRCH" });
    }
    if (path === "/proc/1/stat") {
      return "1 (systemd) S 0 1 1 0 -1 0 0 0 0 0";
    }
    return enoent();
  });
  expect(() => acquireLinuxChildSubreaper()).toThrow("no such process");
});

it.each(["target-first", "drain-first"] as const)(
  "shares native signal reservations when cleanup is %s and retires them before PID reuse",
  (order) => {
    installProcWithoutChildrenFiles();
    let children: number[] = [];
    let birth = 10;
    const reservations = new Map<number, ProcessSignalReservation>();
    vi.spyOn(identity, "getProcessInstanceStartTime").mockImplementation(() => birth);
    fs.readdir.mockReturnValue(["1"]);
    fs.readFile.mockImplementation(() => children.join(" "));
    native.inspectChildWaitState.mockImplementation((pid) => {
      if (pid === undefined) {
        return children.length > 0 ? { kind: "exited" } : { kind: "none" };
      }
      return children.includes(pid) ? { kind: "running" } : { kind: "none" };
    });
    const delivered: string[] = [];
    const kill = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      delivered.push(`${pid}:${signal}`);
      return true;
    });
    const owner = acquireLinuxChildSubreaper(reservations);
    children = [1234];
    const target = { startTime: birth };
    reservations.set(1234, target);
    if (order === "target-first") {
      expect(owner.signalTarget(1234, target, "SIGTERM")).toEqual({ result: "sent" });
    }
    owner.drain("SIGTERM");
    owner.signalTarget(1234, target, "SIGTERM");
    owner.drain("SIGTERM");
    owner.drain("SIGKILL");
    owner.signalTarget(1234, target, "SIGKILL");
    expect(delivered).toEqual(["1234:SIGTERM", "1234:SIGKILL"]);
    native.inspectChildWaitState.mockImplementation(() => ({ kind: "exited" }));
    owner.drain();
    expect(reservations.has(1234)).toBe(false);
    native.inspectChildWaitState.mockImplementation(() => ({ kind: "none" }));
    expect(owner.signalTarget(1234, target, "SIGKILL")).toEqual({ result: "gone" });
    birth = 20;
    native.inspectChildWaitState.mockImplementation(() => ({ kind: "running" }));
    owner.drain("SIGTERM");
    expect(delivered).toEqual(["1234:SIGTERM", "1234:SIGKILL", "1234:SIGTERM"]);
    expect(owner.signalTarget(1234, target, "SIGKILL")).toEqual({ result: "gone" });
    expect(kill).toHaveBeenCalledTimes(3);
    children = [];
    native.inspectChildWaitState.mockImplementation(() => ({ kind: "none" }));
    expect(owner.drain()).toBe(true);
  },
);

it.each([10, 20, null])(
  "qualifies an observational target reservation when a nested child becomes native-owned (birth %s)",
  (observedBirth) => {
    installProcWithoutChildrenFiles();
    let children: number[] = [];
    let birth: number | null = 10;
    const reservations = new Map<number, ProcessSignalReservation>();
    vi.spyOn(identity, "getProcessInstanceStartTime").mockImplementation(() => birth);
    fs.readdir.mockReturnValue(["1"]);
    fs.readFile.mockImplementation(() => children.join(" "));
    native.inspectChildWaitState.mockImplementation((pid) =>
      pid === undefined || children.includes(pid) ? { kind: "running" } : { kind: "none" },
    );
    const delivered: string[] = [];
    vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      delivered.push(`${pid}:${signal}`);
      return true;
    });
    const owner = acquireLinuxChildSubreaper(reservations);
    const target: ProcessSignalReservation = { startTime: birth };
    reservations.set(1234, target);
    expect(owner.signalTarget(1234, target, "SIGTERM")).toBeUndefined();
    sendReservedProcessSignal(1234, target, "SIGTERM");
    children = [1234];
    birth = observedBirth;
    expect(owner.drain("SIGTERM")).toBe(false);
    if (observedBirth === 20) {
      expect(delivered).toEqual(["1234:SIGTERM", "1234:SIGTERM"]);
      expect(reservations.get(1234)?.startTime).toBe(20);
    } else {
      expect.soft(delivered).toEqual(["1234:SIGTERM"]);
      expect.soft(reservations.get(1234)).toBe(target);
      if (observedBirth === null) {
        expect.soft(target.native).toBeUndefined();
        expect.soft(owner.signalTarget(1234, target, "SIGKILL")).toEqual({
          failed: "process identity unavailable",
        });
        expect(owner.drain("SIGKILL")).toBe(false);
        expect.soft(delivered).toEqual(["1234:SIGTERM"]);
        birth = 10;
        expect(owner.drain("SIGTERM")).toBe(false);
      }
      expect(reservations.get(1234)).toBe(target);
      owner.drain("SIGKILL");
      expect(delivered).toEqual(["1234:SIGTERM", "1234:SIGKILL"]);
    }
    native.inspectChildWaitState.mockImplementation(() => ({ kind: "none" }));
    expect(owner.drain()).toBe(true);
  },
);
