---
summary: "Chrome extension: securely automate signed-in tabs with automatic local pairing"
read_when:
  - You want an agent to drive your signed-in Chrome without remote-debugging prompts
  - You are installing, pairing, disabling, or troubleshooting the OpenClaw Chrome extension
  - You need the Chrome native bootstrap security and platform support model
title: "Chrome Extension"
---

# Chrome extension

The OpenClaw Chrome extension lets the browser tool automate eligible tabs in your
signed-in Chrome profile, without Chrome's blocking remote-debugging prompt. It has no
chat. Its popup shows connection state, the access mode, a Pause/Allow action for the
current tab, and a Settings link.

## Requirements

- Google Chrome, Chrome for Testing, or Chromium
- OpenClaw, or an OpenClaw browser node, on the same machine as Chrome
- For browsers other than Google Chrome on macOS, launch the browser at least once first
- On Windows, the native bootstrap executable `OpenClaw.BrowserBootstrap.exe`. Setup finds
  the packaged helper or the Windows companion installation; for a portable installation,
  pass its absolute path with `--native-host-executable`

On Windows, a missing or incompatible executable, unsafe ACLs, or a conflicting
registration blocks setup; there is no script fallback. WSL/UNC paths and SSH loopback URLs
do not count as local Windows. The standalone CLI and the Companion (managed-WSL mode) are
separate setup modes.

## Install

Run this on the machine that hosts Chrome, and keep it running while you finish in Chrome.
See [`openclaw browser`](/cli/browser) for the full reference.

```bash
openclaw browser extension install
```

- **Google Chrome on macOS:** the command asks Chrome to install the Store extension. Fully
  quit and reopen Chrome, then approve or enable **OpenClaw** in each profile.
