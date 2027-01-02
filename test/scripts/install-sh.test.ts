import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import {
  chmodSync,
  chownSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { isSupportedOpenClawNodeVersion } from "../../node-version.mjs";
import { readStandaloneInstaller } from "../../scripts/lib/standalone-installers.mjs";
import { requireNodeTool } from "../helpers/node-toolchain.js";
import { NODE_RELEASE_VERSION_CASES } from "../helpers/node-version-cases.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import {
  createInstallGitWorktreeFixtureScript,
  createInstallGitBranchFallbackFixtureScript,
  createInstallGitCloneFixtureScript,
  createInstallGitUpdateFixtureScript,
  createInstallGitRebaseRecoveryFixtureScript,
  createInstallGitHookRefusalFixtureScript,
  createInstallGitCommitFixtureScript,
  createInstallGitTagPreferenceFixtureScript,
} from "./install-git-fixtures.js";
import { writeNpmInstallRetryFixture, writeNpmLifecycleFixture } from "./install-npm-fixtures.js";
import { findDarwinReexecBash, runStreamedInstallerHelp } from "./install-reexec-fixtures.js";
import {
  runInstallerFixtureShell as runInstallShell,
  defineInstallerShellIsolationContract,
  defineInstallerNpmConfigContract,
  defineInstallerNpmArchiveIdentityContract,
  defineInstallerNpmDirectoryIdentityContract,
  defineInstallerNpmRetryContract,
  defineInstallerNpmFreshnessContract,
  defineInstallerPnpmContract,
} from "./install-test-contract.js";

const SCRIPT_PATH = "scripts/install.sh";
const nodeExecutable = requireNodeTool("node");
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

const strictInstaller = `
      set -euo pipefail
      source "${SCRIPT_PATH}"`;

function runSuccessfulInstall(script: string, env?: NodeJS.ProcessEnv) {
  const result = runInstallShell(script, env);
  expect(result.status, result.stdout + result.stderr).toBe(0);
  return result;
}

function linkNodeExecutable(bin: string) {
  symlinkSync(nodeExecutable, join(bin, "node"));
}

