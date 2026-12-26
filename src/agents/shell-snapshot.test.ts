import { spawnSync } from "node:child_process";
import fs from "node:fs";
import fsAsync from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { Command, Option } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { getCompletionScript } from "../cli/completion-cli.js";
import { resolveStateDir } from "../config/paths.js";
import { resolveExecutablePath } from "../infra/executable-path.js";
import { sanitizeHostExecEnv } from "../infra/host-env-security.js";
import { captureEnv, setTestEnvValue } from "../test-utils/env.js";
import { maybeWrapCommandWithShellSnapshot } from "./shell-snapshot.js";
import { getBashShellConfig, getShellConfig } from "./shell-utils.js";

const isWin = process.platform === "win32";
function resolveShellSnapshotDirForTest(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveStateDir(env as NodeJS.ProcessEnv), "cache", "shell-snapshots");
}

function resolveBashForTest(): string | null {
  return isWin ? null : getBashShellConfig().shell;
}

function resolveZshForTest(): string | null {
  return isWin
    ? null
    : fs.existsSync("/bin/zsh")
      ? "/bin/zsh"
      : (resolveExecutablePath("zsh", { useCache: false }) ?? null);
}

function setSnapshotStateForTest(stateDir: string, home: string): void {
  setTestEnvValue("OPENCLAW_STATE_DIR", stateDir);
  setTestEnvValue("HOME", home);
  delete process.env.ZDOTDIR;
}

