---
summary: "Debugging tools for a source checkout: watch mode, raw model streams, startup profiling, and VSCode"
read_when:
  - You need to inspect raw model output for reasoning leakage
  - You want to run the Gateway in watch mode while iterating
  - You need a repeatable debugging workflow
  - You are diagnosing Node or tsx startup errors
title: "Debugging"
doc-schema-version: 1
---

Tools for debugging OpenClaw, mostly from a source checkout. For a broken install, start with [Troubleshooting](/help/troubleshooting).

## Gateway watch mode

```bash
pnpm gateway:watch
```

This starts or restarts the Gateway in a tmux session named `openclaw-gateway-watch-<profile>`, and restarts it when you change source files. The name gets a port suffix when `OPENCLAW_GATEWAY_PORT` is not the default `18789`. Interactive terminals attach automatically. Elsewhere, attach yourself:

```bash
tmux attach -t openclaw-gateway-watch-main
# Read recent output without attaching
tmux capture-pane -ep -t openclaw-gateway-watch-main -S -200
```

The session stays open after a startup failure so that you can read the error.

If the installed Gateway service uses the same port, watch mode stops it first. Start it again when you are done:

```bash
pnpm openclaw gateway start
```

With a different `--port` or `OPENCLAW_GATEWAY_PORT`, the service keeps running.

Foreground mode without tmux:

```bash
pnpm gateway:watch:raw
# or
OPENCLAW_GATEWAY_WATCH_TMUX=0 pnpm gateway:watch
```

Foreground mode does not stop the installed service. Run `pnpm openclaw gateway stop` first when it uses the same port.

Use tmux without attaching:

```bash
OPENCLAW_GATEWAY_WATCH_ATTACH=0 pnpm gateway:watch
```

Profile Gateway CPU time:

```bash
pnpm gateway:watch --benchmark
```

This writes `.cpuprofile` files under `.artifacts/gateway-watch-profiles/openclaw-gateway/`. Stop or restart the Gateway to save the current profile, then open it with Chrome DevTools or Speedscope:

```bash
npx speedscope .artifacts/gateway-watch-profiles/openclaw-gateway/*.cpuprofile
```

- `--benchmark-dir <path>`: write profiles somewhere else.
- `--benchmark-no-force`: fail if the Gateway port is in use instead of freeing it.

Other options:

- Add Gateway flags after `gateway:watch`; they apply on each restart.
- `OPENCLAW_TRACE_SYNC_IO=1` with `--benchmark` also writes synchronous I/O stack traces to `gateway-watch-output.log` in the benchmark directory.
- `OPENCLAW_GATEWAY_WATCH_AUTO_DOCTOR=0` shows the original startup error. By default, the watcher runs `openclaw doctor --fix --non-interactive` once after a failed start.
- `FORCE_COLOR=0` turns off colored logs.

The tmux session does not get provider keys from your shell. Put them in your profile or config, or use foreground mode.

## Dev profile + dev gateway (--dev)

When you run OpenClaw from a checkout, that checkout's plugins take priority over globally installed copies with the same id. Rebuild after editing a plugin that has built output. `plugins.load.paths` still wins. To see which copy is used, run `pnpm openclaw plugins inspect <id> --json`.

If you run `node dist/entry.js` directly, set `OPENCLAW_DEV_SOURCE_ROOT` to the checkout root to get the same behavior.

There are two separate `--dev` flags:

- **Global `--dev` (profile):** isolates state under `~/.openclaw-dev` and defaults the gateway port to `19001` (derived ports shift with it).
- **`gateway --dev`:** creates a default config and workspace when they are missing.

Use both together:

```bash
pnpm gateway:dev
OPENCLAW_PROFILE=dev openclaw tui
```

Without a global install, run the CLI via `pnpm openclaw ...`.

This runs on port `19001` with its state in `~/.openclaw-dev`, bound to loopback, and with channels off (`OPENCLAW_SKIP_CHANNELS=1`). It creates a minimal config and workspace files if missing. The default identity is **C3-PO**.

A Gateway ignores channel credentials in your shell unless the channel has a `channels.<id>` block. Pass `--ambient-channels` to connect channels from environment variables alone.

Reset flow (fresh start):

```bash
pnpm gateway:dev:reset
```

<Note>
Some runners consume the global `--dev` flag. Use the environment variable instead:

```bash
OPENCLAW_PROFILE=dev openclaw gateway --dev --reset
```

</Note>

`--reset` wipes config, credentials, sessions, and the dev workspace (moved to trash, not deleted), then recreates the default dev setup.

<Tip>
If a non-dev gateway is already running (launchd or systemd), stop it first:

```bash
openclaw gateway stop
```

</Tip>

## Model-call failure diagnostics

The core `model.call.error` diagnostic includes an optional numeric `httpStatus`
from the observed HTTP response or the provider error's own `status` or
`statusCode` data property. Only integer HTTP statuses from 100 through 599 are
included; no raw error messages or response bodies are added.

A status of 200 means HTTP headers arrived, not that the model call completed.
A stream can still time out afterward. When no HTTP status is known, the field
is absent, including local timeouts before a response. This field does not
identify which timeout fired or change retry and fallback behavior.