describe("install.sh", () => {
  const script = readStandaloneInstaller(process.cwd(), SCRIPT_PATH.slice("scripts/".length));
  const installerContract = {
    scriptPath: SCRIPT_PATH,
    runShell: runInstallShell,
    nodeExecutable,
    prefix: false,
    createTempDir: (prefix: string) => tempDirs.make(prefix),
  };

  defineInstallerShellIsolationContract(installerContract);

  it.each([false, true])("offers support in human footer and errors with gum=%s", (withGum) => {
    const result = runInstallShell(
      `source "${SCRIPT_PATH}"
      ${withGum ? 'gum_fixture() { printf "%s\\n" "$*"; }; GUM=gum_fixture' : 'GUM=""'}
      show_footer_links
      parse_args --install-method`,
    );
    expect(result.status).toBe(2);
    expect(result.stderr).toBe("");
    const output = stripVTControlCharacters(result.stdout);
    expect(output).toContain("FAQ: https://docs.openclaw.ai/help/faq");
    expect(output).toContain("Missing value for --install-method");
    expect(output.match(/Support: https:\/\/community\.openclaw\.ai\//g)).toHaveLength(2);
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
    expect(result.stdout).toContain("OpenClaw installer (macOS + Linux)");
    expect(result.stderr).not.toContain("Run this installer with /bin/bash");
    expect(readdirSync(tmp)).toEqual([]);
  });

  it("removes a downloaded script temp file when remote execution fails", () => {
    const tmp = tempDirs.make("openclaw-install-remote-cleanup-");
    const tempFile = join(tmp, "remote-script.sh");

    const result = runInstallShell(
      [
        "set -euo pipefail",
        `source ${JSON.stringify(SCRIPT_PATH)}`,
        'mktemp() { : > "$PROBE_PATH"; printf \'%s\\n\' "$PROBE_PATH"; }',
        "download_file() { printf '#!/bin/bash\\nexit 42\\n' > \"$2\"; }",
        'run_remote_bash "https://example.invalid/setup.sh"',
      ].join("\n"),
      { PROBE_PATH: tempFile },
    );

    expect(result.status).toBe(42);
    expect(existsSync(tempFile)).toBe(false);
    expect(script).not.toMatch(/\$\(\s*mktempfile\s*\)/);
  });

  it("rejects malformed managed scripts without rendering their content", () => {
    const tmp = tempDirs.make("openclaw-install-script-validation-");
    writeFileSync(join(tmp, "empty.sh"), "");
    writeFileSync(join(tmp, "html.sh"), "<html><body>unexpected response</body></html>\n");
    writeFileSync(join(tmp, "nul-prefix.sh"), Buffer.from("\0#!/bin/bash\necho unexpected\n"));
    writeFileSync(join(tmp, "valid.sh"), "#!/bin/bash\necho valid\n");

    const result = runSuccessfulInstall(
      [
        "set -euo pipefail",
        `source ${JSON.stringify(SCRIPT_PATH)}`,
        "for fixture in empty.sh html.sh nul-prefix.sh; do",
        '  if validate_downloaded_script "$FIXTURE_DIR/$fixture" "https://example.invalid/$fixture"; then',
        '    printf "unexpectedly accepted: %s\\n" "$fixture"',
        "    exit 91",
        "  fi",
        "done",
        'validate_downloaded_script "$FIXTURE_DIR/valid.sh" "https://example.invalid/valid.sh"',
      ].join("\n"),
      { FIXTURE_DIR: tmp },
    );
    expect(result.stdout + result.stderr).not.toContain("unexpected response");
    expect(result.stdout + result.stderr).not.toContain("echo unexpected");
  });

  it("does not execute a shebang-prefixed partial file after download failure", () => {
    const tmp = tempDirs.make("openclaw-install-partial-download-");
    const marker = join(tmp, "executed");

    const result = runSuccessfulInstall(
      [
        "set -euo pipefail",
        `source ${JSON.stringify(SCRIPT_PATH)}`,
        'download_file() { printf \'#!/bin/bash\\n: > "$EXECUTION_MARKER"\\n\' > "$2"; return 23; }',
        "set +e",
        'run_remote_bash "https://example.invalid/partial.sh"',
        "status=$?",
        "set -e",
        'printf "status=%s\\n" "$status"',
        '[[ "$status" -ne 0 ]]',
      ].join("\n"),
      { EXECUTION_MARKER: marker },
    );
    expect(result.stdout).toContain("status=1");
    expect(existsSync(marker)).toBe(false);
  });

  it("denies redirects for managed script downloads", () => {
    const tmp = tempDirs.make("openclaw-install-managed-download-");

    const result = runSuccessfulInstall(
      `
        set -euo pipefail
        source "${SCRIPT_PATH}"
        curl() { printf 'curl=%s\n' "$*"; }
        wget() { printf 'wget=%s\n' "$*"; }
        DOWNLOADER=curl
        download_file "https://example.invalid/setup.sh" "$DOWNLOAD_DIR/curl-setup.sh" deny
        DOWNLOADER=wget
        download_file "https://example.invalid/setup.sh" "$DOWNLOAD_DIR/wget-setup.sh" deny
        download_file() {
          printf 'managed-mode=%s\n' "\${3:-}"
          printf '#!/bin/bash\n' > "$2"
        }
        download_validated_script "https://example.invalid/setup.sh" "$DOWNLOAD_DIR/managed-setup.sh"
      `,
      { DOWNLOAD_DIR: tmp },
    );
    expect(result.stdout).toContain("curl=-fsSL --max-redirs 0");
    expect(result.stdout).toContain("--connect-timeout 300");
    expect(result.stdout).toContain("wget=-q --max-redirect=0");
    expect(result.stdout).toContain("--timeout=300");
    expect(result.stdout).toContain("managed-mode=deny");
  });

  it.each([
    { budget: 17, redirect: "deny" },
    { budget: 300, redirect: "" },
  ])(
    "bounds curl stalls with budget $budget and redirect mode $redirect",
    ({ budget, redirect }) => {
      const result = runSuccessfulInstall(`${strictInstaller}
      ${budget === 17 ? "UPDATE_NETWORK_TIMEOUT_SECONDS=17" : ""}
      DOWNLOADER=curl
      curl() { printf '%s\\n' "$*"; return 28; }
      set +e
      download_file "https://example.invalid/archive.tgz" "/tmp/archive.tgz" ${redirect}
      printf 'status=%s\\n' "$?"
    `);
      expect(result.stdout).toContain(`--connect-timeout ${budget}`);
      expect(result.stdout).toContain(`--speed-limit 1 --speed-time ${budget}`);
      expect(result.stdout).toContain("--retry 3 --retry-delay 1 --retry-connrefused");
      expect(result.stdout).not.toContain("--max-time");
      expect(result.stdout).toContain("status=28");
      if (redirect === "deny") {
        expect(result.stdout).toContain("--proto =https");
        expect(result.stdout).toContain("--tlsv1.2");
      } else {
        expect(result.stdout).not.toContain("--max-redirs");
      }
    },
  );

  it.each(["apt-get", "dnf", "yum"])(
    "uses the LTS NodeSource stream and rejects an invalid response before %s setup",
    (packageManager) => {
      const tmp = tempDirs.make("openclaw-install-nodesource-validation-");
      const marker = join(tmp, "configured");

      const result = runInstallShell(
        `
          set -euo pipefail
          source "${SCRIPT_PATH}"
          OS=linux
          PACKAGE_MANAGER="$PACKAGE_MANAGER_UNDER_TEST"
          require_sudo() { :; }
          install_build_tools_linux() { return 0; }
          is_root() { return 0; }
          is_opensuse() { return 1; }
          command() {
            if [[ "\${1:-}" == "-v" ]]; then
              case "\${2:-}" in
                pacman|apk) return 1 ;;
                apt-get|dnf|yum) [[ "$PACKAGE_MANAGER" == "$2" ]]; return ;;
              esac
            fi
            builtin command "$@"
          }
          download_file() {
            printf 'download:%s\n' "$1"
            printf '<html>unexpected response</html>\n' > "$2"
          }
          ui_info() { printf 'info:%s\n' "$*"; }
          ui_success() { :; }
          ui_error() { printf 'error:%s\n' "$*"; }
          run_quiet_step() {
            local title="$1"
            shift
            printf 'step:%s|%s\n' "$title" "$*"
            if [[ "$title" == "Downloading NodeSource setup script" ]]; then
              "$@"
              return
            fi
            : > "$EXECUTION_MARKER"
            return 0
          }
          install_node
        `,
        { EXECUTION_MARKER: marker, PACKAGE_MANAGER_UNDER_TEST: packageManager },
      );

      expect(result.status).toBe(1);
      expect(result.stdout).toContain(
        `download:https://${packageManager === "apt-get" ? "deb" : "rpm"}.nodesource.com/setup_24.x`,
      );
      expect(result.stdout).toContain("step:Downloading NodeSource setup script");
      expect(result.stdout).not.toContain("unexpected response");
      expect(existsSync(marker)).toBe(false);
    },
  );

  it.each(["dnf", "yum"])(
    "pins Node.js installation to the configured NodeSource %s repository",
    (packageManager) => {
      for (const rootMode of ["root", "sudo"]) {
        const result = runInstallShell(`
          set -euo pipefail
          source "${SCRIPT_PATH}"
          OS=linux
          PACKAGE_MANAGER=${JSON.stringify(packageManager)}
          ROOT_MODE=${JSON.stringify(rootMode)}
          require_sudo() { :; }
          install_build_tools_linux() { return 0; }
          is_root() { [[ "$ROOT_MODE" == "root" ]]; }
          is_arch_linux() { return 1; }
          is_alpine_linux() { return 1; }
          is_opensuse() { return 1; }
          command() {
            if [[ "\${1:-}" == "-v" ]]; then
              case "\${2:-}" in
                pacman|apk|apt-get) return 1 ;;
                dnf|yum) [[ "$PACKAGE_MANAGER" == "$2" ]]; return ;;
              esac
            fi
            builtin command "$@"
          }
          download_validated_script() { :; }
          ui_info() { :; }
          run_required_step() { printf 'step:%s|%s\\n' "$1" "\${*:2}"; }
          finish_linux_node_install() { :; }
          install_node
        `);

        const sudoPrefix = rootMode === "sudo" ? "sudo " : "";
        expect(result.status, result.stderr || result.stdout).toBe(0);
        expect(result.stdout).toContain(
          `step:Installing Node.js|${sudoPrefix}${packageManager} install -y -q --disablerepo=* --enablerepo=nodesource-nodejs nodejs`,
        );
      }
    },
  );

  it("runs apt-get through noninteractive wrappers", () => {
    expect(script).toContain("apt_get()");
    expect(script).toContain('DEBIAN_FRONTEND="${DEBIAN_FRONTEND:-noninteractive}"');
    expect(script).toContain('NEEDRESTART_MODE="${NEEDRESTART_MODE:-a}"');
    expect(script).toContain("sudo env DEBIAN_FRONTEND=");
    expect(script).toContain("-o Dpkg::Options::=--force-confdef");
    expect(script).toContain("-o Dpkg::Options::=--force-confold");

    const rawAptInstalls = script
      .split("\n")
      .filter((line) => /\b(?:sudo\s+)?apt-get\s+install\b/.test(line));
    expect(rawAptInstalls).toStrictEqual([]);
    expect(script).toMatch(
      /detect_os_or_die\s+if \[\[ "\$OS" == "linux" \]\]; then\s+export DEBIAN_FRONTEND="\$\{DEBIAN_FRONTEND:-noninteractive\}"\s+export NEEDRESTART_MODE="\$\{NEEDRESTART_MODE:-a\}"\s+fi/m,
    );
    expect(script).toContain(
      'run_required_step "Configuring NodeSource repository" sudo -E bash "$tmp"',
    );
  });

  it.each([
    ["--bogus", "Unknown option: --bogus"],
    ["--version --no-onboard", "Missing value for --version"],
  ])("rejects invalid installer arguments: %s", (args, message) => {
    const result = runInstallShell(`${strictInstaller}
      parse_args ${args}
    `);
    expect(result.status).toBe(2);
    expect(result.stdout + result.stderr).toContain(message);
  });

  it("stops before pnpm when the selected checkout refuses its source build", () => {
    const result = runInstallShell(`
      set -eu
      source "${SCRIPT_PATH}"
      repo="$HOME/repo"
      git init -q "$repo"
      mkdir -p "$repo/scripts/lib"
      printf 'process.exitCode = 19;\\n' > "$repo/scripts/lib/tsdown-memory-admission.mts"
      git -C "$repo" add scripts
      git -C "$repo" -c user.name=Fixture -c user.email=fixture@example.invalid commit -qm fixture
      resolve_git_openclaw_ref() { git -C "$repo" rev-parse HEAD; }
      ensure_node() { :; }
      ensure_pnpm() { echo "unexpected pnpm setup"; return 93; }
      install_openclaw_from_git "$repo"
    `);
    expect(result.status, result.stderr || result.stdout).toBe(19);
    expect(result.stdout).not.toContain("unexpected pnpm setup");
  });

  it("writes git install wrappers with the resolved Node runtime", () => {
    const result = runInstallShell(`${strictInstaller}
      tmp="$(mktemp -d)"
      repo="$tmp/repo"
      node_dir="node-bin"
      cd "$tmp"
      git init -q "$repo"
      mkdir -p "$repo/dist" "$node_dir"
      repo="$(cd "$repo" && pwd -P)"
      printf 'process.stdout.write("fixture-version\\n");\n' > "$repo/dist/entry.js"
      git -C "$repo" add -f dist/entry.js
      git -C "$repo" -c user.name=Fixture -c user.email=fixture@example.invalid commit -qm fixture
      cat > "$node_dir/node" <<'NODE'
#!/usr/bin/env bash
printf 'fake-node:%s\\n' "$*"
NODE
      chmod +x "$node_dir/node"
      PATH="$node_dir:/usr/bin:/bin"
      export PATH
      OS=macos
      check_git() { return 0; }
      ensure_pnpm() { :; }
      ensure_node() { :; }
      resolve_git_openclaw_ref() { printf 'main\\n'; }
      checkout_git_openclaw_ref() {
        [[ "$1" == "$repo" && "$2" == "main" ]] || return 1
        GIT_REF_KIND=moving
      }
      run_pnpm() { :; }
      ensure_user_local_bin_on_path() {
        mkdir -p "$HOME/.local/bin"
        export PATH="$HOME/.local/bin:$PATH"
      }
      ui_info() { :; }
      ui_success() { :; }
      ui_error() { printf 'error:%s\\n' "$*"; }

      install_openclaw_from_git "$repo"
      wrapper="$HOME/.local/bin/openclaw"
      grep -F "$tmp/$node_dir/node" "$wrapper"
      cd /
      PATH="/usr/bin:/bin" "$wrapper" --version
    `);

    expect(result.status, JSON.stringify(result)).toBe(0);
    expect(result.stdout).toContain("exec ");
    expect(result.stdout).toContain("/node-bin/node");
    expect(result.stdout).toContain("fake-node:");
    expect(result.stdout).toContain("/repo/dist/entry.js --version");
  });

  it.each([
    "valid",
    "missing-head",
    "broken-gitfile",
    "subdirectory",
    "main",
    "main-no-update",
    "latest",
    "named-branch",
  ])("preserves linked checkout boundaries: %s", (scenario) => {
    runSuccessfulInstall(createInstallGitWorktreeFixtureScript(SCRIPT_PATH, scenario), {
      FIXTURE_NODE: nodeExecutable,
    });
  });

  it("rejects a git checkout without a commit without modifying it", () => {
    runSuccessfulInstall(`${strictInstaller}
      tmp="$(mktemp -d)"
      parent="$tmp/parent"
      repo="$parent/repo"
      git -C "$tmp" init -q parent
      git -C "$parent" config user.email test@example.invalid
      git -C "$parent" config user.name test
      touch "$parent/seed"
      git -C "$parent" add seed
      git -C "$parent" commit -qm seed
      mkdir -p "$repo"
      git -C "$repo" init -q
      printf 'ref: refs/heads/main\\n' > "$repo/.git/HEAD"
      mkdir -p "$repo/.git/refs/heads"
      printf '1111111111111111111111111111111111111111\\n' > "$repo/.git/refs/heads/main"
      printf 'keep\\n' > "$repo/local.txt"
      ui_info() { :; }
      ui_error() { :; }

      set +e
      validate_git_checkout "$repo"
      status="$?"
      set -e
      [[ "$status" -eq 1 ]]
      [[ -f "$repo/local.txt" ]]
      [[ -d "$repo/.git" ]]
    `);
  });

  it("publishes fresh Git clones only after success and cleans failed staging directories", () => {
    runSuccessfulInstall(
      createInstallGitCloneFixtureScript(
        SCRIPT_PATH,
        `
      root="$HOME/transactional-clone"
      mkdir -p "$root"
      run_quiet_step() {
        shift
        "$@"
      }
      ui_error() { :; }
      ui_info() { :; }
      `,
        "--filter=blob:none",
      ) +
        `
      set +e
      clone_git_checkout_transactionally https://example.invalid/openclaw.git "$CONCURRENT_REPO"
      concurrent_status="$?"
      set -e
      [[ "$concurrent_status" -eq 1 ]]
      [[ "$(cat "$CONCURRENT_REPO/user.marker")" == "keep" ]]
      [[ ! -e "$CONCURRENT_REPO/checkout.marker" ]]

      cleanup_tmpfiles
      [[ -z "$(find "$root" -maxdepth 1 -name '.openclaw-clone.*' -print -quit)" ]]
    `,
    );
  });

  it("publishes Git clones before Node is provisioned (#195366)", () => {
    runSuccessfulInstall(`${strictInstaller}
      run_quiet_step() { shift; "$@"; }
      ui_error() { :; }
      ui_info() { :; }
      node() { echo "node ran before ensure_node" >&2; return 127; }
      git() {
        local target="\${*: -1}"
        mkdir -p "$target/.git" "$target/src"
        printf 'complete\\n' > "$target/checkout.marker"
      }
      fresh="$HOME/no-node/fresh"
      clone_git_checkout_transactionally https://example.invalid/openclaw.git "$fresh" --filter=blob:none
      [[ -f "$fresh/checkout.marker" && -d "$fresh/.git" && -d "$fresh/src" ]]
      empty="$HOME/no-node/empty"
      mkdir -p "$empty"
      clone_git_checkout_transactionally https://example.invalid/openclaw.git "$empty"
      [[ -f "$empty/checkout.marker" && -d "$empty/.git" && -d "$empty/src" ]]
      [[ -z "$(find "$HOME/no-node" "$empty" -maxdepth 1 -name '.openclaw-clone.*' -print -quit)" ]]
    `);
  });

  it("keeps the full Git install on the canonical checkout after an alias is retargeted", () => {
    runSuccessfulInstall(`${strictInstaller}
      root="$HOME/retargeted-alias"
      target="$root/target"
      replacement="$root/replacement"
      alias_path="$root/alias"
      mkdir -p "$target" "$replacement"
      target="$(cd "$target" && pwd -P)"
      replacement="$(cd "$replacement" && pwd -P)"
      ln -s "$target" "$alias_path"
      npm() { [[ "$1" == view ]] || return 1; printf '>=24.16.0 <25 || >=26.1.0\\n'; }
      check_git() { return 0; }
      resolve_git_openclaw_ref() { printf 'main\\n'; }
      checkout_git_openclaw_ref() {
        [[ "$1" == "$target" && "$2" == "main" ]] || return 1
        GIT_REF_KIND=moving
      }
      ensure_pnpm() { [[ "$1" == "$target" ]]; }
      run_pnpm() {
        [[ "$1" == "-C" && "$2" == "$target" ]] || return 1
        if [[ "\${3:-}" == "install" ]]; then
          [[ " $* " == *" --no-frozen-lockfile "* ]] || return 1
        fi
        if [[ "\${3:-}" == "build" ]]; then
          mkdir -p "$target/dist"
          printf '%s\n' 'process.stdout.write("fixture-version\\n");' > "$target/dist/entry.js"
        fi
      }
      run_quiet_step() {
        shift
        "$@"
      }
      ensure_user_local_bin_on_path() { mkdir -p "$HOME/.local/bin"; }
      ui_info() { :; }
      ui_success() { :; }
      ui_error() { printf 'error:%s\\n' "$*"; }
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
      grep -F "$target/dist/entry.js" "$HOME/.local/bin/openclaw"
      [[ -z "$(ls -A "$replacement")" ]]
      [[ -z "$(find "$target" -maxdepth 1 -name '.openclaw-clone.*' -print -quit)" ]]
    `);
  });

  it("accepts GNU and musl Linux shells in OS detection", () => {
    expect(script).toContain('[[ "$OSTYPE" == "linux"* ]]');
    expect(script).not.toContain('[[ "$OSTYPE" == "linux-gnu"* ]]');
  });

  it("propagates package manager failure out of install_build_tools_linux", () => {
    for (const packageManager of ["apt-get", "dnf", "yum", "apk", "pacman"]) {
      const result = runInstallShell(`
        set -uo pipefail
        source "${SCRIPT_PATH}"
        PATH=""
        require_sudo() { :; }
        is_root() { return 0; }
        is_arch_linux() { [[ "${packageManager}" == "pacman" ]]; }
        is_alpine_linux() { [[ "${packageManager}" == "apk" ]]; }
        ui_warn() { printf 'warn:%s\\n' "$*"; }
        ${packageManager}() { :; }
        run_quiet_step() { return 1; }
        if install_build_tools_linux; then
          printf 'result:success\\n'
        else
          printf 'result:failure\\n'
        fi
      `);

      expect(result.stdout, packageManager).toContain("result:failure");
      expect(result.stdout, packageManager).not.toContain("result:success");
    }
  });

  it.each([
    ["missing", "sudo is required for system installs on Linux"],
    ["denied", "Could not get administrator privileges with sudo"],
  ])("explains the NodeSource privilege failure when sudo is %s", (mode, error) => {
    const denied = mode === "denied";
    const result = runInstallShell(`${strictInstaller}
      PATH="$HOME"
      OS=linux
      is_root() { return 1; }
      exec 3>&1
      ${denied ? `sudo() { printf 'sudo:%s\\n' "$*" >&3; return 1; }` : ""}
      apt-get() { printf 'apt-get:%s\\n' "$*"; return 1; }
      mktemp() { printf '%s\\n' "$HOME/nodesource-setup"; }
      download_validated_script() { printf 'download:%s\\n' "$1"; return 1; }
      run_quiet_step() { shift; "$@"; }
      install_node || exit $?
    `);
    const output = result.stdout + result.stderr;

    expect(result.status, output).toBe(1);
    expect(output).toContain(error);
    expect(output).toContain(
      "    curl -fsSL --proto '=https' --tlsv1.2 https://openclaw.ai/install-cli.sh | bash\n",
    );
    expect(output).toContain(
      "If Git is already installed, you can install without administrator access:",
    );
    expect(output).toContain("Without Git, ask an administrator to install it first.");
    expect(output).not.toMatch(/Installing Linux build tools|apt-get:|NodeSource|download:/);
    expect(result.stdout.split("\n").filter((line) => line.startsWith("sudo:"))).toEqual(
      denied ? ["sudo:-n true", "sudo:-v"] : [],
    );
  });

  it.each(["root", "sudo", "without sudo"])("handles the Alpine apk path (%s)", (mode) => {
    const root = mode === "root";
    const result = runInstallShell(`${strictInstaller}
      ${mode === "without sudo" ? 'PATH="$HOME"' : ""}
      OS=linux
      ${mode === "sudo" ? 'sudo() { [[ "$*" == "-n true" ]]; }' : ""}
      install_build_tools_linux() { return 0; }
      is_root() { return ${root ? 0 : 1}; }
      is_alpine_linux() { return 0; }
      is_opensuse() { return 1; }
      ui_info() { printf 'info:%s\\n' "$*"; }
      ui_success() { printf 'success:%s\\n' "$*"; }
      run_quiet_step() { printf 'step:%s|%s\\n' "$1" "\${*:2}"; }
      apk() { :; }
      node_binary_is_supported() { return 0; }
      finish_linux_node_install() { printf 'finish-linux-node\\n'; }
      install_node || exit $?
    `);
    const output = result.stdout + result.stderr;
    if (mode === "without sudo") {
      expect(result.status, output).toBe(1);
      expect(output).toContain("sudo is required for system installs on Linux");
      expect(output).not.toContain("install-cli.sh");
      return;
    }

    expect(result.status, output).toBe(0);
    expect(result.stdout).toContain("info:Installing Node.js via apk (Alpine Linux detected)");
    expect(result.stdout).toContain(
      `step:Installing Node.js|${root ? "" : "sudo "}apk add --no-cache nodejs npm`,
    );
    expect(result.stdout).toContain("finish-linux-node");
    expect(result.stdout).not.toContain("Installing Node.js via NodeSource");
  });

  it("uses managed Node and native Git on openSUSE with zypper", () => {
    const result = runSuccessfulInstall(`${strictInstaller}
      PATH="$HOME"
      OS=linux
      is_root() { return 1; }
      require_sudo() { :; }
      is_opensuse() { return 0; }
      zypper() { :; }
      install_node_with_user_prefix() { echo managed-node; }
      run_quiet_step() { echo "\${*:2}"; }
      install_node
      install_build_tools_linux
      install_git
    `);
    expect(result.stdout).toContain("managed-node");
    expect(result.stdout).toContain(
      "sudo zypper --non-interactive install --no-recommends git-core",
    );
    expect(result.stdout).toContain(
      "sudo zypper --non-interactive install --no-recommends gcc-c++ make cmake python3",
    );
    expect(result.stdout).not.toContain("NodeSource");
  });

  it("ignores unrelated pacman and zypper commands on Debian", () => {
    const result = runSuccessfulInstall(`${strictInstaller}
      OS=linux
      require_sudo() { :; }
      install_build_tools_linux() { return 0; }
      is_root() { return 0; }
      is_arch_linux() { return 1; }
      is_alpine_linux() { return 1; }
      is_opensuse() { return 1; }
      zypper() { return 99; }
      pacman() { printf 'pacman:%s\\n' "$*"; }
      apt-get() { :; }
      download_validated_script() { :; }
      ui_info() { printf 'info:%s\\n' "$*"; }
      ui_success() { :; }
      run_required_step() { printf 'step:%s|%s\\n' "$1" "\${*:2}"; }
      finish_linux_node_install() { printf 'finish-linux-node\\n'; }
      install_node
    `);
    expect(result.stdout).toContain("info:Installing Node.js via NodeSource");
    expect(result.stdout).toContain("step:Installing Node.js|apt_get_install nodejs");
    expect(result.stdout).toContain("finish-linux-node");
    expect(result.stdout).not.toContain("pacman:");
  });

  it.each(["root", "sudo denied"])("uses pacman for Node.js on Arch Linux (%s)", (mode) => {
    const root = mode === "root";
    const result = runSuccessfulInstall(`${strictInstaller}
      PATH="$HOME"
      OS=linux
      install_build_tools_linux() { return 0; }
      is_root() { return ${root ? 0 : 1}; }
      is_arch_linux() { return 0; }
      sudo() { [[ "$1" == pacman ]] && "$@"; }
      pacman() { printf 'pacman:%s\\n' "$*"; }
      ui_info() { printf 'info:%s\\n' "$*"; }
      ui_success() { :; }
      run_quiet_step() {
        printf 'step:%s|%s\\n' "$1" "\${*:2}"
        shift
        "$@"
      }
      finish_linux_node_install() { printf 'finish-linux-node\\n'; }
      install_node || exit $?
    `);
    expect(result.stdout).toContain(
      "info:Installing Node.js via pacman (Arch-based distribution detected)",
    );
    expect(result.stdout).toContain(
      `step:Installing Node.js|${root ? "" : "sudo "}pacman -Sy --noconfirm nodejs npm`,
    );
    expect(result.stdout).toContain("pacman:-Sy --noconfirm nodejs npm");
    expect(result.stdout).toContain("finish-linux-node");
    expect(result.stdout).not.toContain("Installing Node.js via NodeSource");
  });

  it.each(["v24.22.1", "v21.7.3"])("handles Alpine nodejs-current %s", (version) => {
    const result = runInstallShell(`${strictInstaller}
      OS=linux
      NODE_FAKE_VERSION=v20.15.1
      require_sudo() { :; }
      install_build_tools_linux() { return 0; }
      is_root() { return 0; }
      is_alpine_linux() { return 0; }
      is_opensuse() { return 1; }
      ui_info() { printf 'info:%s\\n' "$*"; }
      ui_success() { printf 'success:%s\\n' "$*"; }
      ui_warn() { printf 'warn:%s\\n' "$*"; }
      run_quiet_step() {
        printf 'step:%s|%s\\n' "$1" "\${*:2}"
        "\${@:2}"
      }
      apk() {
        printf 'apk:%s\\n' "$*"
        if [[ "$*" == *"nodejs-current"* ]]; then
          NODE_FAKE_VERSION=${version}
        fi
      }
      node() {
        if [[ "\${1:-}" == "-v" ]]; then
          printf '%s\\n' "$NODE_FAKE_VERSION"
        fi
      }
      promote_supported_node_binary() { :; }
      if [[ "${version}" == v24.22.1 ]]; then
        finish_linux_node_install() { printf 'finish-linux-node\\n'; }
      else
        ui_error() { printf 'error:%s\\n' "$*"; }
      fi
      install_node
    `);

    expect(result.status).toBe(version === "v24.22.1" ? 0 : 1);
    expect(result.stdout).toContain("step:Installing Node.js|apk add --no-cache nodejs npm");
    expect(result.stdout).toContain("warn:Alpine nodejs package installed v20.15.1");
    expect(result.stdout).toContain(
      "step:Installing nodejs-current|apk add --no-cache nodejs-current npm",
    );
    if (version === "v24.22.1") {
      expect(result.stdout).toContain("finish-linux-node");
    } else {
      expect(result.stdout).toContain(
        "error:Alpine apk repositories did not provide Node.js with WAL-reset-safe SQLite",
      );
      expect(result.stdout).toContain(
        "Use an official node:26.15.1-alpine container or a glibc-based host",
      );
    }
  });

  it("preserves RPM-owned Node packages when SQLite is unsafe and sudo is denied", () => {
    const result = runSuccessfulInstall(`${strictInstaller}
      PATH="$HOME"
      OS=linux
      is_root() { return 1; }
      sudo() { return 1; }
      install_build_tools_linux() { return 0; }
      dnf() { printf 'unexpected-dnf:%s\n' "$*"; return 99; }
      node() {
        if [[ "\${1:-}" == "-v" ]]; then printf 'v24.22.1\n'; return 0; fi
        if [[ "\${1:-}" == "-e" ]]; then return 1; fi
        return 1
      }
      ui_info() { printf 'info:%s\n' "$*"; }
      ui_success() { printf 'success:%s\n' "$*"; }
      install_node_with_user_prefix() { printf 'prefix-runtime\n'; }
      install_node || exit $?
    `);
    expect(result.stdout).toContain("prefix-runtime");
    expect(result.stdout).not.toContain("unexpected-dnf:");
    expect(result.stdout).not.toContain("Installing Node.js via NodeSource");
  });

  it("activates and persists the managed Node runtime installed by install-cli.sh", () => {
    const tmp = tempDirs.make("openclaw-install-rpm-node-prefix-");
    const home = join(tmp, "home");
    const cliInstaller = join(tmp, "install-cli.sh");
    mkdirSync(home, { recursive: true });
    writeFileSync(
      cliInstaller,
      [
        "#!/usr/bin/env bash",
        'PREFIX="${OPENCLAW_PREFIX:?}"',
        "node_dir() { printf '%s/tools/node-v24.22.1\\n' \"$PREFIX\"; }",
        "os_detect() { printf 'linux\\n'; }",
        "arch_detect() { printf 'x64\\n'; }",
        "install_node() {",
        '  local dir="$PREFIX/tools/node-v24.22.1"',
        '  local bin="$dir/bin"',
        '  mkdir -p "$bin"',
        "  cat > \"$bin/node\" <<'EOF'",
        "#!/usr/bin/env bash",
        "if [[ \"${1:-}\" == '-v' ]]; then printf 'v24.22.1\\n'; exit 0; fi",
        "if [[ \"${1:-}\" == '-e' ]]; then exit 0; fi",
        "exit 1",
        "EOF",
        '  chmod +x "$bin/node"',
        '  ln -sfn "$dir" "$PREFIX/tools/node"',
        "}",
        "",
      ].join("\n"),
    );

    const result = runSuccessfulInstall(
      `
        set -euo pipefail
        source "${SCRIPT_PATH}"
        HOME=${JSON.stringify(home)}
        SHELL=/bin/bash
        OS=linux
        PATH=/usr/bin:/bin
        export HOME SHELL OS PATH
        download_validated_script() { cp ${JSON.stringify(cliInstaller)} "$2"; }
        run_required_step() { shift; "$@"; }
        ui_info() { printf 'info:%s\n' "$*"; }
        ui_success() { printf 'success:%s\n' "$*"; }
        print_active_node_paths() { :; }
        install_node_with_user_prefix
        printf 'node=%s\n' "$(command -v node)"
        printf 'profile=%s\n' "$(sed -n '1p' "$HOME/.bashrc")"
        resolved_bin="$(cd "$HOME/.openclaw/tools/node/bin" && pwd -P)"
        warn_shell_path_missing_dir "$resolved_bin" "npm global bin dir"
      `,
      { TERM: "dumb" },
    );
    expect(result.stdout).toContain(`node=${home}/.openclaw/tools/node/bin/node`);
    expect(result.stdout).toContain('profile=export PATH="$HOME/.openclaw/tools/node/bin:$PATH"');
    expect(result.stdout).toContain("PATH missing npm global bin dir");
    expect(result.stdout).not.toContain("PATH updated in");
    expect(result.stdout).toContain(`export PATH='${home}/.openclaw/tools/node/bin':"$PATH"`);
  });

  it.each([
    { stage: "Configuring NodeSource repository", code: 64 },
    { stage: "Installing Node.js", code: 65 },
  ])("stops when $stage fails", ({ stage, code }) => {
    const result = runInstallShell(`${strictInstaller}
      OS=linux
      require_sudo() { :; }
      install_build_tools_linux() { return 0; }
      is_root() { return 0; }
      is_alpine_linux() { return 1; }
      is_opensuse() { return 1; }
      apt-get() { :; }
      download_validated_script() { return 0; }
      ui_info() { printf 'info:%s\\n' "$*"; }
      ui_success() { printf 'success:%s\\n' "$*"; }
      ui_error() { printf 'error:%s\\n' "$*"; }
      run_quiet_step() {
        printf 'step:%s|%s\\n' "$1" "\${*:2}"
        if [[ "$1" == "${stage}" ]]; then
          return ${code}
        fi
        return 0
      }
      node() {
        if [[ "\${1:-}" == "-v" ]]; then
          printf 'v24.0.0\\n'
        fi
      }
      promote_supported_node_binary() { :; }
      if install_node; then
        echo "install_node returned success"
      fi
    `);

    expect(result.status).toBe(1);
    expect(result.stdout).toContain("step:Configuring NodeSource repository|bash");
    if (stage === "Installing Node.js") {
      expect(result.stdout).toContain("step:Installing Node.js|apt_get_install nodejs");
    } else {
      expect(result.stdout).not.toContain("step:Installing Node.js|apt_get_install nodejs");
    }
    expect(result.stdout).not.toContain("success:Node.js v24.0.0 installed");
    expect(result.stdout).not.toContain("install_node returned success");
  });

  it.each(["alpine", "apt", "none"] as const)("handles Git package selection for %s", (manager) => {
    const tmp = tempDirs.make("openclaw-install-git-native-");
    const bin = join(tmp, "bin");
    const apkLog = join(tmp, "apk-args.txt");
    mkdirSync(bin, { recursive: true });
    const fakeApk = join(bin, "apk");
    const fakeApt = join(bin, "apt-get");
    writeFileSync(apkLog, "");
    if (manager !== "none") {
      writeFileSync(
        fakeApk,
        [
          "#!/usr/bin/env bash",
          "set -euo pipefail",
          `printf '%s\\n' "$*" >> ${JSON.stringify(apkLog)}`,
          "",
        ].join("\n"),
      );
      chmodSync(fakeApk, 0o755);
    }
    if (manager === "apt") {
      writeFileSync(fakeApt, "#!/usr/bin/env bash\nexit 0\n");
      chmodSync(fakeApt, 0o755);
    }

    const result = runInstallShell(`${strictInstaller}
      PATH=${JSON.stringify(manager === "none" ? bin : `${bin}:/bin`)}
      OS=linux
      require_sudo() { :; }
      is_root() { return 0; }
      is_alpine_linux() { return ${manager === "alpine" ? 0 : 1}; }
      if [[ ${manager === "apt"} == true ]]; then
        apt_get_update() { printf 'apt-update\\n'; }
        apt_get_install() { printf 'apt-install:%s\\n' "$*"; }
      fi
      ui_success() { printf 'success:%s\\n' "$*"; }
      ui_error() { printf 'error:%s\\n' "$*"; }
      run_quiet_step() {
        printf 'step:%s|%s\\n' "$1" "\${*:2}"
        "\${@:2}"
      }
      install_git
    `);
    expect(result.status, result.stdout + result.stderr).toBe(manager === "none" ? 1 : 0);
    if (manager === "alpine") {
      expect(result.stdout).toContain("step:Installing Git|apk add --no-cache git");
      expect(result.stdout).toContain("success:Git installed");
      expect(readFileSync(apkLog, "utf8").trim()).toBe("add --no-cache git");
    } else if (manager === "apt") {
      expect(result.stdout).toContain("step:Updating package index|apt_get_update");
      expect(result.stdout).toContain("apt-update");
      expect(result.stdout).toContain("step:Installing Git|apt_get_install git");
      expect(result.stdout).toContain("apt-install:git");
      expect(readFileSync(apkLog, "utf8")).toBe("");
    } else {
      expect(result.stdout).toContain("error:Could not detect package manager for Git");
      expect(result.stdout).toContain(
        "Install git with your system package manager, then rerun the installer.",
      );
    }
  });

  it.each([
    { expected: false, version: "11.15.0" },
    { expected: true, version: "11.16.0" },
  ])("applies canonical npm lifecycle policy for npm $version", ({ expected, version }) => {
    const tmp = tempDirs.make("openclaw-install-lifecycle-");
    const npm = join(tmp, "npm");
    const args = join(tmp, "args");
    const npmRoot = join(tmp, "lib", "node_modules");
    const packageDir = join(npmRoot, "openclaw");
    writeNpmLifecycleFixture(npm);
    runSuccessfulInstall(
      [
        "set -euo pipefail",
        `source ${JSON.stringify(SCRIPT_PATH)}`,
        `npm_command_path() { printf '%s\\n' ${JSON.stringify(npm)}; }`,
        `run_verified_npm_global_install openclaw@latest ${JSON.stringify(join(tmp, "log"))}`,
      ].join("\n"),
      {
        NPM_FAKE_ARGS: args,
        NPM_FAKE_PACKAGE_DIR: packageDir,
        NPM_FAKE_ROOT: npmRoot,
        NPM_FAKE_VERSION: version,
      },
    );
    expect(readFileSync(args, "utf8").includes("--allow-scripts=openclaw")).toBe(expected);
    const tool = runInstallShell(
      [
        `source ${JSON.stringify(SCRIPT_PATH)}`,
        `npm_lifecycle_allow_arg ${JSON.stringify(npm)} pnpm@12.0.0 "$PWD" pnpm@12.0.0`,
      ].join("\n"),
      { NPM_FAKE_VERSION: version },
    );
    expect(tool.status).toBe(0);
    expect(tool.stdout).toBe(expected ? "--allow-scripts=pnpm@12.0.0" : "");
  });

  it.runIf(process.platform === "darwin")(
    "keeps the old npm package intact until the replacement finishes installing",
    () => {
      const result = runInstallShell(`
      source "${SCRIPT_PATH}"
      OS=macos
      export npm_config_offline=true npm_config_cache="$HOME/cache" npm_config_prefix="$HOME/prefix"
      export LIVE="$npm_config_prefix/lib/node_modules/openclaw"
      mkdir -p "$LIVE" "$HOME/package/dist" "$npm_config_prefix/bin" "$HOME/shims"
      ln -s "$(node -p 'process.execPath')" "$HOME/selected-node"
      printf '#!/bin/sh\\nexec "$HOME/selected-node" "$@"\\n' > "$HOME/shims/node"
      chmod +x "$HOME/shims/node"; export PATH="$HOME/shims:$PATH"
      foreign="../other/lib/node_modules/openclaw/openclaw.mjs"
      ln -s "$foreign" "$npm_config_prefix/bin/openclaw"
      echo '{"buildId":"candidate-build"}' > "$HOME/package/dist/build-info.json"
      echo '{"name":"openclaw","version":"1.0.0"}' > "$LIVE/package.json"
      touch "$LIVE/previous-release" "$HOME/gateway-running"
      cat > "$LIVE/openclaw.mjs" <<'CLI'
#!/usr/bin/env node
import fs from "node:fs";
const loaded = fs.existsSync(process.env.HOME + "/gateway-running");
console.log(JSON.stringify({ service: { loaded, runtime: { status: loaded ? "running" : "stopped" }, layout: { packageRootReal: fs.realpathSync(process.env.LIVE) } } }));
CLI
      chmod +x "$LIVE/openclaw.mjs"
      cat > "$HOME/package/package.json" <<'JSON'
{"name":"openclaw","version":"2.0.0","bin":{"openclaw":"openclaw.mjs"},"scripts":{"postinstall":"node check.cjs"}}
JSON
      echo 'require("node:fs").accessSync(process.env.LIVE + "/previous-release")' > "$HOME/package/check.cjs"
      cat > "$HOME/package/openclaw.mjs" <<'CLI'
#!/bin/sh
case "$1" in
  --version) echo 2.0.0 ;;
  --help) exec node "$(dirname "$0")/dist/entry.js" --help ;;
  gateway) printf '{"rpc":{"ok":true,"server":{"version":"display-override","buildId":"%s"}}}' "$SERVING_BUILD" ;;
esac
CLI
      chmod +x "$HOME/package/openclaw.mjs"
      cd "$HOME" && tar -czf broken.tgz package
      if run_verified_npm_global_install "$HOME/broken.tgz" "$HOME/broken.log"; then exit 1; fi
      [[ -f "$LIVE/previous-release" ]] || exit 1
      echo 'require("node:fs").unlinkSync(process.env.HOME + "/gateway-running")' >> package/check.cjs
      echo 'process.stdout.write("CLI help")' > package/dist/entry.js
      tar -czf candidate.tgz package
      OPENCLAW_VERSION=candidate.tgz
      install_openclaw || exit 1
      OPENCLAW_BIN="$npm_config_prefix/bin/openclaw"
      "$OPENCLAW_BIN" --version
      export SERVING_BUILD=previous-build
      verify_installation false || exit 1
      if verify_installation true; then exit 1; fi
      SERVING_BUILD=candidate-build verify_installation true || exit 1
      commit_openclaw_bin_backup
      [[ "$(readlink "$npm_config_prefix"/bin/openclaw.openclaw-backup.*)" == "$foreign" ]] || exit 1
      rm "$OPENCLAW_BIN"
      printf '#!/bin/sh\\nexec "%s" --verbose "$@"\\n' "$LIVE/openclaw.mjs" > "$OPENCLAW_BIN"
      cp "$OPENCLAW_BIN" "$HOME/wrapper"
      ensure_openclaw_bin_link "$LIVE/openclaw.mjs" && restore_openclaw_bin_backup &&
        cmp "$OPENCLAW_BIN" "$HOME/wrapper"
    `);
      expect(result.status, result.stderr + result.stdout).toBe(0);
      expect(result.stdout).toMatch(/^2\.0\.0$/m);
      expect(result.stdout + result.stderr).toContain(
        "Could not verify that the Gateway is running the installed OpenClaw release",
      );
    },
  );

  it.each(["node", "bun"])("preserves strict %s Gateway probe diagnostics", (runtime) => {
    const result = runInstallShell(
      `
      source "${SCRIPT_PATH}"
      VERIFY_INSTALL=1; OPENCLAW_BIN=claw
      claw() {
        if [[ "$1" == --version ]]; then echo 1.0.0; return; fi
        echo 'status subprocess warning' >&2
        if [[ "$INSTALL_RUNTIME" == bun ]]; then
          echo '{"ok":false,"error":{"type":"cli_error","message":"Gateway status failed: configuration is unreadable"}}'
          return 1
        fi
        echo '{"rpc":{"ok":true,"server":{"buildId":"installed"}}}'
      }
      NPM_GATEWAY_RELEASE='{"buildId":"installed"}' verify_installation true resume
    `,
      { OPENCLAW_RUNTIME: runtime, OPENCLAW_BUN_PATH: process.execPath },
    );
    if (runtime === "bun") {
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("Gateway status failed: configuration is unreadable");
    } else {
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).not.toContain("status subprocess warning");
    }
  });

  it("requires a legacy Gateway listener to belong to the replacement service", () => {
    const root = tempDirs.make("openclaw-legacy-listener-");
    const { dev, ino } = statSync(root, { bigint: true });
    const status = (ppid: number) =>
      JSON.stringify({
        rpc: { ok: true, url: "ws://127.0.0.1:18789" },
        service: {
          loaded: true,
          targetRole: "target",
          runtime: { status: "running", pid: 202 },
          layout: { packageRootReal: root },
        },
        port: {
          port: 18789,
          listeners: [
            { pid: 303, ppid, address: "127.0.0.1:18789" },
            { pid: 404, ppid: 1, address: "192.0.2.7:18789" },
          ],
        },
      });
    const result = runInstallShell(
      `
      source "${SCRIPT_PATH}"
      VERIFY_INSTALL=1; OPENCLAW_BIN=claw; NPM_GATEWAY_RELEASE="$EXPECTED"
      claw() { if [[ "$1" == --version ]]; then echo 2.0.0; else echo "$ANSWER"; fi; }
      if ANSWER="$FOREIGN" verify_installation true; then exit 9; fi
      ANSWER="$MANAGED" verify_installation true
    `,
      {
        EXPECTED: JSON.stringify({ directory: `${dev}:${ino}`, pid: 100, listeners: [101] }),
        FOREIGN: status(1),
        MANAGED: status(202),
      },
    );
    expect(result.status, result.stderr + result.stdout).toBe(0);
  });

  it.runIf(process.platform === "darwin")(
    "publishes a complete directory without swap support and restores it on a failed rename",
    () => {
      runSuccessfulInstall(`
      source "${SCRIPT_PATH}"
      function /usr/bin/osascript {
        if [[ "$4" == *NSURLVolumeSupportsSwapRenamingKey* ]]; then echo unsupported
        else command /usr/bin/osascript "$@"; fi
      }
      mkdir -p "$HOME/live" "$HOME/staged"
      touch "$HOME/staged/new-release"
      publish_macos_npm_package "$HOME/staged" "$HOME/live" || exit 1
      if publish_macos_npm_package "$HOME/missing" "$HOME/live"; then exit 1; fi
      [[ -f "$HOME/live/new-release" ]]
    `);
    },
  );

  it("fails before npm mutation on invalid versions and rejects a remaining guard", () => {
    const tmp = tempDirs.make("openclaw-install-lifecycle-fail-");
    const npm = join(tmp, "npm");
    const args = join(tmp, "args");
    const npmRoot = join(tmp, "lib", "node_modules");
    writeNpmLifecycleFixture(npm);
    const run = (version: string, keepGuard: string, versionStatus = "0") =>
      runInstallShell(
        [
          `source ${JSON.stringify(SCRIPT_PATH)}`,
          `npm_command_path() { printf '%s\\n' ${JSON.stringify(npm)}; }`,
          `run_verified_npm_global_install openclaw@latest ${JSON.stringify(join(tmp, "log"))}`,
        ].join("\n"),
        {
          NPM_FAKE_ARGS: args,
          NPM_FAKE_KEEP_GUARD: keepGuard,
          NPM_FAKE_PACKAGE_DIR: join(npmRoot, "openclaw"),
          NPM_FAKE_ROOT: npmRoot,
          NPM_FAKE_VERSION: version,
          NPM_FAKE_VERSION_STATUS: versionStatus,
        },
      );
    expect(run("invalid", "0").status).not.toBe(0);
    expect(run("npm 12.0.0 warning", "0").status).not.toBe(0);
    const unreadableVersion = run("", "0", "23");
    expect(unreadableVersion.status).toBe(1);
    expect(unreadableVersion.stdout).toBe("");
    expect(unreadableVersion.stderr).toBe(
      `Unable to determine npm version from ${npm}; no package changes were made.\nSupport: https://community.openclaw.ai/\n`,
    );
    expect(existsSync(args)).toBe(false);
    expect(run("12.0.0", "1").status).not.toBe(0);
  });

  defineInstallerNpmArchiveIdentityContract(installerContract);

  it.each([
    { version: "11.16.0", advisory: true },
    { version: "12.0.0", advisory: false },
  ])(
    "handles comma tarball identity under npm $version before mutation",
    ({ version, advisory }) => {
      const tmp = tempDirs.make("openclaw-install-archive-comma,");
      const npm = join(tmp, "npm");
      const args = join(tmp, "args");
      writeNpmLifecycleFixture(npm);
      const result = runInstallShell(
        [
          `source ${JSON.stringify(SCRIPT_PATH)}`,
          `npm_command_path() { printf '%s\\n' ${JSON.stringify(npm)}; }`,
          `cd ${JSON.stringify(tmp)}`,
          `run_verified_npm_global_install ${JSON.stringify(join(tmp, "candidate.tgz"))} ${JSON.stringify(join(tmp, "log"))}`,
        ].join("\n"),
        {
          NPM_FAKE_VERSION: version,
          NPM_FAKE_ARGS: args,
          NPM_FAKE_ROOT: join(tmp, "lib/node_modules"),
          NPM_FAKE_PACKAGE_DIR: join(tmp, "lib/node_modules/openclaw"),
        },
      );
      expect(result.status).toBe(advisory ? 0 : 1);
      expect(existsSync(args)).toBe(advisory);
      if (!advisory) {
        expect(result.stderr).toContain("without commas");
      }
    },
  );

  defineInstallerNpmDirectoryIdentityContract(installerContract);

  it.each(["success", "guard-failure"])(
    "keeps same-bin git-to-npm switching rollback-safe on $mode",
    (mode) => {
      const result = runSuccessfulInstall(`
        set -euo pipefail
        source "${SCRIPT_PATH}"
        env() { /usr/bin/env "$@"; }
        root="$(mktemp -d)"
        repo="$root/repo"
        npm_root="$root/lib/node_modules"
        bin="$HOME/.local/bin"
        mkdir -p "$repo/dist" "$npm_root/openclaw/dist" "$bin"
        printf '%s\n' 'process.stdout.write("git-version\\n")' > "$repo/dist/entry.js"
        cat > "$bin/openclaw" <<EOF
#!/usr/bin/env bash
set -euo pipefail
exec ${nodeExecutable} $repo/dist/entry.js "\\$@"
EOF
        chmod +x "$bin/openclaw"
        fake_npm="$root/npm"
        cat > "$fake_npm" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
case "\${1:-}" in
  --version) printf '12.0.0\n'; exit 0 ;;
  root) printf '%s\n' "$NPM_FAKE_ROOT"; exit 0 ;;
  prefix) printf '%s\n' "$NPM_FAKE_PREFIX"; exit 0 ;;
  config) printf 'null\n'; exit 0 ;;
esac
mkdir -p "$NPM_FAKE_ROOT/openclaw/dist"
printf '%s\n' '#!/usr/bin/env node' 'process.stdout.write("npm-version\\n")' > "$NPM_FAKE_ROOT/openclaw/openclaw.mjs"
chmod +x "$NPM_FAKE_ROOT/openclaw/openclaw.mjs"
if [[ "$NPM_FAKE_MODE" == guard-failure ]]; then
  : > "$NPM_FAKE_ROOT/openclaw/.openclaw-lifecycle-pending"
else
  rm -f "$NPM_FAKE_ROOT/openclaw/.openclaw-lifecycle-pending"
fi
EOF
        chmod +x "$fake_npm"
        npm() { "$fake_npm" "$@"; }
        npm_command_path() { printf '%s\n' "$fake_npm"; }
        npm_global_bin_dir() { printf '%s\n' "$bin"; }
        GIT_DIR="$repo"
        OPENCLAW_VERSION="$root/candidate.tgz"
        export NPM_FAKE_ROOT="$npm_root" NPM_FAKE_PREFIX="$HOME/.local" NPM_FAKE_MODE=${mode}
        prepare_git_wrapper_backup_for_npm "$GIT_DIR"
        set +e
        install_openclaw
        status=$?
        set -e
        if (( status == 0 )); then
          commit_openclaw_bin_backup
        fi
        cleanup_tmpfiles
        printf 'status=%s version=%s link=%s\n' "$status" "$("$bin/openclaw" --version)" "$([[ -L "$bin/openclaw" ]] && echo yes || echo no)"
      `);
      if (mode === "success") {
        expect(result.stdout, result.stderr).toContain("status=0 version=npm-version link=yes");
      } else {
        expect(result.stdout, result.stderr).toContain("status=1 version=git-version link=no");
      }
    },
  );

  it("restores the same-bin git wrapper when final npm verification fails", () => {
    const result = runSuccessfulInstall(`${strictInstaller}
      root="$HOME/fixture"
      repo="$root/repo"
      npm_root="$root/lib/node_modules"
      bin="$HOME/.local/bin"
      launcher="$npm_root/openclaw/openclaw.mjs"
      calls="$root/candidate-calls"
      mkdir -p "$repo/dist" "$npm_root/openclaw" "$bin"
      printf '%s\n' 'process.stdout.write("git-version\\n")' > "$repo/dist/entry.js"
      cat > "$bin/openclaw" <<EOF
#!/usr/bin/env bash
set -euo pipefail
exec ${nodeExecutable} $repo/dist/entry.js "\\$@"
EOF
      chmod +x "$bin/openclaw"
      cat > "$launcher" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
count=0
[[ ! -f "$NPM_CANDIDATE_CALLS" ]] || count="$(cat "$NPM_CANDIDATE_CALLS")"
count=$((count + 1))
printf '%s\n' "$count" > "$NPM_CANDIDATE_CALLS"
(( count < 3 )) || exit 9
printf 'npm-version\n'
EOF
      chmod +x "$launcher"
      fake_npm="$root/npm"
      cat > "$fake_npm" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
case "\${1:-}" in
  --version) printf '12.0.0\n' ;;
  root) printf '%s\n' "$NPM_FAKE_ROOT" ;;
  prefix) printf '%s\n' "$NPM_FAKE_PREFIX" ;;
  config) printf 'null\n' ;;
  *) exit 1 ;;
esac
EOF
      chmod +x "$fake_npm"
      npm() { "$fake_npm" "$@"; }
      npm_command_path() { printf '%s\n' "$fake_npm"; }
      install_openclaw_npm() { return 0; }
      bootstrap_gum_temp() { :; }
      print_installer_banner() { :; }
      print_gum_status() { :; }
      detect_os_or_die() { OS=linux; }
      detect_openclaw_checkout() { return 1; }
      show_install_plan() { :; }
      check_existing_openclaw() { return 0; }
      configure_install_stage_total() { :; }
      ui_stage() { :; }
      load_nvm_for_node_detection() { :; }
      check_node() { return 0; }
      promote_supported_node_binary() { :; }
      ensure_default_node_active_shell() { return 0; }
      check_git() { return 0; }
      fix_npm_permissions() { :; }
      ui_info() { :; }
      ui_warn() { :; }
      ui_error() { :; }
      ui_success() { :; }
      INSTALL_METHOD=npm
      OPENCLAW_VERSION="$root/candidate.tgz"
      export NPM_CANDIDATE_CALLS="$calls" NPM_FAKE_ROOT="$npm_root" NPM_FAKE_PREFIX="$HOME/.local"
      set +e
      (set -e; main)
      status=$?
      set -e
      version="$("$bin/openclaw" --version 2>/dev/null || printf unavailable)"
      printf 'status=%s version=%s link=%s calls=%s\n' \
        "$status" "$version" "$([[ -L "$bin/openclaw" ]] && echo yes || echo no)" "$(cat "$calls")"
    `);
    expect(result.stdout, result.stderr).toContain("status=1 version=git-version link=no calls=3");
  });

  it("restores an active shim backup when installation is interrupted", () => {
    const tmp = tempDirs.make("openclaw-install-shim-signal-");
    const target = join(tmp, "openclaw");
    writeFileSync(target, "original-wrapper\n", { mode: 0o755 });
    const result = runInstallShell(
      [
        `source ${JSON.stringify(SCRIPT_PATH)}`,
        'begin_openclaw_bin_backup "$BACKUP_TARGET" "$BACKUP_CANDIDATE" 1',
        'kill -TERM "$$"',
      ].join("\n"),
      { BACKUP_CANDIDATE: join(tmp, "openclaw.mjs"), BACKUP_TARGET: target },
    );
    expect(result.status).toBe(143);
    expect(readFileSync(target, "utf8")).toBe("original-wrapper\n");
    expect(readdirSync(tmp)).toEqual(["openclaw"]);
  });

  it.each(["EEXIST", "ENOTEMPTY"])("recovers from %s with default npm logging", (code) => {
    const tmp = tempDirs.make("openclaw-install-npm-recovery-");
    const bin = join(tmp, "bin");
    const npmRoot = join(tmp, "lib", "node_modules");
    const packageDir = join(npmRoot, "openclaw");
    const calls = join(tmp, "calls");
    const conflict = code === "EEXIST" ? join(bin, "openclaw") : join(npmRoot, ".openclaw-stale");
    mkdirSync(bin, { recursive: true });
    mkdirSync(packageDir, { recursive: true });
    writeFileSync(join(packageDir, "retained"), "existing package data");
    if (code === "EEXIST") {
      symlinkSync(join(tmp, "missing-launcher"), conflict);
    } else {
      mkdirSync(conflict);
    }
    linkNodeExecutable(bin);
    writeNpmInstallRetryFixture(join(bin, "npm"));
    const error =
      code === "EEXIST"
        ? `npm error File exists: ${conflict}\nnpm error code EEXIST`
        : `npm error ENOTEMPTY: directory not empty, rename ${packageDir} -> ${conflict}`;
    runSuccessfulInstall(
      [
        `source ${JSON.stringify(SCRIPT_PATH)}`,
        `PATH=${JSON.stringify(`${bin}:/usr/bin:/bin`)}`,
        "install_openclaw_npm openclaw@latest",
        "commit_openclaw_bin_backup",
      ].join("\n"),
      {
        NPM_FAKE_ROOT: npmRoot,
        NPM_FAKE_PREFIX: tmp,
        NPM_FAKE_PACKAGE_DIR: packageDir,
        NPM_FAKE_CALLS: calls,
        NPM_FAKE_CONFLICT: conflict,
        NPM_FAKE_OUTCOME: "transient",
        NPM_FAKE_ERROR: error,
      },
    );
    expect(readFileSync(calls, "utf8").trim().split("\n")).toEqual([
      "openclaw@latest",
      "openclaw@latest",
    ]);
    expect(existsSync(conflict)).toBe(false);
    expect(readFileSync(join(packageDir, "retained"), "utf8")).toBe("existing package data");
    if (code === "EEXIST") {
      expect(() => lstatSync(conflict)).toThrow();
      const backups = readdirSync(bin).filter((name) =>
        name.startsWith("openclaw.openclaw-backup."),
      );
      expect(backups).toHaveLength(1);
      expect(lstatSync(join(bin, backups[0]!)).isSymbolicLink()).toBe(true);
    }
  });

  it("does not report npm owner retirement when uninstall fails", () => {
    const result = runSuccessfulInstall(`
      source "${SCRIPT_PATH}"
      root="$(mktemp -d)/node_modules"
      mkdir -p "$root/openclaw"
      printf '{"name":"openclaw"}\n' > "$root/openclaw/package.json"
      fake_npm="$root/npm"
      printf '#!/bin/sh\nif [ "$1" = root ]; then echo "$NPM_ROOT"; exit 0; fi\nexit 9\n' > "$fake_npm"
      chmod +x "$fake_npm"
      export NPM_ROOT="$root"
      npm_command_path() { printf '%s\n' "$fake_npm"; }
      npm_global_bin_dir() { printf '/different/bin\n'; }
      set +e
      retire_npm_owner_after_git_install
      status=$?
      set -e
      printf 'status=%s\n' "$status"
    `);
    expect(result.stdout).toContain("status=1");
    expect(result.stdout).not.toContain("Previous npm install retired");
  });

  defineInstallerNpmConfigContract(installerContract);

  it.each([
    { flags: "", destination: "checkout" },
    { flags: "--git-dir '/explicit git target'", destination: "/explicit git target" },
  ])("previews the effective Git destination: $destination", ({ flags, destination }) => {
    const result = runInstallShell(
      `source "${SCRIPT_PATH}"
       curl() { exit 91; }
       wget() { exit 91; }
       install_openclaw_from_git() { exit 92; }
       check_existing_openclaw() { return 1; }
       parse_args --runtime node --install-method git --dry-run --no-prompt ${flags}
       main`,
      {
        OPENCLAW_GIT_DIR: undefined,
        OPENCLAW_DRY_RUN: undefined,
        OPENCLAW_INSTALL_METHOD: undefined,
        TERM: "dumb",
      },
    );

    expect(result.status, result.stdout + result.stderr).toBe(0);
    const output = stripVTControlCharacters(result.stdout);
    expect(output).toContain(
      `Git directory: ${destination === "checkout" ? process.cwd() : destination}\n`,
    );
    expect(output).toContain("Dry run complete (no changes made)");
  });

  it("uses OPENCLAW_HOME for git defaults", () => {
    const tmp = tempDirs.make("openclaw-install-home-");
    const osHome = join(tmp, "os-home");
    const openclawHome = join(tmp, "openclaw-home");
    mkdirSync(osHome, { recursive: true });
    mkdirSync(openclawHome, { recursive: true });

    const result = runSuccessfulInstall(
      [
        `cd ${JSON.stringify(process.cwd())}`,
        `source ${JSON.stringify(SCRIPT_PATH)}`,
        'printf "git=%s\\n" "$GIT_DIR"',
      ].join("\n"),
      {
        HOME: osHome,
        OPENCLAW_HOME: openclawHome,
        OPENCLAW_GIT_DIR: undefined,
        TERM: "dumb",
      },
    );
    const output = result.stdout;
    expect(output).toContain(`git=${join(openclawHome, "openclaw")}`);
  });

  it.each([
    {
      args: "--install-method git --git-dir /first --dir '/target with spaces'",
      envGitDir: "/env-target",
      expected: "/target with spaces",
      name: "prefers the last CLI target over the environment and detected checkout",
    },
    {
      args: "--install-method git",
      envGitDir: "/env-target",
      expected: "/env-target",
      name: "prefers OPENCLAW_GIT_DIR over the detected checkout",
    },
    {
      args: "--install-method git --git-dir /effective-home/openclaw",
      expected: "/effective-home/openclaw",
      name: "honors an explicit target equal to the default",
    },
    {
      args: "--install-method git",
      expected: "/detected-checkout",
      name: "uses the detected checkout when no target is explicit",
    },
    {
      args: "--install-method git --git-dir ''",
      envGitDir: "/env-target",
      expected: "/detected-checkout",
      name: "treats an empty CLI target as non-explicit",
    },
  ])("selects the git install target: $name", ({ args, envGitDir, expected }) => {
    const result = runInstallShell(
      `
        source "${SCRIPT_PATH}"
        parse_args ${args}
        bootstrap_gum_temp() { :; }
        print_installer_banner() { :; }
        print_gum_status() { :; }
        detect_os_or_die() { OS=linux; }
        detect_openclaw_checkout() { printf '/detected-checkout\\n'; }
        show_install_plan() { :; }
        check_existing_openclaw() { return 1; }
        load_nvm_for_node_detection() { :; }
        check_node() { return 0; }
        promote_supported_node_binary() { :; }
        ensure_default_node_active_shell() { return 0; }
        npm() { return 1; }
        install_openclaw_from_git() {
          printf 'target=%s\\n' "$1"
          return 23
        }
        main
      `,
      {
        OPENCLAW_GIT_DIR: envGitDir,
        OPENCLAW_HOME: "/effective-home",
        TERM: "dumb",
      },
    );

    expect(result.status).toBe(23);
    expect(result.stdout).toContain(`target=${expected}\n`);
  });

  it.each([
    { override: "home", configName: "openclaw.json", configured: false },
    { override: "empty-state", configName: "openclaw.json", configured: false },
    { override: "state", configName: "openclaw.json", configured: true },
    { override: "state", configName: "clawdbot.json", configured: true },
  ])("detects $configName with $override override", ({ override, configName, configured }) => {
    const tmp = tempDirs.make("openclaw-install-config-");
    const home = join(tmp, "home");
    const overrideDir = join(tmp, "override");
    const configDir = override === "state" ? overrideDir : join(home, ".openclaw");
    mkdirSync(configDir, { recursive: true });
    mkdirSync(overrideDir, { recursive: true });
    writeFileSync(join(configDir, configName), "{}\n");
    const result = runSuccessfulInstall(
      [
        `cd ${JSON.stringify(process.cwd())}`,
        `source ${JSON.stringify(SCRIPT_PATH)}`,
        'resolved_config() { printf "%s\\n" "$RESOLVED_CONFIG_PATH"; }; OPENCLAW_BIN=resolved_config',
        'if has_openclaw_config; then printf "configured=1\\n"; else printf "configured=0\\n"; fi',
      ].join("\n"),
      {
        HOME: home,
        OPENCLAW_HOME: override === "home" ? overrideDir : undefined,
        OPENCLAW_STATE_DIR: override === "home" ? undefined : overrideDir,
        OPENCLAW_CONFIG_PATH: undefined,
        RESOLVED_CONFIG_PATH: join(
          overrideDir,
          override === "home" ? ".openclaw" : "",
          "openclaw.json",
        ),
        TERM: "dumb",
      },
    );
    expect(result.stdout).toContain(`configured=${configured ? 1 : 0}`);
    expect(result.stderr).toBe("");
  });

  it.each([
    {
      expected: /No TTY; run .*\/\.local\/bin\/openclaw onboard to finish setup/,
      name: "rejects failed verification",
      noOnboard: 0,
      verifyExit: 1,
    },
    {
      expected: /No TTY; run .*\/\.local\/bin\/openclaw onboard to finish setup/,
      name: "starts setup",
      noOnboard: 0,
    },
    {
      expected: /Skipping onboard .*run .*\/\.local\/bin\/openclaw onboard later/,
      name: "honors --no-onboard",
      noOnboard: 1,
    },
  ])(
    "$name for an unconfigured git install replacing an existing binary",
    ({ expected, noOnboard, verifyExit = 0 }) => {
      const result = runInstallShell(`${strictInstaller}
      INSTALL_METHOD=git
      GIT_DIR="$HOME/openclaw"
      NO_ONBOARD=${noOnboard}
      NO_PROMPT=1
      VERIFY_INSTALL=1
      OS=linux

      bootstrap_gum_temp() { :; }
      print_installer_banner() { :; }
      print_gum_status() { :; }
      detect_os_or_die() { OS=linux; }
      detect_openclaw_checkout() { return 1; }
      show_install_plan() { :; }
      check_existing_openclaw() { return 0; }
      load_nvm_for_node_detection() { :; }
      check_node() { return 0; }
      promote_supported_node_binary() { :; }
      ensure_default_node_active_shell() { return 0; }
      npm() { return 1; }
      install_openclaw_from_git() {
        mkdir -p "$HOME/.local/bin"
        printf '#!/bin/sh\\nexit ${verifyExit}\\n' > "$HOME/.local/bin/openclaw"
        chmod +x "$HOME/.local/bin/openclaw"
        export PATH="$HOME/.local/bin:$PATH"
      }
      resolve_openclaw_bin() { printf '%s\\n' "$HOME/.local/bin/openclaw"; }
      warn_duplicate_openclaw_global_installs() { :; }
      npm_global_bin_dir() { :; }
      warn_shell_path_missing_dir() { :; }
      refresh_gateway_service_if_loaded() { :; }
      if [[ ${verifyExit} == 0 ]]; then
        refresh_gateway_service_if_loaded() { printf 'gateway-refresh-called\\n'; }
        run_doctor() { printf 'doctor-called\\n'; return 0; }
        gateway_service_refresh_plan() { printf 'gateway-probe-called\\n'; return 1; }
      fi
      resolve_openclaw_version() { printf 'test-version\\n'; }
      maybe_open_dashboard() { :; }
      show_footer_links() { :; }

      main
    `);

      expect(result.status).toBe(verifyExit);
      expect(result.stdout).not.toContain("doctor-called");
      expect(result.stdout).not.toContain("gateway-refresh-called");
      expect(result.stdout).not.toContain("gateway-probe-called");
      if (verifyExit === 0) {
        expect(result.stdout).toMatch(/Update command:.*\/\.local\/bin\/openclaw update/);
      }
      expect(result.stdout).toMatch(expected);
    },
  );

  it.each(["work", ""])(
    "fails an upgrade without printing success when doctor fails (profile=%j)",
    (profile) => {
      const result = runInstallShell(`
      source "${SCRIPT_PATH}"
      INSTALL_METHOD=npm; NO_ONBOARD=1; NO_PROMPT=1; OS=linux
      bootstrap_gum_temp() { :; }; print_installer_banner() { :; }; print_gum_status() { :; }
      detect_os_or_die() { OS=linux; }; detect_openclaw_checkout() { return 1; }; show_install_plan() { :; }
      check_existing_openclaw() { return 0; }; load_nvm_for_node_detection() { :; }; check_node() { return 0; }
      promote_supported_node_binary() { :; }; ensure_default_node_active_shell() { return 0; }
      check_git() { return 0; }; fix_npm_permissions() { :; }
      prepare_git_wrapper_backup_for_npm() { :; }
      install_openclaw() { mkdir -p "$HOME/.local/bin"; printf '#!/bin/sh\ncase "$*" in "config file") echo "$FIXTURE_CONFIG_PATH";; doctor*) exit 9;; esac\n' > "$HOME/.local/bin/openclaw"; chmod +x "$HOME/.local/bin/openclaw"; }
      resolve_installed_openclaw_bin() { printf '%s\n' "$HOME/.local/bin/openclaw"; }
      warn_duplicate_openclaw_global_installs() { :; }; npm_global_bin_dir() { :; }; warn_shell_path_missing_dir() { :; }
      export OPENCLAW_PROFILE="${profile}"; unset OPENCLAW_HOME OPENCLAW_STATE_DIR OPENCLAW_CONFIG_PATH
      export FIXTURE_CONFIG_PATH="$HOME/${profile ? ".openclaw-work" : "custom"}/openclaw.json"
      mkdir -p "$(dirname "$FIXTURE_CONFIG_PATH")" "$HOME/.openclaw"; echo '{}' > "$FIXTURE_CONFIG_PATH"
      printf 'OPENCLAW_CONFIG_PATH=%s\n' "$FIXTURE_CONFIG_PATH" > "$HOME/.openclaw/.env"
      refresh_gateway_service_if_loaded() { :; }
      resolve_openclaw_version() { printf 'test-version\n'; }
      retire_git_wrapper_after_npm_install() { :; }; show_footer_links() { :; }; npm() { [[ "$1" == view ]] || return 1; printf '>=24.16.0 <25 || >=26.1.0\\n'; }
      main
    `);

      expect(result.status).toBe(9);
      expect(result.stdout).not.toContain("installed successfully");
      expect(result.stdout).not.toContain("Upgrade complete");
    },
  );

  it("previews missing macOS prerequisites without provisioning them", () => {
    const result = runSuccessfulInstall(
      `${strictInstaller}
      parse_args --npm --dry-run
      OSTYPE=darwin
      cd "$HOME"
      PATH="$HOME"
      main`,
    );
    expect(result.stderr).toBe("");
    const plan = stripVTControlCharacters(result.stdout);
    expect(plan).toContain("Node.js: not on PATH");
    expect(plan).toContain("Git: not on PATH; install Git");
    expect(plan).toContain("Homebrew: install if needed for Node.js or Git");
    expect(plan).toContain("OpenClaw: install globally with npm");
  });

  it.each([
    { name: "flag", args: "--dry-run", dryRunEnv: "0", dryRun: true },
    { name: "environment", args: "", dryRunEnv: "1", dryRun: true },
    { name: "normal install", args: "", dryRunEnv: "0", dryRun: false },
  ])("keeps Gum initialization consistent with $name", ({ args, dryRunEnv, dryRun }) => {
    const result = runInstallShell(
      [
        `source ${JSON.stringify(SCRIPT_PATH)}`,
        "bootstrap_gum_temp() { printf 'gum-bootstrap\\n'; }",
        "print_gum_status() { printf 'gum-status\\n'; }",
        "check_existing_openclaw() { exit 73; }",
        `parse_args --npm --no-onboard ${args}`,
        "main",
      ].join("\n"),
      { OPENCLAW_DRY_RUN: dryRunEnv },
    );
    expect(result.status, result.stdout + result.stderr).toBe(dryRun ? 0 : 73);
    expect(result.stdout).toContain("Install plan");
    expect(result.stdout.includes("Dry run complete (no changes made)")).toBe(dryRun);
    expect(result.stdout.includes("gum-bootstrap")).toBe(!dryRun);
    expect(result.stdout.includes("gum-status")).toBe(!dryRun);
  });

  it.each([
    {
      name: "fresh retained config rejects failed Doctor before success",
      configured: true,
      doctorExit: 9,
      expectedStatus: 9,
    },
    { name: "fresh retained config reports success only after Doctor", configured: true },
    {
      name: "fresh explicit verification rejects failure before success",
      verify: true,
      verifyExit: 1,
      expectedStatus: 1,
    },
    {
      name: "upgrade implicit verification counts four stages before success",
      configured: true,
      upgrade: true,
    },
    {
      name: "upgrade rejects failed Doctor before success",
      configured: true,
      upgrade: true,
      doctorExit: 9,
      expectedStatus: 9,
    },
    {
      name: "upgrade rejects failed verification before success",
      configured: true,
      upgrade: true,
      verifyExit: 1,
      expectedStatus: 1,
    },
    { name: "plain fresh install reports success before skipping onboarding" },
    {
      name: "plain fresh install reports success before optional onboarding handoff",
      onboard: true,
    },
    {
      name: "fresh verification completes before success and optional onboarding handoff",
      verify: true,
      onboard: true,
    },
  ])(
    "required installer lifecycle: $name",
    ({
      configured = false,
      upgrade = false,
      verify = false,
      doctorExit = 0,
      verifyExit = 0,
      onboard = false,
      expectedStatus = 0,
    }) => {
      const result = runInstallShell(
        `
          date() { printf '2026-08-20\\n'; }
          dirname() { printf 'scripts\\n'; }
          PATH=/__openclaw_installer_test_no_external_commands__
          source "${SCRIPT_PATH}"
          cleanup_tmpfiles() { :; }

          INSTALL_METHOD=git
          GIT_DIR=
          NO_PROMPT=0
          NO_ONBOARD="$SCENARIO_NO_ONBOARD"
          VERIFY_INSTALL=0
          if [[ "$SCENARIO_VERIFY" == 1 ]]; then parse_args --verify; fi
          OS=linux

          forbidden_command() {
            printf 'forbidden external command: %s\\n' "$1" >&2
            return 98
          }
          launchctl() { forbidden_command launchctl; }
          systemctl() { forbidden_command systemctl; }
          schtasks() { forbidden_command schtasks; }
          sudo() { forbidden_command sudo; }
          curl() { forbidden_command curl; }
          wget() { forbidden_command wget; }
          brew() { forbidden_command brew; }
          git() { forbidden_command git; }
          node() { forbidden_command node; }
          openclaw() { forbidden_command openclaw; }
          run_quiet_step() { forbidden_command run_quiet_step; }
          run_with_safe_stdin() { forbidden_command run_with_safe_stdin; }
          install_homebrew() { forbidden_command install_homebrew; }
          install_node() { forbidden_command install_node; }
          install_git() { forbidden_command install_git; }

          bootstrap_gum_temp() { :; }
          print_installer_banner() { :; }
          print_gum_status() { :; }
          detect_os_or_die() { OS=linux; }
          detect_openclaw_checkout() { return 1; }
          show_install_plan() { :; }
          check_existing_openclaw() { [[ "$SCENARIO_UPGRADE" == 1 ]]; }
          load_nvm_for_node_detection() { :; }
          check_node() { return 0; }
          promote_supported_node_binary() { :; }
          ensure_default_node_active_shell() { return 0; }
          npm() { return 1; }
          install_openclaw_from_git() { printf 'event:installed\\n'; }
          resolve_installed_openclaw_bin() { printf '/nonexistent/mock-openclaw\\n'; }
          warn_duplicate_openclaw_global_installs() { :; }
          npm_global_bin_dir() { :; }
          warn_shell_path_missing_dir() { :; }
          has_openclaw_config() { [[ "$SCENARIO_CONFIGURED" == 1 ]]; }
          refresh_gateway_service_if_loaded() { printf 'event:service-refresh-mocked\\n'; }
          has_controlling_tty() { return 1; }
          gateway_service_refresh_plan() { echo unloaded; }
          is_promptable() {
            printf 'event:onboarding-handoff-probe\\n'
            return 1
          }
          run_doctor() {
            printf 'event:doctor\\n'
            return "$SCENARIO_DOCTOR_EXIT"
          }
          resolve_openclaw_version() { printf '2026.8.20-test\\n'; }
          verify_installation() {
            [[ "$VERIFY_INSTALL" == 1 ]] || return 0
            ui_stage "Verifying installation"
            printf 'event:verification\\n'
            return "$SCENARIO_VERIFY_EXIT"
          }
          maybe_open_dashboard() { printf 'event:dashboard-mocked\\n'; }
          show_footer_links() { printf 'event:footer\\n'; }
          ui_section() { printf 'event:stage:%s\\n' "$1"; }
          ui_info() { printf 'event:info:%s\\n' "$*"; }
          ui_celebrate() { printf 'event:success:%s\\n' "$*"; }

          configure_install_stage_total
          main
        `,
        {
          OPENCLAW_CONFIG_PATH: "",
          OPENCLAW_HOME: "",
          OPENCLAW_STATE_DIR: "",
          OPENCLAW_INSTALL_METHOD: "",
          OPENCLAW_VERIFY_INSTALL: "0",
          OPENCLAW_NO_ONBOARD: "0",
          OPENCLAW_NO_PROMPT: "0",
          SCENARIO_CONFIGURED: configured ? "1" : "0",
          SCENARIO_UPGRADE: upgrade ? "1" : "0",
          SCENARIO_VERIFY: verify ? "1" : "0",
          SCENARIO_DOCTOR_EXIT: String(doctorExit),
          SCENARIO_VERIFY_EXIT: String(verifyExit),
          SCENARIO_NO_ONBOARD: onboard || configured ? "0" : "1",
          TERM: "dumb",
        },
      );

      expect(result.status, result.stderr || result.stdout).toBe(expectedStatus);
      expect(result.stderr).not.toContain("forbidden external command");

      const output = result.stdout;
      const successMatches = output.match(/OpenClaw installed successfully/g) ?? [];
      const doctorIndex = output.indexOf("event:doctor");
      const verificationIndex = output.indexOf("event:verification");
      const successIndex = output.indexOf("event:success:");

      if (expectedStatus !== 0) {
        expect(successMatches).toHaveLength(0);
        expect(output).not.toContain("Upgrade complete");
        expect(output).not.toContain("event:dashboard-mocked");
        return;
      }

      expect(successMatches).toHaveLength(1);
      if (configured) {
        expect(doctorIndex).toBeGreaterThan(-1);
        expect(doctorIndex).toBeLessThan(successIndex);
        expect(output).toContain("event:dashboard-mocked");
      } else {
        expect(doctorIndex).toBe(-1);
      }

      if (verify || upgrade) {
        expect(verificationIndex).toBeGreaterThan(-1);
        expect(verificationIndex).toBeLessThan(successIndex);
        expect(output).toContain("[4/4] Verifying installation");
        expect(output).not.toContain("[4/3] Verifying installation");
      } else {
        expect(verificationIndex).toBe(-1);
        expect(output).toContain("[3/3] Finalizing setup");
      }

      if (upgrade) {
        const upgradeCompletionIndex = output.indexOf("event:info:Upgrade complete");
        expect(upgradeCompletionIndex).toBeGreaterThan(successIndex);
      } else {
        expect(output).not.toContain("Upgrade complete");
      }

      if (onboard) {
        const setupIndex = output.indexOf("event:info:Starting setup");
        const handoffProbeIndex = output.indexOf("event:onboarding-handoff-probe");
        expect(setupIndex).toBeGreaterThan(successIndex);
        expect(handoffProbeIndex).toBeGreaterThan(setupIndex);
      } else if (!configured) {
        expect(output.indexOf("event:info:Skipping onboard")).toBeGreaterThan(successIndex);
      }
    },
  );

  it("required installer lifecycle: preserves the interactive exec onboarding handoff", () => {
    expect(script).toMatch(/exec <"\$\(controlling_tty_path\)"\s+exec "\$claw" onboard/);
  });

  it("keeps the npm owner runnable when a npm-to-git candidate fails", () => {
    const result = runInstallShell(`
      source "${SCRIPT_PATH}"
      INSTALL_METHOD=git; GIT_DIR="$HOME/openclaw"; OS=linux
      mkdir -p "$HOME/npm-owner"; printf 'working\n' > "$HOME/npm-owner/status"
      bootstrap_gum_temp() { :; }; print_installer_banner() { :; }; print_gum_status() { :; }
      detect_os_or_die() { OS=linux; }; detect_openclaw_checkout() { return 1; }; show_install_plan() { :; }
      check_existing_openclaw() { return 0; }; load_nvm_for_node_detection() { :; }; check_node() { return 0; }
      promote_supported_node_binary() { :; }; ensure_default_node_active_shell() { return 0; }
      npm() { if [[ "$1" == list ]]; then return 0; fi; if [[ "$1" == uninstall ]]; then printf 'old-owner-removed\n'; rm -f "$HOME/npm-owner/status"; fi; }
      install_openclaw_from_git() { return 7; }
      main
    `);

    expect(result.status).toBe(7);
    expect(result.stdout).not.toContain("old-owner-removed");
  });

  it("rejects OpenClaw GitHub source targets for npm installs", () => {
    const result = runSuccessfulInstall(`${strictInstaller}
      set +e
      OPENCLAW_VERSION=main
      USE_BETA=0
      install_openclaw
      status=$?
      printf 'status=%s\\n' "$status"
    `);
    expect(result.stdout).toContain("status=1");
    expect(result.stdout).toContain("npm installs do not support OpenClaw GitHub source targets");
    expect(result.stdout).toContain("--install-method git --version main");
  });

  it.each(["valid", "missing", "invalid"])(
    "validates the %s package launcher before linking",
    (launcher) => {
      const tmp = tempDirs.make("openclaw-install-bin-");
      const bin = join(tmp, "bin");
      const packageDir = join(tmp, "lib", "node_modules", "openclaw");
      mkdirSync(join(packageDir, "dist"), { recursive: true });
      mkdirSync(bin, { recursive: true });
      if (launcher === "valid") {
        writeFileSync(
          join(bin, "openclaw"),
          '#!/bin/sh\nexec "$(dirname "$0")/../lib/node_modules/openclaw/openclaw.mjs" "$@"\n',
          { mode: 0o755 },
        );
      }
      if (launcher !== "invalid") {
        writeFileSync(
          join(packageDir, "dist", "entry.js"),
          launcher === "missing" ? "#!/usr/bin/env node\n" : "export {};\n",
        );
        if (launcher === "missing") {
          chmodSync(join(packageDir, "dist", "entry.js"), 0o755);
        }
      }
      if (launcher !== "missing") {
        writeFileSync(
          join(packageDir, "openclaw.mjs"),
          launcher === "valid"
            ? '#!/usr/bin/env node\nprocess.stdout.write("OpenClaw fixture\\n");\n'
            : "#!/bin/sh\nexit 7\n",
          { mode: 0o755 },
        );
      }
      const result = runInstallShell(
        [
          "set -euo pipefail",
          `source ${JSON.stringify(SCRIPT_PATH)}`,
          `npm() { [[ "$1" == "root" ]] && printf '%s\\n' ${JSON.stringify(join(tmp, "lib", "node_modules"))}; }`,
          `npm_global_bin_dir() { printf '%s\\n' ${JSON.stringify(bin)}; }`,
          "ensure_openclaw_bin_link",
          ...(launcher === "valid" ? [`${JSON.stringify(join(bin, "openclaw"))} --version`] : []),
        ].join("\n"),
      );
      if (launcher === "valid") {
        expect(result.status, result.stderr || result.stdout).toBe(0);
        expect(result.stdout).toContain("OpenClaw fixture");
      } else if (launcher === "missing") {
        expect(result.status).toBe(1);
        expect(existsSync(join(bin, "openclaw"))).toBe(false);
      } else {
        expect(result.status).not.toBe(0);
      }
    },
  );

  defineInstallerNpmRetryContract(installerContract);

  defineInstallerNpmFreshnessContract(installerContract);

  it("only cleans up installer files when the owning shell exits", () => {
    const root = tempDirs.make("openclaw-install-cleanup-owner-");
    const result = runSuccessfulInstall(
      `set -e
      source "${SCRIPT_PATH}"
      mktempfile installer_log
      printf 'installer log' > "$installer_log"
      trap -p EXIT > "$HOME/installer-exit-trap"
      ( source "$HOME/installer-exit-trap"; exit 0 )
      cat "$installer_log"
    `,
      { TMPDIR: root },
    );
    expect(result.stdout).toBe("installer log");
    expect(readdirSync(root)).toEqual([]);
  });

  it.each([0, 17])("joins the finalization watchdog after probe exit %s", (probeExit) => {
    const root = tempDirs.make("openclaw-install-watchdog-");
    const sleep = join(root, "sleep");
    writeFileSync(
      sleep,
      '#!/bin/bash\nprintf "%s\\n" "$$" > "$WATCHDOG_PID"\nprintf "ready\\n" > "$WATCHDOG_READY"\nexec /bin/sleep "$@"\n',
      { mode: 0o755 },
    );

    const result = runSuccessfulInstall(
      `
        source "${SCRIPT_PATH}"
        mkfifo "$WATCHDOG_READY"
        fast_probe() {
          IFS= read -r ready < "$WATCHDOG_READY"
          printf 'probe-output'
          return "$PROBE_EXIT"
        }
        output="$(
          probe_status=0
          bounded_probe_output fixture fast_probe || probe_status=$?
          watchdog_pid="$(cat "$WATCHDOG_PID")"
          if kill -0 "$watchdog_pid" 2>/dev/null; then
            printf ':watchdog-alive'
          fi
          printf ':status=%s' "$probe_status"
          cleanup_tmpfiles
        )"
        printf '%s\\n' "$output"
      `,
      {
        PATH: `${root}:${process.env.PATH ?? ""}`,
        PROBE_EXIT: String(probeExit),
        WATCHDOG_PID: join(root, "sleep.pid"),
        WATCHDOG_READY: join(root, "ready"),
        OPENCLAW_INSTALL_PROBE_TIMEOUT_SECONDS: undefined,
      },
    );
    expect(result.stdout).toBe(`probe-output:status=${probeExit}\n`);
    expect(result.stderr).toBe("");
  });

  it("terminates the direct probe when its deadline expires", () => {
    runSuccessfulInstall(
      `
      source "${SCRIPT_PATH}"
      cd "$HOME"
      mkfifo deadline
      sleep() {
        if [[ "$1" == "$OPENCLAW_INSTALL_PROBE_TIMEOUT_SECONDS" ]]; then
          read -r _ < deadline
        else
          command sleep "$@"
        fi
      }
      rc=0
      bounded_probe_output "direct probe" /bin/sh -c 'echo $$ > pid; echo ready > deadline; exec sleep 60' || rc=$?
      pid=$(cat pid)
      if kill -0 "$pid" 2>/dev/null; then kill "$pid"; echo "probe survived its deadline"; exit 1; fi
      test "$rc" = 124
    `,
      { OPENCLAW_INSTALL_PROBE_TIMEOUT_SECONDS: "9" },
    );
  });

  it.each([
    {
      name: "npm prefix -g",
      executable: "npm",
      timeout: "1",
      fixture:
        'if [[ "$1 $2" == "prefix -g" ]]; then sleep 3; exit 0; fi\nif [[ "$1 $2 $3" == "config get prefix" ]]; then printf "/tmp/openclaw-npm\\n"; exit 0; fi\nexit 1',
      invoke: "npm_global_bin_dir",
      expected: "/tmp/openclaw-npm/bin",
    },
    {
      name: "rebuilt openclaw daemon status",
      executable: "slow-node",
      timeout: "0.05",
      fixture: "exec sleep 2",
      invoke: `mkdir -p "$HOME/checkout/.git"; touch "$HOME/checkout/.git/openclaw-launcher"
        gateway_status_before="$HOME/before"; touch "$gateway_status_before"; gateway_before_install=""
        if prepare_stopped_git_gateway "$FIXTURE_COMMAND" "$HOME/checkout" >/dev/null; then echo passed; else echo refused; fi`,
      expected: "refused",
    },
    {
      name: "openclaw daemon status --no-probe --json",
      executable: "openclaw",
      timeout: "0.01",
      fixture: "exec sleep 2",
      invoke: 'gateway_service_refresh_plan "$FIXTURE_COMMAND"',
      expected: "unknown",
    },
  ])(
    "bounds finalization probe $name",
    ({ name, executable, timeout, fixture, invoke, expected }) => {
      const tmp = tempDirs.make("openclaw-install-probe-");
      const command = join(tmp, executable);
      writeFileSync(command, `#!/usr/bin/env bash\n${fixture}\n`, { mode: 0o755 });
      const result = runSuccessfulInstall(`source "${SCRIPT_PATH}"\n${invoke}`, {
        FIXTURE_COMMAND: command,
        OPENCLAW_INSTALL_PROBE_TIMEOUT_SECONDS: timeout,
        PATH: `${tmp}:${process.env.PATH ?? ""}`,
      });
      expect(result.stdout.trim()).toBe(expected);
      expect(result.stderr).toContain(`timed out during installer finalization check: ${name}`);
    },
  );

  const legacyNode = { os: "linux", active: "v20.20.0", managed: "v24.14.1", location: "env" };
  const currentManaged = { ...legacyNode, managed: "v24.22.1" };

  it.each<
    typeof legacyNode & {
      expected: "system" | "managed" | "installed" | "refuse";
      answer?: "y" | "n";
      unsafeSqlite?: boolean;
      missingDefault?: boolean;
      installFails?: boolean;
    }
  >([
    { ...legacyNode, active: "v26.12.1", expected: "system" },
    { ...currentManaged, os: "macos", location: "home", expected: "managed" },
    { ...legacyNode, expected: "refuse" },
    { ...currentManaged, location: "hook", expected: "refuse" },
    { ...legacyNode, expected: "installed", answer: "y" },
    { ...legacyNode, expected: "refuse", answer: "n" },
    { ...legacyNode, expected: "installed", answer: "y", missingDefault: true },
    { ...legacyNode, expected: "refuse", answer: "n", missingDefault: true },
    { ...legacyNode, expected: "refuse", answer: "y", installFails: true },
    { ...currentManaged, expected: "refuse", unsafeSqlite: true },
  ])(
    "preserves existing nvm: $os, $active, $managed, $location, consent=$answer, unsafe=$unsafeSqlite, missing-default=$missingDefault, install-fails=$installFails",
    ({
      os,
      active,
      managed,
      location,
      expected,
      answer,
      unsafeSqlite,
      missingDefault,
      installFails,
    }) => {
      const home = tempDirs.make("openclaw-install-nvm-");
      const systemBin = join(home, "system-bin");
      const nvmDir = join(home, location === "home" ? ".nvm" : "custom-nvm");
      const nvmBin = join(nvmDir, "versions/node", managed, "bin");
      mkdirSync(systemBin, { recursive: true });
      mkdirSync(nvmBin, { recursive: true });
      mkdirSync(join(nvmDir, "alias"));
      const defaultAlias = join(nvmDir, "alias/default");
      if (!missingDefault) {
        writeFileSync(defaultAlias, "lts/*\n");
      }
      for (const { bin, version } of [
        { bin: systemBin, version: active },
        { bin: nvmBin, version: managed },
      ]) {
        writeFileSync(
          join(bin, "node"),
          `#!/bin/sh\nif [ "$1" = "-v" ]; then echo ${version}; fi\n`,
          { mode: 0o755 },
        );
      }
      const rc = `export NVM_DIR="${nvmDir}"\n[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"\n`;
      writeFileSync(join(home, ".bashrc"), rc);
      writeFileSync(join(home, ".zshrc"), rc);
      writeFileSync(
        join(nvmDir, "nvm.sh"),
        `
      nvm() {
        printf '%s\\n' "$*" >> "$HOME/nvm-calls"
        case "$1" in
          use)
            version="${managed}"
            if [ "\${3:-}" = 26 ]; then version=v26.12.1; fi
            export PATH="$NVM_DIR/versions/node/$version/bin:$PATH"
            ;;
          version)
            value="$(cat "$NVM_DIR/alias/default" 2>/dev/null || true)"
            case "$value" in
              'lts/*')
                if [ -e "$NVM_DIR/remote-updated" ]; then echo N/A; else echo v24.14.1; fi ;;
              26) echo v26.12.1 ;;
              '') echo N/A ;;
              *) echo "$value" ;;
            esac
            ;;
          alias) printf '%s\\n' "$3" > "$NVM_DIR/alias/default" ;;
          install)
            touch "$NVM_DIR/remote-updated"
            ${installFails ? "return 42" : ""}
            if [ ! -e "$NVM_DIR/alias/default" ]; then printf '26\\n' > "$NVM_DIR/alias/default"; fi
            mkdir -p "$NVM_DIR/versions/node/v26.12.1/bin"
            printf '#!/bin/sh\\nif [ "$1" = "-v" ]; then echo v26.12.1; fi\\n' > "$NVM_DIR/versions/node/v26.12.1/bin/node"
            chmod +x "$NVM_DIR/versions/node/v26.12.1/bin/node"
            ;;
          *) return 1 ;;
        esac
      }
      if [ "\${1:-}" != --no-use ]; then nvm use default; fi
    `,
      );
      const result = runInstallShell(
        `
      source "${SCRIPT_PATH}"
      OS=${os}
      bootstrap_gum_temp() { :; }
      print_installer_banner() { :; }; print_gum_status() { :; }
      npm() { [[ "$1" == view ]] || return 1; printf '>=24.16.0 <25 || >=26.1.0\\n'; }
      detect_os_or_die() { :; }
      detect_openclaw_checkout() { :; }
      show_install_plan() { :; }
      check_existing_openclaw() { return 1; }
      # Only the fixture's binaries exist in this simulated runtime inventory.
      node_binary_has_safe_sqlite() { ${unsafeSqlite ? "return 1" : '[[ "$1" == node || "$1" == "$HOME/"* ]]'}; }
      ${answer !== undefined ? `has_controlling_tty() { return 0; }; prompt_choice() { printf '%s' "$1" > "$HOME/prompt"; printf '%s' '${answer}'; }` : ""}
      install_homebrew() { echo unexpected-homebrew; exit 91; }
      install_node() { echo unexpected-system-install; exit 92; }
      ui_stage() {
        if [[ "$1" == "Installing OpenClaw" ]]; then
          printf 'selected=%s\\n' "$(command -v node)"
          exit 0
        fi
      }
      main
    `,
        {
          HOME: home,
          NVM_DIR: location === "env" ? nvmDir : "",
          PATH: `${systemBin}:/usr/bin:/bin`,
          SHELL: os === "macos" ? "/bin/zsh" : "/bin/bash",
          OPENCLAW_NO_PROMPT: answer === undefined ? "1" : "0",
          TERM: "dumb",
        },
      );
      const output = result.stdout + result.stderr;
      expect(output).not.toContain("unexpected-system-install");
      expect(output).not.toContain("unexpected-homebrew");
      expect(result.status, output).toBe(expected === "refuse" ? 1 : 0);
      if (location === "hook") {
        expect(output).toContain("could not load nvm");
        expect(output).toContain(join(home, ".bashrc"));
        expect(output).toContain(join(home, ".zshrc"));
        expect(output).toContain("export NVM_DIR");
        expect(output).toContain("resume Node.js setup");
        expect(output).not.toMatch(/nvm (?:install|use) /);
      } else if (expected === "refuse") {
        expect(output).toContain("nvm install 26");
      } else {
        const selectedBin =
          expected === "installed"
            ? join(nvmDir, "versions/node/v26.12.1/bin")
            : expected === "system"
              ? systemBin
              : nvmBin;
        expect(output).toContain(`selected=${join(selectedBin, "node")}`);
      }
      expect(readFileSync(join(home, ".bashrc"), "utf8")).toBe(rc);
      expect(readFileSync(join(home, ".zshrc"), "utf8")).toBe(rc);
      if (missingDefault && expected !== "installed") {
        expect(existsSync(defaultAlias)).toBe(false);
      } else {
        expect(readFileSync(defaultAlias, "utf8")).toBe(
          missingDefault ? "26\n" : answer === "y" ? "v24.14.1\n" : "lts/*\n",
        );
      }
      if (answer !== undefined) {
        expect(readFileSync(join(home, "prompt"), "utf8")).toContain(
          missingDefault ? "create its currently unset default alias" : "pin default to v24.14.1",
        );
      }
      expect(readFileSync(join(systemBin, "node"), "utf8")).toContain(active);
      const calls = existsSync(join(home, "nvm-calls"))
        ? readFileSync(join(home, "nvm-calls"), "utf8")
        : "";
      expect(calls).not.toContain("use default");
      if (answer === "y") {
        expect(calls).toContain("install 26");
        if (!missingDefault) {
          expect(calls).toContain("alias default v24.14.1");
        }
      } else {
        expect(calls).not.toMatch(/install|^alias/m);
      }
      if (expected === "managed") {
        expect(calls).toContain(`use --silent ${managed}`);
      }
      if (location !== "home") {
        expect(existsSync(join(home, ".nvm"))).toBe(false);
      }
    },
  );

  it("installs Git through Homebrew when the macOS Git stub fails", () => {
    runSuccessfulInstall(`${strictInstaller}
      OS=macos
      real_git="$(type -P git)"
      ln -s "$(type -P false)" "$HOME/git"
      PATH="$HOME/bin:$HOME:$PATH"
      install_homebrew() { mkdir "$HOME/bin"; }
      brew() { [[ "$*" == "install git" ]] && ln -s "$real_git" "$HOME/bin/git"; }
      INSTALL_METHOD=npm check_git
      INSTALL_METHOD=git
      check_git || install_git
      git --version
    `);
  });

  it("stops when npm is missing even if Node.js is compatible", () => {
    const result = runInstallShell(`${strictInstaller}
      ln -s "${nodeExecutable}" "$HOME/node"
      ln -s "$(command -v cut)" "$HOME/cut"
      PATH="$HOME" NVM_DIR="" OS=linux INSTALL_METHOD=npm ensure_node
    `);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("Install npm");
  });

  it.each([
    ["24.21.0", ">=24.22.1 <25 || >=26.12.1", true],
    ["24.22.1", ">=24.22.1 <25 || >=26.12.1", false],
    ["24.21.0", ">=24.16.0 <25 || >=26.1.0", false],
    ["24.21.0", "", false],
    ["26.12.0", "", false],
    ["24.24.0", "", false],
    ["26.15.0", "", false],
    ["26.15.1", "", false],
    ["27.0.0-alpha.0.3.0", "", false],
    ["27.0.0-alpha.0.4.0", "", false],
  ])(
    "selects a package-compatible runtime for Node %s and engines %s",
    (version, engine, upgrade) => {
      const result = runSuccessfulInstall(`
      source "${SCRIPT_PATH}"
      bootstrap_gum_temp() { :; }; print_installer_banner() { :; }; print_gum_status() { :; }
      detect_os_or_die() { OS=linux; }; detect_openclaw_checkout() { return 1; }
      show_install_plan() { :; }; check_existing_openclaw() { return 1; }
      load_nvm_for_node_detection() { :; }; use_supported_nvm_node() { return 1; }
      promote_supported_node_binary() { return 1; }; install_homebrew() { :; }
      node_binary_has_safe_sqlite() { return 0; }
      node() { printf 'v%s\\n' "$fixture_version"; }
      npm() {
        [[ "$*" == 'view openclaw@extended-stable engines.node --fetch-timeout=5000 --fetch-retries=0 --global --no-json' ]] || exit 91
        [[ -n "$fixture_engine" ]] || return 1
        printf '%s\\n' "$fixture_engine"
      }
      install_node() { echo 'runtime upgraded'; fixture_version=26.15.1; }
      check_git() { return 0; }; fix_npm_permissions() { :; }
      prepare_git_wrapper_backup_for_npm() { :; }
      install_openclaw() { check_node; echo 'package install reached'; exit 0; }
      fixture_version='${version}' fixture_engine='${engine}'
      INSTALL_METHOD=npm OPENCLAW_VERSION=extended-stable
      main
    `);
      expect(result.stdout).toContain("package install reached");
      expect(result.stdout.includes("runtime upgraded")).toBe(upgrade);
      const warnings = result.stderr.match(/SECURITY WARNING:/g) ?? [];
      expect(warnings).toHaveLength(
        !upgrade &&
          ["24.21.0", "24.22.1", "26.12.0", "26.15.0", "27.0.0-alpha.0.3.0"].includes(version)
          ? 1
          : 0,
      );
      expect(result.stdout).not.toContain("SECURITY WARNING:");
      if (warnings.length) {
        if (version.startsWith("24.")) {
          expect(result.stderr).toContain("December 9, 2026");
          expect(result.stderr).not.toContain("CVE-2026-143945");
        } else {
          expect(result.stderr).toContain("JSON.parse memory corruption (CVE-2026-143945)");
        }
        expect(result.stderr).toContain(
          version.startsWith("27.")
            ? "Node 27.0.0-alpha.0.4.0+"
            : "Node 24.24.0+ on the 24.x line or Node 26.15.1+",
        );
        expect(result.stderr).toContain("Restart all affected Node.js processes after upgrading.");
      }
    },
  );

  it.each([
    ["main", ">=24.16.0 <25 || >=26.1.0", false],
    ["v2026.10.8", ">=24.22.1 <25 || >=26.12.1", true],
  ])("uses git %s engines before provisioning Node", (ref, engine, upgrade) => {
    const result = runSuccessfulInstall(`
      source "${SCRIPT_PATH}"
      bootstrap_gum_temp() { :; }; print_installer_banner() { :; }; print_gum_status() { :; }
      detect_os_or_die() { OS=linux; }; detect_openclaw_checkout() { return 1; }
      show_install_plan() { :; }; check_existing_openclaw() { return 1; }
      load_nvm_for_node_detection() { :; }; use_supported_nvm_node() { return 1; }
      promote_supported_node_binary() { return 1; }; install_homebrew() { :; }
      node_binary_has_safe_sqlite() { return 0; }
      node() { printf 'v%s\\n' "$fixture_version"; }
      npm() { return 1; }
      install_node() { echo 'runtime upgraded'; fixture_version=26.12.1; }
      check_git() { return 0; }; validate_git_checkout() { :; }
      clone_git_checkout_transactionally() { mkdir -p "$2/.git"; }
      git() { return 0; }
      resolve_git_openclaw_ref() { echo '${ref}'; }
      checkout_git_openclaw_ref() {
        printf '%s\\n' '{"engines":{"node":"${engine}"}}' > "$1/package.json"
      }
      ensure_pnpm() { check_node; echo 'git build reached'; exit 0; }
      fixture_version=24.21.0
      INSTALL_METHOD=git OPENCLAW_VERSION='${ref}' GIT_DIR="$HOME/checkout"
      main
    `);
    expect(result.stdout).toContain("git build reached");
    expect(result.stdout.includes("runtime upgraded")).toBe(upgrade);
  });

  it.each(["install.sh", "install-cli.sh"])(
    "checks canonical Node release labels in %s",
    (installer) => {
      const pkg = JSON.parse(readFileSync("package.json", "utf8")) as {
        engines?: { node?: string };
      };
      expect(pkg.engines?.node).toBe(">=24.16.0 <25 || >=26.1.0");
      const result = runSuccessfulInstall(
        [
          `source "scripts/${installer}"`,
          "set +e",
          'node() { printf "%s\\n" "$FAKE_NODE_VERSION"; }',
          ...NODE_RELEASE_VERSION_CASES.flatMap((version, index) => [
            `FAKE_NODE_VERSION=${JSON.stringify(version)}`,
            installer === "install.sh"
              ? "node_version_is_supported"
              : 'node_release_version_is_supported "$FAKE_NODE_VERSION"',
            `printf '${index}=%s\\n' "$?"`,
          ]),
          "exit 0",
        ].join("\n"),
        { TERM: "dumb", OPENCLAW_INSTALL_CLI_SH_NO_RUN: "1" },
      );
      for (const [index, version] of NODE_RELEASE_VERSION_CASES.entries()) {
        expect(result.stdout, version).toContain(
          `${index}=${isSupportedOpenClawNodeVersion(version) ? 0 : 1}`,
        );
      }
    },
  );

  it.each(
    [
      { version: "24.22.1", defect: "none", expected: 0 },
      { version: "24.22.1", defect: "text", expected: 1 },
      { version: "24.16.0+vendor.1", defect: "none", expected: 0 },
      { version: "26.1.0", defect: "none", expected: 0 },
      { version: "24.16.0", defect: "text", expected: 1 },
      { version: "24.15.0+vendor.1", defect: "none", expected: 1 },
      { version: "26.0.0+vendor.1", defect: "none", expected: 1 },
      { version: "24.22.1", defect: "blob", expected: 1 },
      { version: "24.22.1", defect: "json", expected: 1 },
    ].flatMap(({ version, defect, expected }) =>
      ["install.sh", "install-cli.sh"].map((installer) => ({
        version,
        defect,
        expected,
        installer,
      })),
    ),
  )(
    "requires the numeric floor and SQLite round trips in $installer for $version/$defect",
    ({ version, defect, expected, installer }) => {
      const tmp = tempDirs.make("openclaw-installer-sqlite-");
      const nodePath = join(tmp, "node");
      const npmPath = join(tmp, "npm");
      const fakeSqlite = `
      const originalRequire = require;
      class FakeDatabaseSync {
        exec() {}
        close() {}
        prepare(sql) {
          return {
            run: (text, blob, json) => { this.row = { text_value: text, blob_value: blob, json_value: json }; },
            get: () => {
              if (sql.includes("sqlite_version()")) return { version: "3.51.3" };
              const row = { ...this.row };
              if (process.env.SQLITE_DEFECT === "text") row.text_value = row.text_value.split("\\0")[0];
              if (process.env.SQLITE_DEFECT === "blob") row.blob_value = Buffer.from("a");
              if (process.env.SQLITE_DEFECT === "json") row.json_value = "{}";
              return row;
            }
          };
        }
      }
      require = (name) => name === "node:sqlite" ? { DatabaseSync: FakeDatabaseSync } : originalRequire(name);
    `;
      writeFileSync(
        nodePath,
        '#!/bin/bash\nif [[ "$1" == -v ]]; then printf "v%s\\n" "$FAKE_NODE_VERSION"; exit 0; fi\nexec "$REAL_NODE" -e "$FAKE_SQLITE_JS"$\'\\n\'"$2"\n',
      );
      writeFileSync(npmPath, "#!/bin/sh\nexit 0\n");
      chmodSync(nodePath, 0o755);
      chmodSync(npmPath, 0o755);
      const result = runSuccessfulInstall(
        `
        source "scripts/${installer}"
        PATH="$FIXTURE_ROOT:$PATH"
        NODE_PACKAGE_ENGINE=">=24.16.0 <25 || >=26.1.0"
        node_bin() { printf '%s/node' "$FIXTURE_ROOT"; }
        npm_bin() { printf '%s/npm' "$FIXTURE_ROOT"; }
        set +e
        ${installer === "install.sh" ? "node_binary_is_supported node" : "linked_node_is_usable"}
        printf 'verdict=%s\\n' "$?"
      `,
        {
          FIXTURE_ROOT: tmp,
          FAKE_NODE_VERSION: version,
          SQLITE_DEFECT: defect,
          REAL_NODE: nodeExecutable,
          FAKE_SQLITE_JS: fakeSqlite,
          OPENCLAW_INSTALL_CLI_SH_NO_RUN: "1",
        },
      );
      expect(result.stdout, `${installer}: ${result.stderr}`).toContain(`verdict=${expected}`);
      if (defect === "text") {
        expect(result.stderr).toContain("node:sqlite truncates TEXT at embedded NUL");
      }
      const powershellProbe = readFileSync("scripts/install.ps1", "utf8").match(
        /\$sqliteProbe = @'\n([\s\S]*?)\n'@/u,
      )?.[1];
      expect(powershellProbe).toBeDefined();
      const probe = spawnSync(nodeExecutable, ["-e", `${fakeSqlite}\n${powershellProbe}`], {
        encoding: "utf8",
        env: { ...process.env, SQLITE_DEFECT: defect },
      });
      expect(probe.status, probe.stderr).toBe(0);
      const probeResult: unknown = JSON.parse(probe.stdout);
      expect(probeResult).toMatchObject({
        available: true,
        version: "3.51.3",
        text: defect !== "text",
        blob: defect !== "blob",
        json: defect !== "json",
      });
    },
  );

  it("persists a supported Linux Node path before noninteractive shell guards", () => {
    const tmp = tempDirs.make("openclaw-install-linux-node-path-");
    const home = join(tmp, "home");
    const oldBin = join(tmp, "old/bin");
    const installedBin = join(tmp, "usr/bin");
    mkdirSync(home, { recursive: true });
    mkdirSync(oldBin, { recursive: true });
    mkdirSync(installedBin, { recursive: true });

    const oldNode = join(oldBin, "node");
    const installedNode = join(installedBin, "node");
    writeFileSync(
      join(home, ".bashrc"),
      [
        "case $- in",
        "  *i*) ;;",
        "  *) return ;;",
        "esac",
        `export PATH="${installedBin}:$PATH"`,
        "",
      ].join("\n"),
    );
    writeFileSync(
      oldNode,
      [
        "#!/usr/bin/env bash",
        'if [[ "${1:-}" == "-p" ]]; then echo "20 20"; exit 0; fi',
        'if [[ "${1:-}" == "-v" ]]; then echo "v20.20.0"; exit 0; fi',
        "",
      ].join("\n"),
    );
    writeFileSync(
      installedNode,
      [
        "#!/usr/bin/env bash",
        'if [[ "${1:-}" == "-p" ]]; then echo "24 15"; exit 0; fi',
        'if [[ "${1:-}" == "-v" ]]; then echo "v24.22.1"; exit 0; fi',
        "",
      ].join("\n"),
    );
    chmodSync(oldNode, 0o755);
    chmodSync(installedNode, 0o755);

    const result = runSuccessfulInstall(`${strictInstaller}
      SHELL=/bin/bash
      OS=linux
      HOME=${JSON.stringify(home)}
      PATH=${JSON.stringify(`${oldBin}:${installedBin}:/usr/bin:/bin`)}
      ui_info() { :; }
      promote_supported_node_binary
      printf 'first=%s\\n' "$(sed -n '1p' "$HOME/.bashrc")"
      HOME=${JSON.stringify(home)} PATH=${JSON.stringify(`${oldBin}:${installedBin}:/usr/bin:/bin`)} bash -c 'source_rc() { . "$HOME/.bashrc"; }; source_rc; printf "node=%s\\n" "$(command -v node)"'
    `);
    expect(result.stdout).toContain(`first=export PATH="${installedBin}:$PATH"`);
    expect(result.stdout).toContain(`node=${installedNode}`);
  });

  it("stops cleanly when only a cached nvm command was detected", () => {
    const result = runInstallShell(
      `${strictInstaller}
      NO_PROMPT=1
      unset -f nvm || :
      hash -p /usr/bin/true nvm
      load_nvm_for_node_detection
      [[ "$NVM_DETECTED" == 1 ]] || exit 97
      if command -v nvm >/dev/null 2>&1; then exit 98; fi
      install_node_with_existing_nvm`,
      { PATH: "/usr/bin:/bin", NVM_DIR: undefined },
    );
    const output = result.stdout + result.stderr;
    expect(result.status, output).toBe(1);
    expect(output).toContain("The nvm command is no longer available");
    expect(output).toContain("Rerun the installer to resume Node.js setup.");
    expect(output).toContain("Installation stopped without changing Node.js or npm settings");
    expect(output).not.toMatch(/unbound variable|settings listed below|unset NVM_DIR/);
  });

  it("preserves an unused nvm directory and reports the detected profiles without sourcing them", () => {
    const home = tempDirs.make("openclaw-install-nvm-traces-");
    const zdot = join(home, "zsh config");
    mkdirSync(join(home, ".nvm"));
    mkdirSync(zdot);
    const profile = join(zdot, ".zprofile");
    const hook = 'export NVM_DIR="$HOME/.nvm"\nexit 93\n';
    writeFileSync(profile, hook);
    writeFileSync(join(home, ".bashrc"), "# source nvm.sh\n");
    const result = runInstallShell(
      `${strictInstaller}
      NO_PROMPT=1
      load_nvm_for_node_detection
      install_node_with_existing_nvm`,
      { HOME: home, PATH: "/usr/bin:/bin", NVM_DIR: "", ZDOTDIR: zdot },
    );
    const output = result.stdout + result.stderr;
    expect(result.status, output).toBe(1);
    expect(output).toContain("~/.nvm");
    expect(output).toContain(profile);
    expect(output).not.toContain(".bashrc");
    expect(output).not.toMatch(/unset NVM_DIR|nvm (?:install|use) /);
    expect(readFileSync(profile, "utf8")).toBe(hook);
    expect(readdirSync(join(home, ".nvm"))).toEqual([]);
  });

  it("preserves npm settings until a stale nvm export is cleared", () => {
    const home = tempDirs.make("openclaw-install-nvm-prefix-");
    const npmrc = join(home, ".npmrc");
    writeFileSync(npmrc, "fund=false\n");
    const prefixScript = `${strictInstaller}
      OS=linux
      NO_PROMPT=1
      npm() {
        case "$*" in
          'config get prefix --global') printf '%s' "$HOME/missing-system-prefix" ;;
          'config set prefix'*) printf 'prefix=%s\\n' "$4" >> "$HOME/.npmrc" ;;
          *) return 1 ;;
        esac
      }
      load_nvm_for_node_detection
      fix_npm_permissions`;
    const env = { HOME: home, PATH: "/usr/bin:/bin", SHELL: "/bin/bash" };
    const stale = runInstallShell(prefixScript, { ...env, NVM_DIR: join(home, "removed-nvm") });
    const output = stale.stdout + stale.stderr;
    expect(stale.status, output).toBe(1);
    expect(output).toContain("the active npm prefix is not writable");
    expect(output).toContain("unset NVM_DIR");
    expect(output).toContain("~/.npm-global");
    expect(output).not.toMatch(/nvm (?:install|use) |resume Node.js setup/);
    expect(readFileSync(npmrc, "utf8")).toBe("fund=false\n");
    expect(existsSync(join(home, ".npm-global"))).toBe(false);

    const retry = runSuccessfulInstall(prefixScript, { ...env, NVM_DIR: undefined });
    expect(retry.stdout).toContain("npm configured for user installs");
    expect(readFileSync(npmrc, "utf8")).toBe(`fund=false\nprefix=${join(home, ".npm-global")}\n`);
  });

  it.each(["success", "mkdir", "config"] as const)(
    "redirects an unwritable npm prefix only after successful setup: %s",
    (failure) => {
      const tmp = tempDirs.make("openclaw-install-npm-prefix-");
      const home = join(tmp, "home");
      const events = join(tmp, "events.log");
      mkdirSync(home, { recursive: true });
      if (failure === "mkdir") {
        writeFileSync(join(home, ".npm-global"), "existing user file");
      }
      writeFileSync(
        join(home, ".bashrc"),
        'case $- in\n  *i*) ;;\n  *) return ;;\nesac\nexport PATH="$HOME/.npm-global/bin:$PATH"\n',
      );

      const result = runInstallShell(`${strictInstaller}
      SHELL=/bin/bash
      OS=linux
      HOME=${JSON.stringify(home)}
      PATH=/usr/bin:/bin
      prefix=${JSON.stringify(join(tmp, "root-owned-prefix"))}
      events=${JSON.stringify(events)}
      npm() {
        if [[ "$1" == "config" && "$2" == "get" && "$3" == "prefix" ]]; then
          printf '%s\\n' "$prefix"
          return 0
        fi
        if [[ "$1" == "config" && "$2" == "set" && "$3" == "prefix" ]]; then
          printf 'npm-set:%s\\n' "$4" >> "$events"
          ${failure === "config" ? "return 73" : ""}
          return 0
        fi
        return 1
      }
      ui_info() { printf 'info:%s\\n' "$*" >> "$events"; }
      ui_warn() { printf 'warn:%s\\n' "$*" >> "$events"; }
      ui_success() { printf 'success:%s\\n' "$*" >> "$events"; }
      fix_npm_permissions || exit 1
      cat "$events"
      printf 'first=%s\\n' "$(sed -n '1p' "$HOME/.bashrc")"
      HOME=${JSON.stringify(home)} PATH=/usr/bin:/bin bash -c 'source_rc() { . "$HOME/.bashrc"; }; source_rc; printf "path=%s\\n" "\${PATH%%:*}"'
    `);

      if (failure !== "success") {
        expect(result.status, result.stdout + result.stderr).toBe(1);
        const recorded = readFileSync(events, "utf8");
        expect(recorded).not.toContain("success:");
        expect(recorded).not.toContain("Avoid sudo npm i -g");
        expect(readFileSync(join(home, ".bashrc"), "utf8")).toMatch(/^case \$-/);
        if (failure === "mkdir") {
          expect(recorded).not.toContain("npm-set:");
          expect(readFileSync(join(home, ".npm-global"), "utf8")).toBe("existing user file");
        }
        return;
      }
      expect(result.status).toBe(0);
      const lines = result.stdout.trim().split("\n");
      const warningIndex = lines.findIndex((line) =>
        line.includes("The installer will switch npm's user prefix"),
      );
      const npmSetIndex = lines.findIndex((line) => line.startsWith("npm-set:"));
      const noSudoWarningIndex = lines.findIndex((line) => line.includes("Avoid sudo npm i -g"));
      expect(warningIndex).toBeGreaterThanOrEqual(0);
      expect(npmSetIndex).toBeGreaterThan(warningIndex);
      expect(noSudoWarningIndex).toBeGreaterThan(npmSetIndex);
      expect(result.stdout).toContain("npm global prefix is not writable");
      expect(result.stdout).toContain("npm normally writes that setting to ~/.npmrc");
      expect(result.stdout).toContain("npm i -g openclaw@latest");
      expect(result.stdout).toContain("using this user prefix");
      expect(result.stdout).not.toContain("has been saved");
      expect(result.stdout).toContain('first=export PATH="$HOME/.npm-global/bin:$PATH"');
      expect(result.stdout).toContain(`path=${home}/.npm-global/bin`);
    },
  );

  it.each([
    { shell: "bash", profiles: [".bashrc", ".profile"], absent: [".zshrc", ".zprofile"] },
    { shell: "zsh", profiles: [".zshrc", ".zprofile"], absent: [".bashrc", ".profile"] },
    {
      shell: "zsh",
      zdotdir: ".config/zsh profiles 'quoted'",
      profiles: [".zshrc", ".zprofile"],
      absent: [".zshrc", ".zprofile", ".bashrc", ".profile"],
    },
    { shell: "fish", profiles: [".config/fish/conf.d/openclaw.fish"], absent: [".bashrc"] },
  ] as const)(
    "persists a fresh Git install for $shell (ZDOTDIR=$zdotdir)",
    ({ shell, profiles, absent, zdotdir }) => {
      const home = join(tempDirs.make("openclaw-install-shell-path-"), "home");
      const bin = join(home, ".local", "bin");
      const profileDir = zdotdir ? join(home, zdotdir) : home;
      mkdirSync(bin, { recursive: true });
      writeFileSync(join(bin, "openclaw"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      const env = {
        HOME: home,
        ZDOTDIR: zdotdir ? profileDir : undefined,
        XDG_CONFIG_HOME: undefined,
        PATH: "/usr/bin:/bin",
        SHELL: `/bin/${shell}`,
        BASH_ENV: "",
        ENV: "",
      };
      const persist = runInstallShell(
        `source "${SCRIPT_PATH}"; ensure_user_local_bin_on_path; ensure_user_local_bin_on_path`,
        env,
      );
      expect(persist.status, persist.stdout + persist.stderr).toBe(0);
      for (const profile of profiles) {
        expect(readFileSync(join(profileDir, profile), "utf8")).toBe(
          shell === "fish"
            ? 'fish_add_path -- "$HOME/.local/bin"\n'
            : 'export PATH="$HOME/.local/bin:$PATH"\n',
        );
      }
      for (const profile of absent) {
        expect(existsSync(join(home, profile))).toBe(false);
      }
      const warning = runInstallShell(
        `source "${SCRIPT_PATH}"; warn_shell_path_missing_dir "$HOME/.local/bin" "user-local bin dir"`,
        env,
      );
      expect(warning.status).toBe(0);
      expect(warning.stdout).toContain("PATH missing user-local bin dir");
      expect(warning.stdout).toContain(
        `If your shell reads ${join(profileDir, profiles[0])} and it adds this directory to PATH`,
      );
      expect(warning.stdout).not.toContain("PATH updated in");
      if (shell === "fish") {
        expect(warning.stdout).toContain(`set -gx PATH "${bin}" $PATH`);
      }
      const executable = runInstallShell(`command -v ${shell}`).stdout.trim();
      const commands =
        shell === "bash"
          ? [
              ["-ic", "printf 'openclaw-path=%s\\n' \"$(command -v openclaw)\""],
              ["--noprofile", "--norc", "-c", '. "$HOME/.profile"; command -v openclaw'],
            ]
          : shell === "zsh"
            ? [
                ["-ic", "command -v openclaw"],
                ["-lic", "command -v openclaw"],
              ]
            : [["-lc", "command -v openclaw"]];
      for (const args of executable ? commands : []) {
        const fresh = spawnSync(executable, args, { encoding: "utf8", env });
        expect(fresh.status, fresh.stdout + fresh.stderr).toBe(0);
        expect(
          shell === "bash" && args[0] === "-ic"
            ? fresh.stdout.match(/^openclaw-path=(.*)$/m)?.[1]
            : fresh.stdout.trim(),
        ).toBe(join(bin, "openclaw"));
      }
    },
  );

  it("updates existing startup files for dual-shell users", () => {
    const tmp = tempDirs.make("openclaw-install-dual-shell-path-");
    const home = join(tmp, "home");
    const collisionTarget = join(tmp, "collision-target");
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, ".bash_profile"), "# bash login\n");
    writeFileSync(join(home, ".zshrc"), "# zsh interactive\n");
    chmodSync(join(home, ".bash_profile"), 0o600);
    chmodSync(join(home, ".zshrc"), 0o600);
    writeFileSync(collisionTarget, "do not replace\n");
    symlinkSync(collisionTarget, join(home, ".bash_profile.openclaw-tmp"));

    runSuccessfulInstall(
      `source "${SCRIPT_PATH}"; ensure_user_local_bin_on_path; ensure_user_local_bin_on_path`,
      {
        HOME: home,
        PATH: "/usr/bin:/bin",
        SHELL: "/bin/bash",
      },
    );
    for (const rc of [".bashrc", ".bash_profile", ".zshrc"]) {
      const path = join(home, rc);
      expect(readFileSync(path, "utf8").match(/^export PATH=/gm)).toHaveLength(1);
      if (rc !== ".bashrc") {
        expect(statSync(path).mode & 0o777).toBe(0o600);
      }
    }
    expect(readFileSync(collisionTarget, "utf8")).toBe("do not replace\n");
    expect(readdirSync(home).filter((name) => name.includes(".openclaw-tmp."))).toEqual([]);
    expect(existsSync(join(home, ".profile"))).toBe(false);
    expect(existsSync(join(home, ".zprofile"))).toBe(false);
  });

  it.each([false, true])(
    "selects the first readable Bash login profile (dangling=%s)",
    (dangling) => {
      const tmp = tempDirs.make("openclaw-install-bash-precedence-");
      const home = join(tmp, "home");
      mkdirSync(home, { recursive: true });
      if (dangling) {
        symlinkSync("missing-profile", join(home, ".bash_profile"));
        writeFileSync(join(home, ".bash_login"), "# readable fallback\n");
      } else {
        for (const rc of [".bash_profile", ".bash_login", ".profile"]) {
          writeFileSync(join(home, rc), `# ${rc}\n`);
        }
      }
      runSuccessfulInstall(`source "${SCRIPT_PATH}"; ensure_user_local_bin_on_path`, {
        HOME: home,
        PATH: "/usr/bin:/bin",
        SHELL: "/bin/bash",
      });
      if (dangling) {
        expect(lstatSync(join(home, ".bash_profile")).isSymbolicLink()).toBe(true);
        expect(existsSync(join(home, "missing-profile"))).toBe(false);
        expect(readFileSync(join(home, ".bash_login"), "utf8")).toContain(".local/bin");
        expect(existsSync(join(home, ".profile"))).toBe(false);
      } else {
        expect(readFileSync(join(home, ".bash_profile"), "utf8")).toContain(".local/bin");
        expect(readFileSync(join(home, ".bash_login"), "utf8")).toBe("# .bash_login\n");
        expect(readFileSync(join(home, ".profile"), "utf8")).toBe("# .profile\n");
      }
    },
  );

  it
    .runIf(
      process.getuid?.() !== 0 ||
        spawnSync("setpriv", ["--version"], { encoding: "utf8" }).status === 0,
    )
    .each([false, true])("preserves a read-only profile with readable=%s", (readable) => {
    const tmp = tempDirs.make("openclaw-install-profile-mode-");
    const home = join(tmp, "home");
    const profile = join(home, readable ? ".profile" : ".bash_profile");
    mkdirSync(home, { recursive: true });
    writeFileSync(profile, readable ? "# readonly profile\n" : "# unreadable\n");
    if (!readable) {
      writeFileSync(join(home, ".bash_login"), "# readable fallback\n");
    }
    chmodSync(profile, readable ? 0o400 : 0o000);
    try {
      const shellScript = `${readable ? "" : '[[ ! -r "$HOME/.bash_profile" ]] || { echo "Fixture profile remains readable" >&2; exit 90; }; '}source "${SCRIPT_PATH}"; ${
        readable
          ? 'persist_path_line_to_profile "$HOME/.profile" \'export PATH="$HOME/.local/bin:$PATH"\''
          : "ensure_user_local_bin_on_path"
      }`;
      const env = {
        HOME: home,
        PATH: "/usr/bin:/bin",
        ...(!readable ? { SHELL: "/bin/bash" } : {}),
      };
      const spawnOptions = {
        encoding: "utf8" as const,
        env: { ...process.env, ...env, BASH_ENV: "", ENV: "", OPENCLAW_INSTALL_SH_NO_RUN: "1" },
      };
      let dropReadCapabilities = false;
      if (!readable && process.platform === "linux" && process.getuid?.() !== 0) {
        const probe = runInstallShell('[[ -r "$HOME/.bash_profile" ]]', env);
        expect(probe.error).toBeUndefined();
        expect([0, 1], probe.stderr).toContain(probe.status);
        dropReadCapabilities = probe.status === 0;
      }
      let result: SpawnSyncReturns<string>;
      if (process.getuid?.() === 0) {
        chmodSync(tmp, 0o755);
        chownSync(home, 65534, 65534);
        chownSync(profile, 65534, 65534);
        if (!readable) {
          chownSync(join(home, ".bash_login"), 65534, 65534);
        }
        result = spawnSync(
          "setpriv",
          ["--reuid=65534", "--regid=65534", "--clear-groups", "bash", "-c", shellScript],
          spawnOptions,
        );
      } else if (dropReadCapabilities) {
        result = spawnSync(
          "setpriv",
          [
            "--inh-caps=-dac_read_search,-dac_override",
            "--ambient-caps=-dac_read_search,-dac_override",
            "/bin/bash",
            "--noprofile",
            "--norc",
            "-c",
            shellScript,
          ],
          spawnOptions,
        );
      } else {
        result = runInstallShell(shellScript, env);
      }
      expect(result.status, result.stderr).toBe(0);
      if (readable) {
        expect(readFileSync(profile, "utf8")).toBe(
          'export PATH="$HOME/.local/bin:$PATH"\n# readonly profile\n',
        );
        expect(statSync(profile).mode & 0o777).toBe(0o400);
      } else {
        chmodSync(profile, 0o600);
        expect(readFileSync(profile, "utf8")).toBe("# unreadable\n");
        expect(readFileSync(join(home, ".bash_login"), "utf8")).toContain(".local/bin");
        expect(existsSync(join(home, ".profile"))).toBe(false);
      }
    } finally {
      chmodSync(profile, 0o600);
      rmSync(tmp, { force: true, recursive: true });
    }
  });

  it.each([true, false])("handles a profile symlink contained in HOME=%s", (contained) => {
    const tmp = tempDirs.make("openclaw-install-profile-link-");
    const home = join(tmp, "home");
    const managed = contained
      ? join(home, ".config", "shell", "profile")
      : join(tmp, "outside-profile");
    mkdirSync(join(home, ".config", "shell"), { recursive: true });
    writeFileSync(managed, contained ? "# managed profile\n" : "# untouched\n");
    chmodSync(managed, 0o600);
    symlinkSync(contained ? ".config/shell/profile" : managed, join(home, ".profile"));

    const result = runSuccessfulInstall(
      `set -e; source "${SCRIPT_PATH}"; ensure_user_local_bin_on_path; ${contained ? "ensure_user_local_bin_on_path" : "printf 'installer-continued\\n'"}`,
      { HOME: home, PATH: "/usr/bin:/bin", SHELL: "/bin/bash" },
    );
    expect(lstatSync(join(home, ".profile")).isSymbolicLink()).toBe(true);
    if (contained) {
      expect(readFileSync(managed, "utf8").match(/^export PATH=/gm)).toHaveLength(1);
      expect(statSync(managed).mode & 0o777).toBe(0o600);
      expect(
        readdirSync(join(home, ".config", "shell")).filter((name) => name.includes("tmp")),
      ).toEqual([]);
    } else {
      expect(result.stdout + result.stderr).toContain("Refusing profile symlink outside your home");
      expect(result.stdout).toContain("installer-continued");
      expect(readFileSync(managed, "utf8")).toBe("# untouched\n");
    }
  });

  it("refuses to create a Fish profile through a parent symlink outside HOME", () => {
    const tmp = tempDirs.make("openclaw-install-fish-parent-link-");
    const home = join(tmp, "home");
    const outside = join(tmp, "outside");
    mkdirSync(home, { recursive: true });
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, join(home, ".config"));

    const result = runInstallShell(
      `source "${SCRIPT_PATH}"; persist_shell_path_prepend "$HOME/.local/bin" '$HOME/.local/bin'`,
      { HOME: home, PATH: "/usr/bin:/bin", SHELL: "/usr/bin/fish" },
    );

    expect(result.status).toBe(1);
    expect(result.stdout + result.stderr).toContain(
      "Refusing shell profile parent outside your home",
    );
    expect(existsSync(join(outside, "fish", "conf.d", "openclaw.fish"))).toBe(false);
  });

  it("leaves a profile intact and reports failure when its metadata copy fails", () => {
    const tmp = tempDirs.make("openclaw-install-profile-copy-failure-");
    const home = join(tmp, "home");
    const profile = join(home, ".profile");
    mkdirSync(home, { recursive: true });
    writeFileSync(profile, "# original profile\n");
    chmodSync(profile, 0o600);
    const originalInode = statSync(profile).ino;

    const result = runSuccessfulInstall(
      [
        `source "${SCRIPT_PATH}"`,
        "cp() { return 73; }",
        `if ! persist_path_line_to_profile ${JSON.stringify(profile)} 'export PATH="$HOME/.local/bin:$PATH"'; then`,
        "  printf 'installer-reported-failure\\n'",
        "else",
        "  exit 90",
        "fi",
      ].join("\n"),
      { HOME: home, PATH: "/usr/bin:/bin", SHELL: "/bin/bash" },
    );
    expect(result.stdout + result.stderr).toContain("Failed to copy shell profile");
    expect(result.stdout).toContain("installer-reported-failure");
    expect(readFileSync(profile, "utf8")).toBe("# original profile\n");
    expect(statSync(profile).ino).toBe(originalInode);
  });

  it("updates a Bash login profile after refusing the interactive profile", () => {
    const tmp = tempDirs.make("openclaw-install-refused-bashrc-");
    const home = join(tmp, "home");
    mkdirSync(join(home, ".bashrc"), { recursive: true });
    writeFileSync(join(home, ".profile"), "# login profile\n");

    const result = runInstallShell(
      `source "${SCRIPT_PATH}"; persist_shell_path_prepend "$HOME/.local/bin" '$HOME/.local/bin'`,
      { HOME: home, PATH: "/usr/bin:/bin", SHELL: "/bin/bash" },
    );

    expect(result.status).toBe(1);
    expect(result.stdout + result.stderr).toContain("Refusing non-regular shell profile");
    expect(readFileSync(join(home, ".profile"), "utf8")).toBe(
      'export PATH="$HOME/.local/bin:$PATH"\n# login profile\n',
    );
  });

  it.each(["/bin/tcsh"])("does not mutate profiles for unknown SHELL=%s", (shell) => {
    const tmp = tempDirs.make("openclaw-install-unknown-shell-");
    const home = join(tmp, "home");
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, ".profile"), "# untouched\n");

    const result = runSuccessfulInstall(`source "${SCRIPT_PATH}"; ensure_user_local_bin_on_path`, {
      HOME: home,
      PATH: "/usr/bin:/bin",
      SHELL: shell,
    });
    expect(result.stdout).toContain("PATH was not persisted");
    expect(result.stdout).toContain("Fish: fish_add_path --");
    expect(readFileSync(join(home, ".profile"), "utf8")).toBe("# untouched\n");
    expect(existsSync(join(home, ".bashrc"))).toBe(false);
  });

  it.each([false, true])(
    "keeps the final shell handoff actionable (PATH ready=%s)",
    (pathReady) => {
      const home = tempDirs.make("install-final home-");
      const binDir = join(home, "npm prefix", "bin");
      mkdirSync(binDir, { recursive: true });
      const cliPath = join(binDir, "openclaw");
      writeFileSync(
        cliPath,
        [
          "#!/bin/sh",
          'case "$*" in',
          "  --version) printf '%s\\n' '2026.11.5' ;;",
          "  doctor*) printf '%s\\n' 'doctor-fixture-complete' ;;",
          "  'onboard --help') printf '%s\\n' 'onboard-fixture-help' ;;",
          "  'daemon status --no-probe --json') printf '%s\\n' '{\"service\":{\"loaded\":false}}' ;;",
          "  'plugins update'*) exit 0 ;;",
          "  'dashboard --help') exit 1 ;;",
          "  *) exit 64 ;;",
          "esac",
          "",
        ].join("\n"),
      );
      chmodSync(cliPath, 0o755);
      const originalPath = pathReady ? `${binDir}:/usr/bin:/bin` : "/usr/bin:/bin";
      const provisioningMocks = [
        "bootstrap_gum_temp",
        "print_installer_banner",
        "print_gum_status",
        "show_install_plan",
        "ensure_node",
        "check_git",
        "fix_npm_permissions",
        "prepare_git_wrapper_backup_for_npm",
        "install_openclaw",
        "retire_git_wrapper_after_npm_install",
        "warn_duplicate_openclaw_global_installs",
      ]
        .map((name) => `${name}() { :; }`)
        .join("\n");

      for (const configPresent of [false, true]) {
        const result = runInstallShell(
          [
            `source ${JSON.stringify(SCRIPT_PATH)}`,
            'export HOME="$FIXTURE_HOME"',
            'export PATH="$FIXTURE_BIN:$PATH"',
            'ORIGINAL_PATH="$FIXTURE_ORIGINAL_PATH"',
            "INSTALL_METHOD=npm",
            "NO_ONBOARD=1",
            "NO_PROMPT=1",
            "VERIFY_INSTALL=1",
            provisioningMocks,
            "detect_os_or_die() { OS=linux; }",
            "detect_openclaw_checkout() { return 1; }",
            "check_existing_openclaw() { return 1; }",
            'npm_global_bin_dir() { printf "%s\\n" "$FIXTURE_BIN"; }',
            `has_openclaw_config() { return ${configPresent ? 0 : 1}; }`,
            "refresh_gateway_service_if_loaded() { :; }",
            "main 2>&1",
          ].join("\n"),
          {
            SHELL: "/bin/bash",
            NVM_DIR: "",
            FIXTURE_HOME: home,
            FIXTURE_BIN: binDir,
            FIXTURE_ORIGINAL_PATH: originalPath,
          },
        );
        const output = stripVTControlCharacters(`${result.stdout}\n${result.stderr}`);
        expect(result.status, output).toBe(0);
        const summary = pathReady
          ? "OpenClaw installed successfully"
          : "Installed; one shell setup step remains";
        expect(output).toContain(summary);
        if (pathReady) {
          expect(output).not.toContain("Installed; one shell setup step remains");
          expect(output).not.toContain("export PATH=");
        } else {
          expect(output).not.toContain("OpenClaw installed successfully");
          expect(output).toContain(binDir);
          const repair = output.match(/For this shell, run:\n {4}(.+)/)?.[1];
          expect(repair, output).toBeTruthy();
          const repaired = runInstallShell(`${repair}; openclaw --version`, {
            HOME: home,
            PATH: originalPath,
          });
          expect(repaired.status, repaired.stdout + repaired.stderr).toBe(0);
          expect(repaired.stdout).toContain("2026.11.5");
          expect(output.lastIndexOf("export PATH=")).toBeGreaterThan(output.indexOf(summary));
        }
        if (configPresent) {
          expect(output).toContain("Doctor complete");
          expect(output.indexOf(summary)).toBeGreaterThan(output.indexOf("Doctor complete"));
        } else {
          const handoff = output.match(/Skipping onboard \(requested\); run (.+) onboard later/);
          expect(handoff, output).not.toBeNull();
          const help = runInstallShell(`${handoff![1]} onboard --help`, {
            HOME: home,
            PATH: originalPath,
          });
          expect(help.status, `${help.stdout}\n${help.stderr}`).toBe(0);
          expect(help.stdout).toContain("onboard-fixture-help");
        }
      }
    },
  );

  it("uses a quoted absolute openclaw path in follow-up commands when npm bin is not on the original PATH", () => {
    const tmp = tempDirs.make("openclaw-install-command-");
    const npmBin = join(tmp, "npm bin");
    const staleBin = join(tmp, "stale-bin");
    const visibleBin = join(tmp, "visible-bin");
    mkdirSync(npmBin, { recursive: true });
    mkdirSync(staleBin, { recursive: true });
    mkdirSync(visibleBin, { recursive: true });
    const openclawBin = join(npmBin, "openclaw");
    const staleOpenclawBin = join(staleBin, "openclaw");
    writeFileSync(openclawBin, "#!/bin/sh\nexit 0\n");
    writeFileSync(staleOpenclawBin, "#!/bin/sh\nexit 0\n");
    chmodSync(openclawBin, 0o755);
    chmodSync(staleOpenclawBin, 0o755);

    const result = runSuccessfulInstall(`${strictInstaller}
      ORIGINAL_PATH=${JSON.stringify(`${visibleBin}:/usr/bin:/bin`)}
      printf 'missing=%s\\n' "$(openclaw_command_for_user "${openclawBin}")"
      ORIGINAL_PATH=${JSON.stringify(`${npmBin}:${visibleBin}:/usr/bin:/bin`)}
      printf 'present=%s\\n' "$(openclaw_command_for_user "${openclawBin}")"
      ORIGINAL_PATH=${JSON.stringify(`${staleBin}:${npmBin}:/usr/bin:/bin`)}
      printf 'shadowed=%s\\n' "$(openclaw_command_for_user "${openclawBin}")"
    `);
    expect(result.stdout).toContain(`missing=${openclawBin.replace(/ /g, "\\ ")}`);
    expect(result.stdout).toContain("present=openclaw");
    expect(result.stdout).toContain(`shadowed=${openclawBin.replace(/ /g, "\\ ")}`);
  });

  it("prefers the binary owned by the completed install method over stale PATH entries", () => {
    const tmp = tempDirs.make("openclaw-install-selected-bin-");
    const home = join(tmp, "home");
    const npmBin = join(tmp, "npm-bin");
    const staleBin = join(tmp, "stale-bin");
    const gitBin = join(home, ".local", "bin");
    mkdirSync(npmBin, { recursive: true });
    mkdirSync(staleBin, { recursive: true });
    mkdirSync(gitBin, { recursive: true });
    for (const bin of [
      join(npmBin, "openclaw"),
      join(staleBin, "openclaw"),
      join(gitBin, "openclaw"),
    ]) {
      writeFileSync(bin, "#!/bin/sh\nexit 0\n");
      chmodSync(bin, 0o755);
    }

    const result = runSuccessfulInstall(
      `
        set -euo pipefail
        source "${SCRIPT_PATH}"
        INSTALL_METHOD=git
        printf 'git=%s\\n' "$(resolve_installed_openclaw_bin)"
        INSTALL_METHOD=npm
        npm_global_bin_dir() { printf '%s\\n' "${npmBin}"; }
        printf 'npm=%s\\n' "$(resolve_installed_openclaw_bin)"
      `,
      {
        HOME: home,
        PATH: `${staleBin}:${process.env.PATH ?? ""}`,
      },
    );
    expect(result.stdout).toContain(`git=${join(gitBin, "openclaw")}`);
    expect(result.stdout).toContain(`npm=${join(npmBin, "openclaw")}`);
  });

  it("requires an RPC reply only when the visible Gateway is the install target", () => {
    const tmp = tempDirs.make("openclaw-install-gateway-guidance-");
    const currentBin = join(tmp, "current bin");
    const staleBin = join(tmp, "stale-bin");
    mkdirSync(currentBin, { recursive: true });
    mkdirSync(staleBin, { recursive: true });
    const openclawBin = join(currentBin, "openclaw");
    writeFileSync(
      openclawBin,
      `#!/bin/sh
case "$*" in
  'daemon status --no-probe --json') printf '{"service":{"loaded":true,"targetRole":"%s","runtime":{"state":"active"}}}' "$SERVICE_ROLE" ;;
  'gateway install '*) touch "$0.$SERVICE_ROLE" ;;
  'daemon status --json') exec sleep 10 ;;
  'gateway status --deep --require-rpc') exit 1 ;;
esac
`,
    );
    writeFileSync(join(staleBin, "openclaw"), "#!/bin/sh\nexit 0\n");
    chmodSync(openclawBin, 0o755);
    chmodSync(join(staleBin, "openclaw"), 0o755);

    const verify = (role: string) =>
      runInstallShell(
        `${strictInstaller}
      OPENCLAW_BIN=${JSON.stringify(openclawBin)}
      ORIGINAL_PATH=${JSON.stringify(`${staleBin}:${currentBin}:/usr/bin:/bin`)}
      VERIFY_INSTALL=1
      OPENCLAW_INSTALL_PROBE_TIMEOUT_SECONDS=1
      refresh_gateway_service_if_loaded
      verify_installation true
    `,
        { SERVICE_ROLE: role },
      );

    const result = verify("target");
    const quotedBin = openclawBin.replace(/ /g, "\\ ");
    expect(result.status).toBe(1);
    expect(result.stdout).not.toContain(`Run: ${quotedBin} gateway restart`);
    expect(result.stdout).toContain(`Run: ${quotedBin} gateway status --deep --require-rpc`);

    const diagnostic = verify("diagnostic-only");
    expect(diagnostic.status, diagnostic.stdout + diagnostic.stderr).toBe(0);
    expect(existsSync(`${openclawBin}.diagnostic-only`)).toBe(false);
  });

  it("updates a running Git release before replacing the CLI and checks the serving build", () => {
    const installer = join(tempDirs.make("standalone-git-"), "install.sh");
    writeFileSync(installer, script);
    const result = runSuccessfulInstall(`
      source "${installer}"
      export OPENCLAW_STATE_DIR="$(cd "$HOME" && pwd -P)/.openclaw"
      prefix="$OPENCLAW_STATE_DIR/git-install"
      export release="$prefix/releases/selected/openclaw"
      launcher="$(node --import tsx --input-type=module -e 'import { writeLauncher } from "./src/update/launcher.ts"; console.log(await writeLauncher(process.argv[1]))' "$prefix")"
      repo="$HOME/checkout"
      git init -q -b primary "$HOME/source"
      git -C "$HOME/source" -c user.name=test -c user.email=test@example.invalid commit --allow-empty -qm base
      git -C "$HOME/source" worktree add -q --detach "$repo"
      git -C "$repo" worktree add -q --detach "$release"
      git -C "$repo" -c user.name=test -c user.email=test@example.invalid commit --allow-empty -qm target
      OPENCLAW_VERSION="$(git -C "$repo" rev-parse HEAD)"
      git -C "$repo" checkout -q --detach HEAD^
      ln -s "$release" "$prefix/openclaw"
      trial() { printf '{"v":2,"phase":"committed","target":"releases/selected/openclaw","previous":"%s"}' "$1" > "$prefix/releases/.trial"; }
      trial "$repo"
      mkdir -p "$release/dist" "$HOME/.local/bin"
      ln -s "$PWD"/{node_modules,packages,tsconfig.json} "$release/"
      mkdir -p "$release/src/daemon"
      echo '{"type":"module"}' > "$release/src/daemon/package.json"
      ln -s "$PWD"/src/{update,infra,state} "$release/src/"
      ln -s "$PWD/src/daemon/service-layout.ts" "$release/src/daemon/"
      cat > "$release/src/daemon/launchd.ts" <<'SAVED'
import fs from "node:fs";
export function readLaunchAgentProgramArguments(env, options) {
  options.onEffectiveExecutable(env.serviceNode);
  return JSON.parse(fs.readFileSync(env.release + "/saved.json", "utf8"));
}
SAVED
      printf '{"commit":"%s","buildId":"old"}' "$(git -C "$release" rev-parse HEAD)" > "$release/dist/build-info.json"
      cat > "$release/dist/entry.js" <<'JS'
const root = process.env.release, fs = require("node:fs");
const [command, flag, commit] = process.argv.slice(2);
if (command === "update" && flag === "--sha") {
  if (process.argv0 !== process.env.serviceNode) throw Error("Wrong service runtime");
  if (process.env.refuse) process.exit(1);
  require("node:child_process").execFileSync("git", ["-C", root, "update-ref", "refs/remotes/origin/release-fix", "HEAD"]);
  fs.writeFileSync(root + "/dist/build-info.json", JSON.stringify({commit, buildId:"selected"}));
} else {
  const service = {loaded:true, runtime:{status:process.env.fixtureRuntime || "running"}, layout:{packageRootReal:process.env.legacyRoot || root},
    command:{sourcePath:"saved.plist",programArguments:["openclaw-gateway", process.env.serviceEntry || process.env.OPENCLAW_STATE_DIR+"/git-install/openclaw-launcher.mjs", "gateway"]}};
  fs.writeFileSync(root + "/saved.json", JSON.stringify(service.command));
  console.log(JSON.stringify({service, rpc:{ok:true,server:{buildId:process.env.serving || "selected"}}}));
}
JS
      export serviceNode="$HOME/node"
      ln -s "$(type -P node)" "$serviceNode"
      ln -s "$(type -P node)" "$HOME/pinned node"
      printf '#!/usr/bin/env bash\\nset -euo pipefail\\nexec %q %q "$@"\\n' "$HOME/pinned node" "$launcher" > "$HOME/.local/bin/openclaw"
      chmod +x "$HOME/.local/bin/openclaw"
      node() { echo "Node unavailable before selection" >&2; return 127; }
      ensure_node() { unset -f node; }; ensure_pnpm() { :; }
      run_pnpm() {
        if [[ "$3" == build ]]; then
          mkdir -p "$2/dist"
          echo 'console.log(process.argv[2] === "daemon" ? JSON.stringify({service:{loaded:false}}) : "rebuilt")' > "$2/dist/entry.js"
        fi
      }
      OS=macos
      (
        checkout_git_openclaw_ref() { echo "Unexpected checkout $2"; exit 92; }
        (fixtureRuntime=unknown install_openclaw_from_git "$repo") && exit 1
        npm() { return 1; }
        (OPENCLAW_VERSION=latest install_openclaw_from_git "$repo") && exit 1
        exit 0
      )
      set +e
      (set -e; export refuse=1; install_openclaw_from_git "$repo")
      rejected=$?
      set -e
      [[ "$rejected" != 0 && ! -d "$repo/dist" && "$(git -C "$repo" rev-parse HEAD)" != "$OPENCLAW_VERSION" ]] || { echo "Rejected update replaced the CLI"; exit 1; }
      git -C "$repo" remote add origin "$repo"
      git -C "$repo" branch release-fix "$OPENCLAW_VERSION"
      export serviceEntry="$repo/dist/index.js"
      mkdir -p "$repo/dist"
      touch "$release/dist/index.js"
      cp release-launcher-forward.mjs "$repo/"
      echo 'import { forwardToReleaseLauncher } from "../release-launcher-forward.mjs";
        if (!await forwardToReleaseLauncher(new URL("../", import.meta.url))) throw Error("Lost service forwarding");' > "$serviceEntry"
      printf '%s\\n' /dist /release-launcher-forward.mjs /openclaw.mjs >> "$HOME/source/.git/info/exclude"
      printf '%s\\n' "$launcher" > "$repo/.openclaw-launcher"
      git -C "$repo" worktree add -q --detach "$HOME/sibling"
      (
        checkout_git_openclaw_ref() { echo "Unexpected checkout of sibling"; exit 92; }
        install_openclaw_from_git "$HOME/sibling"
      ) && exit 1
      (
        checkout_git_openclaw_ref() { echo "Unexpected checkout of nested release"; exit 92; }
        legacyRoot="$prefix/releases/old/lib/node_modules/openclaw" install_openclaw_from_git "$repo"
      ) && exit 1
      test -s "$repo/.openclaw-launcher"
      cd -P "$HOME"
      OPENCLAW_STATE_DIR=./.openclaw OPENCLAW_VERSION=release-fix install_openclaw_from_git "$repo"
      test "$(git -C "$repo" rev-parse HEAD)" = "$OPENCLAW_VERSION"
      grep -F "$OPENCLAW_VERSION" "$release/dist/build-info.json" || { echo "Still serving the old revision"; exit 1; }
      "$serviceNode" "$serviceEntry" daemon status --no-probe --json | grep -F "$release"
      unset serviceEntry
      rm "$repo/.openclaw-launcher"
      git -C "$repo" checkout -q --detach HEAD^
      publish_executable_wrapper "$HOME/.local/bin/openclaw" "$serviceNode" "$launcher"
      set +e
      (set -e; serving=old gateway_before_install="" install_openclaw_from_git "$repo")
      rejected=$?
      set -e
      test "$rejected" != 0
      test "$(git -C "$repo" rev-parse HEAD)" != "$OPENCLAW_VERSION"
      git -C "$repo" worktree add -q --detach "$prefix/releases/older/openclaw"
      trial releases/older/openclaw
      refuse=1 gateway_before_install="" install_openclaw_from_git "$repo"
      test "$(git -C "$repo" rev-parse HEAD)" = "$OPENCLAW_VERSION"
      printf '#!/bin/sh\\n[ "$2" = "gui/%s/ai.openclaw.gateway" ] && [ -f "$HOME/loaded" ] && { echo "state = running"; exit 0; }\\necho "No such process" >&2\\nexit 3\\n' "$UID" > "$HOME/.local/bin/launchctl"
      chmod +x "$HOME/.local/bin/launchctl"
      export PATH="$HOME/.local/bin:$PATH"
      unset OPENCLAW_LAUNCHD_LABEL OPENCLAW_PROFILE
      (
        checkout_git_openclaw_ref() { echo "Unexpected checkout after failed status"; exit 92; }
        bounded_probe_output() { return 124; }
        touch "$HOME/loaded"
        (gateway_before_install="" install_openclaw_from_git "$repo") && exit 1
        rm "$HOME/loaded" "$HOME/.local/bin/openclaw" "$repo/dist/entry.js"
        mkdir -p "$HOME/Library/LaunchAgents"
        touch "$repo/openclaw.mjs" "$HOME/saved.plist"
        ln -s "$HOME/saved.plist" "$HOME/Library/LaunchAgents/ai.openclaw.gateway.plist"
        (gateway_before_install="" install_openclaw_from_git "$repo") && exit 1
        rm "$HOME/saved.plist"
        bounded_probe_output() { echo '{'; }
        (gateway_before_install="" install_openclaw_from_git "$repo") && exit 1
        exit 0
      )
      (
        printf '#!/usr/bin/env bash\\nset -euo pipefail\\nexec %q %q "$@"\\n' "$HOME/removed node" "$repo/dist/entry.js" > "$HOME/.local/bin/openclaw"
        chmod +x "$HOME/.local/bin/openclaw"
        echo 'console.log(JSON.stringify({service:{loaded:false}}))' > "$repo/dist/entry.js"
        ensure_node() { :; }
        gateway_before_install="" install_openclaw_from_git "$repo"
        "$HOME/.local/bin/openclaw" --version
      )
      (
        rm "$repo/dist/entry.js"
        gateway_before_install="" install_openclaw_from_git "$repo"
        test -f "$repo/dist/entry.js"
      )
      serving=old verify_gateway_release "$launcher" "{\\"commit\\":\\"$OPENCLAW_VERSION\\"}" && exit 1
      verify_gateway_release "$launcher" "{\\"commit\\":\\"$(git -C "$repo" rev-parse HEAD^)\\"}" && exit 1
      plan() { macos_gateway_runtime_from_status node "$(cd "$1" && pwd -P)" git < "$gateway_status_before"; }
      (
        ln -s "$OPENCLAW_STATE_DIR" "$HOME/state-alias"
        printf '%s\\n' "$HOME/state-alias/git-install/openclaw-launcher.mjs" > "$repo/.openclaw-launcher"
        cp "$release/dist/entry.js" "$repo/dist/entry.js"
        export refuse=1
        activate_git_checkout_cli "$(type -P node)" "$repo" "" "$HOME/.local/bin" && exit 1
        test -s "$repo/.openclaw-launcher"
        (publish_executable_wrapper() { return 1; }; gateway_before_install="" install_openclaw_from_git "$repo") && exit 1
        test -s "$repo/.openclaw-launcher"
        git -C "$repo" branch -f main HEAD^
        (gateway_before_install=verify-release checkout_git_openclaw_ref "$repo" main "$serviceNode" "$launcher") && exit 1
        test "$(git -C "$repo" rev-parse HEAD)" = "$OPENCLAW_VERSION" || { echo "Refused retry moved checkout"; exit 1; }
        : > "$repo/dist/entry.js"
        touch "$HOME/loaded"
        echo 'await import(process.env.release + "/dist/entry.js");' > "$repo/openclaw.mjs"
        gateway_before_install="" install_openclaw_from_git "$repo"
        test "$("$HOME/.local/bin/openclaw" --version)" = rebuilt
        test ! -e "$repo/.openclaw-launcher"
      ) >&2
      (
        rm "$HOME/loaded" "$HOME/.local/bin/openclaw"
        ln -s "$(type -P node)" "$HOME/.local/bin/openclaw"
        checkout_git_openclaw_ref() { echo "Unexpected checkout without wrapper"; exit 92; }
        gateway_before_install="" install_openclaw_from_git "$repo"
      ) && exit 1
      publish_executable_wrapper "$HOME/.local/bin/openclaw" "$serviceNode" "$launcher"
      (
        checkout_git_openclaw_ref() { echo "Unexpected checkout on sibling retry"; exit 92; }
        gateway_before_install="" install_openclaw_from_git "$HOME/sibling"
      ) && exit 1
      trial "$HOME/sibling"
      plan "$repo"
      trial "$repo"
      plan "$HOME/sibling"
    `);
    expect(result.stdout).not.toContain("Unexpected checkout");
    expect(result.stdout).toContain("Run openclaw update from the active installation.");
    expect(result.stderr).toContain("Run openclaw update from the active installation.");
    expect(result.stdout.trim().split("\n").slice(-2)).toEqual([
      "blocked-release",
      "blocked-release",
    ]);
  });

  it.each([
    { service: { loaded: null }, message: "Could not check which release" },
    { service: { loaded: false, command: {} }, message: "Could not find the release directory" },
  ])("refuses to publish when both probes fail: $message", ({ service, message }) => {
    const result = runInstallShell(`
      source "${SCRIPT_PATH}"
      checkout="$HOME/checkout"
      mkdir -p "$checkout/dist"
      git init -q "$checkout"
      git -C "$checkout" -c user.name=test -c user.email=test@example.invalid commit --allow-empty -qm base
      gateway_status_before="$HOME/before.json"
      echo '${JSON.stringify({ service })}' > "$gateway_status_before"
      gateway_before_install=""
      git_gateway_release_seen=true
      cat > "$checkout/dist/entry.js" <<'PROBE'
require("node:fs").writeFileSync(process.env.HOME + "/rebuilt-probed", "");
console.log(require("node:fs").readFileSync(process.env.HOME + "/before.json", "utf8"));
PROBE
      if prepare_stopped_git_gateway "$(type -P node)" "$checkout"; then echo published; else echo refused; fi
      test -f "$HOME/rebuilt-probed" && echo probed
    `);
    expect(result.stdout).not.toContain("published");
    expect(result.stdout).toContain("refused");
    expect(result.stdout).toContain("probed");
    expect(result.stdout + result.stderr).toContain(message);
  });

  it("protects a rollback checkout identified only by the saved launcher path", () => {
    const result = runInstallShell(`
      source "${SCRIPT_PATH}"
      cd "$HOME"
      git init -q checkout
      mkdir -p git-install/lib/node_modules git-install/openclaw
      ln -s "$PWD/checkout" git-install/lib/node_modules/openclaw
      gateway_status_before="$PWD/status.json"
      printf '{"service":{"layout":{"entrypoint":"%s/git-install/openclaw-launcher.mjs"}}}' "$PWD" > status.json
      if [[ ! -x /usr/bin/plutil ]]; then
        function /usr/bin/plutil() { node -p 'require(process.argv[1]).service.layout.entrypoint' "$6"; }
      fi
      if protect_git_gateway_rollback "$PWD/checkout"; then echo unprotected; else echo protected; fi
    `);
    expect(result.stdout + result.stderr).toContain("needs this checkout for rollback");
    expect(result.stdout).not.toContain("unprotected");
  });

  it("skips a stopped-only probe when the captured Gateway is running", () => {
    runSuccessfulInstall(`
      source "${SCRIPT_PATH}"
      gateway_status_before="$HOME/status.json" git_gateway_release_seen=true
      echo '{"service":{"loaded":true,"runtime":{"status":"running"}}}' > "$gateway_status_before"
      bounded_probe_output() { exit 124; }
      prepare_stopped_git_gateway node "$HOME"
    `);
  });

  const stoppedGitSetup = `
      source "${SCRIPT_PATH}"
      project="$PWD"
      cd -P "$HOME"
      INSTALL_METHOD=git GIT_DIR="$PWD/alias" GIT_DIR_EXPLICIT=1 NO_PROMPT=1 NO_ONBOARD=1
      prefix="$PWD/service state/git-install"
      slot="$prefix/lib/node_modules/openclaw"
      mkdir -p "$prefix/lib/node_modules" "$HOME/.openclaw" "$HOME/settings"
      ln -s "$PWD/service state" state-alias
      release="$prefix/releases/previous/lib/node_modules/openclaw"
      git init -q source
      mkdir -p source/src/daemon source/src/update
      ln -s "$project/src/infra" source/src/infra
      cp "$project/src/update/git-reinstall.ts" source/src/update/
      for owner in store launcher installation-identity; do
        ln -s "$project/src/update/$owner.ts" source/src/update/
      done
      ln -s "$project/src/daemon/runtime-paths.ts" source/src/daemon/runtime-paths.ts
      ln -s "$project/node_modules" source/node_modules
      ln -s "$project/tsconfig.json" source/tsconfig.json
      ln -s "$project/packages" source/packages
      ln -s "$project/src/config" source/src/config
      ln -s "$project/src/state" source/src/state
      ln -s "$project/src/cli" source/src/cli
      ln -s "$project/src/daemon/runtime-binary.ts" source/src/daemon/runtime-binary.ts
      ln -s "$project/src/daemon/service-env-merge.ts" source/src/daemon/service-env-merge.ts
      echo '{"type":"module"}' > source/package.json
      cat > source/src/daemon/launchd.ts <<'NATIVE'
import fs from "node:fs";
export function readLaunchAgentProgramArguments(_env, options) {
  options.onEffectiveExecutable?.(process.env.HOME + "/saved/node");
  const command = JSON.parse(fs.readFileSync(process.env.HOME + "/status.json", "utf8")).service.command;
  const saved = JSON.parse(fs.readFileSync(process.env.HOME + "/service-env.json", "utf8"));
  return { ...command, workingDirectory: command.workingDirectory ?? process.env.HOME + "/settings", environment: saved };
}
NATIVE
      git -C source add .
      git -C source -c user.name=test -c user.email=test@example.invalid commit -qm previous
      git -C source worktree add -q --detach "$release"
      git -C source -c user.name=test -c user.email=test@example.invalid commit --allow-empty -qm requested
      OPENCLAW_VERSION="$(git -C source rev-parse HEAD)"
      git -C source worktree add -q --detach "$PWD/linked"
      ln -s "$PWD/linked" "$GIT_DIR"; ln -s "$release" "$slot"
      echo dist/ >> source/.git/info/exclude
      mkdir -p linked/dist "$prefix/releases/prepared/openclaw/dist" .local/bin saved
      touch "$prefix/releases/prepared/openclaw/dist/index.js"
      echo 'only the installer shell uses this config' > "$HOME/.openclaw/openclaw.json"
      touch "$HOME/settings/gateway.json"
      mkdir -p "$HOME/operator-tmp" "$HOME/allow-includes"
      export TMPDIR="$HOME/operator-tmp"
      node -e 'const h=process.env.HOME; require("fs").writeFileSync("service-env.json", JSON.stringify({OPENCLAW_STATE_DIR:h+"/service state",OPENCLAW_CONFIG_PATH:"./gateway.json",OPENCLAW_INCLUDE_ROOTS:h+"/allow-includes",TMPDIR:h+"/service-tmp"}))'
      printf '#!/bin/sh\\necho "$1 $2" >> "$HOME/runtime-calls"\\nexec "%s" "$@"\\n' "$(type -P node)" > saved/node
      chmod +x saved/node
      printf '{"config":{"daemon":{"path":"%s/settings/gateway.json","exists":true}},"service":{"loaded":false,"targetRole":"target","command":{"sourcePath":"saved.plist","environment":{"OPENCLAW_CONFIG_PATH":"%s/settings/gateway.json"},"programArguments":["openclaw-gateway","%s/openclaw-launcher.mjs","--log-level","info","--","gateway"]},"layout":{"entrypoint":"%s/state-alias/git-install/lib/node_modules/openclaw/dist/index.js","packageRootReal":"%s"}}}' "$PWD" "$PWD" "$PWD/state-alias/git-install" "$PWD" "$release" > status.json
      cat > linked/dist/entry.js <<'CLI'
(async () => {
  const fs = await import("node:fs");
  const home = process.env.HOME, prefix = home + "/service state/git-install";
  const [action, option, sha] = process.argv.slice(2);
  if (action === "daemon") {
    if (process.env.MISSING_INITIAL_STATUS && process.argv[1] === prefix + "/openclaw-launcher.mjs") process.exit(124);
    console.log(fs.readFileSync(home + "/status.json", "utf8"));
  }
  else if (action === "config") console.log(home + "/.openclaw/openclaw.json");
  else if (action === "--version") console.log("OpenClaw 2026.12.8");
  else if (action === "update" && option === "status" && process.env.OPENCLAW_RELEASE_LAUNCHER_FORWARDED === "1") {
    const env = process.env;
    if (env.OPENCLAW_PROFILE !== "repair" || env.OPENCLAW_STATE_DIR !== home + "/service state" ||
        env.OPENCLAW_CONFIG_PATH !== home + "/service state/openclaw.json") throw Error("status targeted the installer profile");
    console.log(JSON.parse(fs.readFileSync(env.OPENCLAW_STATE_DIR + "/git-install/releases/.trial")).phase);
  }
  else if (action === "update" && option === "--sha" && process.argv.includes("--no-restart")) {
    if (process.env.EXPECT_PROFILE && (process.env.OPENCLAW_PROFILE !== "repair" || process.cwd() !== home + "/settings")) {
      throw Error("Updater lost the saved profile or working directory");
    }
    const expectedConfig = process.env.QUEUED_SHA ? undefined :
      process.env.EXPECT_PROFILE ? home + "/service state/openclaw.json" : home + "/settings/gateway.json";
    if (process.env.OPENCLAW_STATE_DIR !== home + "/service state" || process.env.OPENCLAW_CONFIG_PATH !== expectedConfig || process.env.OPENCLAW_INCLUDE_ROOTS !== home + "/allow-includes" || process.env.TMPDIR !== home + "/operator-tmp") {
      fs.writeFileSync(home + "/wrong-state", "called updater with shell selectors"); process.exit(1);
    }
    if (process.env.LEGACY_CHECKOUT && process.argv[1] === home + "/linked/dist/entry.js") {
      console.error("--sha needs a checkout that tracks an upstream branch"); process.exit(1);
    }
    fs.copyFileSync(home + "/resident.mjs", prefix + "/openclaw-launcher.mjs");
    fs.writeFileSync(home + "/prepared", sha);
    fs.writeFileSync(prefix + "/releases/prepared/openclaw/dist/build-info.json", JSON.stringify({commit: process.env.QUEUED_SHA || sha, buildId:process.env.BAD_BUILD || "requested-build"}));
    fs.writeFileSync(prefix + "/releases/.trial", '{"v":2,"phase":"pending","target":"releases/prepared/openclaw","buildId":"requested-build"}');
  } else process.exitCode = 91;
})();
CLI
      { echo '// OpenClaw launcher format: 4'; cat linked/dist/entry.js; } > "$prefix/openclaw-launcher.mjs"
      (cd "$project"; node --import tsx/esm --input-type=module -e '
        import {writeLauncher} from "./src/update/launcher.ts";
        import {writeGitReleaseLauncher} from "./src/infra/git-release-launcher.ts";
        import {rename} from "node:fs/promises";
        await rename(await writeGitReleaseLauncher(process.env.HOME), process.env.HOME + "/git-launcher.mjs");
        await writeLauncher(process.env.HOME);
      ')
      mv openclaw-launcher.mjs resident.mjs
      cp "$prefix/openclaw-launcher.mjs" legacy.mjs
      wrapper="$HOME/.local/bin/openclaw"
      printf '#!/usr/bin/env bash\\nset -euo pipefail\\nexec %q %q "$@"\\n' "$(type -P node)" "$prefix/openclaw-launcher.mjs" > "$wrapper"
      chmod +x "$wrapper"; export PATH="$HOME/.local/bin:$PATH"
      detect_os_or_die() { OS=macos; }; npm() { return 1; }
      ensure_node() { :; }; ensure_pnpm() { :; }
      run_pnpm() {
        if [[ "$3" == build ]]; then
          if [[ -f restore-entry ]]; then mv restore-entry "$2/dist/entry.js"; fi
          ln -sfn "$release" "$GIT_DIR"
        fi
      }
    `;
  const legacyGitCheckout = `
      node -e 'const fs=require("fs"), s=require("./status.json");s.service.loaded=true;s.service.runtime={status:"stopped"};fs.writeFileSync("status.json",JSON.stringify(s))'
      git -C linked rm -q src/update/git-reinstall.ts src/update/launcher.ts
      echo 'export { writeLauncher } from "../../launcher-writer.ts";' > linked/src/update/launcher.ts
      ln -s "$project/src/update/launcher.ts" linked/launcher-writer.ts
      git -C linked add launcher-writer.ts
      git -C linked add src/update/launcher.ts
      echo 'import "./dist/entry.js";' > linked/openclaw.mjs
      git -C linked add openclaw.mjs
      git -C linked -c user.name=test -c user.email=test@example.invalid commit -qm older
      OPENCLAW_VERSION="$(git -C linked rev-parse HEAD)"
    `;
  const savedGitProfile = `
      node -e 'const fs=require("node:fs"), status=require("./status.json"), env=require("./service-env.json");
        status.service.command.programArguments.splice(2, 0, "--profile", "repair");
        env.OPENCLAW_PROFILE="repair";
        delete env.OPENCLAW_CONFIG_PATH;
        fs.writeFileSync("status.json", JSON.stringify(status));
        fs.writeFileSync("service-env.json", JSON.stringify(env));'
    `;

  it("prepares the requested Git revision with the saved LaunchAgent runtime before publishing the wrapper", () => {
    const result = runSuccessfulInstall(`
      ${stoppedGitSetup}
      cp "$wrapper" original-wrapper
      echo "$prefix/openclaw-launcher.mjs" > source/.git/openclaw-launcher
      echo '{"phase":"committed"}' > "$prefix/releases/.trial"
      cp "$prefix/releases/.trial" before-sibling
      (gateway_status_before="$PWD/status.json" git_gateway_release_seen=true prepare_stopped_git_gateway node "$PWD/linked") > sibling.log
      if [[ -e prepared ]] || ! cmp -s before-sibling "$prefix/releases/.trial"; then echo "sibling changed saved selection"; fi
      cp source/.git/openclaw-launcher linked/.openclaw-launcher
      if gateway_status_before="$PWD/status.json" git_gateway_release_seen=true activate_git_checkout_cli node "$PWD/linked" prepare_stopped_git_gateway > ambiguous.log 2>&1; then
        echo "ambiguous owner accepted"
      fi
      cmp source/.git/openclaw-launcher linked/.openclaw-launcher
      rm source/.git/openclaw-launcher
      rm -f prepared "$prefix/releases/.trial"
      cp legacy.mjs "$prefix/openclaw-launcher.mjs"
      mv saved/node saved/away
      touch linked/local-edit
      (gateway_status_before="$PWD/status.json" git_gateway_release_seen=true activate_git_checkout_cli node "$PWD/linked" prepare_stopped_git_gateway)
      rm linked/local-edit
      mv saved/away saved/node
      test ! -e prepared && test ! -e linked/.openclaw-launcher || exit 1
      set +e
      cp service-env.json explicit-service-env.json
      node -e 'const fs=require("fs"), env=require("./service-env.json"); delete env.OPENCLAW_CONFIG_PATH; fs.writeFileSync("service-env.json", JSON.stringify(env))'
      (set -e; export QUEUED_SHA="$(git -C "$release" rev-parse HEAD)"; main) > mismatch.log 2>&1
      rc=$?; set -e
      test "$rc" != 0
      cmp original-wrapper "$wrapper"
      mv explicit-service-env.json service-env.json
      cp legacy.mjs "$prefix/openclaw-launcher.mjs"
      ln -sfn "$PWD/linked" "$GIT_DIR"
      set +e
      (set -e; export BAD_BUILD=another-build; main) > wrong-build.log 2>&1
      rc=$?; set -e
      test "$rc" != 0
      grep -Fq 'Could not verify the requested Git revision and build' wrong-build.log || { cat wrong-build.log; exit 1; }
      cmp original-wrapper "$wrapper"
      rm prepared
      cp legacy.mjs "$prefix/openclaw-launcher.mjs"
      ln -sfn "$PWD/linked" "$GIT_DIR"
      cp service-env.json correct-service-env.json
      node -e 'const s=require("./service-env.json");s.OPENCLAW_STATE_DIR=process.env.HOME+"/.openclaw";require("fs").writeFileSync("service-env.json",JSON.stringify(s))'
      set +e
      (set -e; export MISSING_INITIAL_STATUS=1; main) > wrong-owner.log 2>&1
      rc=$?; set -e
      test "$rc" != 0
      grep -Fq 'Could not match the saved Gateway' wrong-owner.log || { cat wrong-owner.log; exit 1; }
      if grep -q "update status" wrong-owner.log; then echo "unsafe recovery for unverified owner"; fi
      cmp original-wrapper "$wrapper"
      mv correct-service-env.json service-env.json
      ln -sfn "$PWD/linked" "$GIT_DIR"
      ${legacyGitCheckout}
      rm "$wrapper"
      mkdir -p "$release/dist"
      cp linked/dist/entry.js "$release/dist/entry.js"
      mv linked/dist/entry.js restore-entry
      LEGACY_CHECKOUT=1 main > missing-wrapper.log || { cat missing-wrapper.log; exit 1; }
      grep -Fq "[4/4] Verifying installation" missing-wrapper.log || { cat missing-wrapper.log; exit 1; }
      test "$(cat prepared)" = "$OPENCLAW_VERSION"
      grep -Fxq "$PWD/linked/dist/entry.js update" runtime-calls
      grep -Fxq "$prefix/openclaw-launcher.mjs update" runtime-calls
      ln -s "$HOME/settings/gateway.json" config-alias
      node -e 'const fs=require("fs"), f=process.argv[1], t=JSON.parse(fs.readFileSync(f));t.config=process.cwd()+"/config-alias";fs.writeFileSync(f,JSON.stringify(t))' "$prefix/releases/.trial"
      gateway_status_before="$PWD/status.json" git_gateway_release_seen=true
      rm prepared
      prepare_stopped_git_gateway node "$PWD/linked"
      test ! -e prepared || { echo "rebuilt matching aliased trial"; exit 1; }
      test ! -e linked/.openclaw-launcher
      (cd "$project"; OPENCLAW_STATE_DIR="$HOME/service state" node --import tsx/esm --input-type=module -e '
        import { readConfigMachineState } from "./src/state/config-machine-state.ts";
        if (readConfigMachineState("update.gitCheckout")?.checkout !== process.argv[1]) process.exit(1);
      ' "$HOME/linked")
      mv "$prefix/openclaw-launcher.mjs" removed-launcher
      git_gateway_release_seen=false
      protect_git_gateway_rollback "$PWD/linked"
      if prepare_stopped_git_gateway node "$PWD/linked"; then echo "accepted absent launcher"; fi
      mv removed-launcher "$prefix/openclaw-launcher.mjs"
      git_gateway_release_seen=true
      git -C linked -c user.name=test -c user.email=test@example.invalid commit -q --allow-empty -m repeat
      OPENCLAW_VERSION="$(git -C linked rev-parse HEAD)"
      prepare_stopped_git_gateway node "$PWD/linked"
      test "$(cat prepared)" = "$OPENCLAW_VERSION" || { echo "repeat kept first revision"; exit 1; }
      ln -sfn "$PWD/linked" "$GIT_DIR"
      ln -sfn "$PWD/linked" "$slot"
      original_head="$(git -C "$release" rev-parse HEAD)"
      git -C linked checkout -q --detach "$original_head"
      set +e
      (set -e; main) > rollback.log 2>&1
      rc=$?; set -e
      test "$rc" != 0
      grep -Fq 'needs this checkout for rollback' rollback.log
      if grep -q "Run openclaw update" rollback.log; then echo "unsafe recovery for rollback"; fi
      test "$(git -C linked rev-parse HEAD)" = "$original_head"
      cp git-launcher.mjs "$prefix/openclaw-launcher.mjs"
      ln -sfn "$PWD/linked" "$GIT_DIR"
      ln -sfn "$release" "$slot"
      ln -s "$release" "$prefix/openclaw"
      printf '{"pending":true,"attempts":0,"previous":"%s","target":"%s/releases/prepared/openclaw"}' "$release" "$prefix" > "$prefix/releases/.trial"
      rm prepared
      main > legacy.log || { cat legacy.log; exit 1; }
      test ! -f prepared
      ln -sfn "$PWD/linked" "$GIT_DIR"
      rm -f "$prefix/releases/.trial"
      echo local > linked/user-edit
      OPENCLAW_VERSION=main
      main > dirty.log
      grep -Fq "The CLI was rebuilt with your local changes" dirty.log
      test "$(cat linked/user-edit)" = local
      test ! -e wrong-state
      test "$(ls -A "$HOME/.openclaw")" = openclaw.json
      grep -Fxq 'only the installer shell uses this config' "$HOME/.openclaw/openclaw.json"
      ${savedGitProfile}
      rm linked/user-edit
      ln -sfn "$PWD/linked" "$GIT_DIR"
      EXPECT_PROFILE=1 OPENCLAW_VERSION="$(git -C linked rev-parse HEAD)" main > profile.log || { cat profile.log; exit 1; }
      test -s prepared
      test ! -e wrong-state
      rm prepared "$prefix/releases/.trial"
      cp service-env.json matching-profile.json
      node -e 'const env=require("./service-env.json"); delete env.OPENCLAW_PROFILE; require("fs").writeFileSync("service-env.json",JSON.stringify(env))'
      node -e 'const s=require("./status.json");s.service.runtime.status="unknown";s.service.layout={entrypoint:s.service.command.programArguments[1]};require("fs").writeFileSync("unknown.json",JSON.stringify(s))'
      mv status.json stopped.json
      node -e 'const s=require("./unknown.json");delete s.service.layout;require("fs").writeFileSync("absent.json",JSON.stringify(s))'
      for layout in unknown absent; do
        cp "$layout.json" status.json
        if gateway_status_before="$PWD/stopped.json" prepare_stopped_git_gateway node "$PWD/linked" > recheck.log 2>&1; then
          echo "accepted inconclusive rebuilt status ($layout)"
        fi
      done
      echo '{"service":{"loaded":false}}' > status.json
      for prior in stopped unknown; do
        if gateway_status_before="$PWD/$prior.json" prepare_stopped_git_gateway node "$PWD/linked" > recheck.log 2>&1; then
          echo "lost service allowed publication ($prior)"
        fi
      done
      mv stopped.json status.json
      gateway_status_before="$PWD/unknown.json" EXPECT_PROFILE=1 prepare_stopped_git_gateway node "$PWD/linked"
      test -s prepared || { echo "skipped confirmed stopped Gateway"; exit 1; }
      test "$(cat prepared)" = "$(git -C linked rev-parse HEAD)"
      mv matching-profile.json service-env.json
    `);
    expect(result.stdout).not.toContain("accepted absent launcher");
    expect(result.stdout).not.toMatch(/sibling changed saved selection|ambiguous owner accepted/);
    expect(result.stdout).not.toMatch(/accepted inconclusive rebuilt status|unsafe recovery/);
    expect(result.stdout).not.toContain("lost service allowed publication");
  });

  it("reinstalls with the saved LaunchAgent runtime when the release lacks the update helper", () => {
    runSuccessfulInstall(`
      ${stoppedGitSetup}
      ${legacyGitCheckout}
      ${savedGitProfile}
      (cd "$project"; OPENCLAW_STATE_DIR="$HOME/service state" node --import tsx/esm --input-type=module -e '
        import { execFileSync } from "node:child_process";
        import { statSync } from "node:fs";
        import { importConfigMachineState } from "./src/state/config-machine-state-write.ts";
        import { closeOpenClawStateDatabase } from "./src/state/openclaw-state-db.ts";
        const checkout = process.argv[1];
        const gitDir = execFileSync("git", ["-C", checkout, "rev-parse", "--absolute-git-dir"], {encoding:"utf8"}).trimEnd();
        const id = statSync(gitDir, {bigint:true});
        const key = "update.gitCheckout";
        try {
          if (!importConfigMachineState([[key, {checkout, inode:String(id.ino), created:String(id.birthtimeNs)}]]).imported.includes(key)) process.exitCode = 1;
        } finally {
          closeOpenClawStateDatabase();
        }
      ' "$HOME/linked") || exit 1
      rm "$release/src/update/git-reinstall.ts"
      mkdir -p "$release/dist"
      touch "$release/dist/index.js"
      cp linked/dist/entry.js "$release/dist/entry.js"
      printf '{"commit":"%s"}' "$(git -C "$release" rev-parse HEAD)" > "$release/dist/build-info.json"
      EXPECT_PROFILE=1 OPENCLAW_VERSION="$(git -C linked rev-parse HEAD)" main > fallback.log || { cat fallback.log; exit 1; }
      grep -Fxq "$release/dist/entry.js update" runtime-calls || { cat fallback.log; exit 1; }
      test "$(cat prepared)" = "$(git -C linked rev-parse HEAD)"
      grep -Fq "Skipping gateway health check" fallback.log
    `);
  });

  it("validates stopped Gateway launchers, pending builds and legacy releases", () => {
    const result = runSuccessfulInstall(`
      ${stoppedGitSetup}
      ${legacyGitCheckout}
      ${savedGitProfile}
      rm "$release/src/update/git-reinstall.ts"
      mkdir -p "$release/dist"
      touch "$release/dist/index.js"
      ln -s "$release" "$prefix/openclaw"
      cp resident.mjs "$prefix/openclaw-launcher.mjs"
      echo "$prefix/openclaw-launcher.mjs" > linked/.openclaw-launcher
      printf '{"commit":"%s","buildId":"requested-build"}' "$OPENCLAW_VERSION" > "$prefix/releases/prepared/openclaw/dist/build-info.json"
      printf '{"commit":"%s","buildId":"selected-build"}' "$(git -C linked rev-parse HEAD)" > "$release/dist/build-info.json"
      cat > "$release/dist/entry.js" <<'CLI'
import fs from "node:fs";
fs.writeFileSync("maintenance", "");
const sha = process.argv[4];
console.log(JSON.stringify({status:"skipped",reason:"already-current",before:{sha},target:{sha}}));
CLI
      gateway_status_before="$PWD/status.json" git_gateway_release_seen=true
      echo '{"phase":"pending","target":"releases/other/openclaw","buildId":"other"}' > "$prefix/releases/.trial"
      if prepare_stopped_git_gateway node "$PWD/linked"; then exit 1; fi
      mkdir -p other/dist
      cp "$release/dist/build-info.json" other/dist/
      ln -s "$PWD/other" "$prefix/releases/elsewhere"
      echo '{"v":2,"phase":"pending","target":"releases/elsewhere","buildId":"selected-build"}' > "$prefix/releases/.trial"
      if prepare_stopped_git_gateway node "$PWD/linked"; then echo "accepted foreign release"; exit 1; fi
      echo '{"v":2,"phase":"pending","target":"releases/prepared/openclaw","buildId":"requested-build"}' > "$prefix/releases/.trial"
      cp legacy.mjs "$prefix/openclaw-launcher.mjs"
      if prepare_stopped_git_gateway node "$PWD/linked"; then echo "accepted incompatible launcher"; exit 1; fi
      cp resident.mjs "$prefix/openclaw-launcher.mjs"
      prepare_stopped_git_gateway node "$PWD/linked"
      ln -sfn "$prefix/releases/prepared/openclaw" "$prefix/openclaw"
      if prepare_stopped_git_gateway node "$PWD/linked"; then echo "accepted stale slot"; fi
      ln -sfn "$release" "$prefix/openclaw"
      mv "$release/src/update/launcher.ts" saved-launcher.ts
      echo 'export const isManagedReleaseLauncher = () => false;' > "$release/src/update/launcher.ts"
      prepare_stopped_git_gateway node "$PWD/linked" || echo "refused checkout writer"
      ln -s "$project/src/update/launcher.ts" "$release/launcher-writer.ts"
      cp linked/src/update/launcher.ts "$release/src/update/launcher.ts"
      cp legacy.mjs "$prefix/openclaw-launcher.mjs"
      if prepare_stopped_git_gateway node "$PWD/linked"; then echo "accepted format header alone"; exit 1; fi
      cp resident.mjs "$prefix/openclaw-launcher.mjs"
      prepare_stopped_git_gateway node "$PWD/linked"
      cp git-launcher.mjs "$prefix/openclaw-launcher.mjs"
      if prepare_stopped_git_gateway node "$PWD/linked"; then echo "accepted incompatible pending trial"; fi
      mv saved-launcher.ts "$release/src/update/launcher.ts"
      rm "$release/launcher-writer.ts"
      cp resident.mjs "$prefix/openclaw-launcher.mjs"
      echo '{"phase":"committed"}' > "$prefix/releases/.trial"
      mv saved/node saved/away
      node -e 'const env=require("./service-env.json"); delete env.OPENCLAW_PROFILE; env.EXTRA_SETTING="private-value"; require("fs").writeFileSync("service-env.json",JSON.stringify(env))'
      rm -f "$wrapper"
      if prepare_stopped_git_gateway node "$PWD/linked" > no-runtime.log 2>&1; then echo "accepted missing runtime"; exit 1; fi
      diagnostic="$(sed -n 's/^Run: //p' no-runtime.log)"
      [[ "$diagnostic" == *" update status"* && "$diagnostic" != *private-value* ]] || exit 1
      OPENCLAW_PROFILE=other OPENCLAW_STATE_DIR="$HOME/.openclaw" bash -c "$diagnostic" > recovered
      grep -Fxq committed recovered
      mv saved/away saved/node
      cp legacy.mjs "$prefix/openclaw-launcher.mjs"
      if prepare_stopped_git_gateway node "$PWD/linked"; then echo "accepted broken selected launcher"; fi
      cp resident.mjs "$prefix/openclaw-launcher.mjs"
      prepare_stopped_git_gateway node "$PWD/linked"
      printf '{"pending":false,"attempts":1,"previous":"%s","target":"%s","buildId":"selected-build"}' "$HOME/former-package" "$release" > "$prefix/releases/.trial"
      cp "$prefix/releases/.trial" saved-trial
      for mode in legacy modern; do
        if [[ "$mode" == modern ]]; then cp "$project/src/update/git-reinstall.ts" "$release/src/update/"; fi
        rm "$prefix/openclaw"
        if prepare_stopped_git_gateway node "$PWD/linked"; then echo "$mode accepted nested-only release"; fi
        ln -s "$release" "$prefix/openclaw"
        mv "$release/dist/index.js" gateway-entry
        if prepare_stopped_git_gateway node "$PWD/linked"; then echo "$mode accepted missing entry"; fi
        mv gateway-entry "$release/dist/index.js"
      done
      rm "$release/src/update/git-reinstall.ts"
      prepare_stopped_git_gateway node "$PWD/linked" || { echo "refused selected legacy build"; exit 1; }
      cp "$project/src/update/git-reinstall.ts" "$release/src/update/"
      prepare_stopped_git_gateway node "$PWD/linked" || { echo "refused selected build with update helper"; exit 1; }
      rm "$release/src/update/git-reinstall.ts"
      cmp saved-trial "$prefix/releases/.trial"
      sed 's/selected-build/stale-build/' saved-trial > "$prefix/releases/.trial"
      if prepare_stopped_git_gateway node "$PWD/linked"; then exit 1; fi
      rm "$prefix/openclaw" "$prefix/releases/.trial"
      mv "$release/src/infra" current-infra
      mkdir "$release/src/infra"
      echo 'export const gitReleaseSlot = prefix => prefix + "/lib/node_modules/openclaw";' > "$release/src/infra/git-release-paths.ts"
      cat > "$release/src/infra/git-release-launcher.ts" <<'WRITER'
import fs from "node:fs";
export function writeGitReleaseLauncher(prefix) {
  const file = prefix + "/openclaw-launcher.mjs";
  fs.writeFileSync(file, 'import "./lib/node_modules/openclaw/dist/index.js";');
  return file;
}
WRITER
      (cd "$project"; node --import tsx/esm --input-type=module -e 'import(process.argv[1]).then(m => m.writeGitReleaseLauncher(process.argv[2]))' "$release/src/infra/git-release-launcher.ts" "$prefix")
      mkdir "$prefix/openclaw"
      prepare_stopped_git_gateway node "$PWD/linked" || echo "refused nested selected"
      printf '{"pending":true,"attempts":0,"previous":"%s","target":"../../releases/prepared/openclaw","buildId":"requested-build"}' "$release" > "$prefix/releases/.trial"
      printf '{"commit":"%s","buildId":"selected-build"}' "$(git -C "$release" rev-parse HEAD)" > "$release/dist/build-info.json"
      prepare_stopped_git_gateway node "$PWD/linked" || echo "refused nested pending"
      rmdir "$prefix/openclaw"
      ln -s "$release" "$prefix/openclaw"
      prepare_stopped_git_gateway node "$PWD/linked" || echo "misread nested target"
      rm -r "$release/src/infra"
      mv current-infra "$release/src/infra"
      git -C source worktree move "$release" "$prefix/releases/previous/openclaw"
      release="$prefix/releases/previous/openclaw"
      slot="$prefix/openclaw"
      ln -sfn "$release" "$slot"
      node -e 'const s=require("./status.json");s.service.command.workingDirectory=process.argv[1];s.service.command.programArguments[1]="./openclaw-launcher.mjs";s.service.layout={entrypoint:process.argv[1]+"/openclaw-launcher.mjs"};require("fs").writeFileSync("status.json",JSON.stringify(s))' "$prefix"
      printf '{"pending":true,"previous":"%s","target":"%s/releases/prepared/openclaw","buildId":"requested-build"}' "$release" "$prefix" > "$prefix/releases/.trial"
      cp status.json relative-status.json
      node -e 'const s=require("./status.json");s.service.layout={packageRootReal:process.argv[1],entrypoint:process.argv[2]+"/dist/index.js"};require("fs").writeFileSync("status.json",JSON.stringify(s))' "$release" "$slot"
      cp "$prefix/releases/.trial" pending-before
      grep -F "// OpenClaw release launcher, written by openclaw update." git-launcher.mjs > "$prefix/openclaw-launcher.mjs"
      for mode in legacy modern; do
        if [[ "$mode" == modern ]]; then cp "$project/src/update/git-reinstall.ts" "$release/src/update/"; fi
        if prepare_stopped_git_gateway node "$PWD/linked" > incompatible.log 2>&1; then
          echo "$mode accepted incompatible pending trial"
        else
          grep -Fq "cannot activate this older pending update" incompatible.log || { cat incompatible.log; exit 1; }
        fi
        cmp pending-before "$prefix/releases/.trial"
      done
      rm "$release/src/update/git-reinstall.ts"
      cp relative-status.json status.json
      cp git-launcher.mjs "$prefix/openclaw-launcher.mjs"
      prepare_stopped_git_gateway node "$PWD/linked" > queued.log 2>&1 || { cat queued.log; exit 1; }
      grep -Fq 'next time it starts' queued.log || { cat queued.log; exit 1; }
      node -e 'const fs=require("fs"), f=process.argv[1], t=JSON.parse(fs.readFileSync(f));delete t.buildId;fs.writeFileSync(f,JSON.stringify(t))' "$prefix/releases/.trial"
      prepare_stopped_git_gateway node "$PWD/linked"
      node -e 'const s=require("./status.json");s.service.layout={packageRootReal:process.argv[1],entrypoint:process.argv[1]+"/dist/entry.js"};s.service.command.programArguments=["node",s.service.layout.entrypoint,"gateway"];require("fs").writeFileSync("status.json",JSON.stringify(s))' "$release"
      echo '{"phase":"pending","target":"releases/prepared/openclaw","buildId":"requested-build"}' > "$prefix/releases/.trial"
      verify_mode=""
      prepare_stopped_git_gateway node "$PWD/linked" > pinned.log 2>&1
      grep -Fq 'will keep using it' pinned.log || { cat pinned.log; exit 1; }
      if grep -Fq 'next time it starts' pinned.log; then exit 1; fi
      test "$verify_mode" = stopped
      test ! -e maintenance
      cp relative-status.json status.json
      cp "$prefix/releases/.trial" before-removal
      rm linked/.openclaw-launcher
      mv linked/dist source/dist
      git -C source worktree remove "$PWD/linked"
      rm -f prepared
      EXPECT_PROFILE=1 prepare_stopped_git_gateway node "$PWD/source" > removed.log
      grep -Fq "release is unchanged" removed.log || { echo "removed owner replaced"; exit 1; }
      cmp before-removal "$prefix/releases/.trial"
      test ! -e prepared
    `);
    expect(result.stdout).not.toMatch(/refused checkout writer|misread nested target/);
    expect(result.stdout).not.toMatch(/refused nested selected|refused nested pending/);
    expect(result.stdout).not.toMatch(/accepted stale slot|accepted broken selected launcher/);
    expect(result.stdout).not.toMatch(/accepted nested-only release|accepted missing entry/);
    expect(result.stdout).not.toContain("accepted incompatible pending trial");
  });

  it("prints a runnable status command when the missing wrapper cannot be rebuilt", () => {
    runSuccessfulInstall(`
      source "${SCRIPT_PATH}"
      cd "$HOME"
      git_gateway_release_seen=true
      mkdir -p "my checkout/dist"
      ln -s "$(type -P node)" "my node"
      echo 'if (process.argv.slice(2).join(" ") !== "gateway status --deep") process.exit(1)' > "my checkout/dist/entry.js"
      if prepare_stopped_git_gateway "$PWD/my node" "$PWD/my checkout" > failure.log 2>&1; then exit 1; fi
      command="$(sed -n 's/^Run: //p' failure.log)"
      [[ "$command" == OPENCLAW_RELEASE_LAUNCHER_FORWARDED=1* ]] || { cat failure.log; exit 1; }
      bash -c "$command"
    `);
  });

  it("keeps a stopped Gateway idle across Git release and checkout bindings", () => {
    const result = runSuccessfulInstall(`
      source "${SCRIPT_PATH}"
      project="$PWD"
      cd -P "$HOME"
      git init -q checkout
      ln -s "$project/src" checkout/src
      mkdir -p checkout/dist
      touch checkout/dist/index.js
      git -C checkout add dist/index.js
      git -C checkout -c user.name=test -c user.email=test@example.invalid commit -qm base
      release="$PWD/git-install/releases/selected/openclaw"
      git -C checkout worktree add -q --detach "$release"
      git init -q other
      gateway_install_root="" gateway_before_install="" git_gateway_release_seen=true
      status() { printf '{"service":{"loaded":true,"runtime":{"status":"%s"},"command":{},"layout":{"packageRootReal":"%s","entrypointReal":"%s/dist/index.js"}}}' "$state" "$root" "$root"; }
      state=stopped; root="$release"
      status > stopped.json
      echo 'process.stdout.write(require("fs").readFileSync(process.env.HOME + "/stopped.json"))' > checkout/dist/entry.js
      prepare_stopped_git_gateway node "$PWD/checkout" >&2
      gateway_service_refresh_plan status
      root="$PWD/checkout"
      gateway_service_refresh_plan status
      gateway_before_install="" gateway_status_before="$PWD/empty"
      : > "$gateway_status_before"
      status > stopped.json
      prepare_stopped_git_gateway node "$PWD/checkout" >&2
      test "$gateway_before_install" = stopped
      root="$release"
      status | macos_gateway_runtime_from_status node "$PWD/other" git
      state=running
      status | macos_gateway_runtime_from_status node "$gateway_install_root" git
    `);
    expect(result.stdout.trim().split("\n")).toEqual([
      "stopped",
      "stopped",
      "unknown",
      "blocked-release",
    ]);
  });

  it.each([
    ["stopped", true, "enabled", "stopped"],
    ["running", true, "enabled", "resume 28789"],
    ["running", false, "enabled", "load"],
    ["running", false, "disabled", "disabled"],
    ["running", false, "unreadable", "policy-unknown"],
  ] as const)(
    "plans a same-install rerun after %s with registration %s and launchd policy %s",
    (before, loaded, policy, expected) => {
      const root = process.cwd();
      const service = {
        loaded,
        targetRole: "target",
        command: { sourcePath: "/Library/LaunchAgents/ai.openclaw.work.plist" },
        runtime: { status: "stopped", state: "not running" },
        layout: { packageRootReal: root, entrypointReal: join(root, "openclaw.mjs") },
      };
      const result = runSuccessfulInstall(`
      source "${SCRIPT_PATH}"
      gateway_before_install="${before}"; gateway_install_root="$PWD"
      cat > "$HOME/launchctl" <<'SH'
#!/bin/sh
${policy === "unreadable" ? "exit 1" : `echo '"ai.openclaw.work" => ${policy}'`}
SH
      chmod +x "$HOME/launchctl"; export PATH="$HOME:$PATH"
      fixture() { echo '${JSON.stringify({ service, gateway: { portSource: "service args", port: 28789 } })}'; }
      mode="$(gateway_service_refresh_plan fixture)"
      echo "$mode"
      if [[ "$mode" == disabled ]]; then
        VERIFY_INSTALL=1 OPENCLAW_BIN=fixture NPM_GATEWAY_RELEASE='{"buildId":"new"}' verify_installation true "$mode" >&2
      fi
    `);
      expect(result.stdout.trim()).toBe(expected);
    },
  );

  it.runIf(process.platform === "linux").each([
    { loaded: false, runtime: { state: "active" } },
    { loaded: false, runtime: { state: "failed", subState: "failed" } },
    { loaded: true, runtime: { state: "activating", subState: "auto-restart" } },
    { loaded: false, runtime: { state: "activating", subState: "auto-restart" } },
  ])("verifies the Gateway without activating it: %j", (service) => {
    const result = runInstallShell(`
      source "${SCRIPT_PATH}"
      VERIFY_INSTALL=1 OPENCLAW_BIN=fixture_claw
      fixture_claw() {
        case "$*" in
          'daemon status --no-probe --json') echo '${JSON.stringify({ service })}' ;;
          'gateway status --deep --require-rpc') return 1 ;;
          'gateway install '*) touch "$HOME/activated" ;;
        esac
      }
      refresh_gateway_service_if_loaded
      if [[ -e "$HOME/activated" ]] || [[ "$(gateway_service_refresh_plan "$OPENCLAW_BIN")" == restart ]]; then exit 2; fi
      verify_installation true
    `);
    expect(result.status, result.stderr || result.stdout).toBe(1);
    expect(result.stdout).toContain("gateway status --deep --require-rpc");
  });

  it.runIf(process.platform === "linux").each([true, false])(
    "keeps an inactive service offline (CLI supports offline refresh: %s)",
    (canStage) => {
      const result = runSuccessfulInstall(`
      source "${SCRIPT_PATH}"
      OPENCLAW_BIN=fixture_claw
      fixture_claw() {
        case "$*" in
          'daemon status --no-probe --json') echo '{"service":{"loaded":true,"runtime":{"state":"inactive"}},"gateway":{"port":28789,"portSource":"service args"}}' ;;
          'gateway install --stage-only --update-executor check') return ${canStage ? 0 : 1} ;;
          'gateway install --force --stage-only --port 28789') ${canStage ? 'touch "$HOME/refreshed"' : "return 1"} ;;
          'gateway start' | 'gateway install '*) touch "$HOME/started" ;;
        esac
      }
      refresh_gateway_service_if_loaded
      [[ ${canStage ? "-e" : "! -e"} "$HOME/refreshed" && ! -e "$HOME/started" ]]
    `);
      expect(result.stdout + result.stderr).not.toContain("Could not refresh");
    },
  );

  it.each(["none", "unsupported", "missing"])(
    "reports a successful runtime replacement (%s) without restarting again",
    (replaced) => {
      const tmp = tempDirs.make("openclaw-install-gateway-transition-");
      const openclawBin = join(tmp, "openclaw");
      const commandLog = join(tmp, "commands.log");
      writeFileSync(
        openclawBin,
        [
          "#!/bin/sh",
          'printf "%s\\n" "$*" >> "$COMMAND_LOG"',
          `if [ "$*" = "daemon status --no-probe --json" ]; then echo '{"service":{"loaded":true,"runtime":{"state":"active"}},"gateway":{"port":28789,"portSource":"service args"}}'; fi`,
          'if [ "$1 $2" = "gateway install" ]; then',
          '  printf "%s\\n" "incidental-output-canary"',
          '  if [ "$REPLACED" = unsupported ]; then printf "%s\\n" "Replacing unsupported Gateway service Node 22.23.1 (/old/node) with /new/node; refreshing the install."; fi',
          '  if [ "$REPLACED" = missing ]; then printf "%s\\n" "Replacing missing Gateway service Node (/old/node) with /new/node; refreshing the install."; fi',
          "fi",
        ].join("\n"),
      );
      chmodSync(openclawBin, 0o755);

      const result = runSuccessfulInstall(
        `
        set -euo pipefail
        source "${SCRIPT_PATH}"
        OPENCLAW_BIN=${JSON.stringify(openclawBin)}
        run_quiet_step() {
          local title="$1"
          shift
          "$@"
        }
        refresh_gateway_service_if_loaded
      `,
        { COMMAND_LOG: commandLog, REPLACED: replaced },
      );
      expect(result.stdout.includes("Gateway service Node runtime replaced")).toBe(
        replaced !== "none",
      );
      expect(result.stdout + result.stderr).not.toContain("incidental-output-canary");
      expect(result.stdout + result.stderr).not.toContain("/old/node");
      expect(result.stdout + result.stderr).not.toContain("/new/node");
      expect(readFileSync(commandLog, "utf8").trim().split("\n")).toEqual([
        "daemon status --no-probe --json",
        "gateway install --force --port 28789",
        "gateway start",
      ]);
    },
  );

  it.each([
    { error: "SERVICE_DEFINITION_SEALED: protected", stream: "stderr" },
    { error: "SERVICE_DEFINITION_SEALED: protected", stream: "stdout" },
    { error: "SERVICE_DEFINITION_UNKNOWN: inaccessible", stream: "stderr" },
    { error: "service manager unavailable", stream: "stderr" },
    { error: "service manager unavailable", stream: "stderr", mode: "stage" },
    {
      error:
        "Gateway install blocked: Error: service management skipped: non-default state dir or config path.",
      stream: "stderr",
      mode: "stage",
      skipped: true,
    },
  ])(
    "handles a traced $error refresh in $stream",
    ({ error, stream, mode = "restart", skipped = false }) => {
      const root = tempDirs.make("openclaw-install-definition-");
      const openclaw = join(root, "openclaw");
      const secretCanary = "installer-sh-secret-canary-never-render";
      const commandLog = join(root, "commands.log");
      writeFileSync(
        openclaw,
        [
          "#!/bin/bash",
          'printf "%s\\n" "$*" >> "$COMMAND_LOG"',
          'if [[ "$1 $2 $3" == "gateway install --force" ]]; then',
          '  printf "%s\\n" "Replacing unsupported Gateway service Node 22.23.1 (/old/node) with /new/node; refreshing the install."',
          '  if [[ "$SERVICE_STREAM" == stdout ]]; then printf "%s\\n" "$SERVICE_ERROR"; else printf "%s\\n" "$SERVICE_ERROR" >&2; fi',
          '  printf "%s\\n" "$SECRET_CANARY" >&2; exit 1',
          "fi",
        ].join("\n"),
      );
      chmodSync(openclaw, 0o755);

      const result = runInstallShell(
        [
          "set -euo pipefail",
          `source ${JSON.stringify(SCRIPT_PATH)}`,
          `OPENCLAW_BIN=${JSON.stringify(openclaw)}`,
          `gateway_service_refresh_plan() { echo ${mode}; }`,
          "set -x",
          "refresh_gateway_service_if_loaded",
          "printf 'INSTALL_COMPLETE\\n'",
        ].join("\n"),
        {
          COMMAND_LOG: commandLog,
          SECRET_CANARY: secretCanary,
          SERVICE_ERROR: error,
          SERVICE_STREAM: stream,
          TERM: "dumb",
        },
      );

      const denied = error.startsWith("SERVICE_DEFINITION_");
      expect(readFileSync(commandLog, "utf8").split("\n")).not.toContain("gateway restart");
      expect(result.status).toBe(0);
      expect(result.stderr).toContain("+ refresh_gateway_service_if_loaded");
      expect(result.stdout + result.stderr).not.toContain(secretCanary);
      expect(result.stdout + result.stderr).not.toContain("Gateway service Node runtime replaced");
      if (skipped) {
        expect(result.stdout).toContain("nothing needs fixing");
        expect(result.stdout).not.toContain("Could not refresh");
        expect(result.stdout).not.toContain("Gateway service refresh failed");
        expect(result.stdout).not.toContain("Gateway service metadata refreshed");
      } else if (denied) {
        expect(result.stdout).toContain("gateway service definition left unchanged");
        expect(result.stdout).toContain(
          error.includes("SEALED")
            ? "privileged deployment owner"
            : "inspect service-definition access",
        );
      } else {
        expect(result.stdout).toContain(
          mode === "stage"
            ? "Could not refresh the stopped Gateway"
            : "Gateway service refresh failed; continuing",
        );
      }
      expect(result.stdout).toContain("INSTALL_COMPLETE");
    },
  );

  const pathWarningCases: {
    name: string;
    profiles: Record<string, string>;
    hint?: string;
    prefix?: string;
  }[] = [
    {
      name: "comment",
      profiles: { ".bashrc": '# export PATH="$HOME/npm-prefix/bin:$PATH"\n' },
      hint: ".bashrc",
    },
    {
      name: "unrelated assignment",
      profiles: { ".bashrc": 'BACKUP="$HOME/npm-prefix/bin"\n' },
      hint: ".bashrc",
    },
    {
      name: "inactive zsh profile",
      profiles: { ".zshrc": 'export PATH="$HOME/npm-prefix/bin:$PATH"\n' },
    },
    {
      name: "shadowed login profile",
      profiles: {
        ".bash_profile": "# active\n",
        ".profile": 'export PATH="$HOME/npm-prefix/bin:$PATH"\n',
      },
    },
    {
      name: "later PATH reset",
      profiles: {
        ".bashrc": 'export PATH="$HOME/npm-prefix/bin:$PATH"\nexport PATH=/usr/bin:/bin\n',
      },
      hint: ".bashrc",
    },
    { name: "no profile", profiles: {} },
    { name: "login profile without the directory", profiles: { ".bash_profile": "# active\n" } },
    {
      name: "quoted prefix",
      profiles: {},
      prefix: `npm "prefix" $literal \`tick\` \\slash 'quote' !history`,
    },
  ];

  it.each(pathWarningCases)(
    "gives a working PATH remedy after a writable npm prefix with $name",
    ({ profiles, hint, prefix }) => {
      const loginProfile = ".bash_profile" in profiles ? ".bash_profile" : ".profile";
      const tmp = tempDirs.make("openclaw-install-path-warning-");
      const home = join(tmp, "home space");
      const npmPrefix = join(home, prefix ?? "npm-prefix");
      const bin = join(npmPrefix, "bin");
      const stubBin = join(tmp, "stub-bin");
      const npmLog = join(tmp, "npm.log");
      mkdirSync(bin, { recursive: true });
      mkdirSync(stubBin);
      writeFileSync(
        join(bin, "openclaw"),
        '#!/bin/sh\n[ "$1" = --version ] && echo fixture-openclaw\n',
      );
      chmodSync(join(bin, "openclaw"), 0o755);
      writeFileSync(
        join(stubBin, "npm"),
        [
          "#!/bin/sh",
          'printf "%s\\n" "$*" >> "$NPM_TEST_LOG"',
          'case "$*" in',
          '  "config get prefix --global"|"prefix -g") printf "%s\\n" "$NPM_TEST_PREFIX" ;;',
          "  *) exit 97 ;;",
          "esac",
          "",
        ].join("\n"),
      );
      chmodSync(join(stubBin, "npm"), 0o755);
      for (const [name, content] of Object.entries(profiles)) {
        writeFileSync(join(home, name), content);
      }
      const result = runSuccessfulInstall(
        [
          `source "${SCRIPT_PATH}"`,
          "OS=linux",
          "fix_npm_permissions",
          'candidate="$(resolve_installed_openclaw_bin)"',
          '"$candidate" --version',
          'warn_shell_path_missing_dir "$(npm_global_bin_dir)" "npm global bin dir"',
        ].join("\n"),
        {
          HOME: home,
          PATH: `${stubBin}:/usr/bin:/bin`,
          SHELL: "/bin/bash",
          NVM_DIR: "",
          NPM_TEST_LOG: npmLog,
          NPM_TEST_PREFIX: npmPrefix,
        },
      );
      expect(result.stdout).toContain("fixture-openclaw");
      expect(result.stdout).toContain("PATH missing npm global bin dir");
      expect(result.stdout).toContain("not on PATH when the installer started");
      expect(result.stdout).not.toContain("PATH updated in");
      expect(result.stdout).not.toContain("New terminals pick this up automatically");
      expect(readFileSync(npmLog, "utf8").trim().split("\n")).toEqual([
        "config get prefix --global",
        "prefix -g",
        "prefix -g",
      ]);
      if (hint) {
        expect(result.stdout).toContain(
          `  For future shells, make sure the same line is in ~/.bashrc and ~/${loginProfile}, after any line that sets PATH.\n  If your shell reads ${join(home, hint)} and it adds this directory to PATH, reloading it may help.`,
        );
      } else {
        expect(result.stdout).not.toContain("reloading it may help");
        expect(result.stdout).toContain(
          `  For future shells, make sure the same line is in ~/.bashrc and ~/${loginProfile}, after any line that sets PATH.`,
        );
      }
      expect(result.stdout).not.toMatch(/(^|run: )source |^ {4}source /m);
      const command = result.stdout.match(/For this shell, run:\n {4}(.+)/)?.[1];
      expect(command).toBeTruthy();
      expect(command).toContain("; hash -r");
      const direct = runInstallShell(`${command}; command -v openclaw; openclaw --version`, {
        HOME: home,
        PATH: "/usr/bin:/bin",
        SHELL: "/bin/bash",
      });
      expect(direct.status, direct.stdout + direct.stderr).toBe(0);
      expect(direct.stdout).toBe(`${join(bin, "openclaw")}\nfixture-openclaw\n`);
      for (const [name, content] of Object.entries(profiles)) {
        expect(readFileSync(join(home, name), "utf8")).toBe(content);
      }
      expect(existsSync(join(home, ".bashrc"))).toBe(".bashrc" in profiles);
      for (const file of [".bashrc", loginProfile]) {
        writeFileSync(join(home, file), `${command}\n`, { flag: "a" });
      }
      const verifyCli = "command -v openclaw && openclaw --version";
      for (const file of [".bashrc", loginProfile]) {
        const shellArgs =
          file === ".bashrc"
            ? ["-ic", verifyCli]
            : [
                "--noprofile",
                "--norc",
                "-lic",
                `source "$1" && ${verifyCli}`,
                "bash",
                join(home, file),
              ];
        const fresh = spawnSync("/bin/bash", shellArgs, {
          cwd: home,
          env: { HOME: home, PATH: "/usr/bin:/bin", TERM: "dumb" },
          encoding: "utf8",
        });
        expect(fresh.status, fresh.stdout + fresh.stderr).toBe(0);
        expect(fresh.stdout.endsWith(`${join(bin, "openclaw")}\nfixture-openclaw\n`)).toBe(true);
      }
      for (const file of [".bashrc", loginProfile]) {
        const original = profiles[file];
        if (original === undefined) {
          rmSync(join(home, file));
        } else {
          writeFileSync(join(home, file), original);
        }
      }
      if (prefix) {
        const interactive = spawnSync("/bin/bash", ["--noprofile", "--norc", "-i"], {
          encoding: "utf8",
          input: `history -c\nset -H\n${command}\ncommand -v openclaw\nopenclaw --version\nexit\n`,
          env: { HOME: home, PATH: "/usr/bin:/bin", HISTFILE: "", PS1: "", PS2: "" },
        });
        expect(interactive.status, interactive.stdout + interactive.stderr).toBe(0);
        expect(interactive.stdout).toBe(`${join(bin, "openclaw")}\nfixture-openclaw\n`);
      }
      for (const [name, content] of Object.entries(profiles)) {
        expect(readFileSync(join(home, name), "utf8")).toBe(content);
      }
      expect(existsSync(join(home, ".npmrc"))).toBe(false);
    },
  );

  it.each(["zsh", "fish"])("prints a literal-safe direct PATH remedy for %s", (shell) => {
    const tmp = tempDirs.make("openclaw-install-shell-remedy-");
    const home = join(tmp, "home space 'quote' !event");
    const bin = join(home, ".local", "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "openclaw"), "#!/bin/sh\necho fixture-openclaw\n");
    chmodSync(join(bin, "openclaw"), 0o755);
    const result = runSuccessfulInstall(
      `source "${SCRIPT_PATH}"; warn_shell_path_missing_dir "$HOME/.local/bin" "user-local bin dir"`,
      {
        HOME: home,
        PATH: "/usr/bin:/bin",
        SHELL: `/bin/${shell}`,
        NVM_DIR: "",
        XDG_CONFIG_HOME: undefined,
      },
    );
    expect(result.stdout).toContain("PATH missing user-local bin dir");
    expect(result.stdout).not.toContain("source ");
    const command = result.stdout.match(/For this shell, run:\n {4}(.+)/)?.[1];
    expect(command).toBeTruthy();
    expect(command).toMatch(shell === "fish" ? /^set -gx PATH / : /^export PATH=/);
    expect(result.stdout).toContain(
      shell === "fish"
        ? "  For future shells, make sure the same line is in ~/.config/fish/config.fish, after any line that sets PATH."
        : "  For future shells, make sure the same line is in ~/.zshrc (or $ZDOTDIR/.zshrc if you set ZDOTDIR), after any line that sets PATH.",
    );
    const executable = runInstallShell(`command -v ${shell}`);
    if (executable.status === 0) {
      const direct = spawnSync(
        executable.stdout.trim(),
        [
          shell === "fish" ? "--no-config" : "-f",
          "-c",
          `${command}; command -v openclaw; openclaw`,
        ],
        { encoding: "utf8", env: { HOME: home, PATH: "/usr/bin:/bin" } },
      );
      expect(direct.status, direct.stdout + direct.stderr).toBe(0);
      expect(direct.stdout).toBe(`${join(bin, "openclaw")}\nfixture-openclaw\n`);
    }
  });

  it("names the zsh startup file when only a Bash profile mentions the directory", () => {
    const result = runSuccessfulInstall(
      [
        `source "${SCRIPT_PATH}"`,
        'mkdir -p "$HOME/.local/bin"',
        'printf \'export PATH="$HOME/.local/bin:$PATH"\\n\' > "$HOME/.bashrc"',
        'warn_shell_path_missing_dir "$HOME/.local/bin" "user-local bin dir"',
      ].join("\n"),
      { PATH: "/usr/bin:/bin", SHELL: "/bin/zsh", NVM_DIR: "" },
    );
    expect(result.stdout).toContain(
      "  For future shells, make sure the same line is in ~/.zshrc (or $ZDOTDIR/.zshrc if you set ZDOTDIR), after any line that sets PATH.",
    );
    expect(result.stdout).not.toContain("reloading it may help");
  });

  it.each([
    ["resets PATH", "export PATH=/usr/bin:/bin\n", true],
    ["resets PATH in a file it sources", 'source "$HOME/.login-env"\n', true],
    ["leaves PATH alone", "echo welcome\n", false],
    ["does not exist", undefined, false],
  ])("points to a zsh login file that runs after .zshrc when it %s", (_name, zlogin, resets) => {
    const home = tempDirs.make("openclaw-install-zlogin-");
    const bin = join(home, ".local", "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "openclaw"), "#!/bin/sh\necho fixture-openclaw\n");
    chmodSync(join(bin, "openclaw"), 0o755);
    writeFileSync(join(home, ".login-env"), "export PATH=/usr/bin:/bin\n");
    if (zlogin !== undefined) {
      writeFileSync(join(home, ".zlogin"), zlogin);
    }
    const result = runSuccessfulInstall(
      `source "${SCRIPT_PATH}"; warn_shell_path_missing_dir "$HOME/.local/bin" "user-local bin dir"`,
      { HOME: home, PATH: "/usr/bin:/bin", SHELL: "/bin/zsh", NVM_DIR: "", ZDOTDIR: undefined },
    );
    const hint = `  Login shells read ${join(home, ".zlogin")} after .zshrc. If it sets PATH, add the same line at its end too.`;
    expect(result.stdout.includes(hint)).toBe(zlogin !== undefined);
    const command = result.stdout.match(/For this shell, run:\n {4}(.+)/)?.[1];
    expect(command).toBeTruthy();
    const zsh = runInstallShell("command -v zsh");
    if (zsh.status !== 0) {
      return;
    }
    const loginShell = () =>
      spawnSync(zsh.stdout.trim(), ["-lic", "command -v openclaw"], {
        encoding: "utf8",
        env: { HOME: home, PATH: "/usr/bin:/bin" },
      });
    writeFileSync(join(home, ".zshrc"), `${command}\n`);
    expect(loginShell().status).toBe(resets ? 1 : 0);
    if (zlogin !== undefined) {
      writeFileSync(join(home, ".zlogin"), `${zlogin}${command}\n`);
      const fixed = loginShell();
      expect(fixed.status, fixed.stdout + fixed.stderr).toBe(0);
      expect(fixed.stdout.trim().split("\n").at(-1)).toBe(join(bin, "openclaw"));
    }
  });

  it.each([
    ["ignores a stale default fish file", ".config/fish/conf.d/openclaw.fish", false],
    ["finds the active fish config", "xdg/fish/config.fish", true],
  ])("uses the active fish config directory: %s", (_name, file, found) => {
    const result = runSuccessfulInstall(
      [
        `source "${SCRIPT_PATH}"`,
        'mkdir -p "$HOME/.local/bin" "$(dirname "$HOME/$PROFILE_FILE")"',
        'printf \'fish_add_path -- "%s"\\n\' "$HOME/.local/bin" > "$HOME/$PROFILE_FILE"',
        'XDG_CONFIG_HOME="$HOME/xdg" warn_shell_path_missing_dir "$HOME/.local/bin" "user-local bin dir"',
      ].join("\n"),
      { PATH: "/usr/bin:/bin", SHELL: "/bin/fish", NVM_DIR: "", PROFILE_FILE: file },
    );
    expect(result.stdout).toMatch(
      /make sure the same line is in \/.+\/xdg\/fish\/config\.fish, after any line that sets PATH\.\n/,
    );
    const xdgConfig = result.stdout.match(/If your shell reads (.+) and it adds/)?.[1];
    if (found) {
      expect(xdgConfig?.endsWith("/xdg/fish/config.fish")).toBe(true);
    } else {
      expect(result.stdout).not.toContain("reloading it may help");
    }
  });

  it("keeps empty and original PATH warnings quiet and preserves nvm guidance", () => {
    const result = runSuccessfulInstall(
      [
        `source "${SCRIPT_PATH}"`,
        'ORIGINAL_PATH="$HOME/npm-prefix/bin:/usr/bin:/bin"',
        'warn_shell_path_missing_dir "" "empty"',
        'warn_shell_path_missing_dir "$HOME/npm-prefix/bin/" "present"',
        'NVM_DIR="$HOME/.nvm"',
        'warn_shell_path_missing_dir "$NVM_DIR/versions/node/v24.19.0/bin" "npm global bin dir"',
      ].join("\n"),
    );
    expect(result.stdout).not.toContain("PATH missing");
    expect(result.stdout).not.toContain("export PATH");
    expect(result.stdout).toContain("run: nvm use v24.19.0");
    expect(result.stdout).toContain("Shell profiles were not changed");
  });

  it.each(["/bin/tcsh", ""])("labels manual PATH examples for unknown shell %s", (shell) => {
    const result = runSuccessfulInstall(
      [
        `source "${SCRIPT_PATH}"`,
        'printf \'export PATH="$HOME/.local/bin:$PATH"\\n\' > "$HOME/.bashrc"',
        'warn_shell_path_missing_dir "$HOME/.local/bin" "user-local bin dir"',
      ].join("\n"),
      { PATH: "/usr/bin:/bin", SHELL: shell },
    );
    expect(result.stdout).toContain("PATH missing user-local bin dir");
    expect(result.stdout).toContain("Bash/zsh: export PATH=");
    expect(result.stdout).toContain("Fish: set -gx PATH ");
    expect(result.stdout).not.toContain("For this shell, run:");
    expect(result.stdout).not.toContain("source ");
  });

  it.each([
    "9.9.9-beta.1.tgz",
    "9.9.9-beta.1.TAR",
    "9.9.9+build.tar.gz",
    "./payload.tgz",
    "https://registry.example/payload.tgz",
    "undefined",
  ])("does not promote registry answer %s to a source target", (answer) => {
    const result = runSuccessfulInstall(
      `
      source "${SCRIPT_PATH}"
      npm() { [[ "$1" == view ]] || return 1; printf '%s\\n' "$fixture_answer"; }
      fixture_answer=2026.5.12-beta.3+build.1
      printf 'published=%s\\n' "$(resolve_beta_version)"
      fixture_answer="$FIXTURE_ANSWER"
      if resolve_beta_version; then exit 92; fi
      OPENCLAW_VERSION=beta
      printf 'ref=%s\\n' "$(resolve_git_openclaw_ref)"
      printf 'explicit=%s\\n' "$(resolve_package_install_spec openclaw "$FIXTURE_ANSWER")"
    `,
      { FIXTURE_ANSWER: answer },
    );
    expect(result.stdout).toContain("published=2026.5.12-beta.3+build.1\n");
    expect(result.stdout).toContain("ref=beta\n");
    if (answer !== "undefined") {
      expect(result.stdout).toContain(`explicit=${answer}\n`);
    }
  });

  it("resolves requested git install versions to checkout refs", () => {
    const result = runSuccessfulInstall(`${strictInstaller}
      npm() {
        if [[ "$1" == "view" && "$2" == "openclaw" && "$3" == "dist-tags.beta" ]]; then
          printf '2026.5.12-beta.3\\n'
          return 0
        fi
        return 1
      }
      OPENCLAW_VERSION=v2026.5.12-beta.3
      printf 'tag=%s\\n' "$(resolve_git_openclaw_ref)"
      OPENCLAW_VERSION=2026.5.12-beta.3
      printf 'semver=%s\\n' "$(resolve_git_openclaw_ref)"
      OPENCLAW_VERSION=beta
      printf 'beta=%s\\n' "$(resolve_git_openclaw_ref)"
      OPENCLAW_VERSION=main
      printf 'main=%s\\n' "$(resolve_git_openclaw_ref)"
    `);
    expect(result.stdout).toContain("tag=v2026.5.12-beta.3");
    expect(result.stdout).toContain("semver=v2026.5.12-beta.3");
    expect(result.stdout).toContain("beta=v2026.5.12-beta.3");
    expect(result.stdout).toContain("main=main");
  });

  it.each(["bundle", "remote"] as const)("pins a full commit from a %s", (source) => {
    const result = runSuccessfulInstall(createInstallGitCommitFixtureScript(source), {
      OPENCLAW_INSTALLER_SCRIPT: SCRIPT_PATH,
    });
    expect(result.stdout).toContain("kind=immutable");
    expect(result.stdout).toContain("rejected=HEAD~1");
  });

  it.each([
    {
      name: "release tag before same-named branch",
      fixture: createInstallGitTagPreferenceFixtureScript,
      output: ["kind=immutable", "selected="],
    },
    {
      name: "v-prefixed branch fallback",
      fixture: createInstallGitBranchFallbackFixtureScript,
      output: ["kind=moving", "selected="],
    },
    {
      name: "stale main update",
      fixture: createInstallGitUpdateFixtureScript,
      output: ["head=", "tracking=", "remote="],
    },
    {
      name: "failed rebase recovery",
      fixture: createInstallGitRebaseRecoveryFixtureScript,
      output: ["recovery=head-restored status-clean rebase-state-cleared"],
    },
    {
      name: "pre-rebase hook refusal",
      fixture: createInstallGitHookRefusalFixtureScript,
      output: ["hook-refusal=head-verified status-verified rebase-state-absent"],
    },
  ])("preserves checkout state for $name", ({ fixture, output }) => {
    const result = runSuccessfulInstall(
      fixture(SCRIPT_PATH, '\nrun_quiet_step() { shift; "$@"; }'),
    );
    for (const line of output) {
      expect(result.stdout).toContain(line);
    }
  });

  defineInstallerPnpmContract(installerContract);

  it.each([
    [
      "fail",
      "Fix the npm error above, then rerun the installer. If npm printed nothing, rerun with npm_config_loglevel=error to see the error.",
    ],
    [
      "silent",
      "Fix the npm error above, then rerun the installer. If npm printed nothing, rerun with npm_config_loglevel=error to see the error.",
    ],
    [
      "success",
      "npm finished without a usable pnpm; rerun the installer, and if it still fails, share the pnpm version and a short description of the failure at https://community.openclaw.ai/",
    ],
  ])("prints the pnpm provisioning remedy when npm install returns %s", (outcome, remedy) => {
    const tmp = tempDirs.make("openclaw-pnpm-remedy-");
    const bin = join(tmp, "bin");
    mkdirSync(bin);
    writeFileSync(join(tmp, "package.json"), '{"packageManager":"pnpm@12.0.0"}');
    writeFileSync(join(bin, "corepack"), "#!/usr/bin/env bash\nexit 1\n", { mode: 0o755 });
    writeNpmInstallRetryFixture(join(bin, "npm"));
    linkNodeExecutable(bin);
    const result = runInstallShell(`${strictInstaller}\nensure_pnpm ${JSON.stringify(tmp)}`, {
      PATH: `${bin}:/usr/bin:/bin`,
      TMPDIR: tmp,
      HOME: tmp,
      NPM_FAKE_OUTCOME: outcome,
      NPM_FAKE_ERROR: "npm ERR! code EACCES",
      NPM_FAKE_CALLS: join(tmp, "calls"),
    });
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stdout).toContain("Could not provision pnpm 12.0.0");
    expect(result.stdout).toContain("Support: https://community.openclaw.ai/");
    expect(result.stdout).toContain(remedy);
  });

  it("does not treat /dev/tty permissions as a controlling terminal", () => {
    const result = runSuccessfulInstall(`${strictInstaller}
      if has_controlling_tty; then echo "has_tty=1"; else echo "has_tty=0"; fi
      if is_promptable; then echo "promptable=1"; else echo "promptable=0"; fi
    `);
    expect(result.stdout).toContain("has_tty=0");
    expect(result.stdout).toContain("promptable=0");
  });
});

