import { spawnSync } from "node:child_process";
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import {
  createPnpmRunnerSpawnSpec,
  resolvePnpmRunner,
  type PnpmRunnerParams,
} from "../../scripts/pnpm-runner.mts";
import { buildCmdExeCommandLine } from "../../scripts/windows-cmd-helpers.mjs";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const pnpmArgs = ["exec", "vitest", "run"];
const nodeExecPath = "C:\\Program Files\\nodejs\\node.exe";
const comSpec = "C:\\Windows\\System32\\cmd.exe";
function expectRunner(
  params: PnpmRunnerParams,
  command: string,
  args = pnpmArgs,
  windowsVerbatimArguments?: true,
) {
  const expectedArgs = [...args];
  expect(resolvePnpmRunner({ pnpmArgs, ...params })).toEqual({
    shell: false,
    command,
    args: expectedArgs,
    ...(windowsVerbatimArguments ? { windowsVerbatimArguments } : {}),
  });
}
function expectCmdRunner(params: PnpmRunnerParams, line: string, command = comSpec) {
  expectRunner({ platform: "win32", ...params }, command, ["/d", "/s", "/c", line], true);
}

const posixIt = process.platform === "win32" ? it.skip : it;

const tempDirs = useAutoCleanupTempDirTracker(afterAll);
let fixturesRoot: string;

beforeAll(() => {
  fixturesRoot = tempDirs.make("pnpm-runner-");
  const launchers = {
    "js/pnpm.cjs": "console.log('pnpm');\n",
    "shell/pnpm": '#!/bin/sh\nprintf "%s\\n" "$PWD" "$FOO" "$@"\n',
    "parent/pnpm": "#!/usr/bin/env node\n",
    "corepack/corepack": "#!/bin/sh\nexit 0\n",
    "windows/corepack.cmd": "@exit /b 0\r\n",
    "empty-path/cwd/pnpm": "#!/bin/sh\nprintf '%s\n' 'cwd' \"$@\"\nexit 7\n",
    "empty-path/corepack-only/corepack": "#!/bin/sh\nprintf '%s\n' 'corepack' \"$@\"\nexit 9\n",
  };
  for (const [relativePath, source] of Object.entries(launchers)) {
    const file = path.join(fixturesRoot, relativePath);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, source, { mode: 0o755 });
  }
});

afterEach(() => vi.unstubAllEnvs());

it.each(["exe", "cjs"])("executes pnpm.%s through the correct Windows interpreter", (extension) => {
  const npmExecPath =
    extension === "exe"
      ? "C:\\Users\\test\\AppData\\Local\\pnpm\\pnpm.exe"
      : path.join(fixturesRoot, "js/pnpm.cjs");
  expectRunner(
    { npmExecPath, nodeArgs: ["--no-maglev"], nodeExecPath, platform: "win32" },
    extension === "exe" ? npmExecPath : nodeExecPath,
    extension === "exe" ? pnpmArgs : ["--no-maglev", npmExecPath, ...pnpmArgs],
  );
});

posixIt("executes a shell npm_execpath with its own interpreter", () => {
  const cwd = realpathSync(fixturesRoot);
  const env = { FOO: "bar" };
  const spec = createPnpmRunnerSpawnSpec({
    cwd,
    env,
    detached: true,
    npmExecPath: path.join(fixturesRoot, "shell/pnpm"),
    pnpmArgs: ["literal & argument"],
    stdio: "pipe",
  });
  expect(spec.options.detached).toBe(true);
  expect(createPnpmRunnerSpawnSpec({ pnpmArgs }).options.stdio).toBe("inherit");
  const result = spawnSync(spec.command, spec.args, { ...spec.options, encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toBe(`${cwd}\nbar\nliteral & argument\n`);
});

it("wraps an explicit pnpm.cmd path via cmd.exe on Windows", () => {
  expectCmdRunner(
    {
      comSpec,
      npmExecPath: "C:\\Program Files\\pnpm\\pnpm.cmd",
      pnpmArgs: ["exec", "vitest", "run", "-t", "path with spaces"],
    },
    '""C:\\Program Files\\pnpm\\pnpm.cmd" exec vitest run -t "path with spaces""',
  );
});

posixIt("does not resolve parent npm_execpath or PATH for an explicit empty env", () => {
  const tempDir = path.join(fixturesRoot, "parent");
  vi.stubEnv("npm_execpath", path.join(tempDir, "pnpm"));
  vi.stubEnv("PATH", tempDir);
  expectRunner({ env: {}, platform: "linux" }, "pnpm");
});

posixIt("preserves native PATH selection for trailing empty segments", () => {
  const root = path.join(fixturesRoot, "empty-path");
  const cwd = path.join(root, "cwd");
  const env = { PATH: `${path.join(root, "corepack-only")}:` };
  const args = ["run", "build", "literal & argument", ""];
  const expectedOutput = ["cwd", ...args, ""].join("\n");
  const spec = createPnpmRunnerSpawnSpec({
    cwd,
    env,
    npmExecPath: "",
    pnpmArgs: args,
    stdio: "pipe",
  });
  const wrapped = spawnSync(spec.command, spec.args, {
    ...spec.options,
    encoding: "utf8",
    timeout: 5_000,
  });
  expect(wrapped.error).toBeUndefined();
  expect(wrapped).toMatchObject({ status: 7, stdout: expectedOutput, stderr: "" });
});

posixIt("lets the filesystem resolve a symlink before a parent segment on PATH", () => {
  const child = path.join(fixturesRoot, "shell", "child");
  mkdirSync(child);
  symlinkSync(child, path.join(fixturesRoot, "active"));
  for (const [cwd, entry] of [
    [fixturesRoot, "active/.."],
    [fixturesRoot, `${fixturesRoot}/active/..`],
    [path.relative(process.cwd(), fixturesRoot), "active/.."],
  ] as const) {
    const env = { PATH: entry };
    const spec = createPnpmRunnerSpawnSpec({
      cwd,
      env,
      npmExecPath: "",
      pnpmArgs,
      stdio: "pipe",
    });
    const wrapped = spawnSync(spec.command, spec.args, { ...spec.options, encoding: "utf8" });
    expect(wrapped.status).toBe(0);
    expect(wrapped.stdout).toContain("vitest");
    expect(path.isAbsolute(spec.command)).toBe(true);
    expect(spec.command).toContain("/active/../pnpm");
  }
});

posixIt("uses Corepack when pnpm is not directly available on PATH", () => {
  expectRunner(
    {
      npmExecPath: "",
      env: { PATH: path.join(fixturesRoot, "corepack") },
      pnpmArgs: ["exec", "tsdown"],
      platform: "darwin",
    },
    path.join(fixturesRoot, "corepack/corepack"),
    ["pnpm", "exec", "tsdown"],
  );
});

it("ignores ambient ComSpec when defaulting the Windows cmd shim launcher", () => {
  expectCmdRunner(
    {
      env: {
        ComSpec: "C:\\Users\\test\\bin\\cmd.exe",
        PATH: "",
        SystemRoot: "D:\\Windows",
      },
      npmExecPath: "",
    },
    "pnpm.cmd exec vitest run",
    "D:\\Windows\\System32\\cmd.exe",
  );
});

it("uses Corepack on Windows when no pnpm shim is available", () => {
  const tempDir = path.join(fixturesRoot, "windows");
  expectCmdRunner(
    {
      comSpec,
      npmExecPath: "",
      env: { Path: tempDir, PATHEXT: ".CMD;.EXE" },
    },
    buildCmdExeCommandLine(path.join(tempDir, "corepack.cmd"), ["pnpm", ...pnpmArgs]),
  );
});
