import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { readStandaloneInstaller } from "../../scripts/lib/standalone-installers.mjs";
import { requireNodeTool } from "../helpers/node-toolchain.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { writeNpmLifecycleFixture } from "./install-npm-fixtures.js";
import { findDarwinReexecBash, runStreamedInstallerHelp } from "./install-reexec-fixtures.js";
import {
  defineInstallerNpmConfigContract,
  defineInstallerNpmFreshnessContract,
  defineInstallerNpmRetryContract,
  defineInstallerPnpmContract,
  runInstallerFixtureShell,
  defineInstallerShellIsolationContract,
} from "./install-test-contract.js";

const SCRIPT_PATH = "scripts/install-cli.sh";
const nodeExecutable = requireNodeTool("node");
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const fixturePlatform = `
uname() { case "$1" in -s) echo Linux ;; -m) echo x86_64 ;; esac; }
is_musl_linux() { return 1; }
`;

function runShell(script: string, env: NodeJS.ProcessEnv = {}) {
  return runInstallerFixtureShell(script, { OPENCLAW_NODE_VERSION: undefined, ...env });
}

function runInstallCliShell(script: string, env: NodeJS.ProcessEnv = {}) {
  return runShell(`source "${join(process.cwd(), SCRIPT_PATH)}"${fixturePlatform}${script}`, env);
}

function writeShell(path: string, body: string) {
  writeFileSync(path, `#!/bin/bash\n${body}\n`, { mode: 0o755 });
}

function makeFixture(name: string) {
  const root = tempDirs.make(`openclaw-install-cli-${name}-`);
  const write = (relative: string, content: string, mode = 0o644) => {
    const file = join(root, relative);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content, { mode });
    return file;
  };
  const shell = (relative: string, body: string, interpreter = "/bin/bash") =>
    write(relative, `#!${interpreter}\n${body}\n`, 0o755);
  return {
    root,
    write,
    shell,
    node(relative: string, version: string, sqliteExit = 0) {
      const file = join(root, relative);
      mkdirSync(dirname(file), { recursive: true });
      writeNodeFixture(file, version, sqliteExit);
    },
    runtime(relative: string, npm = "exit 0", interpreter = "/bin/bash") {
      const bin = join(root, relative);
      shell(`${relative}/npm`, npm, interpreter);
      symlinkSync(nodeExecutable, join(bin, "node"));
      return bin;
    },
    run: (body: string, env: NodeJS.ProcessEnv = {}) =>
      runInstallCliShell(body, { ROOT: root, FIXTURE_NODE: nodeExecutable, ...env }),
  };
}

function linkRequiredShellTools(bin: string) {
  for (const tool of ["ln", "mkdir"]) {
    symlinkSync(`/bin/${tool}`, join(bin, tool));
  }
}

function writeNodeFixture(filePath: string, version: string, sqliteExit = 0) {
  writeShell(
    filePath,
    `
    if [[ "\${1:-}" == -v ]]; then printf '%s\\n' '${version}';
    elif [[ "\${1:-}" == -e ]]; then exit ${sqliteExit}; fi
    exit 0
  `,
  );
}

function runNpmPolicy(spec: string) {
  const f = makeFixture("lifecycle");
  writeNpmLifecycleFixture(join(f.root, "npm"));
  return f.run(
    `
    node_bin() { printf '%s\\n' "$FIXTURE_NODE"; }
    cd "$ROOT"
    npm_lifecycle_allow_arg "$ROOT/npm" "$FIXTURE_SPEC" "$PWD"
  `,
    {
      FIXTURE_SPEC: spec,
      NPM_FAKE_VERSION: "12.0.0",
      NPM_FAKE_ARGS: join(f.root, "args"),
    },
  );
}

