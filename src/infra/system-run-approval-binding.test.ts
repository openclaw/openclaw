import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withTempDir } from "../test-utils/temp-dir.js";
import { withMockedPlatform } from "../test-utils/vitest-spies.js";
import { MAX_DISPATCH_WRAPPER_DEPTH } from "./dispatch-wrapper-resolution.js";
import { planShellAuthorization } from "./exec-authorization-plan.js";
import { resolveUnpinnedAutoApprovalEligibility } from "./exec-auto-approval-eligibility.js";
import * as commandResolution from "./exec-command-resolution.js";
import { resolveCommandResolutionFromArgv } from "./exec-command-resolution.js";
import {
  APPROVAL_SCRIPT_OPERAND_DRIFT_DENIED_MESSAGE,
  buildSystemRunApprovalBinding,
  formatSystemRunBindingRecovery,
  buildSystemRunApprovalEnvBinding,
  matchSystemRunApprovalBinding,
  prepareSystemRunMutableFileBinding,
  prepareSystemRunMutableFileApproval,
  prepareSystemRunExecutableIdentityBinding,
  revalidateSystemRunMutableFileBinding,
} from "./system-run-approval-binding.js";
import { normalizeSystemRunApprovalPlan } from "./system-run-approval-plan.js";
import * as mutableFilePolicy from "./system-run-mutable-file-policy.js";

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
  it("preserves path whitespace when normalizing mutable file operands", () => {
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
      mutableFileOperand: { argvIndex: 2, path: " /tmp/payload.txt ", sha256: "abc123" },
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
      mutableFileOperand: { argvIndex: -1, path: " /tmp/payload.txt ", sha256: "abc123" },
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
    "keeps Python script data out of command-text approval even with a flag-named file",
    async () => {
      await withTempDir("approval-python-data-", async (dir) => {
        const cwd = await fsp.realpath(dir);
        const file = path.join(cwd, "job.py");
        await fsp.writeFile(file, "pass");
        await fsp.writeFile(path.join(cwd, "-c"), "");
        await fsp.writeFile(path.join(cwd, "data"), "");
        const command = (args: string) => ({ kind: "shell" as const, text: "python3 -u " + args });
        const binding = await bind(command("./job.py -c"), cwd);
        expect(scriptPaths(binding)).toEqual([file]);
        await fsp.writeFile(file, "changed");
        await expectRevalidation(binding, cwd, false);
        for (const args of ["./job.py -c ./data", "./missing -c"]) {
          const result = await prepareSystemRunMutableFileBinding({ command: command(args), cwd });
          expect(result.ok, args).toBe(false);
        }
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
    ["python3", "-c ''"],
    ["python3", "-uc ''"],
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

  it.runIf(process.platform !== "win32")("refuses missing Python command text", async () => {
    await withTempDir("approval-python-missing-", async (cwd) => {
      for (const text of ["python3 -c", "python3 -uc", "python3 -m ''"]) {
        const command = { kind: "shell" as const, text };
        expect((await prepareSystemRunMutableFileBinding({ command, cwd })).ok, text).toBe(false);
      }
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
  it.runIf(process.platform !== "win32").each([
    ["/usr/bin/python3", "-u", "./app", "./config.json"],
    ["/usr/bin/python3", "-uW", "ignore", "./app", "./config.json"],
    ["/usr/bin/python3", "--", "./app", "./config.json"],
    ["/usr/bin/python3", "-u", "./job.py", "-c", "./config.json"],
    ["/usr/bin/python3", "-u", "./space.py ", "./config.json"],
    ["/usr/bin/nice", " --", "/usr/bin/true"],
    ["/usr/bin/env", "/work/venv/bin/python3", "./job.py"],
    ["/usr/bin/env", "python3", "./job.py"],
    ["/usr/bin/env", "/bin/sh", "/work/job.sh"],
    ["/usr/bin/mksh", "./job.sh"],
    ["/usr/bin/yash", "./job.sh"],
  ])("refuses unbound forwarding with a direct retry for %s %s %s", async (...tail) => {
    await withTempDir("forwarded-script-", async (cwd) => {
      await fsp.mkdir(path.join(cwd, "app"));
      await fsp.writeFile(path.join(cwd, "app", "__main__.py"), "first");
      await fsp.writeFile(path.join(cwd, "job.py"), "first");
      await fsp.writeFile(path.join(cwd, "config.json"), "{}");
      await fsp.writeFile(path.join(cwd, "space.py "), "literal");
      vi.spyOn(mutableFilePolicy, "pathLooksMutableForShellPayload").mockImplementation(
        async (file) => file.startsWith("/work/"),
      );
      const shellCommand = '"$0" "$@"';
      const argv = ["/bin/sh", "-c", shellCommand, ...tail];
      const result = await prepareSystemRunMutableFileBinding({
        command: { kind: "argv", argv, shellCommand },
        cwd,
      });
      expect(result).toMatchObject({
        ok: false,
        reason: "unsupported-command-shape",
        message: expect.stringContaining("interpreter and script directly"),
      });
    });
  });

  it.runIf(process.platform !== "win32")(
    "binds a forwarded program file by filename even when a sibling is named after the option",
    async () => {
      await withTempDir("forwarded-program-", async (dir) => {
        const cwd = await fsp.realpath(dir);
        const file = path.join(cwd, "rules.sed");
        await fsp.writeFile(file, "p");
        vi.spyOn(mutableFilePolicy, "pathLooksMutableForShellPayload").mockResolvedValue(false);
        const forward = (shell: string, flag: string, shellCommand: string, ...args: string[]) =>
          prepareSystemRunMutableFileBinding({
            command: {
              kind: "argv",
              argv: [shell, flag, shellCommand, "/usr/bin/sed", ...args, "input.txt"],
              shellCommand,
            },
            cwd,
          });
        const prepare = (flag: string, ...args: string[]) =>
          forward("/bin/sh", flag, '"$0" "$@"', ...args);
        const withTerminator = (shell: string) =>
          forward(shell, "-c", 'exec -- "$0" "$@"', "-frules.sed");
        await expect(prepare("-lc", "-frules.sed")).resolves.toMatchObject({ ok: false });
        await expect(withTerminator("/bin/dash")).resolves.toMatchObject({ ok: false });
        await expect(withTerminator("/bin/sh")).resolves.toMatchObject({ ok: false });
        for (const result of [
          await withTerminator("/bin/bash"),
          await prepare("-c", "-f", "rules.sed"),
          await prepare("-c", "-frules.sed"),
          await prepare("-lc", `-f${file}`),
          await prepareSystemRunMutableFileBinding({
            command: { kind: "argv", argv: ["/usr/bin/sed", "-frules.sed", "input.txt"] },
            cwd,
          }),
        ]) {
          expect(scriptPaths(expectOk(result).binding)).toEqual([file]);
        }
        await fsp.writeFile(path.join(cwd, "-frules.sed"), "sibling");
        const { binding } = expectOk(await prepare("-c", "-frules.sed"));
        expect(scriptPaths(binding)).toEqual([file]);
        await fsp.writeFile(file, "q");
        await expectRevalidation(binding, cwd, false);
        await fsp.writeFile(file, "p");
        await expectRevalidation(binding, cwd);
      });
    },
  );

  it.runIf(process.platform !== "win32")(
    "requires startup-independent positional executable and script paths at login",
    async () => {
      await withTempDir("forwarded-login-", async (dir) => {
        const cwd = await fsp.realpath(dir);
        const script = path.join(cwd, "job.py");
        await fsp.writeFile(script, "first");
        vi.spyOn(mutableFilePolicy, "pathLooksMutableForShellPayload").mockResolvedValue(false);
        const shellCommand = '"$0" "$@"';
        const prepare = (program: string, file: string) =>
          prepareSystemRunMutableFileBinding({
            command: {
              kind: "argv",
              argv: ["/bin/bash", "-lc", shellCommand, program, file],
              shellCommand,
            },
            cwd,
            env: { PATH: "/usr/bin:/bin" },
          });
        await expect(prepare("/usr/bin/python3", "./job.py")).resolves.toMatchObject({ ok: false });
        await expect(prepare("python3", script)).resolves.toMatchObject({ ok: false });
        const { binding } = expectOk(await prepare("/usr/bin/python3", script));
        expect(scriptPaths(binding)).toEqual([script]);
        await fsp.writeFile(script, "changed");
        await expectRevalidation(binding, cwd, false);
        await fsp.writeFile(script, "first");
        await expectRevalidation(binding, cwd, true);
      });
    },
  );

  it.runIf(process.platform !== "win32").each([
    ["/usr/bin/python3", "./job.py"],
    ["/usr/bin/python3", "./job.py", "-c", "pass"],
    ["/usr/bin/python3", "-uW", "ignore", "./job.py"],
    ["/usr/bin/python3", "-u", "./space.py "],
    ["/usr/bin/env", "/usr/bin/python3", "./job.py"],
  ])("binds the script forwarded to a protected interpreter %s %s %s", async (...forwarded) => {
    await withTempDir("forwarded-script-", async (dir) => {
      const cwd = await fsp.realpath(dir);
      const script = path.join(cwd, forwarded[1] === "-u" ? "space.py " : "job.py");
      await fsp.writeFile(script, "first");
      vi.spyOn(mutableFilePolicy, "pathLooksMutableForShellPayload").mockResolvedValue(false);
      const shellCommand = '"$0" "$@"';
      const argv = ["/bin/sh", "-c", shellCommand, ...forwarded];
      const binding = await bind({ kind: "argv", argv, shellCommand }, cwd);
      expect(scriptPaths(binding)).toEqual([script]);
      await expectRevalidation(binding, cwd);
      await fsp.writeFile(script, "changed");
      await expectRevalidation(binding, cwd, false);
      await fsp.writeFile(script, "first");
      await expectRevalidation(binding, cwd);
    });
  });

  it
    .skipIf(process.platform === "win32")
    .each(["python3 ./job.py", 'sh -c "python3 ./job.py"', 'bash -lc "python3 ./job.py"'])(
    "refuses to hide an interpreter file behind a shell alias for %s",
    async (payload) => {
      await withTempDir("shell-alias-", async (cwd) => {
        await fsp.mkdir(path.join(cwd, "bin"));
        const alias = path.join(cwd, "bin", "BASH");
        await fsp.symlink("/bin/bash", alias);
        await fsp.writeFile(path.join(cwd, "job.py"), "first");
        await expect(
          prepareSystemRunMutableFileBinding({
            command: { kind: "shell", text: `'${alias}' -c '${payload}'` },
            cwd,
          }),
        ).resolves.toMatchObject({ ok: false, reason: "unsupported-command-shape" });
      });
    },
  );

  it.runIf(process.platform !== "win32")(
    "keeps a protected positional executable eligible through a shell wrapper",
    async () => {
      vi.spyOn(mutableFilePolicy, "pathLooksMutableForShellPayload").mockResolvedValue(false);
      const shellCommand = "sh -c '\"$0\" \"$@\"' /bin/echo alpha '' beta";
      const binding = await bind({
        kind: "argv",
        argv: ["/bin/bash", "-c", shellCommand],
        shellCommand,
      });
      expect(scriptPaths(binding)).toEqual([]);
      await expectRevalidation(binding);
    },
  );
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

  it
    .skipIf(process.platform === "win32")
    .each([
      "node ./link/../job",
      "node --no-warnings ./link/../job",
      "node24 ./link/../job",
      "node24 --no-warnings ./link/../job",
      "node-24 ./link/../job",
      "node24.1.2 --no-warnings ./link/../job",
      "pwsh -NoProfile -File ./link/../job",
      "pwsh -NoProfile -File .\\link\\..\\job",
      "sh ./link/../job",
      "sh -c '\"$0\"' ./link/../job",
      "sh -c '\"$0\"' job",
    ])("rechecks the selected file for %s", async (text) => {
    await withTempDir("openclaw-system-run-binding-", async (raw) => {
      const cwd = fs.realpathSync(raw);
      fs.mkdirSync(path.join(cwd, "dir", "child"), { recursive: true });
      fs.symlinkSync("dir/child", path.join(cwd, "link"));
      const local = path.join(cwd, "job");
      const physical = path.join(cwd, "dir", "job");
      const shell = text.startsWith("sh ");
      const [script, neighbor] = shell ? [physical, local] : [local, physical];
      fs.writeFileSync(script, "true\n", { mode: 0o755 });
      fs.writeFileSync(neighbor, "true\n");
      const binding = shell
        ? await bind({ kind: "shell", text }, cwd, { PATH: path.dirname(script) + ":/bin" })
        : await bind({ kind: "argv", argv: text.split(" ") }, cwd);
      expect(scriptPaths(binding)).toEqual([script]);
      fs.writeFileSync(neighbor, "false\n");
      await expectRevalidation(binding, cwd);
      fs.writeFileSync(script, "false\n");
      await expectRevalidation(binding, cwd, false);
      fs.writeFileSync(script, "true\n");
      await expectRevalidation(binding, cwd);
    });
  });

  it.skipIf(process.platform === "win32")(
    "refuses a single-file binding when Node also loads a relative preload",
    async () => {
      await withTempDir("openclaw-node-import-", async (cwd) => {
        fs.mkdirSync(path.join(cwd, "dir", "child"), { recursive: true });
        fs.symlinkSync("dir/child", path.join(cwd, "link"));
        fs.writeFileSync(path.join(cwd, "preload.mjs"), "");
        fs.writeFileSync(path.join(cwd, "main.mjs"), "");
        for (const runtime of ["node", "node24", "node-24", "node24.1.2"]) {
          for (const flags of [
            ["--import=./link/../preload.mjs"],
            ["--import", "./link/../preload.mjs"],
            ["--import=./preload.mjs "],
            ["--import", "./preload.mjs "],
          ]) {
            const argv = [runtime, ...flags, "./main.mjs"];
            await expect(
              prepareSystemRunMutableFileBinding({ command: { kind: "argv", argv }, cwd }),
            ).resolves.toMatchObject({ ok: false, reason: "unsupported-command-shape" });
          }
        }
      });
    },
  );

  it.runIf(process.platform !== "win32")(
    "checks the receiver of a forwarded interpreter name",
    async () => {
      await withTempDir("forwarded-interpreter-", async (cwd) => {
        const shellCommand = '"$0" "$@"';
        const prepare = async (receiver: string) => {
          const link = path.join(cwd, "python3");
          await fsp.symlink(receiver, link);
          const argv = ["/bin/sh", "-c", shellCommand, "./python3", "-c", "sh ./job.sh"];
          const result = await prepareSystemRunMutableFileBinding({
            command: { kind: "argv", argv, shellCommand },
            cwd,
          });
          await fsp.unlink(link);
          return result;
        };
        for (const name of ["python3.11", "ruby", "env", "sh"]) {
          await fsp.writeFile(path.join(cwd, name), "", { mode: 0o755 });
          expect((await prepare(name)).ok, name).toBe(name === "python3.11");
        }
      });
    },
  );

  it.runIf(process.platform !== "win32").each(["env", "genv"])(
    "refuses uncertain %s split operands even when the neighboring file exists",
    async (launcher) => {
      await withTempDir("split-operand-", async (dir) => {
        const cwd = await fsp.realpath(dir);
        const file = path.join(cwd, "job.mjs");
        await fsp.writeFile(file, "original");
        await fsp.writeFile(file + "_blue", "neighbor");
        const command = (text: string) => ({ kind: "argv" as const, argv: [launcher, "-S", text] });
        const env = { PATH: cwd };
        const plain = command("node ./job.mjs blue");
        await expect(
          prepareSystemRunMutableFileBinding({ command: plain, cwd, env }),
        ).resolves.toMatchObject(unresolvedLauncher);
        await fsp.symlink("/usr/bin/env", path.join(cwd, launcher));
        await expect(
          prepareSystemRunMutableFileBinding({
            cwd,
            env,
            command: command("node ./job.mjs\\_blue"),
          }),
        ).resolves.toMatchObject({ ok: false });
        const binding = await bind(plain, cwd, env);
        expect(scriptPaths(binding)).toEqual([file]);
        await expectRevalidation(binding, cwd);
        await fsp.writeFile(file, "changed");
        await expectRevalidation(binding, cwd, false);
      });
    },
  );

  it.runIf(process.platform !== "win32")(
    "refuses positional code-loading builtins even with same-name programs on PATH",
    async () => {
      await withTempDir("positional-source-", async (dir) => {
        const cwd = await fsp.realpath(dir);
        await fsp.writeFile(path.join(cwd, "job.sh"), "first");
        const prepare = (program: string, shellCommand = '"$0" "$@"') =>
          prepareSystemRunMutableFileBinding({
            command: {
              kind: "argv",
              argv: [
                "/bin/bash",
                "-c",
                shellCommand,
                program,
                ...(program.endsWith("enable")
                  ? ["-f", "./job.sh", "example"]
                  : ["./job.sh", "EXIT"]),
              ],
              shellCommand,
            },
            cwd,
            env: { PATH: cwd },
          });
        await expect(prepare(".")).resolves.toMatchObject({ ok: false });
        for (const name of ["source", "eval", "trap", "enable"]) {
          const file = path.join(cwd, name);
          await fsp.writeFile(file, "external", { mode: 0o755 });
          await expect(prepare(name)).resolves.toMatchObject({ ok: false });
          for (const result of [
            await prepare("./" + name),
            await prepare(name, 'exec "$0" "$@"'),
            await prepare(name, 'exec -- "$0" "$@"'),
          ]) {
            expect(scriptPaths(expectOk(result).binding)).toEqual([file]);
          }
        }
      });
    },
  );

  it.runIf(process.platform !== "win32")(
    "respects Zsh POSIX_BUILTINS when selecting a positional file",
    async () => {
      await withTempDir("zsh-source-", async (cwd) => {
        const file = path.join(cwd, "source");
        await fsp.writeFile(file, "external", { mode: 0o755 });
        for (const [options, posix] of [
          [[], false],
          [["-o", "POSIX_BUILTINS"], true],
          [["-oPOSIXBUILTINS", "+o", "POSIX_BUILTINS"], false],
        ] as const) {
          for (const prefix of ["exec ", "exec -- ", "command ", "command -- "]) {
            const shellCommand = prefix + '"$0" "$@"';
            const prepare = (program: string) =>
              prepareSystemRunMutableFileBinding({
                command: {
                  kind: "argv",
                  argv: ["/bin/zsh", "-f", ...options, "-c", shellCommand, program, "./job.sh"],
                  shellCommand,
                },
                cwd,
                env: { PATH: cwd },
              });
            if (prefix.startsWith("exec") === posix) {
              expect(scriptPaths(expectOk(await prepare("source")).binding)).toEqual([file]);
            } else {
              expect((await prepare("source")).ok).toBe(false);
            }
            expect(scriptPaths(expectOk(await prepare("./source")).binding)).toEqual([file]);
          }
        }
      });
    },
  );

  it.runIf(process.platform !== "win32")(
    "keeps positional Zsh emulate out of external file binding",
    async () => {
      await withTempDir("zsh-builtin-", async (cwd) => {
        const file = path.join(cwd, "emulate");
        await fsp.writeFile(file, "external", { mode: 0o755 });
        for (const prefix of ["", "exec ", "exec -- ", "command "]) {
          const shellCommand = prefix + '"$0" "$@"';
          const prepare = (program: string) =>
            prepareSystemRunMutableFileBinding({
              command: {
                kind: "argv",
                argv: ["/bin/zsh", "-f", "-c", shellCommand, program, "sh", "-c", ". ./job.sh"],
                shellCommand,
              },
              cwd,
              env: { PATH: cwd },
            });
          if (prefix === "command ") {
            expect(scriptPaths(expectOk(await prepare("emulate")).binding)).toEqual([file]);
          } else {
            expect((await prepare("emulate")).ok).toBe(false);
          }
          expect(scriptPaths(expectOk(await prepare("./emulate")).binding)).toEqual([file]);
        }
      });
    },
  );

  it.runIf(process.platform !== "win32")(
    "checks the first forwarded dispatcher before binding its arguments",
    async () => {
      await withTempDir("forwarded-dispatch-", async (cwd) => {
        await fsp.symlink("/bin/sh", path.join(cwd, "flock"));
        await fsp.writeFile(path.join(cwd, "job.sh"), "first");
        const shellCommand = '"$0" "$@"';
        for (const program of ["flock", "./flock"]) {
          const argv = ["/bin/sh", "-c", shellCommand, program, "./job.sh", "/bin/echo"];
          await expect(
            prepareSystemRunMutableFileBinding({
              command: { kind: "argv", argv, shellCommand },
              cwd,
              env: { PATH: cwd },
            }),
          ).resolves.toMatchObject({ ok: false, reason: "unsupported-command-shape" });
        }
      });
    },
  );

  it.runIf(process.platform !== "win32").each([
    ["python3", "./job.py"],
    ["pypy3", "./job.py"],
    ["pypy3.10", "./job.py"],
    ["mksh", "./job.sh"],
    ["yash", "./job.sh"],
    ["env", "/usr/bin/python3", "./job.py"],
    ["genv", "/usr/bin/python3", "./job.py"],
    ["gtimeout", "5", "/usr/bin/python3", "./job.py"],
    ["nice", "/usr/bin/python3", "./job.py"],
  ])("refuses a mutable forwarded alias for %s", async (receiver, ...args) => {
    await withTempDir("forwarded-alias-", async (cwd) => {
      await fsp.writeFile(path.join(cwd, receiver), "", { mode: 0o755 });
      await fsp.symlink(receiver, path.join(cwd, "runner"));
      await fsp.writeFile(path.join(cwd, "job.py"), "first");
      await fsp.writeFile(path.join(cwd, "job.sh"), "first");
      const shellCommand = '"$0" "$@"';
      for (const name of [receiver, "runner"]) {
        const argv = ["/bin/sh", "-c", shellCommand, "./" + name, ...args];
        await expect(
          prepareSystemRunMutableFileBinding({
            command: { kind: "argv", argv, shellCommand },
            cwd,
          }),
        ).resolves.toMatchObject({ ok: false, reason: "unsupported-command-shape" });
      }
    });
  });

  it.runIf(process.platform !== "win32").each([
    ["zsh", "<1-9>", "7", "-o", "GLOB_SUBST"],
    ["bash", "@(report)", "report", "-O", "extglob"],
  ])(
    "keeps a %s positional target literal only when quoting or options prevent glob substitution",
    async (shell, pattern, expanded, flag, option) => {
      await withTempDir("forwarded-glob-", async (dir) => {
        const cwd = await fsp.realpath(dir);
        const file = path.join(cwd, pattern);
        await fsp.writeFile(file, "first", { mode: 0o755 });
        await fsp.writeFile(path.join(cwd, expanded), "other", { mode: 0o755 });
        const command = (shellCommand: string, ...options: string[]) => ({
          kind: "argv" as const,
          argv: [
            `/bin/${shell}`,
            ...(shell === "zsh" ? ["-f"] : []),
            ...options,
            "-c",
            shellCommand,
            `./${pattern}`,
          ],
          shellCommand,
        });
        await expect(
          prepareSystemRunMutableFileBinding({ command: command("$0", flag, option), cwd }),
        ).resolves.toMatchObject({
          ok: false,
          message: "SYSTEM_RUN_DENIED: shell expansion can change which command or script runs",
        });
        const literal = command("$0", flag, option);
        literal.argv[literal.argv.length - 1] = "./" + expanded;
        expect(scriptPaths(await bind(literal, cwd))).toEqual([path.join(cwd, expanded)]);
        for (const request of [
          command('"$0"', flag, option),
          command("$0"),
          shell === "zsh"
            ? command("$0", "-oglobsubst", "+o", "globsubst")
            : command("$0", "-O", "extglob", "+O", "extglob"),
        ]) {
          const binding = await bind(request, cwd);
          expect(scriptPaths(binding)).toEqual([file]);
        }
      });
    },
  );

  it("refuses Windows mount paths and bare names forwarded through a positional shell command", async () => {
    await withTempDir("forwarded-mount-", async (root) => {
      const cwd = fs.realpathSync(root);
      const file = path.join(cwd, "job.sh");
      fs.writeFileSync(file, "true\n", { mode: 0o755 });
      const shellCommand = '"$0"';
      const command = (target: string) => ({
        kind: "argv" as const,
        argv: ["bash.exe", "-c", shellCommand, target],
        shellCommand,
      });
      await withMockedPlatform("win32", async () => {
        const rooted = file.replaceAll("\\", "/").replace(/^[a-z]:/iu, "");
        for (const ext of [".cmd", ".exe"]) {
          fs.writeFileSync(path.join(cwd, "report" + ext), ext, { mode: 0o755 });
        }
        for (const target of [rooted, "report"]) {
          await expect(
            prepareSystemRunMutableFileBinding({
              command: command(target),
              cwd,
              env: { PATH: cwd, PATHEXT: ".CMD;.EXE" },
            }),
          ).resolves.toEqual({
            ok: false,
            message: "SYSTEM_RUN_DENIED: shell expansion can change which command or script runs",
          });
        }
        const binding = await bind(command("./job.sh"), cwd);
        expect(scriptPaths(binding)).toEqual([file]);
        fs.writeFileSync(file, "false\n");
        await expectRevalidation(binding, cwd, false);
      });
    });
  });

  it("binds a single Node test with built-in filters and reporters and refuses unbound inputs", async () => {
    await withTempDir("node-reporters-", async (root) => {
      const cwd = fs.realpathSync(root);
      const file = path.join(cwd, "one.test.mjs");
      fs.writeFileSync(file, "");
      fs.writeFileSync(path.join(cwd, "other.mjs"), "");
      const group = "@(one).test.mjs";
      fs.writeFileSync(path.join(cwd, group), "");
      for (const flags of [
        ["--stack-size=8192"],
        ["--stack_size=8192"],
        ["--random-seed=42"],
        ["--random_seed=0"],
        ["--initial-old-space-size=16"],
        ["--max-heap-size=1024"],
        ["--max_heap_size=1024"],
        ["--max-semi-space-size=16", "--max-old-space-size=1024"],
        [
          "--secure-heap=4096",
          "--secure-heap-min=32",
          "--use-largepages=off",
          "--watch-kill-signal=SIGTERM",
        ],
        [
          "--secure-heap",
          "4096",
          "--secure-heap-min",
          "32",
          "--use-largepages",
          "off",
          "--watch-kill-signal",
          "SIGTERM",
        ],
        [
          "--tls-cipher-list=DEFAULT",
          "--inspect-publish-uid",
          "stderr",
          "--network-family-autoselection-attempt-timeout=250",
        ],
        [
          "--tls-cipher-list",
          "DEFAULT",
          "--inspect-publish-uid=stderr",
          "--network-family-autoselection-attempt-timeout",
          "250",
        ],
        ["--permission", "--allow-fs-read=./one.test.mjs", "--allow-fs-write", "./out"],
        ["--permission", "--allow-fs-write=./out", "--allow-fs-read", "./other.mjs"],
        ["--no-permission"],
        ["--trace-opt", "--trace-deopt", "--trace-file-names"],
        ["--trace_opt_verbose", "--trace-deopt-verbose"],
        ["--trace-opt", "--no-trace-opt", "--no-trace-deopt"],
        ["--notrace-opt", "--no_trace_deopt"],
        ["--prof"],
        ["--prof", "--no-prof"],
        ["--noprof"],
        ["--report-signal=SIGQUIT", "--report-directory", ".", "--report-filename=run.json"],
        ["--report-signal", "SIGQUIT", "--report-dir=.", "--report-filename", "run.json"],
        [
          "--heapsnapshot-signal=SIGUSR2",
          "--heapsnapshot-near-heap-limit",
          "2",
          "--redirect-warnings=warnings.log",
        ],
        [
          "--heapsnapshot-signal",
          "SIGUSR2",
          "--heapsnapshot-near-heap-limit=2",
          "--redirect-warnings",
          "warnings.log",
        ],
        ["--test", "--experimental-test-coverage", "--test-coverage-lines=80"],
        ["--test", "--experimental-test-coverage", "--test-coverage-include=src/app.mjs"],
        ["--test", "--test-coverage-exclude", "src/*.mjs", "--test-coverage-include", "*.mjs"],
        ["--test", "--test-coverage-branches", "80", "--test-coverage-functions=90"],
        ["--test", "--test-random-seed", "17"],
        ["--test"],
        ["--test", "--test-name-pattern=smoke"],
        ["--test", "--test-name-pattern", "smoke"],
        ["--test", "--test-skip-pattern=slow"],
        ["--test", "--test-skip-pattern", "slow"],
        ["--test", "--test-concurrency=1"],
        ["--test", "--test-concurrency", "1", "--test-skip-pattern=slow"],
        ["--test", "--test-timeout=1000"],
        ["--test", "--test-timeout", "1000"],
        ["--test", "--test-isolation=none", "--test-reporter=spec"],
        ["--test", "--test-isolation", "process", "--test-shard=1/1"],
        ["--test", "--experimental-test-isolation=none"],
        ["--test-reporter=spec", "--test"],
        ["--test", "--test-reporter", "dot"],
        ["--test", "--test-reporter=tap", "--"],
        ["--test", "--test-reporter=junit"],
        ["--test", "--test-reporter", "lcov"],
        ["--test", "--test-reporter=tap", "--test-reporter-destination=stdout"],
        ["--test", "--test-reporter=tap", "--test-reporter-destination=./output"],
        ["--test", "--test-reporter", "tap", "--test-reporter-destination", "./other.mjs"],
        ["--test-reporter=tap", "--test-reporter-destination=./output"],
        ["--test", "--test-reporter=spec", "--test-reporter-destination", "stderr"],
      ]) {
        const argv = ["node", ...flags, "./one.test.mjs"];
        const binding = await bind({ kind: "argv", argv }, cwd);
        expect(scriptPaths(binding)).toEqual([file]);
        fs.writeFileSync(file, "changed");
        await expectRevalidation(binding, cwd, false);
        fs.writeFileSync(file, "");
      }
      for (const tail of [
        [],
        ["--stack-size", "8192", "./one.test.mjs"],
        ["--random-seed", "42", "./one.test.mjs"],
        ["--random_seed=./other.mjs", "./one.test.mjs"],
        ["--random-seed=", "./one.test.mjs"],
        ["--random-seed=42", "--import", "./other.mjs", "./one.test.mjs"],
        ["--initial-old-space-size", "16", "./one.test.mjs"],
        ["--max-heap-size", "1024", "./one.test.mjs"],
        ["--max-heap-size=./other.mjs", "./one.test.mjs"],
        ["--max_heap_size=1024", "--require", "./other.mjs", "./one.test.mjs"],
        ["--secure-heap", "./one.test.mjs"],
        ["--secure-heap-min=32", "--require", "./other.mjs", "./one.test.mjs"],
        ["--use-largepages=off", "--experimental-config-file=other.json", "./one.test.mjs"],
        ["--watch-path=.", "./one.test.mjs"],
        ["--tls-cipher-list", "./one.test.mjs"],
        ["--inspect-publish-uid=stderr", "--require", "./other.mjs", "./one.test.mjs"],
        ["--network-family-autoselection-attempt-timeout", "--import", "./one.test.mjs"],
        ["--permission", "--allow-fs-read", "./one.test.mjs"],
        ["--permission", "--allow-fs-write", "./one.test.mjs"],
        ["--permission", "--allow-fs-read=.", "--import", "./other.mjs", "./one.test.mjs"],
        ["--permission", "--allow-fs-unknown=.", "./one.test.mjs"],
        ["--trace-opt", "--import", "./other.mjs", "./one.test.mjs"],
        ["--prof", "--require", "./other.mjs", "./one.test.mjs"],
        ["--prof-fixture", "./one.test.mjs"],
        [
          "--report-on-signal",
          "--report-signal=SIGQUIT",
          "--require",
          "./other.mjs",
          "./one.test.mjs",
        ],
        ["--report-unknown=SIGQUIT", "./one.test.mjs"],
        ["--report-directory", "./one.test.mjs"],
        ["--redirect-warnings", "./one.test.mjs"],
        ["--heapsnapshot-signal", "--require", "./one.test.mjs"],
        ["--heapsnapshot-signal=SIGUSR2", "--import", "./other.mjs", "./one.test.mjs"],
        ["--heapsnapshot-unknown=2", "./one.test.mjs"],
        ["--trace-opt", "./one.test.mjs", "./other.mjs"],
        ["--trace-unknown-fixture", "./one.test.mjs"],
        ["--no-trace-unknown-fixture", "./one.test.mjs"],
        ["--no-trace-opt", "--import", "./other.mjs", "./one.test.mjs"],
        ["--no-trace-deopt", "./one.test.mjs", "./other.mjs"],
        ["--stack-size=8192", "--import", "./other.mjs", "./one.test.mjs"],
        ["--test-coverage-lines", "./one.test.mjs"],
        ["--test-coverage-include", "./one.test.mjs"],
        ["--test-coverage-exclude=src", "--import", "./other.mjs", "./one.test.mjs"],
        ["--test-coverage-include=*.mjs", "./one.test.mjs", "./other.mjs"],
        ["--test-coverage-lines=80", "./one.test.mjs", "./other.mjs"],
        ["--experimental-test-coverage", "--import", "./other.mjs", "./one.test.mjs"],
        ["--test-name-pattern", "smoke", "--import", "./other.mjs", "./one.test.mjs"],
        ["--test-skip-pattern", "slow", "--import", "./other.mjs", "./one.test.mjs"],
        ["--test-skip-pattern=slow", "./one.test.mjs", "./other.mjs"],
        ["--test-skip-pattern=slow", group],
        ["--test-timeout=1000", "--import", "./other.mjs", "./one.test.mjs"],
        ["--test-concurrency", "1", "./one.test.mjs", "./other.mjs"],
        ["--test-reporter=./other.mjs", "./one.test.mjs"],
        ["--test-reporter=junit.mjs", "./one.test.mjs"],
        ["--test-reporter=tap", "--test-reporter-destination", "./one.test.mjs"],
        ["--test-reporter=tap", "--test-reporter-destination=", "./one.test.mjs"],
        ["--test-reporter=./other.mjs", "--test-reporter-destination=./output", "./one.test.mjs"],
        ["--test-reporter=./other.mjs", "--test-reporter-destination=stdout", "./one.test.mjs"],
        ["--test-reporter-destination", "stderr", "./one.test.mjs", "./other.mjs"],
        ["--test-isolation=none", "--import", "./other.mjs", "./one.test.mjs"],
        ["--test-isolation=none", "./one.test.mjs", "./other.mjs"],
        ["./one.test.mjs", "other.mjs"],
        ["*.mjs"],
      ]) {
        const argv = ["node", "--test", ...tail];
        expect(
          (await prepareSystemRunMutableFileBinding({ command: { kind: "argv", argv }, cwd })).ok,
        ).toBe(false);
      }
    });
  });

  it("distinguishes a Node option value from a script before a loader flag", async () => {
    await withTempDir("openclaw-node-entry-", async (raw) => {
      const cwd = fs.realpathSync(raw);
      for (const file of ["0", "preload.mjs", "main.mjs"]) {
        fs.writeFileSync(path.join(cwd, file), "");
      }
      const loader = "--import=./preload.mjs";
      for (const flag of ["-e", "--eval", "--print"]) {
        const argv = ["node", flag, "0", loader];
        await expect(
          prepareSystemRunMutableFileBinding({ command: { kind: "argv", argv }, cwd }),
        ).resolves.toMatchObject({ ok: false, reason: "unsupported-command-shape" });
      }
      for (const options of [
        [],
        ["--no-warnings"],
        ["--trace-warnings"],
        ["--trace-uncaught"],
        ["--max-old-space-size=4096"],
        ["--trace-sync-io", "--conditions", "0"],
        ["--unhandled-rejections", "strict"],
        ["--title", "0"],
        ["--"],
      ]) {
        const argv = ["node", ...options, "./main.mjs", loader, "0"];
        expect(scriptPaths(await bind({ kind: "argv", argv }, cwd))).toEqual([
          path.join(cwd, "main.mjs"),
        ]);
      }
    });
  });

  it.skipIf(process.platform === "win32")(
    "pins a literal dollar script before later shell flags",
    async () => {
      await withTempDir("openclaw-system-run-binding-", async (rawCwd) => {
        const cwd = fs.realpathSync(rawCwd);
        const script = path.join(cwd, "$");
        fs.writeFileSync(script, "true\n");
        const binding = await bind({ kind: "shell", text: "sh $ -c true" }, cwd);
        expect(scriptPaths(binding)).toEqual([script]);
        await expectRevalidation(binding, cwd);
        fs.writeFileSync(script, "false\n");
        await expectRevalidation(binding, cwd, false);
        fs.writeFileSync(script, "true\n");
        await expectRevalidation(binding, cwd);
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

  it.runIf(process.platform !== "win32")(
    "rechecks the shell behind a modified env invocation separately from its script",
    async () => {
      await withTempDir("openclaw-env-launcher-", async (cwd) => {
        const launcher = path.join(cwd, "sh");
        fs.writeFileSync(launcher, "# initial", { mode: 0o755 });
        fs.writeFileSync(path.join(cwd, "job.sh"), "# script");
        fs.writeFileSync(launcher + " ", "# distinct", { mode: 0o755 });
        const ambiguous = ["env", "LANG=C", "./sh ", "./job.sh", "report"];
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
        const command = "command env LANG=C ./sh ./job.sh report";
        const approval = expectOk(await prepareSystemRunMutableFileApproval({ command, cwd }));
        const argv = ["env", "LANG=C", "./sh", "./job.sh", "report"];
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

  it.skipIf(process.platform === "win32")(
    "refuses a script glob while binding a quoted script before an expanding tail",
    async () => {
      await withTempDir("openclaw-system-run-binding-", async (raw) => {
        const cwd = fs.realpathSync(raw);
        const script = path.join(cwd, "item?");
        fs.writeFileSync(script, "true\n");
        fs.writeFileSync(path.join(cwd, "item1"), "true\n");
        const command = { kind: "shell" as const, text: 'sh ./"item"?' };
        await expect(prepareSystemRunMutableFileBinding({ command, cwd })).resolves.toMatchObject({
          ok: false,
          message: expect.stringContaining("stable script operand"),
        });
        const binding = await bind({ kind: "shell", text: "sh './item?' *.txt" }, cwd);
        expect(scriptPaths(binding)).toEqual([script]);
        fs.writeFileSync(script, "false\n");
        await expectRevalidation(binding, cwd, false);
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
          "sh - -x --filter='*'",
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

  it.skipIf(process.platform === "win32")(
    "refuses expanding shell options before an apparent inline command",
    async () => {
      await withTempDir("openclaw-system-run-binding-", async (cwd) => {
        const denial = await prepareSystemRunMutableFileBinding({
          command: { kind: "shell", text: "bash -o * -c true" },
          cwd,
        });
        assert(!denial.ok);
        expect(denial.message).toContain("shell expansion");
        expect(formatSystemRunBindingRecovery(denial.message)).toContain(
          "literal shell option values",
        );
        await expect(
          prepareSystemRunMutableFileBinding({
            command: { kind: "shell", text: "bash -o * ./stable" },
            cwd,
          }),
        ).resolves.toMatchObject({
          ok: false,
          message: expect.stringContaining("stable script operand"),
        });
        const binding = await bind({ kind: "shell", text: "bash -c true *.txt" }, cwd);
        expect(scriptPaths(binding)).toEqual([]);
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

  it.skipIf(process.platform === "win32")(
    "pins the actual joined filename including trailing whitespace",
    async () => {
      await withTempDir("openclaw-system-run-binding-", async (raw) => {
        const cwd = fs.realpathSync(raw);
        const name = path.join(cwd, "item? ");
        fs.writeFileSync(name, "true\n");
        fs.writeFileSync(name.trim(), "true\n");
        const binding = await bind({ kind: "shell", text: 'sh ./"item? "' }, cwd);
        expect(scriptPaths(binding)).toEqual([name]);
        fs.writeFileSync(name, "false\n");
        await expectRevalidation(binding, cwd, false);
        fs.writeFileSync(name, "true\n");
        await expectRevalidation(binding, cwd);
      });
    },
  );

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

        for (const args of [
          "--trace-warnings missing.mjs -r",
          "--import=./other.mjs ./report.sh",
        ]) {
          const text = `/bin/bash -lc 'node ${args}'`;
          await expect(
            prepareSystemRunMutableFileBinding({ command: { kind: "shell", text }, cwd }),
          ).resolves.toMatchObject({ ok: false });
        }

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
          "python3 -I --version",
          "python3 -m pip --version",
          "node --no-warnings --version",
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
          [["bash", "-c", "-i", "true"], startup],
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
          [["php", "-d", "auto_prepend_file=loader.php", "app.php"], runtime],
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
const unresolvedLauncher = {
  ok: false,
  message:
    "SYSTEM_RUN_DENIED: OpenClaw couldn't find the launcher. Retry with the correct launcher path. Run the program directly only if it has the same effect.",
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

  it("distinguishes a missing launcher from a missing program", () =>
    withTempDir("openclaw-wrapper-missing-", async (cwd) => {
      const prepare = (text: string) =>
        prepareSystemRunMutableFileBinding({
          command: { kind: "shell", text },
          cwd,
          env: { PATH: systemPath },
        });
      await expect(prepare("./missing/env ls")).resolves.toEqual(unresolvedLauncher);
      await expect(prepare("env missing-child-program")).resolves.toEqual(unresolved);
    }));
});