describe("install.sh macOS Homebrew Node behavior", () => {
  it("aborts before brew link when Homebrew node installation fails at runtime", () => {
    const result = runInstallShell(`${strictInstaller}
      OS=macos
      run_quiet_step() { echo "run_quiet_step:$*"; return 1; }
      brew() { echo "brew:$*"; return 0; }
      ensure_macos_default_node_active() { echo "ensure-called"; return 0; }
      if install_node; then
        echo "install_node returned success"
      else
        echo "install_node returned failure"
      fi
    `);

    expect(result.status).toBe(1);
    expect(result.stdout).toContain(
      "Re-run with --verbose or run 'brew install node' directly, then rerun the installer.",
    );
    expect(result.stdout).not.toContain("brew:link");
    expect(result.stdout).not.toContain("ensure-called");
  });

  it("reports a stale Homebrew node without PATH advice", () => {
    const result = runSuccessfulInstall(`${strictInstaller}
      OS=macos
      stale_prefix="$(mktemp -d "$HOME/stale-node.XXXXXX")/node"
      mkdir -p "$stale_prefix/bin"
      printf '#!/bin/sh\\necho v26.10.0\\n' > "$stale_prefix/bin/node"
      chmod +x "$stale_prefix/bin/node"
      brew() {
        if [[ "$1" == "--prefix" ]]; then
          echo "$stale_prefix"
          return 0
        fi
        return 0
      }
      node_binary_is_supported() { return 1; }
      if ensure_macos_default_node_active; then
        echo "ensure returned success"
      else
        echo "ensure returned failure"
      fi
    `);
    expect(result.stdout).toContain("ensure returned failure");
    expect(result.stdout).toContain("brew update && brew upgrade node");
    expect(`${result.stdout}${result.stderr}`).toContain("v26.10.0 does not meet");
  });

  it("does not print PATH advice when Homebrew node is missing at runtime", () => {
    const result = runSuccessfulInstall(`${strictInstaller}
      OS=macos
      missing_prefix="$(mktemp -d)/node"
      brew() {
        if [[ "$1" == "--prefix" ]]; then
          echo "$missing_prefix"
          return 0
        fi
        return 0
      }
      node_binary_is_supported() { return 1; }
      if ensure_macos_default_node_active; then
        echo "ensure returned success"
      else
        echo "ensure returned failure"
      fi
    `);
    expect(result.stdout).toContain("Homebrew node is not installed on disk");
    expect(result.stdout).toContain("ensure returned failure");
    expect(result.stdout).not.toContain("Node.js v26 was installed");
    expect(result.stdout).not.toContain("Add this to your shell profile");
  });

  it.each([
    {
      failure: "inappropriate ioctl for device",
      fd: 1,
      gumStatus: 0,
      isolate: true,
      childStatus: 0,
    },
    { failure: "SetRawMode failed", fd: 2, gumStatus: 1, isolate: false, childStatus: 7 },
  ])(
    "reruns spinner-wrapped commands after $failure on fd $fd (gum exit $gumStatus, isolate $isolate)",
    ({ failure, fd, gumStatus, isolate, childStatus }) => {
      const dir = tempDirs.make("openclaw-install-sh-gum-");
      const gumPath = join(dir, "gum");
      const commandPath = join(dir, "command");
      const markerPath = join(dir, "marker");
      const stdinPath = join(dir, "stdin");
      const inputLog = join(dir, "input");
      const input = "installer input must follow its isolation policy\n";
      writeFileSync(stdinPath, input);
      writeFileSync(
        gumPath,
        `#!/bin/bash\nprintf '%s\\n' '${failure}' >&${fd}\nexit ${gumStatus}\n`,
        { mode: 0o755 },
      );
      writeFileSync(
        commandPath,
        `#!/bin/bash\nprintf 'ran\\n' >>"$COMMAND_LOG"\ncat >"$INPUT_LOG"\nexit ${childStatus}\n`,
        { mode: 0o755 },
      );

      const result = runInstallShell(
        `
        set -euo pipefail
        source "${SCRIPT_PATH}"
        exec < "$STDIN_FIXTURE_PATH"
        needs_stdin_isolation() { return ${isolate ? 0 : 1}; }
        gum_is_tty() { return 0; }
        GUM="${gumPath}"
        run_with_spinner "Installing node" "${commandPath}"
      `,
        { COMMAND_LOG: markerPath, INPUT_LOG: inputLog, STDIN_FIXTURE_PATH: stdinPath },
      );

      expect(result.status).toBe(childStatus);
      expect(result.stdout).toContain(
        "Spinner unavailable in this terminal; continuing without spinner",
      );
      expect(readFileSync(markerPath, "utf8")).toBe("ran\n");
      expect(readFileSync(inputLog, "utf8")).toBe(isolate ? "" : input);
    },
  );

  it.each([false, true])("gum spin honors stdin isolation=%s", (isolate) => {
    const dir = tempDirs.make("openclaw-install-sh-gum-stdin-");
    const gumPath = join(dir, "gum");
    const commandPath = join(dir, "command");
    const stdinLog = join(dir, "stdin-source");
    const stdinPath = join(dir, "stdin");
    const inputLog = join(dir, "stdin-content");
    const input = "spinner fixture input\n";
    writeFileSync(stdinPath, input);
    writeFileSync(
      gumPath,
      '#!/usr/bin/env bash\nwhile [[ "$#" -gt 0 && "$1" != "--" ]]; do shift; done\nshift\n"$@"\n',
      { mode: 0o755 },
    );
    writeFileSync(
      commandPath,
      `#!/usr/bin/env bash
if [[ /dev/fd/0 -ef /dev/null ]]; then echo "devnull" > "${stdinLog}"; else echo "other" > "${stdinLog}"; fi
cat > "${inputLog}"
exit 0
`,
      { mode: 0o755 },
    );

    runSuccessfulInstall(
      `
      set -euo pipefail
      exec < "$STDIN_FIXTURE_PATH"
      source "${SCRIPT_PATH}"
      needs_stdin_isolation() { return ${isolate ? 0 : 1}; }
      gum_is_tty() { return 0; }
      GUM="${gumPath}"
      run_with_spinner "Installing node" "${commandPath}"
    `,
      { STDIN_FIXTURE_PATH: stdinPath },
    );
    const observed = readFileSync(stdinLog, "utf8").trim();
    expect(observed).toBe(isolate ? "devnull" : "other");
    expect(readFileSync(inputLog, "utf8")).toBe(isolate ? "" : input);
  });

  it.each([
    { gum: false, verbose: "0" },
    { gum: true, verbose: "0" },
    { gum: true, verbose: "1" },
  ])(
    "quiet steps never hand terminal stdin to the command (gum=$gum, verbose=$verbose)",
    ({ gum, verbose }) => {
      const dir = tempDirs.make("openclaw-install-sh-quiet-stdin-");
      const gumPath = join(dir, "gum");
      const commandPath = join(dir, "command");
      const stdinLog = join(dir, "stdin-source");
      const stdinPath = join(dir, "stdin");
      writeFileSync(stdinPath, "terminal input\n");
      writeFileSync(
        gumPath,
        '#!/usr/bin/env bash\nwhile [[ "$#" -gt 0 && "$1" != "--" ]]; do shift; done\nshift\n"$@"\n',
        { mode: 0o755 },
      );
      writeFileSync(
        commandPath,
        `#!/usr/bin/env bash
if [[ /dev/fd/0 -ef /dev/null ]]; then echo "devnull" > "${stdinLog}"; else echo "other" > "${stdinLog}"; fi
`,
        { mode: 0o755 },
      );

      runSuccessfulInstall(
        `
      set -euo pipefail
      exec < "$STDIN_FIXTURE_PATH"
      source "${SCRIPT_PATH}"
      needs_stdin_isolation() { return 1; }
      gum_is_tty() { return ${gum ? 0 : 1}; }
      GUM="${gum ? gumPath : ""}"
      VERBOSE="${verbose}"
      run_quiet_step "Configuring NodeSource repository" "${commandPath}"
    `,
        { STDIN_FIXTURE_PATH: stdinPath },
      );
      expect(readFileSync(stdinLog, "utf8").trim()).toBe("devnull");
    },
  );

  it("keeps the interactive Homebrew bootstrap on the terminal", () => {
    const dir = tempDirs.make("openclaw-install-sh-homebrew-stdin-");
    const stdinLog = join(dir, "stdin-source");
    const stdinPath = join(dir, "stdin");
    writeFileSync(stdinPath, "terminal input\n");

    runSuccessfulInstall(
      `
      set -euo pipefail
      exec < "$STDIN_FIXTURE_PATH"
      source "${SCRIPT_PATH}"
      OS=macos
      needs_stdin_isolation() { return 1; }
      is_macos_admin_user() { return 0; }
      command() { [[ "$1" == "-v" && "$2" == "brew" ]] && return 1; builtin command "$@"; }
      run_remote_bash() {
        if [[ /dev/fd/0 -ef /dev/null ]]; then echo "devnull" > "${stdinLog}"; else echo "other" > "${stdinLog}"; fi
      }
      install_homebrew
    `,
      { STDIN_FIXTURE_PATH: stdinPath },
    );
    expect(readFileSync(stdinLog, "utf8").trim()).toBe("other");
  });
});

