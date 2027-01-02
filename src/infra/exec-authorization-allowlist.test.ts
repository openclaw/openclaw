import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { detectInlineEvalInSegments } from "./command-analysis/risks.js";
import { resolveAllowAlwaysPatternEntries } from "./exec-approvals-allowlist.js";
import {
  makeExecutable,
  makePathEnv,
  makeExecApprovalsTempDir,
} from "./exec-approvals-test-helpers.js";
import {
  buildCwdBoundHashedArgPattern,
  evaluateShellAllowlistWithAuthorization,
  requiresExecApproval,
  resolveAllowAlwaysPersistenceDecision,
} from "./exec-approvals.js";
import { getTrustedSafeBinDirs } from "./exec-safe-bin-trust.js";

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

it.each(["pwsh.exe", "powershell.exe", "bash.exe"])(
  "keeps inline code visible without granting a Windows Bash command through %s",
  async (shell) => {
    const direct = shell === "bash.exe";
    const inspect = (script: string, padded = false) => {
      const command = direct ? script : "bash.exe -c '" + script.replaceAll("'", "''") + "'";
      return evaluate(
        padded && !direct ? " \t" + command.replaceAll("\n", "\r\n") + " " : command,
        {
          platform: "win32",
          shellArgv: direct ? [shell, "-c", script] : [shell, "-Command"],
          allowlist: [{ pattern: "*" }],
        },
      );
    };
    const prefix = "printf 'part*'\n";
    for (const middle of ["", "cat - <<EOF\n\\\\\nordinary\nEOF\n"]) {
      const result = await inspect(prefix + middle + "node -e 'console.log(278)'", !middle);
      expect(result).toMatchObject({
        analysisOk: false,
        allowlistSatisfied: false,
        allowlistMatches: [],
      });
      expect(
        await resolveAllowAlwaysPersistenceDecision({
          platform: "win32",
          segments: result.segments,
          authorizationPlan: result.authorizationPlan,
        }),
      ).toMatchObject({ kind: "one-shot" });
      expect(detectInlineEvalInSegments(result.segments)?.argv).toEqual([
        "node",
        "-e",
        "console.log(278)",
      ]);
    }
    const nested = await inspect("bash -c 'node -p 278' 'part*'");
    expect(nested.analysisOk).toBe(true);
    expect(nested.segments).toHaveLength(1);
    expect(nested.segments[0]?.argv[0]).toBe(direct ? "bash" : "bash.exe");
    expect(detectInlineEvalInSegments(nested.segments)?.argv).toEqual(["node", "-p", "278"]);
    for (const data of [
      prefix + "node reviewed.cjs 'part*'",
      prefix + "cat - <<'EOF'\n$(node -e 'console.log(278)')\nEOF",
    ]) {
      const result = await inspect(data);
      expect(detectInlineEvalInSegments(result.segments)).toBeNull();
    }
  },
);

