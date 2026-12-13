import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mockProcessPlatform } from "../../test-utils/vitest-spies.js";
import { acquireLinuxChildSubreaper } from "./linux-child-subreaper.js";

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