## Raw stream logging

OpenClaw can log the raw assistant stream before any filtering. Use it to see whether reasoning arrives as plain text or as separate thinking blocks.

```bash
pnpm gateway:watch --raw-stream
```

The default file is `~/.openclaw/logs/raw-stream.jsonl`. Change it with `--raw-stream-path <path>`.

Equivalent env vars:

```bash
OPENCLAW_RAW_STREAM=1
OPENCLAW_RAW_STREAM_PATH=~/.openclaw/logs/raw-stream.jsonl
```

### Safety notes

- Raw stream logs can include full prompts, tool output, and user data.
- Keep logs local and delete them after debugging.
- If you share logs, scrub secrets and PII first.

## CLI startup and command profiling

Run the startup benchmarks:

```bash
pnpm test:startup:bench:smoke
pnpm tsx scripts/bench-cli-startup.ts --preset real --case status --runs 3
pnpm tsx scripts/bench-cli-startup.ts --preset real --cpu-prof-dir .artifacts/cli-cpu
```

To profile one command, set `OPENCLAW_RUN_NODE_CPU_PROF_DIR`:

```bash
OPENCLAW_RUN_NODE_CPU_PROF_DIR=.artifacts/cli-cpu pnpm openclaw status
```

Profiles go in a subdirectory per command, such as `.artifacts/cli-cpu/openclaw-status/`. Set `OPENCLAW_RUN_NODE_CPU_PROF_MAX_FILES` to limit how many are kept.

If a stall looks like synchronous file or module loading, stop the Gateway and start it with Node's sync I/O trace:

```bash
OPENCLAW_TRACE_SYNC_IO=1 pnpm openclaw gateway
```

For Gateway startup phase timings, set `OPENCLAW_GATEWAY_STARTUP_TRACE=1`. It also shows how long each plugin takes to validate, load, and register.

## Plugin lifecycle trace

Set `OPENCLAW_PLUGIN_LIFECYCLE_TRACE=1` to see how long each plugin step takes, with stack traces for load failures. It writes to stderr, so JSON output stays parseable.

```bash
OPENCLAW_PLUGIN_LIFECYCLE_TRACE=1 openclaw plugins install tokenjuice --force
```

```text
[plugins:lifecycle] phase="config read" ms=6.83 status=ok command="install"
[plugins:lifecycle] phase="slot selection" ms=94.31 status=ok command="install" pluginId="tokenjuice"
[plugins:lifecycle] phase="registry refresh" ms=51.56 status=ok command="install" reason="source-changed"
```

Try this before a CPU profiler. In a source checkout, run `pnpm build` and use `node dist/entry.js ...` for realistic timings; `pnpm openclaw ...` adds overhead.

For module load timings, use a [diagnostics flag](/diagnostics/flags):

```bash
OPENCLAW_DIAGNOSTICS=plugin.load-profile openclaw plugins list
```

## Node and tsx startup errors

If a source-run command fails with `TypeError: __name is not a function`, capture
`node --version`, `pnpm list tsx --depth 0`, the exact command, and the full stack.
Check that Node is a [supported version](/install/node).

In a source checkout, run `pnpm build` and try `pnpm openclaw <command>`. Type checking alone does not build. If it still fails, include the details above in a bug report.

## Debugging in VSCode

The included `launch.json` has two Gateway configurations:

1. **Rebuild and Debug Gateway** - deletes `/dist` and rebuilds with source maps on every launch.
2. **Debug Gateway** - debugs the existing build.

### Setup

1. Open **Run and Debug** (Activity Bar, or `Ctrl`+`Shift`+`D`).
2. Select **Rebuild and Debug Gateway** and press **Start Debugging**.

To manage the build yourself:

1. Enable source maps in a terminal:
   - **Linux/macOS**: `export OUTPUT_SOURCE_MAPS=1`
   - **Windows (PowerShell)**: `$env:OUTPUT_SOURCE_MAPS="1"`
   - **Windows (CMD)**: `set OUTPUT_SOURCE_MAPS=1`
2. Rebuild: `pnpm clean:dist && pnpm build`
3. Select **Debug Gateway** and press **Start Debugging**.

Set breakpoints in the TypeScript files under `src/`.

### Notes

- Edit `args` in `launch.json` to debug other CLI commands.
- If the debugged Gateway needs a new auth token, run `node ./openclaw.mjs dashboard --no-open` in another terminal.

## Runtime debug overrides

`/debug` changes config in memory only. It is off by default; enable it with `commands.debug: true`.

```text
/debug show
/debug set channels.whatsapp.responsePrefix="[openclaw]"
/debug unset channels.whatsapp.responsePrefix
/debug reset
```

`/debug reset` returns to the config on disk.

## Session trace output

`/trace` shows debug lines from plugins, such as Active Memory summaries, for one session. Use `/verbose` for normal status and tool output.

```text
/trace
/trace on
/trace off
```

## Related

- [Troubleshooting](/help/troubleshooting)
- [FAQ](/help/faq)
