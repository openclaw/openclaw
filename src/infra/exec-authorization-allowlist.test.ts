import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { detectInlineEvalInSegments } from "./command-analysis/risks.js";
import { resolveAllowAlwaysPatternEntries } from "./exec-approvals-allowlist.js";
import {
  makeExecutable,
  makePathEnv,
  makeExecApprovalsTempDir,
  simulateInstalledShell,
} from "./exec-approvals-test-helpers.js";
import {
  buildCwdBoundHashedArgPattern,
  evaluateShellAllowlistWithAuthorization,
  requiresExecApproval,
  resolveAllowAlwaysPersistenceDecision,
} from "./exec-approvals.js";
import { resolveExecSafeBinRuntimePolicy } from "./exec-safe-bin-runtime-policy.js";

function shellEnv(cwd?: string) {
  return { PATH: [cwd, "/bin", "/usr/bin"].filter(Boolean).join(path.delimiter) };
}

function evaluate(
  command: string,
  options: Partial<Parameters<typeof evaluateShellAllowlistWithAuthorization>[0]> = {},
) {
  return evaluateShellAllowlistWithAuthorization({
    command,
    env: shellEnv(),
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
    "sh $ -c true",
    "sh {1..1} -c true",
    '  sh -c "true "$"note"',
    'sh -c "true "$$"note"',
    "sh -c true' '$$'note'",
    "sh -c 'true'\\$suffix",
    "sh -c \"true \"$'note'",
    "sh -c $'true note'",
  ])("requires approval for the actual shell invocation: %s", async (command) => {
    const result = await evaluate(command);
    expect(result.allowlistSatisfied).toBe(false);
    expect(requiresExecApproval({ ask: "on-miss", security: "allowlist", ...result })).toBe(true);
  });

  it.each([
    "true =~ item; other ]",
    "[ a || other ]",
    "[ a | other ]",
    "[ a > result ]",
    "[ a =\nother ]",
    "true == $\nother",
  ])("does not extend builtin trust across shell syntax in %s", async (command) => {
    expect((await evaluate(command)).allowlistSatisfied).toBe(false);
  });

  it.each(["[ a == b ]", "[ 'a;b' = c ]", "test a = b", "test a == b", "  true '==' # note"])(
    "keeps ordinary predicates and quoted literals eligible: %s",
    async (command) => {
      expect((await evaluate(command)).allowlistSatisfied).toBe(true);
    },
  );

  it("delegates script and payload grants only to the literal shell", async () => {
    const cwd = makeExecApprovalsTempDir();
    const options = {
      cwd,
      env: shellEnv(cwd),
      allowlist: [{ pattern: makeExecutable(cwd, "job") }],
    };
    makeExecutable(cwd, "sh ");
    expect((await evaluate("sh ./job", options)).allowlistSatisfied).toBe(true);
    for (const command of ["'sh ' ./job", "'sh ' -c true", "'sh ' -c '\"$0\" \"$@\"' ./job"]) {
      expect((await evaluate(command, options)).allowlistSatisfied, command).toBe(false);
    }
  });

  it("preserves case-normalized filter configuration and profile limits", async () => {
    const cwd = fs.realpathSync(makeExecApprovalsTempDir());
    makeExecutable(cwd, "MyFilter");
    makeExecutable(cwd, "wc");
    const options = {
      cwd,
      env: makePathEnv(cwd),
      ...(await resolveExecSafeBinRuntimePolicy({
        global: {
          safeBins: ["myfilter", "WC"],
          safeBinTrustedDirs: [cwd],
          safeBinProfiles: { myfilter: { maxPositional: 0 }, wc: { deniedFlags: ["-w"] } },
        },
        local: { safeBinProfiles: { WC: { deniedFlags: ["-l"] } } },
      })),
    };
    expect(options.unprofiledSafeBins).toEqual([]);
    expect(options.safeBinProfiles.wc?.deniedFlags).toEqual(new Set(["-l"]));
    for (const command of ["MyFilter", "wc"]) {
      expect((await evaluate(command, options)).allowlistSatisfied, command).toBe(true);
    }
    for (const command of ["MyFilter file", "wc -l", "wc -w"]) {
      expect((await evaluate(command, options)).allowlistSatisfied, command).toBe(false);
    }
  });

  it.each(["RANDOM=2", "x=ok"])(
    "refuses standalone %s before both builtins and scripts",
    async (assignment) => {
      const cwd = makeExecApprovalsTempDir();
      const options = { cwd, allowlist: [{ pattern: makeExecutable(cwd, "job") }] };
      expect((await evaluate("bash -c 'true; true'", options)).allowlistSatisfied).toBe(true);
      expect(
        (await evaluate(`bash -c '${assignment}; true; true'`, options)).allowlistSatisfied,
      ).toBe(false);
      expect((await evaluate(`bash -c '${assignment}; sh job'`, options)).allowlistSatisfied).toBe(
        false,
      );
    },
  );

  it("inspects the physical shell behind a positional alias without granting it", async () => {
    const cwd = makeExecApprovalsTempDir();
    fs.symlinkSync(makeExecutable(cwd, "python3.12"), path.join(cwd, "python3"));
    fs.symlinkSync("/bin/bash", path.join(cwd, "runner"));
    fs.symlinkSync("/bin/echo", path.join(cwd, "ordinary"));
    const forward = `sh -c '"$0" "$@"'`;
    const inspect = async (command: string) => {
      const result = await evaluate(command, { cwd, env: shellEnv(cwd) });
      expect(result.allowlistSatisfied).toBe(false);
      return detectInlineEvalInSegments(result.segments);
    };
    for (const receiver of ["./runner", "runner", "env ./runner", forward + " ./runner"]) {
      expect(await inspect(`${forward} ${receiver} -c 'python3 -c pass'`)).toMatchObject({
        normalizedExecutable: "python3.12",
        flag: "-c",
      });
    }
    expect(await inspect(`${forward} ./runner -c 'echo blue'`)).toBeNull();
    expect(await inspect(`${forward} ./ordinary -c 'python3 -c pass'`)).toBeNull();
  });

  it("inspects literal positional receiver names and interpreter options", async () => {
    const cwd = makeExecApprovalsTempDir();
    const python = makeExecutable(cwd, "python3.12");
    fs.symlinkSync(python, path.join(cwd, "python-link"));
    fs.symlinkSync("/bin/echo", path.join(cwd, "runner"));
    fs.symlinkSync("/bin/bash", path.join(cwd, "runner "));
    const inspect = async (name: string, payload: string) => {
      const result = await evaluate(`sh -c '"$0" "$@"' '${name}' -c '${payload}'`, {
        cwd,
        env: shellEnv(cwd),
      });
      return detectInlineEvalInSegments(result.segments);
    };
    expect(await inspect("runner", "python3 -c pass")).toBeNull();
    expect(await inspect("./runner ", "python3 -c pass")).toMatchObject({ flag: "-c" });
    expect(await inspect("runner ", "python3 -c pass")).toMatchObject({ flag: "-c" });
    expect(await inspect("./python-link", "pass")).toMatchObject({ flag: "-c" });
    expect(await inspect("python-link", "pass")).toMatchObject({ flag: "-c" });
    expect(await inspect("./missing ", "python3 -c pass")).toBeTruthy();
  });

  it("selects the positional parser from the actual dispatcher and child", async () => {
    const cwd = makeExecApprovalsTempDir();
    fs.symlinkSync("/usr/bin/env", path.join(cwd, "forward"));
    fs.symlinkSync(process.execPath, path.join(cwd, "bash"));
    const inspect = async (tail: string) => {
      const result = await evaluate(`sh -c '"$0" "$@"' ${tail}`, { cwd, env: shellEnv(cwd) });
      return detectInlineEvalInSegments(result.segments);
    };
    expect(await inspect("./forward /usr/bin/python3 -c pass")).toMatchObject({ flag: "-c" });
    expect(await inspect("./bash -p 42")).toMatchObject({ flag: "-p" });
    expect(await inspect("./forward ./bash -p 42")).toMatchObject({ flag: "-p" });
    expect(await inspect("./forward /bin/echo -p 42")).toBeNull();
    expect(await inspect("./bash --version")).toBeNull();
  });

  it("checks the launch context of each forwarded child", async () => {
    const cwd = makeExecApprovalsTempDir();
    fs.mkdirSync(path.join(cwd, "sub"));
    fs.symlinkSync("/usr/bin/env", path.join(cwd, "forward"));
    fs.symlinkSync("/bin/echo", path.join(cwd, "runner"));
    fs.symlinkSync(process.execPath, path.join(cwd, "sub", "runner"));
    fs.symlinkSync(process.execPath, path.join(cwd, "command"));
    fs.symlinkSync(process.execPath, path.join(cwd, "run'ner"));
    const inspect = async (tail: string, prefix = "") => {
      const result = await evaluate(`/bin/bash -c '${prefix}"$0" "$@"' ${tail}`, {
        cwd,
        env: shellEnv(cwd),
      });
      return detectInlineEvalInSegments(result.segments);
    };
    expect(await inspect("./forward -C sub ./runner -p 42")).toBeTruthy();
    expect(await inspect("./forward -C sub /usr/bin/env ./runner -p 42")).toBeTruthy();
    expect(await inspect("./forward PATH=sub runner -p 42")).toBeTruthy();
    expect(await inspect("./forward command -p 42")).toMatchObject({ flag: "-p" });
    expect(await inspect("command -p 42", "exec -- ")).toMatchObject({ flag: "-p" });
    expect(await inspect("command -p echo blue")).toBeNull();
    expect(await inspect("./forward COLOR=blue runner -p 42")).toBeNull();
    expect(await inspect("./forward -C sub /bin/echo blue")).toBeNull();
    expect(await inspect("./forward PATH=sub ./runner blue")).toBeNull();
    expect(await inspect("/bin/sh -c 'COLOR=blue PATH=sub runner -p 42'")).toBeTruthy();
    expect(await inspect("/bin/sh -c 'PATH=sub ./runner blue'")).toBeNull();
    expect(await inspect("/bin/sh -c 'COLOR=blue runner blue'")).toBeNull();
    const child = "'/usr/bin/env runner -p 42 PATH=sub'";
    expect(await inspect("/bin/bash -kc " + child)).toBeTruthy();
    expect(await inspect("/bin/bash -o keyword -c " + child)).toBeTruthy();
    expect(await inspect("/bin/bash -c " + child)).toBeNull();
    expect(await inspect("/bin/bash -kc '/usr/bin/env /bin/echo blue PATH=sub'")).toBeNull();
    const quoted = `-c "'./run''ner' -p 42"`;
    makeExecutable(cwd, "zsh");
    expect(await inspect("./zsh -f -o RC_QUOTES " + quoted)).toBeTruthy();
    expect(await inspect("./zsh -f " + quoted)).toBeNull();
  });

  it("uses the shell's assignment and expansion rules before inspecting a child", async () => {
    const cwd = makeExecApprovalsTempDir();
    fs.symlinkSync(process.execPath, path.join(cwd, "run"));
    fs.symlinkSync("/bin/echo", path.join(cwd, "run#"));
    const inspect = async (shell: string, payload: string) => {
      const command = `/bin/sh -c '"$0" "$@"' ${shell} -c "${payload}"`;
      return detectInlineEvalInSegments(
        (await evaluate(command, { cwd, env: shellEnv(cwd) })).segments,
      );
    };
    const child = "/bin/sh MODE=blue -c 'node -p 42'";
    expect(await inspect("/bin/bash -k", child)).toBeTruthy();
    expect(
      await inspect("/bin/bash -o keyword", "/bin/sh MODE='blue' -c 'node -p 42'"),
    ).toBeTruthy();
    expect(await inspect("/bin/bash", child)).toBeNull();
    expect(await inspect("/bin/bash -k", "/bin/sh 'MODE=blue' -c 'node -p 42'")).toBeNull();
    expect(await inspect("/bin/bash -k", "/bin/sh MODE\\=blue -c 'node -p 42'")).toBeNull();
    makeExecutable(cwd, "zsh");
    const zsh = "./zsh -f -o EXTENDED_GLOB";
    expect(await inspect(zsh, "./run# -p 42")).toBeTruthy();
    expect(await inspect(zsh, "'./run#' -p 42")).toBeNull();
    expect(await inspect(zsh, "./run\\# -p 42")).toBeNull();
    expect(await inspect(zsh + " +o EXTENDED_GLOB", "./run# -p 42")).toBeNull();
    fs.mkdirSync(path.join(cwd, "MODE=blue"));
    fs.symlinkSync(process.execPath, path.join(cwd, "MODE=blue/run"));
    fs.symlinkSync("/bin/echo", path.join(cwd, "MODE=blue/plain"));
    expect(await inspect("/bin/bash", "'MODE=blue/run' '--eval=42'")).toMatchObject({
      flag: "--eval",
    });
    expect(await inspect("/bin/bash", "A='one' MODE\\=blue/run -p 42")).toMatchObject({
      flag: "-p",
    });
    expect(await inspect("/bin/bash", "'MODE=blue/plain' -p 42")).toBeNull();
    fs.symlinkSync("/bin/echo", path.join(cwd, "=run"));
    expect(await inspect("./zsh -f", "=run -p 42")).toBeTruthy();
    expect(await inspect("./zsh -f -o EQUALS", "=run -p 42")).toBeTruthy();
    expect(await inspect("./zsh -f", "'=run' -p 42")).toBeNull();
    expect(await inspect("./zsh -f", "\\=run -p 42")).toBeNull();
    expect(await inspect("./zsh -f +o EQUALS", "=run -p 42")).toBeNull();
    expect(await inspect("./zsh -f -o MAGIC_EQUAL_SUBST -o NO_EQUALS", "=run -p 42")).toBeNull();
  });

  it("checks the physical child of transparent dispatchers", async () => {
    const cwd = makeExecApprovalsTempDir();
    fs.symlinkSync(process.execPath, path.join(cwd, "linked"));
    fs.symlinkSync("/usr/bin/nice", path.join(cwd, "forward"));
    const inspect = async (command: string) =>
      detectInlineEvalInSegments((await evaluate(command, { cwd, env: shellEnv(cwd) })).segments);
    expect(await inspect("/usr/bin/env ./linked -p 42")).toMatchObject({ flag: "-p" });
    expect(await inspect("/usr/bin/env -- ./linked -p 42")).toMatchObject({ flag: "-p" });
    expect(await inspect("/usr/bin/env ./linked --version")).toBeNull();
    expect(await inspect("/usr/bin/nice ./linked -p 42")).toMatchObject({ flag: "-p" });
    expect(await inspect("./forward -n 1 ./linked -p 42")).toMatchObject({ flag: "-p" });
    expect(await inspect("/usr/bin/nice ./linked --version")).toBeNull();
    expect(await inspect("/usr/bin/nice /bin/echo -p 42")).toBeNull();
    fs.symlinkSync("/bin/echo", path.join(cwd, "lock"));
    fs.symlinkSync(makeExecutable(cwd, "flock"), path.join(cwd, "nice"));
    expect(await inspect("./nice ./lock ./linked -p 42")).toMatchObject({ flag: "-p" });
    expect(await inspect("./nice ./lock /bin/echo -p 42")).toBeNull();
    makeExecutable(cwd, "gtimeout");
    expect(await inspect("./gtimeout 5 ./linked -p 42")).toMatchObject({ flag: "-p" });
    expect(await inspect("./gtimeout 5 /bin/echo -p 42")).toBeNull();
  });

  it("keeps strict review for uncertain env split strings", async () => {
    const cwd = fs.realpathSync(makeExecApprovalsTempDir());
    const inspect = async (command: string) =>
      detectInlineEvalInSegments((await evaluate(command, { cwd, env: shellEnv(cwd) })).segments);
    const prefix = `/bin/sh -c '"$0" "$@"' /usr/bin/env `;
    expect(await inspect(prefix + "-S 'node\\_-p\\_42'")).toBeTruthy();
    expect(await inspect("/usr/bin/env --split-string='node\\_-p\\_42'")).toBeTruthy();
    expect(await inspect(prefix + "-S '/bin/echo blue'")).toBeNull();
    expect(await inspect(prefix + "-S '/bin/echo \"two words\"'")).toBeNull();
  });

  it("inspects dispatcher aliases, attached timeout values and Zsh command targets", async () => {
    const cwd = fs.realpathSync(makeExecApprovalsTempDir());
    fs.symlinkSync(process.execPath, path.join(cwd, "nice"));
    fs.symlinkSync(process.execPath, path.join(cwd, "linked"));
    makeExecutable(cwd, "gtimeout");
    const inspect = async (command: string) =>
      detectInlineEvalInSegments((await evaluate(command, { cwd, env: shellEnv(cwd) })).segments);
    expect(await inspect("./nice -p 42")).toMatchObject({ flag: "-p" });
    expect(await inspect("/usr/bin/env ./nice -p 42")).toMatchObject({ flag: "-p" });
    expect(await inspect("/usr/bin/env /bin/echo -p 42")).toBeNull();
    expect(await inspect("./nice --version")).toBeNull();
    for (const prefix of [
      "./gtimeout -k1s 5s",
      "./gtimeout -sTERM 5s",
      `/bin/zsh -f -c 'command "$0" "$@"'`,
      `/bin/zsh -f -c 'command -- "$0" "$@"'`,
    ]) {
      expect(await inspect(prefix + " ./linked -p 42")).toBeTruthy();
      expect(await inspect(prefix + " /bin/echo -p 42")).toBeNull();
    }
    expect(await inspect("./gtimeout --unknown 5s ./linked -p 42")).toBeTruthy();
  });

  it.each(["genv", "gtimeout"])(
    "withholds a positional dispatcher grant for %s and its alias",
    async (launcher) => {
      const cwd = fs.realpathSync(makeExecApprovalsTempDir());
      const pattern = makeExecutable(cwd, launcher);
      fs.symlinkSync(pattern, path.join(cwd, "forward"));
      const env = shellEnv(cwd);
      const args = launcher === "genv" ? "node ./job.mjs" : "5 node ./job.mjs";
      for (const name of [launcher, "forward"]) {
        const result = await evaluate(`/bin/sh -c '"$0" "$@"' ./${name} ${args}`, {
          cwd,
          env,
          allowlist: [{ pattern }],
        });
        expect(result.allowlistSatisfied).toBe(false);
        expect(
          await resolveAllowAlwaysPatternEntries({ cwd, env, segments: result.segments }),
        ).toEqual([]);
      }
    },
  );

  it.runIf(fs.existsSync("/bin/zsh"))(
    "distinguishes positional Zsh builtins from external executables",
    async () => {
      const cwd = fs.realpathSync(makeExecApprovalsTempDir());
      const pattern = makeExecutable(cwd, "emulate");
      const env = shellEnv(cwd);
      const options = { cwd, env, allowlist: [{ pattern }] };
      for (const prefix of ["", "exec ", "exec -- "]) {
        const result = await evaluate(
          `/bin/zsh -f -c '${prefix}"$0" "$@"' emulate sh -c '. ./job.sh'`,
          options,
        );
        expect(result.allowlistSatisfied).toBe(false);
        expect(
          await resolveAllowAlwaysPatternEntries({ cwd, env, segments: result.segments }),
        ).toEqual([]);
      }
      for (const command of [
        `/bin/zsh -f -c '"$0" "$@"' ./emulate sh`,
        `/bin/bash -c '"$0" "$@"' emulate sh`,
      ]) {
        expect((await evaluate(command, options)).allowlistSatisfied).toBe(true);
      }
      const source = makeExecutable(cwd, "source");
      for (const prefix of ["exec ", "exec -- "]) {
        const result = await evaluate(`/bin/zsh -f -c '${prefix}"$0" "$@"' source ./job.sh`, {
          cwd,
          env,
          allowlist: [{ pattern: source }],
        });
        expect(result.allowlistSatisfied).toBe(false);
        expect(
          await resolveAllowAlwaysPatternEntries({ cwd, env, segments: result.segments }),
        ).toEqual([]);
      }
    },
  );

  it.each(["source", "eval", "trap", "enable"])(
    "keeps a positional %s builtin separate from a same-name program grant",
    async (name) => {
      const cwd = fs.realpathSync(makeExecApprovalsTempDir());
      const pattern = makeExecutable(cwd, name);
      const env = shellEnv(cwd);
      const prefix = `/bin/bash -c '"$0" "$@"' `;
      const options = { cwd, env, allowlist: [{ pattern }] };
      const result = await evaluate(prefix + name + " ./job.sh", options);
      expect(result.allowlistSatisfied).toBe(false);
      expect(
        await resolveAllowAlwaysPatternEntries({ cwd, env, segments: result.segments }),
      ).toEqual([]);
      expect((await evaluate(prefix + "./" + name + " ./job.sh", options)).allowlistSatisfied).toBe(
        true,
      );
    },
  );

  it.each(["/bin/bash", "/usr/bin/env"])(
    "does not delegate or save a program rule for a link to %s",
    async (target) => {
      const cwd = fs.realpathSync(makeExecApprovalsTempDir());
      fs.mkdirSync(path.join(cwd, "~"));
      fs.symlinkSync(target, path.join(cwd, "~", "runner"));
      const env = { ...shellEnv(), HOME: cwd };
      const payload = '"$0" "$@"';
      const argv = ["/bin/sh", "-c", payload, "~/runner", "-c", "echo blue"];
      const command = `/bin/sh -c '${payload}' '~/runner' -c 'echo blue'`;
      const result = await evaluate(command, {
        cwd,
        env,
        allowlist: [{ pattern: fs.realpathSync(target) }],
      });
      expect(result.allowlistSatisfied).toBe(false);
      expect(
        await resolveAllowAlwaysPatternEntries({ cwd, env, segments: result.segments }),
      ).toEqual([]);
      const exact = {
        pattern: fs.realpathSync("/bin/sh"),
        argPattern: buildCwdBoundHashedArgPattern(argv, cwd, process.platform),
      };
      const regex = { pattern: exact.pattern, argPattern: "^-c" };
      for (const allowlist of [[exact], [regex, exact], [exact, regex]]) {
        expect((await evaluate(command, { cwd, env, allowlist })).allowlistSatisfied).toBe(true);
      }
      expect((await evaluate(command, { cwd, env, allowlist: [regex] })).allowlistSatisfied).toBe(
        false,
      );
      expect(
        (await evaluate(command + " extra", { cwd, env, allowlist: [regex, exact] }))
          .allowlistSatisfied,
      ).toBe(false);
    },
  );

  it("preserves argument restrictions on a shell alias", async () => {
    const cwd = fs.realpathSync(makeExecApprovalsTempDir());
    const shell = makeExecutable(cwd, "shell");
    const alias = path.join(cwd, "BASH");
    fs.symlinkSync(shell, alias);
    const result = await evaluate(`'${alias}' -c 'echo marker'`, {
      cwd,
      allowlist: [{ pattern: shell }],
    });
    expect(result.allowlistSatisfied).toBe(false);
  });

  it("requires the actual shell for transport and file grants", async () => {
    const cwd = fs.realpathSync(makeExecApprovalsTempDir());
    const script = makeExecutable(cwd, "job.ps1");
    const options = {
      cwd,
      env: makePathEnv(cwd),
      allowlist: [{ pattern: script, argPattern: "^tail$" }],
    };
    for (const name of ["pwsh", "pwsh ", "bash"]) {
      const shell = makeExecutable(cwd, name);
      const command = name === "bash" ? "true" : script;
      const shellArgv =
        name === "bash"
          ? [shell, "-c", "--", command]
          : [shell, "-NoProfile", "-File", script, "tail"];
      const result = await evaluate(command, { ...options, shellArgv });
      expect(result.allowlistSatisfied, name).toBe(false);
      if (name === "pwsh ") {
        continue;
      }
      expect(result.shellGrant).toBeDefined();
      const allowlist = [result.shellGrant!];
      expect(
        (await evaluate(command, { ...options, shellArgv, allowlist })).allowlistSatisfied,
      ).toBe(true);
      expect(
        (await evaluate(command, { ...options, shellArgv: [...shellArgv, "more"], allowlist }))
          .allowlistSatisfied,
      ).toBe(false);
    }
  });

  it.each(["bash", "pwsh"])(
    "keeps exact %s receiver grants in the directory that saved them",
    async (name) => {
      const root = fs.realpathSync(makeExecApprovalsTempDir());
      const receiver = makeExecutable(root, name);
      const alias = path.join(root, "alias", name);
      fs.mkdirSync(path.dirname(alias));
      fs.symlinkSync(receiver, alias);
      const script = makeExecutable(root, "job.ps1");
      const command = name === "bash" ? "printf blue" : script;
      const flags = name === "bash" ? ["-c", command] : ["-NoProfile", "-File", script, "blue"];
      const dirs = [path.join(root, "team/app"), path.join(root, "team\\app")];
      for (const dir of dirs) {
        fs.mkdirSync(dir, { recursive: true });
      }
      for (const origin of dirs) {
        const shellArgv = [receiver, ...flags];
        const legacy = {
          pattern: receiver,
          argPattern: buildCwdBoundHashedArgPattern(shellArgv, origin),
        };
        const { shellGrant } = await evaluate(command, { cwd: origin, shellArgv });
        expect(shellGrant).toBeDefined();
        const unbound = await evaluate(command, {
          cwd: origin,
          shellArgv: [alias, ...flags],
          allowlist: [legacy, shellGrant!, { pattern: "*" }],
        });
        expect(unbound.allowlistSatisfied).toBe(false);
        expect(unbound.shellGrant).toBeUndefined();
        for (const cwd of dirs) {
          for (const spelling of [receiver, root + "/./" + name]) {
            const options = { cwd, shellArgv: [spelling, ...flags] };
            const old = await evaluate(command, { ...options, allowlist: [legacy] });
            expect(old.allowlistSatisfied).toBe(false);
            const fresh = await evaluate(command, { ...options, allowlist: [shellGrant!] });
            expect(fresh.allowlistSatisfied).toBe(cwd === origin);
          }
        }
      }
    },
  );

  it("does not use a Gateway cwd lookup to grant remote bare commands", async () => {
    const cwd = fs.realpathSync(makeExecApprovalsTempDir());
    const tool = makeExecutable(cwd, "tool");
    const options = { cwd, env: { PATH: "" }, allowlist: [{ pattern: tool }] };
    expect(
      (await evaluate("tool hello", { ...options, env: makePathEnv(cwd) })).allowlistSatisfied,
    ).toBe(true);
    for (const remotePaths of ["caller", "node"] as const) {
      expect((await evaluate("tool hello", { ...options, remotePaths })).allowlistSatisfied).toBe(
        false,
      );
      expect(
        (await evaluate(`'${tool}' hello`, { ...options, remotePaths })).allowlistSatisfied,
      ).toBe(true);
    }
  });

  it("keeps remote file grants independent of caller aliases", async () => {
    const cwd = fs.realpathSync(makeExecApprovalsTempDir());
    const file = makeExecutable(cwd, "tool");
    fs.mkdirSync(path.join(cwd, "sub"));
    fs.symlinkSync("sub", path.join(cwd, "link"), "dir");
    const alias = cwd + "/link/../tool";
    const options = { cwd, allowlist: [{ pattern: file }] };
    for (const command of [alias, "sh " + alias]) {
      expect((await evaluate(command, options)).allowlistSatisfied).toBe(true);
      for (const remotePaths of ["caller", "node"] as const) {
        expect((await evaluate(command, { ...options, remotePaths })).allowlistSatisfied).toBe(
          false,
        );
      }
    }
    const only = "/synthetic-node-only/tool";
    const command = 'bash -c \'"$0" "$@"\' ' + only + " hello";
    const proof = {
      pattern: only,
      argPattern: buildCwdBoundHashedArgPattern([only, "hello"], cwd, process.platform),
    };
    const shell = {
      pattern: "/bin/bash",
      argPattern: buildCwdBoundHashedArgPattern(
        ["bash", "-c", '"$0" "$@"', only, "hello"],
        cwd,
        process.platform,
      ),
    };
    for (const pattern of [only, file]) {
      const remote = { cwd, allowlist: [{ pattern }], remotePaths: "caller" as const };
      expect((await evaluate(command, remote)).allowlistSatisfied).toBe(false);
      expect(
        (await evaluate(command, { ...remote, preparedPatterns: [proof] })).allowlistSatisfied,
      ).toBe(false);
      expect(
        (await evaluate(command, { ...remote, preparedPatterns: [proof, shell] }))
          .allowlistSatisfied,
      ).toBe(pattern === only);
    }
  });

  it("never uses a caller cwd shell to authorize a node builtin", async () => {
    const cwd = fs.realpathSync(makeExecApprovalsTempDir());
    fs.symlinkSync("/bin/bash", path.join(cwd, "bash"));
    for (const remotePaths of ["caller", "node"] as const) {
      const options = { cwd, env: { PATH: "" }, remotePaths };
      expect((await evaluate("bash -c true", options)).allowlistSatisfied).toBe(false);
      expect((await evaluate("true", options)).allowlistSatisfied).toBe(true);
    }
  });

  it("checks both shell and forwarded alias against prepared identities", async () => {
    const cwd = fs.realpathSync(makeExecApprovalsTempDir());
    const program = makeExecutable(cwd, "receiver");
    const alias = path.join(cwd, "alias");
    fs.symlinkSync(program, alias);
    const payload = '"$0" "$@"';
    const command = `sh -c '${payload}' '${alias}' hello`;
    const bind = (argv: string[]) => buildCwdBoundHashedArgPattern(argv, cwd, process.platform);
    const shell = { pattern: "/bin/sh", argPattern: bind(["sh", "-c", payload, alias, "hello"]) };
    const grant = { pattern: program, argPattern: bind([program, "hello"]) };
    for (const remotePaths of ["caller", "node"] as const) {
      const options = { cwd, remotePaths, allowlist: [grant] };
      for (const preparedPatterns of [
        [grant],
        [grant, shell, grant],
        [grant, { ...shell, pattern: cwd + "/sh" }],
        [{ ...grant, pattern: alias }, shell],
        [{ ...grant, argPattern: bind([program, "other"]) }, shell],
      ]) {
        expect((await evaluate(command, { ...options, preparedPatterns })).allowlistSatisfied).toBe(
          false,
        );
      }
      const prepared = { ...options, preparedPatterns: [grant, shell] };
      expect((await evaluate(command, prepared)).allowlistSatisfied).toBe(true);
      expect((await evaluate(command + " extra", prepared)).allowlistSatisfied).toBe(false);
      expect(
        (await evaluate(command, { ...prepared, cwd: path.dirname(cwd) })).allowlistSatisfied,
      ).toBe(false);
    }
  });

  it("accepts a canonical remote grant only for the prepared single command", async () => {
    const cwd = fs.realpathSync(makeExecApprovalsTempDir());
    const directory = path.join(cwd, "usr-bin");
    fs.mkdirSync(directory);
    const file = makeExecutable(directory, "tool");
    const alias = path.join(cwd, "bin", "tool");
    fs.symlinkSync(directory, path.dirname(alias), "dir");
    const command = `'${alias}' hello`;
    const grant = {
      pattern: file,
      argPattern: buildCwdBoundHashedArgPattern([file, "hello"], cwd, process.platform),
    };
    const options = { cwd, remotePaths: "caller" as const, allowlist: [{ pattern: file }] };
    expect((await evaluate(command, options)).allowlistSatisfied).toBe(false);
    const prepared = { ...options, preparedPatterns: [grant] };
    expect((await evaluate(command, prepared)).allowlistSatisfied).toBe(true);
    expect((await evaluate(command + " tail", prepared)).allowlistSatisfied).toBe(false);
    expect(
      (await evaluate(command, { ...prepared, cwd: path.dirname(cwd) })).allowlistSatisfied,
    ).toBe(false);
    expect((await evaluate("true && " + command, prepared)).allowlistSatisfied).toBe(false);
    expect(
      (await evaluate(command, { ...options, preparedPatterns: [{ ...grant, pattern: alias }] }))
        .allowlistSatisfied,
    ).toBe(false);
  });

  it("needs node evidence for a forwarded path in a remote chain", async () => {
    const cwd = fs.realpathSync(makeExecApprovalsTempDir());
    const file = makeExecutable(cwd, "tool");
    const command = 'true && bash -c \'exec "$0" "$@"\' ' + file + " hello";
    const grant = {
      pattern: file,
      argPattern: buildCwdBoundHashedArgPattern([file, "hello"], cwd, process.platform),
    };
    const options = { cwd, allowlist: [grant] };
    expect((await evaluate(command, options)).allowlistSatisfied).toBe(true);
    const remote = { ...options, remotePaths: "caller" as const };
    expect((await evaluate(command, remote)).allowlistSatisfied).toBe(false);
    expect(
      (await evaluate(command, { ...remote, preparedPatterns: [grant] })).allowlistSatisfied,
    ).toBe(false);
    const shell = {
      pattern: "/bin/bash",
      argPattern: buildCwdBoundHashedArgPattern(
        ["bash", "-c", 'exec "$0" "$@"', file, "hello"],
        cwd,
        process.platform,
      ),
    };
    expect(
      (await evaluate(command, { ...remote, preparedPatterns: [grant, shell] })).allowlistSatisfied,
    ).toBe(true);
    expect(
      (
        await evaluate(command, {
          ...remote,
          preparedPatterns: [{ ...grant, pattern: file + "-other" }],
        })
      ).allowlistSatisfied,
    ).toBe(false);
  });

  it("matches argPattern only against complete shell words", async () => {
    const cwd = makeExecApprovalsTempDir();
    const options = {
      cwd,
      env: makePathEnv(cwd),
      allowlist: [
        { pattern: makeExecutable(cwd, "tool"), argPattern: "^report$" },
        { pattern: makeExecutable(cwd, "sh"), argPattern: "^-c \\./job$" },
      ],
    };
    expect((await evaluate("tool 're'port", options)).allowlistSatisfied).toBe(true);
    expect((await evaluate("sh -c ./job", options)).allowlistSatisfied).toBe(true);
    for (const command of ["tool re `` port", "sh $ -c ./job"]) {
      expect((await evaluate(command, options)).allowlistSatisfied, command).toBe(false);
    }
  });

  it.each([
    ["bash", "sh", false],
    ["dash", "bash", true],
  ] as const)("checks the inner dialect independently of %s", async (outer, inner, expected) => {
    const command = inner + " -c \"true \\$'note'\"";
    const result = await evaluate(command, { shellArgv: [outer, "-c", command] });
    expect(result.allowlistSatisfied).toBe(expected);
  });

  it.each([
    ["bash", "true $'x\\\\' && printf sample # '", false],
    ["bash", "true $'x\\'y'", true],
    ["dash", "true \"*\"$'x\\' && printf sample # '", false],
    ["dash", "true \"*\"'data'", true],
  ] as const)("checks quote boundaries in %s for %s", async (shell, command, allowed) => {
    const result = await evaluate(command, { shellArgv: [shell, "-c", command] });
    expect(result.allowlistSatisfied).toBe(allowed);
  });

  it.each(["~", "~+", "~-", "./a[b"])(
    "keeps an interpreter below %s visible for inspection",
    async (prefix) => {
      const result = await evaluate(prefix + "/bin/python3 -c pass", {
        allowlist: [{ pattern: "*" }],
      });
      expect(result.allowlistSatisfied).toBe(false);
      expect(detectInlineEvalInSegments(result.segments)).toMatchObject({
        normalizedExecutable: "python3",
        flag: "-c",
      });
    },
  );

  it("requires a stable script or forwarded executable even for path-only rules", async () => {
    const cwd = makeExecApprovalsTempDir();
    const pattern = makeExecutable(cwd, "job[12]");
    makeExecutable(cwd, "job1");
    makeExecutable(cwd, "job[12] ");
    const stable = makeExecutable(cwd, "stable");
    simulateInstalledShell(makeExecutable(cwd, "pwsh"));
    const script = makeExecutable(cwd, "job[12].ps1");
    const options = {
      cwd,
      env: shellEnv(cwd),
      allowlist: [{ pattern }, { pattern: stable }, { pattern: script }, { pattern: cwd + "/$" }],
    };
    for (const [command, allowed] of [
      ['./"job[12] "', false],
      ['./"job[12]"', true],
      ['bash -c -e -- \'"$0"\u00a0"$@"\' ./stable 1', false],
      ["bash -c -e -- '\"$0\"\u00a0' ./stable", false],
      ["bash -c -e -- '\u00a0\"$0\"' ./stable", false],
      ['bash -c -e -- \'"$0"\t"$@"\' ./stable 1', true],
      ['env ./"job"[12]', false],
      ['env ./"job[12]"', true],
      ["env ./stable *.txt", true],
      ['pwsh -NoProfile -File ./"job"[12].ps1', false],
      ['pwsh -NoProfile -File ./"job[12].ps1"', true],
      ['pwsh -NoProfile -File ./"job[12].ps1 "', false],
      ["sh ' -e' $", false],
      ["bash -o erre* -c true", false],
      ["bash -o errexit -c true", true],
      ['sh ./"job"[12]', false],
      ['sh ./"job[12]"', true],
      ["bash -o * ./stable", false],
      ["sh ./stable *.txt", true],
      ["sh -c '$0' ./\"job[12]\"", false],
      ['sh -c \'"$0"\' ./"job[12]"', true],
      ["sh -c '$0 $@' ./stable '*.txt'", true],
      ['sh ./"stable "', false],
    ] as const) {
      expect((await evaluate(command, options)).allowlistSatisfied, command).toBe(allowed);
    }
  });

  it("checks the script selected by each runtime through a directory link", async () => {
    const cwd = makeExecApprovalsTempDir();
    const home = path.join(cwd, "home");
    const literal = path.join(cwd, "~");
    fs.mkdirSync(literal);
    fs.mkdirSync(path.join(home, "subdir"), { recursive: true });
    fs.symlinkSync("../home/subdir", path.join(literal, "link"));
    const local = makeExecutable(literal, "job");
    const other = makeExecutable(home, "job");
    const script = makeExecutable(cwd, "job.ps1");
    simulateInstalledShell(makeExecutable(cwd, "pwsh"));
    const decoy = makeExecutable(home, "job.ps1");
    fs.symlinkSync("home/subdir", path.join(cwd, "link"));
    const env = { ...shellEnv(cwd), HOME: home };
    for (const [command, actual, neighbor] of [
      ['"~"/job', local, other],
      ['"~"/link/../job', other, local],
      ["sh '~/link/../job'", other, local],
      ["sh -c '\"$0\"' '~/link/../job'", other, local],
      ["pwsh -NoProfile -File ./link/../job.ps1", script, decoy],
      [`pwsh -NoProfile -File '${cwd}/link/../job.ps1'`, script, decoy],
    ] as const) {
      const matches = async (pattern: string) =>
        (await evaluate(command, { cwd, env, allowlist: [{ pattern }] })).allowlistSatisfied;
      expect(await matches(neighbor), command).toBe(false);
      expect(await matches(actual), command).toBe(true);
    }
    for (const file of ["./link/../job.ps1", `${cwd}/link/../job.ps1`]) {
      const shellArgv = ["pwsh", "-NoProfile", "-File", file, "tail"];
      const matches = async (pattern: string, argPattern?: string) =>
        (await evaluate(file, { cwd, env, shellArgv, allowlist: [{ pattern, argPattern }] }))
          .allowlistSatisfied;
      expect(await matches(decoy)).toBe(false);
      expect(await matches(script, "^tail$")).toBe(true);
      expect(await matches(script, "^other$")).toBe(false);
    }
  });

  it("does not delegate an env invocation to an assignment-shaped path", async () => {
    const cwd = makeExecApprovalsTempDir();
    const literal = path.join(cwd, "~");
    fs.mkdirSync(literal);
    const pattern = makeExecutable(literal, "mode=dev");
    const options = { cwd, allowlist: [{ pattern }] };
    expect((await evaluate("'~/mode=dev'", options)).allowlistSatisfied).toBe(true);
    expect((await evaluate("env '~/mode=dev' other", options)).allowlistSatisfied).toBe(false);
  });

  it("keeps a quoted home prefix relative to the working directory", async () => {
    const cwd = makeExecApprovalsTempDir();
    const literal = path.join(cwd, "~");
    fs.mkdirSync(literal);
    makeExecutable(literal, "job");
    const result = await evaluate("sh '~/job' $", {
      cwd,
      env: shellEnv(cwd),
      allowlist: [{ pattern: cwd + "/~/job", argPattern: "^[$]$" }],
    });
    expect(result.allowlistSatisfied).toBe(true);
  });

  it("never attaches a leading redirect or outer expansion to a payload grant", async () => {
    const cwd = makeExecApprovalsTempDir();
    const pattern = makeExecutable(cwd, "sh");
    const options = {
      cwd,
      env: makePathEnv(cwd),
      allowlist: [
        { pattern, argPattern: "^-c true [$]$" },
        { pattern, argPattern: '^-c eval : && true "[$]0" [$]FILE [$]$' },
      ],
    };
    const prefix = "true && sh -c 'eval : && true \"$0\"' ";
    for (const [command, allowed] of [
      ["sh -c true $", true],
      [">sink sh -c true $", false],
      [prefix + "'$FILE' $", true],
      [prefix + '"$FILE" $', false],
    ] as const) {
      expect((await evaluate(command, options)).allowlistSatisfied, command).toBe(allowed);
    }
  });

  it("checks expansion after -- before matching an exact shell argument grant", async () => {
    const cwd = makeExecApprovalsTempDir();
    const pattern = makeExecutable(cwd, "sh");
    for (const args of [["*.sh"], ["job.sh", "*.txt"]]) {
      const argPattern = buildCwdBoundHashedArgPattern(
        [pattern, "--", ...args],
        cwd,
        process.platform,
      );
      const options = { cwd, env: makePathEnv(cwd), allowlist: [{ pattern, argPattern }] };
      const literal = args.map((word) => `'${word}'`).join(" ");
      expect((await evaluate("sh -- " + args.join(" "), options)).allowlistSatisfied).toBe(false);
      expect((await evaluate("sh -- " + literal, options)).allowlistSatisfied).toBe(true);
    }
  });

  it("checks expansion before reducing a wrapper and in its decoded payload", async () => {
    const cwd = makeExecApprovalsTempDir();
    const pattern = makeExecutable(cwd, "tool");
    const env = shellEnv(cwd);
    const allowlist = [
      { pattern, argPattern: "^[$]$" },
      { pattern, argPattern: "^[*][.]txt [$]$" },
    ];
    for (const [command, allowed] of [
      ["bash -o * -c 'tool $'", false],
      ["bash -o errexit -c 'tool $'", true],
      ["sh -c $'\\x74ool *.txt $'", false],
      ["sh -c $'\\x74ool \"*.txt\" $'", true],
      ["sh -c '$0 $@' " + pattern + " '*.txt' $", false],
      ["sh -c '$0 \"$@\"' " + pattern + " '*.txt' $", true],
    ] as const) {
      expect(
        (await evaluate(command, { cwd, env, allowlist, shellArgv: ["bash", "-c", command] }))
          .allowlistSatisfied,
        command,
      ).toBe(allowed);
    }
  });

  it("tracks shell expansion at its position in the whole word", async () => {
    const cwd = makeExecApprovalsTempDir();
    simulateInstalledShell(...["bash", "dash", "zsh"].map((name) => makeExecutable(cwd, name)));
    const pattern = makeExecutable(cwd, "tool");
    for (const [shell, word, literal, allowed] of [
      ["bash", "dest=~/out", "dest=~/out", false],
      ["dash", "dest=~/out", "dest=~/out", true],
      ["bash", "'dest=~/out'", "dest=~/out", true],
      ["bash", "dest=\\~/out", "dest=~/out", true],
      ["bash", 'dest="bin":~/out', "dest=bin:~/out", false],
      ["bash", 'dest="bin:~/out"', "dest=bin:~/out", true],
      ["dash", 'dest="bin":~/out', "dest=bin:~/out", true],
      ["bash", 're"port"~', "report~", true],
      ["dash", 're"port"~', "report~", true],
      ["zsh", "=ls", "=ls", false],
      ["bash", "=ls", "=ls", true],
      ["zsh", "'=ls'", "=ls", true],
      ["zsh", "\\=ls", "=ls", true],
    ] as const) {
      const command = "tool " + word + " $";
      const result = await evaluate(command, {
        cwd,
        env: makePathEnv(cwd),
        shellArgv: [shell, "-c", command],
        allowlist: [{ pattern, argPattern: "^" + literal + " [$]$" }],
      });
      expect(result.allowlistSatisfied, command).toBe(allowed);
    }
  });

  it("respects Zsh word expansion only for unquoted arguments with the option enabled", async () => {
    const cwd = makeExecApprovalsTempDir();
    simulateInstalledShell(makeExecutable(cwd, "zsh"));
    const pattern = makeExecutable(cwd, "tool");
    for (const [flags, word, allowed, literal = word] of [
      [["-c", "-boRC_QUOTES"], "'a''b'", false, "ab"],
      [["-c", "-bo", "RC_QUOTES"], "'a''b'", false, "ab"],
      [["-cboRC_QUOTES"], "'a''b'", false, "ab"],
      [["-c", "-boNO_RC_QUOTES"], "'a''b'", true, "ab"],
      [["-c", "-b"], "'a''b'", true, "ab"],
      [["-o", "EXTENDED_GLOB", "-c"], "^main", false],
      [["-c", "-boEXTENDED_GLOB"], "^main", false],
      [["--extended-glob", "-c"], "blue#", false],
      [["-o", "EXTENDED_GLOB", "-c"], "'^main'", true, "^main"],
      [["-o", "EXTENDED_GLOB", "-c"], "\\^main", true, "^main"],
      [["-o", "EXTENDED_GLOB", "+o", "EXTENDED_GLOB", "-c"], "^main", true],
      [["-c"], "^main", true],
      [["-o", "MAGIC_EQUAL_SUBST", "-c"], "^main", true],
      [["-o", "MAGIC_EQUAL_SUBST", "-c"], "blue#", true],
      [["-o", "EXTENDED_GLOB", "-c"], "dest=~/out", true],
      [["-o", "EXTENDED_GLOB", "-c"], "blue~red", true],
      [["-o", "EXTENDED_GLOB", "-c"], "blue~red*", false],
      [["-o", "EXTENDED_GLOB", "-c"], "'blue~red*'", true, "blue~red*"],
      [["-o", "MAGIC_EQUAL_SUBST", "-o", "EXTENDED_GLOB", "-c"], "^main", false],
      [
        ["-o", "MAGIC_EQUAL_SUBST", "-o", "EXTENDED_GLOB", "+o", "EXTENDED_GLOB", "-c"],
        "^main",
        true,
      ],
      [["-coMAGIC_EQUAL_SUBST"], "dest=~/out", false],
      [["-o", "magic_equal_subst", "-c"], "dest=~/out", false],
      [["--magic-equal-subst", "-c"], "dest=~/out", false],
      [["-c", "-o", "MAGIC_EQUAL_SUBST"], "dest=~/out", false],
      [["-coMAGIC_EQUAL_SUBST"], "dest=bin:~/out", false],
      [["-coMAGIC_EQUAL_SUBST"], "dest==ls", false],
      [["-coMAGIC_EQUAL_SUBST"], "'dest=~/out'", true, "dest=~/out"],
      [["-coMAGIC_EQUAL_SUBST"], "dest=\\~/out", true, "dest=~/out"],
      [["-c"], "dest=~/out", true],
      [["+o", "MAGIC_EQUAL_SUBST", "-c"], "dest=~/out", true],
      [["-o", "MAGIC_EQUAL_SUBST", "+o", "MAGIC_EQUAL_SUBST", "-c"], "dest=~/out", true],
    ] as const) {
      const command = "tool " + word;
      const result = await evaluate(command, {
        cwd,
        env: makePathEnv(cwd),
        shellArgv: ["zsh", "-f", ...flags, command],
        allowlist: [
          { pattern, argPattern: "^" + literal.replace("^", "\\^").replace("*", "\\*") + "$" },
        ],
      });
      expect(result.allowlistSatisfied, [...flags, command].join(" ")).toBe(allowed);
    }
  });

  it("matches a positional literal without trusting an outer substitution", async () => {
    const cwd = makeExecApprovalsTempDir();
    const pattern = makeExecutable(cwd, "tool");
    const options = {
      cwd,
      env: shellEnv(cwd),
      allowlist: [{ pattern, argPattern: "^[$][(]printf sample[)] [$]$" }],
    };
    const prefix = "sh -c '$0 \"$@\"' " + pattern;
    expect((await evaluate(prefix + " '$(printf sample)' $", options)).allowlistSatisfied).toBe(
      true,
    );
    expect((await evaluate(prefix + ' "$(printf sample)" $', options)).allowlistSatisfied).toBe(
      false,
    );
  });

  it("checks Bash extended patterns before delegating a positional program grant", async () => {
    const cwd = makeExecApprovalsTempDir();
    const pattern = makeExecutable(cwd, "@(report)");
    makeExecutable(cwd, "report");
    const options = { cwd, env: shellEnv(cwd), allowlist: [{ pattern }] };
    for (const [flags, selector, allowed] of [
      ["-O extglob -c", "$0", false],
      ["-c -O extglob", "$0", false],
      ["-Oc extglob", "$0", false],
      ["-O extglob -c", '"$0"', true],
      ["-O extglob +O extglob -c", "$0", true],
      ["-c", "$0", true],
    ] as const) {
      const command = `bash ${flags} '${selector}' './@(report)'`;
      expect((await evaluate(command, options)).allowlistSatisfied, command).toBe(allowed);
    }
  });

  it.runIf(fs.existsSync("/bin/zsh"))(
    "delegates a literal Zsh program with glob substitution enabled",
    async () => {
      const cwd = makeExecApprovalsTempDir();
      const pattern = makeExecutable(cwd, "report");
      const options = { cwd, allowlist: [{ pattern }] };
      const prefix = `/bin/zsh -f -o GLOB_SUBST -c '$0 "$@"' `;
      expect((await evaluate(prefix + "./report blue", options)).allowlistSatisfied).toBe(true);
      expect((await evaluate(prefix + "'./report blue'", options)).allowlistSatisfied).toBe(false);
    },
  );

  it("uses the decoded value of a quoted pattern joined to another word part", async () => {
    const cwd = makeExecApprovalsTempDir();
    const pattern = makeExecutable(cwd, "tool");
    const check = (argPattern: string) =>
      evaluate('tool "a*"b $', {
        cwd,
        env: makePathEnv(cwd),
        allowlist: [{ pattern, argPattern }],
      });
    expect((await check('^"a[*]"b [$]$')).allowlistSatisfied).toBe(false);
    expect((await check("^a[*]b [$]$")).allowlistSatisfied).toBe(true);
  });

  it.each(["tool", "sh ./tool"])(
    "requires stable arguments for a bound rule on %s",
    async (command) => {
      const cwd = makeExecApprovalsTempDir();
      const pattern = makeExecutable(cwd, "tool");
      const options = {
        cwd,
        env: shellEnv(cwd),
        allowlist: [{ pattern, argPattern: "^[*][.]txt [$]$" }],
      };
      expect((await evaluate(command + " *.txt $", options)).allowlistSatisfied).toBe(false);
      expect((await evaluate(command + " '*.txt' $", options)).allowlistSatisfied).toBe(true);
    },
  );

  it.each(["job?", "job*"])(
    "replays a generated %s path literally and a manual glob as written",
    async (name) => {
      const cwd = makeExecApprovalsTempDir();
      const pattern = makeExecutable(cwd, name);
      const bound = {
        pattern,
        source: "allow-always" as const,
        argPattern: buildCwdBoundHashedArgPattern([pattern, "alpha"], cwd),
      };
      const options = { cwd, allowlist: [bound] };
      expect((await evaluate('./"' + name + '" alpha', options)).allowlistSatisfied).toBe(true);
      for (const sibling of ["job1", "job "]) {
        makeExecutable(cwd, sibling);
        const command = './"' + sibling + '" alpha';
        expect((await evaluate(command, options)).allowlistSatisfied).toBe(false);
        const manual = { pattern };
        expect(
          (await evaluate(command, { cwd, allowlist: [bound, manual] })).allowlistMatches,
        ).toEqual([manual]);
      }
    },
  );

  it("keeps path-only authority independent of a generated literal grant", async () => {
    const cwd = makeExecApprovalsTempDir();
    const pattern = makeExecutable(cwd, "tool");
    const bound = {
      pattern,
      source: "allow-always" as const,
      argPattern: buildCwdBoundHashedArgPattern(["tool", "*.txt", "$"], cwd, process.platform),
    };
    const options = { cwd, env: makePathEnv(cwd), allowlist: [bound] };
    expect((await evaluate("tool *.txt $", options)).allowlistSatisfied).toBe(false);
    expect((await evaluate("tool '*.txt' $", options)).allowlistSatisfied).toBe(true);
    const wide = { pattern };
    const result = await evaluate("tool *.txt $", { ...options, allowlist: [bound, wide] });
    expect(result.allowlistMatches).toEqual([wide]);
  });

  it.each([
    ["true && bash -c 'python3 -c pass'", "-c"],
    ["true && bash -lc 'python3 -c pass'", "-lc"],
    ["sh -c 'true && bash -c \"python3 -c pass\"'", "-c"],
  ])("preserves strict inspection on the matching wrapper in %s", async (command, flag) => {
    const cwd = makeExecApprovalsTempDir();
    const pattern = makeExecutable(cwd, "bash");
    const result = await evaluate(command, {
      cwd,
      env: shellEnv(cwd),
      allowlist: [{ pattern, argPattern: "^" + flag + " python3 -c pass$" }],
    });
    expect(result.segmentSatisfiedBy).toEqual(["safeBuiltins", "allowlist"]);
    expect(detectInlineEvalInSegments(result.segments.slice(0, 1))).toBeNull();
    expect(detectInlineEvalInSegments(result.segments.slice(1))).toMatchObject({
      normalizedExecutable: "python3",
      flag: "-c",
    });
  });

  it.each(["manual", "generated"])("compares %s rules in the executing shell", async (source) => {
    const cwd = makeExecApprovalsTempDir();
    simulateInstalledShell(...["bash", "dash"].map((name) => makeExecutable(cwd, name)));
    const pattern = makeExecutable(cwd, "tool");
    const allowlist =
      source === "manual"
        ? [{ pattern, argPattern: "^apple$" }]
        : [
            {
              pattern,
              argPattern: buildCwdBoundHashedArgPattern(["tool", "apple"], cwd, process.platform),
              source: "allow-always" as const,
            },
          ];
    for (const [shell, command, expected] of [
      ["bash", "tool \"app\"$'le'", true],
      ["dash", "tool \"app\"$'le'", false],
      ["bash", "tool $'a\\x70ple'", true],
      ["bash", "tool $'a\\pple'", false],
      ["dash", "tool \"app\"'le'", true],
      ["bash", "tool $ apple", false],
      ["bash", "tool apple$", false],
      ["bash", "tool apple ``", false],
    ] as const) {
      const result = await evaluate(command, {
        cwd,
        env: makePathEnv(cwd),
        allowlist,
        shellArgv: [shell, "-c", command],
      });
      expect(result.allowlistSatisfied, shell + " " + command).toBe(expected);
    }
  });

  it("uses independent executable grants for a private shell selected through PATH", async () => {
    const cwd = fs.realpathSync(makeExecApprovalsTempDir());
    const installed = makeExecApprovalsTempDir();
    simulateInstalledShell(makeExecutable(installed, "bash"));
    const env = { PATH: [cwd, installed].join(path.delimiter) };
    expect((await evaluate("bash -c true", { cwd, env })).allowlistSatisfied).toBe(true);
    const shell = makeExecutable(cwd, "bash");
    const rule = {
      pattern: shell,
      argPattern: buildCwdBoundHashedArgPattern([shell, "-c", "true"], cwd),
      source: "allow-always" as const,
    };
    for (const name of ["bash", shell]) {
      const command = name + " -c true";
      expect((await evaluate(command, { cwd, env })).allowlistSatisfied).toBe(false);
      const options = { cwd, env, allowlist: [rule] };
      expect(await evaluate(command, options)).toMatchObject({
        allowlistSatisfied: true,
        allowlistMatches: [rule],
      });
      expect((await evaluate(name + " -c false", options)).allowlistSatisfied).toBe(false);
      expect(
        (await evaluate(command, { ...options, cwd: path.dirname(cwd) })).allowlistSatisfied,
      ).toBe(false);
    }
    fs.unlinkSync(shell);
    expect((await evaluate("bash -c true", { cwd, env })).allowlistSatisfied).toBe(true);
  });

  it("requires separate authority outside an exact wrapper grant", async () => {
    const cwd = fs.realpathSync(makeExecApprovalsTempDir());
    const next = makeExecutable(cwd, "next");
    const command = "sh -c 'true {1..2}'";
    const options = {
      cwd,
      env: shellEnv(cwd),
      allowlist: [{ pattern: fs.realpathSync("/bin/sh"), argPattern: "^-c true [{]1[.][.]2[}]$" }],
    };
    expect((await evaluate(command, options)).allowlistSatisfied).toBe(true);
    for (const suffix of [
      " > sink",
      " &",
      "; MODE=one",
      "\nMODE=one",
      "; MODE=one > sink",
      "; next",
    ]) {
      expect((await evaluate(command + suffix, options)).allowlistSatisfied, suffix).toBe(false);
    }
    const allowlist = [...options.allowlist, { pattern: next }];
    const forwarded = `sh -c '"$0"' ./next`;
    expect((await evaluate(forwarded, { ...options, allowlist })).allowlistSatisfied).toBe(true);
    expect(
      (await evaluate("true && " + forwarded, { ...options, allowlist })).allowlistSatisfied,
    ).toBe(false);
    expect((await evaluate(command + "; next", { ...options, allowlist })).allowlistSatisfied).toBe(
      true,
    );
  });

  it.each(["true ==\nother", "./job == apple", "true > result", "python3 -c 'pass' ==\ntrue"])(
    "keeps independent exact wrapper permission separate from inner inspection for %s",
    async (payload) => {
      const cwd = makeExecApprovalsTempDir();
      const env = makePathEnv(cwd);
      const pattern = makeExecutable(cwd, "sh");
      const command = 'sh -c "' + payload + '"';
      const options = {
        cwd,
        env,
        allowlist: [{ pattern, argPattern: "^-c " + payload.replace(".", "\\.") + "$" }],
      };
      expect((await evaluate(command, { cwd, env })).allowlistSatisfied).toBe(false);
      const result = await evaluate(command, options);
      expect(result.allowlistSatisfied).toBe(true);
      expect(result.segments.map((s) => s.argv)).toEqual([["sh", "-c", payload]]);
      expect(Boolean(detectInlineEvalInSegments(result.segments))).toBe(
        payload.startsWith("python3"),
      );
      for (const suffix of [" $", " {1..2}", "\\$suffix", " ``"]) {
        expect((await evaluate(command + suffix, options)).allowlistSatisfied, suffix).toBe(false);
      }
    },
  );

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
    const quoted = "sed -f '=rules' input";
    const unresolved = await evaluate(quoted, {
      cwd,
      env,
      allowlist: [{ pattern: sed }],
      shellArgv: ["zsh", "-c", quoted],
    });
    expect(unresolved.allowlistSatisfied).toBe(false);
    simulateInstalledShell(makeExecutable(cwd, "zsh"), makeExecutable(cwd, "bash"));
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
    ["[ x || true ]", separatorReason],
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
