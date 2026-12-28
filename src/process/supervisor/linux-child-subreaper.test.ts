import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mockProcessPlatform } from "../../test-utils/vitest-spies.js";
import { acquireLinuxChildSubreaper, drainWithinBudget } from "./linux-child-subreaper.js";

const proc = vi.hoisted(() => ({ children: "" }));
const native = vi.hoisted(() => ({
  becomeChildSubreaper: vi.fn(),
  isChildSubreaper: vi.fn(() => true),
  inspectChildWaitState: vi.fn(() => ({ kind: "none" })),
  reapChild: vi.fn(),
}));
vi.mock("@openclaw/proc-safe/reaper", () => native);
vi.mock("node:fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs")>()),
  readdirSync: (path: string) => (path === "/proc/self/task" ? ["1"] : [String(process.pid)]),
  readFileSync: (path: string) => {
    if (path === "/proc/self/task/1/children") {
      return proc.children;
    }
    return `${process.pid} (node) S 1 1 1 0 -1 0 0 0 0 0`;
  },
}));

const execArgv = process.execArgv;
beforeEach(() => {
  vi.clearAllMocks();
  proc.children = "";
  native.inspectChildWaitState.mockImplementation(() => ({ kind: "none" }));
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

it("admits a native TypeScript process owner without installing a source loader", () => {
  const owner = acquireLinuxChildSubreaper();
  expect(owner.drain()).toBe(true);
  expect(native.becomeChildSubreaper).toHaveBeenCalledOnce();
});

it.each(["argv", "environment"])(
  "rejects startup hooks from %s before acquiring kernel ownership",
  (source) => {
    if (source === "argv") {
      process.execArgv = ["--import", "tsx"];
    } else {
      vi.stubEnv("NODE_OPTIONS", '--im"port" "file:///synthetic/source loader.mjs"');
    }
    expect(() => acquireLinuxChildSubreaper()).toThrow(/without.*source.loader/u);
    expect(native.becomeChildSubreaper).not.toHaveBeenCalled();
  },
);

function errno(code: string) {
  return Object.assign(new Error(`kill ${code}`), { code });
}

it.each(["ESRCH", "EPERM"])(
  "keeps draining when signalling an adopted child answers %s",
  (code) => {
    const owner = acquireLinuxChildSubreaper();
    proc.children = "4242";
    native.inspectChildWaitState.mockImplementation((pid?: number) =>
      pid === 4242 || pid === undefined ? { kind: "running" } : { kind: "none" },
    );
    const kill = vi.spyOn(process, "kill").mockImplementation(() => {
      throw errno(code);
    });

    expect(owner.drain("SIGTERM")).toBe(false);
    expect(owner.drain("SIGTERM")).toBe(false);
    expect(kill).toHaveBeenCalledOnce();
    expect(kill).toHaveBeenCalledWith(4242, "SIGTERM");
    expect(owner.denied()).toEqual(code === "EPERM" ? [4242] : []);
  },
);

it("still fails cleanup when signalling a child fails for another reason", () => {
  const owner = acquireLinuxChildSubreaper();
  proc.children = "4242";
  native.inspectChildWaitState.mockImplementation((pid?: number) =>
    pid === 4242 || pid === undefined ? { kind: "running" } : { kind: "none" },
  );
  vi.spyOn(process, "kill").mockImplementation(() => {
    throw errno("EINVAL");
  });

  expect(() => owner.drain("SIGTERM")).toThrow("kill EINVAL");
});

function deniedFixture(options: { others?: number[] } = {}) {
  const owner = acquireLinuxChildSubreaper();
  const running = new Set([4242, ...(options.others ?? [])]);
  proc.children = [...running].join(" ");
  native.inspectChildWaitState.mockImplementation((pid?: number) =>
    pid === undefined
      ? { kind: running.size > 0 ? "running" : "none" }
      : running.has(pid)
        ? { kind: "running" }
        : { kind: "none" },
  );
  const kill = vi.spyOn(process, "kill").mockImplementation((pid) => {
    if (pid === 4242) {
      throw errno("EPERM");
    }
    running.delete(pid);
    proc.children = [...running].join(" ");
    return true;
  });
  let clock = 0;
  const sleep = async (ms: number) => {
    clock += ms;
  };
  return {
    owner,
    kill,
    sleep,
    now: () => clock,
    exit: (pid: number) => {
      running.delete(pid);
      proc.children = [...running].join(" ");
    },
  };
}

it("kills other children and finishes once a denied child exits within the budget", async () => {
  const fixture = deniedFixture({ others: [5151] });
  const exitDenied = async (ms: number) => {
    await fixture.sleep(ms);
    if (fixture.now() >= 1000) {
      fixture.exit(4242);
    }
  };
  await expect(drainWithinBudget(fixture.owner, 5000, exitDenied, fixture.now)).resolves.toEqual({
    extinct: true,
  });
  expect(fixture.kill).toHaveBeenCalledWith(5151, "SIGKILL");
  expect(fixture.now()).toBeGreaterThanOrEqual(1000);
  expect(fixture.now()).toBeLessThan(5000);
});

it("reports a denied child that outlives the budget instead of waiting for it", async () => {
  const fixture = deniedFixture({ others: [5151] });
  await expect(drainWithinBudget(fixture.owner, 5000, fixture.sleep, fixture.now)).resolves.toEqual(
    {
      extinct: false,
      denied: [4242],
    },
  );
  expect(fixture.now()).toBeGreaterThanOrEqual(5000);
  expect(fixture.now()).toBeLessThan(5100);
  expect(fixture.kill).toHaveBeenCalledWith(5151, "SIGKILL");
});

it("keeps draining past the budget while a child it can signal remains", async () => {
  const fixture = deniedFixture({ others: [5151] });
  fixture.kill.mockImplementation((pid) => {
    if (pid === 4242 || pid === 5151) {
      throw errno(pid === 4242 ? "EPERM" : "ESRCH");
    }
    return true;
  });
  let sleeps = 0;
  const sleep = async (ms: number) => {
    await fixture.sleep(ms);
    if (fixture.now() > 8000 && sleeps++ === 0) {
      fixture.exit(5151);
    }
  };
  await expect(drainWithinBudget(fixture.owner, 5000, sleep, fixture.now)).resolves.toEqual({
    extinct: false,
    denied: [4242],
  });
  expect(fixture.now()).toBeGreaterThan(8000);
});

it("names denied children only while every remaining child is one", () => {
  const fixture = deniedFixture({ others: [5151] });
  fixture.kill.mockImplementation((pid) => {
    if (pid === 4242 || pid === 5151) {
      throw errno(pid === 4242 ? "EPERM" : "ESRCH");
    }
    return true;
  });
  expect(fixture.owner.drain("SIGKILL")).toBe(false);
  expect(fixture.owner.denied()).toEqual([4242]);
  expect(fixture.owner.deniedOnly()).toEqual([]);
  fixture.exit(5151);
  expect(fixture.owner.deniedOnly()).toEqual([4242]);
  fixture.exit(4242);
  expect(fixture.owner.deniedOnly()).toEqual([]);
});

it("stops treating a child as denied once a later signal reaches it", () => {
  const owner = acquireLinuxChildSubreaper();
  proc.children = "4242";
  native.inspectChildWaitState.mockImplementation((pid?: number) =>
    pid === 4242 || pid === undefined ? { kind: "running" } : { kind: "none" },
  );
  const kill = vi.spyOn(process, "kill").mockImplementation((_pid, signal) => {
    if (signal === "SIGTERM") {
      throw errno("EPERM");
    }
    return true;
  });

  expect(owner.drain("SIGTERM")).toBe(false);
  expect(owner.denied()).toEqual([4242]);
  expect(owner.drain("SIGKILL")).toBe(false);
  expect(kill).toHaveBeenLastCalledWith(4242, "SIGKILL");
  expect(owner.denied()).toEqual([]);
  expect(owner.deniedOnly()).toEqual([]);
});
