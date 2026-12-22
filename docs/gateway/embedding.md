---
summary: "Supervise the OpenClaw Gateway as a child process from Electron or another host app"
read_when:
  - Embedding OpenClaw in a desktop or server application
  - Supervising the Gateway as a child process
  - Handling Gateway readiness, restart, shutdown, or invalid config without scraping logs
title: "Embedding OpenClaw"
---

Your app should run the installed `openclaw` executable as a child process and talk to it over the Gateway WebSocket.

For client authentication and reconnect state, read
[Building a Gateway client](/gateway/clients).

## Start the child with an embedding preset

Install OpenClaw as a normal package and spawn its executable. This example suits an app that handles discovery and restarts itself:

```ts
import { spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Supply an absolute path to a real Node runtime managed by the host application.
declare const hostNodeExecutable: string;

const packageEntry = fileURLToPath(import.meta.resolve("openclaw"));
const openclawEntry = resolve(dirname(packageEntry), "..", "openclaw.mjs");
const gateway = spawn(hostNodeExecutable, [openclawEntry, "gateway", "--allow-unconfigured"], {
  env: {
    ...process.env,
    OPENCLAW_DISABLE_BONJOUR: "1",
    OPENCLAW_EXEC_SHELL_SNAPSHOT: "0",
    OPENCLAW_NO_RESPAWN: "1",
    OPENCLAW_SKIP_CHANNELS: "1",
  },
  stdio: ["ignore", "inherit", "inherit"],
});
```

Do not assume that `openclaw` is on the `PATH`. If you capture stdout and stderr instead of inheriting them, read both streams at once, or the child can block.

| Setting                          | Embedding effect                                                                      |
| -------------------------------- | ------------------------------------------------------------------------------------- |
| `OPENCLAW_DISABLE_BONJOUR=1`     | Turns off LAN discovery advertising.                                                  |
| `OPENCLAW_NO_RESPAWN=1`          | Keeps restarts in the same process, so the PID you track stays valid.                 |
| `OPENCLAW_EXEC_SHELL_SNAPSHOT=0` | Does not start a login shell to read your shell environment. Required under Electron. |
| `OPENCLAW_SKIP_CHANNELS=1`       | Does not start channels. Set it only when your app does not need them.                |

`--allow-unconfigured` lets the Gateway start without `gateway.mode=local`. It does not write or repair config. Leave it out when your app sets up a normal local config.

### Electron shell snapshot warning

Under Electron, `process.execPath` is the Electron binary. Reading the shell environment with it can show an "Unable to find Electron app" popup. Set `OPENCLAW_EXEC_SHELL_SNAPSHOT=0` in the environment of the Gateway child, not only in the renderer. For the same reason, `hostNodeExecutable` must be a real Node runtime.

## Handle invalid config by exit code

The Gateway exits with code `78` (`EX_CONFIG`) when its config stops it from starting. Check the exit code, not the text on stderr:

1. Run `openclaw doctor --fix --yes --non-interactive` against the same config and
   state environment as the Gateway child.
2. Retry Gateway startup once after doctor exits successfully.
3. If the child exits `78` again, stop the repair loop and surface the config
   failure to the user.

A running Gateway skips an invalid config edit and keeps the last accepted config. Repair the file and it applies the change.

## Wait for protocol readiness

Use WebSocket signals instead of a log substring:

1. Open the Gateway WebSocket.
2. Wait for the `connect.challenge` event. It proves that the listener accepted the
   WebSocket and the challenge handshake can begin.
3. Send `connect` with the challenge-bound device signature.
4. Treat `hello-ok` as application readiness for authenticated RPC.

While the Gateway is still starting, `connect` returns a retryable `UNAVAILABLE` error with `details.reason: "startup-sidecars"` and `retryAfterMs`, then closes with code `1013` and reason `gateway starting`. Wait and reconnect. `resolveGatewayStartupRetryAfterMs` from `@openclaw/gateway-protocol/startup-unavailable` reads the delay for you.

A successful connection does not mean that every agent accepts writes. Follow the recovery response of each RPC.

## Interpret restart and shutdown

Before it closes, the Gateway sends a `shutdown` event with `reason` and an optional `restartExpectedMs`. A number means that it will restart. Missing or null means that it will stay down.

The WebSocket then closes with code `1012` and reason `service restart` in both cases. Keep the `shutdown` event to tell them apart, and check the exit status of the child. If the connection drops without the event, reconnect as usual.

When an update causes the restart, clients with `operator.admin` that list `shutdown-update-run-id` in their connect capabilities can receive `updateRunId`. After you reconnect, call `update.runs.get` with it to read the result.

Wait for the child to exit before you start another one.

## Use RPC instead of state files

Do not read or change files or databases under `~/.openclaw`. Their layout is private and can change. Use RPC methods instead:

| Task                          | RPC methods                                          |
| ----------------------------- | ---------------------------------------------------- |
| Session catalog and lifecycle | `sessions.list`, `sessions.patch`, `sessions.delete` |
| Transcript display            | `chat.history`                                       |
| Cost and usage reports        | `usage.cost`, `sessions.usage`                       |
| Model credential status       | `models.authStatus`                                  |
| Configuration                 | `config.get`, `config.patch`                         |

`config.get` and the config write methods return redacted secrets. Send the redacted value back unchanged. See [Config RPC](/gateway/configuration/config-rpc).

## Install; do not flatten

Install OpenClaw with npm, pnpm, or another Node package manager. Do not copy only `dist`, bundle the package into one file, or vendor single extensions. Plugins need the full package and its dependencies to load.

## Related

- [Building a Gateway client](/gateway/clients)
- [Gateway protocol](/gateway/protocol)
- [Gateway CLI](/cli/gateway)
- [Gateway integrations for external apps](/gateway/external-apps)
