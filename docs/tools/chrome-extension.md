---
summary: "Chrome extension: securely automate signed-in tabs with automatic local pairing"
read_when:
  - You want an agent to drive your signed-in Chrome without remote-debugging prompts
  - You are installing, pairing, disabling, or troubleshooting the OpenClaw Chrome extension
  - You need the Chrome native bootstrap security and platform support model
title: "Chrome Extension"
---

# Chrome extension

The OpenClaw Chrome extension lets the browser tool use tabs in your signed-in Chrome,
without Chrome's remote-debugging prompt. It has no chat. Its popup shows the connection
state, the access mode, and a Pause/Allow action for the current tab.

## Requirements

- Google Chrome, Chrome for Testing, or Chromium
- OpenClaw, or an OpenClaw browser node, on the same machine as Chrome
- A browser that you have started at least once, except Google Chrome on macOS
- On Windows, the helper `OpenClaw.BrowserBootstrap.exe`. Setup finds it in the package or in
  the Windows companion installation. For a portable installation, pass its absolute path with
  `--native-host-executable`. WSL and UNC paths do not count as local Windows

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
before. Once enabled, the extension pairs automatically.

| Flag         | Effect                                                  |
| ------------ | ------------------------------------------------------- |
| `--no-store` | Skip the Store request and use the bundled extension.   |
| `--wait-ms`  | Change how long to wait, for example `--wait-ms 60000`. |
| `--json`     | Report the setup state as JSON.                         |

For extension development, run `install --no-store` first. Then open `chrome://extensions`,
enable **Developer mode**, click **Load unpacked**, and select the path printed by the
command.

Check the connection:

```bash
openclaw browser --browser-profile chrome tabs
```

### Desktop apps

- **macOS app:** choose **Set up Chrome on this device** (also under **Dashboard → Settings →
  This Mac → Browser**). It sets up this Mac, not a remote Gateway. **Installed** can still mean
  that you must enable the extension in Chrome.
- **Tauri desktop app:** setup runs at startup. Use **Set Up Chrome Extension…** in the tray to
  retry and open the Store.
- **Browser-based dashboard:** shows Store and setup-guide links.

If the app only connects to a remote Gateway, you still need a browser node on the computer
that runs Chrome.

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

Setup acts on the machine where the command runs. To change the browser profile, use
`setup --action install --browser-profile <name>`. If setup stops because the config differs,
rerun it with the matching `OPENCLAW_STATE_DIR` and `OPENCLAW_CONFIG_PATH`. On Windows, use the
same `install` command to repair a removed or changed registration.

The JSON result contains `action`, a `target` with `kind: "local-host"`, `phase`, `reason`,
`installation`, `connection`, and `nextAction`. Pending or blocked results exit 0; command
failures exit nonzero. `ready` means the extension is connected, not that it can access any
tabs.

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

Keep the Gateway or the browser node running.

### Standalone direct-loopback relay

On macOS and Linux, the extension can start its own relay when no local Gateway or browser
node is running. Conditions:

- Automatic setup is enabled.
- The pairing is `ws://127.0.0.1:<port>/extension`, not `localhost`, IPv6, or a Gateway
  `/browser/extension` pairing.
