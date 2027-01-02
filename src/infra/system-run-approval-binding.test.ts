import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as windowsSpawn from "../plugin-sdk/windows-spawn.js";
import { withTempDir } from "../test-utils/temp-dir.js";
import { withMockedPlatform } from "../test-utils/vitest-spies.js";
import { MAX_DISPATCH_WRAPPER_DEPTH } from "./dispatch-wrapper-resolution.js";
import { planShellAuthorization } from "./exec-authorization-plan.js";
import { resolveUnpinnedAutoApprovalEligibility } from "./exec-auto-approval-eligibility.js";
import * as commandResolution from "./exec-command-resolution.js";
import { resolveCommandResolutionFromArgv } from "./exec-command-resolution.js";
import {
  APPROVAL_CWD_CHANGE_DENIED_MESSAGE,
  APPROVAL_SCRIPT_OPERAND_DRIFT_DENIED_MESSAGE,
  buildSystemRunApprovalBinding,
  buildSystemRunApprovalEnvBinding,
  matchSystemRunApprovalBinding,
  prepareSystemRunMutableFileBinding,
  prepareSystemRunMutableFileApproval,
  prepareSystemRunExecutableIdentityBinding,
  revalidateSystemRunMutableFileBinding,
} from "./system-run-approval-binding.js";
import { normalizeSystemRunApprovalPlan } from "./system-run-approval-plan.js";
import * as mutableFilePolicy from "./system-run-mutable-file-policy.js";
import * as windowsExecutablePath from "./windows-executable-path.js";
import * as windowsInstallRoots from "./windows-install-roots.js";

function expectOk<T extends { ok: boolean }>(result: T): T & { ok: true } {
  expect(result.ok).toBe(true);
  if (!result.ok) {
    throw new Error("unreachable");
  }
  return result as T & { ok: true };
}

function expectRevalidation(
  binding: Parameters<typeof revalidateSystemRunMutableFileBinding>[0]["binding"],
  cwd?: string,
  ok = true,
) {
  return expect(revalidateSystemRunMutableFileBinding({ binding, cwd })).resolves.toEqual(
    ok ? { ok: true } : { ok: false, message: APPROVAL_SCRIPT_OPERAND_DRIFT_DENIED_MESSAGE },
  );
}

async function bind(
  command: Parameters<typeof prepareSystemRunMutableFileBinding>[0]["command"],
  cwd?: string,
  env?: Record<string, string | undefined>,
) {
  return expectOk(await prepareSystemRunMutableFileBinding({ command, cwd, env })).binding;
}

const scriptPaths = (binding: Awaited<ReturnType<typeof bind>>) =>
  binding.operands.filter((operand) => !operand.executable).map((operand) => operand.snapshot.path);

describe("normalizeSystemRunApprovalPlan", () => {
  const emptyFields = {
    commandPreview: null,
    cwd: null,
    agentId: null,
    sessionKey: null,
    mutableFileOperand: undefined,
  };
  const policy = {
    security: "allowlist",
    ask: "on-miss",
    askFallback: "deny",
    autoAllowSkills: false,
  };
  const echo = { argv: Object.freeze(["echo", "hi"]), commandText: "echo hi" };
  const bash = {
    argv: Object.freeze(["bash", "-lc", "echo hi"]),
    commandText: 'bash -lc "echo hi"',
  };
  it("accepts commandText and normalized mutable file operands", () => {
    expect(
      normalizeSystemRunApprovalPlan({
        ...bash,
        commandPreview: "echo hi",
        cwd: " /tmp ",
        agentId: " main ",
        sessionKey: " agent:main:main ",
        mutableFileOperand: { argvIndex: 2, path: " /tmp/payload.txt ", sha256: " abc123 " },
      }),
    ).toEqual({
      ...bash,
      commandPreview: "echo hi",
      cwd: " /tmp ",
      agentId: "main",
      sessionKey: "agent:main:main",
      mutableFileOperand: { argvIndex: 2, path: "/tmp/payload.txt", sha256: "abc123" },
    });
  });
  it.each([
    [
      "canonicalizes and deduplicates",
      "on-miss",
      [
        { pattern: "/usr/bin/zsh", source: "allow-always" },
        { pattern: "/usr/bin/echo" },
        { pattern: "/usr/bin/echo" },
      ],
      [{ pattern: "/usr/bin/echo" }, { pattern: "/usr/bin/zsh", source: "allow-always" }],
    ],
    [
      "uses portable UTF-8 ordering",
      "always",
      [
        { pattern: "/😀" },
        { pattern: "/A", argPattern: "z" },
        { pattern: "/é" },
        { pattern: "/A", source: "allow-always" },
        { pattern: "/a" },
        { pattern: "/A" },
        { pattern: "/A", argPattern: "A" },
      ],
      [
        { pattern: "/A" },
        { pattern: "/A", source: "allow-always" },
        { pattern: "/A", argPattern: "A" },
        { pattern: "/A", argPattern: "z" },
        { pattern: "/a" },
        { pattern: "/é" },
        { pattern: "/😀" },
      ],
    ],
  ])("%s for prepared policy rules", (_name, ask, input, expected) => {
    expect(
      normalizeSystemRunApprovalPlan({
        ...echo,
        policySnapshot: { ...policy, ask, allowlistRules: input },
      }),
    ).toEqual({
      ...echo,
      ...emptyFields,
      policySnapshot: { ...policy, ask, allowlistRules: expected },
    });
  });
  it("falls back to rawCommand", () => {
    expect(
      normalizeSystemRunApprovalPlan({ argv: bash.argv, rawCommand: bash.commandText }),
    ).toEqual({ ...bash, ...emptyFields });
  });

  it.each([
    {
      ...bash,
      mutableFileOperand: { argvIndex: -1, path: "/tmp/payload.txt", sha256: "abc123" },
    },
    {
      ...echo,
      policySnapshot: {
        ...policy,
        security: "full",
        ask: "off",
        allowlistRules: [{ pattern: "valid" }, { pattern: 42 }],
      },
    },
  ])("rejects malformed approval plans: %j", (input) => {
    expect(normalizeSystemRunApprovalPlan(input)).toBeNull();
  });
});

describe("buildSystemRunApprovalEnvBinding", () => {
  it.each([
    {
      input: { z_key: "b", " bad key ": "ignored", alpha: "a", EMPTY: 1 },
      equivalent: { alpha: "a", z_key: "b" },
      keys: ["alpha", "z_key"],
      changed: { alpha: "changed", z_key: "b" },
    },
    {
      input: { "ProgramFiles(x86)": "C:\\Program Files (x86)" },
      equivalent: { "ProgramFiles(x86)": "C:\\Program Files (x86)" },
      keys: ["ProgramFiles(x86)"],
      changed: { "ProgramFiles(x86)": "D:\\SDKs" },
    },
  ])(
    "normalizes env keys and binds their values: $keys",
    ({ input, equivalent, keys, changed }) => {
      const normalized = buildSystemRunApprovalEnvBinding(input);
      expect(normalized).toEqual({
        envHash: buildSystemRunApprovalEnvBinding(equivalent).envHash,
        envKeys: keys,
      });
      expect(normalized.envHash).toBeTypeOf("string");
      expect(normalized.envHash).toHaveLength(64);
      expect(normalized.envHash).not.toEqual(buildSystemRunApprovalEnvBinding(changed).envHash);
    },
  );

  it("returns a null hash when no usable env entries remain", () => {
    expect(buildSystemRunApprovalEnvBinding(null)).toEqual({
      envHash: null,
      envKeys: [],
    });
    expect(buildSystemRunApprovalEnvBinding({ bad: 1 })).toEqual({ envHash: null, envKeys: [] });
  });
});

describe("buildSystemRunApprovalBinding", () => {
  it("normalizes argv and metadata into a binding", () => {
    const envBinding = buildSystemRunApprovalEnvBinding({
      beta: "2",
      alpha: "1",
    });

    expect(
      buildSystemRunApprovalBinding({
        argv: ["bash", "-lc", 12],
        cwd: " /tmp ",
        agentId: " main ",
        sessionKey: " agent:main:main ",
        env: {
          beta: "2",
          alpha: "1",
        },
      }),
    ).toEqual({
      binding: {
        argv: ["bash", "-lc", "12"],
        cwd: " /tmp ",
        agentId: "main",
        sessionKey: "agent:main:main",
        envHash: envBinding.envHash,
      },
      envKeys: ["alpha", "beta"],
    });
  });

  it("produces distinct bindings for whitespace-distinct cwd values", () => {
    const withSpace = buildSystemRunApprovalBinding({
      argv: ["echo", "hi"],
      cwd: "/srv/data ",
    });
    const noSpace = buildSystemRunApprovalBinding({
      argv: ["echo", "hi"],
      cwd: "/srv/data",
    });
    expect(withSpace.binding.cwd).toBe("/srv/data ");
    expect(noSpace.binding.cwd).toBe("/srv/data");
    expect(withSpace.binding.cwd).not.toBe(noSpace.binding.cwd);
  });
});

describe("matchSystemRunApprovalBinding", () => {
  const expected = {
    argv: ["bash", "-lc", "echo hi"],
    cwd: "/tmp",
    agentId: "main",
    sessionKey: "agent:main:main",
    envHash: "abc",
  };

  it.each([
    { argv: ["bash", "-lc", "echo bye"] },
    { cwd: "/var/tmp" },
    { agentId: "other" },
    { sessionKey: "agent:main:other" },
  ])("rejects approval binding mismatch: %j", (difference) => {
    expect(
      matchSystemRunApprovalBinding({
        expected,
        actual: { ...expected, ...difference },
        actualEnvKeys: ["ALPHA"],
      }),
    ).toEqual({
      ok: false,
      code: "APPROVAL_REQUEST_MISMATCH",
      message: "approval id does not match request",
      details: undefined,
    });
  });
});

