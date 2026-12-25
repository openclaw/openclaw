---
summary: "Run OpenClaw on Bun: requirements, install, macOS SQLite, updates, and limits"
read_when:
  - You want to run OpenClaw with the latest stable Bun or pinned OpenClaw fork
  - You need to select a SQLite library for Bun on macOS
  - You want to run package scripts with Bun
title: "Bun"
---

Node is the default and recommended runtime. Bun is opt-in for the CLI, Gateway, and managed node host. Desktop apps manage their own runtime: see [macOS](/platforms/macos), [Linux](/platforms/linux#adopt-the-bundled-runtime), and [Windows](/platforms/windows).

## Requirements

- **Bun:** the latest stable release (currently 1.5.0) or the pinned [OpenClaw Bun fork](https://github.com/openclaw/bun). Releases older than 1.4.4 are rejected.
- **SQLite:** 3.51.3+, 3.50.7+ within 3.50.x, or 3.44.6+ within 3.44.x. Linux and Windows builds of Bun include a suitable library. On macOS, run `brew install sqlite` first.

<Warning>
Stock Bun only partly rejects the certificate keys compromised in the October 2026 eMudhra incident: saved TLS sessions and QUIC early data can bypass the check. Use a [patched Node](/install/node-compatibility#supported-versions) or the pinned fork for full rejection.
</Warning>

<a id="bun-only-installs" />

## Bun-only global install

On macOS and glibc Linux (arm64 or x64), the installer sets up OpenClaw without Node:

```sh
curl -fsSL https://openclaw.ai/install.sh | bash -s -- --runtime bun
```

It downloads and verifies the Bun fork pinned by that OpenClaw release, installs Homebrew SQLite on macOS if needed, and pins existing Gateway services to that Bun. Stock Bun, git-checkout builds, Windows, and musl/Alpine are not supported by this path.

| Option                                     | Effect                                                              |
| ------------------------------------------ | ------------------------------------------------------------------- |
| `--version <version-or-dist-tag>`          | Select an OpenClaw release.                                         |
| `--bun-path <path>` or `OPENCLAW_BUN_PATH` | Use an existing fork executable named `bun`. It must match the pin. |
| `--dry-run`                                | Show the plan. Fetches only metadata.                               |
| `--no-onboard`                             | Skip setup. A fresh installation then has no Gateway service.       |

Custom package specs require `--bun-path` and must include their Bun pin.

To install manually with a supported fork executable:

```sh
OPENCLAW_PACKAGE_BUN_LAUNCHER=/absolute/path/to/bun /absolute/path/to/bun add -g --trust openclaw
export PATH="$(/absolute/path/to/bun pm bin -g):$PATH"
openclaw --version
```

If a `node` is also on PATH, it must be a [supported version](/install/node-compatibility); an alias to Bun does not count.

If the `openclaw` command is missing or points to a moved Bun, run `<bun> <package-root>/openclaw.mjs doctor --fix`. Install paths that contain a newline or carriage return get no `openclaw` command; run `<bun> <package-root>/openclaw.mjs` directly.

## Run the Gateway or a node host with Bun

```sh
openclaw gateway install --runtime bun --runtime-path /absolute/path/to/bun --force
openclaw node install --runtime bun
```

Updates and Doctor keep the pinned Bun. If the Gateway runs from a different installation than your CLI, repair it from its own installation: `<bun> <service-root>/openclaw.mjs doctor --fix`.

To onboard from a source checkout with a Bun Gateway:

```sh
bun --no-install openclaw.mjs onboard --install-daemon --daemon-runtime bun
```

Use `--no-install` whenever you start OpenClaw with Bun directly, so that a missing import fails instead of downloading a package. OpenClaw adds it to the services it manages.

<a id="sqlite-library-selection" />

## SQLite library on macOS

OpenClaw does not use Apple's system SQLite, because its read-only database connections fail there. It uses the first of these libraries that meets the version requirement and can load extensions:

1. `OPENCLAW_SQLITE_LIBRARY`
2. `$HOMEBREW_PREFIX/opt/sqlite/lib/libsqlite3.dylib`
3. `/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib`
4. `/usr/local/opt/sqlite/lib/libsqlite3.dylib`
5. `/opt/local/lib/libsqlite3.dylib` (MacPorts)

`openclaw doctor` and the Gateway startup log show the selected library.

| Error                                    | Fix                                                                                                                      |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `No supported SQLite library for Bun...` | Run `brew install sqlite`, or set `OPENCLAW_SQLITE_LIBRARY`. x64 Bun under Rosetta needs an x86_64 or universal library. |
| `Cannot use SQLite library <path>...`    | Fix or unset `OPENCLAW_SQLITE_LIBRARY`.                                                                                  |
| `SQLite already loaded`                  | Remove any preload that calls `Database.setCustomSQLite()`, and set `OPENCLAW_SQLITE_LIBRARY` instead.                   |

A managed service saves `OPENCLAW_SQLITE_LIBRARY` and `HOMEBREW_PREFIX` when you install it. To change them, set the new values in your shell and reinstall with `openclaw gateway install --runtime bun --force`. If an update prints a recovery command, copy it with its `OPENCLAW_SQLITE_LIBRARY` prefix.

Node, Linux, and Windows ignore `OPENCLAW_SQLITE_LIBRARY`.

## Update from 2026.9.9 or earlier

These updaters do not support a Bun Gateway and can stop with `global-install-failed`. The existing Gateway keeps running. For this one update, run both the Gateway and the updater on Node, then switch back:

```sh
node=/path/to/node-24/bin/node
bun=/path/to/bun
package=/path/to/lib/node_modules/openclaw
export PATH="/path/to/node-24/bin:$PATH"

"$node" "$package/openclaw.mjs" gateway install --runtime node --runtime-path "$node" --force --json
"$node" "$package/openclaw.mjs" update --yes
"$bun" --no-install "$package/openclaw.mjs" gateway install --runtime bun --runtime-path "$bun" --force --json
```

Wait for the Gateway to report ready after each step. If a 2026.9.7 update fails, its rollback can take about 20 minutes to finish; let it complete, then follow the recovery command it prints.

<a id="sqlite-worker-lifecycle" />

## Known limitations

- **Terminals:** on macOS and Linux, the pinned fork runs terminals without Node. Stock Bun needs Node installed for them, except in [standalone builds](/install/standalone).
- **SQLite files:** stock Bun and Bun on Windows can keep database files open after OpenClaw closes them. Use Node or the pinned fork when files must be released promptly.
- **Desktop apps opened by computer control:** on stock Bun, an app can be closed about 30 seconds after the action that opened it finishes.
- **Chrome extension on Windows:** run `openclaw browser extension install` with Node.
- **Node host updates on Windows:** a Bun-only node host cannot update itself. It logs a failure every hour and stays on its current version.
- **Memory search:** without extension support in SQLite, vector search still works but is slower on large indexes. See [Memory configuration](/reference/memory-config).

## Use Bun in a source checkout

Install dependencies with `pnpm install`; `bun install` cannot resolve this repository's workspace. Bun can then run package scripts:

```sh
bun run build
bun run vitest run
```

Scripts that call `pnpm` internally, such as `check:docs` and `ui:*`, still need pnpm.

### Lifecycle scripts

Bun blocks dependency lifecycle scripts unless explicitly trusted. For this repo, the commonly blocked scripts are not required:

- `baileys` `preinstall`: checks Node major >= 20 (OpenClaw accepts Node 24.16.0+ on 24.x or 26.1.0+, with 24.24.0+/26.15.1+ strongly recommended for security)
- `protobufjs` `postinstall`: emits warnings about incompatible version schemes (no build artifacts)

If you hit a runtime issue that needs these scripts, trust them explicitly:

```sh
bun pm trust baileys protobufjs
```

## Related

- [Install overview](/install)
- [Node.js compatibility](/install/node-compatibility)
- [Standalone builds](/install/standalone)
- [Uninstall](/install/uninstall#remove-the-cli)
- [Updating](/install/updating)
