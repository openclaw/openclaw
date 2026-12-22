---
summary: "App-server transport selection, binary selection, and local testing env overrides"
read_when:
  - You are choosing a Codex app-server transport
  - You are connecting to a remote WebSocket app-server
  - You are overriding the app-server binary for local testing
title: "Codex app-server transport"
sidebarTitle: "App-server transport"
---

How OpenClaw starts and reaches the Codex app-server. Every `appServer` field and default is in [Codex plugin config fields](/plugins/codex-harness/config-fields). Part of the [Codex harness](/plugins/codex-harness) guide.

## App-server transport

| `appServer.transport` | Connection                                       | Use                                                                                                               |
| --------------------- | ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| `"stdio"` (default)   | OpenClaw starts `codex app-server` locally       | Production                                                                                                        |
| `"unix"`              | An app-server already running on this host       | [Existing local Codex login and threads](/plugins/codex-harness/native-features#use-an-existing-local-configtoml) |
| `"websocket"`         | An app-server already running at `appServer.url` | Non-production testing. Codex classifies it as experimental and unsupported                                       |

With stdio, OpenClaw runs `codex app-server --listen stdio://` from the binary shipped with the plugin (`@openai/codex` `0.179.0`) or from a [newer Codex you installed](#newer-installed-codex). Set `appServer.command` only to run a different executable.

Custom, remote, and macOS desktop-owned app-servers must report a semantic version of `0.149.0` or newer. Older, malformed, and unversioned servers are rejected; newer ones log a compatibility warning and continue.

Restart the Gateway after another process changes the native Codex plugin config. Work already running finishes with the executable and configuration it started with.

### Newer installed Codex

New OpenAI models can need a newer Codex than your OpenClaw release bundles. [GPT-6.3 Astra](https://github.com/openai/codex/blob/58a34cdec07973026e933ce8ee6d436df11d22b9/codex-rs/models-manager/models.json#L4-L80) needs `0.177.0` or newer, which the bundled version meets.

To update between OpenClaw releases, install Codex on the Gateway host, make sure `codex` is on the Gateway's `PATH`, and restart the Gateway:

```bash
npm i -g @openai/codex
```

Then check that `/status` shows `Runtime: OpenAI Codex` and use `/codex models` to see your account's catalog. Installing Codex does not change automatic routing or grant access to a model.

Once per Gateway process, OpenClaw checks the first `codex` on `PATH` and uses it only when all of these hold:

- It is a native executable or the official `@openai/codex` npm launcher. Other wrappers, such as pnpm global shims, and links to a macOS desktop-owned binary are skipped.
- `codex --version` reports a stable version newer than the shipped one, with the same major version.
- It completes a test handshake with a temporary Codex home. The version check and handshake share four seconds.
- The host has no Codex system requirements file, managed preferences, or legacy managed configuration.

Otherwise the shipped binary runs. The Gateway logs its choice and the reason:

```text
Codex app-server: using installed /usr/local/bin/codex 0.180.0 (newer than bundled 0.179.0)
Codex app-server: using bundled 0.179.0 (installed /usr/local/bin/codex 0.159.0 is not newer)
```

If the installed Codex later fails to start, OpenClaw logs a warning and uses the shipped binary until the Gateway restarts. A newer release with the same major version can still change behavior OpenClaw relies on. If one misbehaves, set `appServer.command` to a specific binary or take that `codex` off the Gateway's `PATH`.

The model picker can list a model that the running Codex is too old for. The turn then fails, names the running version, and asks you to update your global Codex and restart the Gateway. In Control UI, **Start a new session** opens a session on the OpenClaw harness that asks the agent to update Codex. OpenClaw never updates Codex itself.

`appServer.command`, `OPENCLAW_CODEX_APP_SERVER_BIN`, and remote app-servers always override this selection. Login checks, node exec-servers, and the Doctor package check always use the shipped binary.

### macOS desktop binary

When [Computer Use](/plugins/codex-computer-use) is enabled, or the selected Codex home enables native Computer Use, OpenClaw prefers the Codex desktop app's binary, because the app holds the macOS permissions. The shipped binary is the fallback, and `PATH` is checked only when no desktop app is installed. Other turns with the default agent home use the package selection above.

### Check a staged package

Before you switch to a staged OpenClaw package, run this read-only check against it. It exits nonzero when the plugin's own Codex binary is missing or has the wrong version. Custom commands, remote app-servers, and desktop binaries are outside the check:

```bash
openclaw doctor --lint --only codex/managed-app-server --json
```

### WebSocket

```json5
{
  plugins: {
    entries: {
      codex: {
        enabled: true,
        config: {
          appServer: {
            transport: "websocket",
            url: "ws://gateway-host:39175",
            authToken: "${CODEX_APP_SERVER_TOKEN}",
            requestTimeoutMs: 60000,
          },
        },
      },
    },
  },
}
```

- A non-loopback URL needs `appServer.authToken` or an `Authorization` header. Both accept SecretInput values. An unresolved SecretRef fails before anything is sent.
- Connect only to an app-server you trust to accept plugin installs and inventory refreshes.
- The opening handshake is limited to 10 seconds. OpenClaw pings an idle connection every 20 seconds and closes it after five missed pongs. It reconnects after transient failures. Authentication failures and unsupported versions stop reconnection and need your action.
- Losing the connection does not stop work on the remote app-server, and OpenClaw does not replay requests that were already sent. Check the outcome before you retry.
- If a saved thread is in a system-error state, OpenClaw waits for the server to unload it. The server's `thread_unload_delay_secs` controls the delay: 60 seconds in Codex 0.177.3, 30 minutes in 0.164.0. Retry after the unload is confirmed. If the thread stays loaded, check for other clients that are subscribed to it.

### Shared state

Supervision uses its own connection. Without explicit `appServer` connection settings it runs managed stdio with `homeScope: "user"`, while ordinary chats keep `homeScope: "agent"`. Explicit connection settings apply to both. Set `homeScope: "user"` when ordinary chats should also share `$CODEX_HOME` (or `~/.codex`) with native clients. See [Share threads with Codex Desktop and CLI](/plugins/codex-harness/native-features#share-threads-with-codex-desktop-and-cli).

### Arguments

`appServer.args` accepts an array (recommended) or a string. In a string, and in `OPENCLAW_CODEX_APP_SERVER_ARGS`, single and double quotes group words, and backslashes and `#` are literal. There is no shell escaping.

Use an array for values with embedded quotes, such as `'model="gpt-5.6-luna"'`. Array entries are trimmed, and both forms omit empty arguments. These two forms pass the same path; `\\` in JSON5 is one backslash:

```json5 validate=false
args: "app-server --listen stdio:// -c log_dir=/tmp/openclaw\\logs"
```

```json5 validate=false
args: ["app-server", "--listen", "stdio://", "-c", "log_dir=/tmp/openclaw\\logs"]
```

### Service tiers and networking

For `appServer.serviceTier` and `appServer.enableUltrafast`, see [Shared Fast mode and Codex fast mode](/plugins/codex-harness/commands#shared-fast-mode-and-codex-fast-mode). For `appServer.networkProxy`, see [Network proxy](/plugins/codex-harness/config-fields#network-proxy).

## Environment overrides

Use these for local testing. Prefer config for repeatable deployments.

| Variable                                    | Effect                                                          |
| ------------------------------------------- | --------------------------------------------------------------- |
| `OPENCLAW_CODEX_APP_SERVER_BIN`             | Replaces the managed binary when `appServer.command` is unset   |
| `OPENCLAW_CODEX_APP_SERVER_ARGS`            | Argument string, parsed as described in [Arguments](#arguments) |
| `OPENCLAW_CODEX_APP_SERVER_MODE`            | `yolo` or `guardian`                                            |
| `OPENCLAW_CODEX_APP_SERVER_APPROVAL_POLICY` | Same values as `appServer.approvalPolicy`                       |
| `OPENCLAW_CODEX_APP_SERVER_SANDBOX`         | Same values as `appServer.sandbox`                              |

`OPENCLAW_CODEX_APP_SERVER_GUARDIAN=1` was removed in 2026.4.22. Use `plugins.entries.codex.config.appServer.mode: "guardian"`, or `OPENCLAW_CODEX_APP_SERVER_MODE=guardian` for one-off testing.