describe("install-cli.sh", () => {
  const script = readStandaloneInstaller(process.cwd(), SCRIPT_PATH.slice("scripts/".length));

  it.each(["--install-method npn", "--method npn", ""])(
    "rejects invalid methods without switching the active runtime (%s)",
    (args) => {
      const f = makeFixture("invalid-method");
      f.runtime("prefix/tools/node-v24.24.0/bin");
      f.runtime("prefix/tools/previous/bin");
      const activeNode = join(f.root, "prefix/tools/node");
      symlinkSync("previous", activeNode);
      const result = f.run(
        `
        main --json --node-version 24.24.0 --prefix "$ROOT/prefix" ${args}
        `,
        { OPENCLAW_INSTALL_METHOD: "npn" },
      );
      expect(result.status, result.stdout + result.stderr).toBe(1);
      expect(readlinkSync(activeNode)).toBe("previous");
      expect(JSON.parse(result.stdout)).toEqual({
        event: "error",
        message: "Unknown install method: npn (use npm or git)",
      });
    },
  );

  it.each(["npm", "git"])("allows --%s to override an invalid method", (method) => {
    const result = runInstallCliShell(
      `prepare_tmpdir() { printf '%s' "$INSTALL_METHOD"; exit 0; }; main --install-method npn --${method}`,
      { OPENCLAW_INSTALL_METHOD: "invalid" },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe(method);
  });

  it.each(["24.22.1", "24.24.0", "26.15.0", "26.15.1"])(
    "reuses compatible private Node %s with one stderr security warning when needed",
    (version) => {
      const f = makeFixture("node-security-warning");
      const npmLog = join(f.root, "npm.log");
      f.node(`prefix/tools/node-v${version}/bin/node`, `v${version}`);
      f.shell(
        `prefix/tools/node-v${version}/bin/npm`,
        `
        if [[ " $* " == *" --version "* ]]; then exit 0; fi
        printf '%s\\n' "$*" >> "$NPM_LOG"
        exit 0
      `,
      );
      const result = f.run(
        `
        PREFIX="$ROOT/prefix" NODE_VERSION=${version} NODE_VERSION_REQUESTED=1 JSON=1
        download_file() { echo 'unexpected runtime download' >&2; exit 91; }
        install_node darwin arm64
        install_node darwin arm64
      `,
        { NPM_LOG: npmLog },
      );
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(
        result.stdout
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line)),
      ).toMatchObject([
        { event: "step", name: "node", status: "skip" },
        { event: "step", name: "node", status: "skip" },
      ]);
      const expectedWarnings = ["24.22.1", "26.15.0"].includes(version) ? 1 : 0;
      expect(result.stderr.match(/SECURITY WARNING:/g) ?? []).toHaveLength(expectedWarnings);
      if (expectedWarnings) {
        expect(result.stderr.includes("CVE-2026-143945")).toBe(version === "26.15.0");
        expect(result.stderr).toContain("Restart all affected Node.js processes after upgrading.");
        expect(result.stderr).toContain("Node 24.24.0+ on the 24.x line or Node 26.15.1+");
      }
      const routeResult = f.run(
        `
        PREFIX="$ROOT/prefix" NODE_VERSION=${version} NODE_VERSION_REQUESTED=1 JSON=1
        uname() { case "$1" in -s) echo Linux ;; -m) echo i686 ;; esac; }
        is_musl_linux() { return 1; }
        main --json --node-only --prefix "$ROOT/prefix"
      `,
        { NPM_LOG: npmLog },
      );
      expect(routeResult.status, routeResult.stdout + routeResult.stderr).toBe(0);
      expect(readFileSync(npmLog, "utf8").trim().split("\n").filter(Boolean)).toHaveLength(3);
    },
  );

  it.each([undefined, ".config/zsh"])("persists npm prefix PATH with ZDOTDIR=%s", (suffix) => {
    const home = tempDirs.make("openclaw-cli-zdotdir-");
    const zshDir = suffix ? join(home, suffix) : home;
    mkdirSync(zshDir, { recursive: true });
    const profiles = [join(home, ".bashrc"), join(zshDir, ".zshrc")];
    for (const rc of profiles) {
      writeFileSync(rc, "# existing\n");
    }
    const result = runInstallCliShell(
      `
      os_detect() { echo linux; }
      npm_fixture() { [[ "$*" != "config get prefix --global" ]] || echo "$HOME/missing/prefix"; }
      npm_bin() { echo npm_fixture; }
      fix_npm_prefix_if_needed
      fix_npm_prefix_if_needed
    `,
      { HOME: home, ZDOTDIR: suffix ? zshDir : undefined },
    );
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(profiles.map((rc) => readFileSync(rc, "utf8"))).toEqual(
      Array(2).fill(`# existing\nexport PATH="${home}/.npm-global/bin:$PATH"\n`),
    );
    expect(existsSync(join(home, ".zshrc"))).toBe(!suffix);
  });
  const installerContract = {
    scriptPath: SCRIPT_PATH,
    runShell,
    nodeExecutable,
    prefix: true,
    createTempDir: (prefix: string) => tempDirs.make(prefix),
  };

  defineInstallerShellIsolationContract(installerContract);

  it("keeps runtime-only installation free of service and onboarding effects", () => {
    const f = makeFixture("runtime-only");
    f.shell(
      "prefix/bin/openclaw",
      `
      printf '%s\\n' "$*" >> "$ROOT/commands"
      if [[ "$1" == --version ]]; then printf 'OpenClaw 2026.9.4\\n'; fi
    `,
    );
    const result = f.run(
      `
      install_node() { :; }; install_openclaw() { :; }
      ensure_git() { printf 'git\\n' >> "$ROOT/commands"; }
      refresh_gateway_service_if_loaded() { printf 'service-refresh\\n' >> "$ROOT/commands"; }
      main --json --npm --onboard --runtime-only --prefix "$ROOT/prefix"
    `,
    );
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(readFileSync(join(f.root, "commands"), "utf8").trim().split("\n")).toEqual([
      "--version",
    ]);
    expect(result.stdout).toContain('"event":"done"');
  });

  it.each([
    { id: "T1", args: "", shell: "/bin/bash", pathReady: false, profiles: [".bash_profile"] },
    { id: "T2", args: "", shell: "/bin/bash", pathReady: true },
    { id: "T3", args: "--json", shell: "/bin/bash", pathReady: false },
    { id: "T4", args: "--onboard", shell: "/bin/zsh", pathReady: false },
    { id: "T5", args: "", shell: "/usr/bin/fish", pathReady: false },
    {
      id: "T6",
      args: "--onboard --runtime-only",
      shell: "/bin/bash",
      pathReady: false,
      profiles: [".profile"],
    },
    {
      id: "T7",
      args: "--onboard",
      shell: "/bin/bash",
      pathReady: false,
      profiles: [".bash_login", ".profile"],
    },
    { id: "T8", args: "--set-npm-prefix", shell: "/bin/bash", pathReady: false },
    {
      id: "T9",
      args: "--install-method git",
      shell: "/bin/bash",
      pathReady: false,
      profiles: [".bash_profile", ".bash_login", ".profile"],
    },
  ])("$id: verifies the PATH handoff", ({ id, args, shell, pathReady, profiles }) => {
    const f = makeFixture(`path-handoff-${id}`);
    for (const profile of profiles ?? []) {
      f.write(profile, "");
    }
    f.shell(
      "cli",
      `
case "$*" in
  --version) printf '2026.11.5\\n' ;;
  "onboard --help") printf 'onboard-fixture-help\\n' ;;
  onboard) printf 'called\\n' > "$ROOT/onboard-called" ;;
  *) exit 64 ;;
esac
`,
    );
    const prefix = join(f.root, "it's home", "open claw");
    const binDir = join(prefix, "bin");
    const originalPath = pathReady ? `${binDir}:/usr/bin:/bin` : "/usr/bin:/bin";
    const result = f.run(
      `
      install_node() { :; }; ensure_git() { :; }
      install_openclaw() { mkdir -p "$PREFIX/bin"; cp "$ROOT/cli" "$PREFIX/bin/openclaw"; }
      install_openclaw_from_git() { mkdir -p "$PREFIX/bin"; cp "$ROOT/cli" "$PREFIX/bin/openclaw"; }
      preflight_fresh_git_disk_space() { :; }
      ${
        id === "T8"
          ? `os_detect() { printf 'linux\\n'; }
      npm_bin() { printf 'npm_fixture\\n'; }
      npm_fixture() {
        if [[ "$*" == "config get prefix --global" ]]; then
          printf '%s\\n' "$ROOT/read-only-npm-prefix"
        fi
      }`
          : ""
      }
      refresh_gateway_service_if_loaded() { :; }
      main ${args} --prefix "$PREFIX_ARG"
      ${id === "T8" ? `printf '%s\\n' "$PATH" > "$ROOT/path-after"` : ""}
    `,
      {
        HOME: f.root,
        OPENCLAW_NO_ONBOARD: id === "T7" ? "1" : "0",
        SHELL: shell,
        PATH: originalPath,
        PREFIX_ARG: prefix,
        OPENCLAW_INSTALL_METHOD: undefined,
        OPENCLAW_PREFIX: undefined,
        OPENCLAW_HOME: undefined,
      },
    );
    expect(result.status, result.stdout + result.stderr).toBe(0);

    if (id === "T6" || id === "T7") {
      expect(existsSync(join(f.root, "onboard-called"))).toBe(false);
    }
    if (id === "T8") {
      expect(readFileSync(join(f.root, "path-after"), "utf8").split(":")[0]).toBe(
        join(f.root, ".npm-global", "bin"),
      );
    }

    if (id === "T2") {
      expect(result.stdout).toBe(
        "OpenClaw installed (2026.11.5).\nSupport: https://community.openclaw.ai/\n",
      );
      return;
    }
    if (id === "T3") {
      const events = result.stdout
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(events).toEqual([{ event: "done", ok: true, version: "2026.11.5" }]);
      expect(result.stderr).toBe("");
      return;
    }

    const warning = `Warning: PATH missing prefix bin dir: ${binDir}`;
    expect(result.stdout).toContain(warning);
    const lines = result.stdout.trimEnd().split("\n");
    const successIndex = lines.indexOf("OpenClaw installed (2026.11.5).");
    const pathLines = lines.slice(successIndex);
    expect(pathLines.slice(0, 4)).toEqual([
      "OpenClaw installed (2026.11.5).",
      "",
      warning,
      "  This directory was not on PATH when the installer started.",
    ]);
    expect(lines.at(-1)).toBe("Support: https://community.openclaw.ai/");
    const quotedBinDir = `'${binDir.replaceAll("'", "'\\''")}'`;
    const bashRepair = `    export PATH=${quotedBinDir}:"$PATH"; hash -r`;

    if (id === "T5") {
      expect(pathLines.slice(4, 8)).toEqual([
        "  For this shell, run:",
        `    set -gx PATH "${binDir}" $PATH`,
        "  For future shells, add the same line to ~/.config/fish/config.fish (or $XDG_CONFIG_HOME/fish/config.fish if you set XDG_CONFIG_HOME).",
        expect.stringMatching(/^Run .+ onboard to finish setup\.$/),
      ]);
      expect(result.stdout).not.toContain("export PATH=");
      return;
    }

    const futureHint =
      id === "T4"
        ? "  For future shells, add the same line to ~/.zshrc (or $ZDOTDIR/.zshrc if you set ZDOTDIR)."
        : `  For future shells, add the same line to ~/.bashrc and ~/${profiles?.[0] ?? ".profile"}.`;
    expect(pathLines.slice(4, 7)).toEqual(["  For this shell, run:", bashRepair, futureHint]);
    if (id === "T4") {
      expect(pathLines).toHaveLength(8);
      expect(result.stdout).not.toContain("finish setup");
      return;
    }
    expect(pathLines[7]).toMatch(/^Run .+ onboard to finish setup\.$/);
    expect(pathLines).toHaveLength(9);

    if (id === "T1") {
      const repair = result.stdout.match(/ {2}For this shell, run:\n {4}(.+)\n/)?.[1];
      expect(repair, result.stdout).toBeTruthy();
      const repaired = runShell(`${repair}; command -v openclaw; openclaw --version`, {
        HOME: f.root,
        PATH: "/usr/bin:/bin",
      });
      expect(repaired.status, repaired.stdout + repaired.stderr).toBe(0);
      expect(repaired.stdout).toBe(`${join(binDir, "openclaw")}\n2026.11.5\n`);
      const files = pathLines[6]?.match(/~\/\.\w+/g) ?? [];
      expect(files, result.stdout).toHaveLength(2);
      const verifyCli = "command -v openclaw && openclaw --version";
      for (const file of files) {
        const startupFile = join(f.root, file.slice(2));
        writeFileSync(startupFile, `${repair}\n`, { flag: "a" });
        const shellArgs =
          file === "~/.bashrc"
            ? ["-ic", verifyCli]
            : ["--noprofile", "--norc", "-lic", `source "$1" && ${verifyCli}`, "bash", startupFile];
        const fresh = spawnSync("/bin/bash", shellArgs, {
          cwd: f.root,
          env: { HOME: f.root, PATH: "/usr/bin:/bin", TERM: "dumb" },
          encoding: "utf8",
        });
        expect(fresh.status, fresh.stdout + fresh.stderr).toBe(0);
        expect(fresh.stdout.endsWith(repaired.stdout), fresh.stdout).toBe(true);
      }
      const handoff = result.stdout.match(/Run (.+) onboard to finish setup\./)?.[1];
      expect(handoff, result.stdout).toBeTruthy();
      const onboard = runShell(`${handoff} onboard --help`, {
        HOME: f.root,
        PATH: "/usr/bin:/bin",
      });
      expect(onboard.status, onboard.stdout + onboard.stderr).toBe(0);
      expect(onboard.stdout).toBe("onboard-fixture-help\n");
    }
  });

  it.each([
    { tempBase: "directory", downloadFails: false },
    { tempBase: "file", downloadFails: true },
  ])(
    "owns and cleans private temporary storage with $tempBase TMPDIR (download fails: $downloadFails)",
    ({ tempBase, downloadFails }) => {
      const f = makeFixture("temp");
      const { root } = f;
      chmodSync(root, 0o775);
      const inheritedTemp = join(root, "inherited temp");
      if (tempBase === "directory") {
        mkdirSync(inheritedTemp, { mode: 0o755 });
      } else if (tempBase === "file") {
        writeFileSync(inheritedTemp, "preserve this file");
      }
      const prefix = join(root, "nested", "state");
      f.shell("node-payload/bin/node", 'if [[ "${1:-}" == "-v" ]]; then printf "v24.24.0\\n"; fi');
      f.shell("node-payload/bin/npm", "exit 0");
      const archive = join(root, "node.tgz");
      const packed = spawnSync("tar", ["-czf", archive, "-C", root, "node-payload"], {
        encoding: "utf8",
      });
      expect(packed.status, packed.stdout + packed.stderr).toBe(0);
      const digest = createHash("sha256").update(readFileSync(archive)).digest("hex");
      const observationPath = join(root, "temporary-storage.json");
      writeFileSync(
        join(root, "observe-temp.cjs"),
        `const fs = require("node:fs");
const path = require("node:path");
const tempDirectory = process.env.TMPDIR;
const metadata = fs.statSync(tempDirectory);
fs.mkdtempSync(path.join(tempDirectory, "child-"));
fs.writeFileSync(path.join(process.env.ROOT, "temporary-storage.json"), JSON.stringify({
  tempDirectory, mode: metadata.mode & 0o777, uid: metadata.uid,
  stagingDirectory: path.dirname(process.argv[2]),
}));
`,
      );

      try {
        const result = f.run(
          `
          is_musl_linux() { return 1; }
          umask 0002
          detect_downloader() { :; }
          preflight_fresh_git_disk_space() { exit 91; }
          install_openclaw_from_git() { exit 92; }
          install_openclaw() { exit 93; }
          refresh_gateway_service_if_loaded() { exit 94; }
          download_file() {
            "$FIXTURE_NODE" "$ROOT/observe-temp.cjs" "$2" || return
            if [[ "${downloadFails ? 1 : 0}" == 1 ]]; then return 42; fi
            case "$1" in
              */SHASUMS256.txt)
                printf '%s  node-v24.24.0-%s-%s.tar.gz\\n' "$FIXTURE_SHA" "$(os_detect)" "$(arch_detect)" > "$2"
                ;;
              *) cp "$ROOT/node.tgz" "$2" ;;
            esac
          }
          main --json --node-only --install-method npn --onboard --node-version 24.24.0 --prefix "$ROOT/nested/state"
          `,
          {
            HOME: root,
            TMPDIR: inheritedTemp,
            FIXTURE_SHA: digest,
          },
        );
        expect(result.status, result.stdout + result.stderr).toBe(downloadFails ? 42 : 0);
        expect(result.stdout.includes('"name":"temporary-directory"')).toBe(tempBase === "file");
        expect(lstatSync(root).mode & 0o777).toBe(0o775);
        for (const directory of [join(root, "nested"), prefix, join(prefix, "tools")]) {
          expect(lstatSync(directory).mode & 0o777, directory).toBe(0o700);
        }
        const observation = JSON.parse(readFileSync(observationPath, "utf8")) as {
          tempDirectory: string;
          mode: number;
          uid: number;
          stagingDirectory: string;
        };
        expect(observation.tempDirectory).not.toBe(inheritedTemp);
        expect(observation.mode).toBe(0o700);
        expect(observation.uid).toBe(process.getuid?.());
        expect(observation.stagingDirectory.startsWith(`${observation.tempDirectory}/`)).toBe(true);
        expect(existsSync(observation.tempDirectory)).toBe(false);
        expect(existsSync(observation.stagingDirectory)).toBe(false);
        expect(existsSync(join(prefix, "tools", "node", "bin", "node"))).toBe(!downloadFails);
        if (tempBase === "directory") {
          expect(readdirSync(inheritedTemp)).toEqual([]);
        } else if (tempBase === "file") {
          expect(readFileSync(inheritedTemp, "utf8")).toBe("preserve this file");
        } else {
          expect(existsSync(inheritedTemp)).toBe(false);
        }
      } finally {
        if (existsSync(observationPath)) {
          const observation = JSON.parse(readFileSync(observationPath, "utf8")) as {
            tempDirectory: string;
          };
          if (observation.tempDirectory !== inheritedTemp) {
            rmSync(observation.tempDirectory, { recursive: true, force: true });
          }
        }
      }
    },
  );

  it.each([true, false])(
    "preserves the caller TMPDIR for service refresh and onboarding (originally set: %s)",
    (originallySet) => {
      const f = makeFixture("temp-lifecycle");
      const inheritedTemp = join(f.root, "inherited");
      mkdirSync(inheritedTemp);
      f.shell(
        "cli",
        `
if [[ "$1" == --version ]]; then
  printf '2026.9.12\\n'
else
  printf '%s' "\${TMPDIR-<unset>}" > "$ROOT/onboard-temp"
fi
`,
      );
      const result = f.run(
        `
        install_node() { printf '%s' "$TMPDIR" > "$ROOT/install-temp"; }
        ensure_git() { :; }
        install_openclaw() { mkdir -p "$PREFIX/bin"; cp "$ROOT/cli" "$PREFIX/bin/openclaw"; }
        refresh_gateway_service_if_loaded() { printf '%s' "\${TMPDIR-<unset>}" > "$ROOT/refresh-temp"; }
        has_controlling_tty() { return 0; }
        controlling_tty_path() { printf '%s\\n' /dev/null; }
        main --onboard --prefix "$ROOT/prefix"
        printf '%s' "\${TMPDIR-<unset>}" > "$ROOT/caller-temp"
      `,
        {
          HOME: f.root,
          TMPDIR: originallySet ? inheritedTemp : undefined,
          OPENCLAW_NO_ONBOARD: "0",
        },
      );
      expect(result.status, result.stdout + result.stderr).toBe(0);
      for (const name of ["refresh-temp", "onboard-temp", "caller-temp"]) {
        expect(readFileSync(join(f.root, name), "utf8")).toBe(
          originallySet ? inheritedTemp : "<unset>",
        );
      }
      const installTemp = readFileSync(join(f.root, "install-temp"), "utf8");
      expect(installTemp).not.toBe(inheritedTemp);
      expect(existsSync(installTemp)).toBe(false);
    },
  );

  it.each(["redirected", "json", "inherited"])(
    "gives onboarding interactive input and output (%s)",
    (mode) => {
      const f = makeFixture("onboard-tty");
      f.shell(
        "cli",
        `
if [[ "$1" == --version ]]; then
  echo 2026.9.12
else
  [[ "$1" == onboard && -t 0 && -t 1 ]] || exit 41
  echo "wizard output"
  touch "$ROOT/onboarded"
fi
`,
      );
      const launcher = f.shell(
        "run-onboard",
        `
source "$INSTALLER"
${fixturePlatform}
install_node() { :; }
ensure_git() { :; }
install_openclaw() { mkdir -p "$PREFIX/bin"; cp "$ROOT/cli" "$PREFIX/bin/openclaw"; }
refresh_gateway_service_if_loaded() { :; }
main ${mode === "json" ? "--json" : ""} --onboard --prefix "$ROOT/prefix"
`,
      );
      const log = join(f.root, "output");
      const result = spawnSync(
        "python3",
        [
          "-c",
          `
import fcntl, os, pty, subprocess, sys, termios
launcher, mode, log = sys.argv[1:]
master, slave = pty.openpty()
os.setsid()
inherited = mode == "inherited"
if not inherited:
    fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
with open(log, "wb") as output:
    child = subprocess.run([launcher], stdin=slave if inherited else subprocess.DEVNULL,
                           stdout=slave if inherited else output, timeout=15)
sys.exit(child.returncode)
`,
          launcher,
          mode,
          log,
        ],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            ROOT: f.root,
            HOME: f.root,
            INSTALLER: join(process.cwd(), SCRIPT_PATH),
            OPENCLAW_INSTALL_CLI_SH_NO_RUN: "1",
            OPENCLAW_NODE_VERSION: undefined,
            BASH_ENV: "",
            ENV: "",
          },
        },
      );
      expect(result.status, result.stderr).toBe(0);
      expect(existsSync(join(f.root, "onboarded"))).toBe(true);
      const output = readFileSync(log, "utf8");
      expect(output).not.toContain("wizard output");
      if (mode === "json") {
        const events = output
          .trimEnd()
          .split("\n")
          .map((line) => JSON.parse(line) as Record<string, unknown>);
        expect(events.at(-1)).toEqual({ event: "done", ok: true, version: "2026.9.12" });
      }
    },
  );

  it("defers onboarding without a terminal and keeps exit status and JSON output clean", () => {
    const f = makeFixture("onboard-no-tty");
    f.shell(
      "cli",
      `
printf '%s\\n' "$*" >> "$ROOT/commands"
if [[ "$1" == --version ]]; then
  printf '2026.9.12\\n'
fi
`,
    );
    const result = f.run(
      `
      install_node() { :; }
      ensure_git() { :; }
      install_openclaw() { mkdir -p "$PREFIX/bin"; cp "$ROOT/cli" "$PREFIX/bin/openclaw"; }
      refresh_gateway_service_if_loaded() { :; }
      has_controlling_tty() { return 1; }
      main --json --onboard --prefix "$ROOT/prefix"
    `,
      { HOME: f.root },
    );
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(readFileSync(join(f.root, "commands"), "utf8").trim().split("\n")).toEqual([
      "--version",
    ]);
    const events = result.stdout
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(events).toContainEqual({
      event: "step",
      name: "onboarding",
      status: "skip",
      reason: "no-terminal",
    });
    expect(events[events.length - 1]).toEqual({ event: "done", ok: true, version: "2026.9.12" });
    expect(result.stderr).toContain("openclaw onboard");
    expect(result.stderr).toContain("No terminal available");
  });

  it("re-execs a streamed installer on Darwin Bash 5.3+ without leaving a temp file", (context) => {
    const bash = findDarwinReexecBash();
    if (!bash) {
      context.skip("Requires a Darwin host with Bash 5.3+ installed");
      return;
    }
    const tmp = tempDirs.make("openclaw-install-reexec-");
    const result = runStreamedInstallerHelp(bash, script, tmp);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("Usage: install-cli.sh [options]");
    expect(result.stderr).not.toContain("Run this installer with /bin/bash");
    expect(readdirSync(tmp)).toEqual([]);
  });

  it("fails a low-space fresh Git install before Node or checkout work", () => {
    const f = makeFixture("disk-low");
    const result = f.run(`
      available_disk_kib() { printf '2097152\\n'; }
      install_node() { printf 'node\\n' >> "$ROOT/commands.log"; }
      install_openclaw_from_git() { printf 'git\\n' >> "$ROOT/commands.log"; }
      main --json --git --git-dir "$ROOT/new/openclaw"
    `);
    expect(result.status).toBe(1);
    expect(existsSync(join(f.root, "commands.log"))).toBe(false);
    const events = result.stdout
      .trim()
      .split("\n")
      .map(
        (line) =>
          JSON.parse(line) as {
            event: string;
            name?: string;
            message?: string;
          },
      );
    expect(events).toEqual([
      { event: "step", name: "disk-space", status: "start" },
      {
        event: "error",
        message:
          "Fresh Git installs require at least 6 GiB of free disk space; only 2.0 GiB is available. Free disk space and retry.",
      },
    ]);
  });

  it.each([false, true])(
    "rejects unknown arguments with preserved status and JSON bytes (json=%s)",
    (json) => {
      const result = runInstallCliShell(`main ${json ? "--json " : ""}--synthetic-invalid`);
      expect(result.status).toBe(1);
      expect(result.stderr).toBe("");
      expect(result.stdout).toBe(
        json
          ? '{"event":"error","message":"Unknown option: --synthetic-invalid"}\n'
          : "ERROR: Unknown option: --synthetic-invalid\nSupport: https://community.openclaw.ai/\n",
      );
    },
  );

  it.each([false, true])(
    "surfaces the captured npm-version reason and support without changing JSON output (json=%s)",
    (json) => {
      const root = tempDirs.make("openclaw-install-cli-version-failure-");
      const npm = join(root, "npm"),
        args = join(root, "args");
      writeNpmLifecycleFixture(npm);
      const result = runInstallCliShell(
        `
        npm_bin() { printf '%s\\n' "$FIXTURE_NPM"; }
        npm_config_has_raw_key() { return 1; }
        JSON=${json ? 1 : 0}
        install_openclaw
      `,
        { FIXTURE_NPM: npm, NPM_FAKE_VERSION_STATUS: "1", NPM_FAKE_ARGS: args },
      );
      expect(result.status).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toBe(
        json
          ? ""
          : "ERROR: unable to determine npm version; no package changes were made\nSupport: https://community.openclaw.ai/\n",
      );
      expect(existsSync(args)).toBe(false);
    },
  );

  it.each([false, true])(
    "reports actionable guidance when npm pnpm provisioning fails (json=%s)",
    (json) => {
      const root = tempDirs.make("openclaw-install-cli-pnpm-provision-failure-");
      const repo = join(root, "repo");
      mkdirSync(repo, { recursive: true });
      writeFileSync(join(repo, "package.json"), '{"packageManager":"pnpm@12.15.0"}');
      const npm = join(root, "npm");
      writeShell(
        npm,
        [
          `if [[ "$1" == "--version" ]]; then printf '10.9.2\\n'; exit 0; fi`,
          `case "\${NPM_FAKE_INSTALL:-fail}" in`,
          `  fail) printf 'npm ERR! code ECONNREFUSED\\n' >&2; exit 1 ;;`,
          `  empty) exit 0 ;;`,
          `  mismatch|noexec)`,
          `    prefix="" prev=""`,
          `    for arg in "$@"; do`,
          `      if [[ "$prev" == "--prefix" ]]; then prefix="$arg"; fi`,
          `      prev="$arg"`,
          `    done`,
          `    mkdir -p "$prefix/bin"`,
          `    if [[ "$NPM_FAKE_INSTALL" == mismatch ]]; then`,
          `      printf '#!/bin/bash\\nprintf "9.9.9\\\\n"\\n' > "$prefix/bin/pnpm"`,
          `      chmod +x "$prefix/bin/pnpm"`,
          `    else`,
          `      printf '#!/bin/bash\\nprintf "12.15.0\\\\n"\\n' > "$prefix/bin/pnpm"`,
          `    fi`,
          `    exit 0 ;;`,
          `esac`,
        ].join("\n"),
      );
      const stubs = [
        `node_dir() { printf '%s\\n' "$ROOT/empty"; }`,
        `node_bin() { printf '%s\\n' "$FIXTURE_NODE"; }`,
        `corepack() { return 1; }`,
        `npm_bin() { printf '%s\\n' "$FIXTURE_NPM"; }`,
        `JSON=${json ? 1 : 0}`,
      ].join("\n");
      const noCorepackStubs = [
        stubs,
        `command() {`,
        `  if [[ "$1" == "-v" && "$2" == "corepack" ]]; then return 1; fi`,
        `  builtin command "$@"`,
        `}`,
      ].join("\n");
      const env = { ROOT: root, FIXTURE_NODE: nodeExecutable, FIXTURE_NPM: npm };
      const npmEvents = [
        { event: "step", name: "pnpm", status: "start", method: "corepack" },
        { event: "step", name: "pnpm", status: "start", method: "npm" },
      ];
      const noCorepackEvents = [{ event: "step", name: "pnpm", status: "start", method: "npm" }];
      const cases = [
        {
          stubs,
          install: "fail",
          events: npmEvents,
          message: `Could not provision pnpm 12.15.0 for ${repo}. Fix the npm error above, then rerun the installer. If npm printed no error, replace any existing npm log-level environment setting with NPM_CONFIG_LOGLEVEL=error and rerun to see the cause.`,
        },
        {
          stubs,
          install: "empty",
          events: npmEvents,
          message: `Could not provision pnpm 12.15.0 for ${repo}. npm finished without creating the pnpm executable; make sure npm executable links (bin-links) are enabled, then rerun the installer, or build manually from source: https://docs.openclaw.ai/install#from-source`,
        },
        {
          stubs,
          install: "mismatch",
          events: npmEvents,
          message: `Could not provision pnpm 12.15.0 for ${repo}. Prepare the pinned release with the Corepack the installer selected (corepack), with the installer's Node runtime (${root}/empty/bin) first on PATH, from inside the checkout so it reads the checkout's configuration; do not activate a global default. Then rerun the installer, or build manually from source: https://docs.openclaw.ai/install#from-source`,
        },
        {
          stubs: [
            stubs,
            `command() {`,
            `  if [[ "$1" == "-v" && "$2" == "corepack" ]]; then printf './bin/corepack\\n'; return 0; fi`,
            `  builtin command "$@"`,
            `}`,
          ].join("\n"),
          install: "mismatch",
          events: npmEvents,
          message: `Could not provision pnpm 12.15.0 for ${repo}. Prepare the pinned release with the Corepack the installer selected (${realpathSync(process.cwd())}/bin/corepack), with the installer's Node runtime (${root}/empty/bin) first on PATH, from inside the checkout so it reads the checkout's configuration; do not activate a global default. Then rerun the installer, or build manually from source: https://docs.openclaw.ai/install#from-source`,
        },
        {
          stubs: [
            stubs,
            `command() {`,
            `  if [[ "$1" == "-v" && "$2" == "corepack" ]]; then printf './~/tools/corepack\\n'; return 0; fi`,
            `  builtin command "$@"`,
            `}`,
          ].join("\n"),
          install: "mismatch",
          events: npmEvents,
          message: `Could not provision pnpm 12.15.0 for ${repo}. Prepare the pinned release with the Corepack the installer selected (${realpathSync(process.cwd())}/~/tools/corepack), with the installer's Node runtime (${root}/empty/bin) first on PATH, from inside the checkout so it reads the checkout's configuration; do not activate a global default. Then rerun the installer, or build manually from source: https://docs.openclaw.ai/install#from-source`,
        },
        {
          stubs,
          install: "noexec",
          events: npmEvents,
          message: `Could not provision pnpm 12.15.0 for ${repo}. npm created the pnpm launcher but it cannot be executed; check its execute permissions and whether TMPDIR is on a noexec mount, then rerun the installer, or build manually from source: https://docs.openclaw.ai/install#from-source`,
        },
        {
          stubs: noCorepackStubs,
          install: "mismatch",
          events: noCorepackEvents,
          message: `Could not provision pnpm 12.15.0 for ${repo}. Check that your npm registry serves pnpm 12.15.0, then rerun the installer, or build manually from source: https://docs.openclaw.ai/install#from-source`,
        },
      ];
      for (const { stubs: caseStubs, install, events, message } of cases) {
        const result = runInstallCliShell(`${caseStubs}\nensure_pnpm "$ROOT/repo"`, {
          ...env,
          NPM_FAKE_INSTALL: install,
        });
        expect(result.status).toBe(1);
        if (install === "fail") {
          expect(result.stderr).toContain("npm ERR! code ECONNREFUSED");
        }
        if (json) {
          expect(
            result.stdout
              .trim()
              .split("\n")
              .map((line) => JSON.parse(line)),
          ).toEqual([...events, { event: "error", message }]);
        } else {
          expect(result.stdout).toContain(
            `ERROR: ${message}\nSupport: https://community.openclaw.ai/\n`,
          );
        }
      }
    },
  );

  it("round-trips dynamic installer values through independent NDJSON records", () => {
    const root = tempDirs.make("openclaw-install-cli-json-events-");
    const dynamicValue = `quote"\\café项目lobster🦞${String.fromCharCode(
      ...Array.from({ length: 31 }, (_, index) => index + 1),
    )}end`;
    const fakeNode = join(root, "node");
    writeFileSync(fakeNode, '#!/bin/bash\nprintf "%s" "$EVENT_VALUE"\n');
    chmodSync(fakeNode, 0o755);

    const success = runInstallCliShell(
      [
        "JSON=1",
        "try_link_usable_node_runtime_from_path() { return 0; }",
        `node_bin() { printf '%s\\n' ${JSON.stringify(fakeNode)}; }`,
        "install_alpine_node",
        'emit_json done version "$EVENT_VALUE"',
      ].join("\n"),
      { EVENT_VALUE: dynamicValue },
    );

    expect(success.status, success.stderr || success.stdout).toBe(0);
    const successLines = success.stdout.trimEnd().split("\n");
    expect(successLines).toHaveLength(3);
    const successEvents = successLines.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(successEvents).toEqual([
      { event: "step", name: "node", status: "start", method: "apk" },
      { event: "step", name: "node", status: "ok", method: "system", version: dynamicValue },
      { event: "done", ok: true, version: dynamicValue },
    ]);

    const failure = runInstallCliShell(["JSON=1", 'fail "$EVENT_VALUE"'].join("\n"), {
      EVENT_VALUE: dynamicValue,
    });

    expect(failure.status).toBe(1);
    expect(failure.stdout.trimEnd().split("\n")).toHaveLength(1);
    expect(JSON.parse(failure.stdout)).toEqual({ event: "error", message: dynamicValue });
  });

  it.each([
    { tool: "npm", method: "npm", json: true },
    { tool: "npm", method: "npm", json: false },
    { tool: "pnpm", method: "git", json: true },
  ] as const)(
    "keeps $tool output out of JSON stdout without changing human output (json=$json)",
    ({ tool, method, json }) => {
      const f = makeFixture(`${tool}-output`);
      f.runtime(
        "prefix/tools/node-v24.24.0/bin",
        `
case "$1" in
  --version) printf '11.15.0\\n' ;;
  config) printf 'null\\n' ;;
  install)
    [[ "$2 $3" == "-g --prefix" ]] || exit 64
    mkdir -p "$4/lib/node_modules/openclaw/dist"
    printf 'console.log("2026.11.6");\\n' > "$4/lib/node_modules/openclaw/dist/entry.js"
    printf '\\nchanged 1 package in 1s\\n'
    ;;
  *) exit 64 ;;
esac
`,
      );
      symlinkSync("node-v24.24.0", join(f.root, "prefix/tools/node"));
      if (method === "git") {
        f.shell(
          "bin/pnpm",
          `
case "$1" in
  config) printf 'undefined\\n' ;;
  install | ui:build | build) printf 'pnpm %s output\\n' "$1" ;;
  *) exit 64 ;;
esac
`,
        );
        mkdirSync(join(f.root, "repo/.git"), { recursive: true });
        f.write("repo/dist/entry.js", 'console.log("2026.11.6");\n');
      }
      const result = f.run(
        `
        install_node() { :; }
        ${
          method === "git"
            ? `resolve_git_openclaw_ref() { printf 'main\\n'; }
        checkout_git_openclaw_ref() { :; }
        ensure_pnpm() { set_pnpm_cmd "$ROOT/bin/pnpm"; }
        git() { return 0; }`
            : ""
        }
        main ${json ? "--json " : ""}--${method} --runtime-only --node-version 24.24.0 --version latest --prefix "$ROOT/prefix"${method === "git" ? ' --git-dir "$ROOT/repo"' : ""}
      `,
        { HOME: f.root },
      );
      expect(result.status, result.stdout + result.stderr).toBe(0);
      if (!json) {
        expect(result.stdout).toContain(
          "Installing OpenClaw (latest)...\n\nchanged 1 package in 1s\nOpenClaw installed (2026.11.6).\n",
        );
        expect(result.stderr).not.toContain("changed 1 package in 1s");
        return;
      }
      const isEvent = (line: string) => {
        try {
          const value: unknown = JSON.parse(line);
          return value !== null && typeof value === "object" && "event" in value;
        } catch {
          return false;
        }
      };
      const lines = result.stdout.replace(/\n$/, "").split("\n");
      const events = lines
        .filter((line) => isEvent(line))
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(events.filter((event) => event.name === "openclaw")).toEqual(
        method === "npm"
          ? [
              { event: "step", name: "openclaw", status: "start", version: "latest" },
              { event: "step", name: "openclaw", status: "ok", version: "latest" },
            ]
          : [
              {
                event: "step",
                name: "openclaw",
                status: "start",
                method: "git",
                repo: "https://github.com/openclaw/openclaw.git",
              },
              { event: "step", name: "openclaw", status: "ok", method: "git" },
            ],
      );
      expect(events.at(-1)).toEqual({ event: "done", ok: true, version: "2026.11.6" });
      const nonEventLines = lines.filter((line) => !isEvent(line));
      expect(
        nonEventLines,
        `stdout lines outside the NDJSON event stream: ${JSON.stringify(nonEventLines)}`,
      ).toEqual([]);
      expect(result.stderr).toContain(
        method === "npm" ? "changed 1 package in 1s" : "pnpm build output",
      );
    },
  );

  it("keeps the full Git install on the canonical checkout after an alias is retargeted", () => {
    const root = tempDirs.make("openclaw-install-cli-retargeted-alias-");
    const result = runInstallCliShell(
      `
      set -euo pipefail
      target="$ROOT/target"
      replacement="$ROOT/replacement"
      alias_path="$ROOT/alias"
      mkdir -p "$target" "$replacement"
      ln -s "$target" "$alias_path"
      PREFIX="$ROOT/prefix"
      mkdir -p "$PREFIX/tools/node/bin"
      ln -s "$FIXTURE_NODE" "$PREFIX/tools/node/bin/node"

      install_node() { :; }
      ensure_git() { :; }
      resolve_git_openclaw_ref() { printf 'main\\n'; }
      checkout_git_openclaw_ref() {
        [[ "$1" == "$target" && "$2" == "main" ]] || return 1
        GIT_REF_KIND=moving
      }
      ensure_pnpm() { [[ "$1" == "$target" ]]; }
      run_pnpm() {
        [[ "$1" == "-C" && "$2" == "$target" ]] || return 1
        if [[ "\${3:-}" == "install" ]]; then
          [[ " $* " == *" --no-frozen-lockfile "* ]]
        elif [[ "\${3:-}" == "build" ]]; then
          mkdir -p "$target/dist"
          printf 'console.log("fixture-version");\\n' > "$target/dist/entry.js"
        fi
      }
      git() {
        if [[ "$1" == "clone" ]]; then
          local clone_target="\${*: -1}"
          mkdir -p "$clone_target/.git"
          printf 'complete\\n' > "$clone_target/checkout.marker"
          rm "$alias_path"
          ln -s "$replacement" "$alias_path"
          return 0
        fi
        [[ "$1" == "-C" && "$2" == "$target" ]]
      }

      install_openclaw_from_git "$alias_path"
      grep -F "$target/dist/entry.js" "$PREFIX/bin/openclaw"
      [[ -z "$(ls -A "$replacement")" ]]
      [[ -z "$(find "$target" -maxdepth 1 -name '.openclaw-clone.*' -print -quit)" ]]
    `,
      { ROOT: root, FIXTURE_NODE: nodeExecutable },
    );

    expect(result.status, result.stderr || result.stdout).toBe(0);
  });

  it("bounds wget stalls and propagates timeout failures", () => {
    const result = runInstallCliShell(`
      set -euo pipefail
      set +e
      wget() {
        printf 'wget=%s\n' "$*"
        return 4
      }
      DOWNLOADER=wget
      download_file "https://example.invalid/node.tar.gz" "/tmp/node.tar.gz"
      printf 'wget-status=%s\n' "$?"
    `);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("--timeout=300");
    expect(result.stdout).toContain("wget-status=4");
  });

  it.each(["9999.9.9-beta.1.tgz", "9999.9.9+build.TAR", "./payload.tgz"])(
    "rejects resolved npm source %s before replacing the managed CLI",
    (answer) => {
      const f = makeFixture("compatible-target");
      const openclaw = f.write("prefix/bin/openclaw", "existing-managed-cli\n");
      const result = f.run(
        `
        PREFIX="$ROOT/prefix"
        OPENCLAW_VERSION=latest
        REQUIRED_COMPATIBLE_VERSION=2026.7.2
        npm_bin() { printf 'npm\\n'; }
        npm_config_has_raw_key() { return 1; }
        npm() {
          if [[ "$1" == view ]]; then printf '%s\\n' "$FIXTURE_ANSWER"; return 0; fi
          if [[ "$1" == config ]]; then printf 'null\\n'; return 0; fi
          printf 'unexpected mutation: %s\\n' "$*" >&2
          return 99
        }
        install_openclaw
      `,
        { FIXTURE_ANSWER: answer },
      );
      expect(result.status).toBe(1);
      expect(result.stdout).toContain(
        "Could not resolve OpenClaw latest before compatibility checking.",
      );
      expect(result.stderr).not.toContain("unexpected mutation");
      expect(readFileSync(openclaw, "utf8")).toBe("existing-managed-cli\n");
    },
  );

  it.each(["npm", "git"])("rejects incompatible %s before replacing the managed CLI", (method) => {
    const f = makeFixture("compatible");
    const candidate = "2026.7.1-2";
    const openclaw = f.write("prefix/bin/openclaw", "existing-managed-cli\n");
    mkdirSync(join(f.root, "repo/.git"), { recursive: true });
    f.write("repo/package.json", JSON.stringify({ version: candidate }));
    const result = f.run(`
      PREFIX="$ROOT/prefix"
      OPENCLAW_VERSION=latest
      REQUIRED_COMPATIBLE_VERSION=2026.7.2
      node_bin() { command -v node; }
      npm_bin() { printf 'npm\\n'; }
      npm_config_has_raw_key() { return 1; }
      npm() {
        if [[ "$1" == "view" ]]; then printf '%s\\n' '${candidate}'; return 0; fi
        if [[ "$1" == "config" ]]; then printf 'null\\n'; return 0; fi
        printf 'unexpected mutation: %s\\n' "$*" >&2
        return 99
      }
      ${
        method === "npm"
          ? "install_openclaw"
          : `
        ensure_git() { :; }
        resolve_git_openclaw_ref() { printf 'main\\n'; }
        checkout_git_openclaw_ref() { :; }
        git() { return 0; }
        install_node() { :; }
        ensure_pnpm() { printf 'unexpected mutation' >&2; return 99; }
        install_openclaw_from_git "$ROOT/repo"
      `
      }
    `);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("OpenClaw 2026.7.1-2 is older than config writer 2026.7.2");
    expect(result.stderr).not.toContain("unexpected mutation");
    expect(readFileSync(openclaw, "utf8")).toBe("existing-managed-cli\n");
  });
  it.each([
    ["prefix", "npm"],
    ["prefix", "runtime-unknown"],
    ["prefix", "release"],
    ["prefix", "resident"],
    ["prefix-other", "resident"],
    ["prefix", "resident-custom"],
    ["prefix", "resident-pinned-elsewhere"],
    ["prefix", "resident-foreign-release"],
    ["prefix", "resident-to-resident"],
    ["prefix", "resident-git"],
    ["prefix-other", "resident-git"],
    ["prefix", "resident-git-other-checkout"],
    ["prefix", "resident-git-kept-release"],
    ["prefix-other", "npm"],
    ["prefix", "unknown"],
    ["prefix", "git"],
    ["prefix-other", "git"],
    ["prefix", "git-missing-node"],
    ["prefix-other", "git-missing-node"],
  ])("refreshes only its own loaded package (%s, %s)", (servicePrefix, layout) => {
    const f = makeFixture("refresh");
    f.runtime("prefix/tools/node/bin");
    const home = realpathSync(f.root);
    const repo = join(home, "repo");
    mkdirSync(repo);
    const resident = layout.startsWith("resident");
    const residentGit = layout.startsWith("resident-git");
    const keptRelease = layout === "resident-git-kept-release";
    const runtimePrefix =
      layout === "resident-pinned-elsewhere"
        ? "prefix-other"
        : resident && !residentGit
          ? "prefix"
          : servicePrefix;
    const runtime = join(runtimePrefix, "tools/node-v22.23.1");
    const gitCheckout = layout.startsWith("git") || residentGit;
    const runner =
      layout === "git-missing-node"
        ? join(home, runtime, "bin/node")
        : f.write(join(runtime, "bin/node"), "");
    let pkg = gitCheckout
      ? repo
      : join(
          home,
          runtime,
          layout === "release" ? "releases/previous" : "",
          "lib/node_modules/openclaw",
        );
    let serviceEntry = join(pkg, "dist/index.js");
    let entrypoint = serviceEntry;
    if (resident) {
      const stateDir = layout === "resident-custom" || residentGit ? "separate-state" : "prefix";
      const state = join(home, stateDir, "git-install");
      const slot = join(state, "openclaw");
      const target = "releases/selected/openclaw";
      pkg =
        layout === "resident-foreign-release"
          ? join(home, "prefix-other/git-install", target)
          : join(state, target);
      mkdirSync(dirname(slot), { recursive: true });
      mkdirSync(pkg, { recursive: true });
      symlinkSync(pkg, slot);
      serviceEntry = join(state, "openclaw-launcher.mjs");
      entrypoint = join(slot, "dist/index.js");
      let previous =
        layout === "resident-to-resident"
          ? join(state, "releases/previous/openclaw")
          : join(home, servicePrefix, "tools/node-v22.23.1/lib/node_modules/openclaw");
      if (keptRelease) {
        previous = join(state, "releases/previous/openclaw");
        symlinkSync(previous, join(home, "selected-git-dir"));
      } else if (residentGit) {
        previous = layout === "resident-git-other-checkout" ? join(home, "other-checkout") : repo;
        serviceEntry = join(previous, "dist/index.js");
      }
      mkdirSync(previous, { recursive: true });
      f.write(
        join(stateDir, "git-install/releases/.trial"),
        JSON.stringify({ v: 2, phase: "committed", target, previous }),
      );
    }
    f.write(
      "status.json",
      JSON.stringify({
        gateway: { port: 28789, portSource: "service args" },
        service: {
          loaded: true,
          runtime: { state: layout === "runtime-unknown" ? undefined : "active" },
          layout:
            layout === "unknown"
              ? undefined
              : { entrypoint, packageRootReal: pkg, entrypointSourceCheckout: gitCheckout },
          command: {
            programArguments: [
              runner,
              "--max-old-space-size=2048",
              serviceEntry,
              "--profile",
              "dev",
              "gateway",
              "--port",
              "28789",
            ],
          },
        },
      }),
    );
    f.shell(
      "prefix/bin/openclaw",
      `
        printf '%s\\n' "$*" >> "$ROOT/commands"
        if [[ "$*" == "gateway status --json" ]]; then cat "$ROOT/status.json"; fi
        if [[ "$1 $2" == "gateway install" ]]; then
          printf '%s\\n' incidental-output-canary
          printf '%s\\n' 'Replacing unsupported Gateway service Node 22.23.1 (/old/node) with /new/node; refreshing the install.'
        fi
      `,
    );
    const result = f.run(
      `PREFIX="$ROOT/prefix"; GIT_DIR="$ROOT/${keptRelease ? "selected-git-dir" : "repo"}"; refresh_gateway_service_if_loaded`,
    );
    expect(result.status).toBe(0);
    const calls = readFileSync(join(f.root, "commands"), "utf8").trim().split("\n");
    if (
      servicePrefix !== "prefix" ||
      (layout === "runtime-unknown" && process.platform === "linux") ||
      layout === "unknown" ||
      layout === "resident-foreign-release" ||
      layout === "resident-to-resident" ||
      layout === "resident-git-other-checkout" ||
      keptRelease
    ) {
      expect(calls).toEqual(["gateway status --json"]);
      return;
    }
    expect(calls).toEqual([
      "gateway status --json",
      "gateway install --force --port 28789",
      "gateway status --json",
    ]);
    expect(result.stderr).toContain("Gateway service Node runtime replaced.");
    for (const privateValue of ["incidental-output-canary", "/old/node", "/new/node"]) {
      expect(result.stdout + result.stderr).not.toContain(privateValue);
    }
  });

  it.each([
    { error: "SERVICE_DEFINITION_SEALED: protected", args: "--json", stream: "stdout" },
    { error: "SERVICE_DEFINITION_UNKNOWN: inaccessible", args: "--json", stream: "stderr" },
  ])("handles a traced $error refresh in $stream", ({ args, error, stream }) => {
    const f = makeFixture("definition");
    const secretCanary = "installer-cli-secret-canary-never-render";
    f.shell(
      "prefix/bin/openclaw",
      [
        'printf "%s\\n" "$*" >> "$ROOT/commands"',
        'if [[ "$1" == "--version" ]]; then printf "OpenClaw 2026.8.25\\n"; exit 0; fi',
        'if [[ "$*" == "gateway install --force" ]]; then',
        '  printf "%s\\n" "Replacing unsupported Gateway service Node 22.23.1 (/old/node) with /new/node; refreshing the install."',
        '  if [[ "$SERVICE_STREAM" == stdout ]]; then printf "%s\\n" "$SERVICE_ERROR"; else printf "%s\\n" "$SERVICE_ERROR" >&2; fi',
        '  printf "%s\\n" "$SECRET_CANARY" >&2; exit 1',
        "fi",
      ].join("\n"),
    );

    const result = f.run(
      [
        "install_node() { :; }; ensure_git() { :; }; install_openclaw() { :; }",
        "gateway_service_refresh_scope() { echo owned; }",
        "set -x",
        `main ${args} --prefix "$ROOT/prefix"`,
      ].join("\n"),
      {
        SECRET_CANARY: secretCanary,
        SERVICE_ERROR: error,
        SERVICE_STREAM: stream,
      },
    );

    expect(readFileSync(join(f.root, "commands"), "utf8").split("\n")).not.toContain(
      "gateway restart",
    );
    expect(result.status).toBe(0);
    expect(result.stderr).toContain("+ main");
    expect(result.stdout + result.stderr).not.toContain(secretCanary);
    expect(result.stdout + result.stderr).not.toContain("Gateway service Node runtime replaced");
    expect(result.stderr).toContain("gateway service definition left unchanged");
    expect(result.stderr).toContain(
      error.includes("SEALED")
        ? "privileged deployment owner"
        : "inspect service-definition access",
    );
    expect(result.stdout).toContain('"event":"done"');
    expect(result.stdout).toContain('"reason":"definition-mutation-denied"');
  });

  it.each([false, true])(
    "rejects an unusable installed CLI before service refresh (version exits nonzero: %s)",
    (failedVersion) => {
      const f = makeFixture("invalid-package");
      const refreshLog = join(f.root, "gateway-refresh.log");
      if (failedVersion) {
        f.shell("prefix/bin/openclaw", 'printf "OpenClaw 2026.8.1\\n"\nexit 1');
      }
      const result = f.run(
        [
          "npm_lifecycle_allow_arg() { :; }",
          failedVersion
            ? "install_node() { :; }; install_openclaw() { :; }"
            : 'install_node() { mkdir -p "$(node_dir)/lib/node_modules/openclaw/dist"; : > "$(node_dir)/lib/node_modules/openclaw/dist/entry.js"; }',
          "ensure_git() { :; }",
          'npm_bin() { printf "/usr/bin/true\\n"; }',
          `refresh_gateway_service_if_loaded() { touch ${JSON.stringify(refreshLog)}; }`,
          'main --json --prefix "$ROOT/prefix" --version 0.0.0',
        ].join("\n"),
      );

      expect(result.status).toBe(1);
      expect(result.stdout).toContain("Installed OpenClaw CLI did not return a version");
      expect(result.stdout).not.toContain('"event":"done"');
      expect(result.stdout).not.toContain("OpenClaw installed.");
      expect(existsSync(refreshLog)).toBe(false);
    },
  );

  it.each([
    { input: "environment", method: "npm" },
    { input: "literal tilde", method: "git" },
  ] as const)(
    "keeps a generated $method launcher working after $input supplied paths change cwd",
    ({ input, method }) => {
      const f = makeFixture(`relative-${method}`);
      const home = join(f.root, "home"),
        installRoot = join(f.root, "install-root");
      const tilde = input === "literal tilde";
      const prefix = join(tilde ? home : installRoot, "openclaw-local");
      const repo = join(tilde ? home : installRoot, "openclaw-source");
      const nodeDir = join(prefix, "tools", "node-v24.24.0");
      const legacy = join(home, "openclaw", "Peekaboo", "user.txt");
      for (const dir of [
        dirname(legacy),
        installRoot,
        join(repo, ".git"),
        join(repo, "dist"),
        join(f.root, "other-root"),
      ]) {
        mkdirSync(dir, { recursive: true });
      }
      writeFileSync(legacy, "keep this checkout");
      f.runtime(
        `${tilde ? "home" : "install-root"}/openclaw-local/tools/node-v24.24.0/bin`,
        'if [[ "$1" == "--version" ]]; then printf "11.15.0\\n"; elif [[ "$1" == "config" ]]; then printf "null\\n"; fi',
      );
      symlinkSync("node-v24.24.0", join(prefix, "tools", "node"));
      for (const entry of [
        join(nodeDir, "lib/node_modules/openclaw/dist/entry.js"),
        join(repo, "dist/entry.js"),
      ]) {
        mkdirSync(dirname(entry), { recursive: true });
        writeFileSync(entry, 'console.log("fixture cli");\n');
      }
      const result = runShell(
        `
        set -euo pipefail
        cd "$ROOT/install-root"
        source "${join(process.cwd(), SCRIPT_PATH)}"
        ${fixturePlatform}
        install_node() { :; }; ensure_git() { :; }; refresh_gateway_service_if_loaded() { :; }
        ${
          method === "git"
            ? `
        preflight_fresh_git_disk_space() { :; }; ensure_pnpm() { :; }
        resolve_git_openclaw_ref() { printf 'main\\n'; }; checkout_git_openclaw_ref() { :; }
        git_install_lockfile_flag() { printf '%s\\n' '--no-frozen-lockfile'; }
        run_pnpm() { :; }; git() { return 0; }
        `
            : ""
        }
        main --${method} ${tilde ? '--prefix "~/openclaw-local" --git-dir "~/openclaw-source"' : ""}
        cd "$ROOT/other-root"
        "${prefix}/bin/openclaw" --version
      `,
        {
          ROOT: f.root,
          HOME: home,
          OPENCLAW_HOME: home,
          OPENCLAW_GIT_DIR: undefined,
          OPENCLAW_PREFIX: tilde ? undefined : "openclaw-local",
        },
      );
      expect(result.status, result.stderr || result.stdout).toBe(0);
      expect(readFileSync(legacy, "utf8")).toBe("keep this checkout");
      expect(result.stdout.trim().split("\n").at(-1)).toBe("fixture cli");
    },
  );

  defineInstallerPnpmContract(installerContract);

  it.each([false, true])("replaces an unusable musl runtime (apk required: %s)", (useApk) => {
    const f = makeFixture("alpine");
    const managedBin = join(f.root, "prefix/tools/node-v24.24.0/bin");
    f.node("prefix/tools/node-v24.24.0/bin/node", "v24.24.0", 1);
    f.node("old-bin/node", "v18.20.0", 1);
    f.shell("old-bin/npm", "exit 0");
    f.shell("bin/npm", "exit 0");
    linkRequiredShellTools(join(f.root, "bin"));
    f.shell(
      "bin/apk",
      `
      printf '%s\\n' "$*" >> "$ROOT/apk.log"
      ${useApk ? 'printf new > "$ROOT/node-state"' : "exit 99"}
    `,
    );
    if (useApk) {
      f.shell(
        "bin/node",
        `
        if [[ "\${1:-}" == -v ]]; then
          if [[ -f "$ROOT/node-state" ]]; then printf 'v24.24.0\\n'; else printf 'v18.20.0\\n'; fi
        elif [[ "\${1:-}" == -e ]]; then [[ -f "$ROOT/node-state" ]]; exit $?; fi
        exit 0
      `,
      );
    } else {
      f.node("bin/node", "v24.24.0");
    }
    const result = f.run(`
      export PATH="$ROOT/prefix/tools/node-v24.24.0/bin:$ROOT/old-bin:$ROOT/bin"
      is_musl_linux() { return 0; }
      is_root() { return ${useApk ? 0 : 1}; }
      PREFIX="$ROOT/prefix"
      APK_NODE_BIN_DIR="$ROOT/bin"
      NODE_VERSION=24.24.0
      install_node linux x64
    `);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout.includes("Installing Node via apk")).toBe(useApk);
    if (useApk) {
      expect(readFileSync(join(f.root, "apk.log"), "utf8")).toContain("add --no-cache nodejs npm");
    } else {
      expect(existsSync(join(f.root, "apk.log"))).toBe(false);
    }
    for (const tool of ["node", "npm"]) {
      expect(lstatSync(join(managedBin, tool)).isSymbolicLink()).toBe(true);
      expect(readlinkSync(join(managedBin, tool))).toBe(join(f.root, "bin", tool));
    }
  });

  it("skips PATH runtimes whose npm cannot start and invokes npm with the selected Node", () => {
    const f = makeFixture("broken-npm");
    const { root } = f;
    const prefix = join(root, "nested", "prefix");
    f.runtime("bad", 'printf "%s\\n" "$*" >> "$ROOT/bad.log"\nexit 42');
    f.shell("good/node", 'printf "%s\\n" "$*" >> "$ROOT/node.log"\nexec "$FIXTURE_NODE" "$@"');
    f.shell(
      "good/npm",
      'require("node:fs").appendFileSync(process.env.ROOT + "/good.log", process.argv.slice(2).join(" ") + "\\n");',
      "/usr/bin/env node",
    );
    writeFileSync(join(root, "good/package.json"), '{"type":"commonjs"}\n');
    chmodSync(root, 0o775);
    const result = f.run(`
      export PATH="$ROOT/bad:$ROOT/good:${process.env.PATH ?? ""}"
      umask 0002
      PREFIX="$ROOT/nested/prefix"
      try_link_usable_node_runtime_from_path
      printf 'umask=%s\n' "$(umask)"
    `);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("umask=0002");
    expect(lstatSync(root).mode & 0o777).toBe(0o775);
    expect(readFileSync(join(root, "bad.log"), "utf8")).toBe("--version --global\n");
    expect(readFileSync(join(root, "good.log"), "utf8")).toBe("--version --global\n");
    expect(readFileSync(join(root, "node.log"), "utf8")).toContain("npm --version");
    const bin = join(prefix, "tools", "node-v24.24.0", "bin");
    for (const directory of [
      join(root, "nested"),
      prefix,
      join(prefix, "tools"),
      dirname(bin),
      bin,
    ]) {
      expect(lstatSync(directory).mode & 0o777, directory).toBe(0o700);
    }
    expect(lstatSync(join(bin, "node")).isSymbolicLink()).toBe(true);
    for (const tool of ["node", "npm"]) {
      expect(readlinkSync(join(bin, tool))).toBe(join(root, "good", tool));
    }
  });

  it("preserves the active runtime when apk provides unsafe SQLite", () => {
    const root = tempDirs.make("openclaw-install-cli-preserve-runtime-");
    const bin = join(root, "candidate");
    const prefix = join(root, "prefix");
    const oldRuntime = join(root, "old-runtime");
    mkdirSync(bin);
    linkRequiredShellTools(bin);
    mkdirSync(join(oldRuntime, "bin"), { recursive: true });
    symlinkSync(nodeExecutable, join(oldRuntime, "bin", "node"));
    mkdirSync(join(prefix, "tools"), { recursive: true });
    symlinkSync(oldRuntime, join(prefix, "tools", "node"));
    writeShell(
      join(bin, "node"),
      'if [[ "$1" == -e ]]; then exit 1; fi\nexec "$FIXTURE_NODE" "$@"',
    );
    writeShell(join(bin, "npm"), "exit 0");
    const result = runInstallCliShell(
      `
      PREFIX="$FIXTURE_PREFIX"
      PATH="$FIXTURE_BIN"
      export PATH
      APK_NODE_BIN_DIR="$FIXTURE_BIN"
      is_root() { return 0; }
      apk() { printf 'apk called\\n'; }
      install_alpine_node
      `,
      { FIXTURE_PREFIX: prefix, FIXTURE_BIN: bin, FIXTURE_NODE: nodeExecutable },
    );
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stdout).toContain("apk called");
    expect(result.stdout).toContain("Alpine Node package must provide Node >=");
    expect(result.stdout).toContain("Use the node:26.15.1-alpine container");
    expect(readlinkSync(join(prefix, "tools", "node"))).toBe(oldRuntime);
    expect(readlinkSync(join(oldRuntime, "bin", "node"))).toBe(nodeExecutable);
    expect(existsSync(join(prefix, "tools", "node-v24.24.0"))).toBe(false);
  });

  it("excludes active runtime aliases reached through an empty PATH entry", () => {
    const f = makeFixture("runtime-alias");
    const bin = f.runtime("system-bin");
    const oldBin = f.runtime("old-runtime/bin");
    const old = dirname(oldBin),
      prefix = join(f.root, "prefix");
    linkRequiredShellTools(bin);
    for (const tool of ["npx", "corepack"]) {
      f.shell(`old-runtime/bin/${tool}`, "exit 0");
    }
    mkdirSync(join(prefix, "tools"), { recursive: true });
    symlinkSync(old, join(prefix, "tools", "node"));
    symlinkSync(join(prefix, "tools", "node", "bin"), join(f.root, "alias-bin"));
    const result = f.run(`
      PREFIX="$ROOT/prefix"
      cd "$ROOT/alias-bin"
      export PATH=":$ROOT/system-bin"
      try_link_usable_node_runtime_from_path
    `);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const active = join(prefix, "tools", "node", "bin");
    for (const tool of ["node", "npm"]) {
      expect(readlinkSync(join(active, tool))).toBe(join(bin, tool));
    }
    for (const tool of ["npx", "corepack"]) {
      expect(readdirSync(active)).not.toContain(tool);
      expect(readFileSync(join(oldBin, tool), "utf8")).toBe("#!/bin/bash\nexit 0\n");
    }
  });

  it("publishes usable runtime links for a relative PATH entry with spaces", () => {
    const f = makeFixture("relative-runtime");
    f.runtime("source dir/bin dir", "console.log('11.19.1');", "/usr/bin/env node");
    const fallback = f.runtime("fallback", "console.log('11.19.2');", "/usr/bin/env node");
    linkRequiredShellTools(fallback);
    mkdirSync(join(f.root, "elsewhere"));
    for (const tool of ["npx", "corepack"]) {
      f.shell(`source dir/tools dir/${tool}`, `printf '${tool}-ok\\n'`);
    }
    const result = f.run(`
      PREFIX="$ROOT/prefix"
      cd "$ROOT/source dir"
      export PATH="bin dir:tools dir:$ROOT/fallback"
      try_link_usable_node_runtime_from_path
      cd "$ROOT/elsewhere"
      PATH="$PREFIX/tools/node/bin:$ROOT/fallback"
      "$PREFIX/tools/node/bin/node" -p '"node-ok"'
      "$PREFIX/tools/node/bin/npm" --version
      "$PREFIX/tools/node/bin/npx"
      "$PREFIX/tools/node/bin/corepack"
    `);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe("node-ok\n11.19.1\nnpx-ok\ncorepack-ok");
    for (const tool of ["node", "npm", "npx", "corepack"]) {
      expect(readlinkSync(join(f.root, "prefix/tools/node/bin", tool))).toMatch(/^\//);
    }
  });

  it.each(
    ["command", "runtime"].flatMap((route) =>
      ["empty", "trailing"].map((order) => ({ route, order })),
    ),
  )("preserves PATH lookup order for $route with $order entries", ({ route, order }) => {
    const f = makeFixture("path-order");
    for (const name of ["current", "other"]) {
      const bin = join(f.root, name);
      mkdirSync(bin);
      linkRequiredShellTools(bin);
      if (name !== "other" || order !== "trailing") {
        f.runtime(name, `printf '${name}-npm\\n'`);
      }
    }
    const result = f.run(`
      PREFIX="$ROOT/prefix"
      cd "$ROOT/current"
      export PATH="${order === "empty" ? "" : "$ROOT/other:"}"
      ${route === "command" ? 'selected="$(command_path_without_node_prefix npm)"' : 'try_link_usable_node_runtime_from_path; selected="$(npm_bin)"'}
      "$selected" --version
    `);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe("current-npm");
  });

  it("does not invent a cwd search after filtering an empty managed PATH entry", () => {
    const f = makeFixture("filtered-path");
    f.shell("prefix/tools/node-v24.24.0/bin/npm", "exit 0");
    const result = f.run(`
      PREFIX="$ROOT/prefix"
      cd "$ROOT/prefix/tools/node-v24.24.0/bin"
      export PATH=""
      command_path_without_node_prefix npm 1
    `);
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stdout).toBe("");
  });

  it("keeps the same-version CLI runnable through failed Node repairs and a clean retry", () => {
    const f = makeFixture("same-version-repair");
    const runtime = "prefix/tools/node-v24.24.0";
    const runNode = 'if [[ "$1" == -v ]]; then echo v24.24.0; else exec "$FIXTURE_NODE" "$@"; fi';
    const activeNode = f.shell(`${runtime}/bin/node`, runNode);
    const original = readFileSync(activeNode, "utf8");
    symlinkSync("missing-npm", join(f.root, runtime, "bin/npm"));
    symlinkSync("node-v24.24.0", join(f.root, "prefix/tools/node"));
    f.write(`${runtime}/lib/node_modules/openclaw/dist/entry.js`, 'console.log("installed-cli");');
    const cli = f.run(`
      publish_executable_wrapper "$ROOT/prefix/bin/openclaw" "$ROOT/prefix/tools/node/bin/node" \
        "$ROOT/${runtime}/lib/node_modules/openclaw/dist/entry.js"
    `);
    expect(cli.status, cli.stderr).toBe(0);
    const expectCli = () => {
      const result = f.run('"$ROOT/prefix/bin/openclaw" --version');
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toBe("installed-cli\n");
    };
    expectCli();

    const candidate = f.shell("payload/bin/node", `# candidate node\n${runNode}`);
    const npmPackage = "payload/lib/node_modules/npm";
    f.shell(
      `${npmPackage}/bin/npm-cli.js`,
      'if (process.argv[2] === "--version") console.log("11.19.1"); else require("../lib/install.cjs");',
      "/usr/bin/env node",
    );
    symlinkSync("../lib/node_modules/npm/bin/npm-cli.js", join(f.root, "payload/bin/npm"));
    const repair = (truncate = false) => {
      const tar = spawnSync("tar", ["-cf", "-", "-C", f.root, "payload"]);
      expect(tar.status, tar.stderr.toString()).toBe(0);
      const offset = tar.stdout.indexOf(readFileSync(candidate));
      expect(offset).toBeGreaterThan(0);
      const archive = gzipSync(truncate ? tar.stdout.subarray(0, offset + 5) : tar.stdout);
      writeFileSync(join(f.root, "node.tgz"), archive);
      return f.run(
        `
        is_musl_linux() { return 1; }
        download_file() {
          case "$1" in
            */SHASUMS256.txt) printf '%s  node-v24.24.0-%s-%s.tar.gz\\n' "$DIGEST" "$(os_detect)" "$(arch_detect)" > "$2" ;;
            *) cp "$ROOT/node.tgz" "$2" ;;
          esac
        }
        main --node-only --node-version 24.24.0 --prefix "$ROOT/prefix"
      `,
        { DIGEST: createHash("sha256").update(archive).digest("hex") },
      );
    };
    for (const truncated of [true, false]) {
      const failed = repair(truncated);
      expect(failed.status, failed.stdout + failed.stderr).not.toBe(0);
      expect(readFileSync(activeNode, "utf8")).toBe(original);
      expectCli();
    }
    f.write(`${npmPackage}/lib/install.cjs`, 'console.log("install-ready");');
    const retried = repair();
    expect(retried.status, retried.stdout + retried.stderr).toBe(0);
    const npm = f.run(
      'bin="$ROOT/prefix/tools/node/bin"; PATH="$bin:$PATH" "$bin/npm" install --offline',
    );
    expect(npm.status, npm.stderr).toBe(0);
    expect(npm.stdout).toBe("install-ready\n");
    expectCli();
  });

  it("preserves the active runtime until a downloaded replacement starts, then permits retry", () => {
    const f = makeFixture("node-retry");
    const prefix = join(f.root, "prefix");
    const oldRuntime = join(prefix, "tools", "node-v22.23.2");
    const active = join(prefix, "tools", "node");
    const packageContent = '{"name":"openclaw","version":"2026.9.2"}\n';
    const packageFile = f.write(
      "prefix/tools/node-v22.23.2/lib/node_modules/openclaw/package.json",
      packageContent,
    );
    f.node("prefix/tools/node-v22.23.2/bin/node", "v22.23.2");
    symlinkSync(oldRuntime, active);
    f.shell("new-node", "exit 126");
    const install = (env: NodeJS.ProcessEnv = {}) =>
      f.run(
        `
      is_musl_linux() { return 1; }
      detect_downloader() { :; }
      require_bin() { :; }
      download_file() {
        [[ "$1" != */"$FAILED_DOWNLOAD" ]] || return 4
        case "$1" in
          */SHASUMS256.txt) printf '%s\\n' "$SHASUMS_LINE" > "$2" ;;
          *) printf 'node tarball fixture\\n' > "$2" ;;
        esac
      }
      sha256_file() { printf '%s\\n' "$ACTUAL_SHA"; }
      tar() {
        local dest=''
        while [[ $# -gt 0 ]]; do
          if [[ "$1" == '-C' ]]; then dest="$2"; shift 2; else shift; fi
        done
        mkdir -p "$dest/bin"
        cp "$ROOT/new-node" "$dest/bin/node"
        printf '#!/bin/bash\\nexit 0\\n' > "$dest/bin/npm"
        chmod +x "$dest/bin/npm"
      }
      PREFIX="$ROOT/prefix"
      NODE_VERSION=24.24.0
      install_node linux x64
    `,
        {
          FAILED_DOWNLOAD: "",
          SHASUMS_LINE: "fixture-sha  node-v24.24.0-linux-x64.tar.gz",
          ACTUAL_SHA: "fixture-sha",
          ...env,
        },
      );
    const expectActive = (target: string, version: string) => {
      expect(readlinkSync(active)).toBe(target);
      expect(spawnSync(join(active, "bin/node"), ["-v"], { encoding: "utf8" }).stdout).toBe(
        `${version}\n`,
      );
      expect(readFileSync(packageFile, "utf8")).toBe(packageContent);
    };
    const failed = install();
    expect(failed.status).toBe(1);
    expect(failed.stdout).toContain(
      "Installed Node 24.24.0 must provide Node >= 24.16.0 with WAL-reset-safe SQLite",
    );
    expect(failed.stdout).toContain("found Node unknown, SQLite unavailable");
    expectActive(oldRuntime, "v22.23.2");
    for (const file of ["SHASUMS256.txt", "node-v24.24.0-linux-x64.tar.gz"]) {
      const offline = install({ FAILED_DOWNLOAD: file });
      expect(offline.status).toBe(4);
      expect(offline.stdout).toContain(
        `Could not download https://nodejs.org/dist/v24.24.0/${file}`,
      );
      expect(offline.stdout).toContain("network or proxy settings, then rerun the installer");
      expect(offline.stdout).toContain("try another --node-version");
      expectActive(oldRuntime, "v22.23.2");
    }
    const missingLine = install({ SHASUMS_LINE: "fixture-sha  other-file.tar.gz" });
    expect(missingLine.status).toBe(1);
    expect(missingLine.stdout).toContain("Failed to resolve Node shasum");
    expect(missingLine.stdout).toContain("network or proxy settings, then rerun the installer");
    expect(missingLine.stdout).toContain("/dist/v24.24.0/SHASUMS256.txt");
    const mismatch = install({ ACTUAL_SHA: "other-sha" });
    expect(mismatch.status).toBe(1);
    expect(mismatch.stdout).toContain("(expected fixture-sha, got other-sha)");
    expect(mismatch.stdout).toContain("network or proxy settings, then rerun the installer");
    expect(mismatch.stdout).toContain("/dist/v24.24.0/node-v24.24.0-linux-x64.tar.gz");
    f.node("new-node", "v24.24.0");
    const retried = install();
    expect(retried.status, retried.stdout + retried.stderr).toBe(0);
    expectActive(join(prefix, "tools", "node-v24.24.0"), "v24.24.0");
  });

  it.each([
    ["openclaw@npm:@scope/candidate.tgz@1.0.0", "--allow-scripts=@scope/candidate.tgz"],
    ["vendor/repo.tgz", "--allow-scripts=vendor/repo.tgz"],
    [
      "https://example.invalid/openclaw.tgz",
      "--allow-scripts=https://example.invalid/openclaw.tgz",
    ],
  ])("uses npm-resolved lifecycle identity for %s", (spec, expected) => {
    const result = runNpmPolicy(spec);
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe(expected);
  });

  defineInstallerNpmConfigContract(installerContract);

  it.each([
    [
      "musl recovery",
      "is_musl_linux() { return 0; }; install_node() { echo unexpected-node-install; }; main --node-only",
      "unavailable on musl Linux",
      "unexpected-node-install",
    ],
    [
      "musl recovery with unsupported Node version",
      "is_musl_linux() { return 0; }; install_node() { echo unexpected-node-install; }; main --node-only --node-version 22.22.0",
      "Private Node.js recovery is unavailable on musl Linux; update Node.js with your system package manager.",
      "Node 22.22.0 is unsupported",
    ],
    [
      "ARMv7",
      "NODE_VERSION_REQUESTED=1; os_detect() { echo linux; }; arch_detect() { echo armv7l; }; install_node() { echo unexpected-install; }; main",
      "Linux ARMv7 is unsupported: official Node 24+ binaries are unavailable",
      "unexpected-install",
    ],
    [
      "vulnerable Node",
      "NODE_VERSION=24.14.1; install_node linux x64",
      "Node 24.14.1 is unsupported; use Node 24.16.0+ or Node 26.1.0+.",
      "Installing Node 24.14.1",
    ],
    [
      "missing option value",
      "parse_args --prefix --no-onboard",
      "Missing value for --prefix",
      "unbound variable",
    ],
    [
      "missing required binary",
      "PATH=/nonexistent require_bin tar",
      "Missing required binary: tar. Install it with your system package manager, then rerun the installer.",
      "",
    ],
    [
      "npm source target",
      "os_detect() { echo linux; }; OPENCLAW_VERSION=main; install_openclaw",
      "npm installs do not support OpenClaw GitHub source targets",
      "",
    ],
    [
      "missing downloader",
      'PATH="$HOME/no-tools"; detect_downloader',
      "Missing downloader (curl or wget required). Install curl or wget with your system package manager, then rerun the installer.",
      "",
    ],
    [
      "unsupported OS",
      'uname() { case "$1" in -s) echo TestOS ;; -m) echo x86_64 ;; esac; }; install_node() { echo unexpected-install; }; main --node-only --prefix "$HOME/prefix"',
      "Unsupported OS: TestOS. This installer supports macOS, Linux (including WSL), and FreeBSD. On Windows, use: iwr -useb https://openclaw.ai/install.ps1 | iex",
      "unexpected-install",
    ],
    [
      "unsupported architecture",
      'uname() { case "$1" in -s) echo Linux ;; -m) echo riscv64 ;; esac; }; : > "$HOME/tmpdir-file"; TMPDIR="$HOME/tmpdir-file"; prepare_tmpdir() { echo unexpected-temporary-setup; exit 91; }; download_file() { echo unexpected-download; }; main --json --node-only --prefix "$HOME/prefix"',
      "Unsupported architecture: riscv64. Use a 64-bit x64 or arm64 host, then rerun the installer.",
      "unexpected-download",
    ],
    [
      "unsupported architecture before git setup",
      'uname() { case "$1" in -s) echo Linux ;; -m) echo riscv64 ;; esac; }; : > "$HOME/tmpdir-file"; TMPDIR="$HOME/tmpdir-file"; prepare_tmpdir() { echo unexpected-temporary-setup; exit 91; }; preflight_fresh_git_disk_space() { echo unexpected-disk-preflight; exit 92; }; install_openclaw_from_git() { echo unexpected-clone; exit 93; }; main --json --git --prefix "$HOME/prefix" --git-dir "$HOME/checkout"',
      "Unsupported architecture: riscv64. Use a 64-bit x64 or arm64 host, then rerun the installer.",
      "unexpected-clone",
    ],
    [
      "unsupported architecture with an unusable private Node",
      `
        mkdir -p "$HOME/prefix/tools/node-v24.24.0/bin"
        cat > "$HOME/prefix/tools/node-v24.24.0/bin/node" <<'NODE'
#!/bin/bash
if [[ "$1" == -v ]]; then echo v24.24.0; exit 0; fi
if [[ "$1" == -e ]]; then exit 0; fi
exit 0
NODE
        cat > "$HOME/prefix/tools/node-v24.24.0/bin/npm" <<'NPM'
#!/bin/bash
cache=""
if [[ "$1" == --version ]]; then echo 11.17.0; exit 0; fi
while (($#)); do
  if [[ "$1" == --cache ]]; then cache="$2"; shift 2; else shift; fi
done
mkdir -p "$cache"
exit 1
NPM
        chmod +x "$HOME/prefix/tools/node-v24.24.0/bin/node" "$HOME/prefix/tools/node-v24.24.0/bin/npm"
        unset TMPDIR
        uname() { case "$1" in -s) echo Linux ;; -m) echo riscv64 ;; esac; }
        set +e
        ( trap cleanup_tmpfiles EXIT; main --json --node-only --prefix "$HOME/prefix" ); status=$?
        if [[ -e "$HOME/.npm" ]]; then echo unexpected-home-cache >&2; fi
        exit "$status"
      `,
      "Unsupported architecture: riscv64. Use a 64-bit x64 or arm64 host, then rerun the installer.",
      "unexpected-home-cache",
    ],
    [
      "unsupported architecture with an unusable private Node and file TMPDIR",
      `
        mkdir -p "$HOME/prefix/tools/node-v24.24.0/bin"
        cat > "$HOME/prefix/tools/node-v24.24.0/bin/node" <<'NODE'
#!/bin/bash
if [[ "$1" == -v ]]; then echo v24.24.0; exit 0; fi
if [[ "$1" == -e ]]; then exit 0; fi
exit 0
NODE
        cat > "$HOME/prefix/tools/node-v24.24.0/bin/npm" <<'NPM'
#!/bin/bash
cache=""
if [[ "$1" == --version ]]; then echo 11.17.0; exit 0; fi
while (($#)); do
  if [[ "$1" == --cache ]]; then cache="$2"; shift 2; else shift; fi
done
mkdir -p "$cache"
exit 1
NPM
        chmod +x "$HOME/prefix/tools/node-v24.24.0/bin/node" "$HOME/prefix/tools/node-v24.24.0/bin/npm"
        : > "$HOME/tmpdir-file"
        TMPDIR="$HOME/tmpdir-file"
        uname() { case "$1" in -s) echo Linux ;; -m) echo riscv64 ;; esac; }
        main --json --node-only --prefix "$HOME/prefix"
      `,
      "Unsupported architecture: riscv64. Use a 64-bit x64 or arm64 host, then rerun the installer.",
      "temporary-directory",
    ],
    [
      "unsupported Node version before private Node probe",
      `
        mkdir -p "$HOME/prefix/tools/node-v22.22.0/bin"
        cat > "$HOME/prefix/tools/node-v22.22.0/bin/node" <<'NODE'
#!/bin/bash
: > "$HOME/node-executed"
if [[ "$1" == -v ]]; then echo v22.22.0; exit 0; fi
if [[ "$1" == -e ]]; then exit 0; fi
exit 0
NODE
        cat > "$HOME/prefix/tools/node-v22.22.0/bin/npm" <<'NPM'
#!/bin/bash
if [[ "$1" == --version ]]; then echo 10.0.0; exit 0; fi
exit 0
NPM
        chmod +x "$HOME/prefix/tools/node-v22.22.0/bin/node" "$HOME/prefix/tools/node-v22.22.0/bin/npm"
        uname() { case "$1" in -s) echo Linux ;; -m) echo riscv64 ;; esac; }
        set +e
        ( main --json --node-only --node-version 22.22.0 --prefix "$HOME/prefix" )
        status=$?
        if [[ -e "$HOME/node-executed" ]]; then echo NODE_EXECUTED; fi
        exit "$status"
      `,
      "Node 22.22.0 is unsupported; use Node 24.16.0+ or Node 26.1.0+.",
      "NODE_EXECUTED",
    ],
    [
      "unsupported Node version before git setup",
      `
        preflight_fresh_git_disk_space() { echo unexpected-git-preflight; }
        install_openclaw_from_git() { echo unexpected-git-install; exit 93; }
        main --json --git --node-version 22.22.0 --prefix "$HOME/prefix" --git-dir "$HOME/checkout"
      `,
      "Node 22.22.0 is unsupported; use Node 24.16.0+ or Node 26.1.0+.",
      "unexpected-git",
    ],
  ])("rejects %s before installation", (name, body, message, absent) => {
    const result = runInstallCliShell(body);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain(message);
    if (absent) {
      expect(result.stdout + result.stderr).not.toContain(absent);
    }
    if (name.startsWith("unsupported architecture")) {
      expect(result.stdout.trim()).toBe(JSON.stringify({ event: "error", message }));
    }
    if (name === "npm source target") {
      expect(result.stdout).toContain("--install-method git --version main");
    }
  });

  it.each([
    {
      name: "Alpine",
      osName: "Linux",
      archRaw: "ppc64le",
      body: `is_musl_linux() { return 0; }`,
    },
    {
      name: "FreeBSD",
      osName: "FreeBSD",
      archRaw: "powerpc64le",
      body: "",
    },
  ])(
    "uses a packaged system Node on an architecture outside the archive mapping ($name)",
    ({ osName, archRaw, body }) => {
      const f = makeFixture(`system-node-${osName.toLowerCase()}`);
      f.shell(
        "bin/node",
        `
        case "$1" in
          -v) printf 'v24.24.0\\n' ;;
          -e) exit 0 ;;
          -p)
            case "$2" in
              *process.execPath*) printf '%s\\n' "$ROOT/bin/node" ;;
              *) printf '%s\\n' "$ROOT/bin/npm" ;;
            esac
            ;;
        esac
        exit 0
      `,
      );
      f.shell("bin/npm", "exit 0");
      f.shell("bin/apk", `printf '%s\\n' "$*" >> "$ROOT/apk.log"`);
      f.shell("cli", `if [[ "$1" == --version ]]; then printf '2026.11.5\\n'; fi`);
      const result = f.run(`
        uname() { case "$1" in -s) printf '${osName}\\n' ;; -m) printf '${archRaw}\\n' ;; esac; }
        ${body}
        install_openclaw() { mkdir -p "$PREFIX/bin"; cp "$ROOT/cli" "$PREFIX/bin/openclaw"; }
        ensure_git() { :; }
        refresh_gateway_service_if_loaded() { :; }
        export PATH="$ROOT/bin:$PATH"
        main --json --npm --no-onboard --prefix "$ROOT/prefix"
      `);
      expect(result.status, result.stdout + result.stderr).toBe(0);
      const events = result.stdout
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(events).toContainEqual({
        event: "step",
        name: "node",
        status: "ok",
        method: "system",
        version: "v24.24.0",
      });
      expect(existsSync(join(f.root, "apk.log"))).toBe(false);
      expect(realpathSync(join(f.root, "prefix/tools/node/bin/node"))).toBe(
        join(f.root, "bin/node"),
      );
      expect(realpathSync(join(f.root, "prefix/tools/node/bin/npm"))).toBe(join(f.root, "bin/npm"));
    },
  );

  defineInstallerNpmRetryContract(installerContract);

  defineInstallerNpmFreshnessContract(installerContract);
});
