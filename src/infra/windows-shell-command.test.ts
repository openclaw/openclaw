import { describe, expect, it } from "vitest";
import {
  analyzeWindowsShellCommand,
  isWindowsPlatform,
  rebuildWindowsShellCommandFromSource,
} from "./windows-shell-command.js";

describe("isWindowsPlatform", () => {
  it("respects explicit platform overrides", () => {
    expect(isWindowsPlatform("win32")).toBe(true);
    expect(isWindowsPlatform("linux")).toBe(false);
    expect(isWindowsPlatform("darwin")).toBe(false);
    expect(isWindowsPlatform("freebsd")).toBe(false);
  });

  it.each(["win32", "linux"])("defaults to the %s host for absent overrides", (platform) => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, "platform", { value: platform, configurable: true });
    try {
      const expected = platform === "win32";
      expect(isWindowsPlatform()).toBe(expected);
      expect(isWindowsPlatform(undefined)).toBe(expected);
      expect(isWindowsPlatform(null)).toBe(expected);
    } finally {
      Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
    }
  });
});

describe("analyzeWindowsShellCommand", () => {
  it.each([
    [
      'pwsh -NoProfile -File report.ps1 -Command ""',
      ["pwsh", "-NoProfile", "-File", "report.ps1", "-Command", ""],
    ],
    [
      'powershell.exe -STA -File job.ps1 -Command "data"',
      ["powershell.exe", "-STA", "-File", "job.ps1", "-Command", "data"],
    ],
    [
      'pwsh -MTA -File job.ps1 -Command "data"',
      ["pwsh", "-MTA", "-File", "job.ps1", "-Command", "data"],
    ],
    [
      'pwsh -conf value -File job.ps1 -Command "data"',
      ["pwsh", "-conf", "value", "-File", "job.ps1", "-Command", "data"],
    ],
    ['pwsh -NoProfile -Command "echo ok"', ["echo", "ok"]],
  ] as const)("respects the PowerShell command boundary in %s", async (command, expected) => {
    const result = await analyzeWindowsShellCommand({
      command,
      platform: "win32",
      env: { PATH: "" },
    });
    expect(result.segments[0]?.argv).toEqual(expected);
  });

  it("defaults to process.platform when platform is omitted", async () => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    try {
      const result = await analyzeWindowsShellCommand({
        command: "command node",
        env: { PATH: "" },
      });
      expect(result.segments[0]?.resolution?.effectiveArgv).toEqual(["command", "node"]);
    } finally {
      Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
    }
  });

  it.each([
    ['pwsh -c "node a.js" ; echo "b"', ";"],
    ['pwsh -NoLogo ;echo -c "node a.js"', ";"],
    ['pwsh -WorkingDirectory "$(echo x)" -c "node a.js"', "$"],
    ['& pwsh -c "node a.js" ; echo "b"', ";"],
  ])("rejects unsafe tokens outside a PowerShell wrapper payload: %s", async (command, token) => {
    const result = await analyzeWindowsShellCommand({ command, platform: "win32" });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe(`unsupported windows shell token: ${token}`);

    const rebuilt = rebuildWindowsShellCommandFromSource({
      command,
      renderSegment: (raw) => ({ ok: true, rendered: raw }),
    });
    expect(rebuilt.ok).toBe(false);
    expect(rebuilt.reason).toBe(`unsupported windows shell token: ${token}`);
  });

  it("does not unwrap unquoted multi-argument PowerShell -c commands containing quoted tokens", async () => {
    const result = await analyzeWindowsShellCommand({
      command: 'pwsh -c echo a "; echo b"',
      platform: "win32",
    });
    expect(result.ok).toBe(true);
    expect(result.segments[0]?.argv).toEqual(["pwsh", "-c", "echo", "a", "; echo b"]);
  });

  it("still unwraps safe PowerShell wrappers whose quoted payload contains nested metacharacters", async () => {
    const result = await analyzeWindowsShellCommand({
      command: 'pwsh -c "node tool.js ""--filter=a|b"""',
      platform: "win32",
    });
    expect(result.ok).toBe(true);
    expect(result.segments[0]?.argv).toEqual(["node", "tool.js", "--filter=a|b"]);
  });
});