describe("install.sh duplicate OpenClaw install detection", () => {
  it.each([
    { noPrompt: 0, visible: "1", expected: "/dev/ttys003" },
    { noPrompt: 0, visible: "0", expected: "/dev/null" },
    { noPrompt: 1, visible: "", expected: "/dev/null" },
  ])(
    "routes subprocess stdin with NO_PROMPT=$noPrompt and visible=$visible",
    ({ noPrompt, visible, expected }) => {
      const result = runSuccessfulInstall(`${strictInstaller}
      NO_PROMPT=${noPrompt}
      ${noPrompt === 0 ? "needs_stdin_isolation() { return 0; }" : ""}
      has_controlling_tty() { return 0; }
      controlling_tty_path() { echo /dev/ttys003; }
      resolve_subprocess_stdin_path ${visible}
    `);
      expect(result.stdout.trim()).toBe(expected);
    },
  );

  it.each([
    { ps: 'echo " null "', expected: "/dev/null" },
    { ps: 'echo "??"', expected: "/dev/tty" },
    { ps: "return 1", expected: "/dev/tty" },
  ])("resolves the terminal device when ps reports $ps", ({ ps, expected }) => {
    const result = runSuccessfulInstall(`${strictInstaller}
      ps() { ${ps}; }
      controlling_tty_path
    `);
    expect(result.stdout.trim()).toBe(expected);
  });

  it("captures visible prompt output before resolving subprocess stdin", () => {
    const result = runSuccessfulInstall(`${strictInstaller}
      marker="$(mktemp)"
      trap 'rm -f "$marker"' EXIT
      has_visible_prompt_output() { return 0; }
      resolve_subprocess_stdin_path() {
        echo "visible=$1" > "$marker"
        return 1
      }
      run_with_safe_stdin true
      cat "$marker"
    `);
    expect(result.stdout.trim()).toBe("visible=1");
  });

  it("run_quiet_step blocks cat from reading pipe data", () => {
    const dir = tempDirs.make("openclaw-stdin-cat-");
    const marker = join(dir, "stdin-state");
    const result = spawnSync(
      "/bin/bash",
      [
        "-c",
        `source "${SCRIPT_PATH}" && GUM="" && run_quiet_step "test-step" bash -c 'output=$(cat); if [ -n "$output" ]; then echo "LEAKED" > ${JSON.stringify(marker)}; else echo "ISOLATED" > ${JSON.stringify(marker)}; fi'`,
      ],
      {
        encoding: "utf8",
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          ...process.env,
          HOME: tmpdir(),
          NO_PROMPT: "1",
          OPENCLAW_INSTALL_SH_NO_RUN: "1",
          BASH_ENV: "",
          ENV: "",
        },
        input: "SENTINEL_DATA_SHOULD_NOT_LEAK\n",
      },
    );
    expect(result.status).toBe(0);
    const stdinState = readFileSync(marker, "utf8").trim();
    expect(stdinState).toBe("ISOLATED");
  });
});

