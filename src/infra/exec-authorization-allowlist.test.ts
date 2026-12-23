import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { resolveAllowAlwaysPatternEntries } from "./exec-approvals-allowlist.js";
import {
  makeExecutable,
  makePathEnv,
  makeExecApprovalsTempDir,
} from "./exec-approvals-test-helpers.js";
import {
  evaluateShellAllowlistWithAuthorization,
  requiresExecApproval,
  resolveAllowAlwaysPersistenceDecision,
} from "./exec-approvals.js";

function evaluate(
  command: string,
  options: Partial<Parameters<typeof evaluateShellAllowlistWithAuthorization>[0]> = {},
) {
  return evaluateShellAllowlistWithAuthorization({
    command,
    allowlist: [],
    safeBins: new Set(),
    platform: process.platform,
    ...options,
  });
}

describe.skipIf(process.platform === "win32")("authorization-backed exec allowlist", () => {
  it.each([
    "bash -norc script.sh true",
    "sh -norc script.sh true",
    "bash -verbose script.sh -c true",
    "bash -init-file -c true",
    "bash -rcfile -c true",
    "bash -e -rcfile 'echo unreviewed' -c true",
  ])("requires approval for the actual Bash invocation: %s", async (command) => {
    const result = await evaluate(command);
    expect(result.allowlistSatisfied).toBe(false);
    expect(requiresExecApproval({ ask: "on-miss", security: "allowlist", ...result })).toBe(true);
  });

  it.each(["bash -c true", "bash -ec true", "bash -eo pipefail -c true", "bash -norc -c true"])(
    "keeps ordinary inline commands eligible for the allowlist: %s",
    async (command) => {
      expect(await evaluate(command)).toMatchObject({ allowlistSatisfied: true });
    },
  );

  it.each([
    "RANDOM='6+1'; true",
    "bash -c 'SRANDOM=6+1; true'",
    "OPTIND+=6+1; true",
    "HISTCMD=6+1; true",
    "BASHPID=6+1; true",
    "bash -c 's=$SECONDS; SECONDS=6+1; true'",
    "BASH_CMDS=(report ./bin/report); true",
    "LINENO=6+1; true",
    String.raw`bash -xc 'PS4="trace-\$? "; true'`,
    String.raw`dash -xc 'PS4="trace-\$? "; true'`,
    "zsh -f -c 'HISTSIZE=6+1; true'",
    "zsh -f -c 'path=(bin); true'",
    "zsh -f -o PROMPT_SUBST -xc 'PROMPT4=trace; true'",
    "bash -oo errexit allexport -c 'BASH_ENV=/dev/null; true'",
    "bash -Oo nullglob allexport -c 'ENV=/dev/null; true'",
    "bash -ac 'ZDOTDIR=profile; true'",
    "bash -ac 'BASH_ENV=/dev/null; true'",
    "bash -o allexport -c 'ENV=/dev/null; true'",
    "zsh -f -oALL_EXPORT -c 'BASH_ENV=/dev/null; true'",
    "zsh -f --allexport -c 'ENV=/dev/null; true'",
    "HISTSIZE=6+1; true",
    "PATH=bin; bash -c true",
    "HOME=alternate; true",
  ])("does not authorize a special assignment through the next command: %s", async (command) => {
    const result = await evaluate(command);
    expect(result.allowlistSatisfied).toBe(false);
    expect(requiresExecApproval({ ask: "on-miss", security: "allowlist", ...result })).toBe(true);
  });

  it.each(["dash -c 'RANDOM=6+1; true'", "bash -c 'HISTSIZE=6+1; path=(one two); true'"])(
    "keeps shell-specific locals eligible: %s",
    async (command) => {
      expect((await evaluate(command)).allowlistSatisfied).toBe(true);
    },
  );

  it("requires independent permission for a wrapper and its neighbors", async () => {
    const dir = makeExecApprovalsTempDir();
    const bash = makeExecutable(dir, "bash");
    const options = {
      cwd: dir,
      env: makePathEnv(dir),
      allowlist: [{ pattern: bash, argPattern: "^-c HOME=other && true$" }],
    };
    const wrapper = "bash -c 'HOME=other && true'";
    expect((await evaluate(`true && ${wrapper}`, options)).allowlistSatisfied).toBe(true);
    for (const command of [
      `true && ${wrapper.replace("other", "changed")}`,
      `${wrapper} && unlisted`,
      `HOME=first; ${wrapper}`,
      `HOME=first ${wrapper}`,
    ]) {
      expect((await evaluate(command, options)).allowlistSatisfied).toBe(false);
    }
  });

  it.each([
    ["ZDOTDIR=fixture; true", { ZDOTDIR: "" }],
    ["bash +a -c 'ZDOTDIR=fixture; true'", { ZDOTDIR: "prior" }],
    ["bash -ac 'LD_PRELOAD=fixture; true'", {}],
    ["bash -ac 'DYLD_LIBRARY_PATH=fixture; true'", {}],
    ["bash -ac 'GIT_SSH_COMMAND=fixture; true'", {}],
    ["bash -ac 'GIT_CONFIG_GLOBAL=fixture; true'", {}],
    ["bash -ac 'GIT_CONFIG_VALUE_0=fixture; true'", {}],
    ["GIT_SSH_COMMAND=fixture; true", { GIT_SSH_COMMAND: "" }],
    ["GRADLE_USER_HOME=profile; true", { GRADLE_USER_HOME: "prior" }],
    ["RUSTUP_HOME=profile; true", { RUSTUP_HOME: "prior" }],
    ["RUSTUP_TOOLCHAIN=fixture; true", { RUSTUP_TOOLCHAIN: "prior" }],
    ["KUBECONFIG=fixture; true", { KUBECONFIG: "prior" }],
    ["CLASSPATH=fixture; true", { CLASSPATH: "prior" }],
    ["AWS_CONFIG_FILE=fixture; true", { AWS_CONFIG_FILE: "prior" }],
    ["GIT_PAGER=fixture; true", { GIT_PAGER: "" }],
    ["MANPAGER=fixture; true", { MANPAGER: "" }],
    ["MANPAGER=cat; true", { MANPAGER: "prior" }],
    ["bash -ac 'MANPAGER=fixture; true'", {}],
    ["bash -ac 'PAGER=fixture; true'", {}],
    ["bash -ac 'PHPRC=fixture; true'", {}],
    ["bash -ac 'PYTHONUSERBASE=profile; true'", {}],
    ["bash -c 'XDG_CONFIG_HOME=profile; true'", { XDG_CONFIG_HOME: "" }],
    ["PATH=bin\n/bin/sh task.sh", {}],
  ] as const)("requires independent approval for %s", async (command, env) => {
    const result = await evaluate(command, {
      env,
      allowlist: [{ pattern: "/bin/sh" }],
    });
    expect(result.allowlistSatisfied).toBe(false);
  });

  it("keeps a local manual pager eligible", async () => {
    for (const command of ["MANPAGER=fixture; true", "bash +a -c 'MANPAGER=fixture; true'"]) {
      expect((await evaluate(command, { env: {} })).allowlistSatisfied).toBe(true);
    }
  });

  it.each(["RUSTUP_HOME", "RUSTUP_TOOLCHAIN", "CLASSPATH"])(
    "preserves a local %s",
    async (name) => {
      expect((await evaluate(name + "=fixture; true", { env: {} })).allowlistSatisfied).toBe(true);
    },
  );

  it("keeps a clustered sed file option eligible under the original grant", async () => {
    const cwd = makeExecApprovalsTempDir();
    const sed = makeExecutable(cwd, "sed");
    const options = { cwd, env: makePathEnv(cwd), allowlist: [{ pattern: sed }] };
    expect((await evaluate("sed -nf ./rules input", options)).allowlistSatisfied).toBe(true);
    expect((await evaluate("sed -nf ./one -f ./two input", options)).allowlistSatisfied).toBe(
      false,
    );
  });

  it("matches the original attached program option without widening an argument grant", async () => {
    const cwd = makeExecApprovalsTempDir();
    const env = makePathEnv(cwd);
    const sed = makeExecutable(cwd, "sed");
    const options = { cwd, env, allowlist: [{ pattern: sed, argPattern: "^-f[.]/rules input$" }] };
    expect((await evaluate("sed -f./rules input", options)).allowlistSatisfied).toBe(true);
    expect((await evaluate("sed -f./other input", options)).allowlistSatisfied).toBe(false);
    expect((await evaluate("sed -f ./rules input", options)).allowlistSatisfied).toBe(false);
  });

  it.each([
    ["setopt ALLEXPORT", false],
    ['setopt -m "allexp*"', false],
    ['setopt -m "allexp*"; unsetopt ALLEXPORT', true],
    ['setopt -m "noun*"', true],
    ["setopt nounset all_export", false],
    ["unsetopt noallexport", false],
    ["setopt ALLEXPORT; unsetopt ALLEXPORT", true],
    ["setopt ALLEXPORT; setopt NO_ALL_EXPORT", true],
    ["set -a; set +o ALL_EXPORT", true],
  ] as const)("checks Zsh child startup after %s", async (options, allowed) => {
    const cwd = makeExecApprovalsTempDir();
    const zsh = makeExecutable(cwd, "zsh");
    const result = await evaluate(`zsh -fc '${options}; BASH_ENV=./startup; /bin/bash -c true'`, {
      cwd,
      env: makePathEnv(cwd),
      autoAllowSkills: true,
      skillBins: [{ name: "zsh", resolvedPath: zsh }],
    });
    expect(result.allowlistSatisfied).toBe(allowed);
  });

  it("matches and saves only fixed script names after a local assignment", async () => {
    const cwd = makeExecApprovalsTempDir();
    const env = makePathEnv(cwd);
    makeExecutable(cwd, "bash");
    makeExecutable(cwd, "sh");
    const script = makeExecutable(cwd, "[ab].sh");
    makeExecutable(cwd, "a.sh");
    for (const [command, literal] of [
      ["x=local; sh [ab].sh", false],
      ['x=local; sh "[ab].sh" *.txt', true],
      [String.raw`bash -c "x=local; sh \"-e\"  [ab].sh"`, false],
      [String.raw`bash -c "x=local; sh \"-e\"  \"[ab].sh\""`, true],
    ] as const) {
      const { allowlistSatisfied, segments } = await evaluate(command, {
        cwd,
        env,
        allowlist: [{ pattern: script }],
        shellArgv: ["bash", "-c", command],
      });
      expect(allowlistSatisfied, command).toBe(literal);
      const entries = await resolveAllowAlwaysPatternEntries({ segments, cwd, env });
      expect(
        entries.map((entry) => entry.pattern),
        command,
      ).toEqual(literal ? [script] : []);
    }
  });

  it("checks the owning shell before matching or saving an equals script", async () => {
    const cwd = makeExecApprovalsTempDir();
    const env = makePathEnv(cwd);
    makeExecutable(cwd, "sh");
    makeExecutable(cwd, "task");
    makeExecutable(cwd, "zsh");
    const script = makeExecutable(cwd, "=task");
    for (const [shell, operand, literal] of [
      [["zsh", "-f", "-o", "EQUALS"], "=task", false],
      [["zsh", "-f", "-o", "EQUALS"], '"=task"', true],
      [["bash"], "=task", true],
    ] as const) {
      const command = "x=local; sh " + operand;
      const { allowlistSatisfied, segments } = await evaluate(command, {
        cwd,
        env,
        allowlist: [{ pattern: script }],
        shellArgv: [...shell, "-c", command],
      });
      expect(allowlistSatisfied).toBe(literal);
      const entries = await resolveAllowAlwaysPatternEntries({ segments, cwd, env });
      expect(entries.map((entry) => entry.pattern)).toEqual(literal ? [script] : []);
      const nested = "x=local; " + shell.join(" ") + " -c 'sh " + operand + "'";
      const result = await evaluate(nested, {
        cwd,
        env,
        allowlist: [{ pattern: script }],
        shellArgv: ["bash", "-c", nested],
      });
      expect(result.allowlistSatisfied, nested).toBe(literal);
      const saved = await resolveAllowAlwaysPatternEntries({ segments: result.segments, cwd, env });
      expect(saved.map((entry) => entry.pattern)).toEqual(literal ? [script] : []);
    }
  });

  it("resolves equals program options using the owning shell even without a local", async () => {
    const cwd = makeExecApprovalsTempDir();
    const env = makePathEnv(cwd);
    const sed = makeExecutable(cwd, "sed");
    for (const [owner, operand, allowed] of [
      ["zsh", "=rules", false],
      ["zsh", "'=rules'", true],
      ["bash", "=rules", true],
    ] as const) {
      const command = "sed -f " + operand + " input";
      const result = await evaluate(command, {
        cwd,
        env,
        allowlist: [{ pattern: sed }],
        shellArgv: [owner, "-c", command],
      });
      expect(result.allowlistSatisfied, owner + operand).toBe(allowed);
    }
  });

  it("keeps a verified home executable distinct from quoted and changed lookups", async () => {
    const cwd = makeExecApprovalsTempDir();
    const env = { ...makePathEnv(cwd), HOME: cwd, OPENCLAW_HOME: cwd };
    const report = makeExecutable(cwd, "report");
    const options = { cwd, env, allowlist: [{ pattern: report }] };
    for (const command of ["~/report", "x=local; ~/report", report]) {
      expect((await evaluate(command, options)).allowlistSatisfied, command).toBe(true);
    }
    for (const command of ['"~/report"', "\\~/report", "HOME=other; ~/report"]) {
      expect((await evaluate(command, options)).allowlistSatisfied, command).toBe(false);
    }
  });

  it("uses the exact script operand for a grant and for persistence", async () => {
    const cwd = makeExecApprovalsTempDir();
    const env = makePathEnv(cwd);
    makeExecutable(cwd, "sh");
    const script = makeExecutable(cwd, "task.sh");
    makeExecutable(cwd, "task.sh ");
    const options = { cwd, env, allowlist: [{ pattern: script }] };
    for (const command of [
      'x=local\nsh "task.sh "',
      'sh "task.sh "; x=local',
      'sh " " task.sh',
      '"sh " task.sh',
      'sh "' + script + ' "',
    ]) {
      const { allowlistSatisfied, segments } = await evaluate(command, options);
      expect(allowlistSatisfied, command).toBe(false);
      const entries = await resolveAllowAlwaysPatternEntries({ segments, cwd, env });
      expect(
        entries.map((entry) => entry.pattern),
        command,
      ).not.toContain(script);
    }
    expect((await evaluate("x=local\nsh task.sh", options)).allowlistSatisfied).toBe(true);
    expect((await evaluate('x=local; sh task.sh " data "', options)).allowlistSatisfied).toBe(true);
  });

  it("distinguishes literal and expanded home paths for grants and persistence", async () => {
    const cwd = makeExecApprovalsTempDir();
    const env = { ...makePathEnv(cwd), HOME: cwd };
    makeExecutable(cwd, "sh");
    const directory = path.join(cwd, "~");
    fs.mkdirSync(directory);
    const literal = makeExecutable(directory, "task.sh");
    const allowlist = [{ pattern: literal }];
    const selected = await evaluate('x=local; sh "~/task.sh"', { cwd, env, allowlist });
    expect(selected.allowlistSatisfied).toBe(true);
    expect(
      await resolveAllowAlwaysPatternEntries({ segments: selected.segments, cwd, env }),
    ).toMatchObject([{ pattern: literal }]);
    const script = makeExecutable(cwd, "task.sh");
    const options = { cwd, env, allowlist: [{ pattern: script }] };
    for (const command of ["sh ~/task.sh", "x=local; sh ~/task.sh"]) {
      expect(
        (await evaluate(command, { ...options, unknownInheritedEnv: true })).allowlistSatisfied,
      ).toBe(false);
      expect(
        (await evaluate(command, { ...options, shellArgv: ["bash", "-lc", command] }))
          .allowlistSatisfied,
      ).toBe(false);
      expect((await evaluate(command, { cwd, env, allowlist })).allowlistSatisfied).toBe(false);
      const { segments, allowlistSatisfied } = await evaluate(command, options);
      expect(allowlistSatisfied).toBe(true);
      const saved = await resolveAllowAlwaysPatternEntries({ segments, cwd, env });
      expect(saved).toMatchObject([{ pattern: script }]);
      expect((await evaluate(command, { cwd, env, allowlist: saved })).allowlistSatisfied).toBe(
        true,
      );
    }
    for (const command of ["HOME=other; sh ~/task.sh", 'sh "~/task.sh"']) {
      expect((await evaluate(command, options)).allowlistSatisfied).toBe(false);
    }
  });

  it("preserves populated lookup variables on exact self reads", async () => {
    for (const command of ["bash -c 'PATH=$PATH && true'", "bash -c 'HOME=\"$HOME\"; true'"]) {
      expect(
        (await evaluate(command, { env: { PATH: "/bin", HOME: "/tmp" } })).allowlistSatisfied,
      ).toBe(true);
      expect((await evaluate(command, { env: { PATH: "", HOME: "" } })).allowlistSatisfied).toBe(
        false,
      );
    }
  });

  it("keeps ordinary locals eligible for the allowlist", async () => {
    const result = await evaluate("random='6+1'; home=$HOME; x=(one two); true");
    expect(result.allowlistSatisfied).toBe(true);
  });

  it.each([
    "bash -c 'PROMPT4=trace; BASH_ENV=local; true'",
    "bash -a +a -c 'BASH_ENV=local; true'",
    "bash -o allexport +o allexport -c 'BASH_ENV=local; true'",
    "bash -oo errexit allexport +o allexport -c 'ZDOTDIR=local; true'",
    "bash -c 'ZDOTDIR=local; true'",
    "bash -c 'RANDOM=2; true'",
    "bash -c 'RANDOM=2 && true'",
    "bash -c 'RANDOM=-2 || true'",
    "bash -c 'OPTIND=+2 && true'",
    "dash -xc 'PS4=label && true'",
    "bash -a +a -c 'GIT_PAGER=fixture; true'",
    "bash -ac 'GIT_PAGER=cat; true'",
    "bash -ac 'PAGER=; true'",
    "bash -c 'OPTIND=2; true'",
    "bash -c 'HISTCMD=2; true'",
    "bash -c 'SRANDOM=2; true'",
    "bash -xc 'PS4=label; true'",
    "bash -c 'GIT_SSH_COMMAND=local; true'",
    "bash -c 'GIT_CONFIG_GLOBAL=local; true'",
    "bash -c 'CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUNNER=local; true'",
    "bash -c 'RANDOM=2; true; true'",
    "dash -xc 'PS4=label; true; true'",
    "bash -ac 'HISTFILE=local; true'",
    "bash -c 'PYTHONUSERBASE=local; true'",
    "bash -o allexport +a -c 'XDG_CONFIG_HOME=local; true'",
    "dash -xc 'PS4=label; true'",
    "bash -o allexport +oo errexit allexport -c 'BASH_ENV=local; true'",
    "bash -ac 'fruit=apple; true'",
    "bash -a +a -c 'LD_PRELOAD=fixture; true'",
  ])("keeps ordinary values eligible across shell option changes: %s", async (command) => {
    expect((await evaluate(command)).allowlistSatisfied).toBe(true);
  });

  it("checks every neighbor of an inert assignment", async () => {
    for (const command of ["RANDOM=2; true; true", "true; OPTIND=2\ntrue"]) {
      const result = await evaluate(command, { shellArgv: ["bash", "-c", command] });
      expect(result.allowlistSatisfied, command).toBe(true);
    }
    for (const command of [
      "RANDOM=2; unlisted; true",
      "RANDOM=2; true; unlisted",
      "bash -c 'RANDOM=2; true; unlisted'",
      "bash -c 'RANDOM=2 && unlisted'",
      "HOME=profile; RANDOM=2; true",
    ]) {
      const result = await evaluate(command, { shellArgv: ["bash", "-c", command] });
      expect(result.allowlistSatisfied, command).toBe(false);
    }
  });

  it("limits a wrapper grant to the risks inside its arguments", async () => {
    const cwd = makeExecApprovalsTempDir();
    const options = {
      cwd,
      env: makePathEnv(cwd),
      allowlist: [{ pattern: makeExecutable(cwd, "bash"), argPattern: "^-c true >/dev/null$" }],
    };
    const wrapper = "bash -c 'true >/dev/null'";
    expect((await evaluate(wrapper, options)).allowlistSatisfied).toBe(true);
    expect((await evaluate(`${wrapper}; RANDOM=2`, options)).allowlistSatisfied).toBe(false);
    for (const [suffix, allowed] of [
      ["; RANDOM=2", false],
      ["; localValue=2", true],
    ] as const) {
      const command = wrapper + suffix;
      const result = await evaluate(command, { ...options, shellArgv: ["bash", "-c", command] });
      expect(result.allowlistSatisfied, command).toBe(allowed);
    }
  });

  it.each(["\r", "\v", "\f"])(
    "requires approval for shell text containing %j",
    async (separator) => {
      if (process.platform === "win32") {
        return;
      }
      const dir = makeExecApprovalsTempDir();
      const toolPath = makeExecutable(dir, "tool");
      for (const { command, allowlist } of [
        { command: `true${separator}#; printf unexpected`, allowlist: [] },
        { command: `tool arg${separator}#; printf unexpected`, allowlist: [{ pattern: toolPath }] },
        { command: `sh -c 'true${separator}#; printf unexpected'`, allowlist: [] },
        {
          command: `sh -c $'true\\x${separator.charCodeAt(0).toString(16)}#; printf unexpected'`,
          allowlist: [],
        },
      ]) {
        const result = await evaluate(command, {
          allowlist,
          cwd: dir,
          env: makePathEnv(dir),
        });
        expect(result).toMatchObject({ analysisOk: false, allowlistSatisfied: false });
        expect(requiresExecApproval({ ask: "on-miss", security: "allowlist", ...result })).toBe(
          true,
        );
      }
    },
  );

  it("keeps POSIX whitespace eligible for builtin authorization", async () => {
    if (process.platform === "win32") {
      return;
    }
    const result = await evaluate("true \t# comment\ntrue");
    expect(result).toMatchObject({ analysisOk: true, allowlistSatisfied: true });
  });

  it.each([
    { command: `echo "$HOME"; python3 -c 'print(1)'`, analysisOk: false, first: ["echo", "$HOME"] },
    { command: `sh -c 'echo ok; python3 -c "print(1)"'`, analysisOk: true, first: ["echo", "ok"] },
  ])("keeps inline-eval segments visible for $command", async ({ command, analysisOk, first }) => {
    const result = await evaluate(command);
    expect(result).toMatchObject({ analysisOk, allowlistSatisfied: false });
    expect(result.segments.map((segment) => segment.argv)).toEqual([
      first,
      ["python3", "-c", "print(1)"],
    ]);
  });

  it("keeps glued allowlisted inline-eval commands one-shot in strict mode", async () => {
    const dir = makeExecApprovalsTempDir();
    const pythonPath = makeExecutable(dir, "python3");
    const env = makePathEnv(dir);
    const command = "python3 -xcprint";
    const result = await evaluate(command, {
      allowlist: [{ pattern: pythonPath }],
      cwd: dir,
      env,
    });
    expect(result).toMatchObject({ analysisOk: true, allowlistSatisfied: true });
    expect(result.segments.map((segment) => segment.argv)).toEqual([["python3", "-xcprint"]]);
    expect(
      await resolveAllowAlwaysPersistenceDecision({
        segments: result.segments,
        authorizationPlan: result.authorizationPlan,
        commandText: command,
        platform: process.platform,
        cwd: dir,
        env,
        strictInlineEval: true,
      }),
    ).toEqual({ kind: "one-shot", reasons: expect.arrayContaining(["no-reusable-pattern"]) });
  });

  const controlReason = "Shell command contains unsupported control characters";
  const separatorReason = "ambiguous-token-separator";
  it.each([
    ["tool -s \v#;touch x", controlReason],
    ["tool -s \f#;touch x", controlReason],
    ["tool -s \r#;touch x", controlReason],
    ["tool -s \\ #;touch x", separatorReason],
    ["tool -s \\\t#;touch x", separatorReason],
    ["\v#;touch x", controlReason],
    ["tool -s ==\ntouch x", separatorReason],
    ["tool -s ==\r\ntouch x", controlReason],
    ["tool -s =~\ntouch x", separatorReason],
  ])(
    "requires approval when the shell may split tokens differently: %j",
    async (command, reason) => {
      const dir = makeExecApprovalsTempDir();
      const result = await evaluate(command, {
        allowlist: [{ pattern: makeExecutable(dir, "tool") }],
        cwd: dir,
        env: makePathEnv(dir),
      });
      expect(result).toMatchObject({ analysisOk: false, allowlistSatisfied: false });
      expect(result.authorizationPlan).toMatchObject({
        ok: false,
        reason,
      });
    },
  );

  it("keeps ordinary separators and comments eligible for the allowlist", async () => {
    const dir = makeExecApprovalsTempDir();
    const result = await evaluate("  tool -s  -a\t# note\ntool -v;# note\n", {
      allowlist: [{ pattern: makeExecutable(dir, "tool") }],
      cwd: dir,
      env: makePathEnv(dir),
    });
    expect(result).toMatchObject({ allowlistSatisfied: true });
  });

  it.each(["NODE_OPTIONS=--x tool", "NODE_OPTIONS+=--x tool"])(
    "keeps env-assignment preludes prompt-only for allowlisted executables: %s",
    async (command) => {
      const dir = makeExecApprovalsTempDir();
      const toolPath = makeExecutable(dir, "tool");
      const result = await evaluate(command, {
        allowlist: [{ pattern: toolPath }],
        cwd: dir,
        env: makePathEnv(dir),
      });
      expect(result).toMatchObject({ analysisOk: true, allowlistSatisfied: false });
      expect(result.authorizationPlan?.groups[0]?.candidates[0]).toMatchObject({
        trustMode: "prompt-only",
        reasons: ["shell-env-assignment"],
      });
    },
  );

  it.each([
    ["./sh -c 'git status'", ["git"], null, [["./sh", "-c", "git status"]]],
    [
      "sleep 10 & echo done",
      ["sleep", "echo"],
      "background",
      [
        ["sleep", "10"],
        ["echo", "done"],
      ],
    ],
    ["echo safe \\\nunsafe", ["echo"], "line-continuation", null],
    ["tr x\n\\id", ["tr"], "line-continuation", null],
    ["y='a[$(id)]'; x=$((y)); :", [], "dynamic-assignment", null],
    ["label=blue; true", [], "dynamic-assignment", null],
    ["for ((; 0; )); do true; done", [], "for", [["true"]]],
    ["x[y]=1; true", [], "dynamic-assignment", null],
    ["y='a[$(id)]'; x=([y]=1); true", [], "dynamic-assignment", null],
    ["y='a[$(id)]'; x=([y]+=1); true", [], "dynamic-assignment", null],
  ] as const)(
    "requires approval for unsafe shell syntax: %s",
    async (command, bins, reason, argv) => {
      const result = await evaluate(command, { safeBins: new Set(bins) });
      expect(result).toMatchObject({ analysisOk: reason === null, allowlistSatisfied: false });
      if (reason) {
        expect(result.authorizationPlan).toMatchObject({ ok: false, reason });
      } else {
        expect(result.segmentSatisfiedBy).toEqual([null]);
      }
      if (argv) {
        expect(result.segments.map((segment) => segment.argv)).toEqual(argv);
      }
      expect(requiresExecApproval({ ask: "on-miss", security: "allowlist", ...result })).toBe(true);
    },
  );
});
