---
summary: "Write a setup command, prepare Windows images, and build a custom node package"
title: "Worker setup and bundle installation"
doc-schema-version: 1
read_when: "You are writing a profile setup command, or you need a custom node distribution."
---

OpenClaw installs itself on workers from the running Gateway. A profile needs setup only for extra machine packages. Put repository dependencies and startup commands in the [cloud environment file](/gateway/cloud-workers/environment-file).

## Automatic Linux Node toolchains

Linux x64 and arm64 workers need no Node.js setup. OpenClaw uses a supported Node on `PATH`, or installs an official release and checks its SHA-256. That needs glibc, `curl`, `tar`, `sha256sum`, and HTTPS access to nodejs.org.

For your repository, OpenClaw reads the Node version from the first of these files:

1. `.nvmrc`
2. `.node-version`
3. `.tool-versions` (`nodejs` or `node`)
4. `mise.toml` (`[tools] node`)
5. `package.json` `engines.node`

An invalid version or missing release fails with a hint. If `packageManager` is set, Corepack commands are available without sudo.

On macOS and Windows, the image or setup command must supply Node.js.

## Platform certificate trust

On Linux, enrollment runs `/usr/sbin/update-ca-certificates` when it is available. Images that do not run as root need passwordless sudo for that command. If it fails, enrollment stops.

## The setup command

`settings.setup` runs on a new machine before the repository is prepared. It can run more than once, so make it safe to repeat. Machines started from a snapshot skip it, because the snapshot already has its results. Use `postStartCommand` for processes that must start on every worker.

- Do not install OpenClaw in setup.
- Wait for cloud-init, and use your package manager's lock-wait option. Otherwise the first dispatch can fail on a held lock.
- If setup fails, the machine is stopped and the error is shown.

### Protected setup secrets

Use [setup secrets](/gateway/config-cloud-workers#setup-secrets) for private packages. Keep raw credentials out of setup commands and files.

### Native Windows prerequisites

With `windows/normal`, setup runs in Windows PowerShell. Linux, macOS, and WSL2 use a POSIX shell. A profile with setup cannot switch between the two; create a separate profile with `settings.target: "windows/normal"`.

The image must supply:

- A supported Node.js release and `tar.exe` on the machine `PATH`. Profiles with `install: "npm"` also need npm next to `node.exe`.
- For workers without a desktop, Crabbox's launcher at `C:\Program Files\Crabbox\bin\Start-CrabboxDetachedProcess.ps1`.
- For desktop workers, the [desktop prerequisites](/gateway/cloud-workers/desktop#native-windows-prerequisites).

This setup command checks for Node.js:

```powershell
$ErrorActionPreference = 'Stop'
& (Get-Command node.exe -CommandType Application -ErrorAction Stop).Source --version
exit $LASTEXITCODE
```

If tools fail because paths are too long, create a new worker. New workers use shorter paths.

## Bundle installation

The Gateway packages its own installation and sends it to the worker. The package contains code only, never your config, credentials, or sessions. The worker checks its size and SHA-256 before installing it.

- **Source checkouts:** run `pnpm build` and restart the Gateway before you dispatch. Missing or old build output gives an error.
- **`install: "bundle"`** includes the dependencies, so the worker does not run npm.
- **`install: "npm"`** installs from the npm registry on the worker. Use it for an operating system or CPU that your Gateway has no dependencies for.
- **Bundled plugins:** the plugins that the session's runtime needs are included.

The Gateway log shows how long each step takes in lines that contain `openclaw-bootstrap-`.

### Run workers on a different OS or CPU

A bundle needs dependencies built for the worker's platform. A macOS dependency tree does not work on Linux. Prepare each platform under `node-runtime-dependencies/<platform>-<arch>/` in the OpenClaw package, for example `linux-x64`. Each directory needs:

- The exact root `package.json`.
- The full production `node_modules`, installed on that platform from the frozen lockfile, with linked workspace packages.
- The dependency directories of the selected plugins under `extensions/`.
- A `runtime-input.json` with `platform`, `arch`, `packageJsonSha256`, and `lockfileSha256`. The hashes must match the Gateway's `package.json` and `pnpm-lock.yaml`.

Keep all links inside the directory, and start a real worker on each platform before you rely on it.

### Reuse a node runtime archive after Gateway restart

On Linux and macOS, you can ship a prepared archive in your deployment image to save build time after a restart. Copy it next to the running OpenClaw package's `package.json`:

```bash
cp /path/to/prepared/node-runtime.tgz /path/to/openclaw/node-runtime.tgz
```

If it does not match the running version or plugins, OpenClaw builds a new one. Replace or remove the file when you change either.

## Build a complete custom node package

Cloud workers do not need this. Use it to install a custom build, including plugins that the core package leaves out, on your own machines.

Run it in a clean, trusted checkout with dependencies installed:

```bash
source_sha="$(git rev-parse HEAD)"
node scripts/package-openclaw-for-docker.mjs \
  --bundle-plugin codex \
  --pnpm-pack \
  --allow-unreleased-changelog \
  --output-dir .artifacts/cloud-node \
  --output-name "openclaw-cloud-${source_sha}.tgz"
shasum -a 256 ".artifacts/cloud-node/openclaw-cloud-${source_sha}.tgz"
```

- Repeat `--bundle-plugin <id>` for each extra plugin.
- Use `--skip-build` only with a complete build from the same commit.
- Record the commit and the SHA-256. Different unreleased builds can share a version.

Copy the archive to the target, verify its SHA-256, then install it and check the version as the user who will run it:

```bash
sudo sh -c 'umask 022 && npm install -g /tmp/openclaw-cloud.tgz'
openclaw --version
```

The target needs access to the npm registry. If an earlier install is not readable, fix the permissions on the package and its parent directories first.

Do not copy a plugin into an installed release. On update, Doctor removes separately installed copies of a plugin that this package includes. Your plugin settings and data are kept.

## Related

- [Cloud environment file](/gateway/cloud-workers/environment-file)
- [Warm images](/gateway/cloud-workers/warm-images)
- [Troubleshooting](/gateway/cloud-workers/troubleshooting)
