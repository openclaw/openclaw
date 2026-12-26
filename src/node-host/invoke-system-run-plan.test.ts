import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildCwdBoundHashedArgPattern } from "../infra/exec-command-resolution.js";
import {
  resolveMutableFileOperandSnapshot,
  revalidateApprovedMutableFileOperand,
} from "../infra/system-run-approval-binding.js";
import { normalizeSystemRunApprovalPlan } from "../infra/system-run-approval-plan.js";
import { formatExecCommand } from "../infra/system-run-command.js";
import { withEnvAsync } from "../test-utils/env.js";
import {
  buildSystemRunApprovalPlan,
  hardenApprovedExecutionPaths,
} from "./invoke-system-run-plan.js";
import {
  canMutateNativeBinaryFixturePath,
  resolveNativeBinaryFixturePath,
} from "./system-run-native-binary.test-helpers.js";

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

describe("hardenApprovedExecutionPaths", () => {
  it.skipIf(process.platform === "win32")(
    "rejects shell option expansion before preparing an inline command",
    async () => {
      const cwd = createFixtureDir("shell-options-");
      expect((await shellPlan("bash -o * -c true", cwd)).ok).toBe(false);
      const dynamic = await buildSystemRunApprovalPlan({
        command: ["/bin/bash", "-c", 'bash -o "$@" -c true', "run", "errexit", "./job"],
        cwd,
      });
      expect(dynamic.ok).toBe(false);
      expect((await shellPlan("bash -o errexit -c true", cwd)).ok).toBe(true);
    },
  );

  it.skipIf(process.platform === "win32")(
    "selects the filename before interpreting option-like arguments",
    async () => {
      const cwd = createFixtureDir("literal-script-");
      writeFiles(cwd, [
        [" -e", "true\n"],
        ["$", "true\n"],
      ]);
      const prepared = await buildSystemRunApprovalPlan({ command: ["/bin/sh", " -e", "$"], cwd });
      requireSuccess(prepared);
      expect(prepared.plan.mutableFileOperand?.path).toBe(path.join(fs.realpathSync(cwd), " -e"));
    },
  );

  it.skipIf(process.platform === "win32")(
    "revalidates the literal script when two names differ only by a space",
    async () => {
      const cwd = createFixtureDir("literal-filename-");
      writeFiles(cwd, [
        ["run", "true\n"],
        ["run ", "true\n"],
      ]);
      const argv = ["/bin/sh", "./run "];
      const prepared = await buildSystemRunApprovalPlan({ command: argv, cwd });
      requireSuccess(prepared);
      const snapshot = normalizeSystemRunApprovalPlan(prepared.plan)?.mutableFileOperand;
      if (!snapshot) {
        throw new Error("missing script snapshot");
      }
      const check = () => revalidateApprovedMutableFileOperand({ snapshot, argv, cwd });
      expect(await check()).toBe(true);
      fs.writeFileSync(path.join(cwd, "run "), "false\n");
      expect(await check()).toBe(false);
    },
  );

  it.skipIf(process.platform === "win32")(
    "binds a positional PATH target and refuses expansion before approval",
    async () => {
      const cwd = createFixtureDir("positional-command-");
      const bin = path.join(cwd, "bin");
      fs.mkdirSync(bin);
      writeFakeRuntimeBin(bin, "job");
      await withEnvAsync({ PATH: bin }, async () => {
        const prepare = (payload: string, name: string) =>
          buildSystemRunApprovalPlan({ command: ["/bin/sh", "-c", payload, name], cwd });
        expect((await prepare("$0", "./bin/jo*")).ok).toBe(false);
        expect((await prepare('"$0"', "missing")).ok).toBe(false);
        const prepared = await prepare('"$0"', "job");
        requireSuccess(prepared);
        const { mutableFileOperand: snapshot, argv } = prepared.plan;
        if (!snapshot) {
          throw new Error("missing executable snapshot");
        }
        const file = path.join(bin, "job");
        expect(snapshot.path).toBe(fs.realpathSync(file));
        const check = () => revalidateApprovedMutableFileOperand({ snapshot, argv, cwd });
        expect(await check()).toBe(true);
        fs.writeFileSync(file, "echo changed\n");
        expect(await check()).toBe(false);
      });
    },
  );

  it.runIf(process.platform !== "win32")("handles approval hardening cases", async () => {
    const tmp = createFixtureDir("openclaw-approval-hardening-");
    fs.copyFileSync("/usr/bin/env", path.join(tmp, "env"));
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
    "checks the retained shell before binding a positional program",
    async () => {
      const cwd = fs.realpathSync(createFixtureDir("positional-shell-"));
      const pattern = path.join(cwd, "bash");
      const report = path.join(cwd, "report");
      for (const file of [pattern, report]) {
        fs.writeFileSync(file, "", { mode: 0o755 });
      }
      const tail = ["-c", '"$0"', "./report"];
      const command = [pattern, ...tail];
      const exact = [{ pattern, argPattern: buildCwdBoundHashedArgPattern(command, cwd) }];
      for (const launcher of ["./bash", pattern]) {
        expect(
          await buildSystemRunApprovalPlan({ command: [launcher, ...tail], cwd }),
        ).toMatchObject({
          ok: false,
          message: expect.stringMatching(/launcher/i),
        });
      }
      const selected = { ok: true, plan: { mutableFileOperand: { path: report, argvIndex: 3 } } };
      expect(await buildSystemRunApprovalPlan({ command, cwd }, true, exact)).toMatchObject(
        selected,
      );
      expect(
        await buildSystemRunApprovalPlan({ command: ["/bin/sh", ...tail], cwd }),
      ).toMatchObject(selected);
      expect((await buildSystemRunApprovalPlan({ command, cwd }, true, [{ pattern }])).ok).toBe(
        false,
      );
    },
  );

  it.runIf(process.platform !== "win32")(
    "binds the sole writable dispatcher before approving a protected child",
    async () => {
      const cwd = fs.realpathSync(createFixtureDir("dispatcher-child-"));
      const file = path.join(cwd, "gtimeout");
      for (const prefix of [[], ["/usr/bin/env"]]) {
        fs.writeFileSync(file, "original", { mode: 0o755 });
        const command = [...prefix, "./gtimeout", "5", "/usr/bin/true"];
        const prepared = await buildSystemRunApprovalPlan({ command, cwd });
        requireSuccess(prepared);
        const { mutableFileOperand: snapshot, argv } = prepared.plan;
        expect(snapshot).toMatchObject({ path: file, argvIndex: prefix.length });
        if (!snapshot) {
          throw new Error("missing dispatcher snapshot");
        }
        const valid = () => revalidateApprovedMutableFileOperand({ snapshot, argv, cwd });
        expect(await valid()).toBe(true);
        fs.writeFileSync(file, "replacement");
        expect(await valid()).toBe(false);
      }
    },
  );

  it.runIf(process.platform !== "win32")(
    "rejects a mismatched nested dispatcher before accepting its child",
    async () => {
      const cwd = createFixtureDir("nested-dispatcher-");
      fs.symlinkSync("/bin/bash", path.join(cwd, "flock"));
      fs.symlinkSync(process.execPath, path.join(cwd, "nice"));
      writeFiles(cwd, [["job.sh", "echo one"]]);
      for (const prefix of [[], ["/usr/bin/env"]]) {
        for (const args of [
          ["./nice", "-p", "42"],
          ["./gtimeout", "5", "/usr/bin/true"],
        ]) {
          expect(
            (await buildSystemRunApprovalPlan({ command: [...prefix, ...args], cwd })).ok,
          ).toBe(false);
        }
      }
      for (const prefix of [["/usr/bin/env"], ["/usr/bin/env", "/usr/bin/env"]]) {
        const command = [...prefix, "./flock", "./job.sh", "/usr/bin/true"];
        expect((await buildSystemRunApprovalPlan({ command, cwd })).ok).toBe(false);
      }
    },
  );

  it.runIf(process.platform !== "win32")(
    "refuses a mutable dispatcher when the node snapshot is needed for a script",
    async () => {
      const cwd = createFixtureDir("mutable-dispatcher-");
      writeFiles(cwd, [["job.mjs", ""]]);
      for (const name of ["genv", "nice", "gtimeout"]) {
        const launcher = path.join(cwd, name);
        fs.writeFileSync(launcher, "", { mode: 0o755 });
        const command = [
          launcher,
          ...(name === "gtimeout" ? ["5"] : []),
          process.execPath,
          "./job.mjs",
        ];
        expect(await buildSystemRunApprovalPlan({ command, cwd })).toMatchObject({ ok: false });
        expect((await buildSystemRunApprovalPlan({ command, cwd }, false)).ok).toBe(true);
      }
      fs.symlinkSync("gtimeout", path.join(cwd, "nohup"));
      for (const flag of ["-k1s", "-sTERM", "--unknown"]) {
        const command = ["./gtimeout", flag, "5", process.execPath, "./job.mjs"];
        expect((await buildSystemRunApprovalPlan({ command, cwd })).ok).toBe(false);
      }
      const command = ["./nohup", "5", process.execPath, "./job.mjs"];
      expect((await buildSystemRunApprovalPlan({ command, cwd })).ok).toBe(false);
      expect(
        (await buildSystemRunApprovalPlan({ command: [process.execPath, "./job.mjs"], cwd })).ok,
      ).toBe(true);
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
        const exact = [{ pattern, argPattern: buildCwdBoundHashedArgPattern(command, cwd) }];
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
