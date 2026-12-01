---
summary: "Supported Node.js versions, SQLite requirements, platform limits, and release history"
title: "Node.js compatibility"
read_when:
  - You need to check which Node.js versions OpenClaw supports
  - You want to understand a Node.js minimum version or platform support change
---

This reference covers supported Node.js lines, why the minimum versions exist, and how they changed across OpenClaw releases. For installation steps, see [Node.js](/install/node); for macOS companion app requirements, see [macOS](/platforms/macos).

## Supported versions

| Line    | Status      | Minimum         | Notes                                                                                                              |
| ------- | ----------- | --------------- | ------------------------------------------------------------------------------------------------------------------ |
| Node 27 | Development | `>=27.0.0`      | Releases and well-formed HEAD, nightly, and other prerelease labels are accepted, subject to SQLite safety checks. |
| Node 26 | Recommended | `>=26.12.0`     | Faster Gateway startup and lower memory use than Node 24.                                                          |
| Node 24 | Supported   | `>=24.22.3 <25` | LTS line used by CI and the Linux installer.                                                                       |
| Node 25 | Unsupported | —               | Excluded for embedded-NUL TEXT truncation.                                                                         |
| Node 23 | Unsupported | —               | Excluded earlier for incompatible `node:sqlite` behavior.                                                          |
| Node 22 | Unsupported | —               | Unsupported since the 24.16.0/26.1.0 floor.                                                                        |

The exact engines expression is `>=24.22.3 <25 || >=26.12.0`. It remains the documented support policy and the `package.json` engine range used by package managers.

For majors newer than the highest supported floor (currently Node 26), OpenClaw
checks well-formed prerelease labels using their numeric core: `27.0.0-head`
and `27.0.0-nightly20261018f88a1d25e9` are checked as `27.0.0`. Prereleases on
Node 24 and 26 remain rejected, including `24.22.3-rc.1` and `26.12.1-rc.1`.
Node 27 development builds are accepted without changing the installer or Docker
defaults; Node 26 remains recommended and Node 24 remains the CI runtime.

The Bun opt-in runtime requires **Bun 1.4.4+** or the pinned OpenClaw fork; see [Bun compatibility](/install/bun-compatibility).

## How the gate decides

Startup, doctor, Gateway runtime selection, update preflight, and installer runtime validation check the actual `node:sqlite` binding: it must be present, load a WAL-safe SQLite library, and preserve embedded and trailing NULs through TEXT, BLOB, and JSON round trips. The check uses an in-memory database and caches the current process result; checks of another executable run the same check in that executable with a bounded timeout. A build within the supported version table is refused if the check fails.

Startup and Gateway runtime selection enforce the compatibility floors above. The separate eMudhra security patch shipped in Node 24.22.1 and 26.12.1. It rejects the public keys compromised in October 2026 even when older roots are supplied explicitly. Every supported Node 24 release includes it. Node 26.12.0 is supported but lacks this patch, so use 26.12.1+ on Node 26.

On Node 26.12.0, startup prefers an already-installed patched Node. If none is available, it prints one security warning to stderr and continues. It never downloads a runtime solely for the certificate patch. The warning leaves machine-readable stdout intact, including `--json`. Native browser and exact-process relay entrypoints keep their existing process ownership and warn without selecting another runtime. `openclaw update` and Doctor also report the risk rather than refusing solely for this recommendation. Plain `openclaw security audit` reports `runtime.node_security_patch` for the Node running the audit; it does not infer the Node used by a different Gateway service. Bun is checked under its own policy. Node 22, 23 and 25 remain unsupported.

Installers retain the numeric Node requirement and add the check as a second gate. Package and Git update preflight also require the selected target's `engines.node` range numerically, including any fallback runtime. A passing check cannot relax another package's requirements: an older release may still enforce its version table at startup.

