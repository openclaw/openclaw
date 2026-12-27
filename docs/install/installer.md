---
summary: "What install.sh, install-cli.sh, and install.ps1 do, with every flag, environment variable, and automation example"
read_when:
  - You want to understand `openclaw.ai/install.sh`
  - You want to automate installs (CI / headless)
  - You want to install from a GitHub checkout
  - You want to install a private Node runtime without reinstalling OpenClaw
title: "Installer scripts"
---

OpenClaw has three installer scripts, served from `openclaw.ai`:

| Script                             | Platform                   | What it does                                                                                  |
| ---------------------------------- | -------------------------- | --------------------------------------------------------------------------------------------- |
| [`install.sh`](#installsh)         | macOS, Linux, WSL          | Installs Node if needed, installs OpenClaw with npm (default) or Git, and can run onboarding. |
| [`install-cli.sh`](#install-clish) | macOS, Linux, WSL, FreeBSD | Installs Node and OpenClaw into one directory (`~/.openclaw`). Needs no root access.          |
| [`install.ps1`](#installps1)       | Windows (PowerShell)       | Installs Node if needed, installs OpenClaw with npm (default) or Git, and can run onboarding. |

All three need Node **24.16.0+ on 24.x, or 26.1.0+**. For security, 24.24.0+ or 26.15.1+ is
strongly recommended. They also check that Node's SQLite library is safe to use. If your
Node does not qualify, they install one that does. Linux ARMv7 is not supported. See
[Node.js](/install/node).

If you run an installer again, it updates OpenClaw and keeps your config. `install.sh` and
`install.ps1` also run `openclaw doctor --fix`. A running Gateway restarts on its saved
port. On macOS and Linux, a Gateway you stopped stays stopped.

If an install fails, get help from the [OpenClaw community](https://community.openclaw.ai/).
Remove credentials and personal data from the output before you share it.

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

<Steps>
  <Step title="Install a supported Node.js runtime">
    <a id="ensure-a-supported-nodejs-runtime" />
    <a id="ensure-a-supported-node-js-runtime" />
    Uses your Node if it qualifies. Otherwise it installs Node 26 with Homebrew on macOS, or Node 24 LTS from NodeSource on Linux.

    On Alpine, it uses `apk`. If Alpine's SQLite is not safe, the installer stops. Use the `node:26.15.1-alpine` container or a glibc-based host instead.

  </Step>
  <Step title="Install Git if missing">
    <a id="ensure-git" />
    Uses your package manager, or Homebrew on macOS.
  </Step>
  <Step title="Install OpenClaw">
    - `npm` (default): installs the global npm package.
    - `git`: clones the repository, builds it, and creates `~/.local/bin/openclaw`.

  </Step>
  <Step title="Set up or refresh">
    - New install: starts onboarding. With `--no-onboard` or without a terminal, it prints the command to run later.
    - Existing install: refreshes the Gateway service and runs Doctor. A Doctor failure stops the installer. A plugin update failure is only a warning.
    - If `openclaw` is not on your `PATH`, prints the line to add to your shell profile. For zsh, that is `${ZDOTDIR:-$HOME}/.zshrc`.

  </Step>
</Steps>

If a download or connection stalls, the installer waits up to five minutes before it
gives up.

### Bun runtime

```sh
curl -fsSL https://openclaw.ai/install.sh | bash -s -- --runtime bun
```

This installs OpenClaw with its own Bun build and does not need Node. It works on macOS and
glibc Linux, on x64 and arm64. Windows, Alpine, and Git installs are not supported. Bun is
installed under `~/.openclaw/tools/`, or under `OPENCLAW_HOME` if you set it. See
[Bun-only global install](/install/bun#bun-only-global-install).

- On macOS, the installer uses Homebrew SQLite unless you set `OPENCLAW_SQLITE_LIBRARY`.
- When you run it again, it updates Bun and the Gateway service, but does not run Doctor.
- If it cannot edit your shell profile, it prints the `PATH` commands to run.
- `--bun-path` must be an absolute path to an OpenClaw Bun build, in a file named `bun` or `bun.exe`. A custom package spec needs this option.

To use mirrors, set:

| Variable                                | Replaces                                                 |
| --------------------------------------- | -------------------------------------------------------- |
| `OPENCLAW_INSTALL_NPM_REGISTRY`         | `https://registry.npmjs.org`                             |
| `OPENCLAW_INSTALL_BUN_PIN_URL`          | The URL of the Bun version pin. Can contain `{version}`. |
| `OPENCLAW_INSTALL_BUN_RELEASE_BASE_URL` | `https://github.com/openclaw/bun/releases/download`      |

### Existing nvm installations

The installer uses a Node version you already have in nvm when it qualifies, and prints the
`nvm use <version>` command to run later. Your default version does not change.

If none qualifies, it asks before it runs `nvm install 26`. If you decline, or run without a
terminal, it exits with an error and prints the commands to run.

If the installer finds nvm settings but cannot load nvm, it stops when it needs to install
Node.js or fix an unwritable Linux npm prefix. It leaves Node.js and your npm settings alone.

- **Still using nvm?** Set and export `NVM_DIR` to the directory containing `nvm.sh`, then
  run the installer again.
- **Uninstalled nvm?** Remove only obsolete nvm lines from the listed profiles. Move
  `~/.nvm` aside only if you no longer use it. Run `unset NVM_DIR` in the same terminal,
  then rerun the installer. Normal Node.js setup resumes. On Linux, if Node.js already
  qualifies but npm's global prefix is unwritable, the installer configures `~/.npm-global`
  for your user instead.

### Git installs

<a id="source-checkout-detection" />
<a id="source-build-toolchain" />

If you run the script inside an OpenClaw checkout, it asks whether to use that checkout or
the npm package. Without a terminal, it uses npm. An invalid method exits with code `2`.

With `--install-method git`, `--version` accepts a branch, a tag, or a full 40-character
commit SHA:

- `main` rebases your local `main` onto `origin/main`. `--no-git-update` skips the rebase.
- Other branches and tags are checked out detached. Your local branches do not change.
- An exact commit stops if the checkout has local changes or untracked files. Commit or stash them, or choose another directory with `--git-dir`.

The installer uses the pnpm version the checkout needs, without changing your global pnpm.
Before you build by hand, see [From source](/install#from-source).

If the installer stops because the Gateway needs the checkout for rollback, switch the
Gateway first. Use the full commit ID, and add `--profile <name>` to each command if the
Gateway uses a profile. If the service uses a custom `OPENCLAW_STATE_DIR` or
`OPENCLAW_CONFIG_PATH`, set the same value in your shell:

```bash
openclaw update --sha <commit> --no-restart
openclaw gateway start
openclaw gateway status --deep --require-rpc
```

When the Gateway runs the requested version, run the installer again.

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
Puts everything under one directory, `~/.openclaw` by default. FreeBSD and Alpine use the
system Node packages.
</Info>

Quote `--prefix` and `--git-dir` values that contain spaces.

### Flow (install-cli.sh)

<Steps>
  <Step title="Install local Node runtime">
    Downloads Node (default `24.24.0`) to `<prefix>/tools/node-v<version>` and checks its SHA-256.

    On Alpine, it installs `nodejs` and `npm` with `apk`. If Alpine's SQLite is not safe, use the `node:26.15.1-alpine` container or a glibc-based host.

  </Step>
  <Step title="Install Git if missing">
    <a id="ensure-git-1" />
    Uses apt, dnf, yum, or apk on Linux, and Homebrew on macOS. On FreeBSD, run `pkg install git` first.
  </Step>
  <Step title="Install OpenClaw under prefix">
    Installs with npm (default) or from a Git checkout, and creates `<prefix>/bin/openclaw`.
  </Step>
  <Step title="Refresh the Gateway service">
    If a Gateway service already runs from this prefix, the script updates and restarts it on its saved port. On Linux, a stopped service stays stopped.
  </Step>
  <Step title="Show PATH setup">
    If `<prefix>/bin` is not on your `PATH`, run the command it prints. To keep it, add `export PATH="$HOME/.openclaw/bin:$PATH"` to `~/.zshrc` or `~/.bashrc`.
  </Step>
</Steps>

- `--node-only` installs only Node. It does not work on Alpine or FreeBSD.
- `--runtime-only` installs Node and OpenClaw but skips onboarding and the Gateway service, even with `--onboard`.

### FreeBSD

FreeBSD supports only the npm method, with a published version or a built `.tgz` package.
First install the dependencies:

```sh
pkg install bash node24 npm-node24 git python3 gmake
```

If you installed OpenClaw with pkg or Ports, update it there instead. On FreeBSD,
`--node-version` sets the lowest system Node version to accept.

Codex has no FreeBSD version. For OpenAI models, set up an API-key auth profile and set
`agentRuntime.id: "openclaw"` for those models. API keys are billed separately from a
ChatGPT subscription. See [OpenAI setup](/providers/openai/setup) and
[runtime selection](/providers/openai/runtimes#implicit-agent-runtime).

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
| `--node-version <ver>`                  | Node version (default: `24.24.0`)                                                 |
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

<a id="ensure-powershell-windows-environment" />
<a id="ensure-powershell-%2B-windows-environment" />

Requires PowerShell 5 or later.

<Steps>
  <Step title="Install a supported Node.js runtime">
    <a id="ensure-a-supported-nodejs-runtime-1" />
    <a id="ensure-a-supported-node-js-runtime-1" />
    If needed, installs Node with winget, Chocolatey, or Scoop. If those fail, it downloads Node 26 to `%LOCALAPPDATA%\OpenClaw\deps\portable-node` and adds it to your user `PATH`.
  </Step>
  <Step title="Install OpenClaw">
    - `npm` (default): installs the global npm package for the selected `-Tag`.
    - `git`: clones the repository, builds it, and creates `%USERPROFILE%\.local\bin\openclaw.cmd`. If Git is missing, it downloads a private copy to `%LOCALAPPDATA%\OpenClaw\deps\portable-git`.

  </Step>
  <Step title="Refresh the Gateway and run Doctor">
    Restarts the Gateway task on its saved port and waits until it is ready. A task you disabled in Task Scheduler stays disabled. On upgrades and Git installs, it runs `openclaw doctor --fix --non-interactive`.
  </Step>
</Steps>

If the install fails, `iwr ... | iex` reports the error and keeps your PowerShell window
open. `powershell -File` and `pwsh -File` exit with a nonzero code.

`-NodeOnly` installs only Node into `-NodePrefix`, which must be an absolute private
directory, not a drive root. Your `PATH` does not change.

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

| Flag                        | Description                                                       |
| --------------------------- | ----------------------------------------------------------------- |
| `-InstallMethod npm\|git`   | Install method (default: `npm`)                                   |
| `-Tag <tag\|version\|spec>` | npm dist-tag, version, or package spec (default: `latest`)        |
| `-GitDir <path>`            | Checkout directory (default: `%USERPROFILE%\openclaw`)            |
| `-NoOnboard`                | Skip onboarding                                                   |
| `-NoGitUpdate`              | Skip `git pull`                                                   |
| `-DryRun`                   | Print actions only                                                |
| `-NodeOnly`                 | Install only a private Node runtime; leave PATH unchanged         |
| `-NodePrefix <path>`        | Required absolute private directory for `-NodeOnly`               |
| `-NodeVersion <version>`    | Exact Node version (`x.y.z`) for `-NodeOnly` (default: latest 26) |
| `-Help`                     | Show usage                                                        |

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
Pass options by name. For help, use `-Help`, with either the scriptblock form or a saved `install.ps1` file.
</Note>

---

## CI and automation

`install.sh` flags work the same as its environment variables.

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
    The `git` method needs it. npm installs can also need it for dependencies with Git URLs.
  </Accordion>

  <Accordion title="Why does npm hit EACCES on Linux?">
    npm's global directory belongs to root. `install.sh` can switch it to `~/.npm-global` and update your shell profile. With nvm, it uses an nvm Node version instead.
  </Accordion>

  <Accordion title='Windows: "npm error spawn git / ENOENT"'>
    Run the installer again, or install Git for Windows and reopen PowerShell.
  </Accordion>

  <Accordion title='Windows: "openclaw is not recognized"'>
    Run `npm config get prefix` and add that directory to your user PATH (no `\bin` suffix needed on Windows), then reopen PowerShell.
  </Accordion>

  <Accordion title="Windows: how to get verbose installer output">
    Use PowerShell tracing. `-Verbose` has no effect:

    ```powershell
    Set-PSDebug -Trace 1
    & ([scriptblock]::Create((iwr -useb https://openclaw.ai/install.ps1))) -NoOnboard
    Set-PSDebug -Trace 0
    ```

  </Accordion>

  <Accordion title="npm 12 refuses a local .tgz or .tar.gz file">
    The file name and its folder must not contain a comma. Move the file and try again.
  </Accordion>

  <Accordion title="The installed CLI says Node.js is unsupported">
    See [Private Node recovery](#private-node-recovery).
  </Accordion>

  <Accordion title="openclaw not found after install">
    Usually a PATH issue. See [Node.js troubleshooting](/install/node#troubleshooting).
  </Accordion>
</AccordionGroup>

## Private Node recovery

If you run `openclaw` with an unsupported Node, it can ask `Update NodeJS: Y/N [N]:`. Enter
**Y** to install a private Node under `~/.openclaw/tools/cli-node` (or under `OPENCLAW_HOME`
if you set it) and run your command again. Your system Node, shell settings, and Gateway service do not change. OpenClaw uses
the private Node on later runs, unless your active Node is supported.

This works on x64 and ARM64 macOS, Windows, and glibc Linux. OpenClaw never asks in CI,
without a terminal, or with `--json`, `--yes`, or `--non-interactive`. In those cases,
[update Node](/install/node) yourself, or use the "Node only" installer example for your
platform.

### Diagnostics on an unsupported Node

On Node 22 or later, these commands still work with an unsupported Node:

- `openclaw --version` and `openclaw --help`
- `openclaw gateway status`
- `openclaw doctor --lint` (plain `doctor` only checks and does not repair)
- `openclaw update status`
- `openclaw triage --json` and `openclaw triage --non-interactive`

They print `Running on an unsupported Node (<version>); diagnostics may show truncated text`.
Repairs, the Gateway, and agent runs need a supported Node.

## Related

- [Install overview](/install)
- [Updating](/install/updating)
- [Uninstall](/install/uninstall)
