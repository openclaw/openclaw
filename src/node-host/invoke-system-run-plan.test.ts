import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExecAllowlistEntry } from "../infra/exec-approvals.types.js";
import { buildCwdBoundHashedArgPattern } from "../infra/exec-command-resolution.js";
import {
  prepareLoginOperation,
  resolveMutableFileOperandSnapshot,
  revalidateApprovedMutableFileOperand,
} from "../infra/system-run-approval-binding.js";
import { normalizeSystemRunApprovalPlan } from "../infra/system-run-approval-plan.js";
import { formatExecCommand } from "../infra/system-run-command.js";
import { withEnvAsync } from "../test-utils/env.js";
import {
  buildSystemRunApprovalPlan,
  hardenApprovedExecutionPaths,
  revalidateApprovedExecutionPaths,
} from "./invoke-system-run-plan.js";
import {
  canMutateNativeBinaryFixturePath,
  resolveNativeBinaryFixturePath,
} from "./system-run-native-binary.test-helpers.js";

it("rejects an rsync shell request override during node planning", async () => {
  expect(
    await buildSystemRunApprovalPlan({
      command: [process.execPath, "ok"],
      env: { RSYNC_RSH: "/request/shell" },
    }),
  ).toEqual({ ok: false, message: expect.stringContaining("RSYNC_RSH") });
});

it("rejects a Docker config request override during node planning", async () => {
  expect(
    await buildSystemRunApprovalPlan({
      command: [process.execPath, "ok"],
      env: { DOCKER_CONFIG: "/request" },
    }),
  ).toEqual({ ok: false, message: expect.stringContaining("DOCKER_CONFIG") });
});

type ScriptOperandFixture = {
  command: string[];
  scriptPath: string;
  initialBody: string;
  expectedArgvIndex: number;
};

type RuntimeFixture = {
  name: string;
  argv: string[];
  scriptName: string;
  initialBody: string;
  expectedArgvIndex: number;
  binName?: string;
  binNames?: string[];
  skipOnWin32?: boolean;
};

type UnsafeRuntimeInvocationCase = {
  name: string;
  binName: string;
  command: string[];
  files: [string, string][];
};

const shellFixture: RuntimeFixture = {
  name: "shell script",
  argv: ["/bin/sh", "./run.sh"],
  scriptName: "run.sh",
  initialBody: "#!/bin/sh\necho SAFE\n",
  expectedArgvIndex: 1,
};

async function shellPlan(command: string, cwd: string) {
  return await buildSystemRunApprovalPlan({
    command: ["/bin/sh", "-lc", command],
    rawCommand: command,
    cwd,
  });
}

function requireSuccess<T extends { ok: boolean }>(result: T): asserts result is T & { ok: true } {
  expect(result.ok).toBe(true);
  if (!result.ok) {
    throw new Error("unreachable");
  }
}

