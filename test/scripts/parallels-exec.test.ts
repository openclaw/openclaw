import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  resolveMacosPrlctlInvocation,
  runMacosHostCommand,
  runWindowsHostCommand,
} from "../../scripts/e2e/parallels/macos-exec.ts";

const host = vi.hoisted(() => ({
  run: vi.fn(),
  command: vi.fn(),
  probe: vi.fn(),
  warn: vi.fn(),
}));
vi.mock("../../scripts/e2e/parallels/host-command.ts", () => host);
beforeEach(() => {
  host.probe.mockReturnValue({ status: 0, stdout: "", stderr: "" });
  host.run.mockImplementation((command, args, options) =>
    args[0] === "--input-type=module"
      ? host.probe(command, args, options)
      : host.command(command, args, options),
  );
});

function useHost(platform: NodeJS.Platform, arch = "arm64") {
  vi.stubGlobal(
    "process",
    Object.create(process, {
      platform: { value: platform },
      arch: { value: arch },
    }),
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("macOS Parallels execution boundary", () => {
  beforeEach(() => {
    vi.spyOn(process.hrtime, "bigint").mockReturnValue(0n);
  });
  it("runs an unqualified macOS vendor CLI directly without a bridge process", () => {
    useHost("darwin");
    host.probe.mockReturnValue({ status: 42, stdout: "", stderr: "" });
    const args = ["exec", "VM", "true"];
    const options = {
      check: false,
      timeoutMs: 1000,
      cwd: "/synthetic/work",
      env: { PATH: "./tools" },
    };
    const result = { status: 7, stdout: "vendor", stderr: "" };
    host.command.mockReturnValue(result);
    expect(runMacosHostCommand("prlctl", args, options)).toBe(result);
    expect(host.command).toHaveBeenCalledExactlyOnceWith("prlctl", args, {
      ...options,
      monotonicDeadlineNs: 1_000_000_000n,
    });
    expect(host.probe).toHaveBeenCalledExactlyOnceWith(
      process.execPath,
      expect.arrayContaining(["--input-type=module", "posix"]),
      { ...options, monotonicDeadlineNs: 1_000_000_000n, input: undefined, check: false },
    );
  });

  it.each([0, 42])("charges admission time to the command deadline (route %i)", (status) => {
    useHost("darwin");
    let now = 0;
    vi.spyOn(process.hrtime, "bigint").mockImplementation(() => BigInt(now) * 1_000_000n);
    host.probe.mockImplementationOnce(() => {
      now = 750;
      return { status, stdout: "", stderr: "" };
    });
    host.command.mockReturnValue({ status: 0, stdout: "done", stderr: "" });
    runMacosHostCommand("prlctl", ["exec", "VM", "true"], {
      timeoutMs: 1000,
      input: "guest input",
      check: false,
    });
    expect(host.command.mock.calls[0]?.[2]).toEqual({
      timeoutMs: 250,
      monotonicDeadlineNs: 1_000_000_000n,
      input: "guest input",
      check: false,
    });
    expect(host.command.mock.calls[0]?.[0]).toBe(status === 0 ? process.execPath : "prlctl");
  });

  it.each([0, 42])("never launches after admission exhausts the deadline (route %i)", (status) => {
    useHost("darwin");
    let now = 0;
    vi.spyOn(process.hrtime, "bigint").mockImplementation(() => BigInt(now) * 1_000_000n);
    host.probe.mockImplementationOnce(() => {
      now = 1001;
      return { status, stdout: "", stderr: "" };
    });
    const result = runMacosHostCommand("prlctl", ["exec", "VM", "true"], {
      timeoutMs: 1000,
      check: false,
    });
    expect(result.status).toBe(124);
    expect(result.stderr).toContain("budget");
    expect(host.command).not.toHaveBeenCalled();
  });

  it.each([1, 124, 125])(
    "does not treat a failed admission exit %i as vendor selection",
    (status) => {
      useHost("darwin");
      const result = { status, stdout: "", stderr: "probe failed" };
      host.probe.mockReturnValue(result);
      expect(
        runMacosHostCommand("prlctl", ["exec", "VM", "true"], { timeoutMs: 1000, check: false }),
      ).toBe(result);
      expect(host.command).not.toHaveBeenCalled();
    },
  );

  it("preserves an omitted host deadline", () => {
    useHost("darwin");
    host.command.mockReturnValue({ status: 0, stdout: "", stderr: "" });
    runMacosHostCommand("prlctl", ["exec", "VM", "true"], { check: false });
    expect(host.probe.mock.calls[0]?.[2].timeoutMs).toBeUndefined();
    expect(host.command.mock.calls[0]?.[2].timeoutMs).toBeUndefined();
    expect(host.command.mock.calls[0]?.[1]).not.toContain("--timeout-ms");
  });

  it.each(["ENOENT", "ENOEXEC", "EACCES"])(
    "returns 125 for a direct vendor launch failure %s",
    (code) => {
      useHost("darwin");
      host.probe.mockReturnValue({ status: 42, stdout: "", stderr: "" });
      const error = Object.assign(new Error(`spawn prlctl ${code}`), { code });
      host.command.mockImplementationOnce(() => {
        throw error;
      });
      expect(runMacosHostCommand("prlctl", ["exec", "VM", "true"], { check: false })).toEqual({
        status: 125,
        stdout: "",
        stderr: `[parallels-exec] spawn prlctl ${code}\n[parallels-exec] FAILED (exit 125)\n`,
      });
    },
  );

  it("does not hide unrelated errors from direct vendor execution", () => {
    useHost("darwin");
    host.probe.mockReturnValue({ status: 42, stdout: "", stderr: "" });
    const error = Object.assign(new Error("fixture output limit"), { code: "ENOBUFS" });
    host.command.mockImplementationOnce(() => {
      throw error;
    });
    expect(() => runMacosHostCommand("prlctl", ["exec", "VM", "true"], { check: false })).toThrow(
      error,
    );
  });

  it.each([
    ["macOS", runMacosHostCommand, []],
    ["Windows", runWindowsHostCommand, ["--windows"]],
  ] as const)(
    "preserves %s VM arguments, stdin, and budget without replay",
    (_guest, runCommand, guestArgs) => {
      useHost("darwin");
      const args = ["exec", "Synthetic VM", "--current-user", "/bin/sh -c 'exit 7'"];
      const options = { check: false, input: "guest input\n", timeoutMs: 45_000 };
      const result = { status: 7, stdout: "executed once\n", stderr: "guest error\n" };
      host.command.mockReturnValue(result);

      expect(runCommand("prlctl", args, options)).toBe(result);
      expect(host.command).toHaveBeenCalledExactlyOnceWith(
        process.execPath,
        [
          fileURLToPath(new URL("../../scripts/e2e/parallels/parallels-exec.ts", import.meta.url)),
          "--timeout-ms",
          "45000",
          "--deadline-ns",
          "45000000000",
          ...guestArgs,
          "--",
          ...args,
        ],
        { ...options, monotonicDeadlineNs: 45_000_000_000n },
      );
    },
  );

  it.each([
    ["linux", "arm64", "prlctl", ["exec", "Linux VM", "true"]],
    ["win32", "arm64", "prlctl", ["exec", "Windows host VM", "true"]],
    ["win32", "x64", "prlctl", ["exec", "Windows host VM", "true"]],
    ["darwin", "x64", "prlctl", ["exec", "Intel VM", "true"]],
    ["darwin", "arm64", "prlctl", ["snapshot-switch", "VM", "--id", "snapshot"]],
    ["darwin", "arm64", "git", ["rev-parse", "HEAD"]],
  ] as const)("leaves %s/%s %s %j unchanged", (platform, arch, command, args) => {
    useHost(platform, arch);
    expect(resolveMacosPrlctlInvocation(command, [...args], 1000)).toEqual({
      command,
      args,
    });
  });

  it("propagates a transport timeout without running a second client", () => {
    useHost("darwin");
    const error = new Error("transport timed out after output");
    host.command.mockImplementationOnce(() => {
      throw error;
    });
    expect(() => runMacosHostCommand("prlctl", ["exec", "VM", "true"])).toThrow(error);
    expect(host.command).toHaveBeenCalledTimes(1);
  });

  it.each([
    [10_000, 3],
    [60_000, 5],
  ])("bounds persistent startup failures by %i ms and five attempts", (timeoutMs, attempts) => {
    useHost("darwin");
    let now = 0;
    vi.spyOn(process.hrtime, "bigint").mockImplementation(() => BigInt(now) * 1_000_000n);
    vi.spyOn(Atomics, "wait").mockImplementation((_array, _index, _value, milliseconds) => {
      now += milliseconds ?? 0;
      return "timed-out";
    });
    const failure = {
      status: 255,
      stdout: "",
      stderr: "[parallels-exec] Windows guest exit code 0xc0000142\n",
    };
    host.command.mockImplementation(() => {
      now += 1000;
      return failure;
    });
    expect(
      runWindowsHostCommand(
        "prlctl",
        ["exec", "VM", "powershell.exe", "-EncodedCommand", "fixture"],
        { check: false, timeoutMs },
      ),
    ).toBe(failure);
    expect(host.command).toHaveBeenCalledTimes(attempts);
    expect(now).toBeLessThanOrEqual(timeoutMs);
  });

  it("retries PowerShell initialization with the same stdin and one deadline", () => {
    useHost("darwin");
    let now = 0;
    vi.spyOn(process.hrtime, "bigint").mockImplementation(() => BigInt(now) * 1_000_000n);
    vi.spyOn(Atomics, "wait").mockImplementation((_array, _index, _value, milliseconds) => {
      now += milliseconds ?? 0;
      return "timed-out";
    });
    const failure = {
      status: 255,
      stdout: "",
      stderr: "[parallels-exec] Windows guest exit code 0xc0000142\n",
    };
    host.command.mockImplementationOnce(() => {
      now += 1000;
      return failure;
    });
    const success = { status: 0, stdout: "effect once", stderr: "" };
    host.command.mockReturnValueOnce(success);
    const args = ["exec", "VM", "--current-user", "powershell.exe", "-EncodedCommand", "fixture"];
    const options = { check: false, input: "script bytes\n", timeoutMs: 8000 };
    expect(runWindowsHostCommand("prlctl", args, options)).toBe(success);
    expect(host.command).toHaveBeenCalledTimes(2);
    expect(host.command.mock.calls[0]?.[2]).toEqual({
      ...options,
      monotonicDeadlineNs: 8_000_000_000n,
    });
    expect(host.command.mock.calls[1]?.[2]).toEqual({
      ...options,
      timeoutMs: 4000,
      monotonicDeadlineNs: 8_000_000_000n,
    });
    expect(host.command.mock.calls[1]?.[1]).toContain("4000");
    expect(host.warn).toHaveBeenCalledOnce();
  });

  it.each([
    ["powershell.exe", "-EncodedCommand", 255, ""],
    ["powershell.exe", "-EncodedCommand", 125, "SDK error"],
    [
      "powershell.exe",
      "-EncodedCommand",
      255,
      "[parallels-exec] Windows guest exit code 0xc000013a\n",
    ],
    ["powershell.exe", "-File", 255, "[parallels-exec] Windows guest exit code 0xc0000142\n"],
    ["cmd.exe", "/c", 255, "[parallels-exec] Windows guest exit code 0xc0000142\n"],
  ])("never replays %s %s after exit %i (%s)", (program, flag, status, stderr) => {
    useHost("darwin");
    const result = { status, stdout: "", stderr };
    host.command.mockReturnValue(result);
    expect(
      runWindowsHostCommand("prlctl", ["exec", "VM", program, flag, "fixture"], {
        check: false,
        timeoutMs: 30_000,
      }),
    ).toBe(result);
    expect(host.command).toHaveBeenCalledTimes(1);
  });
});

describe.skipIf(process.platform === "win32")("native SDK boundary without a real VM", () => {
  let directory: string;
  let binary: string;
  beforeAll(() => {
    directory = mkdtempSync(path.join(tmpdir(), "openclaw-parallels-native-"));
    binary = path.join(directory, "fixture");
    const fixture = fileURLToPath(new URL("./parallels-exec.test.cpp", import.meta.url));
    const darwin = process.platform === "darwin";
    const result = spawnSync(
      darwin ? "xcrun" : "c++",
      [
        ...(darwin ? ["clang++"] : []),
        "-std=c++17",
        "-Wall",
        "-Wextra",
        "-Werror",
        fixture,
        "-o",
        binary,
        ...(darwin ? ["-Wl,-export_dynamic"] : ["-Wl,--export-dynamic", "-ldl"]),
      ],
      { encoding: "utf8", timeout: 30_000 },
    );
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
  }, 35_000);
  afterAll(() => {
    if (directory) rmSync(directory, { recursive: true, force: true });
  });

  it("refuses an expired absolute host budget before spawning while preserving relative-only callers", async () => {
    const { run } = await vi.importActual<
      typeof import("../../scripts/e2e/parallels/host-command.ts")
    >("../../scripts/e2e/parallels/host-command.ts");
    const marker = path.join(directory, "host-child-started");
    const args = ["-e", `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'started')`];
    for (const remaining of [-1n, 1_000_000n]) {
      const result = run(process.execPath, args, {
        check: false,
        timeoutMs: 1000,
        monotonicDeadlineNs: process.hrtime.bigint() + remaining,
      });
      expect(result.status).toBe(124);
      expect(existsSync(marker)).toBe(false);
    }
    expect(run(process.execPath, args, { check: false, timeoutMs: 1000 }).status).toBe(0);
    expect(existsSync(marker)).toBe(true);
    if (process.platform === "darwin") {
      const unsupported = path.join(directory, "unsupported-executable");
      writeFileSync(unsupported, "# inert unsupported executable format fixture\n", {
        mode: 0o700,
      });
      expect(() => run(unsupported, [], { check: false, timeoutMs: 1000 })).toThrowError(
        expect.objectContaining({ code: "ENOEXEC" }),
      );
    }
  });

  it("enforces handle ownership, lookup, deadlines, interruption, and cleanup precedence", () => {
    const result = spawnSync(binary, [], {
      encoding: "utf8",
      timeout: 15_000,
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe("native SDK contracts passed\n");
    expect(result.stderr).toBe("");
  });

  it.each(["posix", "windows"])(
    "preserves %s binary stdin, separate output, and guest exit",
    (guest) => {
      const input = Buffer.from([102, 105, 114, 115, 116, 10, 0, 255, 108, 97, 115, 116, 10]);
      const result = spawnSync(binary, [guest], { input, timeout: 10_000 });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(guest === "windows" ? 255 : 7);
      expect(result.stdout).toEqual(input);
      expect(result.stderr.toString()).toBe(
        "guest-stderr\n" +
          (guest === "windows" ? "[parallels-exec] Windows guest exit code 0x00000100\n" : ""),
      );
    },
  );

  it("reports SDK loading failure without falling back to a vendor command", () => {
    const result = spawnSync(
      binary,
      [
        "--native",
        path.join(directory, "missing-sdk"),
        "318",
        String(process.hrtime.bigint() + 10_000_000_000n),
        "posix",
        "exec",
        "VM",
        "true",
      ],
      { encoding: "utf8", timeout: 10_000 },
    );
    expect(result.status).toBe(125);
    expect(result.stderr).toBe(
      "[parallels-exec] SDK unavailable\n[parallels-exec] FAILED (exit 125)\n",
    );
  });

  it("shares Node's absolute monotonic clock across process startup", () => {
    const before = process.hrtime.bigint();
    const result = spawnSync(binary, ["clock"], { encoding: "utf8", timeout: 10_000 });
    const after = process.hrtime.bigint();
    expect(result.status, result.stderr).toBe(0);
    expect(BigInt(result.stdout.trim())).toBeGreaterThanOrEqual(before);
    expect(BigInt(result.stdout.trim())).toBeLessThanOrEqual(after);
    const expired = spawnSync(
      binary,
      [
        "--native",
        path.join(directory, "missing-sdk"),
        "318",
        String(before),
        "posix",
        "exec",
        "VM",
        "true",
      ],
      { encoding: "utf8", timeout: 10_000 },
    );
    expect(expired.status).toBe(125);
    expect(expired.stderr).toBe(
      "[parallels-exec] SDK command budget exhausted\n[parallels-exec] FAILED (exit 125)\n",
    );
  });
  it("runs the actual Node entry with task-owned vendor and SDK children", () => {
    const fixture = fileURLToPath(new URL("./parallels-exec-process.test.mjs", import.meta.url));
    const result = spawnSync(process.execPath, ["--test", fixture], {
      env: { ...process.env, OPENCLAW_PARALLELS_TEST_NATIVE_BINARY: binary },
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(0);
  }, 35_000);
});
