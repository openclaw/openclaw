import { ChildProcess } from "node:child_process";
import fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SpawnResult } from "../process/exec-result.js";
import { mockProcessPlatform } from "../test-utils/vitest-spies.js";

const { detect, execFile, readRelease, launch, launchDetached, success } = vi.hoisted(() => {
  const result: SpawnResult = {
    stdout: "",
    stderr: "",
    code: 0,
    signal: null,
    killed: false,
    termination: "exit",
  };
  return {
    success: result,
    launchDetached: vi.fn(),
    detect: vi.fn<typeof import("./detect-binary.js").detectBinary>(async () => false),
    execFile: vi.fn<(file: string, args: readonly string[]) => string>(() => ""),
    readRelease: vi.fn<() => Promise<string>>(),
    launch: vi.fn<typeof import("../process/exec.js").runCommandWithTimeout>(async () => result),
  };
});

const container = vi.hoisted(() => vi.fn(() => false));

// mock-isolation: Model platform opener availability independently of installed host binaries.
vi.mock("./detect-binary.js", () => ({ detectBinary: detect }));

// mock-isolation: Keep WSL expectations independent of a containerized test runner.
vi.mock("./container-environment.js", () => ({ isContainerEnvironment: container }));

vi.mock("node:child_process", async () => {
  const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  return { ...actual, execFileSync: execFile };
});

// mock-isolation: Observe opener commands without launching host applications.
vi.mock("../process/exec.js", () => ({ runCommandWithTimeout: launch }));

vi.mock("node:fs/promises", async () => {
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  return {
    ...actual,
    default: { ...actual, readFile: readRelease },
    readFile: readRelease,
  };
});

vi.mock("../process/spawn-utils.js", async (original) => ({
  ...(await original<typeof import("../process/spawn-utils.js")>()),
  spawnAndWait: launchDetached,
}));

let detectSupport: typeof import("./browser-open.js").detectBrowserOpenSupport;
let openUrl: typeof import("./browser-open.js").openUrl;
let openLocalFile: typeof import("./browser-open.js").openLocalFile;

const url = "https://example.com/";
const openedWith = (...argv: string[]) =>
  expect(launch).toHaveBeenCalledExactlyOnceWith(argv, { timeoutMs: 5_000 });

