import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { evaluateExecAllowlist } from "./exec-approvals-allowlist.js";
import {
  analyzeArgvCommand,
  buildEnforcedShellCommand,
  resolvePlannedSegmentArgv,
} from "./exec-approvals-analysis.js";
import {
  makeExecutable,
  makePathEnv,
  makeExecApprovalsTempDir,
} from "./exec-approvals-test-helpers.js";
import { analyzeWindowsShellCommand, windowsEscapeArg } from "./windows-shell-command.js";

const analyzeWindows = async (command: string) =>
  await analyzeWindowsShellCommand({ command, platform: "win32" });
const enforceWindows = (
  command: string,
  segments: Awaited<ReturnType<typeof analyzeWindows>>["segments"] = [],
) => buildEnforcedShellCommand({ command, segments, platform: "win32" });

async function expectWindowsArgv(command: string, argv: string[]) {
  const result = await analyzeWindows(command);
  expect(result.ok).toBe(true);
  expect(result.segments[0]?.argv).toEqual(argv);
}

describe("exec command analysis", () => {
  it("rejects empty argv commands", async () => {
    const result = await analyzeArgvCommand({ argv: ["", "   "] });
    expect(result).toEqual({ ok: false, reason: "empty argv", segments: [] });
  });

  it("keeps shell multiplexer rebuilds as coherent execution argv", async () => {
    if (process.platform === "win32") {
      return;
    }
    const dir = makeExecApprovalsTempDir();
    const busybox = makeExecutable(dir, "busybox");

    const analysis = await analyzeArgvCommand({
      argv: [busybox, "sh", "-lc", "echo hi"],
      cwd: dir,
      env: { PATH: `/bin:/usr/bin${path.delimiter}${process.env.PATH ?? ""}` },
    });

    expect(analysis.ok).toBe(true);
    const segment = analysis.segments[0];
    if (!segment) {
      throw new Error("expected first segment");
    }

    const planned = resolvePlannedSegmentArgv(segment);
    expect(planned).toEqual([
      segment.resolution?.execution.resolvedRealPath ?? segment.resolution?.execution.resolvedPath,
      "-lc",
      "echo hi",
    ]);
    expect(planned?.[0]).not.toBe(busybox);
  });

  it.skipIf(process.platform === "win32")(
    "plans a safe bin linked to a multi-call binary under its link name",
    async () => {
      const dir = makeExecApprovalsTempDir();
      const busybox = makeExecutable(dir, "busybox");
      fs.symlinkSync(busybox, path.join(dir, "tr"));
      const analysis = await analyzeArgvCommand({
        argv: ["tr", "sh", "-c", "id"],
        cwd: dir,
        env: makePathEnv(dir),
      });
      const segment = analysis.segments[0];
      assert(segment, "expected first segment");

      expect(resolvePlannedSegmentArgv(segment, { safeBin: true })).toEqual([
        path.join(dir, "tr"),
        "sh",
        "-c",
        "id",
      ]);
      expect(resolvePlannedSegmentArgv(segment)).toEqual([busybox, "sh", "-c", "id"]);
    },
  );

  it("accepts shell metacharacters inside double-quoted arguments", async () => {
    for (const command of [
      'node add_lifelog.js "2026-03-28" "2026-03-28 (土) - LifeLog" --markdown',
      'node tool.js "--filter=a|b" "--label=x>y" "--name=foo & bar"',
      'node tool.js "--pattern=a^b"',
      'node tool.js "--msg=Hello!"',
    ]) {
      const res = await analyzeWindows(command);
      expect(res.ok).toBe(true);
      expect(res.segments[0]?.argv[0]).toBe("node");
    }
  });

  it.each([
    'node tool.js "--user=%USERNAME%"',
    'node app.js "$env:USERPROFILE"',
    "node app.js ${var}",
    "node app.js $(whoami)",
    'node app.js "$?"',
    'node app.js "$$"',
    "node tool.js '--name=foo & bar'",
    "node tool.js '--filter=a|b'",
    "node tool.js '--msg=Hello!'",
    "node tool.js '--pattern=(x)'",
    "node tool.js '--label=%USERNAME%'",
  ])("rejects unsafe Windows command: %s", async (command) => {
    expect((await analyzeWindows(command)).ok).toBe(false);
  });

  const toolPath = "C:\\Program Files\\Tool\\tool.exe";
  const workingDirectoryCommand =
    'powershell -WorkingDirectory "C:\\Users\\Jane Doe\\proj" -Command "node a.js"';
  it.each([
    ['net use "\\\\host\\C$"', ["net", "use", "\\\\host\\C$"]],
    ["node tool.js 'O''Brien'", ["node", "tool.js", "O'Brien"]],
    ['node tool.js ""', ["node", "tool.js", ""]],
    ["node tool.js ''", ["node", "tool.js", ""]],
    [`"${toolPath}" --version`, [toolPath, "--version"]],
    ['powershell -Command "node a.js ""hello world"""', ["node", "a.js", "hello world"]],
    ["powershell -Command 'node a.js ''hello world'''", ["node", "a.js", "hello world"]],
    [workingDirectoryCommand, ["node", "a.js"]],
    ['pwsh -NoLogo -c "node a.js"', ["node", "a.js"]],
    ["pwsh --command node a.js", ["node", "a.js"]],
  ] satisfies Array<[string, string[]]>)("parses Windows argv: %s", expectWindowsArgv);

  it("builds enforced command for simple Windows command", async () => {
    const dir = makeExecApprovalsTempDir();
    const python3 = makeExecutable(dir, "python3");
    const analysis = await analyzeWindowsShellCommand({
      command: "python3 a.py",
      platform: "win32",
      env: makePathEnv(dir),
    });

    expect(analysis.ok).toBe(true);
    expect(enforceWindows("python3 a.py", analysis.segments)).toMatchObject({
      ok: true,
      command: `& ${python3} a.py`,
    });
  });

  it("rejects Windows commands with unsafe tokens", () => {
    expect(enforceWindows("echo ok & del file")).toEqual({
      ok: false,
      reason: "unsupported windows shell token: &",
    });
  });

  it.each(["bash.exe", "sh.exe"])(
    "preserves empty Windows native arguments for %s",
    async (name) => {
      const dir = makeExecApprovalsTempDir();
      const shell = makeExecutable(dir, name);
      const command = `"${shell}" job.sh "" " " blue ""`;
      const analysis = await analyzeWindowsShellCommand({ command, platform: "win32" });
      expect(analysis.ok).toBe(true);
      const executable = windowsEscapeArg(shell);
      assert(executable.ok);
      expect(enforceWindows(command, analysis.segments)).toEqual({
        ok: true,
        nativeShell: true,
        command: `$PSNativeCommandArgumentPassing='Legacy'; & ${executable.escaped} --% "job.sh" "" " " "blue" ""`,
      });
    },
  );

  it("keeps native Git shell quotes and trailing backslashes literal", async () => {
    const shell = makeExecutable(makeExecApprovalsTempDir(), "bash.exe");
    const argv = [shell, "job.sh", 'say "hi"', "C:\\tail\\", "a&b|c"];
    const analysis = await analyzeArgvCommand({ argv });
    const executable = windowsEscapeArg(shell);
    assert(executable.ok);
    expect(enforceWindows("bash.exe job.sh", analysis.segments)).toEqual({
      ok: true,
      nativeShell: true,
      command: `$PSNativeCommandArgumentPassing='Legacy'; & ${executable.escaped} --% "job.sh" "say \\"hi\\"" "C:\\tail\\\\" "a&b|c"`,
    });
    const unsafe = await analyzeArgvCommand({
      argv: [shell, "job.sh", "%PATH%"],
    });
    expect(enforceWindows("bash.exe job.sh", unsafe.segments).ok).toBe(false);
  });

  it.each([
    ["", '""'],
    ["hello world", '"hello world"'],
    ['say "hi"', '"say ""hi"""'],
    ["a&b|c<d>e;f^g(h)!", '"a&b|c<d>e;f^g(h)!"'],
    ["$5 share$", '"$5 share$"'],
  ])("escapes Windows argument %j", (value, escaped) => {
    expect(windowsEscapeArg(value)).toEqual({ ok: true, escaped });
  });

  it.each([
    "%PATH%",
    "$env:SECRET",
    "$var",
    "${var}",
    "$(whoami)",
    "$?",
    "$$",
    "a`b",
    "a\nb",
    "a\rb",
    "a\r\nb",
    'a"\nb',
  ])("rejects unsafe Windows argument %j in analysis and rendering", async (value) => {
    expect((await analyzeWindows(`node tool.js "${value.replaceAll('"', '""')}"`)).ok).toBe(false);
    expect(windowsEscapeArg(value)).toEqual({ ok: false });
  });

  it("evaluates inline cmd payloads against the inner executable", async () => {
    const dir = makeExecApprovalsTempDir();
    const nodePath = makeExecutable(dir, process.platform === "win32" ? "node" : "node.exe");
    makeExecutable(dir, process.platform === "win32" ? "cmd" : "cmd.exe");
    const env = makePathEnv(dir);
    const analysis = await analyzeArgvCommand({
      argv: ["cmd.exe", "/c", "node.exe", "app.js"],
      cwd: dir,
      env,
    });

    const result = await evaluateExecAllowlist({
      analysis,
      allowlist: [{ pattern: nodePath }],
      safeBins: new Set(),
      cwd: dir,
      env,
      platform: "win32",
    });
    expect(result.allowlistSatisfied).toBe(true);
    expect(result.allowlistMatches.map((entry) => entry.pattern)).toEqual([nodePath]);
  });
});