describe("mutable file operand binding", () => {
  beforeEach(() => {
    vi.stubEnv("BASH_ENV", undefined);
    vi.stubEnv("ENV", undefined);
  });

  afterEach(() => vi.restoreAllMocks());
  it.runIf(process.platform !== "win32")(
    "refuses incomplete script bindings after standalone assignments",
    async () => {
      await withTempDir("approval-inputs-", async (cwd) => {
        await fsp.mkdir(path.join(cwd, "~"));
        for (const file of ["task.sh", "task.*", "~/task.sh", "main.cjs", "extra.cjs"]) {
          await fsp.writeFile(path.join(cwd, file), "true\n");
        }
        for (const text of [
          "bash -ac 'NODE_OPTIONS=--require=./extra.cjs; " + process.execPath + " main.cjs'",
          "bash -c 'HOME=profile; /bin/sh ~/task.sh'",
          "/bin/sh ~/task.sh",
          "bash -xc \"PS4='\\$(true) '; /bin/sh task.sh\"",
          "bash -c 'RANDOM=2; /bin/cat task.sh | /bin/sh'",
          "bash -c '/bin/cat task.sh | /bin/sh; RANDOM=2'",
          'x=local; /bin/sh "task.*"; /bin/sh task.*',
          "x=local; /bin/sh -- task.*",
          "x=local; bash -c 'sh task.sh'",
          "x=local\nbash -c 'sh task.sh'",
          "bash -c 'sh task.sh'; x=local",
          "x=local\n/bin/bash -lc ./task.sh",
          "PATH=bin\n/bin/sh task.sh",
          "PATH=bin\n/usr/bin/env /usr/bin/nice /bin/sh task.sh",
          String.raw`bash -c "x=local; sh \"-e\"  task.*"`,
          "x=local; env /bin/l* -- *.txt",
          "x=local; env sh task.* -- *.txt",
          "x=local; /bin/l* -- *.txt",
          "bash -c '/bin/sh task.*; RANDOM=2; true'",
          "bash -c 'OPTIND=item[0]; /bin/sh task.sh'",
          "bash -ac 'HOME=profile; /bin/zsh task.sh'",
          "HOME=profile\n/bin/sh ~/task.sh",
          "bash -c 'RANDOM=2+1; exec /bin/sh task.sh' && true",
        ]) {
          const result = await prepareSystemRunMutableFileBinding({
            command: { kind: "shell", text },
            cwd,
          });
          expect(result.ok, text).toBe(false);
        }
        const quoted = await bind(
          { kind: "shell", text: "bash -c 'HOME=profile; /bin/sh \"~/task.sh\"'" },
          cwd,
        );
        expect(scriptPaths(quoted)).toEqual([path.join(cwd, "~", "task.sh")]);
      });
    },
  );
  it.runIf(process.platform !== "win32")(
    "checks the selected script after an assignment without trusting a trimmed decoy",
    async () => {
      await withTempDir("approval-blank-", async (cwd) => {
        const decoy = path.join(cwd, "task.sh");
        const selected = decoy + " ";
        await fsp.writeFile(decoy, "true\n");
        await fsp.writeFile(selected, "true\n");
        await fsp.mkdir(path.join(cwd, "child", "nested"), { recursive: true });
        await fsp.symlink("child/nested", path.join(cwd, "link"));
        await fsp.writeFile(path.join(cwd, "child", "task.sh"), "true\n");
        for (const text of [
          "bash -c 'RANDOM=2+1; /bin/sh link/../task.sh'",
          'sh "task.sh "',
          'x=local; sh " " task.sh',
          'x=local; sh " -e" task.sh',
          '"sh " task.sh',
          "bash -c 'RANDOM=2; /bin/sh \"task.sh \"'",
          "bash -c 'x=local; sh \"task.sh \"'",
          "bash -c '/bin/sh \"task.sh \"; RANDOM=2; true'",
          "bash -c 'sh \"task.sh \"\nRANDOM=2'",
          '/bin/sh "task.sh "; x=local',
          "x=local; /bin/bash -lc '\"./task.sh \"'",
        ]) {
          const result = await prepareSystemRunMutableFileBinding({
            command: { kind: "shell", text },
            cwd,
          });
          expect(result.ok, text).toBe(false);
        }
        const control = await bind(
          { kind: "shell", text: 'bash -c \'RANDOM=2; /bin/sh "task.sh" " data "\'' },
          cwd,
        );
        await fsp.writeFile(selected, "false\n");
        await expectRevalidation(control, cwd);
        await fsp.writeFile(decoy, "false\n");
        await expectRevalidation(control, cwd, false);
      });
    },
  );

  it.runIf(process.platform !== "win32")(
    "rechecks only the selected home executable after a local assignment",
    async () => {
      await withTempDir("approval-home-", async (cwd) => {
        const home = path.join(cwd, "home");
        const literal = path.join(cwd, "~");
        await fsp.mkdir(home);
        await fsp.mkdir(literal);
        const file = path.join(home, "report");
        const decoy = path.join(literal, "report");
        await fsp.writeFile(file, "true\n", { mode: 0o755 });
        await fsp.writeFile(decoy, "true\n", { mode: 0o755 });
        const binding = await bind(
          { kind: "shell", text: "/bin/bash -c 'x=local; ~/report'" },
          cwd,
          {
            HOME: home,
            OPENCLAW_HOME: home,
          },
        );
        await expectRevalidation(binding, cwd);
        await fsp.writeFile(decoy, "false\n");
        await expectRevalidation(binding, cwd);
        await fsp.writeFile(file, "false\n");
        await expectRevalidation(binding, cwd, false);
      });
    },
  );

  it.runIf(process.platform !== "win32").each([
    ["sed", "-e '1p' -f rules.sed", "rules.sed"],
    ["sed", "-f rules.sed input.txt", "rules.sed", "x=local; command "],
    ["sed", "-f rules.sed input.txt", "rules.sed", "x=local; exec "],
    ["sed", "-f./rules.sed input.txt", "rules.sed"],
    ["sed", "-nf ./rules.sed input.txt", "rules.sed"],
    ["sed", "-Enf./rules.sed input.txt", "rules.sed", "x=local; command "],
    ["sed", "-i -f ./rules.sed input.txt", "rules.sed"],
    ["sed", "-i -n -f ./rules.sed input.txt", "rules.sed"],
    ["sed", "-ie -f ./rules.sed input.txt", "rules.sed"],
    ["sed", "-i.bak -f ./rules.sed input.txt", "rules.sed"],
    ["sed", "-i .bak -f ./rules.sed input.txt", "rules.sed"],
    ["sed", "--file=./rules.sed input.txt", "rules.sed", "x=local; command "],
    ["gawk", "-E ./rules.awk -f input.txt", "rules.awk"],
    ["gawk", "--exec=./rules.awk -f input.txt", "rules.awk"],
    ["gawk", "-f ./rules.awk input.txt", "rules.awk", "AWKPATH=other "],
    ["sed", "-e '1p' -f rules.sed ' input.txt '", "rules.sed"],
    ["sed", "-e '1p' -f rules.sed input.txt", "rules.sed"],
    ["gawk", "-e 1 -f rules.awk ' input.txt '", "rules.awk"],
    ["gawk", "-e 1 -f rules.awk input.txt", "rules.awk"],
    ["gawk", "-F -f -f ./rules.awk input.txt", "rules.awk"],
    ["awk", "-F -f -f ./rules.awk input.txt", "rules.awk"],
    ["sed", "-l 60 -f ./rules.sed input.txt", "rules.sed"],
    ["gawk", "-Ffoo -f ./rules.awk", "rules.awk"],
    ["gawk", "-vfoo=1 -f ./rules.awk", "rules.awk"],
    ["gawk", "-p -f ./rules.awk input.txt", "rules.awk"],
    ["gawk", "-pe -f ./rules.awk input.txt", "rules.awk"],
    ["gawk", "-f './[ab].awk' input.txt", "[ab].awk"],
    ["sed", "-f ./rules.sed -- *.txt", "rules.sed"],
    ["sed", "-f ./rules.sed -- *.txt", "rules.sed", "x=local; /usr/bin/env "],
    ["sed", "-f ./rules.sed -- *.txt", "rules.sed", "x=local; "],
    ["python3", "-W ' ignore ' task.py", "task.py"],
  ])("revalidates the script after %s options", async (program, args, filename, prefix = "") => {
    await withTempDir("approval-options-", async (cwd) => {
      await fsp.writeFile(path.join(cwd, program), "fixture", { mode: 0o755 });
      const file = path.join(cwd, filename);
      await fsp.writeFile(file, "original");
      const data = path.join(cwd, args.includes("' input.txt '") ? " input.txt " : "input.txt");
      await fsp.writeFile(data, "input");
      const payload = prefix + program + " " + args;
      const shell = prefix.endsWith("command ") || prefix.endsWith("exec ") ? "-lc" : "-c";
      const text = prefix.startsWith("x=local;") ? `/bin/bash ${shell} '${payload}'` : payload;
      const binding = await bind({ kind: "shell", text }, cwd, { PATH: cwd });
      expect(scriptPaths(binding)).toEqual([file]);
      await fsp.writeFile(data, "other");
      await expectRevalidation(binding, cwd);
      await fsp.writeFile(file, "changed");
      await expectRevalidation(binding, cwd, false);
    });
  });

  it.runIf(process.platform !== "win32").each(["shell", "argv"] as const)(
    "rechecks a single mawk file under AWKPATH for %s approval",
    async (kind) => {
      await withTempDir("approval-mawk-", async (cwd) => {
        const mawk = path.join(cwd, "mawk");
        const file = path.join(cwd, "rules.awk");
        const env = { PATH: cwd, AWKPATH: path.join(cwd, "search") };
        await fsp.mkdir(env.AWKPATH);
        await fsp.writeFile(mawk, "fixture", { mode: 0o755 });
        await fsp.writeFile(file, "original");
        await fsp.writeFile(path.join(env.AWKPATH, "rules.awk"), "other");
        const argv = [mawk, "-f", "rules.awk"];
        const binding = await bind(
          kind === "shell" ? { kind, text: argv.join(" ") } : { kind, argv },
          cwd,
          env,
        );
        expect(scriptPaths(binding)).toEqual([file]);
        const recheck = () => revalidateSystemRunMutableFileBinding({ binding, cwd, env });
        expect((await recheck()).ok).toBe(true);
        await fsp.writeFile(file, "changed");
        expect((await recheck()).ok).toBe(false);
        await fsp.writeFile(file, "original");
        const gawk = path.join(cwd, "gawk");
        await fsp.rename(mawk, gawk);
        await fsp.symlink(gawk, mawk);
        expect((await recheck()).ok).toBe(false);
      });
    },
  );

  it.runIf(process.platform !== "win32").each([
    ["gawk -f ./[ab].awk input.txt", false],
    ["sed -i -f ./one -ie -f ./two input.txt", false],
    ["awk -E./one -f ./two input.txt", false],
    ["awk -f ./one -e -f ./two input.txt", false],
    ["awk -f ./one -sF -f ./two input.txt", false],
    ["awk -f ./one -sv -f ./two input.txt", false],
    ["sed -l -f ./one -f ./two input.txt", false],
    ["sed -nf ./one -f ./two input.txt", false],
    ["sed -lnf ./one input.txt", false],
    ["sed -f ./one -l -- -f ./two input.txt", false],
    ["sed -i -e -f ./one -f ./two input.txt", false],
    ["gawk -e 1 -f rules.awk input.txt", true],
    ["AWKPATH=search gawk -f rules.awk input.txt", false],
    ["bash -lc 'AWKPATH=search gawk -f rules.awk input.txt >out'", false],
    ["bash -lc 'AWKPATH+=search gawk -f rules.awk input.txt >out'", false],
    ["bash -lc 'env AWKPATH=search gawk -f rules.awk input.txt >out'", false],
    ["bash -lc 'env DAILY-TAG=ok AWKPATH=search gawk -f rules.awk input.txt >out'", false],
    ["bash -ac 'AWKPATH=search; gawk -f rules.awk input.txt'", false],
  ] as const)("refuses an unresolved program file in %s", async (text, search) => {
    await withTempDir("approval-search-", async (cwd) => {
      for (const name of [
        "gawk",
        "awk",
        "sed",
        "one",
        "two",
        "[ab].awk",
        "a.awk",
        "rules.awk",
        "input.txt",
      ]) {
        await fsp.writeFile(path.join(cwd, name), "fixture", { mode: 0o755 });
      }
      const dir = path.join(cwd, "search");
      await fsp.mkdir(dir);
      await fsp.writeFile(path.join(dir, "rules.awk"), "other");
      const env = { PATH: cwd + ":/bin", AWKPATH: search ? dir : undefined };
      const result = await prepareSystemRunMutableFileBinding({
        command: { kind: "shell", text },
        cwd,
        env,
      });
      expect(result.ok).toBe(false);
      if (!result.ok && text.includes("rules.awk")) {
        expect(result.message).toContain("explicit path");
      }
      const binding = await bind(
        { kind: "argv", argv: ["gawk", "-f", "./[ab].awk", "input.txt"] },
        cwd,
        env,
      );
      expect(scriptPaths(binding)).toEqual([path.join(cwd, "[ab].awk")]);
    });
  });

  it.runIf(process.platform !== "win32")(
    "refuses other program sources and keeps globbed data after the option boundary",
    async () => {
      await withTempDir("approval-sources-", async (cwd) => {
        for (const name of ["gawk", "sed", "zsh", "rules", "lib", "input", "-fextra.opt"]) {
          await fsp.writeFile(path.join(cwd, name), "fixture", { mode: 0o755 });
        }
        const env = { PATH: cwd + ":/bin" };
        for (const text of [
          "gawk -i ./lib -f ./rules",
          "gawk --include=./lib -f ./rules",
          "gawk -f ./rules --load ./lib",
          "gawk -llib -f ./rules",
          "gawk --exe=./lib -f ./rules",
          "gawk --inc=./lib -f ./rules",
          "gawk -f ./rules --fiel -- -f ./lib input",
          "gawk -f ./rules -W file=./lib input",
          "gawk -f ./rules -Wfile=./lib input",
          "gawk -p -f ./rules -pe -f ./lib input",
          "gawk --debug=./lib -f ./rules input",
          "gawk -D./lib -f ./rules input",
          "bash -lc 'gawk -e 1 ?fprog'",
          "bash -lc 'x=local; command sed -f ./rules *.opt input'",
          "bash -lc 'x=local; exec sed -f ./rules *.opt input'",
          "zsh -f -o EXTENDED_GLOB -lc 'gawk -f ./rules ^skip'",
          "sed --fil=./rules input",
          "bash -lc 'sed -f ./rules -e *.opt input'",
          "bash -lc 'sed -f ./rules *.opt input'",
        ]) {
          const command = { kind: "shell" as const, text };
          expect((await prepareSystemRunMutableFileBinding({ command, cwd, env })).ok, text).toBe(
            false,
          );
        }
        for (const text of [
          "bash -lc 'x=local; sed -f ./rules input'",
          "bash -lc 'x=local\nsed -f ./rules input'",
          "bash -lc 'sed -f ./rules -- *.opt input'",
          "bash -lc 'sed -f ./rules ./*.opt input'",
          "bash -lc 'gawk -f ./rules -- ?fprog'",
          "zsh -f -o EXTENDED_GLOB -lc 'gawk -f ./rules -- ^skip'",
          "zsh -f -o EXTENDED_GLOB -lc 'gawk -f ./rules \"^skip\"'",
          "gawk --field-separator -- -f ./rules input",
        ]) {
          const binding = await bind({ kind: "shell", text }, cwd, env);
          expect(scriptPaths(binding)).toEqual([path.join(cwd, "rules")]);
        }
      });
    },
  );

  it.runIf(process.platform !== "win32").each(["ab#c", "^skip"])(
    "checks Zsh extended glob program %s",
    async (pattern) => {
      await withTempDir("approval-zsh-", async (cwd) => {
        for (const name of ["awk", "zsh", "abc", pattern, "input"]) {
          await fsp.writeFile(path.join(cwd, name), "fixture", { mode: 0o755 });
        }
        const env = { PATH: cwd + ":/bin" };
        const shell = "zsh -f -o EXTENDED_GLOB -lc ";
        const program = "awk -f ./" + pattern + " input";
        for (const payload of [program + " | cat", program]) {
          const command = { kind: "shell" as const, text: shell + "'" + payload + "'" };
          expect(
            (await prepareSystemRunMutableFileBinding({ command, cwd, env })).ok,
            payload,
          ).toBe(false);
        }
        const text = shell + "'awk -f \"./" + pattern + "\" input'";
        const binding = await bind({ kind: "shell", text }, cwd, env);
        expect(scriptPaths(binding)).toEqual([path.join(cwd, pattern)]);
        await fsp.writeFile(path.join(cwd, pattern), "changed");
        await expectRevalidation(binding, cwd, false);
      });
    },
  );

  it.runIf(process.platform !== "win32")(
    "pins the program behind a login shell builtin",
    async () => {
      await withTempDir("login-program-", async (cwd) => {
        const file = path.join(cwd, "one.awk");
        await fsp.writeFile(file, "{ print }");
        const text = "/bin/bash -lc 'command awk -f ./one.awk input'";
        const binding = await bind({ kind: "shell", text }, cwd, { PATH: "/usr/bin:/bin" });
        expect(scriptPaths(binding)).toEqual([file]);
        await fsp.writeFile(file, "changed");
        await expectRevalidation(binding, cwd, false);
      });
    },
  );

  it.runIf(process.platform !== "win32")(
    "checks the login shell's program selection and preserves literal equals paths",
    async () => {
      await withTempDir("approval-login-", async (cwd) => {
        for (const name of ["sed", "zsh", "bash", "rules", "=rules", "dir:=ls"]) {
          await fsp.writeFile(path.join(cwd, name), "fixture", { mode: 0o755 });
        }
        const env = { PATH: cwd + ":/bin" };
        for (const text of [
          "zsh -f -o EQUALS -lc 'sed -f =rules input'",
          "zsh -f -o EQUALS -o MAGIC_EQUAL_SUBST -lc 'sed --file==rules input'",
          "zsh -f -o EQUALS -o MAGIC_EQUAL_SUBST -lc 'sed --file=./dir:=ls input'",
          "x=local; sed --file=./dir:=ls input",
        ]) {
          const command = { kind: "shell" as const, text };
          expect((await prepareSystemRunMutableFileBinding({ command, cwd, env })).ok, text).toBe(
            false,
          );
        }
        for (const text of [
          "zsh -f -o EQUALS -lc 'sed -f \"=rules\" input'",
          "zsh -f -o EQUALS -o MAGIC_EQUAL_SUBST -lc 'sed --file=\"=rules\" input'",
          "bash -lc 'sed --file==rules input'",
          "bash -lc 'sed -f =rules input'",
        ]) {
          const binding = await bind({ kind: "shell", text }, cwd, env);
          expect(scriptPaths(binding)).toEqual([path.join(cwd, "=rules")]);
        }
        const literal = await bind(
          {
            kind: "shell",
            text: "zsh -f -o EQUALS -o MAGIC_EQUAL_SUBST -lc 'sed --file=\"./dir:=ls\" input'",
          },
          cwd,
          env,
        );
        expect(scriptPaths(literal)).toEqual([path.join(cwd, "dir:=ls")]);
      });
    },
  );

  it.runIf(process.platform !== "win32")(
    "binds the home or literal program selected by a file option",
    async () => {
      await withTempDir("approval-program-", async (cwd) => {
        const home = path.join(cwd, "home");
        const literal = path.join(cwd, "~");
        await fsp.mkdir(home);
        await fsp.mkdir(literal);
        await fsp.writeFile(path.join(cwd, "sed"), "fixture", { mode: 0o755 });
        await fsp.writeFile(path.join(cwd, "input.txt"), "data");
        for (const [word, selected, other] of [
          ["~/rules.sed", home, literal],
          ["'~/rules.sed'", literal, home],
        ] as const) {
          const file = path.join(selected, "rules.sed");
          const decoy = path.join(other, "rules.sed");
          await fsp.writeFile(file, "1p");
          await fsp.writeFile(decoy, "1p");
          const command = { kind: "shell" as const, text: "sed -f " + word + " input.txt" };
          const binding = await bind(command, cwd, { HOME: home, PATH: cwd });
          expect(scriptPaths(binding)).toEqual([file]);
          await fsp.writeFile(decoy, "1q");
          await expectRevalidation(binding, cwd);
          await fsp.writeFile(file, "1q");
          await expectRevalidation(binding, cwd, false);
        }
      });
    },
  );

  it.runIf(process.platform !== "win32")(
    "binds the program selected by command and refuses multiple files before approval",
    async () => {
      await withTempDir("approval-command-", async (cwd) => {
        const program = path.join(cwd, "one");
        await fsp.writeFile(program, "1");
        await fsp.writeFile(path.join(cwd, "two"), "1");
        const command = { kind: "shell" as const, text: "command awk -f ./one input" };
        const binding = await bind(command, cwd, { PATH: "/usr/bin:/bin" });
        expect(scriptPaths(binding)).toEqual([program]);
        await expectRevalidation(binding, cwd);
        await fsp.writeFile(program, "2");
        await expectRevalidation(binding, cwd, false);
        const multiple = await prepareSystemRunMutableFileBinding({
          command: { kind: "shell", text: "command awk -f ./one -f ./two input" },
          cwd,
          env: { PATH: "/usr/bin:/bin" },
        });
        expect(multiple).toMatchObject({
          ok: false,
          message: expect.stringContaining("single verifiable"),
        });
      });
    },
  );

  it.runIf(process.platform !== "win32")(
    "does not approve multiple sed program files by inline text alone",
    async () => {
      await withTempDir("approval-sed-", async (cwd) => {
        for (const name of ["one.sed", "two.sed"]) {
          await fsp.writeFile(path.join(cwd, name), "1p");
        }
        const command = { kind: "shell" as const, text: "sed -e 1p -f one.sed -f two.sed" };
        expect((await prepareSystemRunMutableFileBinding({ command, cwd })).ok).toBe(false);
      });
    },
  );

  it.runIf(process.platform !== "win32")(
    "distinguishes padded interpreter filenames from data in an assignment wrapper",
    async () => {
      await withTempDir("approval-python-", async (cwd) => {
        const python = path.join(cwd, "python3");
        await fsp.writeFile(python, "fixture", { mode: 0o755 });
        const file = path.join(cwd, "task.py");
        await fsp.writeFile(file, "pass\n");
        await fsp.writeFile(path.join(cwd, " -B"), "pass\n");
        const command = (args: string) => ({
          kind: "shell" as const,
          text: `bash -c 'RANDOM=2+1; ${python} ${args}'`,
        });
        for (const args of ['" -B" task.py', '-B " -B" task.py']) {
          expect(
            (await prepareSystemRunMutableFileBinding({ command: command(args), cwd })).ok,
          ).toBe(false);
        }
        const binding = await bind(command('-B task.py " data "'), cwd);
        expect(scriptPaths(binding)).toEqual([file]);
        await fsp.writeFile(file, "changed\n");
        await expectRevalidation(binding, cwd, false);
      });
    },
  );

  it.runIf(process.platform !== "win32").each(["-b", "-bo EQUALS"])(
    "tracks the option-like script chosen after Zsh %s",
    async (flags) => {
      await withTempDir("approval-zsh-", async (cwd) => {
        const zsh = path.join(cwd, "zsh");
        await fsp.writeFile(zsh, "fixture\n", { mode: 0o755 });
        const file = path.join(cwd, "-e");
        const data = path.join(cwd, "task.sh");
        await fsp.writeFile(file, "true\n");
        await fsp.writeFile(data, "true\n");
        const text = `bash -c 'RANDOM=2+1; ${zsh} -f ${flags} -e task.sh'`;
        const binding = await bind({ kind: "shell", text }, cwd);
        expect(scriptPaths(binding)).toEqual([file]);
        await fsp.writeFile(data, "false\n");
        await expectRevalidation(binding, cwd);
        await fsp.writeFile(file, "false\n");
        await expectRevalidation(binding, cwd, false);
      });
    },
  );

  it.runIf(process.platform !== "win32").each([
    ["node", "-e ' console.log(1) '"],
    ["python3", "-c 'print(1)' ' data '"],
    ["node", "--no-warnings -e ' console.log(1) '"],
    ["python3", "-B -c 'print(1)' ' data '"],
  ])("binds inline code and data to the command text for %s %s", async (program, args) => {
    const text = program + " " + args;
    await withTempDir("approval-inline-", async (cwd) => {
      await fsp.writeFile(path.join(cwd, program), "fixture\n", { mode: 0o755 });
      const binding = await bind({ kind: "shell", text }, cwd, { PATH: cwd });
      expect(scriptPaths(binding)).toEqual([]);
      await expectRevalidation(binding, cwd);
    });
  });

  it.runIf(process.platform !== "win32")(
    "distinguishes a verified shell local from a startup override",
    async () => {
      const text = "bash -c 'BASH_ENV=/dev/null; true'";
      const binding = await bind({ kind: "shell", text }, undefined, { PATH: "/bin:/usr/bin" });
      expect(
        binding.operands.some((operand) => operand.executable && operand.argv[0] === "bash"),
      ).toBe(true);
      await expectRevalidation(binding);
      for (const command of ["env BASH_ENV=/dev/null " + text, text.replace("-c", "-ac")]) {
        expect(
          (
            await prepareSystemRunMutableFileBinding({
              command: { kind: "shell", text: command },
              env: { PATH: "/bin:/usr/bin" },
            })
          ).ok,
        ).toBe(false);
      }
    },
  );

  it.runIf(process.platform !== "win32")(
    "rechecks the Bash script selected after a lone dash",
    async () => {
      await withTempDir("approval-dash-", async (cwd) => {
        const file = path.join(cwd, "task.sh");
        for (const flags of ["-", "-e -", "--"]) {
          await fsp.writeFile(file, "true\n");
          const text = `bash -c 'RANDOM=2; /bin/bash ${flags} task.sh'`;
          const binding = await bind({ kind: "shell", text }, cwd);
          expect(scriptPaths(binding)).toEqual([file]);
          await expectRevalidation(binding, cwd);
          await fsp.writeFile(file, "false\n");
          await expectRevalidation(binding, cwd, false);
        }
      });
    },
  );

  it.runIf(process.platform !== "win32")(
    "rechecks a grouped script writer and refuses a shell reading the pipe",
    async () => {
      await withTempDir("approval-pipe-", async (cwd) => {
        const file = path.join(cwd, "task.sh");
        await fsp.writeFile(file, "true\n");
        const prepare = async (text: string) => {
          const plan = await planShellAuthorization({
            command: text,
            cwd,
            shellArgv: ["bash", "-c", text],
          });
          expect(plan.ok).toBe(true);
          const segments = plan.groups.flatMap(({ candidates }) =>
            candidates.map((candidate) => candidate.sourceSegment),
          );
          return prepareSystemRunMutableFileBinding({
            command: { kind: "segments", segments },
            cwd,
          });
        };
        for (const payload of ["cat task.sh | sh", "cat task.sh |& env sh"]) {
          expect((await prepare("bash -c 'RANDOM=2; " + payload + "'")).ok).toBe(false);
          const command = { kind: "shell" as const, text: "RANDOM=2\n" + payload };
          expect((await prepareSystemRunMutableFileBinding({ command, cwd })).ok).toBe(false);
          expect(
            (await prepare('bash -c \'x="true | cat task.sh; sh"; true; ' + payload + "'")).ok,
          ).toBe(false);
        }
        const text = "bash -c 'RANDOM=2; sh task.sh | cat'";
        expect(
          (await prepareSystemRunMutableFileBinding({ command: { kind: "shell", text }, cwd })).ok,
        ).toBe(false);
        expect((await prepare(text)).ok).toBe(false);
        const binding = expectOk(await prepare("bash -c 'sh task.sh | cat'")).binding;
        expect(scriptPaths(binding)).toEqual([file]);
        await expectRevalidation(binding, cwd);
        await fsp.writeFile(file, "false\n");
        await expectRevalidation(binding, cwd, false);
      });
    },
  );

  it.runIf(process.platform !== "win32")(
    "binds the executable that runs an ordinary assignment wrapper",
    async () => {
      await withTempDir("approval-outer-", async (rawCwd) => {
        const cwd = fs.realpathSync(rawCwd);
        const bash = path.join(cwd, "bash");
        const sh = path.join(cwd, "sh");
        const script = path.join(cwd, "task.sh");
        for (const file of [bash, sh, script]) {
          await fsp.writeFile(file, "true\n", { mode: 0o755 });
        }
        for (const text of [
          `${bash} -c 'x=local; sh task.sh'`,
          "bash -c 'x=local; sh task.sh'",
          "bash -c 'x=local\nsh task.sh'",
          "bash -c 'sh task.sh; x=local'",
        ]) {
          await fsp.writeFile(bash, "true\n");
          const binding = await bind({ kind: "shell", text }, cwd, { PATH: cwd });
          expect(binding.operands.map((entry) => entry.snapshot.path).toSorted(), text).toEqual([
            bash,
            sh,
            script,
          ]);
          await fsp.writeFile(bash, "false\n");
          await expectRevalidation(binding, cwd, false);
        }
      });
    },
  );

  it.runIf(process.platform !== "win32")(
    "distinguishes unknown startup inheritance from absent and suppressed startup",
    async () => {
      await withTempDir("approval-inheritance-", async (cwd) => {
        const zsh = path.join(cwd, "zsh");
        await fsp.writeFile(zsh, "true\n", { mode: 0o755 });
        const script = path.join(cwd, "task.sh");
        await fsp.writeFile(script, "true\n");
        const command = {
          kind: "shell" as const,
          text: `/bin/bash -c 'ZDOTDIR=profile\n${zsh} task.sh'`,
        };
        expect((await prepareSystemRunMutableFileBinding({ command, cwd })).ok).toBe(false);
        expect(scriptPaths(await bind(command, cwd, {}))).toEqual([script]);
        const suppressed = {
          ...command,
          text: `/bin/bash -c 'ZDOTDIR=profile\n${zsh} -f task.sh'`,
        };
        expect(scriptPaths(await bind(suppressed, cwd))).toEqual([script]);
      });
    },
  );

  it.runIf(process.platform !== "win32")(
    "checks startup and expansion inputs before binding an assignment wrapper",
    async () => {
      await withTempDir("approval-startup-", async (cwd) => {
        const env = { PATH: `${cwd}${path.delimiter}${systemPath}` };
        await fsp.writeFile(path.join(cwd, "zsh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
        await fsp.writeFile(path.join(cwd, "=task"), "true\n");
        await fsp.writeFile(path.join(cwd, "task.sh"), "true\n");
        for (const text of [
          "bash -ac 'HOME=profile; /bin/bash --login task.sh'",
          "zsh -f -o EQUALS -c 'PATH=bin; /bin/sh =task'",
        ]) {
          const result = await prepareSystemRunMutableFileBinding({
            command: { kind: "shell", text },
            cwd,
            env,
          });
          expect(result, text).toMatchObject({
            ok: false,
            message: expect.stringContaining("cannot safely bind"),
          });
        }
        const quoted = await bind(
          { kind: "shell", text: "zsh -f -o EQUALS -c 'PATH=bin; /bin/sh \"=task\"'" },
          cwd,
          env,
        );
        expect(scriptPaths(quoted)).toEqual([path.join(cwd, "=task")]);
      });
    },
  );

  it.runIf(process.platform !== "win32")(
    "binds an explicit script interpreter after a search path change and refuses an uncertain lookup",
    async () => {
      await withTempDir("approval-path-", async (cwd) => {
        const file = path.join(cwd, "task.sh");
        await fsp.writeFile(file, "true\n");
        const unresolved = await prepareSystemRunMutableFileBinding({
          command: { kind: "shell", text: "bash -c 'PATH=bin\nonly-in-new-search-path'" },
          cwd,
        });
        expect(unresolved).toMatchObject({
          ok: false,
          message: expect.stringContaining("absolute paths"),
        });
        for (const command of [
          "bash -c 'PATH=bin\nsh task.sh'",
          "bash -c 'PATH=bin\n/usr/bin/env nice /bin/sh task.sh'",
          "zsh -c 'path=(bin); sh task.sh'",
        ]) {
          expect(
            await prepareSystemRunMutableFileBinding({
              command: { kind: "shell", text: command },
              cwd,
            }),
          ).toMatchObject({ ok: false });
        }
        for (const text of [
          "bash -c 'PATH=bin\n/bin/sh task.sh'",
          "bash -c 'PATH=bin; /bin/sh task.sh'",
          "bash -c 'PATH=bin\n/usr/bin/env /usr/bin/nice /bin/sh task.sh'",
        ]) {
          const binding = await bind({ kind: "shell", text }, cwd);
          expect(scriptPaths(binding)).toEqual([file]);
          await expectRevalidation(binding, cwd);
          await fsp.writeFile(file, "false\n");
          await expectRevalidation(binding, cwd, false);
          await fsp.writeFile(file, "true\n");
          await expectRevalidation(binding, cwd);
        }
      });
    },
  );

  it("prepares and revalidates executable approval bindings without synchronous filesystem calls", async () => {
    await withTempDir("openclaw-approval-async-", async (cwd) => {
      const executable = path.join(cwd, "approved-command");
      await fsp.writeFile(executable, "#!/bin/sh\necho approved\n", { mode: 0o755 });
      const argv = [executable];
      const resolution = await resolveCommandResolutionFromArgv(argv, cwd);
      const syncCalls = [
        vi.spyOn(fs, "statSync"),
        vi.spyOn(fs, "lstatSync"),
        vi.spyOn(fs, "accessSync"),
        vi.spyOn(fs, "realpathSync"),
        vi.spyOn(fs, "readFileSync"),
        vi.spyOn(fs, "openSync"),
      ];
      try {
        const binding = await bind(
          {
            kind: "segments",
            segments: [{ raw: executable, argv, resolution }],
            shellCommand: false,
          },
          cwd,
        );
        await expectRevalidation(binding, cwd);
        await fsp.writeFile(executable, "#!/bin/sh\necho replaced\n");
        await expectRevalidation(binding, cwd, false);
        expect(syncCalls.map((spy) => spy.mock.calls.length)).toEqual([0, 0, 0, 0, 0, 0]);
      } finally {
        syncCalls.forEach((spy) => spy.mockRestore());
      }
    });
  });
  it.runIf(process.platform !== "win32")(
    "binds protected executable identity without hashing or requiring one-shot approval",
    async () => {
      vi.spyOn(mutableFilePolicy, "pathLooksMutableForShellPayload").mockResolvedValue(false);
      for (const text of [
        "bash -c 'x=local; /bin/ls -- *.ts'",
        "bash -c '/bin/ls -- *.ts; x=local; /bin/ls'",
      ]) {
        const data = await bind({ kind: "shell", text });
        expect(scriptPaths(data)).toEqual([]);
        await expectRevalidation(data);
      }
      const binding = await bind({ kind: "shell", text: "ls *.ts" }, undefined, { PATH: "/bin" });
      expect(binding.operands).toEqual([
        expect.objectContaining({
          kind: "identity",
          executable: true,
          argv: ["ls", "*.ts"],
          snapshot: { argvIndex: 0, path: fs.realpathSync("/bin/ls") },
          pathSearch: expect.objectContaining({ path: "/bin" }),
        }),
      ]);
      const reads = vi.spyOn(fsp, "readFile");
      await expectRevalidation(binding);
      expect(reads).not.toHaveBeenCalled();
      reads.mockRestore();
      const approval = expectOk(
        await prepareSystemRunMutableFileApproval({ command: "/bin/ls *.ts" }),
      );
      expect(approval.requiresOneShot).toBe(false);
      const access = fsp.access;
      vi.spyOn(fsp, "access").mockImplementation(async (target, mode) => {
        if (target === "/bin/ls") {
          throw new Error("synthetic executable unavailable");
        }
        return access(target, mode);
      });
      await expectRevalidation(binding, undefined, false);
    },
  );

  it.runIf(process.platform !== "win32")(
    "denies protected executable resolution drift after preparation",
    async () => {
      vi.spyOn(mutableFilePolicy, "pathLooksMutableForShellPayload").mockResolvedValue(false);
      const resolution = await commandResolution.resolveCommandResolutionFromArgv(
        ["ls"],
        undefined,
        {
          PATH: "/bin:/usr/bin",
        },
      );
      if (!resolution) {
        throw new Error("expected executable resolution");
      }
      const resolve = vi
        .spyOn(commandResolution, "resolveCommandResolutionFromArgv")
        .mockResolvedValue(resolution);
      const binding = await bind(
        { kind: "segments", segments: [{ argv: ["ls", "*.ts"], raw: "ls *.ts", resolution }] },
        undefined,
        { PATH: "/bin:/usr/bin" },
      );
      resolve.mockResolvedValue({
        ...resolution,
        execution: { ...resolution.execution, resolvedRealPath: "/synthetic/changed/ls" },
      });
      await expectRevalidation(binding, undefined, false);
      expect(resolve).toHaveBeenLastCalledWith(
        ["ls", "*.ts"],
        undefined,
        expect.objectContaining({ PATH: "/bin:/usr/bin" }),
        process.platform,
        { useCache: false },
      );
    },
  );

  it.runIf(process.platform !== "win32").each([
    { options: ["zsh", "-bo", "badpattern"], selected: "-x" },
    { options: ["mksh", "+"], selected: "-x" },
    { options: ["zsh", "-o", "SH_OPTION_LETTERS", "-b"], selected: "later.sh" },
    { options: ["zsh", "--sh-option-letters", "-b"], selected: "later.sh" },
    { options: ["zsh", "-o", "shoptionletters", "+o", "shoptionletters", "-b"], selected: "-x" },
  ])("tracks only the script selected after $options", async ({ options, selected }) => {
    await withTempDir("openclaw-shell-operand-", async (rawCwd) => {
      const cwd = fs.realpathSync(rawCwd);
      const script = path.join(cwd, selected);
      const other = path.join(cwd, selected === "-x" ? "later.sh" : "-x");
      fs.writeFileSync(script, "# initial");
      fs.writeFileSync(other, "");
      fs.writeFileSync(path.join(cwd, "badpattern"), "");
      const argv = [...options, "-x", "later.sh"];
      const binding = await bind({ kind: "argv", argv }, cwd);
      expect(scriptPaths(binding)).toEqual([script]);
      fs.writeFileSync(other, "# changed");
      await expectRevalidation(binding, cwd);
      fs.writeFileSync(script, "# changed");
      await expectRevalidation(binding, cwd, false);
      fs.writeFileSync(script, "# initial");
      await expectRevalidation(binding, cwd);
    });
  });

  it.runIf(process.platform !== "win32").each(["command", "exec", "command --"])(
    "rechecks the script behind %s while retaining the launcher",
    async (prefix) => {
      await withTempDir("openclaw-builtin-script-", async (rawCwd) => {
        const cwd = fs.realpathSync(rawCwd);
        const script = path.join(cwd, "-x");
        fs.writeFileSync(script, "# initial");
        const binding = await bind({ kind: "shell", text: prefix + " /bin/sh - -x report" }, cwd);
        expect(scriptPaths(binding)).toEqual([script]);
        expect(
          binding.operands.some((op) => op.executable && op.invocationPath === "/bin/sh"),
        ).toBe(true);
        fs.writeFileSync(script, "# changed");
        await expectRevalidation(binding, cwd, false);
        fs.writeFileSync(script, "# initial");
        await expectRevalidation(binding, cwd);
      });
    },
  );

  it.runIf(process.platform !== "win32")(
    "binds localized output for review without trusting a translated script or payload",
    async () => {
      for (const text of ['printf %s $"two words"', 'echo $"text"']) {
        const binding = await bind({ kind: "shell", text });
        await expectRevalidation(binding);
      }
      for (const text of ['sh $"script"', 'sh -c $"true"', 'printf %s $"text" $HOME']) {
        const command = { kind: "shell", text } as const;
        expect((await prepareSystemRunMutableFileBinding({ command })).ok, text).toBe(false);
      }
    },
  );

  it.runIf(process.platform !== "win32")(
    "rechecks literal scripts during approval with and without redirects",
    async () => {
      await withTempDir("exec-literal-script-", async (root) => {
        const cwd = fs.realpathSync(root);
        fs.writeFileSync(path.join(cwd, "input.txt"), "data");
        for (const [text, file] of [
          ["sh $ -c true", "$"],
          ["bash -lc 'sh $ -c true'", "$"],
          ["bash -lc 'sh \"$\" -c true'", "$"],
          ["bash -lc 'sh report.sh > report.log'", "report.sh"],
          ["bash -lc 'command env /bin/sh ./report.sh >report.log'", "report.sh"],
          ["bash -lc 'command env env /bin/sh ./report.sh >report.log'", "report.sh"],
          ["bash -lc 'env env -C . /bin/sh ./report.sh >report.log'", "report.sh"],
          ["bash -lc 'env -u LANG env -C ./ env --chdir=. /bin/sh report.sh >out'", "report.sh"],
          ["bash -lc 'command env -C . /bin/sh ./report.sh >report.log'", "report.sh"],
          ["bash -lc 'exec /usr/bin/env -- env -uLANG -C ./ /bin/sh report.sh >out'", "report.sh"],
          ["bash -lc 'ruby -w ./report.rb ./input.txt >report.log'", "report.rb"],
          ["bash -lc 'ruby -wE UTF-8 ./report.rb ./input.txt >report.log'", "report.rb"],
          ["bash -lc 'ruby -wEUTF-8 report.rb input.txt >out'", "report.rb"],
          ["bash -lc 'ruby -KE report.rb input.txt >out'", "report.rb"],
          ["bash -lc 'ruby -i.bak -p ./report.rb ./input.txt >report.log'", "report.rb"],
          ["bash -lc 'ruby -pi report.rb input.txt >out'", "report.rb"],
          ["bash -lc 'ruby -pi.bak -E UTF-8 -- report.rb input.txt >out'", "report.rb"],
          ["bash -lc 'ruby -0 -n ./report.rb ./input.txt >report.log'", "report.rb"],
          ["bash -lc 'ruby3.4 -n0044w report.rb input.txt >out'", "report.rb"],
          ["bash -lc 'ruby -0W0n -aF, report.rb input.txt >out'", "report.rb"],
          ["bash -lc 'ruby -0777nKu report.rb input.txt >out'", "report.rb"],
          ["bash -lc 'ruby -w0n -E UTF-8 -- report.rb input.txt >out'", "report.rb"],
          ["bash -lc 'ruby3.4 -w ./report.rb ./input.txt >report.log'", "report.rb"],
          ["bash -lc 'ruby3.4 -w report.rb -r >out'", "report.rb"],
          ["bash -lc 'ruby34 --yjit-log -E UTF-8 -- report.rb input.txt >out'", "report.rb"],
          ["bash -lc 'ruby --yjit-log report.rb input.txt >out'", "report.rb"],
          ["bash -lc 'ruby --yjit-log=jit.log report.rb input.txt >out'", "report.rb"],
          ["bash -lc 'ruby --yjit ./report.rb ./input.txt >report.log'", "report.rb"],
          ["bash -lc 'ruby --yjit -E UTF-8 -- report.rb input.txt >out'", "report.rb"],
          ["bash -lc 'ruby --jit report.rb input.txt >out'", "report.rb"],
          ["bash -lc 'ruby --yjit-call-threshold=2 report.rb input.txt >out'", "report.rb"],
          ["bash -lc 'ruby -W0 -- report.rb input.txt >out'", "report.rb"],
          ["bash -lc 'ruby -E UTF-8 -w report.rb input.txt >out'", "report.rb"],
          ["bash -lc 'ruby --disable-gems --verbose report.rb input.txt >out'", "report.rb"],
          ["bash -lc 'exec /usr/bin/env -- /bin/sh ./report.sh >report.log'", "report.sh"],
          [
            "bash -lc 'node --max-old-space-size=512 ./report.js ./input.txt >report.log'",
            "report.js",
          ],
          [
            "bash -lc 'command env node --max_semi_space_size=16 -- report.js input.txt >out'",
            "report.js",
          ],
          ["bash -lc 'node --no-warnings ./report.js ./input.txt >report.log'", "report.js"],
          ["bash -lc 'node --experimental-quic ./report.js input.txt >report.log'", "report.js"],
          ["bash -lc 'node --no-experimental-quic ./report.js input.txt >report.log'", "report.js"],
          ["bash -lc 'node --no_experimental_quic=false -- report.js >out'", "report.js"],
          [
            "bash -lc 'node --title input.txt --experimental_quic=true -- report.js >out'",
            "report.js",
          ],
          ["bash -lc 'node --check ./report.js >lint.txt'", "report.js"],
          ["bash -lc 'node --log-ic ./report.js >report.log'", "report.js"],
          ["bash -lc 'node --log_ic --logfile=other.js ./report.js >out'", "report.js"],
          ["bash -lc 'node --logfile other.js ./report.js >out'", "other.js"],
          ["bash -lc 'node --test --no-test ./report.js >report.log'", "report.js"],
          ["bash -lc 'node --test ./report.test.js > report.tap'", "report.test.js"],
          ["bash -lc 'node --test=true ./report.test.js >report.log'", "report.test.js"],
          [
            "bash -lc 'node --test --test-isolation none --test=input.txt -- report.js >out'",
            "report.js",
          ],
          [
            "bash -lc 'node --test --no-warnings=true ./report.test.js >report.log'",
            "report.test.js",
          ],
          [
            "bash -lc 'node --trace_warnings=false --test --test-force-exit=true -- report.js >out'",
            "report.js",
          ],
          ["bash -lc 'node --no-warnings=input.txt ./report.js input.txt >out'", "report.js"],
          [
            "bash -lc 'node --test --experimental-test-snapshots ./report.test.js >report.log'",
            "report.test.js",
          ],
          [
            "bash -lc 'node --experimental_test_snapshots=true --test -- report.test.js >out'",
            "report.test.js",
          ],
          [
            "bash -lc 'node --test --test-isolation=none --test-reporter=spec report.js >out'",
            "report.js",
          ],
          ["bash -lc 'node --test --test-force-exit --test-shard 1/1 report.js >out'", "report.js"],
          [
            "bash -lc 'node --experimental-test-isolation process --test --test-reporter=tap --test-reporter-destination stdout report.js >out'",
            "report.js",
          ],
          [
            "bash -lc 'node --experimental-test-coverage --test --test-coverage-exclude other.js --test-coverage-lines 0 report.js >out'",
            "report.js",
          ],
          [
            "bash -lc 'node --test --test-name-pattern report --test-skip-pattern=slow --test-timeout=2000 --test-concurrency 1 report.js >out'",
            "report.js",
          ],
          ["bash -lc 'node --test-only --test report.js >out'", "report.js"],
          [
            "bash -lc 'node --test --test-reporter=tap -- \"daily report.js\" >out'",
            "daily report.js",
          ],
          ["bash -lc 'node ./report.js --test input.txt >out'", "report.js"],
          ["bash -lc 'node --input-type=module --check ./report.js >lint.txt'", "report.js"],
          ["bash -lc 'node --experimental-default-type=module ./report.js >out'", "report.js"],
          ["bash -lc 'node --experimental_default_type commonjs ./report >out'", "report.js"],
          ["bash -lc 'node --napi-modules ./report.js >report.log'", "report.js"],
          ["bash -lc 'node --heap-snapshot-on-oom ./report.js >report.log'", "report.js"],
          ["bash -lc 'node --enable-etw-stack-walking ./report.js >report.log'", "report.js"],
          ["bash -lc 'node24 --no_enable_etw_stack_walking report.js input.txt >out'", "report.js"],
          ["bash -lc 'node --experimental-wasi-unstable-preview1 ./report.js >out'", "report.js"],
          ["bash -lc 'node --experimental_dtls -- report.js input.txt >out'", "report.js"],
          [
            "bash -lc 'node --experimental-ffi --no-insecure-http-parser report.js >out'",
            "report.js",
          ],
          ["bash -lc 'node --enable-fips ./report.js >report.log'", "report.js"],
          ["bash -lc 'node --force-fips ./report.js >report.log'", "report.js"],
          [
            "bash -lc 'node --enable-fips-indicator-events --force-fips=strict -- report.js >out'",
            "report.js",
          ],
          ["bash -lc 'node --no-force-fips ./report.js >report.log'", "report.js"],
          ["bash -lc 'node ./report.js --check >report.log'", "report.js"],
          ["bash -lc 'php -nl ./report.php >lint.txt'", "report.php"],
          ["bash -lc 'php -nlf ./report.php >lint.txt'", "report.php"],
          ["bash -lc 'node --icu-data-dir=./icu ./report.js input.txt >out'", "report.js"],
          ["bash -lc 'node --icu-data-dir ./icu ./report.js input.txt >out'", "report.js"],
          ["bash -lc 'node24 ./report.js ./input.txt >out'", "report.js"],
          ["bash -lc 'node24.16 ./report ./input.txt >out'", "report.js"],
          ["bash -lc 'node24 ./report.js --prof-process isolate.log >out'", "report.js"],
          ["bash -lc 'node inspect ./report.js input.txt >out'", "report.js"],
          ["bash -lc 'node ./inspect input.txt >out'", "inspect"],
          ["bash -lc 'node -- inspect -- ./report.js >out'", "report.js"],
          ["bash -lc 'node24 inspect --port=9238 --no-warnings report.js >out'", "report.js"],
          ["bash -lc 'node report.js inspect input.txt >out'", "report.js"],
          ["bash -lc 'node __prof_process input.txt >out'", "__prof_process"],
          ["bash -lc 'node24 --no-warnings __v8_options >out'", "__v8_options"],
          ["bash -lc 'nodejs __completion_bash >out'", "__completion_bash"],
          ["bash -lc 'node -- --prof-process input.txt >out'", "--prof-process"],
          ["bash -lc 'node --experimental-shadow-realm ./report.js input.txt >out'", "report.js"],
          ["bash -lc 'node --no-experimental_shadow_realm -- report.js >out'", "report.js"],
          ["bash -lc 'node --harmony-shadow-realm report.js input.txt >out'", "report.js"],
          ["bash -lc 'node --permission --allow-fs-read=. ./report.js >out'", "report.js"],
          [
            "bash -lc 'node --permission --allow-fs-read input.txt --allow-fs-write . -- report.js --completion-bash >out'",
            "report.js",
          ],
          ["bash -lc 'node --inspect ./report.js ./input.txt >report.log'", "report.js"],
          ["bash -lc 'node --inspect=127.0.0.1:0 report.js input.txt >out'", "report.js"],
          ["bash -lc 'node --node-memory-debug report.js input.txt >out'", "report.js"],
          ["bash -lc 'node --stack-trace-limit 20 ./report.js input.txt >out'", "report.js"],
          ["bash -lc 'node -C development ./report input.txt >out'", "report.js"],
          [
            "bash -lc 'node --experimental-transform-types ./report.ts ./input.txt >report.log'",
            "report.ts",
          ],
          [
            "bash -lc 'node --experimental-modules --no-experimental-sqlite --preserve-symlinks-main report.js input.txt >out'",
            "report.js",
          ],
          [
            "bash -lc 'node --no-network-family-autoselection ./report.js ./input.txt >report.log'",
            "report.js",
          ],
          ["bash -lc 'node --webstorage report.js input.txt >out'", "report.js"],
          [
            "bash -lc 'node --dns-result-order ipv4first ./report.js ./input.txt >report.log'",
            "report.js",
          ],
          [
            "bash -lc 'node --dns-result-order=verbatim --max-http-header-size 2048 report.js input.txt >out'",
            "report.js",
          ],
          ["bash -lc 'node --jitless ./report.js ./input.txt >report.log'", "report.js"],
          ["bash -lc 'node --trace-opt ./report.js >report.log'", "report.js"],
          ["bash -lc 'node --trace-turbo ./report.js >report.log'", "report.js"],
          [
            "bash -lc 'node --print-opt-code --print-opt-code-filter=buildReport ./report.js >out'",
            "report.js",
          ],
          [
            "bash -lc 'node --print-bytecode --print_bytecode_filter=input.txt report.js >out'",
            "report.js",
          ],
          ["bash -lc 'node --print-builtin-code-filter=main report.js >out'", "report.js"],
          ["bash -lc 'node --print-wasm-code-function-index=1 report.js >out'", "report.js"],
          [
            "bash -lc 'node --trace-turbo --trace-turbo-filter=buildReport ./report.js >out'",
            "report.js",
          ],
          [
            "bash -lc 'node --trace-turbo-filter alternate.js ./report.js input.txt >out'",
            "alternate.js",
          ],
          [
            "bash -lc 'node --trace-turbo-path=. --trace_turbo_filter=alternate.js ./report.js input.txt >out'",
            "report.js",
          ],
          ["bash -lc 'node --trace-duplicate-threshold-kb=0 report.js >out'", "report.js"],
          ["bash -lc 'node --trace-allocation-stack-interval=-1 report.js >out'", "report.js"],
          ["bash -lc 'node --trace-turbo-graph ./report.js >report.log'", "report.js"],
          ["bash -lc 'node --trace-turbo-scheduled ./report.js input.txt >out'", "report.js"],
          ["bash -lc 'node --trace_baseline --notrace-regexp-parser report.js >out'", "report.js"],
          ["bash -lc 'node --trace-gc-object-stats ./report.js input.txt >out'", "report.js"],
          ["bash -lc 'node --trace-gc-freelists ./report.js >out'", "report.js"],
          [
            "bash -lc 'node --trace_gc_freelists_verbose --trace-gc-heap-layout --no-trace-gc-heap-layout-ignore-minor-gc -- report.js input.txt >out'",
            "report.js",
          ],
          [
            "bash -lc 'node --trace_deopt --trace-file-names --notrace-opt -- report.js input.txt >out'",
            "report.js",
          ],
          ["bash -lc 'node --no-opt --no-lazy --no-addons report.js input.txt >out'", "report.js"],
          ["bash -lc 'node --enable-source-maps ./report.js ./input.txt >report.log'", "report.js"],
          ["bash -lc 'node --cpu-prof ./report.js ./input.txt >report.log'", "report.js"],
          [
            "bash -lc 'node --heap-prof --heap-prof-name report.heapprofile --heap-prof-dir=. -- report.js input.txt >out'",
            "report.js",
          ],
          [
            "bash -lc 'node --trace-event-categories node ./report.js ./input.txt >report.log'",
            "report.js",
          ],
          [
            "bash -lc 'node --trace-event-file-pattern trace.json --trace-event-categories=node -- ./report.js input.txt >out'",
            "report.js",
          ],
          [
            "bash -lc 'node --trace-uncaught --no-trace-warnings ./report input.txt >out'",
            "report.js",
          ],
          [
            "bash -lc 'node --trace-warnings --no-deprecation -- report.js input.txt \"$PWD\" >out'",
            "report.js",
          ],
          ["bash -lc 'python3 -B report.py input.txt >report.log'", "report.py"],
          ["bash -lc 'python3 -BW ignore -- report.py input.txt -c >report.log'", "report.py"],
          ["bash -lc 'python3 -W ignore report.py input.txt \"$LANG\" >report.log'", "report.py"],
          ['bash -lc \'sh >"report log" "job>name.sh" 2>&1\'', "job>name.sh"],
          ["bash -lc '<input sh $ >>report.log'", "$"],
          ["bash -lc 'sh \"2\">report.log'", "2"],
          ["bash -lc 'sh 2>&1>report.log report.sh; # daily'", "report.sh"],
          ["bash -lc '# daily\nsh report~daily.sh > report.log # done\n# end'", "report~daily.sh"],
          ["bash -lc 'LANG=C >report.log LC_ALL=C sh report.sh --label~daily'", "report.sh"],
          ["bash -lc 'LANG+=C sh report.sh >report.log'", "report.sh"],
          ["bash -lc 'command env LANG=C /bin/sh report.sh >report.log'", "report.sh"],
          ["bash -lc 'env LANG+=C sh report.sh >report.log'", "report.sh"],
          ["bash -lc 'env DAILY-TAG=ok sh report.sh >report.log'", "report.sh"],
          ["bash -lc 'env LANG=C DAILY-TAG=ok sh report=daily >report.log'", "report=daily"],
          ["bash -lc 'env -- a.b=value=more 9key=x sh report.sh >report.log'", "report.sh"],
          ["bash -lc 'sh report+=daily >report.log'", "report+=daily"],
          ["bash -lc 'sh report.sh --label=~daily group:~daily >report.log'", "report.sh"],
          ["bash -lc 'env PATH=/bin /bin/sh report.sh >report.log'", "report.sh"],
          ["bash -lc 'env PATH=/bin /usr/bin/env /bin/sh report.sh >report.log'", "report.sh"],
          [`bash -lc 'env -i /bin/sh "${cwd}/report.sh" >report.log'`, "report.sh"],
          [`bash -lc 'env -i -u LANG /bin/sh "${cwd}/report.sh" >report.log'`, "report.sh"],
          ["bash -lc 'env -u LANG sh ./report.sh >report.log'", "report.sh"],
          ["bash -lc 'env -uLC_ALL --unset=LANG -- sh report.sh >report.log'", "report.sh"],
          ["bash -lc 'env --unset=LANG -i -- /bin/sh report.sh >~/report.log'", "report.sh"],
          ["bash -lc 'env -iuLANG -u PATH /bin/sh report.sh >report.log'", "report.sh"],
          ["bash -lc 'env --ignore-environment LANG=C /bin/sh report.sh >report.log'", "report.sh"],
          ["bash -lc 'env -C . -i -- /bin/sh report.sh >report.log'", "report.sh"],
          ["bash -lc 'env -iC . /bin/sh report.sh >report.log'", "report.sh"],
          ["bash -lc 'env -iC./ /bin/sh report.sh >report.log'", "report.sh"],
          ["bash -lc 'env -C . /bin/sh report.sh >report.log'", "report.sh"],
          ["bash -lc 'env -C ./ /bin/sh report.sh >report.log'", "report.sh"],
          ["bash -lc 'env --chdir=./. /bin/sh report.sh >report.log'", "report.sh"],
          ["bash -lc 'sh >! report.sh'", "report.sh"],
          ["bash -lc 'sh \"report.sh \" > report.log'", "report.sh "],
          ["bash -lc '\"./daily.sh \" > report.log'", "daily.sh "],
        ] as const) {
          const script = path.join(cwd, file);
          fs.writeFileSync(script, "true");
          const binding = await bind({ kind: "shell", text }, cwd);
          expect(scriptPaths(binding), text).toEqual([script]);
          if (file === "report.sh ") {
            fs.writeFileSync(script.trimEnd(), "echo other");
          }
          await expectRevalidation(binding, cwd);
          fs.writeFileSync(script, "false");
          await expectRevalidation(binding, cwd, false);
        }
      });
    },
  );

  it.runIf(process.platform !== "win32")(
    "binds the PHP entry independently of script flags and data files",
    async () => {
      await withTempDir("exec-php-", async (root) => {
        const cwd = fs.realpathSync(root);
        const script = path.join(cwd, "report.php");
        const data = path.join(cwd, "input.txt");
        for (const invocation of [
          "php ./report.php -compact",
          "php -n ./report.php -ccustom.ini",
          "php ./report.php -- -c",
          "php ./report.php -c -d",
          "php ./report.php --rf strlen",
          "php --rf strlen ./report.php",
          "php -f ./report.php -- -compact",
          "php -f ./report.php -- -c",
          "php -f ./report.php -- -ccustom.ini",
          "php -n --file report.php -- -d",
          "php -f./report.php",
          "php -f=report.php",
          "php -nf=report.php -- -c",
          "php --file=./report.php",
          "php -f report.php label -c",
          "/usr/bin/php8.4 ./report.php",
          "php8 --file=report.php -- -m",
          "php8.4 ./report.php --modules",
          "php8.4 ./report.php --ini",
          "php -n ./report.php --info",
          "php -n ./report.php -v",
          "php -n ./report.php -h",
          "php -n ./report.php --syntax-check",
          "php -nl ./report.php --",
        ]) {
          const line = `${invocation} input.txt`;
          for (const command of [
            { kind: "argv", argv: line.split(" ") },
            { kind: "shell", text: `bash -lc '${line} >out'` },
          ] as const) {
            fs.writeFileSync(script, "original");
            fs.writeFileSync(data, "data");
            const binding = await bind(command, cwd);
            expect(scriptPaths(binding), line).toEqual([script]);
            fs.writeFileSync(data, "revised");
            await expectRevalidation(binding, cwd);
            fs.writeFileSync(script, "updated");
            await expectRevalidation(binding, cwd, false);
          }
        }
      });
    },
  );

  it.runIf(process.platform !== "win32")(
    "rechecks each explicit Node test and PHP lint input without binding unrelated files",
    async () => {
      await withTempDir("exec-file-list-", async (root) => {
        const cwd = fs.realpathSync(root);
        const write = (file: string, value: string) =>
          fs.writeFileSync(path.join(cwd, file), value);
        const checkFiles = async (
          command: Parameters<typeof bind>[0],
          files: readonly string[],
        ) => {
          for (const file of files) {
            write(file, "original");
          }
          write("extra.test.js", "before");
          const binding = await bind(command, cwd);
          write("extra.test.js", "after");
          await expectRevalidation(binding, cwd);
          for (const file of files) {
            write(file, "updated");
            await expectRevalidation(binding, cwd, false);
            write(file, "original");
          }
        };
        for (const options of [
          "--test",
          "--test=true",
          "--test --no-test --test",
          "--test --no-warnings=true",
          "--test --test-force-exit",
          "--test --",
        ]) {
          await checkFiles(
            { kind: "shell", text: `bash -lc 'node ${options} ./one.test.js ./two.test.js >out'` },
            ["one.test.js", "two.test.js"],
          );
        }
        await checkFiles(
          {
            kind: "shell",
            text: "bash -lc 'node --test --no-test --log-ic report.js extra.test.js >out'",
          },
          ["report.js"],
        );
        await checkFiles(
          {
            kind: "argv",
            argv: ["bash", "-lc", "env node --test -- one.test.js two.test.js three.test.js >out"],
          },
          ["one.test.js", "two.test.js", "three.test.js"],
        );
        for (const [invocation, files] of [
          ["php -n -l first.php second.php", ["first.php", "second.php"]],
          ["php8.4 -n --syntax-check first.php -second.php", ["first.php", "-second.php"]],
          ["php -nlf first.php second.php third.php", ["first.php", "second.php", "third.php"]],
          ["php --syntax-check=1 first.php second.php", ["first.php", "second.php"]],
          ["php --file=first.php -l second.php", ["first.php", "second.php"]],
        ] as const) {
          await checkFiles({ kind: "argv", argv: invocation.split(" ") }, files);
          await checkFiles(
            { kind: "shell", text: `bash -lc '${invocation} -- extra.test.js >lint.log'` },
            files,
          );
        }
      });
    },
  );

  it.runIf(process.platform !== "win32")(
    "rechecks literal scripts next to redirects in login shell argv",
    async () => {
      await withTempDir("exec-argv-redirect-", async (root) => {
        const cwd = fs.realpathSync(root);
        fs.writeFileSync(path.join(cwd, "a\\qb.sh"), "true");
        fs.writeFileSync(path.join(cwd, "aqb.sh"), "false");
        for (const [shell, word] of [
          ["bash", "$'a\\qb.sh'"],
          ["sh", "$'aqb.sh'"],
        ] as const) {
          expect(
            await prepareSystemRunMutableFileBinding({
              command: { kind: "argv", argv: [shell, "-lc", "sh " + word + " >report.log"] },
              cwd,
            }),
          ).toMatchObject({ ok: false, message: expect.stringContaining("ordinary quotes") });
        }
        for (const [shell, payload, file] of [
          ["zsh", "sh >! report.log report.sh", "report.sh"],
          ["bash", "sh $'report.sh' >report.log", "report.sh"],
          ["bash", "sh ./re$'\\x70ort'.sh \"$LANG\" >report.log", "report.sh"],
          ["bash", "sh $'report\\056sh' >report.log", "report.sh"],
          ["bash", "sh report.sh $'a\\qb' >report.log", "report.sh"],
          ["bash", "sh report.sh >~/logs/report.log", "report.sh"],
          ["zsh", "sh > ~/logs/report.log report.sh", "report.sh"],
          ["bash", "sh daily\u00a0report.sh > ~/report.log", "daily\u00a0report.sh"],
          ["bash", "sh report.sh >report.lo?", "report.sh"],
          ["zsh", "sh >>! report.log report.sh", "report.sh"],
          ["bash", "sh $>report.log", "$"],
          ["bash", "sh report.sh $>>report.log", "report.sh"],
          ["bash", "sh $<input", "$"],
          ["bash", "sh $&>report.log", "$"],
          ["dash", 'sh report.sh "&>" >report.log 2>&1', "report.sh"],
          ["dash", "sh 12>report.log second.sh", "12"],
          ["bash", "sh 12>report.log second.sh", "second.sh"],
          ["zsh", "sh report.sh &>>report.log", "report.sh"],
          ["bash", "sh >report.log $;", "$"],
          ["bash", 'sh "cost $ report.sh" >report.log', "cost $ report.sh"],
          ["zsh", 'sh report.sh "cost $ today" >report.log', "report.sh"],
          ["bash", 'sh report.sh >"cost $ today.log"', "report.sh"],
          ["bash", 'sh report.sh >"$PWD/report.log"', "report.sh"],
          ["bash", 'sh ./report.sh "$LANG" >report.log', "report.sh"],
          ["zsh", 'sh >report.log report.sh "--label=${LANG:-daily}"', "report.sh"],
          ["bash", 'env -u LANG sh report.sh "$PWD" >"$PWD/report.log"', "report.sh"],
          ["bash", 'LC_ALL=C command sh report.sh "$(printf daily)" >report.log', "report.sh"],
          ["zsh", 'sh report.sh >"$PWD/report.log" # daily', "report.sh"],
          ["zsh", 'sh >$PWD/report.log "report#1.sh" # daily', "report#1.sh"],
          ["bash", "sh >$PWD/report.log report.sh", "report.sh"],
          ["bash", 'sh report.sh >"${PWD}/report.log"', "report.sh"],
          ["bash", 'sh report.sh "$(<input)" >report.log', "report.sh"],
          ["bash", 'sh report.sh "`<input`" >report.log', "report.sh"],
          ["bash", 'sh report.sh >"$(<destination)"', "report.sh"],
          ["zsh", 'sh >"$(< "log name")" report.sh', "report.sh"],
          ["bash", 'sh >"$(printf report.log)" report.sh', "report.sh"],
          ["bash", 'sh report.sh >"`printf report.log`"', "report.sh"],
          ["bash", "sh >$'daily log' report.sh", "report.sh"],
          ["bash", 'sh >"$(printf "%s" daily.log)" report.sh 2>&1', "report.sh"],
          ["zsh", "sh report.sh \\\n  >report.log", "report.sh"],
          ["bash", 'sh "rep\\\nort.sh" >report.log', "report.sh"],
          ["bash", "sh 1\\\n>report.log rep\\\nort.sh", "report.sh"],
          ["zsh", "sh 1\\\n>report.log report.sh", "1"],
          ["bash", 'sh "cost$.sh" >report.log', "cost$.sh"],
          ["bash", "sh daily\u00a0report.sh >report.log", "daily\u00a0report.sh"],
          ["zsh", "sh report.sh daily\u2009label >report.log", "report.sh"],
          ["bash", "sh report.sh >daily\u3000report.log", "report.sh"],
          ["bash", "sh >report.log daily\\ ", "daily "],
          ["zsh", "sh daily\rreport.sh >report.log", "daily\rreport.sh"],
          ["bash", "sh daily}report.sh >report.log", "daily}report.sh"],
          ["bash", "sh report.sh >report.log; # daily\u2028label", "report.sh"],
          ["zsh", "sh report.sh >report.log; \\\n", "report.sh"],
          ["bash", 'sh report.sh ">"\u00a0', "report.sh"],
        ] as const) {
          const script = path.join(cwd, file);
          fs.writeFileSync(script, "true");
          const binding = await bind({ kind: "argv", argv: [shell, "-lc", payload] }, cwd);
          expect(scriptPaths(binding), payload).toEqual([script]);
          await expectRevalidation(binding, cwd);
          fs.writeFileSync(script, "false");
          await expectRevalidation(binding, cwd, false);
        }
      });
    },
  );

  it("rechecks the directory and script selected by a redirected env command", async () => {
    await withTempDir("exec-report-", async (root) => {
      const cwd = fs.realpathSync(root);
      const dir = path.join(cwd, "sub");
      const file = path.join(dir, "report.sh");
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(cwd, "report.sh"), "echo neighbor");
      const checkScript = async (prefix: string) => {
        const command = {
          kind: "argv" as const,
          argv: ["bash", "-lc", `${prefix} /bin/sh ./report.sh >out`],
        };
        fs.writeFileSync(file, "echo original");
        const binding = await bind(command, cwd);
        expect(scriptPaths(binding), prefix).toEqual([file]);
        await expectRevalidation(binding, cwd);
        fs.writeFileSync(file, "echo revised");
        await expectRevalidation(binding, cwd, false);
      };
      for (const prefix of [
        `/usr/bin/env -C "${dir.replaceAll("\\", "/")}"`,
        "env --chdir=sub",
        "env -C ignored -C sub",
        "env -C . env -C sub",
        "command env -Csub",
        "command env -C sub LANG=C",
        "command env -C sub LANG=C LC_ALL=C",
        "exec env -Csub LC_ALL=C",
        "command env env -C sub",
      ]) {
        await checkScript(prefix);
      }
      await withMockedPlatform("win32", async () => {
        await checkScript("env -Csub");
        await checkScript("command env -C sub");
        await checkScript("command env -Csub");
        await checkScript("builtin command env -Csub");
        await checkScript("builtin command env -Csub LANG=C");
        await checkScript("exec env -Csub");
        for (const prefix of [
          "command -p env",
          "exec -c env",
          "command env -C sub Path=./bin",
          "command ".repeat(MAX_DISPATCH_WRAPPER_DEPTH + 1),
        ]) {
          const argv = ["bash", "-lc", `${prefix} sh ./report.sh >out`];
          const result = await prepareSystemRunMutableFileBinding({
            command: { kind: "argv", argv },
            cwd,
          });
          expect(result.ok, prefix).toBe(false);
        }
      });
      const command = {
        kind: "argv" as const,
        argv: ["bash", "-lc", "env -C sub /bin/sh ./report.sh >out"],
      };
      const binding = await bind(command, cwd);
      fs.renameSync(dir, path.join(cwd, "previous"));
      fs.mkdirSync(dir);
      fs.writeFileSync(file, "echo revised");
      await expectRevalidation(binding, cwd, false);
      await expectRevalidation(await bind(command, cwd), cwd);
    });
  });

  it("rechecks a quoted Windows test path passed through Bash", async () => {
    await withTempDir("exec-node-test-", async (root) => {
      const cwd = fs.realpathSync(root);
      const file = String.raw`reports\report.test.js`;
      const script = path.join(cwd, file);
      const command = {
        kind: "argv" as const,
        argv: ["bash.exe", "-lc", `node --test "${file}" >test.log`],
      };
      fs.mkdirSync(path.dirname(script), { recursive: true });
      fs.writeFileSync(script, "true");
      await withMockedPlatform("linux", async () => {
        expect(await prepareSystemRunMutableFileBinding({ command, cwd })).toMatchObject({
          ok: false,
          message:
            "SYSTEM_RUN_DENIED: approval cannot safely bind this interpreter/runtime command",
        });
      });
      await withMockedPlatform("win32", async () => {
        const binding = await bind(command, cwd);
        expect(scriptPaths(binding)).toEqual([script]);
        await expectRevalidation(binding, cwd);
        fs.writeFileSync(script, "false");
        await expectRevalidation(binding, cwd, false);
      });
    });
  });

  it("binds a literal MSYS drive directory only for an installed Git shell", async () => {
    await withTempDir("exec-drive-", async (root) => {
      const cwd = fs.realpathSync(root);
      const shell = path.join(cwd, "Git", "bin", "bash.exe");
      const other = path.join(cwd, "bash.exe");
      for (const file of [
        shell,
        other,
        path.join(cwd, "Git", "cmd", "git.exe"),
        path.join(cwd, "Git", "usr", "bin", "bash.exe"),
      ]) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, "", { mode: 0o755 });
      }
      const drivePath = process.platform === "win32" ? path.join(cwd, "reports") : "C:/reports";
      const directory = path.resolve(cwd, drivePath);
      const msys = drivePath
        .replaceAll("\\", "/")
        .replace(/^([a-z]):/iu, (_, drive: string) => "/" + drive.toLowerCase());
      const script = path.join(directory, "report.sh");
      fs.mkdirSync(directory, { recursive: true });
      using roots = vi.spyOn(windowsInstallRoots, "getWindowsProgramFilesRoots");
      roots.mockReturnValue([cwd]);
      await withMockedPlatform("win32", async () => {
        const command = (launcher: string, dir: string) => ({
          kind: "argv" as const,
          argv: [launcher, "-lc", 'env -C "' + dir + '" sh ./report.sh >out'],
        });
        const env = { Path: `${path.dirname(shell)};.` };
        const bare = command("bash.exe", msys);
        const gateway = {
          kind: "shell" as const,
          text: `bash.exe -lc "env -C '${msys}' sh ./report.sh >out"`,
        };
        const stream = async ({ argv }: typeof bare) => ({
          kind: "segments" as const,
          shellCommand: false,
          segments: [
            {
              raw: argv.join(" "),
              argv,
              sourceArgv: argv,
              resolution: await resolveCommandResolutionFromArgv(argv, cwd, env),
            },
          ],
        });
        for (const invocation of [
          command(shell, msys),
          bare,
          await stream(bare),
          gateway,
          await stream(command("./Git/bin/bash.exe", msys)),
        ]) {
          fs.writeFileSync(script, "echo report");
          using syncLookup = vi.spyOn(windowsSpawn, "resolveWindowsExecutablePath");
          const binding = await bind(invocation, cwd, env);
          expect(scriptPaths(binding)).toEqual([script]);
          const recheck = (search = env) =>
            revalidateSystemRunMutableFileBinding({ binding, cwd, env: search });
          await expect(recheck()).resolves.toEqual({ ok: true });
          expect(syncLookup).not.toHaveBeenCalled();
          {
            using selection = vi.spyOn(windowsExecutablePath, "resolveWindowsExecutablePathAsync");
            selection.mockResolvedValue(other);
            const changed = await prepareSystemRunMutableFileBinding({
              command: invocation,
              cwd,
              env,
            });
            if (invocation === gateway) {
              expect(changed.ok).toBe(true);
              await expect(recheck()).resolves.toEqual({ ok: true });
            } else {
              expect(changed).toEqual({ ok: false, message: APPROVAL_CWD_CHANGE_DENIED_MESSAGE });
              await expect(recheck()).resolves.toMatchObject({
                ok: false,
                message: APPROVAL_SCRIPT_OPERAND_DRIFT_DENIED_MESSAGE,
              });
            }
          }
          if (invocation === bare || invocation === gateway) {
            await expect(recheck({ Path: cwd })).resolves.toMatchObject({ ok: false });
          }
          fs.writeFileSync(script, "echo changed");
          await expect(recheck()).resolves.toEqual({
            ok: false,
            message: APPROVAL_SCRIPT_OPERAND_DRIFT_DENIED_MESSAGE,
          });
        }
        for (const [unverified, search] of [
          [command(other, msys), env],
          [await stream(command("./bash.exe", msys)), env],
          [command(shell, "/reports"), env],
          [bare, { Path: `${cwd};${env.Path}` }],
          [bare, { Path: ` ${cwd};${env.Path}` }],
          [bare, { Path: `./other;${env.Path}` }],
          [bare, { Path: "" }],
        ] as const) {
          const result = await prepareSystemRunMutableFileBinding({
            command: unverified,
            cwd,
            env: search,
          });
          expect(result.ok, search.Path).toBe(false);
        }
      });
    });
  });

  it("refuses a background boundary instead of binding one redirected dash command", async () => {
    await withTempDir("exec-report-", async (cwd) => {
      fs.writeFileSync(path.join(cwd, "report.sh"), "echo report");
      for (const operator of ["&>", "&>>", "&\\\n>"]) {
        const argv = ["dash", "-lc", `sh report.sh ${operator}out sh other.sh`];
        expect(
          await prepareSystemRunMutableFileBinding({ command: { kind: "argv", argv }, cwd }),
        ).toMatchObject({ ok: false });
      }
    });
  });

  it("rechecks both scripts when a login shell computes an argument or destination", async () => {
    await withTempDir("exec-report-", async (root) => {
      const cwd = fs.realpathSync(root);
      const report = path.join(cwd, "report.sh");
      const label = path.join(cwd, "label.sh");
      for (const text of [
        'sh ./report.sh "$(sh ./label.sh)" >report.log',
        'sh >"`sh ./label.sh`" ./report.sh',
        'sh ./report.sh >"${OUTPUT:-$(sh ./label.sh)}"',
        'sh ./report.sh >"$(printf %s "$(sh ./label.sh)")"',
        'sh ./report.sh >"$(<"$(sh ./label.sh)")"',
      ]) {
        const command = { kind: "argv" as const, argv: ["bash", "-lc", text] };
        fs.writeFileSync(report, "echo report");
        fs.writeFileSync(label, "echo report.log");
        const original = await bind(command, cwd);
        await expectRevalidation(original, cwd);
        fs.writeFileSync(label, "echo daily.log");
        await expectRevalidation(original, cwd, false);
        const fresh = await bind(command, cwd);
        await expectRevalidation(fresh, cwd);
        fs.writeFileSync(report, "echo daily");
        await expectRevalidation(fresh, cwd, false);
      }
      for (const text of [
        'sh ./report.sh >"${OUTPUT:-`sh ./label.sh`}"',
        'sh ./report.sh "$(true; sh ./label.sh)" >report.log',
        'sh ./report.sh "$(sh "$LABEL")" >report.log',
        'sh ./report.sh "$(<input >other)" >report.log',
        'sh ./report.sh "$(>other)" >report.log',
        'sh ./report.sh >"$(<$(true; sh ./label.sh))"',
        "sh ./report.sh <(sh ./label.sh) >report.log",
      ]) {
        const command = { kind: "argv" as const, argv: ["bash", "-lc", text] };
        expect((await prepareSystemRunMutableFileBinding({ command, cwd })).ok, text).toBe(false);
      }
    });
  });

  it("rechecks the exact redirected script when a similar filename exists", async () => {
    await withTempDir("exec-script-name-", async (root) => {
      const cwd = fs.realpathSync(root);
      const neighbor = path.join(cwd, "daily");
      for (const [payload, file] of [
        ["sh >report.log daily\u00a0", "daily\u00a0"],
        ['sh "daily " >report.log', "daily "],
        ["sh daily. >report.log", "daily."],
      ] as const) {
        const command = { kind: "argv" as const, argv: ["bash", "-lc", payload] };
        const script = path.join(cwd, file);
        fs.writeFileSync(neighbor, "echo other");
        expect(await prepareSystemRunMutableFileBinding({ command, cwd }), payload).toMatchObject({
          ok: false,
          message: "SYSTEM_RUN_DENIED: approval requires an existing script operand",
        });
        fs.writeFileSync(script, "true");
        const binding = await bind(command, cwd);
        expect(scriptPaths(binding), payload).toEqual([script]);
        fs.writeFileSync(neighbor, "echo updated");
        await expectRevalidation(binding, cwd);
        fs.writeFileSync(script, "false");
        await expectRevalidation(binding, cwd, false);
      }
    });
  });

  it.each([
    ["./report", "report.js", ""],
    ["./app", "app/index.js", ""],
    ["./app", "app/start.js", '{"main":"./start"}'],
    ["./app", "app/start.js", '\uFEFF{"main":"./start"}'],
    ["./app", "app/index.js", '{"main":"./index.js/missing"}'],
  ])(
    "rechecks redirected node %s selecting %s with manifest %j",
    async (argument, selected, contents) => {
      await withTempDir("exec-node-entry-", async (root) => {
        const cwd = fs.realpathSync(root);
        const script = path.join(cwd, selected);
        const manifest = path.join(cwd, "app/package.json");
        fs.mkdirSync(path.dirname(script), { recursive: true });
        if (contents) {
          fs.writeFileSync(manifest, contents);
        }
        const source = "console.log(1)";
        fs.writeFileSync(script, source);
        const command = {
          kind: "shell",
          text: `bash -lc 'node --no-warnings ${argument} >report.log'`,
        } as const;
        const binding = await bind(command, cwd);
        expect(scriptPaths(binding)).toEqual([script]);
        await expectRevalidation(binding, cwd);
        fs.writeFileSync(script, "console.log(2)");
        await expectRevalidation(binding, cwd, false);
        fs.writeFileSync(script, source);
        const replacement = path.join(cwd, argument === "./report" ? "report" : "app/next.js");
        fs.writeFileSync(replacement, source);
        if (argument === "./app") {
          fs.writeFileSync(manifest, JSON.stringify({ main: "./next.js" }));
        }
        await expectRevalidation(binding, cwd, false);
        expect(scriptPaths(await bind(command, cwd))).toEqual([replacement]);
      });
    },
  );

  it.runIf(process.platform !== "win32")(
    "rechecks a retargeted Node package manifest",
    async () => {
      await withTempDir("exec-node-manifest-", async (root) => {
        const cwd = fs.realpathSync(root);
        const app = path.join(cwd, "app");
        const manifest = path.join(app, "package.json");
        fs.mkdirSync(app);
        const command = { kind: "shell", text: "bash -lc 'node ./app >report.log'" } as const;
        for (const name of ["first", "second"]) {
          fs.writeFileSync(path.join(app, name + ".js"), "console.log(1)");
          fs.writeFileSync(path.join(cwd, name + ".json"), JSON.stringify({ main: "./" + name }));
        }
        fs.symlinkSync("../first.json", manifest);
        const binding = await bind(command, cwd);
        expect(scriptPaths(binding)).toEqual([path.join(app, "first.js")]);
        await expectRevalidation(binding, cwd);
        fs.unlinkSync(manifest);
        fs.symlinkSync("../second.json", manifest);
        await expectRevalidation(binding, cwd, false);
        expect(scriptPaths(await bind(command, cwd))).toEqual([path.join(app, "second.js")]);
      });
    },
  );

  it("rejects an unreadable Node manifest instead of assuming the index file", async () => {
    await withTempDir("exec-node-invalid-", async (cwd) => {
      const app = path.join(cwd, "app");
      fs.mkdirSync(app);
      fs.writeFileSync(path.join(app, "index.js"), "console.log(1)");
      fs.writeFileSync(path.join(app, "package.json"), '{"main":');
      const command = { kind: "shell", text: "bash -lc 'node ./app >report.log'" } as const;
      expect((await prepareSystemRunMutableFileBinding({ command, cwd })).ok).toBe(false);
    });
  });

  it("rechecks a redirected Python directory's entry file before use", async () => {
    await withTempDir("exec-python-app-", async (root) => {
      const cwd = fs.realpathSync(root);
      const app = path.join(cwd, "report_app");
      const entry = path.join(app, "__main__.py");
      const command = {
        kind: "shell",
        text: "bash -lc 'python3 -B ./report_app >report.log'",
      } as const;
      fs.mkdirSync(app);
      expect((await prepareSystemRunMutableFileBinding({ command, cwd })).ok).toBe(false);
      const bytecode = path.join(app, "__main__.pyc");
      fs.writeFileSync(bytecode, "original");
      const compiled = await bind(command, cwd);
      expect(scriptPaths(compiled)).toEqual([bytecode]);
      await expectRevalidation(compiled, cwd);
      fs.writeFileSync(bytecode, "changed");
      await expectRevalidation(compiled, cwd, false);
      const updated = await bind(command, cwd);
      await expectRevalidation(updated, cwd);
      fs.mkdirSync(entry);
      expect(scriptPaths(await bind(command, cwd))).toEqual([bytecode]);
      await expectRevalidation(updated, cwd);
      fs.rmdirSync(entry);
      const neighbor = path.join(app, "__main__");
      fs.mkdirSync(neighbor);
      const windows = process.platform === "win32";
      const foreign = windows ? "so" : "pyd";
      const native = windows ? "pyd" : "so";
      const alternate = path.join(app, windows ? "__main__.pyw" : "__MAIN__.py");
      fs.writeFileSync(alternate, "print(0)");
      if (windows) {
        await expectRevalidation(updated, cwd, false);
        const windowed = await bind(command, cwd);
        expect(scriptPaths(windowed)).toEqual([alternate]);
        await expectRevalidation(windowed, cwd);
        fs.writeFileSync(alternate, "print(1)");
        await expectRevalidation(windowed, cwd, false);
        const reviewed = await bind(command, cwd);
        fs.writeFileSync(entry, "print(2)");
        await expectRevalidation(reviewed, cwd, false);
        expect(scriptPaths(await bind(command, cwd))).toEqual([entry]);
      } else if (process.platform === "darwin" && fs.existsSync(entry)) {
        await expectRevalidation(updated, cwd, false);
      } else {
        expect(scriptPaths(await bind(command, cwd))).toEqual([bytecode]);
        fs.writeFileSync(alternate, "print(1)");
        await expectRevalidation(updated, cwd);
      }
      fs.unlinkSync(alternate);
      fs.writeFileSync(path.join(app, `__main__.${foreign}`), "");
      fs.writeFileSync(path.join(neighbor, `__init__.other.${foreign}`), "");
      const windowed = path.join(neighbor, "__init__.pyw");
      if (!windows) {
        fs.writeFileSync(windowed, "");
      }
      fs.writeFileSync(entry, "changed");
      await expectRevalidation(updated, cwd, false);
      const binding = await bind(command, cwd);
      expect(scriptPaths(binding)).toEqual([entry]);
      fs.unlinkSync(bytecode);
      await expectRevalidation(binding, cwd);
      fs.writeFileSync(entry, "print(2)");
      await expectRevalidation(binding, cwd, false);
      const fresh = await bind(command, cwd);
      await expectRevalidation(fresh, cwd);
      if (!windows) {
        const stale = path.join(app, "__main__.cpython-399-x86_64-linux-gnu.so");
        fs.writeFileSync(stale, "");
        const shim = path.join(cwd, "python3.13");
        fs.writeFileSync(shim, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
        const untrusted = { ...command, text: command.text.replace("python3", "./python3.13") };
        expect((await prepareSystemRunMutableFileBinding({ command: untrusted, cwd })).ok).toBe(
          false,
        );
        if (process.platform === "linux" && fs.existsSync("/usr/bin/python3")) {
          const installed = fs.realpathSync("/usr/bin/python3");
          const minor = /^\/usr\/bin\/python3\.(\d+)$/u.exec(installed)?.[1];
          if (minor && (await commandResolution.isSystemLauncherTarget(installed, installed))) {
            const system = {
              ...command,
              text: command.text.replace("python3", "/usr/bin/python3"),
            };
            const selected = await bind(system, cwd);
            expect(scriptPaths(selected)).toEqual([entry]);
            const suffix = execFileSync(
              installed,
              ["-IBS", "-c", "import _imp; print(_imp.extension_suffixes()[0])"],
              { encoding: "utf8", env: {} },
            ).trim();
            const other = suffix.includes("aarch64") ? "x86_64" : "aarch64";
            const embedded = fs.readFileSync(installed).includes(suffix);
            for (const name of [path.join(app, "__main__"), path.join(neighbor, "__init__")]) {
              if (embedded) {
                const foreignFile = `${name}.cpython-3${minor}-${other}-linux-gnu.so`;
                fs.writeFileSync(foreignFile, "");
                await expectRevalidation(selected, cwd);
                fs.unlinkSync(foreignFile);
              }
              fs.writeFileSync(name + suffix, "");
              await expectRevalidation(selected, cwd, false);
              fs.unlinkSync(name + suffix);
            }
          }
        }
        fs.unlinkSync(stale);
      }
      for (const competing of [
        path.join(app, `__main__.${native}`),
        path.join(neighbor, `__init__.abi3.${native}`),
        path.join(neighbor, "__init__.py"),
        ...(windows ? [windowed] : []),
      ]) {
        fs.writeFileSync(competing, "");
        await expectRevalidation(fresh, cwd, false);
        expect((await prepareSystemRunMutableFileBinding({ command, cwd })).ok).toBe(false);
        fs.unlinkSync(competing);
        await expectRevalidation(fresh, cwd);
      }
      fs.renameSync(app, path.join(cwd, "previous"));
      fs.writeFileSync(app, "print(2)");
      await expectRevalidation(fresh, cwd, false);
    });
  });

  it.runIf(process.platform !== "win32")(
    "keeps redirected lookups and builtins free of script operands",
    async () => {
      for (const command of [
        "command -v sh",
        "exec",
        "/usr/bin/env -C . /bin/pwd",
        'python3 -B -c "print(1)"',
        'node -e "console.log(1)"',
        "node --no-warnings --version",
        "node --v8-options",
        "node --no-warnings --v8_options",
        "node --completion-bash",
        "node --prof-process isolate.log",
        "node --prof-process --preprocess isolate.log",
        "node24 --prof_process isolate.log",
        "node --permission --allow-fs-read . --completion_bash",
        "node --trace-warnings --no-deprecation -v",
        "node --check - < report.js",
        "node --check --input-type=module < report.js",
        "node --input-type commonjs -c - < report.js",
        "node24 --input_type module-typescript --check - < report.ts",
        "node -c --input-type=commonjs-typescript < report.ts",
        "node -c < report.js",
        "node --no-check -c --no-warnings - < report.js",
        "php -m",
        "php --modules",
        "php8.4 -nm",
        "php -mn",
        "php8 -n --modules",
        "php --ini",
        "php8.4 -n --ini",
        "php --ini=diff",
        "php -n -i",
        "php8.4 --info",
        "php -ni",
        "php -n -v",
        "php -nv",
        "php8.4 -n --version",
        "php -n -h",
        "php -nh",
        "php -n --help",
        "php -n --usage",
        "php -n --syntax-check < report.php",
        "php -nl < report.php",
        'php -n "-?"',
        "php --rf strlen",
        "php -n --rclass=Exception",
        "php --re date",
        "php --rz example",
        "php --rextinfo date",
      ]) {
        const text = `bash -lc '${command} >report.log'`;
        expect(scriptPaths(await bind({ kind: "shell", text })), text).toEqual([]);
      }
    },
  );

  it.runIf(process.platform !== "win32")(
    "distinguishes a redirected Node probe from a script or a preload",
    async () => {
      await withTempDir("exec-node-probe-", async (root) => {
        const cwd = fs.realpathSync(root);
        const script = path.join(cwd, "task.js");
        fs.writeFileSync(script, "console.log(1)");
        const command = (args: string) => ({
          kind: "shell" as const,
          text: `bash -lc 'node --no-warnings ${args} --version >out'`,
        });
        expect(scriptPaths(await bind(command("task.js"), cwd))).toEqual([script]);
        expect(scriptPaths(await bind(command("--print-opt-code-filter task.js"), cwd))).toEqual([
          script,
        ]);
        for (const args of [
          "--require task.js",
          "--",
          "missing.js",
          "missing.js task.js",
          "--unknown ./missing task.js",
          "--trace-opt --require task.js",
          "--print-opt-code-filter=task.js --require task.js",
          "--print-opt-code-filter-extra=main task.js",
          "--print-wasm-code-function-index=task.js",
          "--stack-trace-limit ./missing task.js",
          "--permission --allow-fs-read= task.js",
          "--permission --allow-fs-write -- task.js",
          "--permission --require task.js",
          "--enable-fips --require task.js",
          "--completion-bash task.js",
          "--prof-process --require task.js",
          "inspect --require task.js",
        ]) {
          expect(
            (await prepareSystemRunMutableFileBinding({ command: command(args), cwd })).ok,
            args,
          ).toBe(false);
        }
      });
    },
  );

  it.runIf(process.platform !== "win32")(
    "binds literal script operands without treating shell expansion as a file",
    async () => {
      await withTempDir("openclaw-script-expansion-", async (rawCwd) => {
        const cwd = fs.realpathSync(rawCwd);
        const script = path.join(cwd, "-x[1]");
        fs.writeFileSync(script, "# initial");
        fs.writeFileSync(path.join(cwd, "-x1"), "# sibling");
        const mapped = 'bash -c "' + '\\"'.repeat(8) + 'sh - FILE report"';
        for (const command of [
          "sh - FILE report",
          "command sh - FILE report",
          "env LANG=C /bin/sh - FILE report",
          "command env LANG=C /bin/sh - FILE report",
          "LANG=C /bin/sh - FILE report",
          mapped,
        ]) {
          const text = command.replace("FILE", "-x[1]");
          expect(
            (await prepareSystemRunMutableFileBinding({ command: { kind: "shell", text }, cwd }))
              .ok,
          ).toBe(false);
          const binding = await bind(
            { kind: "shell", text: command.replace("FILE", "'-x[1]'") },
            cwd,
          );
          expect(scriptPaths(binding)).toEqual([script]);
          fs.writeFileSync(script, "# changed");
          await expectRevalidation(binding, cwd, false);
          fs.writeFileSync(script, "# initial");
          await expectRevalidation(binding, cwd);
        }
        expect(
          scriptPaths(await bind({ kind: "argv", argv: ["sh", "-", "-x[1]", "report"] }, cwd)),
        ).toEqual([script]);
        expect(
          scriptPaths(
            await bind(
              { kind: "argv", argv: ["env", "LANG=C", "/bin/sh", "-", "-x[1]", "report"] },
              cwd,
            ),
          ),
        ).toEqual([script]);
      });
    },
  );

  it
    .runIf(process.platform !== "win32")
    .each([
      "LANG=C /bin/sh ./job.sh report",
      "LANG=C exec sh ./job.sh report",
      "command env LANG=C /bin/sh ./job.sh report",
    ])("keeps a one-time approval bound to the script in %s", async (command) => {
    await withTempDir("openclaw-script-prefix-", async (rawCwd) => {
      const cwd = fs.realpathSync(rawCwd);
      const script = path.join(cwd, "job.sh");
      fs.writeFileSync(script, "# initial");
      const plan = expectOk(await planShellAuthorization({ command, cwd }));
      const candidates = plan.groups.flatMap((group) => group.candidates);
      expect(candidates.map((c) => c.trustMode)).toEqual(["prompt-only"]);
      const segments = candidates.map((c) => c.sourceSegment);
      const binding = await bind({ kind: "segments", segments }, cwd);
      expect(scriptPaths(binding)).toEqual([script]);
      const prompt = expectOk(await prepareSystemRunMutableFileApproval({ command, cwd }));
      expect(prompt.requiresOneShot).toBe(true);
      fs.writeFileSync(script, "# changed");
      await expectRevalidation(binding, cwd, false);
      expect((await prompt.revalidate()).ok).toBe(false);
      fs.writeFileSync(script, "# initial");
      await expectRevalidation(binding, cwd);
      expect((await prompt.revalidate()).ok).toBe(true);
    });
  });

  it.runIf(process.platform !== "win32")(
    "retains the outer shell when binding a selected script from a wrapper payload",
    async () => {
      await withTempDir("openclaw-outer-shell-", async (rawCwd) => {
        const cwd = fs.realpathSync(rawCwd);
        const env = { PATH: cwd + path.delimiter + "/bin:/usr/bin" };
        const outer = path.join(cwd, "bash");
        const script = path.join(cwd, "-x");
        fs.writeFileSync(outer, "# initial", { mode: 0o755 });
        fs.writeFileSync(script, "# initial");
        const command = "bash -c 'sh - -x report'";
        const plan = expectOk(await planShellAuthorization({ command, cwd, env }));
        const segments = plan.groups.flatMap((group) =>
          group.candidates.map((c) => c.sourceSegment),
        );
        const bindings = [
          await bind({ kind: "shell", text: command }, cwd, env),
          await bind({ kind: "segments", segments }, cwd, env),
        ];
        const direct = await bind({ kind: "shell", text: "sh - -x report" }, cwd, env);
        for (const target of [outer, script]) {
          fs.writeFileSync(target, "# changed");
          for (const binding of bindings) {
            await expectRevalidation(binding, cwd, false);
          }
          await expectRevalidation(direct, cwd, target === outer);
          fs.writeFileSync(target, "# initial");
          for (const binding of bindings) {
            await expectRevalidation(binding, cwd);
          }
        }
      });
    },
  );

  it.runIf(process.platform !== "win32")(
    "declines an environment dispatch with an unbound launcher or changed directory",
    async () => {
      await withTempDir("openclaw-env-chain-", async (cwd) => {
        fs.mkdirSync(path.join(cwd, "sub", "dir"), { recursive: true });
        fs.symlinkSync("sub/dir", path.join(cwd, "link"));
        for (const file of ["sh", "sub/sh", "job.sh", "sub/job.sh", "nice"]) {
          fs.writeFileSync(path.join(cwd, file), "# " + file, { mode: 0o755 });
        }
        fs.symlinkSync("/bin/sh", path.join(cwd, "sh "));
        for (const text of [
          "/usr/bin/nice './sh ' ./job.sh",
          "command env LANG=C ./nice /bin/sh ./job.sh",
          "command env -Csub /bin/sh ./job.sh",
          "command env -C sub -v /bin/sh ./job.sh",
          "command env -v -C sub /bin/sh ./job.sh",
          "command env -S '-C sub -v' /bin/sh ./job.sh",
          "command env LANG=C ./link/../sh ./job.sh",
          "./link/../sh ./job.sh",
        ]) {
          const result = await prepareSystemRunMutableFileApproval({ command: text, cwd });
          expect(result.ok, text).toBe(false);
        }
      });
    },
  );

  it.runIf(process.platform !== "win32")(
    "allows command lookup but refuses dispatch without a script binding",
    async () => {
      await withTempDir("openclaw-command-dispatch-", async (cwd) => {
        fs.writeFileSync(path.join(cwd, "-x"), "# selected");
        const prepare = (command: string) => prepareSystemRunMutableFileApproval({ command, cwd });
        for (const flags of ["-v", "-V", "-p -v", "-pV", "-vp", "-p -V --"]) {
          const text = `command ${flags} git`;
          expectOk(await prepare(text));
          await bind({ kind: "shell", text }, cwd, { PATH: cwd });
        }
        for (const text of ["command -p /bin/sh - -x -v", "command -p -- /bin/sh - -x -V"]) {
          expect(await prepare(text)).toMatchObject({
            ok: false,
            message: expect.stringMatching(/command.*absolute.*working directory/),
          });
        }
      });
    },
  );

  it.runIf(process.platform !== "win32")(
    "does not pin a trimmed shell neighbor for an env script",
    async () => {
      await withTempDir("openclaw-env-selected-", async (cwd) => {
        fs.writeFileSync(path.join(cwd, "-x"), "# selected");
        fs.writeFileSync(path.join(cwd, "sh"), "# neighbor", { mode: 0o755 });
        fs.writeFileSync(path.join(cwd, "sh "), "# literal", { mode: 0o755 });
        const prepare = (command: string) => prepareSystemRunMutableFileApproval({ command, cwd });
        expect((await prepare("env './sh ' - -x report")).ok).toBe(false);
        const plain = expectOk(await prepare("env ./sh - -x report"));
        fs.writeFileSync(path.join(cwd, "sh "), "# changed");
        expect((await plain.revalidate()).ok).toBe(true);
        fs.writeFileSync(path.join(cwd, "sh"), "# changed");
        expect((await plain.revalidate()).ok).toBe(false);
      });
    },
  );

  it.runIf(process.platform !== "win32").each([
    { name: "sh", args: ["./job.sh", "report"] },
    { name: "pwsh", args: ["-NoProfile", "-File", "./job.ps1", "report"] },
  ])(
    "rechecks $name behind a modified env invocation separately from its script",
    async ({ name, args }) => {
      await withTempDir("openclaw-env-launcher-", async (cwd) => {
        const launcher = path.join(cwd, name);
        fs.writeFileSync(launcher, "# initial", { mode: 0o755 });
        fs.writeFileSync(path.join(cwd, name === "sh" ? "job.sh" : "job.ps1"), "# script");
        fs.writeFileSync(launcher + " ", "# distinct", { mode: 0o755 });
        const ambiguous = ["env", "LANG=C", `./${name} `, ...args];
        const ambiguousResolution = await resolveCommandResolutionFromArgv(ambiguous, cwd);
        expect(
          (
            await prepareSystemRunExecutableIdentityBinding({
              cwd,
              segments: [
                { argv: ambiguous, raw: ambiguous.join(" "), resolution: ambiguousResolution },
              ],
              shellCommand: false,
            })
          ).ok,
        ).toBe(false);
        const argv = ["env", "LANG=C", `./${name}`, ...args];
        const command = `command ${argv.join(" ")}`;
        const approval = expectOk(await prepareSystemRunMutableFileApproval({ command, cwd }));
        const resolution = await resolveCommandResolutionFromArgv(argv, cwd);
        const direct = expectOk(
          await prepareSystemRunExecutableIdentityBinding({
            cwd,
            segments: [{ argv, raw: argv.join(" "), resolution }],
            shellCommand: false,
          }),
        );
        fs.writeFileSync(launcher, "# changed");
        expect((await approval.revalidate()).ok).toBe(false);
        await expectRevalidation(direct.binding, cwd, false);
        fs.writeFileSync(launcher, "# initial");
        expect((await approval.revalidate()).ok).toBe(true);
        await expectRevalidation(direct.binding, cwd);
      });
    },
  );

  it.runIf(process.platform !== "win32")(
    "declines approval when a prefix changes shell lookup or startup",
    async () => {
      await withTempDir("openclaw-shell-lookup-", async (cwd) => {
        fs.writeFileSync(path.join(cwd, "job.sh"), "# initial");
        for (const command of [
          "PATH=./bin:/bin exec sh ./job.sh report",
          "command env PATH=./bin:/bin sh ./job.sh report",
          "BASH_ENV=profile /bin/bash ./job.sh",
          "env ENV=profile /bin/bash ./job.sh",
          "command env BASH_ENV=profile /bin/bash ./job.sh",
          "bash -lc 'BASH_ENV+=profile /bin/bash ./job.sh >report.log'",
          "bash -lc 'PATH+=:/bin sh ./job.sh >report.log'",
          "bash -lc 'env DAILY-TAG=ok BASH_ENV=profile /bin/bash ./job.sh >report.log'",
          "bash -lc 'env DAILY-TAG=ok PATH=/bin sh ./job.sh >report.log'",
          "bash -lc 'env PATH=/bin /usr/bin/env sh ./job.sh >report.log'",
          "bash -lc 'env PATH=/bin /usr/bin/env /usr/bin/env sh ./job.sh >report.log'",
          "bash -lc 'env -i sh ./job.sh >report.log'",
          "bash -lc 'env -iC . sh ./job.sh >report.log'",
          "bash -lc 'env -iC sub /bin/sh ./job.sh >report.log'",
          "bash -lc 'env -i -u LANG sh ./job.sh >report.log'",
          "bash -lc 'env -u PATH sh ./job.sh >report.log'",
          "bash -lc 'env -iuLANG sh ./job.sh >report.log'",
          "bash -lc 'env -i -u LANG -C sub /bin/sh ./job.sh >report.log'",
          "bash -lc 'sh ~/job.sh >~/report.log'",
          "bash -lc 'env -i /usr/bin/env sh ./job.sh >report.log'",
          "bash -lc 'env -i BASH_ENV=profile /bin/bash ./job.sh >report.log'",
          "sh ./job.sh ~/report",
        ]) {
          expect((await prepareSystemRunMutableFileApproval({ command, cwd })).ok, command).toBe(
            false,
          );
        }
        expect(
          scriptPaths(await bind({ kind: "shell", text: "sh ./job.sh report~" }, cwd)),
        ).toEqual([fs.realpathSync(path.join(cwd, "job.sh"))]);
      });
    },
  );

  it.runIf(process.platform !== "win32")(
    "explains how to retry a missing explicit shell before asking for approval",
    async () => {
      await withTempDir("openclaw-missing-shell-", async (cwd) => {
        fs.writeFileSync(path.join(cwd, "job.sh"), "# inert");
        expect(
          await prepareSystemRunMutableFileApproval({ command: "./missing/sh ./job.sh", cwd }),
        ).toMatchObject({
          ok: false,
          message: expect.stringMatching(
            /absolute executable path.*working directory.*no approval request/i,
          ),
        });
      });
    },
  );

  it.runIf(process.platform !== "win32")(
    "requires literal words through the script operand",
    async () => {
      await withTempDir("openclaw-script-words-", async (rawCwd) => {
        const cwd = fs.realpathSync(rawCwd);
        for (const name of ["pipefail", "pipefail2", "-x", "-x[1]", "-x'[1]'"]) {
          fs.writeFileSync(path.join(cwd, name), "# inert");
        }
        for (const text of [
          "bash -o pipefail* - -x report",
          "command bash -o pipefail* - -x report",
          "command bash -o pipefail* -c 'echo okay'",
          "bash -o pipefail* -c 'sh - -x report'",
          "/bin/bash -o pipefail* -c 'echo okay'",
          "bash -o pipefail*",
          "sh - -x'[1]' report",
        ]) {
          expect(
            await prepareSystemRunMutableFileBinding({ command: { kind: "shell", text }, cwd }),
            text,
          ).toMatchObject({ ok: false });
        }
        for (const text of [
          "bash -o 'pipefail' - -x report",
          "bash -o 'pipefail' -c 'sh - -x report'",
          "sh - -x pipefail*",
        ]) {
          expect(scriptPaths(await bind({ kind: "shell", text }, cwd))).toEqual([
            path.join(cwd, "-x"),
          ]);
        }
        for (const text of ["/bin/echo pipefail*", "/bin/bash -c 'echo okay' pipefail*"]) {
          expect(scriptPaths(await bind({ kind: "shell", text }, cwd))).toEqual([]);
        }
      });
    },
  );

  it.runIf(process.platform !== "win32")("refuses ambiguous shell script snapshots", async () => {
    await withTempDir("openclaw-shell-operand-", async (cwd) => {
      fs.writeFileSync(path.join(cwd, "-x"), "");
      fs.mkdirSync(path.join(cwd, "sub", "dir"), { recursive: true });
      fs.writeFileSync(path.join(cwd, "sub", "-x"), "# other");
      fs.symlinkSync("sub/dir", path.join(cwd, "-link"));
      for (const argv of [
        ["sh", "-", " -x"],
        ["sh", "-", "-link/../-x"],
        ["bash", "-x", "--", "-link/../-x", "report"],
        ["bash", "-x", "./-link/../-x", "report"],
        ["bash", "-lc", 'sh - "./-x " > report.log'],
        ["bash", "-lc", "sh - ./-link/../-x > report.log"],
        ["bash", "-lc", "env -C ./-link/.. /bin/sh ./-x > report.log"],
        ["bash", "-lc", 'env -C "$PWD/sub" /bin/sh ./-x > report.log'],
        ["bash", "-lc", "env env -C . env -u PATH sh ./-x > report.log"],
        ["bash", "-lc", "command env -C . env PATH=./bin sh ./-x > report.log"],
        ["bash", "-lc", "command env env BASH_ENV=profile /bin/bash ./-x > report.log"],
        ["bash", "-lc", "exec env -C . LANG=C ENV=profile /bin/sh ./-x > report.log"],
        ["bash", "-lc", "command env LANG=C -C . /bin/sh ./-x > report.log"],
        ["bash", "-lc", "command -p env /bin/sh ./-x > report.log"],
        ["bash", "-lc", "exec -c env /bin/sh ./-x > report.log"],
        ["bash", "-lc", "env -C . /bin/sh ./-x"],
      ]) {
        await expect(
          prepareSystemRunMutableFileBinding({
            cwd,
            command: { kind: "argv", argv },
          }),
        ).resolves.toMatchObject({ ok: false });
      }
    });
  });

  it("binds every script in a compound command and detects drift", async () => {
    await withTempDir("openclaw-system-run-binding-", async (rawCwd) => {
      const cwd = fs.realpathSync(rawCwd);
      const first = path.join(cwd, "first.sh");
      const second = path.join(cwd, "second.py");
      fs.writeFileSync(first, "#!/bin/sh\necho first\n");
      fs.writeFileSync(second, "print('second')\n");
      const command = { kind: "shell" as const, text: "sh first.sh && python3 second.py" };
      const binding = await bind(command, cwd);

      expect(scriptPaths(binding)).toEqual([first, second]);
      await expectRevalidation(binding, cwd);

      fs.writeFileSync(second, "print('changed')\n");
      await expectRevalidation(binding, cwd, false);
    });
  });

  it.runIf(process.platform !== "win32")(
    "binds a plain script payload behind a login shell and leaves other payloads unbound",
    async () => {
      await withTempDir("openclaw-system-run-login-", async (rawCwd) => {
        const cwd = fs.realpathSync(rawCwd);
        const script = path.join(cwd, "report.sh");
        fs.writeFileSync(script, "#!/bin/sh\necho report\n", { mode: 0o755 });
        fs.mkdirSync(path.join(cwd, "sub"));
        const command = { kind: "shell" as const, text: "/bin/bash -lc 'sh sub/../report.sh'" };
        const parent = await bind(command, cwd);
        const direct = await bind({ kind: "shell", text: "./sub/../report.sh" }, cwd);
        await expectRevalidation(direct, cwd);
        expect(scriptPaths(parent)).toEqual([script]);
        await expectRevalidation(parent, cwd);
        fs.rmdirSync(path.join(cwd, "sub"));
        fs.mkdirSync(path.join(cwd, "child", "nested"), { recursive: true });
        fs.symlinkSync("child/nested", path.join(cwd, "sub"));
        await expectRevalidation(parent, cwd, false);
        await expectRevalidation(direct, cwd, false);
        expect((await prepareSystemRunMutableFileBinding({ command, cwd })).ok).toBe(false);
        fs.unlinkSync(path.join(cwd, "sub"));
        fs.mkdirSync(path.join(cwd, "sub"));
        await expectRevalidation(parent, cwd);
        await expectRevalidation(direct, cwd);
        const dispatched = await bind(
          { kind: "shell", text: "/bin/bash -lc 'x=local; command sed -f ./report.sh input'" },
          cwd,
        );
        expect(scriptPaths(dispatched)).toEqual([script]);
        await expectRevalidation(dispatched, cwd);
        const assigned = await bind(
          { kind: "shell", text: "/bin/bash -lc 'x=local; sh report.sh'" },
          cwd,
        );
        expect(scriptPaths(assigned)).toEqual([script]);
        await expectRevalidation(assigned, cwd);
        const binding = await bind({ kind: "shell", text: "/bin/bash -lc ./report.sh" }, cwd);
        const local = await bind(
          { kind: "shell", text: "/bin/bash -lc 'x=local\n./report.sh'" },
          cwd,
        );
        expect(scriptPaths(local)).toEqual([script]);
        await expectRevalidation(local, cwd);
        expect(scriptPaths(binding)).toEqual([script]);
        for (const payload of ["bash -o pipe* report.sh", "bash *.sh | head", "ls | bash *.sh"]) {
          const uncertain = { kind: "shell" as const, text: `/bin/bash -lc '${payload}'` };
          expect(
            (await prepareSystemRunMutableFileBinding({ command: uncertain, cwd })).ok,
            payload,
          ).toBe(false);
        }
        expect(
          scriptPaths(
            await bind({ kind: "shell", text: "/bin/bash -lc 'bash report.sh *.txt'" }, cwd),
          ),
        ).toEqual([script]);
        await expectRevalidation(binding, cwd);
        fs.writeFileSync(script, "#!/bin/sh\necho changed\n");
        await expectRevalidation(parent, cwd, false);
        await expectRevalidation(binding, cwd, false);

        await expectRevalidation(dispatched, cwd, false);
        await expectRevalidation(assigned, cwd, false);
        await expectRevalidation(local, cwd, false);
        for (const payload of [
          "rg x | head",
          "ls *.txt | head",
          "ls | head *.txt",
          "cd a && pnpm test",
          "pnpm test",
          "git status",
          "/bin/ls ~/Downloads",
          "/bin/ls ~/Downloads/*.txt",
        ]) {
          const unbound = await bind({ kind: "shell", text: `/bin/bash -lc '${payload}'` }, cwd);
          expect(scriptPaths(unbound), payload).toEqual([]);
        }
      });
    },
  );

  it.each([
    ["direct", "./direct.sh", "direct.sh", "direct.sh"],
    ["wrapper", "env WRAPPED=1 ./wrapped.sh", "wrapped.sh", "wrapped.sh"],
    ["native", "./native-tool --version", "native-tool", "native-tool"],
    ["path", "workspace-tool", "bin/workspace-tool", "bin/workspace-tool"],
    ["path-shim", "python payload.py", "bin/python", "payload.py"],
    ["explicit-shim", "./python payload.py", "python", "python"],
  ])("binds %s executables and rejects drift", async (kind, command, file, mutate) => {
    await withTempDir("openclaw-system-run-binding-", async (rawCwd) => {
      const cwd = fs.realpathSync(rawCwd);
      const executable = path.join(cwd, file);
      fs.mkdirSync(path.dirname(executable), { recursive: true });
      if (kind === "native") {
        fs.copyFileSync(process.execPath, executable);
        fs.chmodSync(executable, 0o755);
      } else {
        fs.writeFileSync(
          executable,
          kind.endsWith("shim") ? '#!/bin/sh\nexec python3 "$@"\n' : "#!/bin/sh\necho approved\n",
          { mode: 0o755 },
        );
      }
      if (kind.endsWith("shim")) {
        fs.writeFileSync(path.join(cwd, "payload.py"), "print('approved')\n");
      }
      const binding = await bind(
        { kind: "shell", text: command },
        cwd,
        kind.startsWith("path")
          ? {
              ...process.env,
              PATH: path.join(cwd, "bin") + path.delimiter + (process.env.PATH ?? ""),
            }
          : undefined,
      );
      const operands = binding.operands;
      if (kind === "wrapper") {
        expect(operands.map((operand) => operand.snapshot.path)).toContain(
          fs.realpathSync(executable),
        );
      } else if (kind === "direct" || kind === "native") {
        expect(
          operands.filter((operand) =>
            kind === "native" ? operand.executable : !operand.executable,
          ),
        ).toHaveLength(1);
      } else {
        expect(operands).toHaveLength(kind === "path" ? 1 : 2);
      }
      await expectRevalidation(binding, cwd);
      if (kind === "native") {
        fs.appendFileSync(executable, Buffer.from([0]));
      } else {
        fs.writeFileSync(
          path.join(cwd, mutate),
          kind === "path-shim"
            ? "print('changed')\n"
            : kind === "explicit-shim"
              ? '#!/bin/sh\nexec python3 -I "$@"\n'
              : "#!/bin/sh\necho changed\n",
          { mode: 0o755 },
        );
      }
      await expectRevalidation(binding, cwd, false);
    });
  });

  it("refuses commands whose executable or loading inputs cannot be bound", async () => {
    await withTempDir("openclaw-system-run-refusal-", async (cwd) => {
      const files = {
        "init.sh": "echo init\n",
        "job.sh": "echo job\n",
        "loaded.sh": "echo loaded\n",
        "loader.ts": "export {};\n",
        "app.ts": "console.log('app');\n",
        "first.php": "<?php echo 1;",
        "sub/script.sh": "echo sub\n",
        "loader.js": "module.exports = {};\n",
        "payload.sh": "echo payload\n",
        "-se": "echo positional\n",
      };
      for (const [file, bytes] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
        fs.writeFileSync(path.join(cwd, file), bytes, {
          mode: file === "payload.sh" ? 0o755 : 0o644,
        });
      }
      const positionalArgument = await bind(
        { kind: "argv", argv: ["bash", "job.sh", "-secret"] },
        cwd,
      );
      expect(scriptPaths(positionalArgument)).toEqual([path.join(cwd, "job.sh")]);
      for (const end of ["--", "-"]) {
        const afterOptions = await bind(
          { kind: "argv", argv: ["bash", end, "-se", "job.sh"] },
          cwd,
        );
        expect(scriptPaths(afterOptions)).toEqual([path.join(cwd, "-se")]);
      }
      const cannotBind = "SYSTEM_RUN_DENIED: approval cannot safely bind ";
      const startup = cannotBind + "shell startup files";
      const environment = cannotBind + "shell startup environment";
      const runtime = cannotBind + "runtime code-loading or cwd options";
      const multiple = "SYSTEM_RUN_DENIED: approval requires a single verifiable program file";
      const interpreter = cannotBind + "this interpreter/runtime command";
      const dispatch =
        cannotBind +
        "dispatch cwd options. Retry the executable directly by absolute path with an explicit working directory.";
      const cases: Array<[input: string | string[], message: string | null, startupEnv?: boolean]> =
        [
          [["sh", "-s", "job.sh"], startup],
          [["zsh", "-o", "SHIN_STDIN", "-", "job.sh"], startup],
          [["zsh", "+o", "NO_STDIN", "--", "job.sh"], startup],
          [["zsh", "--l-ogin", "-", "job.sh"], startup],
          [["zsh", "+o", "NO_LOGIN", "-", "job.sh"], startup],
          [["bash", "-se", "job.sh"], startup],
          [["bash", "-es", "job.sh"], startup],
          [["bash", "-ls", "job.sh"], startup],
          [["bash", "-lse", "job.sh"], startup],
          ["bash --rcfile init.sh -i job.sh", startup],
          [["bash", "-O", "extglob", "-i", "job.sh"], startup],
          [["bash", "--rcfile", "init.sh", "-c", "echo ok"], startup],
          [["bash", "-i", "job.sh"], startup],
          [["bash", "-c", "source loaded.sh"], null],
          [["bash", "-c", "echo ok; source loaded.sh"], null],
          [["env", "BASH_ENV=loaded.sh", "bash", "-c", "echo ok"], environment],
          [["env", "-SBASH_ENV=loaded.sh", "bash", "-c", "echo ok"], environment],
          ["bash -c 'echo ok'", environment, true],
          [["node", "--env-file=approved.env", "app.js"], null],
          [["bash", "-c", "sh < payload.sh"], null],
          ["cat payload.sh | sh", cannotBind + "shell pipelines"],
          ["command source loaded.sh", cannotBind + "shell source operands"],
          [["bun", "--preload", "loader.ts", "app.ts"], runtime],
          [["ruby", "-S", "app.rb"], null],
          [["perl", "-S", "app.pl"], null],
          [["ruby", "--require=loader.rb", "app.rb"], null],
          [["ruby", "-Csub", "app.rb"], null],
          ["bash -lc 'ruby -w -r./loader.js job.sh >out'", null],
          ["bash -lc 'ruby3.4 --yjit-log -r./loader.js job.sh >out'", null],
          ["bash -lc 'ruby -0nr./loader.js job.sh loader.js >out'", null],
          ["bash -lc 'ruby -pi.bak -r./loader.js job.sh loader.js >out'", null],
          ["bash -lc 'ruby -01234 -n job.sh loader.js >out'", null],
          ["bash -lc 'ruby --yjit-unknown job.sh loader.js >out'", null],
          [["php", "-d", "auto_prepend_file=loader.php", "app.php"], runtime],
          ["bash -lc 'php -n < app.php >out'", null],
          ["bash -lc 'php -nl - >out'", null],
          ["bash -lc 'php -n -l first.php - >out'", multiple],
          ["bash -lc 'php -nl --file=first.php - >out'", multiple],
          [
            "bash -lc 'php -nl first.php missing.php >out'",
            "SYSTEM_RUN_DENIED: approval requires an existing script operand",
          ],
          ["bash -lc 'node - < app.js >out'", interpreter],
          ["bash -lc 'node --no-experimental-quic-other app.ts >out'", interpreter],
          ["bash -lc 'node --experimental-wasi-unstable-preview1-other app.ts >out'", interpreter],
          ["bash -lc 'node --test --no-experimental-test-snapshots app.ts >out'", interpreter],
          ["bash -lc 'node --test --no-warnings-other=true app.ts >out'", interpreter],
          ["bash -lc 'node --test --trace-opt=false app.ts >out'", interpreter],
          ["bash -lc 'node --log-ic=false app.ts >out'", interpreter],
          ["bash -lc 'node --log-ic-extra app.ts >out'", interpreter],
          ["bash -lc 'node --test --no-test --require loader.js app.ts >out'", interpreter],
          [
            "bash -lc 'node --trace-turbo-filter=app.ts --require loader.js app.ts >out'",
            interpreter,
          ],
          ["bash -lc 'node --trace-turbo-filter-extra=app.ts app.ts >out'", interpreter],
          ["bash -lc 'node --trace-duplicate-threshold-kb loader.js app.ts >out'", interpreter],
          ["bash -lc 'node --trace-allocation-stack-interval=loader.js app.ts >out'", interpreter],
          ["bash -lc 'node --trace-turbo-extra app.ts >out'", interpreter],
          ["bash -lc 'node --trace-turbo-graph --require loader.js app.ts >out'", interpreter],
          ["bash -lc 'node --trace-gc-freelists=false app.ts >out'", interpreter],
          ["bash -lc 'node --trace-gc-object-stats-extra app.ts >out'", interpreter],
          ["bash -lc 'node --trace-gc-object-stats --require loader.js app.ts >out'", interpreter],
          ["bash -lc 'node --enable-etw-stack-walking=false app.ts >out'", interpreter],
          ["bash -lc 'node --heap-snapshot-on-oom=false app.ts >out'", interpreter],
          ["bash -lc 'node --experimental-default-type=unknown loader.js >out'", interpreter],
          [
            "bash -lc 'node --experimental-default-type=module loader >out'",
            "SYSTEM_RUN_DENIED: approval requires an existing script operand",
          ],
          [
            "bash -lc 'node --enable-etw-stack-walking --require ./loader.js app.ts >out'",
            interpreter,
          ],
          ["bash -lc 'node --test --prof=true app.ts >out'", interpreter],
          ["bash -lc 'node --test --no-warnings=true loader.js \"*.js\" >out'", interpreter],
          ["bash -lc 'node --experimental-quic --require loader.js app.ts >out'", interpreter],
          ["bash -lc 'node --test >out'", interpreter],
          ["bash -lc 'node --test=true >out'", interpreter],
          ["bash -lc 'node --test=true loader.js - >out'", interpreter],
          ["bash -lc 'node inspect --test=true app.ts >out'", interpreter],
          ["bash -lc 'node --test -- >out'", interpreter],
          ["bash -lc 'node --test -- loader.js \"{a,b}.js\" app.ts >out'", interpreter],
          ["bash -lc 'node --test -- loader.js -se app.ts >out'", interpreter],
          [
            "bash -lc 'node --test loader.js missing.js app.ts >out'",
            "SYSTEM_RUN_DENIED: approval requires an existing script operand",
          ],
          [
            "bash -lc 'node --test loader.js sub >out'",
            "SYSTEM_RUN_DENIED: approval requires a file script operand",
          ],
          ["bash -lc 'node --test --test-shard=1/1 >out'", interpreter],
          [
            "bash -lc 'node --test --test-reporter=tap --test-reporter-destination app.ts >out'",
            interpreter,
          ],
          [
            "bash -lc 'node --test --test-isolation none --test-reporter loader.js app.ts >out'",
            interpreter,
          ],
          ["bash -lc 'node --test \"*.js\" >out'", interpreter],
          ["bash -lc 'node --test \"{loader,other}.js\" >out'", interpreter],
          ["bash -lc 'node --test --require loader.js app.ts >out'", interpreter],
          ["bash -lc 'node --test --test-reporter=./loader.js app.ts >out'", interpreter],
          [
            "bash -lc 'node --test sub >out'",
            "SYSTEM_RUN_DENIED: approval requires a file script operand",
          ],
          [
            "bash -lc 'node --test loader >out'",
            "SYSTEM_RUN_DENIED: approval requires an existing script operand",
          ],
          ["bash -lc 'node --title=--check - < app.js >out'", interpreter],
          ["bash -lc 'node --check --no-check - < app.js >out'", interpreter],
          ["bash -lc 'node --check --require loader.js - < app.js >out'", interpreter],
          ["bash -lc 'node --check --input-type=invalid < app.js >out'", interpreter],
          [
            "bash -lc 'node --input-type module --check --import loader.js - < app.js >out'",
            interpreter,
          ],
          ["bash -lc 'node --input-type=module --check --no-check - < app.js >out'", interpreter],
          ["bash -lc 'php -c input.ini app.php -- -c input.txt >out'", runtime],
          ["bash -lc 'php -ccustom.ini app.php >out'", runtime],
          ["bash -lc 'php8.4 -c input.ini -m >out'", runtime],
          ["bash -lc 'php --modules -d precision=10 >out'", runtime],
          ["bash -lc 'php --ini --php-ini=input.ini >out'", runtime],
          ["bash -lc 'php8.4 -d precision=10 --ini >out'", runtime],
          ["bash -lc 'php8 -mdprecision=10 >out'", runtime],
          ["bash -lc 'php -nidprecision=10 >out'", runtime],
          ["bash -lc 'php -nvdprecision=10 >out'", runtime],
          ["bash -lc 'php -nhdprecision=10 >out'", runtime],
          ["bash -lc 'php -nldprecision=10 < app.php >out'", runtime],
          ["bash -lc 'php --info -c input.ini >out'", runtime],
          ["bash -lc 'php -f app.php -ccustom.ini >out'", runtime],
          ["bash -lc 'php -f app.php -c input.ini -- -c input.txt >out'", runtime],
          ["bash -lc 'php --file=app.php --define precision=10 >out'", runtime],
          ["bash -lc 'php --rf strlen --define precision=10 >out'", runtime],
          [["php", "-nfapp.php", "-c", "input.ini"], runtime],
          [
            ["php", "--file=missing.php", "job.sh"],
            "SYSTEM_RUN_DENIED: approval requires an existing script operand",
          ],
          [["deno", "run", "--config", "deno.json", "app.ts"], runtime],
          ["cd sub && sh script.sh", cannotBind + "commands after cwd changes"],
          [["env", "-C", "sub", "sh", "script.sh"], dispatch],
          [["env", "-Csub", "sh", "script.sh"], dispatch],
          [["env", "-C", "sub", "-v", "sh", "script.sh"], dispatch],
          [["env", "-v", "-C", "sub", "sh", "script.sh"], dispatch],
          [["env", "env", "-C", "sub", "sh", "script.sh"], dispatch],
          [["env", "--unknown", "sh", "script.sh"], dispatch],
          ["sh missing.sh", "SYSTEM_RUN_DENIED: approval requires an existing script operand"],
          [
            "command-that-does-not-exist",
            "SYSTEM_RUN_DENIED: approval requires a resolved executable",
          ],
          ["sh < missing.sh", cannotBind + "this command"],
          ["node --require loader.js --eval 'console.log(1)'", null],
          [["bash", "-c", "./payload.sh"], null],
          [["bash", "+", "+xc", "-", "./payload.sh"], null],
        ];
      for (const [input, message, startupEnv] of cases) {
        const result = await prepareSystemRunMutableFileBinding({
          command:
            typeof input === "string"
              ? { kind: "shell", text: input }
              : { kind: "argv", argv: input },
          cwd,
          ...(startupEnv ? { env: { ...process.env, BASH_ENV: path.join(cwd, "loaded.sh") } } : {}),
        });
        if (message === null) {
          expect(result, JSON.stringify(input)).toMatchObject({
            ok: false,
            reason: "unsupported-command-shape",
          });
        } else {
          expect(result, JSON.stringify(input)).toEqual({ ok: false, message });
        }
      }
    });
  });

  it.runIf(process.platform !== "win32" && process.getuid?.() !== 0)(
    "fails closed when a script operand is unreadable",
    async () => {
      await withTempDir("openclaw-system-run-unreadable-", async (cwd) => {
        const script = path.join(cwd, "unreadable.sh");
        fs.writeFileSync(script, "#!/bin/sh\necho hidden\n", { mode: 0o000 });
        try {
          await expect(
            prepareSystemRunMutableFileBinding({
              command: { kind: "shell", text: "sh unreadable.sh" },
              cwd,
            }),
          ).resolves.toEqual({
            ok: false,
            message: "SYSTEM_RUN_DENIED: approval requires a readable script operand",
          });
        } finally {
          fs.chmodSync(script, 0o600);
        }
      });
    },
  );
});

