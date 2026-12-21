import { win32 } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const spawnSyncMock = vi.hoisted(() => vi.fn());
const readFileSyncMock = vi.hoisted(() => vi.fn());

vi.mock("node:child_process", async () => {
  const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  return { ...actual, spawnSync: spawnSyncMock };
});

vi.mock("node:fs", async () => {
  const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
  return { ...actual, readFileSync: readFileSyncMock };
});

import {
  readProcessTreeCpuMs,
  readProcessTreeRssBytes,
  readQaProcessTreeResourceSnapshot,
} from "./process-tree-cpu.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  spawnSyncMock.mockReset();
  readFileSyncMock.mockReset();
});

describe("Windows process tree metrics", () => {
  beforeEach(() => vi.spyOn(process, "platform", "get").mockReturnValue("win32"));
  const entry = (overrides: Record<string, string | number> = {}) => ({
    ProcessId: 100,
    ParentProcessId: 50,
    KernelModeTime: "20000",
    UserModeTime: 30_000,
    WorkingSetSize: "1048576",
    ...overrides,
  });
  const snapshot = (value: unknown) =>
    spawnSyncMock.mockReturnValue({ status: 0, stdout: JSON.stringify(value) });
  const metrics = (pid: number) => [readProcessTreeCpuMs(pid), readProcessTreeRssBytes(pid)];

  it("parses single-process Windows CPU and RSS counters", () => {
    snapshot(entry());
    expect(metrics(100)).toEqual([5, 1_048_576]);
  });

  it("parses process tree CPU and RSS metrics through the trusted PowerShell path", () => {
    vi.stubEnv("SystemRoot", "D:\\Windows");
    snapshot([
      entry({ KernelModeTime: "10000", UserModeTime: "20000", WorkingSetSize: "1000" }),
      entry({
        ProcessId: 101,
        ParentProcessId: 100,
        KernelModeTime: "30000",
        UserModeTime: "40000",
        WorkingSetSize: "2000",
      }),
    ]);
    expect(metrics(100)).toEqual([10, 3_000]);
    expect(metrics(101)).toEqual([7, 2_000]);
    expect(spawnSyncMock.mock.calls[0]?.[0]).toBe(
      win32.join("D:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    );
    expect(spawnSyncMock.mock.calls[0]?.[2]).toEqual({
      encoding: "utf8",
      killSignal: "SIGKILL",
      maxBuffer: 16 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5_000,
    });
  });

  it.each([
    [
      "rejects non-decimal counters",
      { KernelModeTime: "0x10", UserModeTime: "30000", WorkingSetSize: "0x1000" },
    ],
    ["skips non-decimal process ids", { ProcessId: "0x64" }],
  ] as const)("%s", (_name, overrides) => {
    snapshot(entry(overrides));
    expect(metrics(100)).toEqual([null, null]);
  });

  it("rejects malformed Windows process snapshots", () => {
    spawnSyncMock.mockReturnValue({ status: 0, stdout: "not json" });
    expect(metrics(100)).toEqual([null, null]);
  });
});

function usePsOutput(stdout: string, platform: NodeJS.Platform = "linux"): void {
  vi.spyOn(process, "platform", "get").mockReturnValue(platform);
  spawnSyncMock.mockReturnValue({ status: 0, stdout });
}

function expectPsCommand(column: string) {
  expect(spawnSyncMock).toHaveBeenCalledWith("ps", ["-eo", `pid=,ppid=,${column}=`], {
    encoding: "utf8",
    killSignal: "SIGKILL",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 5_000,
  });
}

describe("POSIX process tree metrics", () => {
  it("parses ps CPU time formats", () => {
    usePsOutput("100 0 00:01\n101 0 00:00.12\n102 0 01:02\n103 0 01:02:03.45\n104 0 1-02:03:04.5");
    expect([100, 101, 102, 103, 104].map(readProcessTreeCpuMs)).toEqual([
      1_000, 120, 62_000, 3_723_450, 93_784_500,
    ]);
    expectPsCommand("time");
  });

  it("rejects malformed ps CPU time strings", () => {
    usePsOutput(
      "101 0 nope\n102 0 1::02\n103 0 1-02:03\n104 0 01:60\n105 0 01:02:60\n106 0 1:2:3:4",
    );
    for (const pid of [100, 101, 102, 103, 104, 105, 106]) {
      expect(readProcessTreeCpuMs(pid)).toBeNull();
    }
  });

  it("parses macOS ps RSS KiB values as bytes", () => {
    usePsOutput("100 0 1024\n101 0 1.5", "darwin");
    expect([100, 101].map((pid) => readProcessTreeRssBytes(pid))).toEqual([1_048_576, 1_536]);
    expectPsCommand("rss");
  });

  it("rejects malformed macOS ps RSS values", () => {
    usePsOutput("101 0 nope\n102 0 -1\n103 0 0x10", "darwin");
    expect([100, 101, 102, 103].map((pid) => readProcessTreeRssBytes(pid))).toEqual([
      null,
      null,
      null,
      null,
    ]);
  });
  it("reports unavailable RSS when a zombie leader still has live threads", () => {
    usePsOutput("100 0 0");
    readFileSyncMock.mockReturnValue("State:\tZ (zombie)\nThreads:\t2\n");

    const unavailable = vi.fn();
    expect(readProcessTreeRssBytes(100, unavailable)).toBeNull();
    expect(unavailable).toHaveBeenCalledExactlyOnceWith("vmrss-unavailable pid=100");
  });

  it("excludes an exited descendant with no live threads from RSS", () => {
    usePsOutput("100 0 0\n101 100 0\n102 100 0");
    readFileSyncMock.mockImplementation((path: string) =>
      path === "/proc/101/status" ? "State:\tZ (zombie)\nThreads:\t1\n" : "VmRSS:\t1024 kB\n",
    );

    const unavailable = vi.fn();
    expect(readProcessTreeRssBytes(100, unavailable)).toBe(2_097_152);
    expect(unavailable).not.toHaveBeenCalled();
  });

  it("keeps a zombie descendant with live threads in the tree", () => {
    usePsOutput("100 0 0\n101 100");
    readFileSyncMock.mockImplementation((path: string) =>
      path === "/proc/100/status" ? "VmRSS:\t1024 kB\n" : "State:\tZ (zombie)\nThreads:\t2\n",
    );

    const unavailable = vi.fn();
    expect(readProcessTreeRssBytes(100, unavailable)).toBeNull();
    expect(unavailable).toHaveBeenCalledExactlyOnceWith("vmrss-unavailable pid=101");
    expect(spawnSyncMock).toHaveBeenCalledTimes(2);
    expect(
      readFileSyncMock.mock.calls.filter(([path]) => path === "/proc/101/status"),
    ).toHaveLength(2);
  });

  it("rebuilds the tree once when a required child exits during RSS collection", () => {
    usePsOutput("100 0 0");
    spawnSyncMock.mockReturnValueOnce({ status: 0, stdout: "100 0 0\n101 100 0" });
    readFileSyncMock
      .mockReturnValueOnce("VmRSS:\t1024 kB\n")
      .mockReturnValueOnce("State:\tZ (zombie)\nThreads:\t2\n")
      .mockReturnValueOnce("VmRSS:\t2048 kB\n");

    const unavailable = vi.fn();
    expect(readProcessTreeRssBytes(100, unavailable)).toBe(2_097_152);
    expect(spawnSyncMock).toHaveBeenCalledTimes(2);
    expect(unavailable).not.toHaveBeenCalled();
  });

  it("reports unreadable process memory as unavailable", () => {
    usePsOutput("100 0 0");
    readFileSyncMock.mockImplementation(() => {
      throw Object.assign(new Error("status unavailable"), { code: "ENOENT" });
    });

    const unavailable = vi.fn();
    expect(readProcessTreeRssBytes(100, unavailable)).toBeNull();
    expect(unavailable).toHaveBeenCalledExactlyOnceWith("proc-status-unreadable pid=100");
  });

  it("distinguishes snapshot failure from a missing root without retrying", () => {
    usePsOutput("101 0 0");
    const unavailable = vi.fn();
    expect(readProcessTreeRssBytes(100, unavailable)).toBeNull();
    expect(unavailable).toHaveBeenLastCalledWith("root-missing pid=100");
    spawnSyncMock.mockReturnValue({ status: null, stdout: "", signal: "SIGKILL" });
    expect(readProcessTreeRssBytes(100, unavailable)).toBeNull();
    expect(unavailable).toHaveBeenLastCalledWith("ps-failed status=null");
    expect(spawnSyncMock).toHaveBeenCalledTimes(2);
  });
});

describe("Linux periodic resource snapshots", () => {
  it.each([false, true])(
    "uses CPU ticks rather than whole-second ps time (missing=%s)",
    (missing) => {
      vi.spyOn(process, "platform", "get").mockReturnValue("linux");
      spawnSyncMock.mockImplementation((command: string) => ({
        status: 0,
        stdout: command === "getconf" ? "100\n" : "100 1 00:00:00 1024\n101 100 00:00:00 512\n",
      }));
      readFileSyncMock.mockImplementation((file: string) => {
        if (file.endsWith("/status")) {
          return "VmRSS:\t1024 kB\n";
        }
        if (missing && file === "/proc/101/stat") {
          throw Object.assign(new Error("exited"), { code: "ENOENT" });
        }
        const fields = ["S", ...Array(10).fill("0"), "12", "3", ...Array(10).fill("0")];
        return `100 (name with ) spaces) ${fields.join(" ")}`;
      });
      const snapshot = readQaProcessTreeResourceSnapshot(100);
      expect(snapshot.rootCpuMs).toBe(150);
      expect(snapshot.cpuMs).toBe(missing ? null : 300);
      expect(snapshot.rssBytes).toBe(2097152);
    },
  );
});
