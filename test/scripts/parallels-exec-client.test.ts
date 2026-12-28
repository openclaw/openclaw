import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  executeSdk,
  main,
  parseWrapperArgs,
  verifiedSdkExitCodeParameter,
} from "../../scripts/e2e/parallels/parallels-exec.ts";

const boundary = vi.hoisted(() => ({
  access: vi.fn(),
  stat: vi.fn(),
  realpath: vi.fn(),
  read: vi.fn(),
  mkdir: vi.fn(),
  mkdtemp: vi.fn(),
  rename: vi.fn(),
  rm: vi.fn(),
  digest: vi.fn(),
  spawn: vi.fn(),
  build: vi.fn(),
}));
vi.mock("node:fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs")>()),
  accessSync: boundary.access,
  statSync: boundary.stat,
  realpathSync: Object.assign(boundary.realpath, { native: boundary.realpath }),
  readFileSync: boundary.read,
  mkdirSync: boundary.mkdir,
  mkdtempSync: boundary.mkdtemp,
  renameSync: boundary.rename,
  rmSync: boundary.rm,
}));
vi.mock("node:crypto", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:crypto")>()),
  createHash: () => ({
    update() {
      return this;
    },
    digest: boundary.digest,
  }),
}));
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawn: boundary.spawn,
}));
vi.mock("../../scripts/lib/managed-child-process.mts", () => ({
  runManagedCommand: boundary.build,
  hasUnjoinedWork: () => false,
}));

const CLI = "/Applications/Parallels Desktop.app/Contents/MacOS/";
const POSIX_2700 = "759030a682c31ae71878ab71f1bf1560957ff89308c9de621d1b9bee4b9fcd80";
const POSIX_2702 = "aa112c4e83bb63ae4fe88ef3fbc76aeba643cb7e1fcd3acdc12f00b4ac3d45b3";
const WINDOWS_2710 = "2f61a1c60db2d51591fb8479a248a982a81658f136f1501a94733b7a81731c57";