describe("install.sh Windows-side OpenClaw on WSL", () => {
  function writeOpenClawShim(dir: string, windowsShim: boolean) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "openclaw"), "#!/bin/sh\necho fixture-openclaw\n");
    chmodSync(join(dir, "openclaw"), 0o755);
    if (windowsShim) {
      writeFileSync(join(dir, "openclaw.cmd"), "@ECHO off\r\n");
    }
  }

  it("treats only a Windows npm shim on PATH as a fresh install on WSL", () => {
    const tmp = tempDirs.make("openclaw-install-wsl-shim-");
    const windowsBin = join(tmp, "AppData", "Roaming", "npm");
    const linuxBin = join(tmp, "linux-bin");
    writeOpenClawShim(windowsBin, true);
    writeOpenClawShim(linuxBin, false);
    const result = runSuccessfulInstall(`${strictInstaller}
      ui_info() { printf 'info:%s\\n' "$*"; }
      report() { if check_existing_openclaw; then echo "$1=existing"; else echo "$1=fresh"; fi; }
      is_wsl() { return 0; }
      PATH=${JSON.stringify(`${windowsBin}:/usr/bin:/bin`)} report wsl-windows-only
      PATH=${JSON.stringify(`${windowsBin}:${linuxBin}:/usr/bin:/bin`)} report wsl-with-linux
      is_wsl() { return 1; }
      PATH=${JSON.stringify(`${windowsBin}:/usr/bin:/bin`)} report not-wsl
    `);
    expect(result.stdout).toContain("wsl-windows-only=fresh");
    expect(result.stdout).toContain("wsl-with-linux=existing");
    expect(result.stdout).toContain("not-wsl=existing");
    expect(result.stdout.match(/Existing OpenClaw installation detected/g)).toHaveLength(2);
  });

  it("preserves upgrades for a native WSL npm prefix on a mounted drive", () => {
    const result = runSuccessfulInstall(`${strictInstaller}
      WSL_DISTRO_NAME=Ubuntu
      type() { echo /mnt/c/wsl-npm/bin/openclaw; }
      check_existing_openclaw
    `);
    expect(result.stdout).toContain("Existing OpenClaw installation detected, upgrading");
  });

  it("names the openclaw that still runs in the installing shell", () => {
    const tmp = tempDirs.make("openclaw-install-shadow-");
    const home = join(tmp, "home");
    const windowsBin = join(tmp, "AppData", "Roaming", "npm");
    writeOpenClawShim(windowsBin, true);
    writeOpenClawShim(join(home, ".npm-global", "bin"), false);
    const warn = (originalPath: string) =>
      runSuccessfulInstall(
        `${strictInstaller}
        ORIGINAL_PATH=${JSON.stringify(originalPath)}
        warn_shell_path_missing_dir "$HOME/.npm-global/bin" "npm global bin dir"`,
        { HOME: home, PATH: "/usr/bin:/bin", SHELL: "/bin/bash", NVM_DIR: "" },
      ).stdout;

    const shadowed = warn(`${windowsBin}:/usr/bin:/bin`);
    expect(shadowed).toContain("PATH missing npm global bin dir");
    expect(shadowed).toContain(
      `Until then, openclaw in this shell runs a different install: ${join(windowsBin, "openclaw")}`,
    );
    expect(shadowed.indexOf("Until then")).toBeGreaterThan(shadowed.indexOf("export PATH="));

    const clean = warn("/usr/bin:/bin");
    expect(clean).toContain("PATH missing npm global bin dir");
    expect(clean).not.toContain("Until then");
  });
});