describe("exec shell snapshots", () => {
  const tempDirs = useAutoCleanupTempDirTracker(afterEach);
  let envSnapshot: ReturnType<typeof captureEnv>;
  const makeDir = () => tempDirs.make("openclaw-snapshot-");
  const setup = (shell: string) => {
    const home = makeDir(),
      stateDir = makeDir(),
      cwd = makeDir();
    setSnapshotStateForTest(stateDir, home);
    const env = (overrides: NodeJS.ProcessEnv = {}) => ({ ...process.env, ...overrides });
    return {
      home,
      cwd,
      run: (command?: string, overrides?: NodeJS.ProcessEnv, shellPathBaseline?: string) =>
        runShell(shell, cwd, env(overrides), command, shellPathBaseline),
      wrap: (command: string) => wrapShell(shell, cwd, env(), command),
    };
  };
  const writeRc = (home: string, source: string | string[], name = ".bashrc") =>
    fs.writeFileSync(
      path.join(home, name),
      typeof source === "string" ? source : source.join("\n"),
    );
  async function wrapShell(
    shell: string,
    cwd: string,
    env: NodeJS.ProcessEnv,
    command: string,
    shellPathBaseline?: string,
  ) {
    setTestEnvValue("SHELL", shell);
    const shellArgs = (await getShellConfig()).args;
    const wrapped = await maybeWrapCommandWithShellSnapshot({
      command,
      shell,
      shellArgs,
      cwd,
      env,
      shellPathBaseline,
    });
    return { shellArgs, wrapped };
  }
  async function runShell(
    shell: string,
    cwd: string,
    env: NodeJS.ProcessEnv,
    command = 'printf "%s" "$PNPM_HOME"',
    shellPathBaseline?: string,
  ) {
    const { shellArgs, wrapped } = await wrapShell(shell, cwd, env, command, shellPathBaseline);
    const result = spawnSync(shell, [...shellArgs, wrapped], {
      cwd,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    expect(result.status).toBe(0);
    return result.stdout;
  }
  function snapshotFiles() {
    const dir = resolveShellSnapshotDirForTest();
    return fs.existsSync(dir) ? fs.readdirSync(dir).filter((entry) => entry.endsWith(".sh")) : [];
  }
  function readSnapshot() {
    const dir = resolveShellSnapshotDirForTest();
    const files = snapshotFiles();
    expect(files).toHaveLength(1);
    return fs.readFileSync(path.join(dir, expectDefined(files[0], "snapshot file")), "utf8");
  }

  beforeEach(() => {
    envSnapshot = captureEnv([
      "HOME",
      "USERPROFILE",
      "OPENCLAW_STATE_DIR",
      "OPENCLAW_EXEC_SHELL_SNAPSHOT",
      "PATH",
      "PNPM_HOME",
      "CONDA_EXE",
      "CONDA_PREFIX",
      "CONDA_DEFAULT_ENV",
      "CONDA_SHLVL",
      "CONDA_PREFIX_1",
      "ZDOTDIR",
      "SHELL",
    ]);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    envSnapshot.restore();
  });

  it("leaves commands unchanged for unsupported shells", async () => {
    const command = "echo unchanged";
    const wrapped = await maybeWrapCommandWithShellSnapshot({
      command,
      shell: "/bin/fish",
      shellArgs: ["-c"],
      cwd: os.tmpdir(),
      env: {},
    });

    expect(wrapped).toBe(command);
  });

  it.skipIf(isWin).each(["capture", "shell failure", "symlink collision"])(
    "creates capture output asynchronously in a private directory and cleans it up: %s",
    async (scenario) => {
      const { home, wrap } = setup("/bin/bash");
      writeRc(
        home,
        scenario === "shell failure" ? "exit 1\n" : "alias snapshot_async='printf captured'\n",
      );
      const protectedFile = path.join(home, "untouched");
      fs.writeFileSync(protectedFile, "original");
      const open = fsAsync.open;
      const creates: {
        directory: string;
        flags: Parameters<typeof fsAsync.open>[1];
        mode: Parameters<typeof fsAsync.open>[2];
        dirMode: number;
      }[] = [];
      vi.spyOn(fsAsync, "open").mockImplementation(async (file, flags, mode) => {
        if (typeof file === "string" && path.basename(file) === "snapshot.out") {
          const directory = path.dirname(file);
          creates.push({
            directory,
            flags,
            mode,
            dirMode: (await fsAsync.stat(directory)).mode & 0o777,
          });
          if (scenario === "symlink collision") {
            await fsAsync.symlink(protectedFile, file);
          }
        }
        return open(file, flags, mode);
      });

      const command = "snapshot_async";
      const { wrapped } = await wrap(command);
      expect(creates).toHaveLength(1);
      const created = creates[0]!;
      expect(created.dirMode).toBe(0o700);
      expect(created.mode).toBe(0o600);
      expect(created.flags).toBe(
        fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
      );
      expect(fs.existsSync(created.directory)).toBe(false);
      expect(fs.readFileSync(protectedFile, "utf8")).toBe("original");
      if (scenario !== "capture") {
        expect(wrapped).toBe(command);
      } else {
        expect(wrapped).not.toBe(command);
      }
    },
  );

  it("does not honor per-call env for selecting the snapshot state dir", async () => {
    const trustedStateDir = makeDir(),
      untrustedStateDir = makeDir();
    const home = makeDir(),
      untrustedHome = makeDir();
    const sideEffectPath = path.join(untrustedHome, "side-effect");
    setSnapshotStateForTest(trustedStateDir, home);
    writeRc(untrustedHome, `touch ${JSON.stringify(sideEffectPath)}\n`);
    const command = "echo unchanged";
    const wrapped = await maybeWrapCommandWithShellSnapshot({
      command,
      shell: "/bin/bash",
      shellArgs: ["-c"],
      cwd: os.tmpdir(),
      env: {
        ...process.env,
        HOME: untrustedHome,
        OPENCLAW_EXEC_SHELL_SNAPSHOT: "0",
        OPENCLAW_STATE_DIR: untrustedStateDir,
        SSH_CLIENT: "127.0.0.1 1000 22",
        SSH_CONNECTION: "127.0.0.1 1000 127.0.0.1 22",
      },
    });

    expect(wrapped).not.toBe(command);
    expect(
      fs.existsSync(resolveShellSnapshotDirForTest({ OPENCLAW_STATE_DIR: untrustedStateDir })),
    ).toBe(false);
    expect(
      fs.existsSync(resolveShellSnapshotDirForTest({ OPENCLAW_STATE_DIR: trustedStateDir })),
    ).toBe(true);
    expect(fs.existsSync(sideEffectPath)).toBe(false);
  });

  it("captures bash startup aliases, functions, and safe environment without secrets", async () => {
    const bash = resolveBashForTest();
    if (!bash) {
      return;
    }

    const { home, run } = setup(bash);
    writeRc(home, [
      "case $- in *i*) ;; *) return;; esac",
      "alias oc_snap_alias='printf alias-ok'",
      'alias oc_snap_secret="printf $OPENAI_API_KEY"',
      '[ "$OPENCLAW_SHELL" = exec ] && alias oc_snap_exec_alias="printf marker-ok"',
      'oc_snap_fn() { "$CONDA_EXE" "%s" "fn-ok:$CONDA_PREFIX_1:$CONDA_STACKED_2"; }',
      'export CONDA_EXE="$(type -P printf)"',
      'export CONDA_PREFIX_1="/snapshot/base"',
      'export CONDA_STACKED_2="true"',
      'export CONDA_PREFIX_1_TOKEN="snapshot-secret"',
      'export __CONDA_ENV_VARS_1="opaque-state"',
      'export __CONDA_SHLVL_1_PRIVATE="opaque-state"',
      'export __MISE_DIFF="opaque-state"',
      'export PATH="/snapshot/bin:$PATH"',
      'export OPENAI_API_KEY="snapshot-secret"',
      "",
    ]);

    expect(
      await run(
        "oc_snap_fn; printf ' '; oc_snap_alias; printf ' '; oc_snap_exec_alias; printf ' '; case \":$PATH:\" in *:/snapshot/bin:*) printf path-ok;; *) printf path-missing;; esac",
        { OPENCLAW_SHELL: "exec", OPENAI_API_KEY: "inherited-secret" },
      ),
    ).toBe("fn-ok:/snapshot/base:true alias-ok marker-ok path-ok");
    const snapshot = readSnapshot();
    expect(snapshot).toContain("oc_snap_fn");
    expect(snapshot).toContain("oc_snap_alias");
    expect(snapshot).not.toMatch(/snapshot-secret|inherited-secret|OPENAI_API_KEY|opaque-state/);
  });

  it.skipIf(isWin).each([
    [
      "unchanged startup",
      "daemon:other:system",
      "daemon:other:system",
      "login:daemon:other:system",
      "login:daemon:other:system",
    ],
    [
      "login reordering",
      "daemon:other:system",
      "daemon:other:system",
      "other:login:daemon:system",
      "other:login:daemon:system",
    ],
    [
      "startup boundaries and removal",
      "daemon:removed:other:system",
      "activated:daemon:other:system:suffix",
      "login:daemon:removed:other:system",
      "activated:login:daemon:other:system:suffix",
    ],
    [
      "conflicting startup reordering",
      "daemon:other:system",
      "activated:other:daemon:system",
      "login:daemon:other:system",
      "activated:other:daemon:system:login",
    ],
    [
      "activation already in login PATH",
      "daemon:other:system",
      "activated:daemon:other:system",
      "activated:login:daemon:other:system",
      "activated:login:daemon:other:system",
    ],
    [
      "repeated activation additions",
      "daemon:other:system",
      "activated:activated:daemon:other:system",
      "activated:login:daemon:other:system",
      "activated:activated:login:daemon:other:system",
    ],
    [
      "repeated inherited entry",
      "daemon:other:system",
      "daemon:other:system:daemon",
      "login:daemon:other:system",
      "daemon:other:system:daemon:login",
    ],
    [
      "interior startup insertion",
      "daemon:other:system",
      "daemon:activated:other:system",
      "login:daemon:other:system",
      "daemon:activated:other:system:login",
    ],
  ])(
    "selects executables in composed PATH order: %s",
    async (_name, inherited, startup, login, expected) => {
      const bash = resolveBashForTest();
      if (!bash) {
        return;
      }
      const { home, run } = setup(bash);
      for (const name of ["daemon", "other", "removed", "activated", "suffix", "login"]) {
        const directory = path.join(home, name);
        fs.mkdirSync(directory);
        fs.writeFileSync(
          path.join(directory, "snapshot-selected"),
          `#!/bin/sh\nprintf '%s' '${name}'\n`,
          { mode: 0o700 },
        );
      }
      const expand = (entries: string) =>
        entries
          .split(":")
          .flatMap((entry) =>
            entry === "system" ? ["/usr/bin", "/bin"] : [path.join(home, entry)],
          )
          .join(path.delimiter);
      process.env.PATH = expand(inherited);
      writeRc(home, [
        "export PATH=" + JSON.stringify(expand(startup)),
        "snapshot_captured() { printf 'captured|'; }",
      ]);
      const baseline = expand(login);
      const order = expected.split(":");
      await expect(
        run(
          'snapshot_captured; snapshot-selected; printf "|"; PATH=${PATH#*:}; snapshot-selected; printf "|%s" "$PATH"',
          { PATH: baseline },
          baseline,
        ),
      ).resolves.toBe(`captured|${order[0]}|${order[1]}|${expand(order.slice(1).join(":"))}`);
    },
  );

  it("keeps startup activation over login PATH while honoring runtime overrides", async () => {
    const bash = resolveBashForTest();
    if (!bash) {
      return;
    }
    const { home, run } = setup(bash);
    const activated = path.join(home, "activated");
    const login = path.join(home, "login");
    const secondLogin = path.join(home, "second-login");
    for (const directory of [activated, login, secondLogin]) {
      fs.mkdirSync(directory);
    }
    const executable = (directory: string, name: string, output: string) =>
      fs.writeFileSync(path.join(directory, name), `#!/bin/sh\nprintf '%s' '${output}'\n`, {
        mode: 0o700,
      });
    executable(activated, "snapshot-selected", "activated");
    executable(login, "snapshot-selected", "login");
    executable(login, "snapshot-login-only", "first");
    executable(secondLogin, "snapshot-login-only", "second");
    writeRc(home, "export PATH=" + JSON.stringify(activated) + ':"$PATH"\n');
    const baseline = login + path.delimiter + process.env.PATH;
    const command = "snapshot-selected; printf ' '; snapshot-login-only";
    await expect(run(command, { PATH: baseline }, baseline)).resolves.toBe("activated first");
    await expect(run("snapshot-selected", { PATH: login }, baseline)).resolves.toBe("login");
    const activatedBaseline = activated + path.delimiter + baseline;
    const deactivate =
      "PATH=${PATH#" + JSON.stringify(activated + path.delimiter) + "}; snapshot-selected";
    await expect(run(deactivate, { PATH: activatedBaseline }, activatedBaseline)).resolves.toBe(
      "login",
    );
    const changedBaseline = secondLogin + path.delimiter + process.env.PATH;
    await expect(run(command, { PATH: changedBaseline }, changedBaseline)).resolves.toBe(
      "activated second",
    );
  });

  it("excludes inherited Conda selectors before startup but captures startup-produced state", async () => {
    const bash = resolveBashForTest();
    if (!bash) {
      return;
    }
    const { home, cwd } = setup(bash);
    process.env.CONDA_EXE = "/parent/bin/conda";
    process.env.CONDA_PREFIX = "/parent";
    process.env.CONDA_DEFAULT_ENV = "parent";
    process.env.CONDA_SHLVL = "2";
    process.env.CONDA_PREFIX_1 = "/parent-base";
    writeRc(home, [
      "alias snapshot_parent=\"printf '%s' '${CONDA_PREFIX-unset}:${CONDA_DEFAULT_ENV-unset}:${CONDA_SHLVL-unset}:${CONDA_PREFIX_1-unset}:${CONDA_EXE-unset}'\"",
      'export CONDA_EXE="$(type -P printf)"',
      'export CONDA_PREFIX="/startup"',
      'export CONDA_DEFAULT_ENV="startup"',
      'export CONDA_SHLVL="1"',
      'snapshot_startup() { "$CONDA_EXE" "%s" "$CONDA_DEFAULT_ENV:$CONDA_PREFIX:$CONDA_SHLVL"; }',
    ]);
    await expect(
      runShell(
        bash,
        cwd,
        sanitizeHostExecEnv({ baseEnv: process.env }),
        "snapshot_parent; printf '|'; snapshot_startup",
      ),
    ).resolves.toBe("unset:unset:unset:unset:unset|startup:/startup:1");
  });

  it.each(["PNPM_HOME", "CONDA_PREFIX_1"])(
    "preserves startup %s state and per-call overrides",
    async (key) => {
      const bash = resolveBashForTest();
      if (!bash) {
        return;
      }

      const { home, run } = setup(bash);
      process.env[key] = "/trusted";
      writeRc(
        home,
        key === "PNPM_HOME"
          ? 'export PNPM_HOME="${PNPM_HOME}/from-rc"\n'
          : 'export CONDA_PREFIX_1="/startup/base"\n',
      );

      const command = 'printf "%s" "${' + key + '-unset}"';
      await expect(run(command, { [key]: "/first" })).resolves.toBe("/first");
      await expect(run(command, { [key]: undefined })).resolves.toBe("unset");
      await expect(run(command)).resolves.toBe(
        key === "PNPM_HOME" ? "/trusted/from-rc" : "/startup/base",
      );

      process.env[key] = "/changed";
      await expect(run(command)).resolves.toBe(
        key === "PNPM_HOME" ? "/changed/from-rc" : "/startup/base",
      );
    },
  );

  it.each(["USERPROFILE", "OS account"])(
    "uses %s when trusted HOME is blank without trimming a valid path",
    async (fallback) => {
      const bash = resolveBashForTest();
      if (!bash) {
        return;
      }

      const homeRoot = makeDir();
      const home = path.join(homeRoot, " trusted home ");
      const stateDir = makeDir(),
        cwd = makeDir();
      fs.mkdirSync(home);
      setSnapshotStateForTest(stateDir, home);
      writeRc(home, 'export PNPM_HOME="/rc-home"\n');

      const runWithCapturedPnpmHome = () =>
        runShell(bash, cwd, {
          ...process.env,
          HOME: home,
          OPENCLAW_STATE_DIR: stateDir,
        });

      if (fallback === "USERPROFILE") {
        await expect(runWithCapturedPnpmHome()).resolves.toBe("/rc-home");
        setTestEnvValue("USERPROFILE", home);
      } else {
        setTestEnvValue("USERPROFILE", "   ");
        vi.spyOn(os, "userInfo").mockReturnValue({ ...os.userInfo(), homedir: home });
      }
      setTestEnvValue("HOME", "");
      await expect(runWithCapturedPnpmHome()).resolves.toBe("/rc-home");
    },
  );

  it("does not let non-fingerprinted env change captured shell state", async () => {
    const bash = resolveBashForTest();
    if (!bash) {
      return;
    }

    const { home, run } = setup(bash);
    writeRc(home, [
      'if [ -n "$VIRTUAL_ENV" ]; then',
      "  alias oc_env_branch='printf virtual'",
      "else",
      "  alias oc_env_branch='printf plain'",
      "fi",
      "",
    ]);

    expect(await run("oc_env_branch", { VIRTUAL_ENV: "/tmp/venv" })).toBe("plain");
    const snapshot = readSnapshot();
    expect(snapshot).not.toMatch(/virtual|VIRTUAL_ENV/);
  });

  it("refuses to persist aliases or functions with literal secret-looking values", async () => {
    const bash = resolveBashForTest();
    if (!bash) {
      return;
    }

    const { home, wrap } = setup(bash);
    writeRc(home, [
      "alias oc_secret_alias='GITHUB_TOKEN=ghp_literal_secret gh'",
      "alias oc_aws_secret_alias='AWS_SECRET_ACCESS_KEY=literal-secret aws sts get-caller-identity'",
      "",
    ]);

    const command = "echo fallback";
    const { wrapped } = await wrap(command);

    expect(wrapped).toBe(command);
    expect(snapshotFiles()).toHaveLength(0);
  });

  it("captures zsh aliases in sourceable form", async () => {
    const zsh = resolveZshForTest();
    if (!zsh) {
      return;
    }

    const { home, run } = setup(zsh);
    writeRc(
      home,
      [
        "alias oc_snap_zsh_alias='printf zsh-alias-ok'",
        "oc_snap_zsh_fn() { printf zsh-fn-ok; }",
        "",
      ],
      ".zshrc",
    );
    expect(await run("oc_snap_zsh_fn; printf ' '; oc_snap_zsh_alias")).toBe(
      "zsh-fn-ok zsh-alias-ok",
    );
  });

  it("captures zsh startup state from ZDOTDIR", async () => {
    const zsh = resolveZshForTest();
    if (!zsh) {
      return;
    }

    const { home, run } = setup(zsh);
    const zdotdir = makeDir();
    setTestEnvValue("ZDOTDIR", zdotdir);
    writeRc(home, "alias oc_snap_zdot_alias='printf wrong-home'\n", ".zshrc");
    writeRc(
      zdotdir,
      ["[[ -o interactive ]] || return", "alias oc_snap_zdot_alias='printf zdotdir-ok'", ""],
      ".zshrc",
    );
    expect(await run("oc_snap_zdot_alias", { ZDOTDIR: zdotdir })).toBe("zdotdir-ok");
  });

  it("keeps zsh shell state when generated OpenClaw completion is loaded", async () => {
    const zsh = resolveZshForTest();
    if (!zsh) {
      return;
    }

    const { home, run } = setup(zsh);
    const program = new Command("openclaw")
      .option("--password <password>", "Gateway password\n}\nend")
      .option("--opt-password [value]", "Optional password")
      .option("-p, --paired-password <word>", "Paired password")
      .addOption(new Option("--hidden-password <word>", "Hidden password").hideHelp())
      .addOption(new Option("-x, --hidden-paired-password <word>", "Hidden paired").hideHelp())
      .addOption(new Option("--choice-password <word>", "Choices").choices(["a)b", "two"]))
      .option("--flag-password", "Flag without value");
    program
      .command("gateway")
      .command("call")
      .option("--api-key <key>", "Required API key")
      .option("--opt-api-key [key]", "Optional API key")
      .option("-a, --paired-api-key <key>", "Paired API key")
      .addOption(new Option("--hidden-api-key <key>", "Hidden API key").hideHelp())
      .addOption(new Option("-y, --hidden-paired-api-key <key>", "Hidden paired key").hideHelp())
      .addOption(new Option("--choice-api-key <key>", "Key choices").choices(["a)b", "two"]))
      .option("--flag-api-key", "Flag key without value");
    fs.writeFileSync(path.join(home, "completion.zsh"), getCompletionScript("zsh", program));
    writeRc(
      home,
      [
        '_call_program() { if (( ${debug_fd:--1} > 2 )); then print "${${prefix}[1]}"; fi; }',
        '_git() { print "$(cmd "x")"; }',
        "_omz() { case $1 in ok) print $'it\\'s ok';; esac; }",
        'source "$HOME/completion.zsh"',
        "alias oc_snap_keep_alias='printf alias-ok'",
        "oc_snap_keep_fn() { printf fn-ok; }",
        'export PNPM_HOME="$HOME/.pnpm"',
        "",
      ],
      ".zshrc",
    );

    expect(
      await run('oc_snap_keep_alias; printf " "; oc_snap_keep_fn; printf " %s" "$PNPM_HOME"'),
    ).toBe(`alias-ok fn-ok ${home}/.pnpm`);
    expect(readSnapshot()).toContain("_openclaw_root_completion");
  });

  it("keeps zsh aliases when a legacy v2026.10.9 completion script is sourced", async () => {
    const zsh = resolveZshForTest();
    if (!zsh) {
      return;
    }

    const { home, run } = setup(zsh);
    writeRc(
      home,
      [
        "alias oc_snap_legacy_alias='printf legacy-alias-ok'",
        "oc_snap_legacy_fn() { printf legacy-fn-ok; }",
        "_openclaw_root_completion() {",
        "  local -a commands",
        "  local -a options",
        "  _arguments -C \\",
        "    \"1: :_values 'command' 'gateway[Gateway]'\" \\",
        '    "*::arg:->args"',
        "}",
        "_openclaw_gateway_diagnostics_export() {",
        "  _arguments -C \\",
        '    "--password[Gateway password]:password:" \\',
        '    "--opt-password[Optional password]::password:" \\',
        '    "(-p --paired-password)"{-p,--paired-password}"[Paired]:password:" \\',
        '    "!--hidden-password[Hidden]:password:" \\',
        '    "!(-x --hidden-paired)"{-x,--hidden-paired}"[Hidden paired]:password:" \\',
        '    "--choice-password[Choices]:password:(a\\)b two)" \\',
        '    "--flag-password[Flag]" \\',
        '    "--api-key[API key]:apiKey:" \\',
        '    "--opt-api-key[Optional key]::apiKey:" \\',
        '    "(-a --paired-api-key)"{-a,--paired-api-key}"[Paired key]:apiKey:" \\',
        '    "!--hidden-api-key[Hidden key]:apiKey:" \\',
        '    "!(-y --hidden-paired-key)"{-y,--hidden-paired-key}"[Hidden paired key]:apiKey:" \\',
        '    "--choice-api-key[Key choices]:apiKey:(a\\)b two)" \\',
        '    "--flag-api-key[Flag key]"',
        "}",
        "",
      ],
      ".zshrc",
    );

    expect(await run("oc_snap_legacy_alias; printf ' '; oc_snap_legacy_fn")).toBe(
      "legacy-alias-ok legacy-fn-ok",
    );
    expect(readSnapshot()).toContain("_openclaw_gateway_diagnostics_export");
  });

  it("preserves zsh shortcuts across completion edge cases and slow DEBUG hooks", async () => {
    const zsh = resolveZshForTest();
    if (!zsh) {
      return;
    }

    const helperFns = Array.from({ length: 525 }, (_, i) => `_openclaw_cmd_${i}() { :; }`);
    const cases: Array<{ name: string; lines: string[]; cmd: string; expected: string }> = [
      {
        name: "custom root and numbered _openclaw_command_0",
        lines: [
          "alias short='echo alias-ok'",
          "_openclaw_root_completion() { printf root-ok; }",
          "_openclaw_command_0() { printf sub-ok; }",
        ],
        cmd: "short; _openclaw_root_completion; _openclaw_command_0",
        expected: "alias-ok\nroot-oksub-ok",
      },
      {
        name: "newline-stripping printf wrapper alongside completion",
        lines: [
          "alias short='echo alias-ok'",
          "printf() { builtin printf \"$@\" | tr -d '\\n'; }",
          '_openclaw_root_completion() { _arguments -C "--password[Gateway password]:password:"; }',
        ],
        cmd: "short",
        expected: "alias-ok\n",
      },
      {
        name: "setopt noclobber alongside completion",
        lines: [
          "alias short='echo alias-ok'",
          "u() { echo fn-ok; }",
          "setopt noclobber",
          '_openclaw_root_completion() { _arguments -C "--password[Gateway password]:password:"; }',
        ],
        cmd: "short; u",
        expected: "alias-ok\nfn-ok\n",
      },
      {
        name: "slow TRAPDEBUG hook alongside 525 harmless functions",
        lines: [
          "alias short='echo alias-ok'",
          "_openclaw_root_completion() { :; }",
          ...helperFns,
          "zmodload zsh/zselect",
          "TRAPDEBUG() { zselect -t 2 2>/dev/null || true; }",
        ],
        cmd: "short",
        expected: "alias-ok\n",
      },
      {
        name: "repeated unfinished descriptions, exclusions, and quotes stay linear-time",
        lines: [
          "alias short='echo alias-ok'",
          `fn_incomplete() {`,
          `  _arguments ${'"--x[desc '.repeat(250)}`,
          `  _arguments ${'"(--x '.repeat(250)}`,
          `  _arguments ${'"unclosed '.repeat(250)}`,
          `}`,
        ],
        cmd: "short",
        expected: "alias-ok\n",
      },
    ];

    for (const entry of cases) {
      const { home, run } = setup(zsh);
      writeRc(home, [...entry.lines, ""], ".zshrc");
      expect(await run(entry.cmd), entry.name).toBe(entry.expected);
    }
  });

  it("preserves custom completion-like _openclaw_ functions with a :password: label beside completion", async () => {
    const zsh = resolveZshForTest();
    if (!zsh) {
      return;
    }

    const { home, run } = setup(zsh);
    writeRc(
      home,
      [
        "alias short='echo alias-ok'",
        "_arguments() { :; }",
        "_openclaw_profile() {",
        "  _arguments -C '1:profile:(dev prod)' \"--password[Profile password]:password:\"",
        "  echo custom-profile-ok",
        "}",
        "_openclaw_root_completion() {",
        "  _arguments -C \\",
        '    "--password[Gateway password]:password:"',
        "}",
        "",
      ],
      ".zshrc",
    );

    expect(await run("short; _openclaw_profile")).toBe("alias-ok\ncustom-profile-ok\n");
  });

  it("blocks zsh snapshots when secret-like text appears outside _arguments option labels", async () => {
    const zsh = resolveZshForTest();
    if (!zsh) {
      return;
    }

    const spec = '_arguments -C "--password=[d]:password:"';
    const completion = getCompletionScript(
      "zsh",
      new Command("openclaw").option("--password <password>", "Gateway password"),
    );
    const cases = [
      `fn_secret() {\n  cat <<EOF\n\t${spec}\nEOF\n}`,
      `fn_secret() {\n  cat <<'EOF'\n\t${spec}\nEOF\n}`,
      `fn_secret() {\n  cat <<-EOF\n\t${spec}\n\tEOF\n}`,
      `fn_secret() { print 'start\n\t${spec}\nend'; }`,
      `fn_secret() { print "start\n\t_arguments -C '--password=[d]:password:'\nend"; }`,
      `_before() {\n  cat <<EOF\nplain\nEOF\n}\n${completion}`,
      `_before() { print "$(cmd "$(other)")"; }\n${completion}`,
      `fn_secret() { print $items[\n\t${spec}\n]; }`,
      'fn_secret() { _arguments -C > "--password=[d]:password:"; }',
      'fn_secret() { echo "--password=hunter2"; }',
      'fn_secret() { echo "--password=[abc"; }',
      'fn_secret() { echo "password: x"; }',
      "fn_secret() { PASSWORD=x; }",
      'fn_secret() { _arguments "(--x=password=1)--password=[d]:password:"; }',
      'fn_secret() { _arguments -C "--password=[GITHUB_TOKEN=ghp_1234567890]:password:"; }',
      'fn_secret() { _arguments -C "--password=[desc]:password:(password=x)"; }',
      'fn_secret() { _arguments -C "--password=[desc]:password:(ghp_1234567890)"; }',
      'fn_secret() { _arguments -C "--password=[desc]:password:hunter2"; }',
      'fn_secret() { _arguments -C "--x[d]:password=x:"; }',
      'fn_secret() { _arguments -C "--password=[d]:password:"hunter2; }',
      'fn_secret() { _arguments -C "--sk-1234567890abc[d]:arg:"; }',
      'fn_secret() { echo "--password=[d]:password:"; }',
      "alias bad='echo \"--password=[d]:password:\"'",
      'fn_secret() {\n  cat <<EOF\n"--password=[d]:password:"\nEOF\n}',
      'fn_secret() { _arguments -C "--x[$prefix"\x27password=hunter2\x27"]:arg:"; }',
      'fn_secret() {\n  cat <<EOF\n_arguments -C "--x[$prefix"\x27password=hunter2\x27"]:arg:"\nEOF\n}',
    ];
    for (const line of cases) {
      const { home, wrap } = setup(zsh);
      writeRc(home, ["alias short='echo alias-ok'", line, ""], ".zshrc");
      expect.soft((await wrap("true")).wrapped, line).toBe("true");
      expect.soft(snapshotFiles(), line).toHaveLength(0);
    }
  });
});
