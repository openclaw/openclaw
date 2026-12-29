# Native operation timeouts

Set `OPENCLAW_TIMEOUTS` in the environment that launches the desktop app, Omarchy bridge, or Rust node host, then restart that process. It is a flat JSON object, not nested objects or a list. For example:

```json
{"desktop.gateway.request":60000,"omarchy.gateway.request":60000,"native.gateway.connect":30000}
```

Values are whole milliseconds between 1 and 2,147,000,000. Invalid values use the original default. Explicit per-call deadlines, headless host settings and protocol limits still apply. A timeout ends the local wait; it does not imply that the Gateway rolled back a dispatched command.

## Desktop app

| Key | Default (ms) | Scope and limits |
| --- | ---: | --- |
| `desktop.gateway.connect` | 10000 | Open the WebSocket connection. |
| `desktop.gateway.challenge` | 5000 | Wait for the Gateway challenge. |
| `desktop.gateway.request` | 15000 | Gateway handshake response and ordinary RPC. |
| `desktop.gateway.write` | 15000 | Socket writes, including control frames and close. Inherits the desktop RPC budget unless set separately. |
| `desktop.gateway.auth-ready` | 15000 | Wait for the selected connection to become ready for native control authentication. Inherits the desktop RPC budget; does not change credential validity. |
| `desktop.gateway.command` | 35000 | Wait after enqueue, including time in the queue. Expired requests are not sent. The fallback adds 20000 to the larger of the operation and normal RPC budgets. |
| `desktop.gateway.start-ready` | 20 probes | Without an override, the app sleeps 750 ms between at most 20 status checks. With an override, an elapsed-time budget in milliseconds replaces the count and each status probe receives the remaining time. |
| `desktop.gateway.activation-health` | 600000 | Health verification after runtime install or activation; an override also reaches the CLI status probe. |
| `desktop.gateway.suspend-request` | 3000 | Each local prepare/resume attempt, including reconnect. Does not extend the OS sleep inhibitor or Gateway lease. |
| `desktop.quickchat.recovery` | 15000 | Whole reply-history recovery, including receipt and pagination. Unless set, allows the terminal-receipt wait plus transport grace, with a minimum of 15000 ms. |
| `desktop.quickchat.terminal-receipt` | 5000 | Server wait for the terminal receipt. The explicit zero used for a snapshot still means no server wait. |
| `desktop.quickchat.terminal-receipt-grace` | 10000 | Extra transport time after a positive receipt wait. The ordinary RPC timeout does not replace this budget. |
| `desktop.ssh.connect` | 5000 | OpenSSH connect/handshake. OpenSSH rounds this up to whole seconds. |
| `desktop.ssh.ready` | 8000 | Tunnel-opening wait. If only readiness is set, SSH also uses that connect budget. If only connect is set, readiness adds 3000 ms. |
| `desktop.ssh.probe` | 150 | Each local TCP readiness probe, never longer than the remaining opening wait. |
| `desktop.ssh.server-alive` | 45000 | OpenSSH unresponsive-peer detection. Rounded up to a whole number of keep-alive checks, at most 15 seconds apart. |
| `desktop.chrome.setup-wait` | 1000 | Chrome discovery. The CLI accepts 1000–120000 ms. |
| `desktop.chrome.setup-process` | 60000 | Whole Chrome setup subprocess; fallback allows 59000 ms in addition to discovery. |
| `desktop.node.probe` | 120000 | Desktop sharing discovery subprocess. |
| `desktop.node.stop` | 30000 | Grace before forcible process-tree termination. |
| `desktop.node.force-stop` | 10000 | Additional time to verify the tree and readers stopped; a failure still blocks replacement. |
| `desktop.browser.response` | 30000 | Native webview callback response. |
| `desktop.browser.download-start` | 30000 | WebView2 download-start event, not transfer duration. May only be shortened because this also retires the pending download permission handler. |
| `desktop.browser.cleanup-retry` | 5000 | Retry Windows private-browser storage cleanup for at least 5000 ms. |
| `desktop.browser.cleanup-wait` | 10000 | Shutdown wait for private-browser cleanup. Fallback adds 5000 ms to the retry budget; minimum is 10000 ms or the retry budget, whichever is longer. |
| `desktop.shortcut.portal` | 30000 | Session connection, shortcut portal request, configuration, and close. |
| `desktop.shortcut.consent` | 300000 | Wait for shortcut permission; may be shortened, not extended. |
| `desktop.idle-inhibit.confirm` | 30000 | Wait for the idle inhibitor's portal permission response; may be shortened, not extended. |
| `desktop.updater.check` | Transport default | Check update metadata. Omitted leaves the existing Tauri/HTTP client policy untouched. |
| `desktop.updater.download` | Transport default | Download an update. Omitted leaves the existing HTTP client policy untouched. |

## Omarchy

| Key | Default (ms) | Scope |
| --- | ---: | --- |
| `omarchy.gateway.request` | 15000 | Each CLI Gateway RPC. |
| `omarchy.gateway.status` | 1000 | CLI Gateway status probe. |
| `omarchy.cli.process` | 25000 | CLI subprocess; fallback is at least 25000 ms and allows 10000 ms beyond the requested Gateway wait. |
| `omarchy.dbus.owner` | 2000 | Query the D-Bus name owner. |
| `omarchy.dbus.call` | 65000 | Desktop D-Bus request. |

## Rust client and headless node

| Key | Default (ms) | Scope |
| --- | ---: | --- |
| `native.gateway.connect` | 10000 | One TCP/TLS/WebSocket connection attempt, including configured certificate verification. |
| `native.gateway.challenge` | 15000 | Receive the Gateway challenge. |
| `native.gateway.request` | 30000 | Handshake response and normal RPC or ping deadline. |
| `native.gateway.write` | 10000 | Socket writes, control frames, and close; an earlier per-request deadline still wins. |
| `native.node.handler` | 30000 | Default command execution budget. The host's explicit `defaultTimeoutMs` takes precedence; a configured maximum still bounds the operation. |
| `native.node.health-read` | 2000 | Read one health probe request line. |
| `native.node.shutdown` | 5000 | Graceful runtime drain during shutdown. |

The desktop configures the reusable Rust client with the `desktop.gateway.*` values above. Other consumers may set explicit builder or per-invocation deadlines. A protocol-negotiated timeout, an explicit zero where supported, or a shorter caller deadline is not replaced by an environment default.