describe("install.sh with another openclaw earlier on PATH", () => {
  it.each([
    { name: "another install", linked: false, nvm: false, staged: false },
    { name: "another install ahead of nvm", linked: false, nvm: true, staged: false },
    { name: "another install, Gateway stopped", linked: false, nvm: false, staged: true },
    { name: "a link to the new install", linked: true, nvm: false, staged: false },
  ])("names the openclaw that comes first: $name", ({ linked, nvm, staged }) => {
    const home = tempDirs.make("openclaw-install-path-order-");
    const newBin = join(home, nvm ? ".nvm/versions/node/v24.19.0/bin" : ".npm-global/bin");
    const firstBin = join(home, "first-bin");
    for (const [bin, label] of [
      [newBin, "new"],
      [firstBin, "other"],
    ] as const) {
      mkdirSync(bin, { recursive: true });
      if (linked && bin === firstBin) {
        symlinkSync(join(newBin, "openclaw"), join(bin, "openclaw"));
      } else {
        writeFileSync(join(bin, "openclaw"), `#!/bin/sh\necho ${label}-openclaw\n`, {
          mode: 0o755,
        });
      }
    }
    const env = {
      HOME: home,
      PATH: `${firstBin}:${newBin}:/usr/bin:/bin`,
      SHELL: "/bin/bash",
      NVM_DIR: nvm ? join(home, ".nvm") : "",
      NEW_BIN: newBin,
    };
    const { stdout } = runSuccessfulInstall(
      `${strictInstaller}
      PATH="$NEW_BIN:$PATH"
      INSTALL_METHOD=npm NO_ONBOARD=1 OPENCLAW_BIN="$NEW_BIN/openclaw"
      npm_global_bin_dir() { printf '%s\\n' "$NEW_BIN"; }
      if ${staged}; then
        verify_mode=stopped NPM_GATEWAY_RELEASE='{"version":"2026.12.18"}'
        node() { printf '2026.12.18'; }
      fi
      finish_install true true "" false`,
      env,
    );

    if (staged) {
      expect(stdout).toContain("OpenClaw 2026.12.18 is prepared for the next Gateway start.");
      expect(stdout).toContain("The Gateway is still stopped.");
    } else {
      expect(stdout.includes("Upgrade complete")).toBe(linked);
      expect(stdout.includes("Installed; one shell setup step remains")).toBe(!linked);
    }
    if (linked) {
      expect(stdout).not.toContain("Another openclaw");
      return;
    }
    expect(stdout).toContain("Another openclaw comes before the new install on PATH");
    expect(stdout).toContain(`First on PATH: ${join(firstBin, "openclaw")}\n`);
    expect(stdout).toContain(`New install: ${join(newBin, "openclaw")}\n`);
    expect(stdout.includes("For future shells, add the command")).toBe(!nvm);
    if (nvm) {
      expect(stdout).toContain(
        `If a new terminal does not inherit an nvm bin directory on PATH, load nvm after any startup file line that adds ${firstBin}.`,
      );
      expect(stdout).toContain(
        "If the older OpenClaw still comes first in a new terminal, run the command above there.",
      );
    } else {
      expect(stdout).toContain(`after any line that adds ${firstBin}.`);
    }
    expect(stdout).not.toMatch(/not on PATH|run: nvm use/);
    const command = stdout.match(/For this shell, run:\n {4}(.+)/)?.[1];
    expect(runSuccessfulInstall(`openclaw; ${command}; openclaw`, env).stdout).toBe(
      "other-openclaw\nnew-openclaw\n",
    );
  });
});