- The port belongs to an extension profile in
  [`browser.profiles`](/gateway/config-browser-ui-desktop#browser), including `cdpPort` pins.

The relay starts at most once per minute and exits after ten minutes without clients or after
an update. CDP clients must then reconnect. It accepts
[v2 and v3 clients](#relay-authentication-migration). Legacy authentication requires an explicit
[`browser.extensionRelay.allowLegacyAuth=true`](/gateway/config-browser-ui-desktop#browser).

### Choose tab access

Change the mode in the extension's Settings page. Fresh automatic pairings use
**All tabs**; existing pairings keep their mode.

- **All tabs** exposes every eligible tab in that Chrome profile. Use **Pause on this tab** and
  **Allow on this tab** in the popup. Pauses end when you restart Chrome.
- **Selected tabs** exposes only tabs in the **OpenClaw** tab group. Move a tab into the group
  to grant access, or out to revoke it.

Not available: incognito tabs, internal pages such as `chrome://` and `chrome-extension://`,
existing blank tabs, and other tabs without a usable URL. `file://` access also needs Chrome's
**Allow access to file URLs** setting.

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

These values do not prove a working connection. If an upgrade removed the registered files,
rerun `openclaw browser extension install`.

If you keep several OpenClaw packages on one machine, check which ones Chrome still uses before
you delete one:

```bash
openclaw browser extension repair --dry-run --json
```

Keep every release listed in `retainedNativeHostPaths`. If `retentionSafe` is `false`, do not
delete any. To move the registrations of one old package, run this from the replacement
installation:

```bash
openclaw browser extension repair --from /path/to/old/package/dist/extensions/browser/native-host-entry.js --json
```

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

Without options, the string is for the relay on this machine, which must be running or
[startable by the extension](#standalone-direct-loopback-relay). For the local Gateway route,
use `openclaw browser extension pair --local-gateway --json`. You cannot combine it with
`--gateway-url`.

For a laptop with Chrome but no OpenClaw or browser node, pair directly to a remote Gateway:

```bash
openclaw browser extension pair \
  --gateway-url wss://gateway.example.com
```

Non-loopback URLs require `wss://`, and the Gateway must expose the exact `/browser/extension`
WebSocket path without a path-rewriting proxy prefix.

## Relay authentication migration

To move from relay authentication v2 to v3:

1. Update OpenClaw and restart its services.
2. Reload the updated Chrome extension.
3. Update MCPorter, if you use it.

With the local Gateway running, matching local pairings refresh automatically. Standalone and
manual pairings can stay on v2, also when MCPorter uses v3.

To upgrade a pairing manually, run the command for the saved URL path on the pairing host, then
paste the result in Settings and choose **Pair manually**:

- `/extension` (direct relay or tunnel): `openclaw browser extension pair --auth-version 3`
- `/browser/extension` (Gateway): `openclaw browser extension pair --auth-version 3 --gateway-url wss://gateway.example.com`

Add `--browser-profile <name>` after `openclaw browser` for named profiles. For tunnels, replace
only the address before `/extension` with the local endpoint. If you change the address, you get
a new connection and lose the tab access mode.

If MCPorter asks you to retire an old connection, finish active Chrome calls, run
`mcporter daemon stop`, and retry.

## External CDP clients

External clients such as MCPorter share tabs with OpenClaw, so navigation by one client can
invalidate the other's refs. Print the endpoint, without secrets:

```bash
openclaw browser extension cdp
openclaw browser extension cdp --json
openclaw browser extension cdp --json --auth-version 3
```

JSON output uses v2 by default. With `--auth-version 3`, an older relay still reports
`servingAuthVersion: 2`.

`cdp --legacy-bearer` prints the legacy credential for clients that cannot use v2 or v3. It works
only while `browser.extensionRelay.allowLegacyAuth=true`.

- Only one client can intercept requests in a tab. Competing requests return an error.
- Clients share pause-on-attach; the latest change wins. Use distinct Runtime binding names.
- Pages Chrome refuses to debug, such as the Chrome Web Store, are not listed.
- After a dropped connection, take a fresh snapshot before you use refs. Failed commands are not
  repeated.

Replacing the relay key disconnects its clients: pair the extension again and reconnect them. For a
suspected compromise, follow
[Operator incident response](/gateway/security/operator-incident-response).

## Permissions

- `debugger`: send CDP commands to allowed tabs.
- `tabs` and `tabGroups`: discover tabs and enforce access mode.
- `storage`: save pairing, access mode, pauses, and opt-out.
- `alarms`: retry relay and setup connections.
- `nativeMessaging`: request a local pairing or wake its relay.

## Native bootstrap security

The extension waits 30 seconds for a native host reply if the timeout preference is missing, invalid, or unreadable. To change this before the Gateway is connected, open the extension service worker console and run `await chrome.storage.local.set({ nativeBootstrapTimeoutMs: 60000 })`. The next connection uses the new value in milliseconds. Run `await chrome.storage.local.remove("nativeBootstrapTimeoutMs")` to restore the default.

Chrome starts the OpenClaw helper `ai.openclaw.browser_bootstrap` to pair the extension or wake
its relay. The helper answers one request, then exits.

- It accepts only the official Store extension and approved OpenClaw development paths.
- A request cannot supply a host, executable path, or credential.
- Pairing keys stay on the machine and never appear in manifests, status JSON, or diagnostics.
- On macOS and Linux, its directory has mode `0700`, and manifests and the key file have mode
  `0600`. Symlinks, foreign ownership, and unsafe modes are rejected. Windows uses ACLs.

Only load unpacked copies you trust: they can get the same identity and access as the Store
build.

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

## Related

- [Browser profiles](/tools/browser/profiles)
- [`openclaw browser`](/cli/browser)
- [Browser troubleshooting](/tools/browser/troubleshooting)