beforeEach(async () => {
  vi.resetModules();
  launchDetached.mockReset().mockResolvedValue(new ChildProcess());
  ({
    detectBrowserOpenSupport: detectSupport,
    openUrl,
    openLocalFile,
  } = await import("./browser-open.js"));
  vi.stubEnv("VITEST", "");
  vi.stubEnv("NODE_ENV", "development");
  for (const key of [
    "DISPLAY",
    "WAYLAND_DISPLAY",
    "WSL_INTEROP",
    "WSL_DISTRO_NAME",
    "WSLENV",
    "SSH_CLIENT",
    "SSH_CONNECTION",
    "SSH_TTY",
    "REMOTE_CONTAINERS",
    "CODESPACES",
  ]) {
    vi.stubEnv(key, "");
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  container.mockReset().mockReturnValue(false);
  detect.mockReset().mockResolvedValue(false);
  execFile.mockReset().mockReturnValue("");
  readRelease.mockReset().mockResolvedValue("6.8.0-generic");
  launch.mockReset().mockResolvedValue(success);
});

describe("openLocalFile", () => {
  it("reports a selected browser startup failure without trying the unsupported default", async () => {
    mockProcessPlatform("linux");
    launchDetached.mockRejectedValueOnce(new Error("ENOENT"));
    expect(await openLocalFile("/tmp/handoff.html", { browserCommand: ["/missing/firefox"] })).toBe(
      false,
    );
    expect(launch).not.toHaveBeenCalled();
  });
  it.each([
    [
      "darwin",
      ["/usr/bin/open", "-a", "/Applications/Google Chrome.app"],
      "/tmp/handoff.html",
      "file:///tmp/handoff.html",
    ],
    ["linux", ["/usr/bin/firefox"], "/tmp/handoff.html", "file:///tmp/handoff.html"],
    [
      "win32",
      ["C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"],
      "C:\\Temp\\handoff.html",
      "file:///C:/Temp/handoff.html",
    ],
  ] as const)(
    "opens the private handoff in the selected %s browser",
    async (platform, command, file, expected) => {
      mockProcessPlatform(platform);
      await expect(openLocalFile(file, { browserCommand: command })).resolves.toBe(true);
      if (platform === "darwin") {
        openedWith(...command, expected);
      } else {
        expect(launchDetached).toHaveBeenCalledExactlyOnceWith({
          argv: [...command, expected],
          options: { detached: true, stdio: "ignore", windowsHide: false },
        });
        expect(launch).not.toHaveBeenCalled();
      }
    },
  );

  it("passes only the private file:// path to the opener, never a credential URL", async () => {
    mockProcessPlatform("linux");
    vi.stubEnv("DISPLAY", ":0");
    detect.mockResolvedValue(true);

    await expect(openLocalFile("/tmp/openclaw-browser-handoff-X/handoff.html")).resolves.toBe(true);
    const argv = launch.mock.calls[0]![0];
    expect(argv).toEqual(["xdg-open", expect.stringMatching(/^file:\/\//)]);
    expect(argv[1]).not.toContain("bootstrapToken");
  });

  it("opens native Windows handoff paths instead of reading the drive letter as a URL scheme", async () => {
    mockProcessPlatform("win32");

    await expect(openLocalFile("C:\\Temp\\handoff.html")).resolves.toBe(true);
    const argv = launch.mock.calls[0]![0];
    expect(argv.at(-2)).toBe("url.dll,FileProtocolHandler");
    expect(argv.at(-1)).toBe("file:///C:/Temp/handoff.html");
  });

  it("refuses http(s) URLs and non-file inputs", async () => {
    mockProcessPlatform("linux");

    await expect(openLocalFile("http://127.0.0.1:18789/#bootstrapToken=x")).resolves.toBe(false);
    await expect(openLocalFile("file:///tmp/handoff.html")).resolves.toBe(false);
    await expect(openLocalFile("relative/handoff.html")).resolves.toBe(false);
    expect(launch).not.toHaveBeenCalled();
  });
});

describe("browser support and launch", () => {
  it("reports a missing display on native Linux", async () => {
    mockProcessPlatform("linux");
    await expect(detectSupport()).resolves.toEqual({ ok: false });
  });

  it("prefers wslview on WSL and reports no support without an opener", async () => {
    detect.mockImplementation(async (binary) => binary === "wslview");
    mockProcessPlatform("linux");
    vi.stubEnv("WSL_DISTRO_NAME", "Ubuntu");

    await expect(detectSupport()).resolves.toEqual({ ok: true });

    await expect(openUrl(url)).resolves.toBe(true);
    openedWith("wslview", url);

    detect.mockResolvedValue(false);
    await expect(detectSupport({ localFile: true })).resolves.toEqual({ ok: false });
  });

  describe("WSL without wslview", () => {
    const rundll32 = "/mnt/c/Windows/System32/rundll32.exe";
    const handoffFile = "/tmp/openclaw-browser-handoff-X/handoff.html";
    const sharedHandoffUrl =
      "file://wsl.localhost/Ubuntu/tmp/openclaw-browser-handoff-X/handoff.html";

    beforeEach(() => {
      mockProcessPlatform("linux");
      vi.stubEnv("WSL_DISTRO_NAME", "Ubuntu");
      vi.stubEnv("DISPLAY", ":0");
      detect.mockImplementation(async (binary) => binary === rundll32);
      execFile.mockImplementation((file: string, args: readonly string[]) => {
        if (file !== "/bin/wslpath") {
          return "";
        }
        if (args[0] === "-u" && args[1] === "C:\\Windows\\System32\\rundll32.exe") {
          return `${rundll32}\n`;
        }
        if (args[0] === "-w" && args[1] === handoffFile) {
          return "\\\\wsl.localhost\\Ubuntu\\tmp\\openclaw-browser-handoff-X\\handoff.html\n";
        }
        throw new Error("wslpath: unexpected path");
      });
    });

    it.each(["SSH_CONNECTION", "REMOTE_CONTAINERS", "CODESPACES"])(
      "does not open a browser on the Windows host from a remote WSL session (%s)",
      async (key) => {
        vi.stubEnv(key, "1");
        vi.stubEnv("DISPLAY", "localhost:10.0");

        await expect(detectSupport({ localFile: true })).resolves.toEqual({ ok: false });
        await expect(openLocalFile(handoffFile)).resolves.toBe(false);
        expect(launch).not.toHaveBeenCalled();
      },
    );

    it("does not open a browser on the Windows host from a container on WSL", async () => {
      container.mockReturnValue(true);

      await expect(detectSupport({ localFile: true })).resolves.toEqual({ ok: false });
      await expect(openLocalFile(handoffFile)).resolves.toBe(false);
      expect(launch).not.toHaveBeenCalled();
    });

    it("keeps the Windows opener out of the generic URL path", async () => {
      await expect(detectSupport()).resolves.toEqual({ ok: false });
      await expect(openUrl(url)).resolves.toBe(false);
      expect(launch).not.toHaveBeenCalled();
    });

    it("hands the Windows browser the private handoff file through the distro share", async () => {
      await expect(detectSupport({ localFile: true })).resolves.toEqual({ ok: true });
      await expect(openLocalFile(handoffFile)).resolves.toBe("unconfirmed");

      openedWith(rundll32, "url.dll,FileProtocolHandler", sharedHandoffUrl);
      expect(detect).not.toHaveBeenCalledWith("rundll32.exe");
    });

    it.each([
      ["", 2_000],
      ['{"infra.wsl-path-conversion":500}', 500],
      ['{"infra.wsl-path-conversion":45000}', 45_000],
      ['{"infra.wsl-path-conversion":0}', 2_000],
    ])("bounds both path conversions with the operation timeout (%j)", async (env, timeout) => {
      vi.stubEnv("OPENCLAW_TIMEOUTS", env);
      await expect(openLocalFile(handoffFile)).resolves.toBe("unconfirmed");
      for (const flag of ["-u", "-w"]) {
        expect(execFile).toHaveBeenCalledWith(
          "/bin/wslpath",
          [flag, expect.any(String)],
          expect.objectContaining({ timeout }),
        );
      }
    });

    it("keeps an installed Linux opener ahead of WSL interop", async () => {
      detect.mockImplementation(async (binary) => binary === "xdg-open" || binary === rundll32);
      await expect(openLocalFile(handoffFile)).resolves.toBe(true);
      openedWith("xdg-open", `file://${handoffFile}`);
      expect(detect).not.toHaveBeenCalledWith(rundll32);
    });

    it.each([
      ["exits with an error", async () => ({ ...success, code: 3 })],
      [
        "cannot start",
        async () => {
          throw new Error("EACCES");
        },
      ],
    ] as const)("tries the Windows opener when xdg-open %s", async (_case, xdgOpen) => {
      detect.mockImplementation(async (binary) => binary === "xdg-open" || binary === rundll32);
      launch.mockImplementationOnce(xdgOpen);

      await expect(openLocalFile(handoffFile)).resolves.toBe("unconfirmed");
      expect(launch.mock.calls.map(([argv]) => argv)).toEqual([
        ["xdg-open", `file://${handoffFile}`],
        [rundll32, "url.dll,FileProtocolHandler", sharedHandoffUrl],
      ]);
    });

    it("does not open a second page after xdg-open times out", async () => {
      detect.mockImplementation(async (binary) => binary === "xdg-open" || binary === rundll32);
      launch.mockResolvedValueOnce({
        ...success,
        code: null,
        killed: true,
        termination: "timeout",
      });

      await expect(openLocalFile(handoffFile)).resolves.toBe(false);
      openedWith("xdg-open", `file://${handoffFile}`);
    });

    it("stays off the Windows host when xdg-open fails in a remote WSL session", async () => {
      vi.stubEnv("SSH_CONNECTION", "1");
      detect.mockImplementation(async (binary) => binary === "xdg-open" || binary === rundll32);
      launch.mockResolvedValueOnce({ ...success, code: 3 });

      await expect(openLocalFile(handoffFile)).resolves.toBe(false);
      openedWith("xdg-open", `file://${handoffFile}`);
    });

    it("uses WSL interop when xdg-open has no display", async () => {
      vi.stubEnv("DISPLAY", "");
      detect.mockImplementation(async (binary) => binary === "xdg-open" || binary === rundll32);
      await expect(openLocalFile(handoffFile)).resolves.toBe("unconfirmed");
      openedWith(rundll32, "url.dll,FileProtocolHandler", sharedHandoffUrl);
    });

    it("does not launch when wslpath cannot map the handoff file", async () => {
      await expect(openLocalFile("/tmp/other/handoff.html")).resolves.toBe(false);
      expect(launch).not.toHaveBeenCalled();
    });

    it("reports no support when Windows System32 is not mounted", async () => {
      detect.mockResolvedValue(false);
      await expect(detectSupport({ localFile: true })).resolves.toEqual({ ok: false });
    });
  });

  it("prefers the registry-backed Windows system root over process env", async () => {
    vi.spyOn(fs, "accessSync").mockImplementation(() => undefined);
    execFile.mockImplementation((_file: string, args: readonly string[]) =>
      args[3] === "SystemRoot" ? "SystemRoot    REG_SZ    D:\\Windows\r\n" : "",
    );
    mockProcessPlatform("win32");
    vi.stubEnv("SystemRoot", "C:\\PoisonedWindows");

    await expect(openUrl(url)).resolves.toBe(true);

    openedWith("D:\\Windows\\System32\\rundll32.exe", "url.dll,FileProtocolHandler", url);
  });

  it.each([
    ["darwin", "", "open"],
    ["linux", "localhost:10.0", "xdg-open"],
  ] as const)(
    "launches %s browser over SSH with display %s",
    async (platform, display, command) => {
      mockProcessPlatform(platform);
      vi.stubEnv("SSH_CONNECTION", "192.0.2.1 12345 192.0.2.2 22");
      vi.stubEnv("DISPLAY", display);
      detect.mockImplementation(async (binary) => binary === command);

      await expect(openUrl(url)).resolves.toBe(true);
      expect(detect).toHaveBeenCalledWith(command);
      openedWith(command, url);
    },
  );

  it("still refuses browser launch over Linux SSH without a display", async () => {
    mockProcessPlatform("linux");
    vi.stubEnv("SSH_CONNECTION", "192.0.2.1 12345 192.0.2.2 22");

    await expect(detectSupport()).resolves.toEqual({ ok: false });
    await expect(openUrl(url)).resolves.toBe(false);
    expect(launch).not.toHaveBeenCalled();
  });
});
