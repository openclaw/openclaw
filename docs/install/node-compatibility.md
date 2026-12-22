---
summary: "Supported Node.js versions, security updates, SQLite requirements, and platform limits"
title: "Node.js compatibility"
read_when:
  - You need to check which Node.js versions OpenClaw supports
  - You want to understand a Node.js minimum version or platform support change
---

For installation steps, see [Node.js](/install/node). For macOS companion app requirements, see [macOS](/platforms/macos).

## Supported versions

| Line    | Status      | Minimum         | Notes                                                     |
| ------- | ----------- | --------------- | --------------------------------------------------------- |
| Node 27 | Development | `>=27.0.0`      | Accepted if its SQLite checks pass.                       |
| Node 26 | Recommended | `>=26.1.0`      | Faster Gateway startup and lower memory use than Node 24. |
| Node 24 | Supported   | `>=24.16.0 <25` | LTS line used by CI and the Linux installer.              |
| Node 25 | Unsupported | —               | Truncates text in SQLite.                                 |
| Node 23 | Unsupported | —               | Incompatible `node:sqlite` behavior.                      |
| Node 22 | Unsupported | —               | Truncates text in SQLite.                                 |

The exact engines expression is `>=24.16.0 <25 || >=26.1.0`.

Prerelease builds of Node 24 and 26 are rejected. Development builds of Node 27 are accepted.

For Bun, see [Bun](/install/bun).

## Security updates

Node **24.24.0+** or **26.15.1+** is strongly recommended. Older supported releases still run, with a warning at startup, during updates, and in Doctor:

- Node 26 before 26.15.1 has CVE-2026-143945, a critical `JSON.parse` memory corruption that a remote attacker can use to crash the process or run code.
- Node 24.24.0 and 26.15.0 contain the December 9, 2026 security fixes.
- Releases before 24.22.1 and 26.12.1 trust public keys compromised in the October 2026 eMudhra incident.

Restart the Gateway after you upgrade Node. `openclaw security audit` reports `runtime.node_security_patch` for the Node that runs the audit, which can differ from the Gateway's.

## How the gate decides

OpenClaw checks the version and then tests SQLite in that Node executable. A supported version is still refused if its SQLite library is unsafe or truncates text. Installers and updates also check the `engines.node` range of the release being installed, so an older release can require a different Node.

If an update asks for a different Node version, follow the [recovery sequence](/cli/update/repair-and-recovery#node-and-global-install-permissions).

## Why the floors exist

- **Database corruption:** SQLite before 3.51.3, 3.50.7 (3.50.x), or 3.44.6 (3.44.x) can corrupt a database when it resets the write-ahead log. A Node linked to the system SQLite can load an unsafe version even when Node itself is current.
- **Text truncation:** `node:sqlite` in Node 22.23.x, 24.15.0, 25.9.0, and 26.0.0 silently cuts text at an embedded NUL character. Node 24.16.0 and 26.1.0 fix this.

<a id="v8-compiler-settings" />

## Platform consequences

Official Node 24+ macOS binaries are built for **macOS 13.5+**, the oldest release Node supports. macOS does not block them on older releases, and the CLI and Gateway have been observed running on macOS 12 with official Node 24. OpenClaw does not test or support macOS 11 through 13.4, so features that ship their own native binaries can still fail there. The companion app has separate [macOS requirements](/platforms/macos).

Supported Node lines have no official **Linux ARMv7** builds. Use a 64-bit operating system on compatible ARM hardware, or another supported host.

On RPM-based distributions, the installer preserves a supported distro-owned Node package that links unsafe system SQLite and provisions a separate user-space runtime for OpenClaw.

## What the installer provisions

| Platform        | Installer path                              | Node provisioned                                                                           |
| --------------- | ------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Linux           | `install.sh`: apt/dnf/yum via NodeSource    | Node 24.x LTS.                                                                             |
| Linux and macOS | Rootless `install-cli.sh`                   | Node 24.24.0 by default; existing runtime reuse and explicit version selection can differ. |
| macOS           | `install.sh`: Homebrew `node`               | Node 26; no exact patch pinned, and an existing supported Node can be retained.            |
| Windows         | `install.ps1`: Chocolatey, Scoop, or winget | LTS package; no exact patch pinned, validated after installation.                          |
| Windows         | `install.ps1`: portable fallback            | Latest 26.x Windows zip.                                                                   |

See [Installer internals](/install/installer) for provisioning details.

## Check your runtime

```bash
node -v
```

Use a supported Node release for the recommended installation path. A broken TEXT decoder is refused with this diagnostic:

> `Node <v>: node:sqlite truncates TEXT at embedded NUL (nodejs/node#61954); use 24.16+/26.1+ or a build with the fix`

## Related

- [Bun](/install/bun)
- [Installer internals](/install/installer)
- [Linux](/platforms/linux)
- [macOS](/platforms/macos)
- [Node.js](/install/node)
