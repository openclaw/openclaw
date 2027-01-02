---
summary: "Build a standalone OpenClaw executable with Bun and a companion runtime directory"
read_when:
  - You want to build or package OpenClaw as a standalone executable
  - You need the standalone output or macOS signing contract
  - You are comparing JIT, bytecode, and experimental AOT builds
title: "Standalone builds"
---

The standalone builder packages OpenClaw and Bun into one executable with a
companion `runtime/` directory. The result runs without a separate Node or Bun
installation. The executable and `runtime/` must stay together.

Use this page to build deployment or application artifacts from a source checkout.
For a normal CLI installation, start with [Install](/install).

Building is supported on macOS and Linux, on x64 and arm64. Windows and FreeBSD
standalone builds are not supported.

## Build the default JIT executable

Install dependencies and finish the runtime build, then compile. This example
targets Apple silicon:

```bash
pnpm install
pnpm build
scripts/stage-openclaw-bun.sh ./standalone-compiler darwin arm64
./standalone-compiler/bin/bun scripts/build-bun-standalone.mjs ./standalone-jit
./standalone-jit/openclaw --version
./standalone-jit/openclaw --help
```

- Build on the platform and architecture where the result will run.
- Use a fresh output directory for each build.
- Rerun `pnpm build` after source changes. The builder reads the version and commit from `dist/build-info.json`.

