---
summary: "CLI reference for `openclaw dashboard` (securely open the Control UI)"
read_when:
  - You want to open or re-pair the Control UI from the Gateway host
  - You want to print the URL without launching a browser
title: "Dashboard CLI"
---

# `openclaw dashboard`

Open the Control UI with a short-lived, one-time owner pairing link. A successful handoff gives that
signed browser a durable administrator device credential, so reopening the dashboard does not depend
on the shared Gateway token. Opening a fresh handoff in the same browser can also repair a previously
limited device credential.

```bash
openclaw dashboard
openclaw dashboard --no-open
openclaw dashboard --json --browser-only
openclaw dashboard --yes
```

- `--no-open`: print the URL but do not launch a browser.
- `--json`: print one machine-readable connection object without opening a browser, using the clipboard, prompting, or starting the Gateway. The desktop integration output can include shared Gateway credentials.
- `--browser-only`: with `--json`, omit shared Gateway credentials and return the one-time browser recovery link. Requires `--json`.
- `--yes`: start/install the Gateway without prompting when needed.

## Browser selection

Dashboard opening and browser-first onboarding keep your default browser unless its
installed version is known to lack required Control UI features. If a compatible
installed alternative is found, OpenClaw explains the choice and opens it for this
session only. It does not install browsers, change defaults, or use agent browser
automation profiles. The selected browser receives a fresh one-time pairing link
through the existing private local-file handoff, never in process arguments.

- **macOS:** resolves the default HTML-document handler through Launch Services
  and reads application metadata, including `/Applications` and `~/Applications`.
- **Windows:** asks the Windows Shell for the effective `.html` handler and reads
  installed executable version metadata. The private handoff is an HTML file, so
  its handler can differ from the HTTPS default. Discovery does not rely on the
  legacy `UserChoice` registry layout. This covers the native CLI, not the
  independently released Windows Hub.
- **Linux:** reads the `text/html` XDG desktop association and versions of normal
  Chrome, Chromium, Edge, and Firefox executables on `PATH`. Custom desktop
  wrappers, Flatpak-only installs, and a `BROWSER` override may remain unknown.
- **WSL:** retains the existing Windows desktop opener; Linux browser discovery
  does not select a browser for the Windows desktop.

The handoff is a local HTML file, so its default application can differ from the
HTTP/HTTPS browser. Unknown HTML handlers keep the existing opening path.
Selected Windows browsers launch visibly; OpenClaw does not suppress browser
first-run setup, and a successful process launch is not a completed pairing.

Version estimates are not browser-side feature verification. Unknown browsers or
versions retain the existing default-opening path, and the Control UI still checks
its required features before starting. Alternatives are considered in a fixed
order: Chrome, Firefox, Edge, then Safari on macOS or Chromium on Linux.

Remote and headless sessions retain manual connection guidance instead of opening
a browser on another machine. A local macOS GUI terminal can still open the
browser when it inherits stale SSH variables: OpenClaw checks the console owner
and, when SSH markers are present, the current launchd GUI context rather than
assuming those variables prove the session is remote. If no compatible alternative is identified, use an
up-to-date browser or `openclaw tui`. After a failed launch or an expired or used
pairing link, run `openclaw dashboard` again for a fresh link. Opening a browser is
not proof of a Gateway connection; onboarding still waits for a newly connected
Control UI client.

## Gateway service and state compatibility

The OpenClaw CLI and the background Gateway service are separate. A service-installation
prompt refers to the background service for the selected profile; it does not mean the
CLI is missing. The dashboard needs a running Gateway, which can also run in a terminal.

If the configured port is busy but its Gateway handshake cannot be verified, the dashboard
reports the failed check and does not offer to start another service. Run
`openclaw gateway status --deep` to inspect the listener and repair its connection.