describe("install.sh final Gateway readiness", () => {
  it.runIf(process.platform === "linux").each(["ready", "timeout"])(
    "leaves the systemd Gateway verification deadline to the CLI (%s)",
    (outcome) => {
      const result = runInstallShell(`
        source "${SCRIPT_PATH}"
        VERIFY_INSTALL=1 OPENCLAW_BIN=fixture_claw GUM=""
        fixture_claw() {
          case "$*" in
            --version) return 0 ;;
            'daemon status --no-probe --json')
              echo '{"service":{"loaded":true,"runtime":{"state":"activating","subState":"auto-restart","systemd":{"scope":"user","unit":"openclaw-gateway-work.service"}}},"gateway":{"port":28789}}' ;;
            'gateway status --deep --require-rpc')
              echo 'RPC verification' >&2
              return ${outcome === "timeout" ? 1 : 0} ;;
            *) touch "$HOME/gateway-mutated"; return 77 ;;
          esac
        }
        curl() { touch "$HOME/downloader-used"; return 127; }
        wget() { touch "$HOME/downloader-used"; return 127; }
        systemctl() { echo "unit status: $*"; return 3; }
        journalctl() { echo "journal tail: $*"; }
        rc=0
        verify_installation true || rc=$?
        [[ ! -e "$HOME/gateway-mutated" && ! -e "$HOME/downloader-used" ]] || exit 77
        exit "$rc"
      `);
      expect(result.status, result.stderr + result.stdout).toBe(outcome === "timeout" ? 1 : 0);
      if (outcome === "timeout") {
        expect(result.stderr).toContain("RPC verification");
        expect(result.stderr).toContain(
          "unit status: --user status --no-pager --lines=0 -- openclaw-gateway-work.service",
        );
        expect(result.stderr).toContain("journal tail: --user -u openclaw-gateway-work.service");
      } else {
        expect(result.stdout).toContain("Install verify complete");
        expect(result.stderr).not.toContain("journal tail");
      }
    },
  );

  it.each(["restart", "verify", "stage"])("honors the %s lifecycle mode", (mode) => {
    const result = runSuccessfulInstall(
      [
        "source " + JSON.stringify(SCRIPT_PATH),
        'VERIFY_INSTALL=1; OPENCLAW_BIN=openclaw; GUM=""',
        'gateway_service_refresh_plan() { printf "%s\\n" "$TEST_MODE"; }',
        "openclaw() {",
        '  case "$*" in',
        "    --version) return 0 ;;",
        '    "gateway start") touch "$HOME/ready" ;;',
        '    "gateway status --deep --require-rpc") [[ "$TEST_MODE" == verify || -f "$HOME/ready" ]] ;;',
        "    *) return 77 ;;",
        "  esac",
        "}",
        "verify_installation true",
        'if [[ -f "$HOME/ready" ]]; then echo readiness-waited; else echo not-started; fi',
      ].join("\n"),
      { TEST_MODE: mode },
    );
    expect(result.stdout).toContain(mode === "restart" ? "readiness-waited" : "not-started");
  });
});

describe("install.sh doctor cancellation and dashboard guard", () => {
  const script = readStandaloneInstaller(process.cwd(), SCRIPT_PATH.slice("scripts/".length));

  it.each([
    ["dashboard", 'run_with_safe_stdin "$claw" dashboard || true'],
    [
      "plugin update",
      'OPENCLAW_UPDATE_IN_PROGRESS=1 run_with_safe_stdin "$claw" plugins update --all || true',
    ],
  ])("preserves %s stdin for direct interactive installs", (_operation, command) => {
    expect(script).toContain(command);
  });

  it("propagates Doctor cancellation through run_quiet_step and aborts installation", () => {
    const result = runInstallShell(`
      source "${SCRIPT_PATH}"
      OPENCLAW_BIN=openclaw
      GUM=""
      openclaw() { return 130; }
      run_doctor
      printf 'installer-continued\\n'
    `);

    expect(result.status).toBe(130);
    expect(result.stdout).toContain("Installation interrupted");
    expect(result.stdout).not.toContain("Doctor complete");
    expect(result.stdout).not.toContain("installer-continued");
  });
});