Update recovery recommends the lowest standard release satisfying both the
candidate's engine range and this updater's supported range above. For example,
an older candidate requiring `>=22.19.0` still needs a recommendation of 24.22.3
so the updater can run. If the ranges have no common supported release, the
message identifies both ranges and asks you to select a compatible target.
After selecting the runtime, continue through the retained absolute launcher so
the updater rechecks prefix and service ownership before installation; follow the complete
[recovery sequence](/install/update-troubleshooting#node-and-global-install-permissions).

## Why the floors exist

On Windows, an older SQLite build can fail to reopen a database if another process still has its write-ahead log (WAL) index, the `-shm` file, mapped into memory. [SQLite fixed recovery with a mapped index](https://github.com/sqlite/sqlite/commit/5ee733befea57e6a12943273fe98b4f3d722b8f6). Official [Node 24.22.3](https://nodejs.org/en/blog/release/v24.22.3) and [Node 26.12.0](https://nodejs.org/en/blog/release/v26.12.0) include the fix. OpenClaw applies these Node minimums on every platform. No database repair or sidecar deletion is needed for this change.

OpenClaw checks the **loaded SQLite version on every OS**, including for future-major Node releases, HEAD builds, and nightlies. The Windows VFS in the upstream [3.50](https://github.com/sqlite/sqlite/blob/version-3.50.0/src/os_win.c) through [3.53](https://github.com/sqlite/sqlite/blob/version-3.53.4/src/os_win.c) release lines propagates the mapped-file truncate failure. Use a runtime with **SQLite 3.54.0 or newer**. The older 3.44 maintenance line predates that VFS path; 3.44.6+ on that line still satisfies the separate WAL-reset check.

The gate reads `sqlite_version()` from the library the runtime opens. It does not infer the library from a Node version or reproduce a Windows crash on startup. A vendor backport that still reports a 3.50–3.53 version is therefore refused. If Node is below the supported version range, upgrade Node first: changing system SQLite alone cannot make that Node release supported. If a supported Node uses an affected shared system SQLite, upgrade that library or switch to an official Node build. For an embedded SQLite, upgrade the runtime.

The separate **SQLite WAL-reset corruption bug** requires a safe loaded library: SQLite **3.51.3+**, **3.50.7+ within 3.50.x**, or **3.44.6+ within 3.44.x**. OpenClaw validates the library actually loaded because Node builds linked to shared system SQLite can use a different version from Node's own metadata.

Separately, the **`node:sqlite` TEXT decoder** in Node 22.23.x, 24.15.0, 25.9.0, and 26.0.0 silently truncates values at embedded NUL characters. The first fixed releases are Node 24.16.0 and 26.1.0; a WAL-safe SQLite library does not fix this decoder. Node 23 was excluded earlier for incompatible `node:sqlite` behavior.

## Completed SQLite iterators

Older Node SQLite bindings, including Node 24.18.0, can restart a completed SELECT iterator and leave a reader blocking WAL checkpoints. OpenClaw closes completed iterators and keeps later calls terminal, including after explicit iterator return. If a database WAL keeps growing on an older installation, update OpenClaw and use a supported, security-patched Node release. Do not delete live `-wal` or `-shm` files.

## V8 compiler settings

OpenClaw keeps Node's default V8 compiler settings, including Maglev and concurrent Sparkplug. Its executable entrypoints close their owned resources, await accepted work, and record `process.exitCode` before returning. They do not force normal termination with `process.exit()`.

On affected Node 24 and 26 releases, forced exit can join a compiler worker that is waiting for main-thread garbage collection, deadlocking after output has already appeared ([nodejs/node#64274](https://github.com/nodejs/node/issues/64274)). Natural shutdown lets Node tear down the isolate before joining the platform workers. The runtime boundary linter rejects `process.exit()` and `process.reallyExit()` so new entrypoints retain this lifecycle. This does not fix unrelated native shutdown stalls, including macOS system-certificate enumeration; system certificate trust remains enabled.

## Platform consequences

Official Node 24+ macOS binaries are built for **macOS 13.5+**, the oldest release Node supports. macOS does not block them on older releases, and the CLI and Gateway have been observed running on macOS 12 with official Node 24. OpenClaw does not test or support macOS 11 through 13.4, so features that ship their own native binaries can still fail there. The companion app has separate [macOS requirements](/platforms/macos).

Supported Node lines have no official **Linux ARMv7** builds. Use a 64-bit operating system on compatible ARM hardware, or another supported host.

On RPM-based distributions, the installer preserves a supported distro-owned Node package that links unsafe system SQLite and provisions a separate user-space runtime for OpenClaw.

## What the installer provisions

Recommended, supported, and provisioned are three different things.

| Platform        | Installer path                              | Node provisioned                                                                           |
| --------------- | ------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Linux           | `install.sh`: apt/dnf/yum via NodeSource    | Node 24.x LTS.                                                                             |
| Linux and macOS | Rootless `install-cli.sh`                   | Node 24.22.3 by default; existing runtime reuse and explicit version selection can differ. |
| macOS           | `install.sh`: Homebrew `node`               | Node 26; no exact patch pinned, and an existing supported Node can be retained.            |
| Windows         | `install.ps1`: Chocolatey, Scoop, or winget | LTS package; no exact patch pinned, validated after installation.                          |
| Windows         | `install.ps1`: portable fallback            | Latest 26.x Windows zip.                                                                   |

See [Installer internals](/install/installer) for provisioning details.

## Check your runtime

```bash
node -v
```

If your version is below the minimum, [upgrade Node](/install/node#install-node) before updating OpenClaw. If your version is supported but OpenClaw reports that `node:sqlite` truncates TEXT at embedded NUL, switch to a build with a working `node:sqlite` binding.

## History across releases

Rows identify the first effective release, including a beta when applicable. Recommendation and installer changes are listed even when the numeric requirement stayed the same.

| Release                              | Node requirement                                 | What changed and why                                                                                                                                                                                                                                             |
| ------------------------------------ | ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Unreleased (main)                    | `>=24.22.3 <25 \|\| >=26.12.0`                   | Raises both Node minimums and refuses loaded SQLite 3.50–3.53 on every OS for mapped WAL-index recovery. Future-major eligibility and the separate certificate recommendation are unchanged.                                                                     |
| v2026.10.10 (stable)                 | `>=24.16.0 <25 \|\| >=26.1.0`                    | Restored the pre-security compatibility floors. Node 24.22.1/26.12.1 remained recommended for the certificate fix; missing that patch alone did not make a compatible runtime unsupported. #186589                                                               |
| v2026.10.6 and v2026.9.34            | `>=24.22.1 <25 \|\| >=26.12.1`                   | Requires the eMudhra compromised-key rejection releases, including for builds whose SQLite capability check passes. Preserves diagnostics/update recovery, SQLite safety checks, and well-formed future-major development labels. Node 22/23/25 remain excluded. |
| v2026.9.3                            | `>=24.16.0 <25 \|\| >=26.1.0`                    | Raises the Node 24 floor and drops Node 22 and 25 to prevent embedded-NUL TEXT truncation; Node 23 remains excluded. Official Node-based support for macOS 11–13.4 and Linux ARMv7 provisioning ends. #140672                                                    |
| v2026.8.2                            | `>=22.22.3 <23 \|\| >=24.15.0 <25 \|\| >=25.9.0` | Preserves supported RPM-owned Node packages with unsafe system SQLite and provisions a separate user-space runtime. The numeric range and loaded-library safety requirement stay unchanged. #134166                                                              |
| v2026.8.1                            | `>=22.22.3 <23 \|\| >=24.15.0 <25 \|\| >=25.9.0` | Rootless defaults advance to 24.19.0, or 22.23.2 on ARMv7. Linux package provisioning returns to Node 24 LTS to avoid prerelease repository builds. #130369                                                                                                      |
| v2026.8.1-beta.3; stable v2026.8.1   | `>=22.22.3 <23 \|\| >=24.15.0 <25 \|\| >=25.9.0` | Centralizes release classification in `node-version.mjs`, rejecting prerelease, nightly, and malformed version labels. #124812                                                                                                                                   |
| v2026.7.2-beta.5; stable v2026.8.1   | `>=22.22.3 <23 \|\| >=24.15.0 <25 \|\| >=25.9.0` | Recommends Node 26 for faster Gateway startup and lower memory use than Node 24. CI and release workflows retain Node 24. #114399                                                                                                                                |
| v2026.7.1; main v2026.7.2-beta.1     | `>=22.22.3 <23 \|\| >=24.15.0 <25 \|\| >=25.9.0` | Requires builds carrying the SQLite WAL-reset fix, validates the actual loaded SQLite library, and excludes all Node 23. Shipped through a release cherry-pick. #106065                                                                                          |
| v2026.7.1-beta.2                     | `>=22.19.0 <23 \|\| >=23.11.0`                   | Excludes Node 23.0–23.10 for incompatible SQLite behavior in the dialect's `StatementSync.columns()` path. Superseded before stable v2026.7.1. #99832                                                                                                            |
| v2026.5.16-beta.7; stable v2026.5.18 | `>=22.19.0`                                      | Raises the floor with the Pi dependencies' update to 0.75.1. Node 24 remains recommended.                                                                                                                                                                        |
| v2026.5.9-beta.1; stable v2026.5.12  | `>=22.16.0`                                      | Raises the floor for the native SQLite Kysely dialect's use of `StatementSync.columns()` to identify result-producing statements. #78921                                                                                                                         |
| v2026.3.24-beta.2; stable v2026.3.24 | `>=22.14.0`                                      | Lowers the floor from 22.16 so npm installs and self-updates do not strand existing Node 22.14 users.                                                                                                                                                            |
| v2026.3.12                           | `>=22.16.0`                                      | Raises the floor from 22.12 and makes Node 24 the default/recommended line for installs, CI, and releases. The recorded change does not identify a specific missing API.                                                                                         |
| v2026.2.6                            | `>=22.12.0`                                      | Aligns the startup guard with the package requirement because Matrix's SDK requires 22.12 and older runtimes produce misleading module-not-found errors. #5370                                                                                                   |
| v2026.1.5 (earlier v2.0.0-beta3)     | Package `>=22.12.0`; startup `>=22.0.0`          | Raises the package floor from 22.0 to 22.12 without a recorded API-specific reason. Startup validation temporarily retains the older minimum.                                                                                                                    |
| Before 2026                          | `>=22.0.0`                                       | The earliest package engine declaration requires Node 22; no narrower runtime-feature justification is recorded.                                                                                                                                                 |

## Related

- [Bun compatibility](/install/bun-compatibility)
- [Installer internals](/install/installer)
- [Linux](/platforms/linux)
- [macOS](/platforms/macos)
- [Node.js](/install/node)