On macOS the build includes its own SQLite library, so Homebrew is not required to
run the artifact. `OPENCLAW_MACOS_DEPLOYMENT_TARGET` defaults to `15.0`. Set
`OPENCLAW_SQLITE_LIBRARY` to use another library; see
[SQLite library selection](/install/bun#sqlite-library-selection).

The build produces:

```text
standalone-jit/
├── openclaw
├── runtime/
└── manifest.json
```

Move or distribute the complete directory.

## Choose a compilation mode

| Mode             | Builder option  | Behavior                                                                                  |
| ---------------- | --------------- | ----------------------------------------------------------------------------------------- |
| JIT              | None            | Default. Embeds JavaScript and lets Bun compile it at runtime.                            |
| Bytecode         | `--bytecode`    | Reduces JavaScript parsing at startup. It still uses the JIT.                             |
| AOT              | `--compile-aot` | **Experimental.** Compiles the built JavaScript with an AOT-capable Bun, without the JIT. |
| Typed source AOT | `--aot-source`  | **Experimental.** Compiles the original TypeScript with the same AOT compiler.            |

```bash
./standalone-compiler/bin/bun scripts/build-bun-standalone.mjs ./standalone-bytecode --bytecode
```

The Bun version pinned for production cannot build AOT. Download the latest stable
Bun ([1.5.0](https://github.com/oven-sh/bun/releases/tag/bun-v1.5.0) or newer) for
the build host and run the builder with it:

```bash
./bun-darwin-aarch64/bun scripts/build-bun-standalone.mjs ./standalone-aot --compile-aot
```

A Bun without the AOT compiler stops the build with an error. AOT options can change
between Bun releases.

In AOT builds, Code Mode with the Node executor and plugins installed after the build
run interpreted and more slowly. OpenClaw prints one performance notice for each.
Use a JIT build for full speed.

For a manually started macOS 27 CI artifact, see
[Experimental AOT Actions builds](https://github.com/openclaw/openclaw/blob/main/contributing/install/standalone-aot-actions.md).

### Original TypeScript and compiler options

`--aot-source` needs a completed `pnpm build`, a supported Node executable on `PATH`,
and the local package declarations:

```bash
node --import ./scripts/tsx.mjs scripts/prepare-extension-package-boundary-artifacts.mts
./aot-compiler/bin/bun scripts/build-bun-standalone.mjs ./standalone-typed --aot-source
```

Type errors stop the build. Rerun `pnpm build` if the builder reports missing or stale
metadata.

These options apply to both AOT modes:

| Option                                    | Effect                                                                                                             |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `--trim-allow jit`                        | Keeps the JIT compilers. The manifest still declares no JIT entitlement, so check macOS signing yourself.          |
| `--trim-locales <locale,...>`             | Keeps only the selected locales.                                                                                   |
| `--no-compile-function-source`            | Omits function source text.                                                                                        |
| `--disallow-code-generation-from-strings` | Blocks ordinary string evaluation. `=strict` also blocks VM string execution and breaks Code Mode's Node executor. |
| `--explain[=<report>]`                    | Writes compiler diagnostics. Repeatable.                                                                           |

<a id="webassembly-in-aot-builds" />

AOT builds also compile the bundled WebAssembly libraries. The manifest lists them in
`embedded.webAssembly`. Plugins installed later are not included.

## Matched JIT support build

Add `--support-output` to an AOT build to get a JIT companion for debugging, built from
the same source, compiler, and plugins:

```bash
./aot-compiler/bin/bun scripts/build-bun-standalone.mjs ./standalone-aot --compile-aot --support-output ./standalone-support --plugins "$EMBEDDED_PLUGIN_IDS"
```

Both output directories must be fresh and separate. `--support-output` does not work with
`--aot-source`; build a separate JIT artifact from the same commit instead.

Before you reproduce an issue, check that `build.id`, `openclaw.commit`,
`build.pluginSetSha256`, and `build.moduleGraphSha256` match in both manifests. A
matching version string is not enough. For repeatable builds, set the same
`OPENCLAW_BUILD_TIMESTAMP` when you run `pnpm build`.

To use breakpoints, work on a copy of the state and start the bundled debugger entry:

```bash
./standalone-support/debug/bin/bun --inspect-brk ./standalone-support/debug/entry.mjs
```

Keep `debug/` with the companion. If the process restarts itself, attach to the new
inspector URL. The debugger runs the source runtime, so it can behave differently from
the AOT artifact.

### Build each target on its matching host

The builder targets the compiler's own OS and architecture and rejects `--target`. Run
a separate build with matching native dependencies for each of these:

| Compiler host      | Check on this target                                      |
| ------------------ | --------------------------------------------------------- |
| macOS arm64        | arm64 addons, SQLite library, and hardened signing        |
| macOS x64          | x64 addons and SQLite library; some backends may lack x64 |
| Linux x64, glibc   | x64 addons and the oldest supported runtime libraries     |
| Linux arm64, glibc | arm64 addons and the oldest supported runtime libraries   |
| Linux x64, musl    | x64 musl addons; some optional backends may lack musl     |
| Linux arm64, musl  | arm64 musl addons; some optional backends may lack musl   |

A compiler running as x64 under translation produces an x64 artifact.

## Select embedded plugins

The builder embeds every built plugin by default. To choose a set, pass one `--plugins`
option with comma-separated manifest IDs:

```bash
./standalone-compiler/bin/bun scripts/build-bun-standalone.mjs ./standalone-selected --plugins "$EMBEDDED_PLUGIN_IDS"
```

- List the complete set, including required core plugins and every plugin named in `requiresPlugins`.
- Use IDs from `openclaw.plugin.json`, which can differ from the directory name.
- Run `pnpm build` first, so the plugins exist in `dist/extensions`.
- Unknown IDs and empty list elements stop the build.
- You can omit only plugins that are published on npm or ClawHub. The error names any plugin you must add.

Users can still install omitted plugins with `openclaw plugins install`. Those installs
go to the state directory and do not need a host Node, Bun, or npm.

## Read the manifest

`manifest.json` describes the output for packaging and verification:

| Field           | Contents                                                                                                                             |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `schemaVersion` | Manifest schema version, `1`.                                                                                                        |
| `build`         | `id`, `flavor` (`standard` or `support`), `pluginSetSha256`, `moduleGraphSha256`, and the support artifact's `debugEntry`.           |
| `debug`         | Support only: debugger entry, Bun executable, and source-runtime digests.                                                            |
| `sourceBuild`   | `--aot-source` only: source hashes, compiler roots, and build contexts.                                                              |
| `nativeModules` | Native package names, versions, paths, and backend scope. All are marked `unverified`; test each backend yourself.                   |
| `mode`          | `jit`, `bytecode`, or `aot`.                                                                                                         |
| `target`        | `platform` and `arch`.                                                                                                               |
| `bun`           | Compiler `version`, `revision`, `commit`, and `executableSha256`.                                                                    |
| `openclaw`      | OpenClaw `version` and source `commit`.                                                                                              |
| `executable`    | Relative `path`, `sizeBytes`, and `sha256`.                                                                                          |
| `runtime`       | Relative `path`, `sizeBytes`, `sha256`, `fileCount`, `symlinkCount`, `categories`, `sidecarPlugins`, `sqlite`, and `packageManager`. |
| `embedded`      | Counts for `workers`, `plugins`, `modules`, and `inlineWorkers`, plus the `webAssembly` list in AOT builds.                          |
| `plugins`       | `embedded` and `omitted` plugin IDs, plus the compiled entry `contract`.                                                             |
| `pruning`       | Resource `policy`, `removedFiles`, `removedBytes`, and `removedSymlinks`.                                                            |
| `macos`         | macOS only: `hardenedRuntime` and the `entitlements` map for this mode.                                                              |

Signing changes file contents. After signing, update `executable.sizeBytes` and
`executable.sha256`. If you change or sign files in `runtime/` or `debug/`, update
their recorded inventory too.

To recompute `runtime.sha256`, sort the files and links by relative POSIX path in UTF-16
order, then hash these UTF-8 records with SHA-256:

- File: `path\0file\0content-sha256\n`
- Link: `path\0symlink\0link-target\n`

### macOS signing

Sign the executable with hardened runtime and exactly the entitlements in
`macos.entitlements`. They differ by mode, so do not copy them from another build.
Bytecode builds still need the JIT entitlements.

Sign the native libraries and addons in `runtime/` as well. Sign
`runtime/lib/libsqlite3.dylib` with the app's identity, then update
`runtime.sqlite.sha256` and the sidecar inventory. See
[macOS signing](/platforms/mac/signing).

<a id="artifact-replacement" />

## Update the complete artifact

`openclaw update` refuses to modify a standalone artifact, and automatic updates are
disabled. Update the desktop application that contains it, or replace the artifact:

1. Back up your state; see [Updating](/install/updating).
2. Build and verify a fresh output directory.
3. Stop the Gateway through its supervisor.
4. Replace the complete artifact.
5. Restart the Gateway and check that it is ready.

Never copy a new executable over an old `runtime/`, and never update `runtime/` with npm,
pnpm, or git. Keep configuration and state outside the build output.

If installed plugins fail to load after you switch artifacts, run
`openclaw doctor --fix` with the new one.

### Desktop app artifacts

The Tauri companion in `apps/linux` can embed a prebuilt AOT artifact on glibc Linux
x64/arm64 or Apple silicon macOS. `OPENCLAW_DESKTOP_RUNTIME` defaults to `jit`:

```sh
cd apps/linux/src-tauri
OPENCLAW_DESKTOP_RUNTIME=aot \
OPENCLAW_DESKTOP_AOT_ARTIFACT=/absolute/path/to/standalone-aot \
  pnpm dlx @tauri-apps/cli@2.11.4 build --bundles app \
  --config '{"bundle":{"createUpdaterArtifacts":false}}'
```

This command packages a macOS app. Linux builds use `--bundles deb,appimage` with the
[AppImage preparation steps](https://github.com/openclaw/openclaw/blob/main/apps/linux/README.md#packaging).
The artifact's OpenClaw version and target must match the app build.

After updating an existing app, use **Use bundled runtime…** to activate the new
runtime. Until then the service and CLI keep the previous one.

- Linux AOT artifacts must run on glibc 2.35 and GLIBCXX_3.4.30.
- macOS Tauri builds require macOS 26.2 or later, hardened runtime, and no `allow-jit` or unsigned executable-memory entitlement for AOT.
- macOS Intel uses JIT.
- The native macOS app does not use this setting.

### Managed Gateway service

Install a complete artifact as the managed Gateway runtime:

```sh
./standalone-aot/openclaw gateway install --runtime standalone --runtime-path /absolute/path/to/standalone-aot/openclaw
```

Keep `manifest.json` and `runtime/` next to the executable. Reinstalling and Doctor keep
this selection. To switch artifacts, run the command with the new path and `--force`.
Keep the old directory until neither the Gateway nor the CLI uses it.

## Runtime contents and limits

- Native dependencies must match the target platform and architecture.
- The executable launches OpenClaw only; it is not a general Bun CLI. A plugin that runs scripts through `process.execPath` needs its own runtime.
- Building does not sign the artifact, install a service, or migrate user state.
- In AOT builds, importing a disk module with a query or fragment does not create a separate instance.

## Qualify an artifact before packaging

Test the exact signed artifact on each target. `--version` alone does not exercise native
code. Use an isolated home, state directory, workspace, and `--profile`, then check:

- Config commands, Doctor, Gateway start, stop, and restart, and a real agent turn that uses a tool.
- The native features you ship, such as terminals, vector search, and installed plugins.

On macOS, this script runs version, Gateway help, and Doctor against a copy of the
artifact:

```bash
node scripts/verify-standalone-doctor.mjs ./standalone-jit
```

<a id="sandboxed-doctor-on-macos" />

If you run Doctor in a macOS sandbox that denies network access, also allow Unix sockets
in the isolated root. Use a short root path: macOS limits socket paths to 103 bytes.

```scheme
(allow network-bind
  (local unix-socket (subpath (param "ISOLATED_ROOT"))))
(allow network-outbound
  (remote unix-socket (subpath (param "ISOLATED_ROOT"))))
```

Doctor's **Database engines** section shows the SQLite library in use. On macOS it should
point to the artifact's `runtime/lib/libsqlite3.dylib`.