describe.skipIf(process.platform === "win32")("authorization-backed exec allowlist", () => {
  it("requires each dispatch rule with its own arguments, including for a safe bin", async () => {
    const cwd = makeExecApprovalsTempDir();
    const env = makePathEnv(cwd);
    const outer = { pattern: makeExecutable(cwd, "env") };
    const lock = { pattern: makeExecutable(cwd, "flock"), argPattern: "^-n guard wc -l$" };
    const child = { pattern: makeExecutable(cwd, "wc"), argPattern: "^-l$" };
    const command = "env flock -n guard wc -l";
    const safe = {
      safeBins: new Set(["wc"]),
      trustedSafeBinDirs: await getTrustedSafeBinDirs({ extraDirs: [cwd] }),
    };
    for (const allowlist of [
      [outer, lock],
      [outer, child],
      [lock, child],
    ]) {
      expect((await evaluate(command, { cwd, env, allowlist })).allowlistSatisfied).toBe(false);
    }
    const options = { cwd, env, allowlist: [outer, lock, child] };
    expect((await evaluate(command, options)).allowlistMatches.map((m) => m.pattern)).toEqual([
      outer.pattern,
      lock.pattern,
      child.pattern,
    ]);
    expect((await evaluate("env flock -n other wc -l", options)).allowlistSatisfied).toBe(false);
    expect((await evaluate(command, { cwd, env, ...safe })).allowlistSatisfied).toBe(false);
    const granted = await evaluate(command, { cwd, env, ...safe, allowlist: [outer, lock] });
    expect(granted.segmentSatisfiedBy).toEqual(["safeBins"]);
    expect(granted.allowlistMatches.map((m) => m.pattern)).toEqual([outer.pattern, lock.pattern]);
    expect(
      (await evaluate("/usr/bin/env -- wc -l", { cwd, env, ...safe })).allowlistSatisfied,
    ).toBe(true);
  });

  it("checks the working directory of intermediate launchers after cd", async () => {
    const cwd = makeExecApprovalsTempDir();
    const launcher = makeExecutable(cwd, "nice");
    const child = makeExecutable(cwd, "report");
    const options = { cwd, allowlist: [{ pattern: launcher }, { pattern: child }] };
    const chain = (prefix: string) =>
      evaluate(`cd sub && /usr/bin/env ${prefix} ${child}`, options);
    expect((await chain("./nice")).allowlistSatisfied).toBe(false);
    expect((await chain(launcher)).allowlistSatisfied).toBe(true);
  });

  it.each([
    'sh -c $$";node -e 0"',
    'sh -c "true "$$"#; other"',
    "sh -c true' '$$'#; other'",
    "sh -c 'true'\\$x'; other'",
    "sh -c 'true \"'$\"(other)\"'\"'",
    "[ a || sh -c other ]",
    "[ x =\nsh -c other ]",
    "[ a | sh -c other ]",
    "[ a > output ]",
    "[ a = ${HOME}# > output ]",
    "sh -c '[ a > output ]'",
  ])("does not borrow builtin authority for %s", async (command) => {
    const result = await evaluate(command);
    expect(result.allowlistSatisfied).toBe(false);
    expect(result.authorizationPlan).toMatchObject({ ok: false, inspection: "incomplete" });
  });

  it("distinguishes a script from inline shell code", async () => {
    const literal = await evaluate("sh $ -c true");
    expect(literal).toMatchObject({
      analysisOk: true,
      allowlistSatisfied: false,
      segments: [{ argv: ["sh", "$", "-c", "true"] }],
    });
    expect(await evaluate("sh {1..1} -c true")).toMatchObject({
      analysisOk: false,
      allowlistSatisfied: false,
    });
  });

  it("authorizes cut on stdin without hiding a file behind its delimiter", async () => {
    const cwd = makeExecApprovalsTempDir();
    makeExecutable(cwd, "cut");
    const options = {
      cwd,
      env: makePathEnv(cwd),
      safeBins: new Set(["cut"]),
      trustedSafeBinDirs: await getTrustedSafeBinDirs({ extraDirs: [cwd] }),
    };
    expect((await evaluate("cut -f1 -d $", options)).segmentSatisfiedBy).toEqual(["safeBins"]);
    expect((await evaluate("cut -f1 -d $ data", options)).allowlistSatisfied).toBe(false);
  });

  it("retains literal words in both argument rules and new grants", async () => {
    const cwd = makeExecApprovalsTempDir();
    const pattern = makeExecutable(cwd, "tool");
    const options = {
      cwd,
      env: makePathEnv(cwd),
      allowlist: [{ pattern, argPattern: "^input$" }],
    };
    expect((await evaluate("tool input", options)).allowlistSatisfied).toBe(true);
    for (const word of ["$", "tail$", "==", "=~"]) {
      const command = "tool " + word + " input";
      const result = await evaluate(command, options);
      expect(result.allowlistSatisfied, command).toBe(false);
      const decision = await resolveAllowAlwaysPersistenceDecision({
        ...options,
        segments: result.segments,
        authorizationPlan: result.authorizationPlan,
        commandText: command,
      });
      expect(decision, command).toMatchObject({
        kind: "patterns",
        patterns: [
          { pattern, argPattern: buildCwdBoundHashedArgPattern(["tool", word, "input"], cwd) },
        ],
      });
    }
  });

  it("matches joined quoted brace data against the real literal argument", async () => {
    const cwd = makeExecApprovalsTempDir();
    const options = {
      cwd,
      env: makePathEnv(cwd),
      allowlist: [{ pattern: makeExecutable(cwd, "tool"), argPattern: "^v\\{1\\.\\.3\\}x$" }],
    };
    expect(await evaluate("tool 'v{1..3}'x", options)).toMatchObject({
      allowlistSatisfied: true,
      segments: [{ argv: ["tool", "v{1..3}x"] }],
    });
    for (const command of ["tool v{1..3}x", "tool v{a..z}x"]) {
      expect(await evaluate(command, options)).toMatchObject({
        analysisOk: false,
        allowlistSatisfied: false,
      });
    }
  });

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

  it("requires independent permission for a wrapper and its neighbors", async () => {
    const dir = makeExecApprovalsTempDir();
    const bash = makeExecutable(dir, "bash");
    const options = {
      cwd: dir,
      env: makePathEnv(dir),
      allowlist: [{ pattern: bash, argPattern: "^-c HOME=other && true$" }],
    };
    const wrapper = "bash -c 'HOME=other && true'";
    expect((await evaluate(wrapper, options)).allowlistSatisfied).toBe(true);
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

  it("matches the original two-file sed grant without granting a changed program", async () => {
    const cwd = makeExecApprovalsTempDir();
    const options = {
      cwd,
      env: makePathEnv(cwd),
      allowlist: [
        { pattern: makeExecutable(cwd, "sed"), argPattern: "^-nf [.]/one -f [.]/two input$" },
      ],
    };
    expect((await evaluate("sed -nf ./one -f ./two input", options)).allowlistSatisfied).toBe(true);
    expect((await evaluate("sed -nf ./one -f ./three input", options)).allowlistSatisfied).toBe(
      false,
    );
  });

  it("keeps a saved mawk grant bound to its arguments and cwd under AWKPATH", async () => {
    const cwd = makeExecApprovalsTempDir();
    const pattern = makeExecutable(cwd, "mawk");
    const argv = [pattern, "-f", "one.awk", "-f", "two.awk", "input.txt"];
    const env = { ...makePathEnv(cwd), AWKPATH: makeExecApprovalsTempDir() };
    const allowlist = [{ pattern, argPattern: buildCwdBoundHashedArgPattern(argv, cwd) }];
    const command = argv.join(" ");
    const options = { cwd, env, allowlist };
    expect((await evaluate(command, options)).allowlistSatisfied).toBe(true);
    expect(
      (await evaluate(command.replace("one.awk", "./one.awk"), options)).allowlistSatisfied,
    ).toBe(false);
    expect((await evaluate(command, { ...options, cwd: env.AWKPATH })).allowlistSatisfied).toBe(
      false,
    );
  });

  it("does not use local mawk identity to approve a remote program search", async () => {
    const cwd = makeExecApprovalsTempDir();
    const mawk = makeExecutable(cwd, "mawk");
    const options = {
      cwd,
      env: makePathEnv(cwd),
      unknownInheritedEnv: true,
      remoteAbsolutePaths: true,
      allowlist: [{ pattern: "*" }],
    };
    expect((await evaluate(`${mawk} -f rules.awk`, options)).allowlistSatisfied).toBe(false);
    expect((await evaluate(`${mawk} -f ./rules.awk`, options)).allowlistSatisfied).toBe(true);
  });

  it("keeps AWKPATH protection for a mawk alias of gawk", async () => {
    const cwd = makeExecApprovalsTempDir();
    fs.symlinkSync(makeExecutable(cwd, "gawk"), path.join(cwd, "mawk"));
    const options = { cwd, env: makePathEnv(cwd), allowlist: [{ pattern: "*" }] };
    const command = "mawk -f one.awk -f two.awk input.txt";
    expect((await evaluate(command, options)).allowlistSatisfied).toBe(true);
    const env = { ...options.env, AWKPATH: makeExecApprovalsTempDir() };
    expect((await evaluate(command, { ...options, env })).allowlistSatisfied).toBe(false);
  });

  it("matches literal gawk includes only with an applicable explicit grant", async () => {
    const cwd = makeExecApprovalsTempDir();
    const pattern = makeExecutable(cwd, "gawk");
    const options = { cwd, env: makePathEnv(cwd), allowlist: [{ pattern }] };
    for (const command of [
      "gawk -i ./lib -f ./rules input",
      "gawk --include=./lib --file=./rules input",
    ]) {
      expect((await evaluate(command, options)).allowlistSatisfied).toBe(true);
    }
    for (const command of ["gawk -i ./l* -f ./rules input", "gawk -i ./lib -f ./r* input"]) {
      expect((await evaluate(command, options)).allowlistSatisfied).toBe(false);
    }
  });

  it.each(["sed", "gsed", "awk", "gawk", "mawk", "nawk"])(
    "respects explicit multi-file %s grants without using skill trust",
    async (name) => {
      const cwd = makeExecApprovalsTempDir();
      const env = makePathEnv(cwd);
      const flag = name.endsWith("sed") ? "-nf" : "-f";
      const command = `${name} ${flag} ./one -f ./two input`;
      const pattern = makeExecutable(cwd, name);
      const exact = { pattern, argPattern: `^${flag} [.]/one -f [.]/two input$` };
      const wildcard = { pattern: "*" };
      const options = {
        cwd,
        env,
        autoAllowSkills: true,
        skillBins: [{ name, resolvedPath: pattern }],
      };
      for (const allowlist of [
        [exact],
        [wildcard],
        [{ pattern }],
        [wildcard, exact],
        [exact, wildcard],
      ]) {
        const result = await evaluate(command, { ...options, allowlist });
        expect(result.allowlistSatisfied).toBe(true);
        expect(result.allowlistMatches).toEqual([
          allowlist.includes(wildcard) ? wildcard : allowlist[0],
        ]);
      }
      expect((await evaluate(command, options)).allowlistSatisfied).toBe(false);
      expect(
        (await evaluate(command.replace("./two", "./other"), { ...options, allowlist: [exact] }))
          .allowlistSatisfied,
      ).toBe(false);
      expect(
        (await evaluate(`${name} ${flag} ./one input`, { ...options, allowlist: [{ pattern }] }))
          .allowlistSatisfied,
      ).toBe(true);
    },
  );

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
    "setopt ALLEXPORT",
    'setopt -m "allexp*"; unsetopt ALLEXPORT',
    "set -a; set +o ALL_EXPORT",
  ])("requires a payload grant even after Zsh option changes (%s)", async (options) => {
    const cwd = makeExecApprovalsTempDir();
    const zsh = makeExecutable(cwd, "zsh");
    const result = await evaluate(`zsh -fc '${options}; BASH_ENV=./startup; /bin/bash -c true'`, {
      cwd,
      env: makePathEnv(cwd),
      autoAllowSkills: true,
      skillBins: [{ name: "zsh", resolvedPath: zsh }],
    });
    expect(result.allowlistSatisfied).toBe(false);
  });

  it("does not authorize an assignment by matching a literal script operand", async () => {
    const cwd = makeExecApprovalsTempDir();
    const env = makePathEnv("/bin:/usr/bin");
    makeExecutable(cwd, "sh");
    const script = makeExecutable(cwd, "[ab].sh");
    const options = { cwd, env, allowlist: [{ pattern: script }] };
    const literal = 'sh "[ab].sh"';
    const untrusted = await evaluate(literal, { ...options, env: makePathEnv(cwd) });
    expect(untrusted.allowlistSatisfied).toBe(false);
    expect(
      await resolveAllowAlwaysPatternEntries({
        segments: untrusted.segments,
        cwd,
        env: makePathEnv(cwd),
      }),
    ).toEqual([]);
    const direct = await evaluate(literal, options);
    expect(direct.allowlistSatisfied).toBe(true);
    expect(
      await resolveAllowAlwaysPatternEntries({ segments: direct.segments, cwd, env }),
    ).toMatchObject([{ pattern: script }]);
    for (const command of [
      "x=local; sh [ab].sh",
      "x=local; " + literal,
      "bash -c 'x=local; " + literal + "'",
    ]) {
      expect((await evaluate(command, options)).allowlistSatisfied, command).toBe(false);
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
    for (const command of ["~/report", report]) {
      expect((await evaluate(command, options)).allowlistSatisfied, command).toBe(true);
    }
    for (const command of [
      '"~/report"',
      "\\~/report",
      "x=local; ~/report",
      "HOME=other; ~/report",
    ]) {
      expect((await evaluate(command, options)).allowlistSatisfied, command).toBe(false);
    }
  });

  it("uses the exact script operand for a grant and for persistence", async () => {
    const cwd = makeExecApprovalsTempDir();
    const env = makePathEnv("/bin:/usr/bin");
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
    expect((await evaluate("sh task.sh", options)).allowlistSatisfied).toBe(true);
    expect((await evaluate('sh task.sh " data "', options)).allowlistSatisfied).toBe(true);
  });

  it("distinguishes literal and expanded home paths for grants and persistence", async () => {
    const cwd = makeExecApprovalsTempDir();
    const env = { ...makePathEnv("/bin:/usr/bin"), HOME: cwd };
    const directory = path.join(cwd, "~");
    fs.mkdirSync(directory);
    const literal = makeExecutable(directory, "task.sh");
    const allowlist = [{ pattern: literal }];
    const selected = await evaluate('sh "~/task.sh"', { cwd, env, allowlist });
    expect(selected.allowlistSatisfied).toBe(true);
    expect(
      await resolveAllowAlwaysPatternEntries({ segments: selected.segments, cwd, env }),
    ).toMatchObject([{ pattern: literal }]);
    const script = makeExecutable(cwd, "task.sh");
    const options = { cwd, env, allowlist: [{ pattern: script }] };
    const command = "sh ~/task.sh";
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
    expect((await evaluate("sh ~/task.sh report~", options)).allowlistSatisfied).toBe(true);
    expect((await evaluate("sh ~/task.sh ~/report", options)).allowlistSatisfied).toBe(false);
    const saved = await resolveAllowAlwaysPatternEntries({ segments, cwd, env });
    expect(saved).toMatchObject([{ pattern: script }]);
    expect((await evaluate(command, { cwd, env, allowlist: saved })).allowlistSatisfied).toBe(true);
    for (const other of ["x=local; sh ~/task.sh", "HOME=other; sh ~/task.sh", 'sh "~/task.sh"']) {
      expect((await evaluate(other, options)).allowlistSatisfied).toBe(false);
    }
  });

  it.each([
    "random='6+1'; home=$HOME; x=(one two); true",
    "RANDOM=2; true; true",
    "true; OPTIND=2\ntrue",
    "bash -c 'PATH=$PATH && true'",
    "bash -c 'HOME=\"$HOME\"; true'",
    "dash -xc 'PS4=label; true'",
    "bash -c 'RANDOM=2 && true'",
    "bash -c 'RANDOM=2; true; unlisted'",
  ])("does not use a neighboring grant for %s", async (command) => {
    const result = await evaluate(command, { shellArgv: ["bash", "-c", command] });
    expect(result.allowlistSatisfied).toBe(false);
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
    expect((await evaluate(`true && ${wrapper}`, options)).allowlistSatisfied).toBe(false);
    for (const suffix of ["; RANDOM=2", "; localValue=2"]) {
      const command = wrapper + suffix;
      const result = await evaluate(command, { ...options, shellArgv: ["bash", "-c", command] });
      expect(result.allowlistSatisfied, command).toBe(false);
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

  it("keeps locale-dependent output out of saved argument rules", async () => {
    const cwd = makeExecApprovalsTempDir();
    const options = {
      cwd,
      env: makePathEnv(cwd),
      allowlist: [{ pattern: makeExecutable(cwd, "printf"), argPattern: "^%s text$" }],
    };
    expect((await evaluate('printf %s "text"', options)).allowlistSatisfied).toBe(true);
    const command = 'printf %s $"text"';
    const result = await evaluate(command, options);
    expect(result.allowlistSatisfied).toBe(false);
    expect(
      await resolveAllowAlwaysPersistenceDecision({
        segments: result.segments,
        authorizationPlan: result.authorizationPlan,
        commandText: command,
        cwd,
      }),
    ).toMatchObject({ kind: "one-shot" });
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

  it.each(["direct", "wrapped"])("checks the next command after a %s pipeline", async (form) => {
    const cwd = makeExecApprovalsTempDir();
    const allowlist = ["emit", "filter", "show"].map((name) => ({
      pattern: makeExecutable(cwd, name),
    }));
    const check = (name: string) => {
      const command = "emit one | filter | show\n" + name + " && emit ok";
      return evaluate(form === "direct" ? command : "sh -c '" + command + "'", {
        cwd,
        env: makePathEnv(cwd),
        allowlist,
      });
    };
    const covered = await check("show");
    expect(covered).toMatchObject({ analysisOk: true, allowlistSatisfied: true });
    expect(covered.authorizationPlan?.groups.map((group) => group.candidates.length)).toEqual([
      3, 1, 1,
    ]);
    const missing = await check("other");
    expect(missing).toMatchObject({ analysisOk: true, allowlistSatisfied: false });
    expect(missing.segments.map((segment) => segment.argv)).toContainEqual(["other"]);
    expect(requiresExecApproval({ ask: "on-miss", security: "allowlist", ...missing })).toBe(true);
  });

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