A newer database schema warning means this build cannot read the existing state. Use a
compatible build with that state. To start fresh, point `OPENCLAW_STATE_DIR` at a separate
directory. Installing the background service does not resolve a database version mismatch. See
[database compatibility](/reference/database-schemas#troubleshooting).

## Machine-readable output

### Browser recovery

For headless browser pairing or recovery after clipboard/browser delivery fails, use:

```bash
openclaw dashboard --json --browser-only
```

Open `browserUrl` within ten minutes. This mode keeps the existing single-use handoff and
`browserBootstrapExpiresAtMs`, but makes `url` equal the clean `httpUrl`, sets `tokenIncluded`
to `false`, and omits `gatewayPassword`. It never includes the shared token or password in the
successful JSON response. `browserUrl` is still a credential: keep it and the JSON output private.

### Desktop integrations

Plain `--json` preserves the shared-auth contract used by desktop native RPC clients:

```bash
openclaw dashboard --json
```

The response includes the backward-compatible shared-auth `url`, plus `browserUrl`,
`browserBootstrapExpiresAtMs`, `httpUrl`, `wsUrl`, `port`, and `tokenIncluded`. Browser integrations
should use `--json --browser-only` and open `browserUrl`; native RPC clients that need the shared Gateway credential can continue to
use `url`. If the Gateway is not ready or a browser handoff cannot be issued, the command returns
`{"ok":false,"error":{"type":"cli_error","message":"..."},"reason":"..."}` and exits non-zero.
The dashboard-specific `reason` remains beside the shared error envelope. SecretRef-managed shared tokens are never included
in `url`. Password-mode output can include the plaintext `gatewayPassword` unless the password
is SecretRef-managed. Do not use plain `--json` for browser recovery or paste its output into logs
or support requests; use `--json --browser-only` instead.
Failures also print the error and a next-step diagnostic command to stderr; stdout remains one JSON object.

For terminal HTTP failures, an unreadable repair diagnostic leaves the observed HTTP status
in `reason` (for example, `HTTP 503`).

Notes:

- Resolves configured `gateway.auth.token` SecretRefs when possible.
- `browserUrl` carries a single-use, ten-minute bootstrap in the URL fragment. The Control UI strips
  it immediately, binds it to the browser's signed device identity, and stores only the resulting
  administrator per-device credential. Another browser profile cannot inherit or replay that grant.
- The pairing link includes its Gateway destination. If another Gateway is selected in the browser,
  confirm the destination before pairing; canceling keeps the existing selection. This also applies
  when a Gateway update reloads the dashboard before pairing completes.
- Follows `gateway.tls.enabled`: TLS-enabled gateways print/open `https://` Control UI URLs and connect over `wss://`.
- For `lan` or a wildcard `custom` bind, same-host launches always use loopback because a wildcard is not a browser destination. Plaintext `tailnet` and `custom` binds also use `127.0.0.1` so the browser has a secure context; TLS-enabled specific hosts keep the configured address so certificate names match. When the Gateway's certificate loads, the readiness check of that address pins it, so the Gateway's own certificate passes even without an entry for that IP.
- Before delivering an authenticated loopback URL for a specific-interface bind, the command checks the configured interface and verifies that it and `127.0.0.1` are owned by the same Gateway process. Ambiguous listener ownership stops the command with status guidance.
- The interactive command prints only the clean base URL; the clipboard/browser launch receives the
  one-time `browserUrl`, never the shared token. SecretRef-managed shared tokens therefore do not leak
  into terminal output, clipboard history, or browser-launch arguments.
- The command reports the one-time pairing link as copied or opened only after that handoff succeeds.
- If neither clipboard nor browser delivery succeeds, run `openclaw dashboard --json --browser-only` on the Gateway
  host and open its short-lived `browserUrl` within ten minutes, regardless of the shared-auth mode.
  Treat this URL as a credential: do not paste it or the JSON output into logs or support requests.
- The clean printed URL and SSH tunnel instructions provide network access, not browser pairing or
  Gateway authentication. Use the one-time `browserUrl` for the owner pairing handoff.

## Related

- [CLI reference](/cli)
- [Dashboard](/web/dashboard)