- **Linux, Windows, and other Chromium browsers:** after the command reports success, add
  [OpenClaw from the Chrome Web Store](https://chromewebstore.google.com/detail/openclaw/kcdjddhmeafeomebliikmbpblkmkfoig).

Use the Store link too if Chrome does not offer the install or you removed the extension
before. OpenClaw never restarts Chrome or approves its permission prompt. Once enabled, the
extension pairs on its own, with no key to copy.

| Flag         | Effect                                                                                          |
| ------------ | ----------------------------------------------------------------------------------------------- |
| `--no-store` | Skip the Store request. Copy the bundled extension to a stable directory and register the host. |
| `--wait-ms`  | Change the bounded wait, for example `--wait-ms 60000`.                                         |
| `--json`     | Report Store requests, Store discovery and approval, unpacked IDs, and native-host health.      |

For extension development, run `install --no-store` first. Then open `chrome://extensions`,
enable **Developer mode**, click **Load unpacked**, and select the path printed by the
command.

Check the connection against the intended Gateway or browser node:

```bash
openclaw browser --browser-profile chrome tabs
```

### Desktop apps

- **macOS app:** choose **Set up Chrome on this device** (also under **Dashboard → Settings →
  This Mac → Browser**). It prepares this Mac, not the remote Gateway, and repairs a missing
  local helper. **Refresh setup status** only checks. **Installed** can still mean that Chrome
  needs you to enable the extension. Named app profiles need explicit setup.
- **Tauri desktop app:** prepares the local helper at startup. Use **Set Up Chrome
  Extension…** in the tray to retry and open the Store. Development builds need an existing
  CLI.
- **Browser-based dashboard:** shows Store and setup-guide links.

Remote-only desktop connections still need a browser node on the Chrome host.

## Shared setup controller

```bash
openclaw browser extension setup --action inspect --json
openclaw browser extension setup --action install --json
openclaw browser extension setup --action verify --browser-profile chrome --json
```

| Action    | Effect                                                                              |
| --------- | ----------------------------------------------------------------------------------- |
| `inspect` | Read the installation state without changes.                                        |
| `install` | Prepare automatic local setup. Existing pairings and an opt-out stay intact.        |
| `verify`  | Authenticate the local profile relay with the existing key. Does not start a relay. |

Setup acts on the machine where the command runs. A TUI over SSH sets up the SSH host.

Setup keeps the registered browser profile, state directory, and config file. To change the
profile, use `setup --action install --browser-profile <name>`. Explicit `inspect` and
`verify` must match the registered profile. If setup stops because the config differs, rerun
it with the matching `OPENCLAW_STATE_DIR` and `OPENCLAW_CONFIG_PATH`. On Windows, repair a
removed or changed registration explicitly, for example
`openclaw browser extension setup --action install --browser-profile work`.

The JSON result contains `action`, a `target` with `kind: "local-host"`, `phase`, `reason`,
`installation`, `connection`, and `nextAction`. Pending or blocked results exit 0; command
failures exit nonzero. `ready` means the relay has an authenticated extension, not that there
are eligible tabs.

## Use it

Select the built-in `chrome` profile, or make it the default:

```bash
openclaw config set browser.defaultProfile chrome
```

```json5
{
  browser: {
    profiles: {
      chrome: { driver: "extension" },
    },
  },
}
```

Keep `openclaw gateway run` or the managed Gateway service running. The extension connects
through the local Gateway's `/browser/extension` route, or to the relay on a browser node.

### Standalone direct-loopback relay

A pairing on `ws://127.0.0.1:<port>/extension` can run without a local Gateway or browser
node. On macOS and Linux, the extension starts a standalone relay when it reconnects, at most
once per minute. Conditions:

- Automatic setup is enabled.
- The pairing uses the exact `127.0.0.1` host, not `localhost` or IPv6.
- The port belongs to a current extension-driver profile in
  [`browser.profiles`](/gateway/config-browser-ui-desktop#browser), including `cdpPort` pins.
- The pairing is not a Gateway `/browser/extension` or remote pairing.

The relay exits after ten minutes without clients, or when an update replaces its
installation; CDP clients must then reconnect.

The relay supports [v3 and existing v2 clients](#relay-authentication-migration).
Legacy authentication requires explicit
[`browser.extensionRelay.allowLegacyAuth=true`](/gateway/config-browser-ui-desktop#browser).
The Gateway can join a standalone relay when both support owner access and the
profile, port, key and authentication policy match. Stopping the Gateway leaves
the relay running. Update and restart an older standalone daemon to enable v3.

### Choose tab access

Change the mode in the extension's Settings page. Fresh automatic pairings use
**All tabs**; existing pairings keep their mode.

- **All tabs** exposes every eligible tab in that Chrome profile. Use **Pause on this tab** and
  **Allow on this tab** in the popup. Pauses end when you restart Chrome.
- **Selected tabs** exposes only tabs in the **OpenClaw** tab group. Move a tab into the group
  to grant access, or out to revoke it.

Agent-created tabs stay in the OpenClaw group in either mode.

Not available: incognito tabs, internal pages such as `chrome://` and `chrome-extension://`,
existing blank tabs, and other tabs without a usable URL. `file://` access also needs Chrome's
**Allow access to file URLs** setting. Service-worker bypass is refused; use a managed browser
profile for it.

If an error says the document changed, inspect the page before you retry. If tab creation
fails, a tab can remain open that you must close manually.

## Automatic setup controls

Settings shows relay status and the **Use automatic local setup** switch.

| Control                                    | Effect                                                                           |
| ------------------------------------------ | -------------------------------------------------------------------------------- |
| Switch off                                 | Keeps a valid pairing; stops new automatic setup and relay wake-up.              |
| **Disconnect and disable automatic setup** | Revokes the pairing, detaches debugger sessions, and saves the opt-out.          |
| **Use local OpenClaw**                     | Clears the opt-out and retries. Saving a manual pairing also clears the opt-out. |

### Upgrades from the retired tab copilot

If Settings says automation is paused to protect a pre-upgrade copilot session, confirm old
runs are finished. Click **Disconnect and disable automatic setup**, then **Use local
OpenClaw**. Until then, the extension blocks all connections and setup.

## Status and removal

```bash
openclaw browser extension status
openclaw browser extension status --json
```

| JSON field             | Values                                                                                                                |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `storeInstallRequests` | `requested` (verified OpenClaw request), `missing`, `foreign` (unrecognized), `invalid` (cannot be read or validated) |
| `storeDiscovered`      | `enabled` and `awaitingApproval`, reported separately                                                                 |

These values, and an `owned` native-host registration, do not prove a working connection. If an
upgrade removed the registered files, rerun `openclaw browser extension install`.

Managed deployments can check registrations without reading Chrome profiles:

```bash
openclaw browser extension repair --dry-run --json
```

Keep every package release listed in `retainedNativeHostPaths`. If `retentionSafe` is `false`,
leave releases in place and report the warning. To move only the registrations of one retired
package, run this from the replacement installation:

```bash
openclaw browser extension repair --from /path/to/old/package/dist/extensions/browser/native-host-entry.js --json
```

A failed repair leaves the prior registration usable.

| Command                                      | Removes                                                                                                                            |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `openclaw browser extension uninstall-store` | macOS only: OpenClaw's Chrome Store request. Chrome may remove the extension on next start. Native registration and dev copy stay. |
| `openclaw browser extension uninstall-host`  | OpenClaw-owned native-host manifests and launchers. Not the extension in Chrome, the dev copy, or the relay key.                   |
| `extension uninstall-host --remove-store`    | Windows: owned Store requests, then owned native registration.                                                                     |

Remove the extension itself in `chrome://extensions`. `openclaw browser extension path` prints
the installed or bundled extension directory.

## Advanced manual pairing

Use manual pairing for recovery or unsupported setups. Generate a pairing string and paste it
in **Settings → Advanced manual pairing**:

```bash
openclaw browser extension pair
```

<Warning>
Treat the pairing string as a password. Do not log it.
</Warning>

Without options, the string targets the host-local `/extension` relay, which must be running or
[startable by the extension](#standalone-direct-loopback-relay).
`openclaw browser extension pair --local-gateway --json` returns the local Gateway route instead,
for desktop helpers. It needs a local Gateway config and cannot be combined with `--gateway-url`.

For a laptop with Chrome but no OpenClaw or browser node, pair directly to a remote Gateway:

```bash
openclaw browser extension pair \
  --gateway-url wss://gateway.example.com
```

Non-loopback URLs require `wss://`, and the Gateway must expose the exact `/browser/extension`
WebSocket path without a path-rewriting proxy prefix.

## Relay authentication migration

Update OpenClaw first to avoid a second CLI startup. Restart its services,
reload the updated Chrome extension, then update MCPorter.

With the local Gateway running, the native host can refresh matching local pairings
automatically. Standalone and manual pairings can stay on v2 without listener
binding even when MCPorter uses v3. If rollback interrupts a v3 connection,
restore the updated host.

To upgrade manually, match the saved URL path and run the command on the pairing host.

- For a direct relay or tunnel (`/extension`), run `openclaw browser extension pair --auth-version 3`.
- For a Gateway (`/browser/extension`), run `openclaw browser extension pair --auth-version 3 --gateway-url wss://gateway.example.com` with your Gateway’s base URL and port.

Add `--browser-profile <name>` after `openclaw browser` for named profiles.
For tunnels, replace only the address before `/extension` with the local
endpoint. Preserve the listener and key. Paste the result in Settings and
choose **Pair manually**. Keeping the address preserves tab access mode.
Changing it creates a new connection.

If MCPorter requests explicit retirement, finish active Chrome calls, run
`mcporter daemon stop` and retry.

## External CDP clients

External clients such as MCPorter share the same
tabs as OpenClaw, so navigation by one client can invalidate another client's refs. Print the
endpoint metadata, without secrets:

```bash
openclaw browser extension cdp
openclaw browser extension cdp --json
openclaw browser extension cdp --json --auth-version 3
```

The default JSON keeps the released v2 format. Use `--auth-version 3` to include the
paired listener. If an older daemon serves the port, the CLI reports
`servingAuthVersion: 2` with its existing endpoint.

`cdp --legacy-bearer` prints the legacy credential for clients that cannot use v2 or v3. It works only
while `browser.extensionRelay.allowLegacyAuth=true`.

- Use distinct Runtime binding names when clients need separate context selection.
- Fetch interception has one owner per target. Competing requests return an error.
- Pause-on-attach is shared across clients; the latest update wins.
- Pages Chrome refuses to debug, such as the Chrome Web Store, are left out of tab lists.
- After a dropped connection, take a fresh snapshot before you use refs. Failed commands are not
  replayed. If a detach error keeps a tab from reattaching, restore Chrome access, then retry or
  **Disconnect**.

Keep both the extension and OpenClaw current. Replacing the relay key disconnects its clients:
re-pair the extension and reconnect them. For a suspected compromise, follow
[Operator incident response](/gateway/security/operator-incident-response).

## Permissions

- `debugger`: send CDP commands to allowed tabs.
- `tabs` and `tabGroups`: discover tabs and enforce access mode.
- `storage`: save pairing, access mode, pauses, and opt-out.
- `alarms`: retry relay and setup connections.
- `nativeMessaging`: request a local pairing or wake its relay.

It does not request `activeTab`, `contextMenus`, `scripting`, or `sidePanel`.

## Native bootstrap security

The native host is `ai.openclaw.browser_bootstrap`. It answers one request, then exits.

- It accepts `{v:1, op:"bootstrap", nonce}` (optionally with `authVersion: 3`) and
  `{v:1, op:"ensure_relay", nonce, relayPort}`, up to 4 KiB each. A request cannot supply a host,
  executable path, or credential.
- It checks the caller against the installed manifest, which allows the official Store extension
  and approved OpenClaw-owned development paths.
- Pairing keys never appear in launcher arguments, manifests, status JSON, or diagnostics. The
  per-host key stays local during v2 and v3 authentication. Both use connection-bound
  HMAC proofs. V3 also binds each proof to the paired listener.
- On POSIX, the launcher and manifest directory has mode `0700`, and manifests and the key file
  have mode `0600`. Symlinks, foreign ownership, and unsafe modes are rejected. Windows uses its
  ACL policy.

Install the Store build for normal use. Only load unpacked copies you trust: a key-matched
unpacked build gets the same identity and native-host access.

## Troubleshooting

```bash
openclaw browser extension status --json
openclaw browser doctor --browser-profile chrome
openclaw doctor
```

- **No native host was pre-registered:** fix the path, ownership, or permission issue reported
  above this message. If Chrome has never run, launch it, then rerun `extension install`.
- **No extension ID detected:** keep Chrome running, rerun `extension install`, then add the Store
  extension.
- **Extension was loaded before native bootstrap:** fully restart Chrome once, then rerun the
  install flow.
- **Extension version mismatch:** reload the unpacked extension from `chrome://extensions` and
  rerun browser doctor. Fully restart Chrome if the versions still differ.
- **Waiting for local OpenClaw:** run `extension status`, then install or repair the native host.
- **Automatic setup disabled:** enable it in Settings or click **Use local OpenClaw**.
- **Manual setup required:** use [manual pairing](#advanced-manual-pairing). This is expected for
  direct remote Gateway setups. On Windows, first check the native executable and the local CLI.
- **Relay unavailable:** for `/browser/extension` pairings, confirm the Gateway is running. For
  direct loopback `/extension` pairings, check the
  [standalone relay conditions](#standalone-direct-loopback-relay), wait one minute, then run
  browser doctor.

See [Browser](/tools/browser) for the full profile model.