const runtime = process;
function host(platform: NodeJS.Platform = "darwin", arch = "arm64") {
  vi.stubGlobal(
    "process",
    Object.create(runtime, {
      platform: { value: platform },
      arch: { value: arch },
    }),
  );
}
function child(code: number) {
  const value = Object.assign(new EventEmitter(), { kill: vi.fn() });
  queueMicrotask(() => value.emit("close", code, null));
  return value;
}
beforeEach(() => {
  host();
  vi.stubEnv("PATH", "/synthetic/bin");
  boundary.access.mockReset();
  boundary.stat.mockReturnValue({ isFile: () => true });
  boundary.realpath.mockReturnValue(`${CLI}parallels_wrapper`);
  boundary.read.mockReturnValue(Buffer.from("synthetic CLI"));
  boundary.digest.mockReturnValue(POSIX_2700);
  boundary.mkdtemp.mockReturnValue("/synthetic/build");
  boundary.spawn.mockImplementation(() => child(7));
  boundary.build.mockImplementation(async ({ bin }) => (bin === "prlctl" ? 7 : 0));
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("Parallels executable admission", () => {
  it("does not admit an executable from the working directory for empty PATH", () => {
    vi.stubEnv("PATH", "");
    expect(verifiedSdkExitCodeParameter(false)).toBeUndefined();
    expect(boundary.access).not.toHaveBeenCalled();
    expect(boundary.read).not.toHaveBeenCalled();
  });

  it("uses Darwin's system search path when PATH is unset", () => {
    vi.stubEnv("PATH", undefined);
    boundary.access.mockImplementation((file: string) => {
      if (file !== "/usr/sbin/prlctl") throw new Error("absent");
    });
    expect(verifiedSdkExitCodeParameter(false)).toBe(0x13e);
    expect(boundary.access.mock.calls.map(([file]) => file)).toEqual([
      "/usr/bin/prlctl",
      "/bin/prlctl",
      "/usr/sbin/prlctl",
    ]);
    expect(boundary.realpath).toHaveBeenCalledExactlyOnceWith("/usr/sbin/prlctl");
  });

  it.each([
    [POSIX_2700, false, 0x13e],
    [POSIX_2702, false, 0x13e],
    [WINDOWS_2710, true, 0x13d],
  ] as const)("admits verified digest %s for its guest family", (digest, windows, parameter) => {
    for (const executable of ["prlctl", "parallels_wrapper"]) {
      boundary.realpath.mockReturnValue(`${CLI}${executable}`);
      boundary.digest.mockReturnValue(digest);
      expect(verifiedSdkExitCodeParameter(windows)).toBe(parameter);
    }
    expect(boundary.read).toHaveBeenCalledWith(`${CLI}prlctl`);
  });

  it.each([
    ["linux", "arm64", POSIX_2700, false],
    ["darwin", "x64", POSIX_2700, false],
    ["darwin", "arm64", "unrecognized", false],
    ["darwin", "arm64", POSIX_2700, true],
    ["darwin", "arm64", WINDOWS_2710, false],
  ] as const)(
    "retains vendor CLI on %s/%s for digest %s and Windows=%s",
    async (platform, arch, digest, windows) => {
      host(platform, arch);
      boundary.digest.mockReturnValue(digest);
      const args = [
        "exec",
        "VM with spaces",
        "--user",
        "synthetic-user",
        "/bin/sh -c 'echo ready'",
      ];
      expect(
        await main(["--timeout-ms", "1000", ...(windows ? ["--windows"] : []), "--", ...args]),
      ).toBe(7);
      expect(boundary.build).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          bin: "prlctl",
          args,
          stdio: "inherit",
          shell: false,
          requireProcessTreeExit: true,
        }),
      );
      expect(boundary.spawn).not.toHaveBeenCalled();
      expect(boundary.mkdir).not.toHaveBeenCalled();
    },
  );

  it("keeps symlink/parent PATH components intact for native executable resolution", () => {
    vi.stubEnv("PATH", "/synthetic/link/..");
    boundary.realpath.mockReturnValue("/synthetic/actual-parent/prlctl");
    expect(verifiedSdkExitCodeParameter(false)).toBeUndefined();
    expect(boundary.access).toHaveBeenCalledWith("/synthetic/link/../prlctl", expect.any(Number));
    expect(boundary.realpath).toHaveBeenCalledExactlyOnceWith("/synthetic/link/../prlctl");
    expect(boundary.read).not.toHaveBeenCalled();
  });

  it("resolves relative PATH entries against the command working directory", () => {
    vi.stubEnv("PATH", "tools/..");
    vi.spyOn(process, "cwd").mockReturnValue("/synthetic/work");
    expect(verifiedSdkExitCodeParameter(false)).toBe(0x13e);
    expect(boundary.access).toHaveBeenCalledWith(
      "/synthetic/work/tools/../prlctl",
      expect.any(Number),
    );
    expect(boundary.realpath).toHaveBeenCalledExactlyOnceWith("/synthetic/work/tools/../prlctl");
  });

  it("preserves direct Windows host vendor execution", async () => {
    host("win32", "x64");
    expect(await main(["exec", "VM", "true"])).toBe(7);
    expect(boundary.build).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        bin: "prlctl",
        args: ["exec", "VM", "true"],
        stdio: "inherit",
        shell: false,
        requireProcessTreeExit: false,
      }),
    );
    expect(boundary.spawn).not.toHaveBeenCalled();
  });

  it.each(["/synthetic/bin/prlctl", "/opt/custom-parallels/prlctl"])(
    "rejects custom executable %s before reading the default bundle",
    (resolved) => {
      boundary.realpath.mockReturnValue(resolved);
      expect(verifiedSdkExitCodeParameter(false)).toBeUndefined();
      expect(boundary.read).not.toHaveBeenCalled();
    },
  );

  it("handles absent PATH executables and unreadable CLI without starting the SDK", () => {
    boundary.access.mockImplementation(() => {
      throw new Error("absent");
    });
    expect(verifiedSdkExitCodeParameter(false)).toBeUndefined();
    expect(boundary.realpath).not.toHaveBeenCalled();
    boundary.access.mockReset();
    boundary.read.mockImplementationOnce(() => {
      throw new Error("absent");
    });
    expect(verifiedSdkExitCodeParameter(false)).toBeUndefined();
  });

  it("does not replay a native failure through prlctl", async () => {
    boundary.spawn.mockImplementation(() => child(125));
    const before = process.hrtime.bigint() + 1_800_000_000_000n;
    expect(await main(["--", "exec", "VM", "true"])).toBe(125);
    const after = process.hrtime.bigint() + 1_800_000_000_000n;
    expect(boundary.spawn).toHaveBeenCalledTimes(1);
    expect(boundary.spawn.mock.calls[0]?.[0]).toContain("parallels-exec-");
    const args = boundary.spawn.mock.calls[0]?.[1] as string[];
    expect(args).toEqual([
      expect.stringContaining("libprl_sdk.11.dylib"),
      "318",
      expect.any(String),
      "posix",
      "exec",
      "VM",
      "true",
    ]);
    expect(BigInt(args[2]!)).toBeGreaterThanOrEqual(before);
    expect(BigInt(args[2]!)).toBeLessThanOrEqual(after);
    expect(boundary.spawn.mock.calls[0]?.[2]).toEqual({
      stdio: "inherit",
      shell: false,
      detached: false,
    });
    expect(boundary.build).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ args: ["--self-check"] }),
    );
    expect(boundary.mkdir).not.toHaveBeenCalled();
  });

  it("retains an interrupt received between native exit and stream settlement", async () => {
    const native = Object.assign(new EventEmitter(), { kill: vi.fn() });
    boundary.spawn.mockImplementationOnce(() => {
      queueMicrotask(() => {
        native.emit("exit", 0, null);
        process.emit("SIGINT");
        native.emit("close", 0, null);
      });
      return native;
    });
    expect(await executeSdk("/synthetic/client", [])).toBe(130);
    expect(native.kill).toHaveBeenCalledExactlyOnceWith("SIGINT");
    expect(console.error).toHaveBeenLastCalledWith(
      "[parallels-exec] interrupted\n[parallels-exec] FAILED (exit 130)",
    );
  });

  it("includes a successful first build in the absolute command deadline", async () => {
    let now = 10_000_000_000n;
    vi.spyOn(runtime.hrtime, "bigint").mockImplementation(() => now);
    boundary.access.mockImplementation((file: string) => {
      if (file.includes("parallels-exec-")) throw new Error("not built");
    });
    boundary.build.mockImplementationOnce(async () => {
      now += 750_000_000n;
      return 0;
    });
    expect(await main(["--timeout-ms", "1000", "--", "exec", "VM", "true"])).toBe(7);
    expect(boundary.build).toHaveBeenCalledWith(expect.objectContaining({ timeoutMs: 1000 }));
    expect(boundary.spawn.mock.calls[0]?.[1][2]).toBe("11000000000");
    expect(boundary.rename).toHaveBeenCalledOnce();
    expect(boundary.rm).toHaveBeenCalledExactlyOnceWith("/synthetic/build", {
      recursive: true,
      force: true,
    });
  });

  it("rebuilds an invalid, joined cache entry before launching a guest", async () => {
    boundary.build.mockRejectedValueOnce(
      Object.assign(new Error("invalid cache executable"), { code: "ENOEXEC" }),
    );
    expect(await main(["--", "exec", "VM", "true"])).toBe(7);
    expect(boundary.build.mock.calls.map(([options]) => options.args[0])).toEqual([
      "--self-check",
      "clang++",
    ]);
    expect(boundary.rename).toHaveBeenCalledOnce();
    expect(boundary.spawn).toHaveBeenCalledOnce();
  });

  it.each([
    [1, 125],
    [129, 129],
    [130, 130],
    [143, 143],
  ])("cleans failed build exit %i and preserves wrapper status %i", async (buildCode, expected) => {
    boundary.access.mockImplementation((file: string) => {
      if (file.includes("parallels-exec-")) throw new Error("not built");
    });
    boundary.build.mockResolvedValue(buildCode);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await main(["--", "exec", "VM", "true"])).toBe(expected);
    expect(boundary.spawn).not.toHaveBeenCalled();
    expect(boundary.build).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        bin: "xcrun",
        requireProcessTreeExit: true,
        timeoutKillGraceMs: 0,
        signalKillGraceMs: 0,
      }),
    );
    expect(boundary.rm).toHaveBeenCalledExactlyOnceWith("/synthetic/build", {
      recursive: true,
      force: true,
    });
    expect(error).toHaveBeenLastCalledWith(`[parallels-exec] FAILED (exit ${expected})`);
    expect(boundary.rename).not.toHaveBeenCalled();
  });
});