const systemPath = "/usr/bin:/bin";
const unresolved = {
  ok: false,
  message: "SYSTEM_RUN_DENIED: approval requires a resolved executable",
};
const bindShell = (text: string, cwd?: string, env = { PATH: systemPath }) =>
  bind({ kind: "shell", text }, cwd, env);

describe.runIf(process.platform !== "win32")("dispatch wrapper executable binding", () => {
  it.each(["command", "exec"])(
    "refuses a standalone assignment before %s and binds the plain executable",
    async (prefix) => {
      await withTempDir("openclaw-fixed-target-", async (cwd) => {
        const target = path.join(cwd, "tool");
        fs.writeFileSync(target, "#!/bin/sh\necho ready\n", { mode: 0o755 });
        const command = { kind: "shell" as const, text: `x=local; ${prefix} ./tool` };
        expect((await prepareSystemRunMutableFileBinding({ command, cwd })).ok).toBe(false);
        const binding = await bindShell(`${prefix} ./tool`, cwd);
        await expectRevalidation(binding, cwd);
        fs.writeFileSync(target, "#!/bin/sh\necho changed\n");
        await expectRevalidation(binding, cwd, false);
      });
    },
  );

  it.each([
    { command: "ls *.txt", eligible: true },
    { command: "env FOO=bar ls *.txt", eligible: false },
    { command: "sh -c 'ls *.txt'", eligible: false },
    { command: `${"env ".repeat(MAX_DISPATCH_WRAPPER_DEPTH)}ls *.txt`, eligible: true },
    { command: `${"env ".repeat(MAX_DISPATCH_WRAPPER_DEPTH + 1)}ls *.txt`, eligible: false },
    { command: "command ls *.txt", eligible: false },
    { command: "exec ls *.txt", eligible: false },
  ])("requires complete dispatch binding for $command", async ({ command, eligible }) => {
    const env = { PATH: systemPath };
    const authorizationPlan = await planShellAuthorization({ command, env });
    const binding = await bindShell(command, undefined, env);
    expect(resolveUnpinnedAutoApprovalEligibility({ authorizationPlan, binding }).eligible).toBe(
      eligible,
    );
  });

  it.each(["env", "ls"])(
    "requires the recorded operand for %s in a complete chain",
    async (executable) => {
      const command = "env ls *.txt";
      const env = { PATH: systemPath };
      const authorizationPlan = await planShellAuthorization({ command, env });
      const binding = await bindShell(command, undefined, env);
      expect(resolveUnpinnedAutoApprovalEligibility({ authorizationPlan, binding }).eligible).toBe(
        true,
      );
      binding.operands = binding.operands.filter(
        (operand) =>
          operand.snapshot.path !==
          fs.realpathSync(executable === "env" ? "/usr/bin/env" : "/bin/ls"),
      );
      expect(resolveUnpinnedAutoApprovalEligibility({ authorizationPlan, binding })).toEqual({
        eligible: false,
        reason: "Exec auto-review skipped: dispatch chain cannot be bound",
      });
    },
  );

  it.each([
    { name: "direct argv executable", shellCommand: false, prefix: [] },
    { name: "shell env child", shellCommand: true, prefix: ["env"] },
  ])("binds an external command carrier used as $name", ({ shellCommand, prefix }) =>
    withTempDir("openclaw-wrapper-carrier-", async (rawCwd) => {
      const cwd = fs.realpathSync(rawCwd);
      const carrierPath = path.join(cwd, "command");
      fs.copyFileSync("/usr/bin/true", carrierPath);
      fs.chmodSync(carrierPath, 0o755);
      const env = { PATH: `${cwd}${path.delimiter}${systemPath}` };
      const argv = [...prefix, "command", "true"];
      const resolution = await resolveCommandResolutionFromArgv(argv, cwd, env);
      expect(resolution?.execution.resolvedRealPath).toBe(fs.realpathSync("/usr/bin/true"));
      const prepared = await prepareSystemRunExecutableIdentityBinding({
        segments: [{ argv, raw: argv.join(" "), resolution }],
        cwd,
        env,
        shellCommand,
      });
      assert(prepared.ok);
      expect(prepared.binding.operands.map((operand) => operand.snapshot.path)).toEqual([
        ...prefix.map(() => fs.realpathSync("/usr/bin/env")),
        carrierPath,
        fs.realpathSync("/usr/bin/true"),
      ]);
    }),
  );

  it("rejects an unavailable wrapper even when its final executable resolves", () =>
    withTempDir("openclaw-wrapper-unavailable-", async (cwd) => {
      const argv = [path.join(cwd, "toybox"), "sh", "-c", "true"];
      const env = { PATH: systemPath };
      const resolution = await resolveCommandResolutionFromArgv(argv, cwd, env);
      expect(resolution?.execution.resolvedRealPath).toBeTruthy();
      expect(
        await prepareSystemRunExecutableIdentityBinding({
          segments: [{ argv, raw: argv.join(" "), resolution }],
          cwd,
          env,
          shellCommand: true,
        }),
      ).toEqual(unresolved);
    }));

  it("binds original absolute and relative wrapper paths throughout a nested dispatch chain", () =>
    withTempDir("openclaw-wrapper-original-", async (rawCwd) => {
      const cwd = fs.realpathSync(rawCwd);
      const binDir = path.join(cwd, "bin");
      fs.mkdirSync(binDir);
      const envPath = path.join(binDir, "env");
      const nicePath = path.join(binDir, "nice");
      fs.copyFileSync("/usr/bin/env", envPath);
      fs.copyFileSync("/usr/bin/nice", nicePath);
      fs.chmodSync(envPath, 0o755);
      fs.chmodSync(nicePath, 0o755);
      const binding = await bindShell(`'${envPath}' ./bin/nice -n 1 ls`, cwd);
      expect(
        binding.operands
          .filter((operand) => operand.executable)
          .map((operand) => operand.snapshot.path),
      ).toEqual([envPath, nicePath, fs.realpathSync("/bin/ls")]);
      await expectRevalidation(binding, cwd);

      fs.appendFileSync(nicePath, Buffer.from([0]));
      await expectRevalidation(binding, cwd, false);
    }));

  it("rejects a changed real-file target for a PATH-resolved executable", () =>
    withTempDir("openclaw-wrapper-realpath-", async (rawCwd) => {
      const cwd = fs.realpathSync(rawCwd);
      const binDir = path.join(cwd, "bin");
      fs.mkdirSync(binDir);
      const executable = path.join(binDir, "ls");
      fs.symlinkSync("/bin/ls", executable);
      const binding = await bindShell("env ls", cwd, {
        PATH: `${binDir}${path.delimiter}${systemPath}`,
      });
      await expectRevalidation(binding, cwd);

      fs.unlinkSync(executable);
      fs.symlinkSync("/usr/bin/env", executable);

      await expectRevalidation(binding, cwd, false);
    }));

  it("rejects an unresolved original external wrapper token", () =>
    withTempDir("openclaw-wrapper-missing-", async (cwd) => {
      await expect(
        prepareSystemRunMutableFileBinding({
          command: { kind: "shell", text: "./missing/env ls" },
          cwd,
          env: { PATH: systemPath },
        }),
      ).resolves.toEqual(unresolved);
    }));
});