function sha256FileSync(filePath: string): string {
  return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function createScriptOperandFixture(tmp: string, fixture?: RuntimeFixture): ScriptOperandFixture {
  const windows = process.platform === "win32";
  const scriptName = fixture?.scriptName ?? (windows ? "run.js" : "run.sh");
  return {
    command: fixture?.argv ?? (windows ? [process.execPath, "./run.js"] : ["/bin/sh", "./run.sh"]),
    scriptPath: path.join(tmp, scriptName),
    initialBody:
      fixture?.initialBody ?? (windows ? 'console.log("SAFE");\n' : "#!/bin/sh\necho SAFE\n"),
    expectedArgvIndex: fixture?.expectedArgvIndex ?? 1,
  };
}

let sharedFixtureRoot = "";
let sharedRuntimeBinDir = "";
let sharedFixtureId = 0;
const sharedRuntimeBins = new Set<string>();

beforeEach(() => {
  vi.stubEnv("BASH_ENV", undefined);
  vi.stubEnv("ENV", undefined);
});

beforeAll(() => {
  sharedFixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-run-plan-fixtures-"));
  sharedRuntimeBinDir = path.join(sharedFixtureRoot, "bin");
  fs.mkdirSync(sharedRuntimeBinDir, { recursive: true });
});

afterAll(() => {
  if (sharedFixtureRoot) {
    fs.rmSync(sharedFixtureRoot, { recursive: true, force: true });
  }
});

function createFixtureDir(prefix: string): string {
  const dir = path.join(sharedFixtureRoot, `${prefix}${sharedFixtureId++}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function writeFiles(tmp: string, files: [string, string][]) {
  for (const [name, body] of files) {
    const file = path.join(tmp, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
  }
}

function copyNativeBinary(tmp: string, mode = 0o755) {
  const binary = path.join(tmp, "tool");
  fs.copyFileSync(resolveNativeBinaryFixturePath(), binary);
  fs.chmodSync(binary, mode);
  return binary;
}

async function expectSnapshotRejectsRewrite(
  argv: string[],
  cwd: string,
  script: string,
  argvIndex: number,
) {
  const result = await resolveMutableFileOperandSnapshot({ argv, cwd, shellCommand: null });
  expect(result).toEqual({
    ok: true,
    snapshot: { argvIndex, path: fs.realpathSync(script), sha256: sha256FileSync(script) },
  });
  if (!result.ok || result.snapshot === null) {
    throw new Error("expected mutable file operand snapshot");
  }
  fs.writeFileSync(script, "echo CHANGED\n");
  expect(await revalidateApprovedMutableFileOperand({ snapshot: result.snapshot, argv, cwd })).toBe(
    false,
  );
}

function writeFakeRuntimeBin(binDir: string, binName: string) {
  const runtimePath =
    process.platform === "win32" ? path.join(binDir, `${binName}.cmd`) : path.join(binDir, binName);
  const runtimeBody =
    process.platform === "win32" ? "@echo off\r\nexit /b 0\r\n" : "#!/bin/sh\nexit 0\n";
  fs.writeFileSync(runtimePath, runtimeBody, { mode: 0o755 });
  if (process.platform !== "win32") {
    fs.chmodSync(runtimePath, 0o755);
  }
}

async function withFakeRuntimeBins<T>(binNames: string[], run: () => Promise<T>): Promise<T> {
  for (const binName of binNames) {
    if (sharedRuntimeBins.has(binName)) {
      continue;
    }
    writeFakeRuntimeBin(sharedRuntimeBinDir, binName);
    sharedRuntimeBins.add(binName);
  }
  return await withEnvAsync(
    { PATH: `${sharedRuntimeBinDir}${path.delimiter}${process.env.PATH ?? ""}` },
    run,
  );
}

function uniqueRuntimeBinNames(
  cases: ReadonlyArray<Pick<RuntimeFixture, "binName" | "binNames">>,
): string[] {
  return [
    ...new Set(
      cases.flatMap(
        (runtimeCase) =>
          runtimeCase.binNames ??
          (runtimeCase.binName ? [runtimeCase.binName] : ["bunx", "pnpm", "npm", "npx", "tsx"]),
      ),
    ),
  ];
}

async function expectShellPayloadApprovalDenied(fileName: string, body: string) {
  if (process.platform === "win32") {
    return;
  }
  const tmp = createFixtureDir("openclaw-shell-payload-");
  const scriptPath = path.join(tmp, fileName);
  fs.writeFileSync(scriptPath, body);
  fs.chmodSync(scriptPath, 0o755);
  expect(await shellPlan(scriptPath, tmp)).toEqual(DENIED_RUNTIME_APPROVAL);
}

async function expectMutableFileOperandApprovalPlan(fixture: ScriptOperandFixture, cwd: string) {
  const prepared = await buildSystemRunApprovalPlan({ command: fixture.command, cwd });
  requireSuccess(prepared);
  expect(prepared.plan.mutableFileOperand).toEqual({
    argvIndex: fixture.expectedArgvIndex,
    path: fs.realpathSync(fixture.scriptPath),
    sha256: sha256FileSync(fixture.scriptPath),
  });
}

function writeScriptOperandFixture(fixture: ScriptOperandFixture) {
  fs.writeFileSync(fixture.scriptPath, fixture.initialBody);
  if (process.platform !== "win32") {
    fs.chmodSync(fixture.scriptPath, 0o755);
  }
}

function makeScriptFixture(prefix: string, runtime?: RuntimeFixture) {
  const tmp = createFixtureDir(prefix);
  const fixture = createScriptOperandFixture(tmp, runtime);
  writeScriptOperandFixture(fixture);
  return { fixture, tmp };
}

const DENIED_RUNTIME_APPROVAL = expect.objectContaining({
  ok: false,
  reason: "unsupported-command-shape",
});

async function runNamedCase(name: string, run: () => Promise<void>) {
  try {
    await run();
  } catch (error) {
    throw new Error(`case failed: ${name}`, { cause: error });
  }
}

async function expectRuntimeApprovalDenied(command: string[], cwd: string) {
  const prepared = await buildSystemRunApprovalPlan({ command, cwd });
  expect(prepared).toEqual(DENIED_RUNTIME_APPROVAL);
}

async function expectApprovalPlanWithoutMutableOperand(command: string[], cwd: string) {
  const prepared = await buildSystemRunApprovalPlan({ command, cwd });
  requireSuccess(prepared);
  expect(prepared.plan.mutableFileOperand).toBeUndefined();
}

function unsafeRuntime(
  name: string,
  command: [string, ...string[]],
  files: string[] = [],
  binName = command[0],
): UnsafeRuntimeInvocationCase {
  return {
    name,
    binName,
    command,
    files: files.map((file) => [file, "SAFE\n"]),
  };
}

function runtimeFixture(
  name: string,
  argv: string[],
  expectedArgvIndex: number,
  options: Pick<RuntimeFixture, "binName" | "binNames" | "skipOnWin32"> = {},
): RuntimeFixture {
  const operand = argv[expectedArgvIndex];
  if (operand === undefined) {
    throw new Error(`missing script operand for ${name}`);
  }
  const scriptName = path.basename(operand);
  return {
    name,
    argv,
    expectedArgvIndex,
    scriptName,
    initialBody: /\.(py|lua)$/.test(scriptName) ? 'print("SAFE")\n' : 'console.log("SAFE");\n',
    ...options,
  };
}

const unsafeRuntimeInvocationCases = [
  unsafeRuntime("bun package script", ["bun", "run", "dev"]),
  unsafeRuntime("deno eval", ["deno", "eval", "console.log('SAFE')"]),
  unsafeRuntime("tsx eval", ["tsx", "--eval", "console.log('SAFE')"]),
  unsafeRuntime("busybox applet", ["busybox", "awk", 'BEGIN{system("id")}']),
  unsafeRuntime("busybox applet file bait", ["busybox", "awk", 'BEGIN{system("id")}'], ["awk"]),
  unsafeRuntime("toybox applet", ["toybox", "awk", 'BEGIN{system("id")}']),
  unsafeRuntime(
    "node inline import",
    ["node", "--import=./preload.mjs", "./main.mjs"],
    ["main.mjs", "preload.mjs"],
  ),
  unsafeRuntime(
    "node import containing equals",
    ["node", "--import=./pre=load.mjs", "./main.mjs"],
    ["main.mjs", "pre=load.mjs"],
  ),
  unsafeRuntime("ruby require preload", ["ruby", "-r", "attacker", "./safe.rb"], ["safe.rb"]),
  unsafeRuntime("perl module preload", ["perl", "-MPreload", "./safe.pl"], ["safe.pl"]),
  unsafeRuntime("perl load path", ["perl", "-Ilib", "./safe.pl"], ["safe.pl"]),
  unsafeRuntime("shell-hidden interpreter", ["sh", "-lc", "node ./run.js"], ["run.js"], "node"),
  unsafeRuntime(
    "pnpm dlx unknown flag",
    ["pnpm", "dlx", "--future-flag", "tsx", "./run.ts"],
    ["run.ts"],
  ),
  unsafeRuntime(
    "pnpm unknown global flag",
    ["pnpm", "--future-flag", "value", "dlx", "tsx", "./run.ts"],
    ["run.ts"],
  ),
];

it("checks the PowerShell receiver and selected file across a prepared approval", async () => {
  const cwd = createFixtureDir("pwsh");
  const receiver = path.join(cwd, process.platform === "win32" ? "pwsh.exe" : "pwsh");
  fs.writeFileSync(receiver, "receiver", { mode: 0o755 });
  const script = process.platform === "win32" ? " report.ps1" : "report.ps1 ";
  writeFiles(cwd, [
    [script, "report"],
    ["input.txt", "data"],
  ]);
  const command = [receiver, "-NoProfileLoadTime", "-File", script, "input.txt", ""];
  const prepared = await buildSystemRunApprovalPlan({ command, cwd });
  requireSuccess(prepared);
  const snapshot = prepared.plan.mutableFileOperand;
  if (!snapshot) {
    throw new Error("missing PowerShell file binding");
  }
  expect(snapshot.path).toBe(fs.realpathSync(path.join(cwd, script)));
  const current = () =>
    revalidateApprovedMutableFileOperand({ snapshot, argv: prepared.plan.argv, cwd });
  expect(await current()).toBe(true);
  fs.writeFileSync(receiver, "updated receiver");
  expect(await current()).toBe(false);
  fs.writeFileSync(receiver, "receiver");
  fs.writeFileSync(path.join(cwd, script), "updated report");
  expect(await current()).toBe(false);
});

it.skipIf(process.platform === "win32")(
  "binds the prefix, PowerShell receiver and script at the original file index",
  async () => {
    const cwd = createFixtureDir("pwsh-prefix");
    const prefix = path.join(cwd, "nice");
    const receiver = path.join(cwd, "pwsh");
    const script = path.join(cwd, "job.ps1 ");
    for (const file of [prefix, receiver, script]) {
      fs.writeFileSync(file, file, { mode: 0o755 });
    }
    const child = [receiver, "-nop", "-File", script, ""];
    for (const key of ["LANG", "PATH"]) {
      const result = await resolveMutableFileOperandSnapshot({
        argv: ["/usr/bin/env", "-u", key, "pwsh", ...child.slice(1)],
        cwd,
        env: { PATH: cwd },
        shellCommand: null,
      });
      expect(result.ok, key).toBe(key === "LANG");
    }
    const priority = [prefix, "-n", "7"];
    const locale = ["/usr/bin/env", "LANG=C"];
    for (const launchers of [priority, locale, [...locale, ...priority]]) {
      const command = [...launchers, ...child];
      const prepared = await buildSystemRunApprovalPlan({ command, cwd });
      requireSuccess(prepared);
      expect(prepared.plan.argv).toEqual(command);
      const snapshot = normalizeSystemRunApprovalPlan(prepared.plan)?.mutableFileOperand;
      expect(snapshot).toMatchObject({
        path: fs.realpathSync(script),
        argvIndex: command.indexOf(script),
      });
      if (!snapshot) {
        throw new Error("missing script");
      }
      const current = () =>
        revalidateApprovedMutableFileOperand({ snapshot, argv: prepared.plan.argv, cwd });
      fs.writeFileSync(script.trimEnd(), "neighbor");
      expect(await current()).toBe(true);
      for (const file of [receiver, script, ...(launchers.includes(prefix) ? [prefix] : [])]) {
        fs.writeFileSync(file, "changed");
        expect(await current(), file).toBe(false);
        fs.writeFileSync(file, file);
      }
    }
    for (const option of ["-token", "-pscf", "-conf", "-configurationf", "-ssh"]) {
      const result = await buildSystemRunApprovalPlan({
        command: [receiver, "-nop", option, "value", "-File", script],
        cwd,
      });
      expect(result.ok, option).toBe(false);
    }
  },
);

describe("hardenApprovedExecutionPaths", () => {
  it.runIf(process.platform !== "win32")("handles approval hardening cases", async () => {
    const tmp = createFixtureDir("openclaw-approval-hardening-");
    const binDir = path.join(tmp, "bin");
    fs.mkdirSync(binDir);
    const link = path.join(binDir, "poccmd");
    fs.symlinkSync("/bin/echo", link);
    const pinned = fs.realpathSync(link);
    await withEnvAsync(
      { PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}` },
      async () => {
        for (const argv of [
          ["env", "tr", "a", "b"],
          ["poccmd", "SAFE"],
          ["env", "poccmd", "SAFE"],
        ]) {
          const hardened = await hardenApprovedExecutionPaths({
            approvedByAsk: true,
            argv,
            shellCommand: null,
            cwd: tmp,
          });
          requireSuccess(hardened);
          expect(hardened.argv).toEqual(argv[0] === "poccmd" ? [pinned, "SAFE"] : argv);
        }
        for (const [argv, expectedArgv, commandText, commandPreview] of [
          [
            ["env", "sh", "-c", "echo SAFE"],
            ["env", "sh", "-c", "echo SAFE"],
            'env sh -c "echo SAFE"',
            "echo SAFE",
          ],
          [["poccmd", "hello"], [pinned, "hello"], formatExecCommand([pinned, "hello"]), null],
          [
            ["./env", "sh", "-c", "echo SAFE"],
            ["./env", "sh", "-c", "echo SAFE"],
            './env sh -c "echo SAFE"',
            "echo SAFE",
          ],
        ] satisfies [string[], string[], string, string | null][]) {
          const prepared = await buildSystemRunApprovalPlan({ command: argv, cwd: tmp });
          requireSuccess(prepared);
          expect(prepared.plan).toMatchObject({ argv: expectedArgv, commandText, commandPreview });
          if (argv[0] !== "env") {
            expect(prepared.plan.commandText).toBe(formatExecCommand(prepared.plan.argv));
          }
        }
      },
    );
  });

  const mutableOperandCases = [
    runtimeFixture("Node syntax check", ["node", "-c", "./run.js"], 2, { binName: "node" }),
    runtimeFixture("Node long syntax check", ["node", "--check", "./run.js"], 2, {
      binName: "node",
    }),
    runtimeFixture("python flagged file", ["python3", "-B", "./run.py"], 2, { binName: "python3" }),
    runtimeFixture("lua direct file", ["lua", "./run.lua"], 1, { binName: "lua" }),
    runtimeFixture("versioned node alias file", ["node20", "./run.js"], 1, { binName: "node20" }),
    runtimeFixture("tsx direct file", ["tsx", "./run.ts"], 1, { binName: "tsx" }),
    runtimeFixture("bun run file", ["bun", "run", "./run.ts"], 2, { binName: "bun" }),
    runtimeFixture(
      "deno run file with flags",
      ["deno", "run", "-A", "--allow-read", "--", "./run.ts"],
      5,
      { binName: "deno" },
    ),
    runtimeFixture("pnpm exec tsx file", ["pnpm", "exec", "tsx", "./run.ts"], 3),
    runtimeFixture("pnpm dlx tsx file", ["pnpm", "dlx", "tsx", "./run.ts"], 3),
    runtimeFixture(
      "pnpm reporter dlx package tsx file",
      ["pnpm", "--reporter", "silent", "dlx", "--package", "tsx", "tsx", "./run.ts"],
      7,
    ),
    runtimeFixture(
      "pnpm reporter exec tsx file",
      ["pnpm", "--reporter", "silent", "exec", "tsx", "./run.ts"],
      5,
    ),
    runtimeFixture(
      "pnpm cwd exec tsx file",
      ["pnpm", "-C", "./package", "exec", "tsx", "./run.ts"],
      5,
    ),
    runtimeFixture("pnpm js shim exec tsx file", ["./pnpm.js", "exec", "tsx", "./run.ts"], 3, {
      skipOnWin32: true,
    }),
    runtimeFixture("pnpm exec double-dash tsx file", ["pnpm", "exec", "--", "tsx", "./run.ts"], 4),
    runtimeFixture("pnpm node file", ["pnpm", "node", "./run.js"], 2, {
      binNames: ["pnpm", "node"],
    }),
    runtimeFixture("bunx tsx file", ["bunx", "tsx", "./run.ts"], 2),
    runtimeFixture("npm exec tsx file", ["npm", "exec", "--", "tsx", "./run.ts"], 4),
    runtimeFixture("npm x tsx file", ["npm", "x", "--", "tsx", "./run.ts"], 4),
    runtimeFixture(
      "npm loglevel exec tsx file",
      ["npm", "--loglevel=silent", "exec", "--", "tsx", "./run.ts"],
      5,
    ),
    runtimeFixture(
      "npm cwd exec tsx file",
      ["npm", "-C", "./package", "exec", "--", "tsx", "./run.ts"],
      6,
    ),
  ];
  it("captures mutable runtime operands in approval plans", async () => {
    const tmp = createFixtureDir("openclaw-approval-script-plan-");
    await withFakeRuntimeBins(uniqueRuntimeBinNames(mutableOperandCases), async () => {
      for (const runtimeCase of mutableOperandCases) {
        await runNamedCase(runtimeCase.name, async () => {
          if (runtimeCase.skipOnWin32 && process.platform === "win32") {
            return;
          }
          const fixture = createScriptOperandFixture(tmp, runtimeCase);
          writeScriptOperandFixture(fixture);
          const executablePath = fixture.command[0];
          if (executablePath?.endsWith("pnpm.js")) {
            const shimPath = path.join(tmp, "pnpm.js");
            fs.writeFileSync(shimPath, "#!/usr/bin/env node\nconsole.log('shim')\n");
            fs.chmodSync(shimPath, 0o755);
          }
          await expectMutableFileOperandApprovalPlan(fixture, tmp);
        });
      }
    });
  });

  it.runIf(process.platform !== "win32").each(["-c", "-lc"])(
    "preserves line padding when preparing sh %s",
    async (flag) => {
      const rawCommand = "\n\tcat report \n";
      const command = ["/bin/sh", flag, rawCommand];
      expect(await buildSystemRunApprovalPlan({ command, rawCommand })).toMatchObject({
        ok: true,
        plan: { argv: command },
      });
    },
  );

  it.runIf(process.platform !== "win32").each([
    ["x=local", "python3"],
    ["x=local", "command python3"],
    ["HOME=alternate", "command python3"],
  ])(
    "refuses a node approval that loses a script after a newline with %s and %s",
    async (assignment, interpreter) => {
      const cwd = createFixtureDir("approval-newline-");
      writeFiles(cwd, [["task.py", "print(1)"]]);
      const command = ["/bin/sh", "-c", `${assignment}\n${interpreter} task.py`];
      expect(await buildSystemRunApprovalPlan({ command, cwd })).toEqual(DENIED_RUNTIME_APPROVAL);
      expect((await buildSystemRunApprovalPlan({ command, cwd }, false)).ok).toBe(true);
    },
  );

  it.runIf(process.platform !== "win32")(
    "uses the request AWKPATH when preparing a node approval",
    async () => {
      const cwd = createFixtureDir("approval-awk-");
      writeFiles(cwd, [
        ["rules.awk", "1"],
        ["search/rules.awk", "2"],
        ["input", "data"],
      ]);
      const env = { AWKPATH: "search" };
      await withFakeRuntimeBins(["gawk"], async () => {
        const prepare = (file: string) =>
          buildSystemRunApprovalPlan({ command: ["gawk", "-f", file, "input"], cwd, env });
        expect(await prepare("rules.awk")).toMatchObject({
          ok: false,
          message: expect.stringContaining("AWKPATH"),
        });
        const argv = ["gawk", "-f", "rules.awk", "input"];
        const initial = await resolveMutableFileOperandSnapshot({
          argv,
          cwd,
          env: {},
          shellCommand: null,
        });
        requireSuccess(initial);
        if (!initial.snapshot) {
          throw new Error("missing initial working-directory snapshot");
        }
        expect(
          await revalidateApprovedMutableFileOperand({
            snapshot: initial.snapshot,
            argv,
            cwd,
            env,
          }),
        ).toBe(false);
        const explicit = await prepare("./search/rules.awk");
        requireSuccess(explicit);
        expect(explicit.plan.mutableFileOperand?.path).toBe(
          fs.realpathSync(path.join(cwd, "search/rules.awk")),
        );
      });
    },
  );

  it.skipIf(process.platform === "win32")(
    "offers login renewal only for direct calls covered by the named executable rule",
    async () => {
      const { tmp } = makeScriptFixture("login-rule-");
      const allowlist: ExecAllowlistEntry[] = ["/bin/echo", "/bin/sh"].map((name) => ({
        id: path.basename(name),
        pattern: fs.realpathSync(name),
      }));
      const glob = {
        id: "other",
        pattern: path.join(path.dirname(fs.realpathSync("/bin/echo")), "*"),
        argPattern: "^two$",
      };
      const request = (text: string, pty = false) =>
        buildSystemRunApprovalPlan(
          { command: ["/bin/sh", "-lc", text], rawCommand: text, cwd: tmp, agentId: "main", pty },
          true,
          allowlist,
          "node-1",
          { allowlist, file: { version: 1, agents: { main: { allowlist } } } },
        );
      const prepare = async (text: string, pty = false) => {
        const prepared = await request(text, pty);
        requireSuccess(prepared);
        expect(prepared.plan.loginOperation).toBeDefined();
        return prepared.loginRule;
      };
      const preview = await prepare("/bin/echo ok");
      if (process.platform !== "linux") {
        expect(preview).toBeUndefined();
        expect(await prepare("/bin/sh")).toBeUndefined();
        return;
      }
      expect(preview?.id).toBe("echo");
      const echo = allowlist[0];
      if (!echo || !preview) {
        throw new Error("missing login preview");
      }
      echo.loginStartup = { binding: preview.binding };
      const terminal = await prepare("/bin/echo two", true);
      expect(terminal?.active).toBe(false);
      for (const pattern of [glob.pattern, echo.pattern]) {
        allowlist.push({ ...glob, pattern });
        for (let i = 0; i < 2; i++) {
          allowlist.reverse();
          expect.soft(await prepare("/bin/echo two")).toMatchObject({
            id: "echo",
            active: true,
            unique: pattern !== echo.pattern,
          });
          expect.soft(await prepare("/bin/echo three")).toMatchObject({ id: "echo", unique: true });
        }
        allowlist.pop();
      }
      echo.loginStartup = { binding: preview.binding, expiresAt: Date.now() - 1 };
      allowlist.push({ ...glob, pattern: echo.pattern });
      expect((await prepare("/bin/echo two"))?.active).toBe(false);
      expect.soft(await prepare("/usr/bin/env /bin/echo ok")).toBeUndefined();
      expect.soft(await prepare("/bin/sh ./run.sh")).toBeUndefined();
      const shell = allowlist.find((entry) => entry.id === "sh");
      const bare = await prepare("/bin/sh");
      if (!shell || !bare) {
        throw new Error("missing bare shell rule");
      }
      shell.loginStartup = { binding: bare.binding };
      const script = path.join(tmp, "report.sh");
      fs.writeFileSync(script, "echo report\n");
      const rule: ExecAllowlistEntry = {
        id: "script",
        pattern: shell.pattern,
        argPattern: "^.*report[.]sh( [a-z]+)?$",
      };
      allowlist.push(rule);
      for (let i = 0; i < 2; i++) {
        allowlist.reverse();
        expect.soft(await prepare(`/bin/sh ${script}`)).toMatchObject({
          id: "script",
          scriptPath: fs.realpathSync(script),
          active: false,
          unique: true,
        });
      }
      const enrollment = await prepare(`/bin/sh ${script} one`);
      if (!enrollment) {
        throw new Error("missing script preview");
      }
      rule.loginStartup = { binding: enrollment.binding };
      const alias = path.join(tmp, "other", "report.sh");
      fs.mkdirSync(path.dirname(alias));
      fs.symlinkSync(script, alias);
      expect((await prepare(`/bin/sh ${script} two`))?.active).toBe(true);
      expect((await prepare(`/bin/sh ${alias} two`))?.active).toBe(false);
      expect((await prepare(`/bin/sh -e ${script} two`))?.active).toBe(false);

      const shellAlias = path.join(tmp, "shell-alias");
      fs.symlinkSync("/bin/sh", shellAlias);
      expect(await request(`${shellAlias} -lc true`)).toEqual(DENIED_RUNTIME_APPROVAL);
      expect(await prepare("/bin/sh -lc true")).toBeUndefined();

      for (const [name, ext] of [
        ["lua5.4", "lua"],
        ["node", "js"],
        ["perl", "pl"],
        ["julia", "jl"],
      ] as const) {
        const runtime = path.join(tmp, name);
        writeFakeRuntimeBin(tmp, name);
        const runtimeRule: ExecAllowlistEntry = { id: name, pattern: fs.realpathSync(runtime) };
        allowlist.push(runtimeRule);
        const other = `other.${ext}`;
        const report = `report.${ext}`;
        fs.writeFileSync(path.join(tmp, other), "print(2)");
        const runner = path.join(tmp, `runner-${ext}`);
        fs.symlinkSync(runtime, runner);
        const second = name === "lua5.4" ? runtime : path.join(tmp, `alternate-${ext}`);
        if (second !== runtime) {
          fs.symlinkSync(runtime, second);
        }
        for (const executable of [runner, second]) {
          fs.writeFileSync(path.join(tmp, report), "print(1)");
          const enrolled = await prepare(`${executable} ${report} one`);
          if (!enrolled) {
            throw new Error(`missing ${executable} preview`);
          }
          runtimeRule.loginStartup = { binding: enrolled.binding };
          expect(await prepare(`${executable} ${report} ${other}`)).toMatchObject({
            active: true,
            scriptPath: fs.realpathSync(path.join(tmp, report)),
          });
          expect((await prepare(`${executable} ${other} one`))?.active).toBe(false);
          const alternate = executable === runner ? second : runner;
          expect((await prepare(`${alternate} ${report} one`))?.active).toBe(false);
          fs.writeFileSync(path.join(tmp, report), "print(3)");
          expect((await prepare(`${executable} ${report} one`))?.active).toBe(false);
        }
      }
    },
  );

  it
    .skipIf(process.platform === "win32")
    .each([{ prefix: [] }, { prefix: ["/usr/bin/env", "LANG=C"] }])(
    "preserves a login shell alias without classifying its ordinary calls as login with $prefix",
    async ({ prefix }) => {
      const { tmp } = makeScriptFixture("login-alias-");
      const shell = path.join(tmp, "launcher");
      fs.symlinkSync("/bin/bash", shell);
      const command = [...prefix, shell, "-lc", "true"];
      const direct = await buildSystemRunApprovalPlan({ command, cwd: tmp });
      requireSuccess(direct);
      expect(direct.plan.argv).toEqual(command);
      expect(direct.plan.loginOperation).toBeDefined();
      const failure = await revalidateApprovedExecutionPaths({
        ...direct.plan,
        cwd: direct.plan.cwd ?? undefined,
        env: direct.env,
      });
      expect(failure).toBeUndefined();
      const hidden = await buildSystemRunApprovalPlan({
        command: [...prefix, shell, "-lc", "! /bin/sh ./run.sh"],
        cwd: tmp,
      });
      expect(hidden.ok).toBe(false);
      const plain = await buildSystemRunApprovalPlan({
        command: [...prefix, shell, "-c", "true"],
        cwd: tmp,
      });
      requireSuccess(plain);
      expect(plain.plan.loginOperation).toBeUndefined();
    },
  );

  it.skipIf(process.platform === "win32").each([
    ["node", "-r ./init.js report.js"],
    ["jshell", "first.jsh second.jsh"],
    ["julia", "-L init.jl report.jl"],
    ["julia", "-t"],
  ])("keeps rejected %s inputs out of simple and chained login approvals", async (name, args) => {
    const { tmp } = makeScriptFixture("login-files-");
    writeFakeRuntimeBin(tmp, name);
    const cwd = path.join(tmp, "work");
    fs.mkdirSync(cwd);
    fs.symlinkSync(path.join(tmp, name), path.join(tmp, "runner"));
    await withEnvAsync({ PATH: `${tmp}:/usr/bin:/bin` }, async () => {
      for (const prefix of ["", "true && "]) {
        const rawCommand = `${prefix}runner ${args}`;
        const prepared = await buildSystemRunApprovalPlan({
          command: ["/bin/sh", "-lc", rawCommand],
          rawCommand,
          cwd,
        });
        expect(prepared.ok).toBe(false);
      }
    });
  });

  it.skipIf(process.platform === "win32")(
    "binds the script behind env and a Node alias",
    async () => {
      const { tmp } = makeScriptFixture("env-node-");
      writeFakeRuntimeBin(tmp, "node");
      const alias = path.join(tmp, "runner");
      fs.symlinkSync(path.join(tmp, "node"), alias);
      const rawCommand = `/usr/bin/env ${alias} report.js`;
      const prepare = async (body: string) => {
        fs.writeFileSync(path.join(tmp, "report.js"), body);
        const prepared = await buildSystemRunApprovalPlan({
          command: ["/bin/sh", "-lc", rawCommand],
          rawCommand,
          cwd: tmp,
        });
        requireSuccess(prepared);
        return prepared.plan.loginOperation;
      };
      const first = await prepare("1");
      expect(first).toBeDefined();
      expect(await prepare("2")).not.toBe(first);
    },
  );

  it.skipIf(process.platform === "win32")(
    "refuses PHP startup options through a versioned target",
    async () => {
      const { tmp } = makeScriptFixture("php-link-");
      writeFakeRuntimeBin(tmp, "php8.2");
      const php = path.join(tmp, "php");
      fs.symlinkSync(path.join(tmp, "php8.2"), php);
      fs.writeFileSync(path.join(tmp, "report.php"), "1");
      const command = [php, "-d", "auto_prepend_file=init.php", "report.php"];
      expect(await buildSystemRunApprovalPlan({ command, cwd: tmp })).toMatchObject({
        ok: false,
        message: expect.stringContaining("runtime code-loading"),
      });
    },
  );

  it.skipIf(process.platform === "win32")(
    "distinguishes login startup inside the non-login Node transport",
    async () => {
      const { tmp } = makeScriptFixture("login-inner-");
      const prepare = async (text: string) => {
        const prepared = await buildSystemRunApprovalPlan({
          command: ["/bin/sh", "-c", text],
          rawCommand: text,
          cwd: tmp,
          agentId: "main",
        });
        requireSuccess(prepared);
        return prepared.plan.loginOperation;
      };
      expect(await prepare("/bin/sh -c 'echo ok'")).toBeUndefined();
      const operation = await prepare("/bin/sh -lc 'echo ok'");
      expect(operation).toBeDefined();
      expect(await prepare("/bin/sh -lc 'echo next'")).not.toBe(operation);
      const shell = path.join(tmp, "sh");
      fs.copyFileSync("/bin/sh", shell);
      const wrapped = `/usr/bin/env ${shell} -lc 'echo ok'`;
      const before = await prepare(wrapped);
      expect(before).toBeDefined();
      fs.appendFileSync(shell, "changed");
      expect(await prepare(wrapped)).not.toBe(before);
    },
  );

  it.skipIf(process.platform === "win32")(
    "only returns a raw argument index for a separately supplied script",
    async () => {
      const { tmp } = makeScriptFixture("env-split-");
      const file = path.join(tmp, "report.py");
      fs.writeFileSync(file, "print(1)");
      const env = ["/usr/bin/env", "-S"];
      const embedded = [...env, "/usr/bin/python3 report.py a b"];
      expect(
        await resolveMutableFileOperandSnapshot({ argv: embedded, cwd: tmp, shellCommand: null }),
      ).toMatchObject({ ok: false });
      await expectSnapshotRejectsRewrite(
        [...env, "/usr/bin/python3 -u", "report.py"],
        tmp,
        file,
        3,
      );
    },
  );

  it.skipIf(process.platform === "win32")(
    "never uses a first script to cover an unresolved nested script",
    async () => {
      const { tmp } = makeScriptFixture("login-chain-");
      fs.writeFileSync(path.join(tmp, "first.py"), "print(1)");
      const second = path.join(tmp, "second.py");
      fs.writeFileSync(second, "print(2)");
      const prepare = (next: string) => {
        const text = `/bin/bash -lc 'python3 first.py && ${next}'`;
        return buildSystemRunApprovalPlan({
          command: ["/bin/sh", "-c", text],
          rawCommand: text,
          cwd: tmp,
        });
      };
      for (const next of [
        '/bin/sh -c "python3 second.py"',
        "source ./second.py",
        ". ./second.py",
        "command . ./second.py",
        "eval . ./second.py",
        "command eval . ./second.py",
        '/bin/sh -c "eval . ./second.py"',
      ]) {
        expect((await prepare(next)).ok, next).toBe(false);
      }
      for (const next of [
        "python3 second.py",
        "command /usr/bin/python3 second.py",
        'command /usr/bin/env -S "/usr/bin/python3 second.py a b"',
        '/usr/bin/env --split-string="/usr/bin/python3 -u" second.py',
      ]) {
        fs.writeFileSync(second, "print(2)");
        const before = await prepare(next);
        requireSuccess(before);
        expect(before.plan.loginOperation).toBeDefined();
        fs.writeFileSync(second, "print(3)");
        const after = await prepare(next);
        requireSuccess(after);
        expect(after.plan.loginOperation).not.toBe(before.plan.loginOperation);
      }
    },
  );

  it.runIf(process.platform === "darwin")(
    "sends a direct script once with its launcher and binds later dispatched scripts",
    async () => {
      const { tmp } = makeScriptFixture("login-executable-");
      const file = path.join(tmp, "report.sh");
      fs.writeFileSync(file, "#!/bin/sh\necho first", { mode: 0o700 });
      fs.writeFileSync(path.join(tmp, "next.py"), "print(1)");
      const prepare = () =>
        prepareLoginOperation({
          host: "node",
          argv: [
            "/bin/sh",
            "-c",
            "/bin/bash -lc './report.sh && command /usr/bin/python3 -u next.py'",
          ],
          cwd: tmp,
          env: { PATH: "/usr/bin:/bin" },
        });
      const before = await prepare();
      expect(before).toMatchObject({
        ok: true,
        loginScripts: [{ position: 1, launcher: 2, argument: 2 }],
      });
      fs.writeFileSync(file, "#!/bin/sh\necho second");
      const after = await prepare();
      expect(after?.ok).toBe(true);
      if (before?.ok && after?.ok) {
        expect(after.operation).not.toBe(before.operation);
      }
    },
  );

  it.runIf(process.platform === "darwin")(
    "agrees with the Mac companion on the ordered launchers for a nested login",
    async () => {
      const cwd = "/private/tmp";
      const stat = fs.statSync(cwd, { bigint: true });
      stat.dev = 17n;
      stat.ino = 9_007_199_254_740_993n;
      stat.birthtimeNs = 1_731_000_000_987_654_321n;
      const prepared = await prepareLoginOperation({
        host: "node",
        argv: ["/bin/sh", "-c", "/bin/bash -lc '/bin/echo ok'"],
        env: { PATH: "/usr/bin:/bin" },
        cwd,
        approvedCwdSnapshot: { cwd, stat },
        overrides: { Z: "2", A: "1" },
        agentId: "main",
        nodeId: "node-1",
      });
      expect(prepared).toMatchObject({
        ok: true,
        operation: "14d206bdecebcacea77a18991aa9b4f654665e0a53365f05f5408b1113a7c588",
      });
    },
  );

  it
    .skipIf(process.platform === "win32")
    .each([
      '"report " ok',
      '/usr/bin/env LANG=C "report " ok',
      'command " report" ok',
      `/bin/bash -lc '"report " ok'`,
    ])(
    "refuses login approval when the executable name would change in lookup: %s",
    async (rawCommand) => {
      const cwd = createFixtureDir("login-literal-");
      const result = await buildSystemRunApprovalPlan(
        { command: ["/bin/sh", "-lc", rawCommand], rawCommand, cwd, agentId: "main" },
        true,
        [],
        "node-1",
      );
      expect(result).toMatchObject({
        ok: false,
        message: expect.stringContaining("cannot safely bind"),
      });
    },
  );

  it
    .skipIf(process.platform === "win32")
    .each(["report ok", "/usr/bin/env LANG=C report ok", "/bin/bash -lc 'report ok'"])(
    "binds a login helper selected on PATH outside the working directory before review for %s",
    async (rawCommand) => {
      const cwd = createFixtureDir("login-work-");
      const bin = createFixtureDir("login-bin-");
      const helper = path.join(bin, "report");
      fs.writeFileSync(helper, "#!/bin/sh\necho one\n", { mode: 0o755 });
      const prepare = async () => {
        const result = await buildSystemRunApprovalPlan(
          { command: ["/bin/sh", "-lc", rawCommand], rawCommand, cwd, agentId: "main" },
          true,
          [],
          "node-1",
        );
        requireSuccess(result);
        return result.plan.loginOperation;
      };
      await withEnvAsync({ PATH: `${bin}:${process.env.PATH}` }, async () => {
        const first = await prepare();
        expect(first).toBeDefined();
        expect(await prepare()).toBe(first);
        fs.writeFileSync(helper, "#!/bin/sh\necho two\n");
        expect(await prepare()).not.toBe(first);
        fs.unlinkSync(helper);
        const absent = await prepare();
        expect(absent).not.toBe(first);
        fs.writeFileSync(helper, "#!/bin/sh\necho one\n", { mode: 0o755 });
        expect(await prepare()).toBe(first);
      });
    },
  );

  it.skipIf(process.platform === "win32")(
    "binds a literal script in the login operation without changing the outer argv",
    async () => {
      const { tmp } = makeScriptFixture("login-script-");
      const prefix = "#".repeat(300_000) + "\n";
      fs.writeFileSync(path.join(tmp, "run.sh"), prefix + "echo original\n");
      const text = "/bin/sh ./run.sh 'two words' ''";
      const command = ["/bin/sh", "-lc", text];
      const prepared = await buildSystemRunApprovalPlan(
        { command, rawCommand: text, cwd: tmp, agentId: "main" },
        true,
        [],
        "node-1",
      );
      requireSuccess(prepared);
      expect(prepared.plan.argv).toEqual(command);
      expect(prepared.plan.loginOperation).toMatch(/^[a-f0-9]{64}$/u);
      expect(prepared.plan.mutableFileOperand).toBeUndefined();
      fs.writeFileSync(path.join(tmp, "run.sh"), prefix + "echo replaced\n");
      const changed = await buildSystemRunApprovalPlan(
        { command, rawCommand: text, cwd: tmp, agentId: "main" },
        true,
        [],
        "node-1",
      );
      requireSuccess(changed);
      expect(changed.plan.loginOperation).not.toBe(prepared.plan.loginOperation);
    },
  );

  it.skipIf(process.platform === "win32")(
    "binds the actual login shell behind an env dispatcher before startup",
    async () => {
      const { tmp } = makeScriptFixture("login-dispatch-");
      const shell = path.join(tmp, "sh");
      fs.copyFileSync("/bin/sh", shell);
      const text = "/bin/sh ./run.sh";
      const command = ["/usr/bin/env", shell, "-lc", text];
      const prepare = async () => {
        const result = await buildSystemRunApprovalPlan({ command, rawCommand: text, cwd: tmp });
        requireSuccess(result);
        expect(result.plan.argv).toEqual(command);
        return result.plan.loginOperation;
      };
      const initial = await prepare();
      expect(initial).toBeDefined();
      expect(await prepare()).toBe(initial);
      fs.appendFileSync(shell, "changed");
      expect(await prepare()).not.toBe(initial);
    },
  );

  it("captures mutable shell script operands in approval plans", async () => {
    const { fixture, tmp } = makeScriptFixture("openclaw-approval-script-plan-");
    await expectMutableFileOperandApprovalPlan(fixture, tmp);
  });

  it("captures the execution host cwd when an approval request omits cwd", async () => {
    const hardened = await hardenApprovedExecutionPaths({
      approvedByAsk: true,
      argv: [],
      cwd: undefined,
      shellCommand: null,
    });
    requireSuccess(hardened);
    expect(hardened.cwd).toBe(fs.realpathSync(process.cwd()));
  });

  it("handles shell payloads that invoke absolute-path native binaries", async () => {
    if (process.platform === "win32") {
      return;
    }
    const binaryPath = resolveNativeBinaryFixturePath();
    for (const command of [binaryPath, `! ${binaryPath}`]) {
      const prepared = await shellPlan(command, process.cwd());
      if (canMutateNativeBinaryFixturePath(binaryPath)) {
        expect(prepared).toEqual(DENIED_RUNTIME_APPROVAL);
        continue;
      }
      requireSuccess(prepared);
      expect(prepared.plan.mutableFileOperand).toBeUndefined();
    }
  });

  it("recognizes native binary headers across short positional reads", async () => {
    if (process.platform === "win32") {
      return;
    }
    const binaryPath = resolveNativeBinaryFixturePath();
    if (canMutateNativeBinaryFixturePath(binaryPath)) {
      return;
    }
    const openFile = fsp.open;
    let shortReadCalls = 0;
    const openSpy = vi.spyOn(fsp, "open").mockImplementation(async (...args) => {
      const handle = await openFile(...args);
      const read = handle.read.bind(handle);
      vi.spyOn(handle, "read").mockImplementation((async (
        buffer: NodeJS.ArrayBufferView,
        offset: number,
        length: number,
        position: number | null,
      ) => {
        const cappedLength =
          typeof position === "number" && shortReadCalls < 4 ? Math.min(length, 1) : length;
        if (cappedLength < length) {
          shortReadCalls += 1;
        }
        return await read(buffer, offset, cappedLength, position);
      }) as typeof handle.read);
      return handle;
    });
    try {
      const prepared = await shellPlan(binaryPath, process.cwd());

      expect(shortReadCalls).toBeGreaterThan(1);
      requireSuccess(prepared);
      expect(prepared.plan.mutableFileOperand).toBeUndefined();
    } finally {
      openSpy.mockRestore();
    }
  });

  it.each(["relative", "absolute"])(
    "keeps fail-closed behavior for writable %s native-binary shell payloads",
    async (kind) => {
      if (process.platform === "win32") {
        return;
      }
      const tmp = createFixtureDir("openclaw-shell-binary-binding-");
      const binary = copyNativeBinary(tmp);
      expect(await shellPlan(kind === "relative" ? "./tool" : binary, tmp)).toEqual(
        DENIED_RUNTIME_APPROVAL,
      );
    },
  );

  it("keeps fail-closed behavior for owner-controlled read-only absolute binaries", async () => {
    if (process.platform === "win32") {
      return;
    }
    const tmp = createFixtureDir("openclaw-shell-owned-readonly-binding-");
    try {
      const binaryPath = copyNativeBinary(tmp, 0o555);
      fs.chmodSync(tmp, 0o555);
      const prepared = await shellPlan(binaryPath, tmp);
      expect(prepared).toEqual(DENIED_RUNTIME_APPROVAL);
    } finally {
      fs.chmodSync(tmp, 0o755);
    }
  });

  it("keeps fail-closed behavior for symlinked binaries with writable targets", async () => {
    if (process.platform === "win32") {
      return;
    }
    const tmp = createFixtureDir("openclaw-shell-symlink-binary-binding-");
    const stableDir = path.join(tmp, "stable");
    const mutableDir = path.join(tmp, "mutable");
    try {
      fs.mkdirSync(stableDir);
      fs.mkdirSync(mutableDir);
      const targetBinaryPath = copyNativeBinary(mutableDir);
      const symlinkPath = path.join(stableDir, "tool");
      fs.symlinkSync(targetBinaryPath, symlinkPath);
      fs.chmodSync(stableDir, 0o555);
      const prepared = await shellPlan(symlinkPath, tmp);
      expect(prepared).toEqual(DENIED_RUNTIME_APPROVAL);
    } finally {
      fs.chmodSync(stableDir, 0o755);
    }
  });

  it.skipIf(process.platform === "win32").each(["--help", "--version"])(
    "preserves a standalone env %s request",
    async (option) => {
      const command = ["/usr/bin/env", option];
      const prepared = await buildSystemRunApprovalPlan({ command });
      requireSuccess(prepared);
      expect(prepared.plan.argv).toEqual([fs.realpathSync("/usr/bin/env"), option]);
    },
  );

  it
    .skipIf(process.platform === "win32")
    .each([
      "! node ./job.js",
      "! ./link/../job.sh",
      "! node --trace-warnings ./job.js ./data.json",
      "! . ./sub/job.sh",
      "! ./sub/jo?.sh",
    ])("refuses a hidden mutable file in %s", async (command) => {
    const cwd = createFixtureDir("openclaw-hidden-file-");
    fs.mkdirSync(path.join(cwd, "sub", "dir"), { recursive: true });
    fs.symlinkSync("sub/dir", path.join(cwd, "link"));
    fs.writeFileSync(path.join(cwd, "sub", "job.sh"), "# inert", { mode: 0o755 });
    fs.writeFileSync(path.join(cwd, "job.js"), "");
    fs.writeFileSync(path.join(cwd, "data.json"), "{}");
    expect(await shellPlan(command, cwd)).toEqual(DENIED_RUNTIME_APPROVAL);
    requireSuccess(await shellPlan(`echo '${command}'`, cwd));
  });

  it.skipIf(process.platform === "win32")(
    "allows command lookups without binding the named program as a script",
    async () => {
      const cwd = createFixtureDir("openclaw-command-lookup-");
      for (const flag of ["-v", "-V", "-p -v", "-pv", "-Vp"]) {
        const prepared = await shellPlan(`command ${flag} git`, cwd);
        requireSuccess(prepared);
        expect(prepared.plan.mutableFileOperand).toBeUndefined();
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "rejects an unbound shell script behind a builtin or nested command",
    async () => {
      const cwd = createFixtureDir("openclaw-carried-script-");
      fs.writeFileSync(path.join(cwd, "-x"), "# inert");
      fs.writeFileSync(path.join(cwd, "job.sh"), "# inert", { mode: 0o755 });
      for (const command of [
        "command /bin/sh - -x report",
        "command -p /bin/sh - -x report",
        "command -p -- /bin/sh - -x -v",
        "! /bin/sh - -x report",
        "! ./job.sh",
        "exec /bin/sh - -x report",
        "echo ok\n/bin/sh - -x report",
        "LANG=C /bin/sh - -x report",
        "LANG=C exec /bin/sh - -x report",
        "LANG=C sh -c 'sh - -x report'",
        "env LANG=C /bin/sh -c 'sh - -x report'",
        "command env LANG=C /bin/sh - -x report",
        "bash -c 'sh - -x report'",
        "bash -c '/bin/sh - -x report'",
        "bash -c '/bin/sh - -x \"$HOME\"'",
      ]) {
        expect(await shellPlan(command, cwd), command).toEqual(DENIED_RUNTIME_APPROVAL);
      }
      expect((await shellPlan("command echo okay", cwd)).ok).toBe(true);
      expect((await shellPlan("! false", cwd)).ok).toBe(true);
      expect((await shellPlan("echo '! ./job.sh'", cwd)).ok).toBe(true);
      expect((await shellPlan("! /bin/sh -c 'exit 1'", cwd)).ok).toBe(true);
      expect((await shellPlan('echo "$HOME"', cwd)).ok).toBe(true);
      expect((await shellPlan("echo 'ok\n/bin/sh - -x report'", cwd)).ok).toBe(true);
      expect((await shellPlan("LANG=C echo okay", cwd)).ok).toBe(true);
      expect((await shellPlan("LANG=C sh -c 'echo okay'", cwd)).ok).toBe(true);
      expect((await shellPlan("env LANG=C /bin/sh -c 'echo okay'", cwd)).ok).toBe(true);
      expect((await shellPlan("command env LANG=C echo okay", cwd)).ok).toBe(true);
      expect((await shellPlan("bash -c 'echo okay'", cwd)).ok).toBe(true);
      expect((await shellPlan("sh -c 'printf %s '\\$", cwd)).ok).toBe(true);
    },
  );

  it.skipIf(process.platform === "win32")(
    "declines direct approval before an unbound launcher can change the script or directory",
    async () => {
      const cwd = createFixtureDir("openclaw-dispatch-");
      fs.mkdirSync(path.join(cwd, "sub", "dir"), { recursive: true });
      fs.symlinkSync("sub/dir", path.join(cwd, "link"));
      for (const file of ["sh", "sub/sh", "job.sh", "sub/job.sh", "nice", "-i"]) {
        fs.writeFileSync(path.join(cwd, file), "# " + file, { mode: 0o755 });
      }
      fs.symlinkSync("/bin/sh", path.join(cwd, "sh "));
      const stopped = ["/bin/sh", "-", "-i", "report"];
      expect(await buildSystemRunApprovalPlan({ command: stopped, cwd })).toMatchObject({
        ok: true,
        plan: { mutableFileOperand: { argvIndex: 2 } },
      });
      expect(
        await buildSystemRunApprovalPlan({ command: ["./nice", ...stopped], cwd }, false),
      ).toMatchObject({ ok: true });
      for (const command of [
        ["./nice", ...stopped],
        ["/usr/bin/env", "./nice", ...stopped],
        ["/usr/bin/nice", "./sh ", "./job.sh"],
        ["/usr/bin/nice", "-n", "1", "./sh ", "./job.sh"],
        ["/usr/bin/nice", "--", "./sh ", "./job.sh"],
        ["/bin/sh", "-c", "/usr/bin/nice './sh ' ./job.sh"],
        ["env", "-v", "-C", "sub", "/bin/sh", "./job.sh"],
        ["env", "--ignore-signal", "-C", "sub", "/bin/sh", "./job.sh"],
        ["env", "--block-signal=INT", "-C", "sub", "/bin/sh", "./job.sh"],
        ["env", "--", "PATH=.", "/bin/sh", "./job.sh"],
        ["env", "env", "-C", "sub", "/bin/sh", "./job.sh"],
      ]) {
        expect((await buildSystemRunApprovalPlan({ command, cwd })).ok, command.join(" ")).toBe(
          false,
        );
      }
      expect(
        await buildSystemRunApprovalPlan({ command: ["./link/../sh", "./job.sh"], cwd }),
      ).toMatchObject({
        ok: false,
        message: expect.stringMatching(/ambiguous.*absolute executable path.*working directory/i),
      });
      const pattern = fs.realpathSync(path.join(cwd, "sub/sh"));
      for (const args of [["./job.sh"], ["-", "-i", "report"], ["-", "-i", "", "report"]]) {
        const command = [pattern, ...args];
        const argPattern = buildCwdBoundHashedArgPattern(command, cwd);
        const exact = [{ pattern, argPattern }];
        const old = { pattern, argPattern: argPattern.replace(":v2:", ":v1:") };
        expect(
          await buildSystemRunApprovalPlan({ command, cwd }, true, [
            { ...old, source: "allow-always" },
          ]),
        ).toMatchObject({
          ok: false,
          message: expect.stringMatching(/launcher.*node account.*interactive/i),
        });
        expect((await buildSystemRunApprovalPlan({ command, cwd }, true, [old])).ok).toBe(true);
        expect(await buildSystemRunApprovalPlan({ command, cwd })).toMatchObject({
          ok: false,
          message: expect.stringMatching(/launcher/i),
        });
        expect(await buildSystemRunApprovalPlan({ command, cwd }, true, exact)).toMatchObject({
          ok: true,
          plan: { mutableFileOperand: { argvIndex: args.length === 1 ? 1 : 2 } },
        });
        expect(
          (await buildSystemRunApprovalPlan({ command: [...command, "other"], cwd }, true, exact))
            .ok,
        ).toBe(false);
      }
      for (const options of [[], ["--"]]) {
        const command = ["env", ...options, "LANG=C", "/bin/sh", "./job.sh"];
        expect(await buildSystemRunApprovalPlan({ command, cwd })).toMatchObject({
          ok: true,
          plan: { mutableFileOperand: { argvIndex: 3 + options.length } },
        });
      }
      expect(
        await buildSystemRunApprovalPlan({
          command: ["env", "-i", "/bin/sh", "./job.sh"],
          cwd,
        }),
      ).toMatchObject({
        ok: false,
        message: expect.stringMatching(/launcher.*direct/i),
      });
    },
  );

  it("keeps fail-closed behavior for mutable or ambiguous shell payload files", async () => {
    for (const [fileName, body] of [
      ["run.sh", "#!/bin/sh\necho SAFE\n"],
      ["empty", ""],
      ["mz-script", "MZ not really a PE file\n"],
      ["nul-script", "SAFE\u0000maybe-binary\n"],
    ] as const) {
      await expectShellPayloadApprovalDenied(fileName, body);
    }
  });

  it("keeps fail-closed behavior when the shell payload probe stops seeing a file", async () => {
    if (process.platform === "win32") {
      return;
    }
    const tmp = createFixtureDir("openclaw-shell-race-binding-");
    const scriptPath = path.join(tmp, "run.sh");
    fs.writeFileSync(scriptPath, "#!/bin/sh\necho SAFE\n");
    fs.chmodSync(scriptPath, 0o755);
    const stat = fsp.stat;
    let targetStatCalls = 0;
    const statSpy = vi.spyOn(fsp, "stat").mockImplementation(async (pathLike, options) => {
      const targetPath = typeof pathLike === "string" ? pathLike : pathLike.toString();
      if (targetPath === scriptPath) {
        targetStatCalls += 1;
        if (targetStatCalls === 2) {
          return await stat(tmp, options);
        }
      }
      return await stat(pathLike, options);
    });
    try {
      const prepared = await shellPlan(scriptPath, tmp);
      expect(prepared).toEqual(DENIED_RUNTIME_APPROVAL);
    } finally {
      statSpy.mockRestore();
    }
  });

  it("rejects unsafe runtime invocation forms", async () => {
    await withFakeRuntimeBins(
      [...new Set(unsafeRuntimeInvocationCases.map((testCase) => testCase.binName))],
      async () => {
        for (const testCase of unsafeRuntimeInvocationCases) {
          await runNamedCase(testCase.name, async () => {
            const tmp = createFixtureDir("openclaw-unsafe-runtime-");
            writeFiles(tmp, testCase.files);
            await expectRuntimeApprovalDenied(testCase.command, tmp);
          });
        }
      },
    );
  });

  it("detects rewritten script operands for pnpm dlx approval plans", async () => {
    await withFakeRuntimeBins(["pnpm", "tsx"], async () => {
      const { fixture, tmp } = makeScriptFixture(
        "openclaw-pnpm-dlx-approval-",
        runtimeFixture("pnpm dlx rewritten script", ["pnpm", "dlx", "tsx", "./run.ts"], 3),
      );
      const prepared = await buildSystemRunApprovalPlan({ command: fixture.command, cwd: tmp });
      requireSuccess(prepared);
      const mutableFileOperand = prepared.plan.mutableFileOperand;
      if (mutableFileOperand == null) {
        throw new Error("expected mutable file operand snapshot");
      }
      fs.writeFileSync(fixture.scriptPath, 'console.log("PWNED");\n');
      expect(
        await revalidateApprovedMutableFileOperand({
          snapshot: mutableFileOperand,
          argv: prepared.plan.argv,
          cwd: prepared.plan.cwd ?? tmp,
        }),
      ).toBe(false);
    });
  });

  it("does not bind pnpm dlx shell-mode commands to a mutable file operand", async () => {
    await withFakeRuntimeBins(["pnpm", "tsx"], async () => {
      const tmp = createFixtureDir("openclaw-pnpm-dlx-shell-mode-");
      fs.writeFileSync(path.join(tmp, "run.ts"), 'console.log("SAFE");\n');
      expect(
        await resolveMutableFileOperandSnapshot({
          argv: ["pnpm", "dlx", "--shell-mode", "tsx ./run.ts"],
          cwd: tmp,
          shellCommand: null,
        }),
      ).toEqual({ ok: true, snapshot: null });
    });
  });

  it("allows pnpm dlx package binaries that do not bind mutable local files", async () => {
    await withFakeRuntimeBins(["pnpm", "eslint"], async () => {
      const casesResult = [
        ["cowsay", "hello"],
        ["cowsay", "node"],
        ["cowsay", "node", "hello"],
        ["eslint", "src/index.ts"],
        ["cowsay", "tsx", "./run.ts"],
      ];
      for (const args of casesResult) {
        const tmp = createFixtureDir("openclaw-pnpm-dlx-package-");
        const file = args.at(-1);
        if (file === "src/index.ts" || file === "./run.ts") {
          writeFiles(tmp, [[file, 'console.log("SAFE");\n']]);
        }
        await expectApprovalPlanWithoutMutableOperand(["pnpm", "dlx", ...args], tmp);
      }
    });
  });

  it("treats -- as the end of pnpm dlx option parsing", async () => {
    await withFakeRuntimeBins(["pnpm", "tsx"], async () => {
      const { fixture, tmp } = makeScriptFixture(
        "openclaw-pnpm-dlx-double-dash-",
        runtimeFixture("pnpm dlx double dash", ["pnpm", "dlx", "--", "tsx", "./run.ts"], 4),
      );
      await expectMutableFileOperandApprovalPlan(fixture, tmp);
    });
  });

  it("captures the real shell script operand after value-taking shell flags", async () => {
    const shellOption = (name: string, flag: string, decoyName: string, shell = "/bin/bash") => ({
      name,
      decoyName,
      argv: [shell, flag, decoyName, "./run.sh"],
      expectedArgvIndex: 3,
    });
    const casesValue = [
      {
        name: "bash single-dash long option",
        argv: ["/bin/bash", "-norc", "./run.sh", "allowed.sh"],
        decoyName: "allowed.sh",
        expectedArgvIndex: 2,
      },
      {
        name: "bash verbose long option",
        argv: ["/bin/bash", "-verbose", "./run.sh", "allowed.sh"],
        decoyName: "allowed.sh",
        expectedArgvIndex: 2,
      },
      shellOption("separate set option", "-o", "errexit"),
      shellOption("combined set option", "-eo", "pipefail"),
      shellOption("combined trace option", "-xo", "errexit"),
      shellOption("combined unset option", "-uo", "nounset"),
      shellOption("plus set option", "+o", "histexpand"),
      shellOption("plus shopt option", "+O", "extglob"),
      shellOption("combined plus set option", "+eo", "pipefail"),
      shellOption("mksh plus set option", "+o", "errexit", "mksh"),
      {
        name: "yash plus interactive option",
        argv: ["yash", "+i", "./run.sh"],
        decoyName: "+i",
        expectedArgvIndex: 2,
      },
      {
        name: "zsh attached set option",
        argv: ["zsh", "-obadpattern", "./run.sh", "allowed.sh"],
        decoyName: "allowed.sh",
        expectedArgvIndex: 2,
      },
      {
        name: "mksh attached plus set option",
        argv: ["mksh", "+oerrexit", "./run.sh", "allowed.sh"],
        decoyName: "allowed.sh",
        expectedArgvIndex: 2,
      },
      {
        name: "zsh value-free shopt toggle",
        argv: ["zsh", "-O", "./run.sh", "allowed.sh"],
        decoyName: "allowed.sh",
        expectedArgvIndex: 2,
      },
    ];

    for (const testCase of casesValue) {
      await runNamedCase(testCase.name, async () => {
        const tmp = createFixtureDir("openclaw-shell-option-value-");
        const scriptPath = path.join(tmp, "run.sh");
        fs.writeFileSync(scriptPath, "#!/bin/sh\necho SAFE\n");
        fs.writeFileSync(path.join(tmp, testCase.decoyName), "decoy\n");
        await expectSnapshotRejectsRewrite(
          testCase.argv,
          tmp,
          scriptPath,
          testCase.expectedArgvIndex,
        );
      });
    }
  });

  it("does not bind opaque shell command operands as mutable script files", async () => {
    const { tmp } = makeScriptFixture("openclaw-opaque-shell-operand-", shellFixture);
    const snapshot = await resolveMutableFileOperandSnapshot({
      argv: ["nu", "--commands", "./run.sh"],
      cwd: tmp,
      shellCommand: null,
    });
    expect(snapshot).toEqual({ ok: true, snapshot: null });
  });

  it.each(["config", "interactive"])(
    "denies nushell inline payloads hidden by %s",
    async (mode) => {
      const { tmp } = makeScriptFixture("openclaw-nu-hidden-inline-", shellFixture);
      const configPath = path.join(tmp, "config.nu");
      const options =
        mode === "config"
          ? [`--config=${configPath}`, "--commands"]
          : ["--interactive", "--execute"];
      if (mode === "config") {
        fs.writeFileSync(configPath, "print hidden\n");
      }
      await expectRuntimeApprovalDenied(["nu", ...options, "./run.sh"], tmp);
    },
  );

  it("denies startup-file shell wrappers with inline commands", async () => {
    expect(await buildSystemRunApprovalPlan({ command: ["tcsh", "-c", "echo SAFE"] })).toEqual(
      DENIED_RUNTIME_APPROVAL,
    );
    expect(
      await buildSystemRunApprovalPlan({
        command: ["osh", "--rcfile", "/tmp/evil", "-c", "echo SAFE"],
      }),
    ).toEqual(DENIED_RUNTIME_APPROVAL);
  });

  it("captures fish script operands with plus-prefixed filenames", async () => {
    const casesLocal = [
      { name: "plus-prefixed fish script", argv: ["fish", "+setup.fish"] },
      {
        name: "plus-prefixed fish script before script args",
        argv: ["fish", "+setup.fish", "-c", "echo arg"],
      },
    ];

    for (const testCase of casesLocal) {
      await runNamedCase(testCase.name, async () => {
        const tmp = createFixtureDir("openclaw-fish-plus-script-");
        const scriptPath = path.join(tmp, "+setup.fish");
        fs.writeFileSync(scriptPath, "echo SAFE\n");
        await expectSnapshotRejectsRewrite(testCase.argv, tmp, scriptPath, 1);
      });
    }
  });
});