describe("wrapper arguments", () => {
  it("rejects an expired inherited deadline before admission or guest launch", async () => {
    expect(await main(["--deadline-ns", "1", "--", "exec", "VM", "true"])).toBe(125);
    expect(boundary.access).not.toHaveBeenCalled();
    expect(boundary.build).not.toHaveBeenCalled();
    expect(boundary.spawn).not.toHaveBeenCalled();
  });

  it.each(["0", "-1", "1.5", "Infinity"])(
    "rejects an invalid inherited deadline %s",
    async (value) => {
      expect(await main(["--deadline-ns", value, "--", "exec", "VM", "true"])).toBe(125);
      expect(boundary.access).not.toHaveBeenCalled();
    },
  );

  it.each(["0", "-1", "2147483648", "not-a-number", "1.5", "Infinity"])(
    "rejects timeout %s before filesystem or child effects",
    async (timeout) => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      expect(await main(["--timeout-ms", timeout, "--", "exec", "VM", "true"])).toBe(125);
      expect(boundary.access).not.toHaveBeenCalled();
      expect(boundary.build).not.toHaveBeenCalled();
      expect(boundary.spawn).not.toHaveBeenCalled();
    },
  );
  it("retains defaults, maximum budget, empty arguments, and the explicit wrapper separator", () => {
    expect(parseWrapperArgs(["exec", "VM", "true"])).toEqual({
      timeoutMs: 1800000,
      deadlineNs: undefined,
      windows: false,
      args: ["exec", "VM", "true"],
      help: false,
    });
    expect(
      parseWrapperArgs(["--windows", "--timeout-ms=2147483647", "--", "exec", "VM", "echo", ""]),
    ).toEqual({
      timeoutMs: 2147483647,
      deadlineNs: undefined,
      windows: true,
      args: ["exec", "VM", "echo", ""],
      help: false,
    });
  });
});
