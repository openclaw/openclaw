---
summary: "How the installer scripts work (install.sh, install-cli.sh, install.ps1), flags, and automation"
read_when:
  - You want to understand `openclaw.ai/install.sh`
  - You want to automate installs (CI / headless)
  - You want to install from a GitHub checkout
  - You want to install a private Node runtime without reinstalling OpenClaw
title: "Installer internals"
---

OpenClaw ships three installer scripts, served from `openclaw.ai`.

Node remains the default runtime. `install.sh --runtime bun` is an explicit
Bun-only alternative on macOS and glibc Linux, on x64 and arm64. It installs the
OpenClaw release's pinned Bun fork without requiring Node. See
[Bun-only global install](/install/bun#bun-only-global-install).

The shell entrypoints in a source checkout share `scripts/install-policy.sh`.
Run `node scripts/build-installers.mjs` to assemble standalone copies in
`dist/installers/` before copying, piping, or publishing them. Website sync and
native builds use these assembled scripts. The npm package keeps both source
files together for installed updater compatibility. Installing from the website
never downloads a separate policy helper.

Git installs retry transient remote-ref lookup failures up to three times. Failed
lookups print Git's diagnostic with URLs, authorization headers, and GitHub tokens
redacted. Missing refs and authentication failures stop without retrying.
Release-tag fetches stay depth-limited when the existing checkout is shallow;
full-history checkouts retain their history.

The checkout's untracked root-level `.openclaw-launcher` forwarding marker is
installer metadata, not a local edit. Tracked changes and other non-ignored
untracked files still prevent installation of an exact commit.

After a successful Git rebuild, the shell installers verify the rebuilt CLI
and normally remove the forwarding marker so the command runs the selected
checkout. If a running macOS Gateway starts through that checkout, the installer
keeps the marker so the next start still uses the verified release and its
rollback path. A failed build or CLI check leaves the marker, launcher, and
retained releases intact.
The next `openclaw update` reattaches the source checkout to that launcher before
publishing its trial, while preserving the selected release as the rollback target.

On macOS, when the last successful update switched the running Gateway from
this checkout to a Git release, `install.sh` uses the service's Node runtime
to update the Gateway to the requested commit. The previous release remains
available for rollback. The installer checks the running build before rebuilding
the terminal CLI. The update needs a Git upstream.

If the update reply is lost or the CLI rebuild fails, retry with the same
commit from the same checkout. The installer records the checkout before
asking the Gateway to switch. If the requested build is already running,
the installer can finish rebuilding the CLI without another update. A trial
between two releases cannot identify the original checkout for a new switch.
Use `openclaw update` from the active installation to change revisions.

For a running Git release, the installer stops before checkout if it cannot
resolve the requested npm tag. You can retry with a full Git commit SHA.
If the old command cannot report status, the installer checks launchd and
saved service files. It can rebuild a missing CLI when no Gateway is installed.

| Script                             | Platform                      | What it does                                                                                                                   |
| ---------------------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| [`install.sh`](#installsh)         | macOS / Linux / WSL           | Installs Node if needed, installs OpenClaw via npm (default) or git, can run onboarding.                                       |
| [`install-cli.sh`](#install-clish) | macOS / Linux / WSL / FreeBSD | Installs Node + OpenClaw into a local prefix (`~/.openclaw`) via npm (FreeBSD) or npm/git (macOS/Linux/WSL). No root required. |
| [`install.ps1`](#installps1)       | Windows (PowerShell)          | Installs Node if needed, installs OpenClaw via npm (default) or git, can run onboarding.                                       |

All three accept Node **24.16.0+ on 24.x or 26.1.0+** (24.22.1+/26.12.1+ strongly recommended for security) with a WAL-reset-safe linked SQLite library. When Node is missing and nvm is not detected, `install.sh` provisions Node 26 through Homebrew on macOS and the supported Node 24 LTS line through NodeSource on Linux. When a supported RPM-owned Node links unsafe SQLite, `install.sh` preserves the distro package and provisions a user-space Node runtime through `install-cli.sh`. The rootless `install-cli.sh` downloads Node 24.22.1 on macOS and glibc Linux. FreeBSD uses an installed system runtime. Linux ARMv7 is unsupported. On Windows, winget/Chocolatey/Scoop install the supported Node LTS line, and the portable fallback downloads Node 26.

For npm installs, `install.sh` and `install.ps1` query the selected package’s `engines.node` before accepting an existing runtime. A runtime that does not satisfy the target release is upgraded through the normal Node provisioning path. The lookup has a bounded timeout; if npm or package metadata is unavailable, the installers use the Node 24.16.0 / 26.1.0 compatibility floors. A compatible runtime below 24.22.1 on 24.x or 26.12.1 prints a security warning without triggering a download solely for that recommendation. The SQLite capability checks still apply. For git installs, they read `engines.node` from the selected checkout after clone/update and before selecting Node and bootstrapping pnpm. This retains a compatible runtime for main while respecting stricter engine requirements in older refs.

On a fresh host, the installers provision Node/npm first, then query the requested package's engine requirement before installing it. `install.sh --beta` preserves the beta request through that bootstrap, selects the beta once npm is available, and checks that beta's engines. If the beta tag cannot be resolved after npm is available, it falls back to `latest` with a warning.

The shell installers use your user, global, and environment npm settings for registry lookups. A project `.npmrc` does not select the registry. Automatically resolved targets must be published versions. You can still choose an explicit package archive or URL with `--version`.

On macOS, a failed Homebrew bootstrap stops `install.sh` before Node provisioning. Quiet and verbose modes preserve the bootstrap's exit status and error output; neither reports Homebrew success after a failure.

Before changing packages, every installer checks the exact npm executable it will use. npm 11.15 and earlier installs normally; npm 11.16 and later, including npm 12, receives `--allow-scripts` for only the npm-resolved OpenClaw candidate identity. An unreadable npm version stops before package mutation. A remaining `.openclaw-lifecycle-pending` marker or legacy `dist/openclaw-install-guard` makes the install fail instead of reporting a lifecycle-skipped package as successful.

On npm 12, local `.tgz` and `.tar.gz` installs and updates need a comma-free archive filename and parent path. npm uses commas to separate lifecycle approvals, so move the archive to a comma-free path before retrying. Relative tarball arguments are still supported; the installer resolves their full path for approval.

Install-method switches verify the replacement before retiring the current owner. Source wrappers use a same-directory atomic replacement; when an npm shim shares that path, the installer moves only an identity-matched source wrapper aside and restores it if npm installation, lifecycle checks, or candidate verification fails. On upgrades, `install.sh` and `install.ps1` run `openclaw doctor --fix`; repair or final verification failure exits nonzero, and the success banner appears only after those steps complete.

Installer help includes [official OpenClaw support](https://community.openclaw.ai/) alongside the self-service FAQ. Handled installation failures also show the support link in human-readable output; `install-cli.sh --json` keeps its existing error and completion events without human support text. Review diagnostics for credentials and personal data before sharing them.

## Private Node recovery

When the active Node.js is unsupported, the CLI can offer `Update NodeJS: Y/N [N]:` before loading OpenClaw. Enter **Y** to install a checksum-verified private runtime and retry the same command. Provisioning leaves system Node.js, shell settings, OpenClaw packages, and Gateway services unchanged; the retried command keeps its normal behavior. Enter **N**, press Enter, or cancel to receive manual upgrade instructions.

The installation offer requires both stdin and stderr to be interactive terminals. The CLI never prompts or installs a runtime in CI or with `--json`, `--yes`, or `--non-interactive`. Recovery supports x64/ARM64 macOS, Windows, and glibc Linux; Alpine/musl and other architectures require manual installation. Commands with an exact process identity requirement, including `hooks relay` and `webhooks gmail run`, keep their existing runtime requirement.

The CLI stores the private runtime under `~/.openclaw/tools/cli-node`, using `OPENCLAW_HOME` in place of the home directory when set. Later launches that need a supported runtime reuse a compatible runtime from that location, including non-interactive launches, without another installation prompt. A supported active Node.js takes precedence. The Node-only installer examples below populate this location explicitly; adjust their home paths if you use `OPENCLAW_HOME`. See [Node.js](/install/node) for manual installation guidance.

### Diagnostics on an unsupported Node

The launcher first reuses a compatible private runtime, including for diagnostics. Without one, diagnostics require Node 22 or newer with `node:sqlite` available. Older runtimes retain the interactive recovery offer or non-interactive refusal before any diagnostic code loads.

On a capable unsupported runtime, `openclaw --version` (`-V` or `-v`), `--help` (`-h`), `gateway status`, `doctor --lint`, `update status`, and `triage --json` or `triage --non-interactive` remain available. Plain `doctor` runs read-only lint checks on an unsupported Node. Repair flags, Gateway startup, and triage agent execution still require a supported runtime. `openclaw update` can report the exact Node installation instructions before admitting an update or writing its run ledger.

These commands print `Running on an unsupported Node (<version>); diagnostics may show truncated text`. Findings remain visible, including the CLI and recorded service Node versions and their repair instructions. `update status --json` includes `runtimeFindings` when present, and update-failure issue reports record the reporting process's Node version. A successful npm installation alone does not establish runtime compatibility: npm may skip the preinstall check.

Diagnostic readers preserve the live SQLite files. They may recover a disposable private copy so committed state remains readable after a crash; the runtime exemption does not permit writable live database access.

## Source build toolchain

On FreeBSD, use the npm method described in [install-cli.sh](/install/installer#install-clish).
Source/git installation is currently unsupported.

For source installs, the installer selects pnpm after choosing the checkout ref.
It uses Corepack to create pnpm shims in an installer-owned temporary directory,
then runs them from the checkout so Corepack reads that target's package-manager
pin. The same directory leads `PATH` for nested install and build commands;
workspace and lockfile environment overrides are bound to the target checkout
for those children only. An older ambient `pnpm --version` is not a safe
selection check: its version-switching path can modify the target lockfile.

If Corepack is missing or cannot provision the pinned version, the installers
use their selected npm executable to install that exact pnpm version into a
temporary prefix, retaining npm's version-specific lifecycle approval. They use
the executable from that prefix directly, including for nested commands. This
bootstrap neither activates global Corepack shims nor changes user pnpm config;
temporary shims and packages are cleaned up after the installer exits.

This does not install or replace the shell's global pnpm command. Before later
manual builds, follow [From source](/install#from-source) to select the
checkout-pinned toolchain rather than reusing an older ambient launcher.

## Quick commands

<Tabs>
  <Tab title="install.sh">
    ```bash
    curl -fsSL --proto '=https' --tlsv1.2 https://openclaw.ai/install.sh | bash
    ```

    ```bash
    curl -fsSL --proto '=https' --tlsv1.2 https://openclaw.ai/install.sh | bash -s -- --help
    ```

  </Tab>
  <Tab title="install-cli.sh">
    ```bash
    curl -fsSL --proto '=https' --tlsv1.2 https://openclaw.ai/install-cli.sh | bash
    ```

    ```bash
    curl -fsSL --proto '=https' --tlsv1.2 https://openclaw.ai/install-cli.sh | bash -s -- --help
    ```

  </Tab>
  <Tab title="install.ps1">
    ```powershell
    iwr -useb https://openclaw.ai/install.ps1 | iex
    ```

    ```powershell
    & ([scriptblock]::Create((iwr -useb https://openclaw.ai/install.ps1))) -Tag beta -NoOnboard -DryRun
    ```

  </Tab>
</Tabs>

<Note>
If install succeeds but `openclaw` is not found in a new terminal, see [Node.js troubleshooting](/install/node#troubleshooting).
</Note>

---

<a id="installsh"></a>

## install.sh

<Tip>
Recommended for most interactive installs on macOS/Linux/WSL.
</Tip>

### Flow (install.sh)

Installer network operations allow five minutes for a connection or stalled
transfer. Installer-managed downloads can take longer while data continues
arriving; they do not have a fixed total download deadline. Registry metadata
checks also default to five minutes.

On macOS, rerunning the installer for the same npm installation or Git checkout
keeps a manually stopped Gateway idle. If its LaunchAgent names the release
launcher directly, reinstalling its clean Git checkout prepares the requested
commit for the Gateway’s next start. This also works when launchd still has the
stopped job registered. The installer checks the build ID of a pending release
against the build on disk. The CLI can use the rebuilt
checkout immediately. The updater uses the Gateway’s saved runtime, state directory,
and configuration. The launcher checks the release on the next start. A branch or tag reinstall with local
edits rebuilds the CLI and leaves the saved Gateway selection in place. If the requested checkout
predates Git reinstall preparation, the installed release handles the update.
If it cannot confirm the requested commit, the installer reports the
failure before publishing the replacement command.

The installer records the verified checkout once in the Gateway’s existing
machine-state database. Older installers and launchers ignore that entry.
If the installer cannot identify
the checkout, it warns you and rebuilds only the CLI. If multiple checkouts
point to the same launcher and the owner is unknown, the installer stops
before removing those links. Removing a checkout does not transfer its
Gateway to another worktree.

If the Gateway needs the checkout for rollback, the installer stops before
changing it. Use the saved Gateway’s profile and state directory for all three
recovery steps. In the same shell, set `OPENCLAW_STATE_DIR` and
`OPENCLAW_CONFIG_PATH` to the custom paths the service uses. Unset either
variable if the service uses the profile default for that path.

For example, replace `work` with the saved profile name and `<commit>` with
the full Git commit ID.

1. Prepare the release with `openclaw --profile work update --sha <commit> --no-restart`.
2. Start that Gateway with `openclaw --profile work gateway start`.
3. Run `openclaw --profile work gateway status --deep --require-rpc`. Confirm
   the service and configuration paths match the saved Gateway. Rerun the
   installer only after that Gateway responds and is running the requested release.

If the Gateway was running when the rerun began and remains enabled, the
installer resumes it on its saved port and checks that it responds before reporting success. If you run
`openclaw gateway stop --disable` while npm or Bun prepares the replacement package,
the installer leaves the Gateway disabled in launchd. An older version's Doctor
can still start a stopped Gateway.

<Steps>
  <Step title="Detect OS">
    Supports macOS and Linux (including WSL).
  </Step>
  <Step title="Install a supported Node.js runtime">
    <a id="ensure-a-supported-nodejs-runtime" />
    <a id="ensure-a-supported-node-js-runtime" />
    Checks the Node version and linked SQLite library, then installs Node if needed (Node 26 through Homebrew `node` on macOS; Node 24 LTS through NodeSource setup scripts on Linux apt/dnf/yum). On RPM-based Linux, a supported distro Node that links unsafe SQLite remains installed while OpenClaw receives a user-space Node runtime. On macOS, Homebrew is installed only when the installer needs it for Node or Git. Node 24.16.0+ on 24.x and Node 26.1.0+ are supported; 24.22.1+/26.12.1+ is strongly recommended for security; Node 22, 23, and 25 are unsupported.
    On Alpine/musl Linux, the installer uses apk packages instead of NodeSource and verifies the actual linked SQLite version. Current stable Alpine package streams can provide a new-enough Node with vulnerable system SQLite; when that happens, use an official `node:26.12.1-alpine` container or a glibc-based host instead.
  </Step>
  <Step title="Install Git if missing">
    <a id="ensure-git" />
    Installs Git if missing using the detected package manager, including Homebrew on macOS and apk on Alpine.
  </Step>
  <Step title="Install OpenClaw">
    - `npm` method (default): global npm install. On macOS, npm prepares the new package in a temporary directory while the running Gateway keeps its old files. Publication switches the package path to the new release before the service restarts. Volumes that support swap-renaming switch atomically. On other volumes the package path is briefly absent between two renames. If publication fails, the installer restores the previous package or reports where to recover it.
    - `git` method: clone/update repo, install deps with pnpm, build, then install wrapper at `~/.local/bin/openclaw`

  </Step>
  <Step title="Post-install tasks">
    - Resolves the just-installed `openclaw` binary for follow-up commands
    - If its bin directory was missing from the caller's original `PATH`, the final summary keeps the shell setup step visible, prints a shell-specific PATH repair, and uses the quoted executable path for immediate commands. A piped installer cannot change its parent shell's environment.
    - npm-prefix and daemon-status checks use a default five-second timeout; completed checks return without waiting for that deadline.
    - For an unconfigured install, starts onboarding before doctor or gateway checks. With `--no-onboard` or no TTY, it prints the command to finish setup later.
    - Uses the installed CLI’s active config path, including trusted runtime `.env` overrides, to distinguish a configured install from a fresh one. When a custom configuration leaves native service management to its owner, the installer reports that the service was left unchanged and nothing needs fixing.
    - For a configured install, runs repair Doctor and refreshes the Gateway service when the install owns it, keeping its recorded `--port`. On Linux, an enabled but inactive service stays stopped. If the installed CLI supports refreshing its files without starting, the installer refreshes them; otherwise it leaves them unchanged. An enabled, running service still restarts, and an enabled, failed service can still start after repair. Upgrade repair failures are fatal; plugin update failures remain warnings.
    - On macOS, refreshing a loaded Gateway keeps its settings for starting at login and restarting after exit (`RunAtLoad` and `KeepAlive`).
    - After refreshing a running macOS or Linux service, the installer uses `openclaw gateway start` to wait for readiness before Doctor. This does not add another restart. Doctor and the final restart keep their normal maintenance waits.
    - When `--verify` runs, it checks the installed version. If a config exists, it checks Gateway health only when that config selects the service. On Linux this includes running and failed services, and services waiting for systemd to restart them, even if they are disabled. The check does not enable or restart the service.

  </Step>
</Steps>

For zsh, PATH setup uses `${ZDOTDIR:-$HOME}/.zshrc` and
`${ZDOTDIR:-$HOME}/.zprofile`. Export `ZDOTDIR` before running the installer if
you use a custom startup directory. With `ZDOTDIR` unset, zsh uses `$HOME`.

### Bun runtime

```sh
curl -fsSL https://openclaw.ai/install.sh | bash -s -- --runtime bun
```

The Bun path resolves dist-tags from npm’s small tag document without Node
(exact versions skip that lookup), reads that
release's Bun pin, verifies archive and executable SHA-256 hashes and the fork
revision, then stages the runtime at
`~/.openclaw/tools/bun-<tag>/bun` (`OPENCLAW_HOME` replaces the home directory).
It installs with `bun add -g --trust`, verifies the package's matching pin and
Bun launcher, and gives Bun's global bin directory priority in the shell PATH.
A mismatched packaged pin fails verification. Published releases that omit
that file, including `2026.10.1`, use the verified pin from their exact release
tag and must report the requested version through the generated launcher.
Custom package specs still require a bundled pin. Re-running with a newer release stages its new pin and re-pins the
existing Gateway service selected by the active config without resetting configuration. On macOS, it updates the saved launch
command, keeping the port and launchd settings. If the Gateway was running when installation began,
the installer resumes and checks it unless you disabled it while Bun was replacing the package.
A Gateway that was already stopped stays stopped. Custom launchers are left in place.
With an older CLI that cannot refresh a LaunchAgent offline, the installer keeps its saved runtime.
It starts and checks that service only if it was running before replacement. On Linux, refreshing a
stopped service also requires a CLI that supports file-only refresh.
On Linux, a CLI that supports file-only refresh prepares the installed package through the
running Gateway's resident updater before its service is pinned to Bun. The installer then restarts
through the normal release trial and verifies the serving build, even without `--verify`.
When the installed package has a build ID, the installer checks it against the running managed
Gateway, even if the saved runtime stays in place. If the builds differ, verification fails and the
Gateway keeps serving its selected release. The installer prints a recovery command for the saved
launcher when it can identify it. If you set `OPENCLAW_PROFILE`, the recovery commands include
`--profile` so they select the same Gateway in a new shell.
After a rollback, the installed CLI still forwards to the restored release. To retry the
installed build, run `openclaw update --tag "file:/absolute/path/to/the/installed/package"`
with the package directory shown in the retry message.
These service re-pins leave state and configuration untouched; run Doctor
separately when you need repairs or migrations.
If a shell profile cannot be safely updated, installation continues and prints
manual PATH setup commands. The selected service is still re-pinned.
Service setup receives the caller's original temporary-directory environment,
so the service never retains the installer's disposable scratch directory.

On macOS, the installer uses `OPENCLAW_SQLITE_LIBRARY` when set; otherwise it
ensures Homebrew SQLite is installed and exports `HOMEBREW_PREFIX`. It validates
SQLite before installing OpenClaw. When a fresh interactive install sets up the
Gateway service, onboarding uses `--install-daemon --daemon-runtime bun` and the
installer pins the service to the exact Bun runtime path. If onboarding is enabled
and `OPENCLAW_CONFIG_PATH` points to a missing custom config, the macOS installer prints
`openclaw onboard --skip-daemon` so you can finish setup for that config.
`--no-onboard` skips service setup on a fresh install and
still allows the installer to re-pin the selected service on an upgrade.

`--bun-path` accepts an absolute, executable OpenClaw fork path whose filename is
`bun` or `bun.exe` (case-insensitive), matching the Gateway runtime-pin contract.
Other filenames are refused before package installation or shell-profile changes. For published
versions it must match the pin, including its executable hash. A custom package
spec requires this option; its installed pin is checked before invoking the CLI.
Git-checkout builds require Node/pnpm and cannot use `--runtime bun`. Windows,
musl/Alpine, and platforms without a pin artifact are refused.

`--dry-run` fetches registry and pin metadata and prints the version, pin tag,
asset, and target path without downloading a runtime or installing packages.
For fixture mirrors, `OPENCLAW_INSTALL_NPM_REGISTRY` replaces
`https://registry.npmjs.org`, `OPENCLAW_INSTALL_BUN_PIN_URL` sets a pin URL (an
optional `{version}` is replaced with the resolved version), and
`OPENCLAW_INSTALL_BUN_RELEASE_BASE_URL` replaces
`https://github.com/openclaw/bun/releases/download`.

### Existing nvm installations

`install.sh` preserves an active compatible Node, including `nvm use system`.
If the active runtime is unsupported, it first checks installed nvm versions,
then other available Node binaries, including Homebrew. Each candidate must pass
both the version and SQLite capability checks. Selecting an existing nvm version
changes only the installer session; the script prints `nvm use <version>` for
later commands and leaves the default alias and shell profiles unchanged.

The installer detects nvm through `NVM_DIR`, `~/.nvm`, and shell startup hooks.
It loads `nvm.sh` with `--no-use` rather than activating the default. Startup
files are never executed for discovery. If a custom or lazy hook is the only
location available, load nvm in your shell before rerunning the installer.

When nvm is present but no compatible runtime is available, the installer offers
to run `nvm install 26` in that existing installation. Because nvm refreshes LTS aliases, the prompt also asks to preserve the
current default version by pinning its alias if the refresh would change its
resolution. That consent applies even if the download fails. When no default
exists, the prompt explicitly includes nvm's creation of one. The installer logs
any approved alias change and the final default version. Declining or running non-interactively exits nonzero with the exact
commands to run, without provisioning Node or changing nvm, npm config, or shell
profiles. The installer never installs a second nvm.

On Linux, an unwritable system npm prefix also routes through the existing nvm
installation. The installer reuses a compatible nvm Node or asks to install one;
it does not write an npm `prefix` setting that would break later `nvm use`
commands. Without nvm, the existing user-local npm prefix setup still applies.

### Source checkout detection

If run inside an OpenClaw checkout (`package.json` + `pnpm-workspace.yaml`), the script offers:

- use checkout (`git`), or
- use global install (`npm`)

If no TTY is available and no install method is set, it defaults to `npm` and warns.

The script exits with code `2` for invalid method selection or invalid `--install-method` values.

Existing checkout roots may use a `.git` directory or a `.git` file, including
linked Git worktrees. All three installers validate the checkout's own commit before
updating it and refuse incomplete checkouts or nonempty non-repository paths.
For `main`, `install.sh` and `install-cli.sh` begin at the local branch (detached
if another worktree owns it) and rebase onto `origin/main` only when Git updates
are enabled. For other branch selectors, they check out the fetched `origin`
commit detached, leaving local branch refs and any unpushed commits intact.
These remain moving-branch installs even when `HEAD` is detached.

With `--install-method git`, `install.sh` and `install-cli.sh` accept a full
40-character commit SHA through `--version`. The installer uses the existing
object or fetches that exact commit from `origin`, checks it out detached, and
installs dependencies with a frozen lockfile. A branch with the same name cannot
replace the requested commit. `--no-git-update` skips rebasing local `main` onto
`origin/main`, but the installer still fetches `origin/main` when selecting
that branch. Other branch and tag selectors still contact `origin`, and a
missing requested commit is still fetched. The install fails if the requested
object is unavailable or cannot resolve to a commit. A commit-pinned install
also stops if the checkout has local changes, including untracked files. Commit
or stash those files, or choose a clean checkout with `--git-dir`, then retry.

### Examples (install.sh)

<Tabs>
  <Tab title="Default">
    ```bash
    curl -fsSL --proto '=https' --tlsv1.2 https://openclaw.ai/install.sh | bash
    ```
  </Tab>
  <Tab title="Skip onboarding">
    ```bash
    curl -fsSL --proto '=https' --tlsv1.2 https://openclaw.ai/install.sh | bash -s -- --no-onboard
    ```
  </Tab>
  <Tab title="Git install">
    ```bash
    curl -fsSL --proto '=https' --tlsv1.2 https://openclaw.ai/install.sh | bash -s -- --install-method git
    ```
  </Tab>
  <Tab title="GitHub main checkout">
    ```bash
    curl -fsSL --proto '=https' --tlsv1.2 https://openclaw.ai/install.sh | bash -s -- --install-method git --version main
    ```
  </Tab>
  <Tab title="Dry run">
    ```bash
    curl -fsSL --proto '=https' --tlsv1.2 https://openclaw.ai/install.sh | bash -s -- --dry-run
    ```
  </Tab>
  <Tab title="Verify after install">
    ```bash
    curl -fsSL --proto '=https' --tlsv1.2 https://openclaw.ai/install.sh | bash -s -- --no-onboard --verify
    ```
  </Tab>
</Tabs>

<AccordionGroup>
  <Accordion title="Flags reference">

| Flag                                    | Description                                                             |
| --------------------------------------- | ----------------------------------------------------------------------- |
| `--install-method \| --method npm\|git` | Choose install method (default: `npm`)                                  |
| `--runtime node\|bun`                   | Select runtime (default: `node`); Bun requires a published fork pin     |
| `--bun-path <absolute path>`            | Use an existing, verified OpenClaw Bun fork                             |
| `--npm`                                 | Shortcut for npm method                                                 |
| `--git \| --github`                     | Shortcut for git method                                                 |
| `--version <version\|dist-tag\|spec>`   | npm version, dist-tag, or package spec (default: `latest`)              |
| `--beta`                                | Use beta dist-tag if available, else fall back to `latest`              |
| `--git-dir \| --dir <path>`             | Checkout directory (default: `~/openclaw`)                              |
| `--no-git-update`                       | Skip rebasing local `main`. Git fetches can still occur.                |
| `--no-prompt`                           | Disable prompts                                                         |
| `--no-onboard`                          | Skip onboarding                                                         |
| `--onboard`                             | Enable onboarding                                                       |
| `--verify`                              | Check the installed version and the health of a configured Gateway unit |
| `--dry-run`                             | Print actions without applying changes                                  |
| `--verbose`                             | Enable debug output (`set -x`, npm notice-level logs)                   |
| `--help \| -h`                          | Show usage                                                              |

  </Accordion>

  <Accordion title="Environment variables reference">

| Variable                                          | Description                                                        |
| ------------------------------------------------- | ------------------------------------------------------------------ |
| `OPENCLAW_INSTALL_METHOD=git\|npm`                | Install method                                                     |
| `OPENCLAW_VERSION=latest\|next\|<semver>\|<spec>` | npm version, dist-tag, or package spec                             |
| `OPENCLAW_RUNTIME=node\|bun`                      | Runtime (default: `node`)                                          |
| `OPENCLAW_BUN_PATH=<absolute path>`               | Existing OpenClaw Bun fork executable                              |
| `OPENCLAW_BETA=0\|1`                              | Use beta if available                                              |
| `OPENCLAW_HOME=<path>`                            | Base directory for OpenClaw state and default git/onboarding paths |
| `OPENCLAW_GIT_DIR=<path>`                         | Checkout directory                                                 |
| `OPENCLAW_GIT_UPDATE=0\|1`                        | Set to `0` to skip rebasing local `main`                           |
| `OPENCLAW_NO_PROMPT=1`                            | Disable prompts                                                    |
| `OPENCLAW_VERIFY_INSTALL=1`                       | Run the post-install smoke verify                                  |
| `OPENCLAW_NO_ONBOARD=1`                           | Skip onboarding                                                    |
| `OPENCLAW_DRY_RUN=1`                              | Dry run mode                                                       |
| `OPENCLAW_VERBOSE=1`                              | Debug mode                                                         |
| `OPENCLAW_NPM_LOGLEVEL=error\|warn\|notice`       | npm log level (default: `error`, hides npm deprecation noise)      |

  </Accordion>
</AccordionGroup>

---

<a id="install-clish"></a>

## install-cli.sh

<Info>
Designed for environments where you want everything under a local prefix
(default `~/.openclaw`). Supports npm installs by default, plus git-checkout
installs on macOS/Linux/WSL. FreeBSD uses the npm method. FreeBSD and Alpine use
system Node packages.
</Info>

Quote `--prefix` and `--git-dir` values containing spaces or shell characters when invoking the installer. The generated launcher preserves those literal paths when called from another working directory.

### Flow (install-cli.sh)

For Git installs, the script checks the checkout for local changes before writing
Node files under `<prefix>`. You can use a new prefix inside a clean checkout.
When the installer creates `<prefix>/tools` inside the checkout, it adds a local
`.gitignore` for the `node` link and the individual files Node installed.
The rules match those same paths under other Node versions so you can retry
after a version refusal. Other untracked files still block an exact-commit
install unless Git already ignores them.

<Steps>
  <Step title="Install local Node runtime">
    Downloads a pinned supported Node LTS tarball (the version is embedded in the script and updated independently, default `24.22.1`) to `<prefix>/tools/node-v<version>` and verifies SHA-256.
    Linux ARMv7 stops before installation because official Node 24+ ARMv7 binaries are unavailable. Use a 64-bit OS on compatible hardware or another supported host.
    On Alpine/musl Linux, where Node does not publish compatible tarballs for the pinned runtime, installs `nodejs` and `npm` with `apk`, then verifies both Node and the actual linked SQLite library. Current stable Alpine package streams may still link vulnerable SQLite even with a new-enough Node; use an official `node:26.12.1-alpine` container or a glibc-based host when the safety check rejects the package.
  </Step>
  <Step title="Install Git if missing">
    <a id="ensure-git-1" />
    If Git is missing, attempts install via apt/dnf/yum/apk on Linux or Homebrew on macOS.
    On FreeBSD, install Git with `pkg install git` before retrying.
  </Step>
  <Step title="Install OpenClaw under prefix">
    - `npm` method (default): installs under the prefix with npm, then writes wrapper to `<prefix>/bin/openclaw`
    - `git` method: clones/updates a checkout (default `~/openclaw`) and still writes the wrapper to `<prefix>/bin/openclaw`

  </Step>
  <Step title="Verify the installed CLI">
    Runs `<prefix>/bin/openclaw --version` and stops with an error unless the
    installed wrapper exits successfully with a nonempty version.
  </Step>
  <Step title="Refresh loaded gateway service">
    If a Gateway service is already loaded from that same prefix, the script runs
    `openclaw gateway install --force` with the service's recorded `--port`, if present.
    On Linux, a cleanly stopped service stays stopped and enabled: only its files are
    refreshed. Older CLIs that cannot refresh the files without starting the service
    leave its definition alone. Running services still restart, and a failed service
    can still start after repair. After activation the installer checks Gateway health
    best-effort. After conversion to the resident launcher, the installed CLI must
    identify the selected release and the
    conversion must identify the previous installation: this prefix's private npm
    package, or the selected Git checkout with this prefix's private Node. The
    location of the launcher or a pinned Node alone does not prove
    ownership. If a later update now names another resident release as its
    previous installation, or an older CLI cannot identify the release, the
    installer leaves the service alone.
  </Step>
  <Step title="Show PATH setup">
    If `<prefix>/bin` was not on `PATH` when the installer started, prints a
    shell-specific command that adds it for the current shell and, unless the
    installer starts onboarding itself, the full-path `openclaw onboard` command.
    The installer does not add it to shell startup files, and `--json` output is
    unchanged.
  </Step>
</Steps>

On FreeBSD, use the default npm method (`--install-method npm`) with a published
version or compatible built `.tgz` package. Source/git installation is unsupported.
If OpenClaw is managed by pkg or Ports, keep using that package owner instead of
installing over it.

On FreeBSD, install `bash`, `node24`, `npm-node24`, `git`, `python3`, and `gmake` through `pkg` before running the installer.
Python and GNU Make support native npm dependency builds.
Ask the system administrator to update those packages if the runtime checks fail.
The installer requires supported Node and npm commands on `PATH`, and verifies the actual SQLite library.
It links that runtime into the local prefix without changing system packages.
An explicit `--node-version` sets the minimum accepted system version on FreeBSD.

The upstream Codex CLI does not provide a FreeBSD binary target.
A successful installation or `openclaw doctor --fix` does not verify native Codex execution.
For OpenAI API models, configure an API-key auth profile.
Explicitly select `agentRuntime.id: "openclaw"` for the models you use.
API-key access uses OpenAI Platform billing, separate from a ChatGPT/Codex subscription.
See [OpenAI setup](/providers/openai/setup) and [runtime selection](/providers/openai/runtimes#implicit-agent-runtime).

The installer creates a new prefix with mode `0700`, including under `umask 0002`.
On Linux, Gateway service installation also tightens an existing owned state
directory to `0700` if it is group- or world-writable. Service status checks do
not change permissions. Foreign-owned directories and unsafe service directories
still require operator repair before service installation.

With `--node-only`, `install-cli.sh` stops after provisioning Node into `<prefix>/tools/node-v<version>` and updating the `<prefix>/tools/node` alias. A repair extracts and checks the replacement before changing the active runtime. If extraction is interrupted, the installed CLI stays runnable; rerun the same command to finish repairing npm. This mode skips Git, OpenClaw installation, onboarding, and Gateway service work. It refuses musl Linux and FreeBSD. Update their system Node packages manually.

With `--runtime-only`, the script installs Node and the CLI but skips Gateway
service discovery, refresh, and onboarding, even if `--onboard` is also supplied.
The npm path also skips system Git provisioning. Desktop browser setup uses
this with `--npm`, an exact app version, and a separate app-owned prefix; it does
not replace an independently managed Gateway runtime. Normal installation keeps
its existing service-refresh behavior.

### Examples (install-cli.sh)

<Tabs>
  <Tab title="Default">
    ```bash
    curl -fsSL --proto '=https' --tlsv1.2 https://openclaw.ai/install-cli.sh | bash
    ```
  </Tab>
  <Tab title="Custom prefix + version">
    ```bash
    curl -fsSL --proto '=https' --tlsv1.2 https://openclaw.ai/install-cli.sh | bash -s -- --prefix /opt/openclaw --version latest
    ```
  </Tab>
  <Tab title="Node only">
    ```bash
    curl -fsSL --proto '=https' --tlsv1.2 https://openclaw.ai/install-cli.sh | bash -s -- --node-only --prefix "$HOME/.openclaw/tools/cli-node"
    ```
  </Tab>
  <Tab title="Git install (macOS/Linux/WSL)">
    ```bash
    curl -fsSL --proto '=https' --tlsv1.2 https://openclaw.ai/install-cli.sh | bash -s -- --install-method git --git-dir ~/openclaw
    ```
  </Tab>
  <Tab title="Automation JSON output">
    ```bash
    curl -fsSL --proto '=https' --tlsv1.2 https://openclaw.ai/install-cli.sh | bash -s -- --json --prefix /opt/openclaw
    ```
  </Tab>
  <Tab title="Run onboarding">
    ```bash
    curl -fsSL --proto '=https' --tlsv1.2 https://openclaw.ai/install-cli.sh | bash -s -- --onboard
    ```
  </Tab>
</Tabs>

<AccordionGroup>
  <Accordion title="Flags reference">

| Flag                                    | Description                                                                       |
| --------------------------------------- | --------------------------------------------------------------------------------- |
| `--prefix <path>`                       | Install prefix (default: `~/.openclaw`)                                           |
| `--install-method \| --method npm\|git` | Choose install method (default: `npm`)                                            |
| `--npm`                                 | Shortcut for npm method                                                           |
| `--git \| --github`                     | Shortcut for git method                                                           |
| `--git-dir \| --dir <path>`             | Git checkout directory (default: `~/openclaw`)                                    |
| `--no-git-update`                       | Skip rebasing local `main`. Git fetches can still occur.                          |
| `--version <ver>`                       | OpenClaw version or dist-tag (default: `latest`)                                  |
| `--compatible-with <ver>`               | Refuse a CLI that cannot modify config written by `<ver>`                         |
| `--node-version <ver>`                  | Node version (default: `24.22.1`)                                                 |
| `--node-only`                           | Install only the private Node runtime under `--prefix`; no system package changes |
| `--runtime-only`                        | Install Node and CLI without Gateway checks, service refresh, or onboarding       |
| `--json`                                | Emit NDJSON events                                                                |
| `--onboard`                             | Run `openclaw onboard` after install                                              |
| `--no-onboard`                          | Skip onboarding (default)                                                         |
| `--set-npm-prefix`                      | On Linux, force npm prefix to `~/.npm-global` if current prefix is not writable   |
| `--help \| -h`                          | Show usage                                                                        |

  </Accordion>

  <Accordion title="Environment variables reference">

| Variable                                    | Description                                                        |
| ------------------------------------------- | ------------------------------------------------------------------ |
| `OPENCLAW_PREFIX=<path>`                    | Install prefix                                                     |
| `OPENCLAW_INSTALL_METHOD=git\|npm`          | Install method                                                     |
| `OPENCLAW_VERSION=<ver>`                    | OpenClaw version or dist-tag                                       |
| `OPENCLAW_NODE_VERSION=<ver>`               | Node version                                                       |
| `OPENCLAW_HOME=<path>`                      | Base directory for OpenClaw state and default git/onboarding paths |
| `OPENCLAW_GIT_DIR=<path>`                   | Git checkout directory for git installs                            |
| `OPENCLAW_GIT_UPDATE=0\|1`                  | Set to `0` to skip rebasing local `main`                           |
| `OPENCLAW_NO_ONBOARD=1`                     | Skip onboarding                                                    |
| `OPENCLAW_NPM_LOGLEVEL=error\|warn\|notice` | npm log level (default: `error`)                                   |

  </Accordion>
</AccordionGroup>

<Note>
`openclaw@main` and other GitHub source specs are not valid `--version` targets for npm installs. On macOS/Linux/WSL, use `--install-method git --version main` instead. FreeBSD requires a published npm version or a compatible built package.
</Note>

---

<a id="installps1"></a>

## install.ps1

### Flow (install.ps1)

<Steps>
  <Step title="Check PowerShell and Windows">
    <a id="ensure-powershell-windows-environment" />
    <a id="ensure-powershell-%2B-windows-environment" />
    Requires PowerShell 5+.
  </Step>
  <Step title="Install a supported Node.js runtime">
    <a id="ensure-a-supported-nodejs-runtime-1" />
    <a id="ensure-a-supported-node-js-runtime-1" />
    If missing, attempts install via winget, then Chocolatey, then Scoop. If those methods are unavailable, fail, or leave an unsupported runtime, the script downloads the official Node.js 26 Windows zip into `%LOCALAPPDATA%\OpenClaw\deps\portable-node` and adds it to the current process and user PATH. Node 24.16.0+ on 24.x and Node 26.1.0+ are supported; 24.22.1+/26.12.1+ is strongly recommended for security; Node 22, 23, and 25 are unsupported.
  </Step>
  <Step title="Install OpenClaw">
    - `npm` method (default): global npm install using the selected `-Tag`, launched from a writable installer temp directory so shells opened in protected folders such as `C:\` still work
    - `git` method: clone/update repo, install/build with pnpm, and install wrapper at `%USERPROFILE%\.local\bin\openclaw.cmd`. If Git is missing, the script bootstraps user-local MinGit under `%LOCALAPPDATA%\OpenClaw\deps\portable-git` and adds it to the current process and user PATH.

  </Step>
  <Step title="Post-install tasks">
    - Adds needed bin directory to user PATH when possible
    - Ordinary upgrades leave disabled Gateway tasks untouched. If the Gateway is still running, stop it and leave the task disabled before switching from npm to Git. The installer updates only the stopped task's saved OpenClaw path, preserving its arguments, environment, runtime, and disabled state.
    - For a disabled Gateway, choose a Git checkout path without `!`. Windows can pass a different path to Node when it reads the saved command. If the path contains `!`, the installer leaves the task and npm installation in place.
    - Before changing a disabled launcher, the installer verifies the Git command with the PATH new terminals use and checks whether another service or Startup entry needs npm. Doctor respects the saved profile's read-only config setting. If the task uses a different supported Node.js installation, leave it disabled, put the folder shown first on PATH in this terminal, and retry.
    - Choose a Git directory outside the npm package. Before removing npm, the installer backs up its recognized launchers (`openclaw.cmd`, `openclaw.ps1`, and `openclaw`). It prints the paths of any backups it keeps. Review them for custom settings such as a profile selection. Git does not apply these settings automatically.
    - If npm removal fails after the Gateway switches to Git, keep the checkout. The disabled task needs it even if the terminal goes back to npm. Check the npm error and settings, including `dry-run`, then rerun the installer with the same Git directory.
    - If only some npm command files are missing, the installer lists the remaining files. Restore the missing files before retrying. If Git already runs and the installer saved a batch launcher in the npm directory, you can move the listed files somewhere safe instead. Retry with the same npm prefix and Git directory. Without a matching backup, a Git repair leaves a separate npm package with no launchers in place.
    - If a Startup-folder Gateway already points to Git, an npm removal retry checks the login item without forcing a reinstall, even in an elevated terminal. The installer keeps the login files and removes npm only after verifying the Git target and checking that no other service needs npm.
    - Older checkouts without service inspection leave npm installed. The installer uses the checkout’s CLI to select the Gateway task, including a task named in the profile’s `.env` file. If it cannot verify that selection or the task is disabled, the switch stops before Doctor. Leave the task disabled, update the checkout, and retry. Otherwise, Doctor can run and a separate Git wrapper can remain available. If the installer identified an npm installation to remove, it exits with an incomplete switch. Update the checkout, select the original npm command in your terminal, and retry. The installer reports success only when the Git command returns its version and the saved Windows PATH selects it in new terminals. If another command comes first, the installer shows the Git command path and exits nonzero. An incomplete switch or failed npm removal also exits nonzero.
    - If the task is enabled, the installer keeps its recorded `--port`, refreshes the Gateway, and runs `openclaw gateway start` to wait until it is ready.
    - Runs `openclaw doctor --fix --non-interactive` on upgrades and git installs; failure prevents an upgrade-success result

  </Step>
  <Step title="Handle failures">
    `iwr ... | iex` and scriptblock installs report a terminating error without closing the current PowerShell session. Direct `powershell -File` / `pwsh -File` installs still exit non-zero for automation.
  </Step>
</Steps>

With `-NodeOnly`, `install.ps1` downloads the official Node archive, verifies its SHA-256 checksum and runtime compatibility, then installs Node with its matching npm/npx into `-NodePrefix`. The prefix must be an absolute private directory, not a filesystem root. This mode skips package managers, OpenClaw installation, onboarding, and Gateway service work, and leaves process, user, and machine PATH unchanged. `-NodePrefix` requires `-NodeOnly`; `-DryRun` previews the destination without installing.

<Note>
The complete native Windows launcher → PowerShell → downloaded Node handoff remains unproven on native Windows. PowerShell installer fixtures cover checksum failures and installation isolation, but do not establish that complete recovery flow.
</Note>

### Examples (install.ps1)

<Tabs>
  <Tab title="Default">
    ```powershell
    iwr -useb https://openclaw.ai/install.ps1 | iex
    ```
  </Tab>
  <Tab title="Node only">
    ```powershell
    & ([scriptblock]::Create((iwr -useb https://openclaw.ai/install.ps1))) -NodeOnly -NodePrefix "$HOME\.openclaw\tools\cli-node\tools\node"
    ```
  </Tab>
  <Tab title="Git install">
    ```powershell
    & ([scriptblock]::Create((iwr -useb https://openclaw.ai/install.ps1))) -InstallMethod git
    ```
  </Tab>
  <Tab title="GitHub main checkout">
    ```powershell
    & ([scriptblock]::Create((iwr -useb https://openclaw.ai/install.ps1))) -InstallMethod git -Tag main
    ```
  </Tab>
  <Tab title="Custom git directory">
    ```powershell
    & ([scriptblock]::Create((iwr -useb https://openclaw.ai/install.ps1))) -InstallMethod git -GitDir "C:\openclaw"
    ```
  </Tab>
  <Tab title="Dry run">
    ```powershell
    & ([scriptblock]::Create((iwr -useb https://openclaw.ai/install.ps1))) -DryRun
    ```
  </Tab>
</Tabs>

<AccordionGroup>
  <Accordion title="Flags reference">

| Flag                        | Description                                                |
| --------------------------- | ---------------------------------------------------------- |
| `-InstallMethod npm\|git`   | Install method (default: `npm`)                            |
| `-Tag <tag\|version\|spec>` | npm dist-tag, version, or package spec (default: `latest`) |
| `-GitDir <path>`            | Checkout directory (default: `%USERPROFILE%\openclaw`)     |
| `-NoOnboard`                | Skip onboarding                                            |
| `-NoGitUpdate`              | Skip `git pull`                                            |
| `-DryRun`                   | Print actions only                                         |
| `-NodeOnly`                 | Install only a private Node runtime; leave PATH unchanged  |
| `-NodePrefix <path>`        | Required absolute private directory for `-NodeOnly`        |
| `-Help`                     | Show usage for downloaded scriptblock invocation           |

  </Accordion>

  <Accordion title="Environment variables reference">

| Variable                           | Description        |
| ---------------------------------- | ------------------ |
| `OPENCLAW_INSTALL_METHOD=git\|npm` | Install method     |
| `OPENCLAW_GIT_DIR=<path>`          | Checkout directory |
| `OPENCLAW_NO_ONBOARD=1`            | Skip onboarding    |
| `OPENCLAW_GIT_UPDATE=0`            | Disable git pull   |
| `OPENCLAW_DRY_RUN=1`               | Dry run mode       |

  </Accordion>
</AccordionGroup>

<Note>
Pass installer options by name. Unknown options and positional arguments are rejected before downloads, PATH changes, or installation begin. Use `-?` with a saved `install.ps1` file, or `-Help` with the downloaded scriptblock form.
</Note>

<Note>
If `-InstallMethod git` is used and Git is missing, the script tries a user-local MinGit bootstrap before printing the Git for Windows link.
</Note>

---

## CI and automation

Use non-interactive flags/env vars for predictable runs.

<Tabs>
  <Tab title="install.sh (non-interactive npm)">
    ```bash
    curl -fsSL --proto '=https' --tlsv1.2 https://openclaw.ai/install.sh | bash -s -- --no-prompt --no-onboard
    ```
  </Tab>
  <Tab title="install.sh (non-interactive git)">
    ```bash
    OPENCLAW_INSTALL_METHOD=git OPENCLAW_NO_PROMPT=1 \
      curl -fsSL --proto '=https' --tlsv1.2 https://openclaw.ai/install.sh | bash
    ```
  </Tab>
  <Tab title="install-cli.sh (JSON)">
    ```bash
    curl -fsSL --proto '=https' --tlsv1.2 https://openclaw.ai/install-cli.sh | bash -s -- --json --prefix /opt/openclaw
    ```
  </Tab>
  <Tab title="install.ps1 (skip onboarding)">
    ```powershell
    & ([scriptblock]::Create((iwr -useb https://openclaw.ai/install.ps1))) -NoOnboard
    ```
  </Tab>
</Tabs>

---

## Troubleshooting

<AccordionGroup>
  <Accordion title="Why is Git required?">
    Git is required for the `git` install method. For `npm` installs, Git is still checked/installed to avoid `spawn git ENOENT` failures when dependencies use git URLs.
  </Accordion>

  <Accordion title="Why does npm hit EACCES on Linux?">
    Some Linux setups point npm's global prefix to root-owned paths. `install.sh` can switch the prefix to `~/.npm-global` and append PATH exports to shell rc files (when those files exist).
  </Accordion>

  <Accordion title='Windows: "npm error spawn git / ENOENT"'>
    Rerun the installer so it can bootstrap user-local MinGit, or install Git for Windows and reopen PowerShell.
  </Accordion>

  <Accordion title='Windows: "openclaw is not recognized"'>
    Run `npm config get prefix` and add that directory to your user PATH (no `\bin` suffix needed on Windows), then reopen PowerShell.
  </Accordion>

  <Accordion title="Windows: how to get verbose installer output">
    `install.ps1` uses `CmdletBinding`, so it accepts PowerShell's common `-Verbose` parameter. The installer does not currently write a dedicated verbose stream. For script-level diagnostics, use PowerShell tracing:

    ```powershell
    Set-PSDebug -Trace 1
    & ([scriptblock]::Create((iwr -useb https://openclaw.ai/install.ps1))) -NoOnboard
    Set-PSDebug -Trace 0
    ```

  </Accordion>

  <Accordion title="openclaw not found after install">
    Usually a PATH issue. See [Node.js troubleshooting](/install/node#troubleshooting).
  </Accordion>
</AccordionGroup>

## Related

- [Install overview](/install)
- [Updating](/install/updating)
- [Uninstall](/install/uninstall)
