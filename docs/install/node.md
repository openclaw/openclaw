---
summary: "Install and configure Node.js for OpenClaw - version requirements, install options, and PATH troubleshooting"
title: "Node.js"
read_when:
  - "You need to install Node.js before installing OpenClaw"
  - "You installed OpenClaw but `openclaw` is command not found"
  - "npm install -g fails with permissions or PATH issues"
---

OpenClaw requires **Node 24.16.0+ on the 24.x line, or Node 26.1.0+**. **Use Node 26**: it starts the Gateway faster and uses less memory. Node 22, 23, and 25 are unsupported.

The [installer script](/install#recommended-installer-script) installs Node for you when it is missing: Node 26 on macOS, Node 24 LTS on Linux. Use this page to set up Node yourself or fix a PATH problem.

## Check your version

```bash
node -v
```

| Version                                     | Status                                         |
| ------------------------------------------- | ---------------------------------------------- |
| `v26.15.1` or newer                         | Recommended                                    |
| `v24.24.0` or newer 24.x                    | Supported LTS                                  |
| `v26.1.0`–`v26.15.0`, `v24.16.0`–`v24.23.x` | Accepted, but missing security fixes. Upgrade. |
| Node 27, including development builds       | Accepted                                       |
| Node 22, 23, 25, and 24/26 prereleases      | Unsupported                                    |

Node 26 before 26.15.1 is affected by CVE-2026-143945, a critical `JSON.parse` memory corruption. Startup, Doctor, updates, and the security audit warn about it.

In the Control UI, admins can open **Notifications → System** to see a security warning
for the Node.js version running the Gateway. Updating Node in your shell does not
change a running service: restart the Gateway with the patched runtime, then reconnect
to verify the fix.

Upgrade Node before updating OpenClaw to avoid SQLite TEXT truncation. See [Node.js compatibility](/install/node-compatibility) for the SQLite safety floors and macOS/ARMv7 support limits.

### Update from the CLI

If you run `openclaw` with an incompatible Node.js, it looks for a compatible one
and retries your command with it. It checks OpenClaw's private runtime, the managed
Gateway service, PATH, nvm, fnm, Volta, and Homebrew.

Set version-manager roots in your shell environment. `.env` values are not used for
this search. Relative PATH entries and runtimes inside the current directory are
skipped.

If none is found and you are in an interactive terminal, the CLI offers:

```text
Update NodeJS: Y/N [N]:
```

- **Y** downloads a checksum-verified Node.js to `~/.openclaw/tools/cli-node` (or under `OPENCLAW_HOME`) and retries the command. It does not change your system Node.js or shell settings. Later commands reuse it whenever the active Node.js is incompatible.
- **N** or Enter changes nothing and shows manual upgrade steps.

The download supports macOS, Windows, and glibc-based Linux on x64/ARM64. Install Node yourself on Alpine/musl and other architectures. Non-interactive, CI, JSON, and `--yes` runs never prompt or install Node at startup. `hooks relay` and `webhooks gmail run` always need a compatible Node.js on PATH.

### Node requirements during an update

`openclaw update` checks the new release's Node requirements before replacing
anything. If the current Node cannot run it, the updater uses a compatible installed
Node or downloads a private one on the platforms above. This also works with `--yes`
and `--json`.

After you switch Node versions with a version manager, `openclaw update` updates the
installation you ran it from and points its Gateway service there. On Windows, with
`--no-restart`, or when the service definition cannot be changed, it updates the
service's own installation instead and does not repoint the service. Update pinned crontab paths and external schedulers
yourself.

## Install Node

<Tabs>
  <Tab title="macOS">
    **Homebrew** (recommended):

    ```bash
    brew install node
    ```

    Or download the macOS installer from [nodejs.org](https://nodejs.org/).

  </Tab>
  <Tab title="Linux">
    **Ubuntu / Debian:**

    ```bash
    curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
    sudo apt-get install -y nodejs
    ```

    **Fedora / RHEL:**

    ```bash
    sudo dnf install nodejs
    ```

    Some distro Node packages use an unsafe system SQLite library. The OpenClaw installer detects this and uses its own Node runtime without removing the distro package.

    Or use a version manager (see below).

  </Tab>
  <Tab title="Windows">
    **winget** (recommended):

    ```powershell
    winget install OpenJS.NodeJS.LTS
    ```

    **Chocolatey:**

    ```powershell
    choco install nodejs-lts
    ```

    Or download the Windows installer from [nodejs.org](https://nodejs.org/).

  </Tab>
</Tabs>

<Accordion title="Using a version manager (nvm, fnm, mise, asdf)">
  Version managers let you switch between Node versions easily. Popular options:

- [**fnm**](https://github.com/Schniz/fnm) - fast, cross-platform
- [**nvm**](https://github.com/nvm-sh/nvm) - widely used on macOS/Linux
- [**mise**](https://mise.jdx.dev/) - polyglot (Node, Python, Ruby, etc.)

Example with fnm:

```bash
fnm install 26
fnm use 26
```

  <Warning>
  Initialize your version manager in your shell startup file (`${ZDOTDIR:-$HOME}/.zshrc` for zsh or `~/.bashrc` for Bash). If you skip this, `openclaw` may not be found in new terminal sessions because PATH won't include Node's bin directory.
  </Warning>
</Accordion>

## Troubleshooting

### Homebrew upgrades while the Gateway is running

Restart the Gateway after upgrading Node with Homebrew. Until then it keeps running on the old version, and some tasks can fail and ask you to restart.

On macOS, if LAN or tailnet clients stop reaching a Node service after the upgrade, check the Application Firewall; see [macOS permissions](/platforms/mac/permissions#incoming-connections-after-a-node-upgrade).

### `openclaw: command not found`

This almost always means npm's global bin directory isn't on your PATH.

<Steps>
  <Step title="Find your global npm prefix">
    ```bash
    npm prefix -g
    ```
  </Step>
  <Step title="Check if it's on your PATH">
    ```bash
    echo "$PATH"
    ```

    Look for `<npm-prefix>/bin` (macOS/Linux) or `<npm-prefix>` (Windows) in the output.

  </Step>
  <Step title="Add it to your shell startup file">
    <Tabs>
      <Tab title="macOS / Linux">
        Add to `${ZDOTDIR:-$HOME}/.zshrc` for zsh or `~/.bashrc` for Bash:

        ```bash
        export PATH="$(npm prefix -g)/bin:$PATH"
        ```

        Then open a new terminal (or run `rehash` in zsh / `hash -r` in bash).
      </Tab>
      <Tab title="Windows">
        Add the output of `npm prefix -g` to your system PATH via Settings → System → Environment Variables.
      </Tab>
    </Tabs>

  </Step>
</Steps>

### Permission errors on `npm install -g` (Linux)

If you see `EACCES` errors, switch npm's global prefix to a user-writable directory:

```bash
mkdir -p "$HOME/.npm-global"
npm config set prefix "$HOME/.npm-global"
export PATH="$HOME/.npm-global/bin:$PATH"
```

Add the `export PATH=...` line to `~/.bashrc` for Bash or `${ZDOTDIR:-$HOME}/.zshrc` for zsh to make it permanent.

## Related

- [Install Overview](/install) - all installation methods
- [Updating](/install/updating) - keeping OpenClaw up to date
- [Getting Started](/start/getting-started) - first steps after install
