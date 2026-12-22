---
summary: "Chrome extension: securely automate signed-in tabs with automatic local pairing"
read_when:
  - You want an agent to drive your signed-in Chrome without remote-debugging prompts
  - You are installing, pairing, disabling, or troubleshooting the OpenClaw Chrome extension
  - You need the Chrome native bootstrap security and platform support model
title: "Chrome Extension"
---

# Chrome extension

The OpenClaw Chrome extension lets the browser tool automate eligible tabs in
your signed-in Chrome profile. It uses `chrome.debugger`, so Chrome does not show
its blocking remote-debugging consent prompt.

The extension is automation infrastructure only: no chat, page sharing, prompt
box, or tab copilot. Its popup shows connection state, the access mode, a
Pause/Allow action for the current tab, and a Settings link.

## Requirements

- Google Chrome, Chrome for Testing, or Chromium
- OpenClaw installed on the same machine as Chrome, or an OpenClaw browser node
  on that machine
- macOS/Linux, or Windows with the self-contained OpenClaw native bootstrap executable
- For browsers other than Google Chrome on macOS, launch the browser at least
  once so its user-data directory exists

On Windows, setup uses `OpenClaw.BrowserBootstrap.exe`, not a batch or PowerShell
launcher. Setup finds the packaged helper or the Windows companion installation;
portable installations can pass its absolute path with `--native-host-executable`.
The standalone CLI and the Companion (managed-WSL mode) are separate setup modes
and do not fall back to each other. Setup will not overwrite a foreign
registration, shadow a machine registration, or treat WSL/UNC paths or an SSH
loopback URL as local Windows. A missing or incompatible executable, or unsafe
ACLs, keep setup blocked; there is no script fallback. A conflicting existing
registration is reported, not replaced. If setup was interrupted, inspect the
same context before retrying.

## Install

Run this on the machine that hosts Chrome. See
[`openclaw browser`](/cli/browser) for the full `browser extension` reference.

```bash
openclaw browser extension install
```

Keep the command running while you finish setup in Chrome.

- **macOS:** the command registers the native host, then asks Google Chrome to
  install the official Store extension. Chrome reads the request at startup, so
  fully quit and reopen Chrome if it is running, then approve or enable
  **OpenClaw**. The request applies to every profile in that Chrome user-data
  directory; each profile approves separately. Google Chrome on macOS can be
  prepared before its first launch.
- **Linux and other Chromium browsers:** after native-host registration succeeds,
  add [OpenClaw from the Chrome Web Store](https://chromewebstore.google.com/detail/openclaw/kcdjddhmeafeomebliikmbpblkmkfoig).
  Linux does not support the per-user Store installation request.
- **Windows:** add the Store extension after the native executable passes setup.

OpenClaw never restarts Chrome or approves its permission prompt. Use the Store
link if Chrome does not offer the install. If you removed the extension before,
Chrome remembers that; add it again from the Store. Once enabled, the extension
pairs on its first native call, with no key to copy.

The installer verifies the exact Store ID in the profile's `Preferences` and
`Secure Preferences` files. The extension name is never trusted, and existing
native-host files with the same name are overwritten only when they are
verifiably OpenClaw-owned.

| Flag         | Effect                                                                                          |
| ------------ | ----------------------------------------------------------------------------------------------- |
| `--no-store` | Skip the Store request. Copy the bundled extension to a stable directory and register the host. |
| `--wait-ms`  | Change the bounded wait, for example `--wait-ms 60000`.                                         |
| `--json`     | Report Store requests, Store discovery and approval, unpacked IDs, and native-host health.      |

For extension development, run `install --no-store` and load the copy unpacked:

1. Open `chrome://extensions`.
2. Enable **Developer mode**.
3. Click **Load unpacked**.
4. Select the path printed by the command.

An unpacked ID is accepted only when it is a 32-character Chrome extension ID,
Chrome records the location as unpacked, the recorded path resolves exactly to
the installed or bundled OpenClaw extension directory, and the ID equals
Chromium's path-derived ID for that path.

Install results do not prove a live connection. Check the extension's connected
state and run `openclaw browser --browser-profile chrome tabs` against the
intended Gateway or browser node. JSON output never includes a relay key or
pairing string.

### Desktop apps

- **macOS app:** choose **Set up Chrome on this device** (also under
  **Dashboard → Settings → This Mac → Browser**). It always prepares this Mac,
  not the remote Gateway, and packaged apps do not need a separate CLI. The app
  does not inspect Chrome data on startup. After setup, the default app profile
  refreshes registration on CLI updates; named profiles need explicit setup.
  **Refresh setup status** checks installation without installing anything. An
  existing extension shows **Installed** even when Chrome still needs you to
  enable it; if its local helper is missing, **Set up Chrome on this device**
  repairs automatic pairing.
- **Tauri desktop app:** prepares the local helper at startup and after local
  CLI setup. Release builds can provision a browser-only runtime in their
  app-data directory without changing the Gateway service. Use **Set Up Chrome Extension…** in the tray to retry and open the
  Store. Startup never opens Store windows or undoes your Chrome choices.
  Development builds need an existing CLI, and Windows Tauri test builds do not
  provision the runtime.
- **Browser-based dashboard:** shows Store and setup-guide links instead of
  installing software.

Remote-only desktop connections still need a browser node on the Chrome host.

## Shared setup controller

The CLI, desktop apps, and terminal setup use one controller on the machine that
hosts Chrome:

```bash
openclaw browser extension setup --action inspect --json
openclaw browser extension setup --action install --json
openclaw browser extension setup --action verify --browser-profile chrome --json
```

- `inspect` reads installation state without installing or connecting.
- `install` prepares automatic local bootstrap. Existing pairings and an
  automatic-setup opt-out stay intact.
- `verify` authenticates the local profile relay with the existing per-host key.
  It does not create a key, start another relay, or fetch a remote key.

Setup's installation status describes Google Chrome; `extension install` and
`extension status` also support Chromium and Chrome for Testing.

Setup keeps the registered browser profile, state directory, and config file.
Older launchers without a saved profile keep the first configured extension
profile, independently of `browser.defaultProfile`.
Explicit `inspect` and `verify` must match the registered profile; use
`setup --action install --browser-profile <name>` to change it. If the current
process uses a different config, setup stops; rerun with the matching
`OPENCLAW_STATE_DIR` and `OPENCLAW_CONFIG_PATH`. Setup never rotates the relay
key or rewrites Chrome pairing preferences, and never bypasses ownership or
origin checks.

On Windows, a saved profile is selected only from a matching registration. If the
saved profile was removed, or the CLI paths or extension origins changed,
automatic selection stops without installing. Repair explicitly, for example
`openclaw browser extension setup --action install --browser-profile work`.

The JSON result contains `action`, a `target` with `kind: "local-host"`,
platform, hostname, profile and relay port, plus `phase`, `reason`,
`installation`, `connection`, and `nextAction`. Installed and enabled profiles
are counted separately. Pending or blocked results exit 0; command failures exit
nonzero. Results never contain pairing strings or relay keys.

Installation, Chrome approval, and authenticated connection are separate facts.
`ready` means the relay has an authenticated extension, not that there are
eligible tabs. An empty tab list is not a disconnected extension.

The target is the process host, not the machine showing a remote dashboard. A
TUI over SSH runs setup on the SSH host. A loopback URL can be an SSH tunnel and
does not prove the Gateway and Chrome share a machine.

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

Fresh automatic pairings use **All tabs**. Existing pairings keep their access
mode.

Native bootstrap connects the extension through the local Gateway's
`/browser/extension` route, which starts the profile's loopback relay. OpenClaw
and local clients such as mcporter then use that relay port. Keep
`openclaw gateway run` or the managed Gateway service running; no prewarm step is
needed.

With a browser node, the extension connects to the relay on the node host. An
explicit `--gateway-url` pairing connects directly to a remote Gateway and is
manual only.

### Standalone direct-loopback relay

A pairing on `ws://127.0.0.1:<port>/extension` can run without a local Gateway
or browser node. On macOS and Linux, the extension asks the native host to start
a standalone relay when it reconnects, at most once per minute. Automatic setup
must be enabled, and the extension still authenticates with v2 proofs. Store
releases can lag the bundled extension; use the bundled unpacked copy to validate
source builds.

- Wake-up needs the exact `127.0.0.1` host. `localhost` and IPv6 do not trigger it.
- Wake-up uses the port in the existing pairing. The port must belong to a
  current extension-driver profile in
  [`browser.profiles`](/gateway/config-browser-ui-desktop#browser), including
  auto-allocated ports and `cdpPort` pins. A removed profile or stale port is
  rejected; correct the pairing.
- Gateway `/browser/extension` and remote pairings never wake the local relay.
  Browser-node pairings on a direct loopback relay can.

The native host spawns `dist/extensions/browser/relay-daemon-entry.js` as a
detached process with the same per-host key. It stays up while an extension or
CDP client is connected, and exits after ten minutes with no clients (checked
every 30 seconds). It also exits when an app or package update replaces its
installation; CDP clients must then reconnect, and the extension restarts it from
the new installation, usually within a minute.

The standalone relay accepts **v2 authentication only** unless
[`browser.extensionRelay.allowLegacyAuth=true`](/gateway/config-browser-ui-desktop#browser)
is set. An unset value, `false`, or a config-read error keeps legacy auth off.

Gateway browser control can join a standalone relay that already owns the
profile's port, without starting a second listener. Stopping the Gateway leaves
the relay and its clients running. The relay and the Gateway must run matching
versions. A mismatched profile, port, key, or stricter authentication policy
produces an error; the Gateway never takes over the listener or falls back to
legacy credentials.

### Choose tab access

- **All tabs** exposes every eligible tab in that Chrome profile, except tabs
  paused for the current browser session. Use **Pause on this tab** and
  **Allow on this tab** in the popup. Pauses survive extension reloads and
  updates, and end when you restart Chrome.
- **Selected tabs** uses the **OpenClaw** tab group as the boundary. Moving a tab
  into the group grants access; moving it out revokes it.

Change the mode in the extension's Settings page. Switching to Selected tabs
detaches ungrouped tabs at once. Agent-created tabs stay in the OpenClaw group in
either mode.

The extension excludes incognito tabs, internal pages such as `chrome://` and
`chrome-extension://`, and tabs without a usable URL. `file://` access also needs
Chrome's **Allow access to file URLs** setting. Opening an extension page retires
its relay debugger before the page loads. Extension pages cannot load inside
relay-controlled frames, and relay navigation to the relay's own extension pages
is rejected.

An agent-created tab can start at `about:blank` before its first navigation; the
extension allows that tab only. Existing blank tabs, manually grouped blanks, and
other `about:` pages stay unavailable. An explicit main-frame navigation of an
authorized tab to exact `about:blank` (for example a trace reset) is also
allowed until the next real page.

Relay tabs keep service-worker interception on to protect the extension's own
pages; requests to enable service-worker bypass return an error. Use a managed
browser profile when a workflow needs bypass.

If a navigation interrupts a document read, the error says the document changed.
Inspect the page before retrying; access does not need to be granted again.
Pausing a tab, removing it from the group, or detaching the debugger rejects
in-flight results. If tab creation fails, the extension closes the tab only if it
still owns it; a redirect or lost connection can leave a tab to close manually.

## Automatic setup controls

Settings shows redacted relay and bootstrap status and the **Use automatic local
setup** switch.

- Turning automatic setup off keeps a valid pairing but stops new native
  bootstrap and standalone relay wake-up.
- **Disconnect and disable automatic setup** revokes the pairing, detaches
  debugger sessions, and saves the opt-out.
- **Use local OpenClaw** clears the opt-out and retries the native host.
- Saving a manual pairing also clears the opt-out.

### Upgrades from the retired tab copilot

If Settings says automation is paused to protect a pre-upgrade copilot session,
confirm old runs are finished. Click **Disconnect and disable automatic setup**,
then **Use local OpenClaw**. Until then, the extension blocks relay connections,
native setup, manual pairing, tab access changes, and debugger attachment.

Chromium caches a missing native host for the running browser process. If the
extension tried automatic setup before the native host was installed, fully
restart Chrome once. Normal setup avoids this by registering the host before
adding the extension; for development, register before **Load unpacked**.

## Status and removal

Inspect the installation without printing credentials:

```bash
openclaw browser extension status
openclaw browser extension status --json
```

| JSON field             | Values                                                                                                                |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `storeInstallRequests` | `requested` (verified OpenClaw request), `missing`, `foreign` (unrecognized), `invalid` (cannot be read or validated) |
| `storeDiscovered`      | `enabled` and `awaitingApproval`, reported separately                                                                 |

None of these prove an authenticated relay connection. An `owned` native-host
registration is a filesystem check; it does not run the registered runtime. If
an upgrade removes its targets, rerun `openclaw browser extension install`.

Managed deployments can inspect registered entrypoints without reading Chrome
profiles:

```bash
openclaw browser extension repair --dry-run --json
```

The report includes `retainedNativeHostPaths` and `retentionSafe`. Keep
referenced package releases until their registrations move. With
`retentionSafe: false`, leave releases in place and report the warning; do not
turn it into a Gateway update failure.

To refresh only registrations for one retired package, run from the replacement
installation with the old entrypoint:

```bash
openclaw browser extension repair --from /path/to/old/package/dist/extensions/browser/native-host-entry.js --json
```

Repair leaves other installations, the extension copy, browser profiles, Store
requests, pairing credentials, and the saved state and config selection
unchanged. A failed repair leaves the prior registration usable. Doctor does not
discover personal browser profiles; use `extension install` for first-time setup.

| Command                                      | Removes                                                                                                                            |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `openclaw browser extension uninstall-store` | macOS only: OpenClaw's Chrome Store request. Chrome may remove the extension on next start. Native registration and dev copy stay. |
| `openclaw browser extension uninstall-host`  | OpenClaw-owned native-host manifests and launchers. Not the extension in Chrome, the dev copy, or the relay key.                   |
| `extension uninstall-host --remove-store`    | Windows: owned Store requests, then owned native registration.                                                                     |

Both commands refuse foreign or malformed files. Remove the extension itself in
`chrome://extensions`. `openclaw browser extension path` is read-only and prints
the installed copy, or the bundled source directory if there is none.

## Advanced manual pairing

Use manual pairing for unsupported topologies and recovery. Generate a host-local
pairing string and paste it in **Settings → Advanced manual pairing**:

```bash
openclaw browser extension pair
```

Treat the pairing string as a password. Without `--gateway-url` or
`--local-gateway`, the string targets the host-local `/extension` relay and does
not wake Browser control. The relay must already be running, or the extension
must be able to wake it (see [standalone relay](#standalone-direct-loopback-relay)).

`openclaw browser extension pair --local-gateway --json` returns the same local
Gateway route as automatic bootstrap, for desktop helpers. It needs a local Gateway config and rejects
`--gateway-url`. Its output contains the relay credential; do not log it.

For a laptop with Chrome but no OpenClaw or browser node, pair directly to a
remote Gateway:

```bash
openclaw browser extension pair \
  --gateway-url wss://gateway.example.com
```

This cannot use native bootstrap, because the remote Gateway owns a different
relay key. Non-loopback URLs require `wss://`, and the Gateway must expose the
exact `/browser/extension` WebSocket path without a path-rewriting proxy prefix.

## External CDP clients

The relay supports Browser Relay Authentication v2 clients such as mcporter.
OpenClaw and external clients can stay connected together, but they share the
same tabs: navigation by one client can invalidate another client's snapshot
refs. This is not an isolated browser per client.

- **Runtime:** when a client enables Runtime, tab access is rechecked before
  existing execution contexts are replayed to it. Binding callbacks go only to
  sessions that registered the binding name, independently of `Runtime.enable`
  and `Runtime.disable`. Use distinct binding names when
  clients need separate context selection.
- **Fetch:** request interception has one owner per target. Competing
  interception requests return an error. Response streams belong to the session
  that acquired them.
- **Related targets** (frames, workers): each parent keeps its own auto-attach
  filter. Pause-on-attach is shared, and the latest update wins.
- **Tab lists:** a complete tab list returns an error when targets cannot yet be
  matched to pages. Pages Chrome refuses to debug, such as the Chrome Web Store
  or tabs reported as "Cannot attach to this target.", are skipped with a
  one-time warning. An updated extension returns the same refusal for tabs
  containing a protected OpenClaw extension frame, so older Gateways keep
  listing healthy tabs during a staggered upgrade.

After the extension connection drops or Chrome closes a target, attachments are
restored with fresh sessions and failed commands are not replayed. Take a fresh
snapshot before using element refs again; reconnect a client that no longer sees
the target. If native detach fails, the error is reported and that tab cannot
reattach until cleanup succeeds; restore Chrome access, then retry or
**Disconnect**. Debugger teardown does not guarantee that pending network
requests are canceled.

These protections need both a current extension and a current OpenClaw. Update
the Store extension, or rerun `openclaw browser extension install` and reload an
unpacked copy from `chrome://extensions`.

Print non-secret endpoint metadata (loopback endpoint, protocol version, key ID,
and challenge/complete resources):

```bash
openclaw browser extension cdp
openclaw browser extension cdp --json
```

`cdp --legacy-bearer` prints the legacy credential for clients that cannot use
v2. It works only while `browser.extensionRelay.allowLegacyAuth=true`.

Replacing or removing the host's relay key disconnects clients that used it.
Re-pair the extension and reconnect CDP clients. For a suspected compromise,
follow [Operator incident response](/gateway/security/operator-incident-response).

## Permissions

The extension requests only:

- `debugger`: send CDP commands to allowed tabs.
- `tabs` and `tabGroups`: discover tabs and enforce access mode.
- `storage`: persist pairing, access mode, session pauses, and bootstrap opt-out.
- `alarms`: wake the MV3 worker for relay/bootstrap retries.
- `nativeMessaging`: request a local bootstrap pairing or wake its configured relay.

It does not request `activeTab`, `contextMenus`, `scripting`, or `sidePanel`.

## Native bootstrap security

The native host is `ai.openclaw.browser_bootstrap`. The extension opens a
`chrome.runtime.connectNative` port for one request and disconnects; the host
writes one response and exits.

- Requests are versioned, length-prefixed JSON frames with a fresh 16-byte nonce,
  capped at 4 KiB. The two requests are `{v:1, op:"bootstrap", nonce}` and
  `{v:1, op:"ensure_relay", nonce, relayPort}` (integer port 1-65535). Missing,
  duplicate, malformed, or extra fields are rejected.
- The host verifies the caller origin against the installed manifest and
  returns only a local pairing, a relay status, or a non-secret failure code. No
  request can supply a host, executable path, or credential.
- Responses stay below Chrome's 1 MiB native-message limit. Pairing keys never
  appear in launcher arguments, manifests, status JSON, or diagnostics.
- On POSIX, the launcher and manifest live in an OpenClaw-owned mode-`0700`
  directory; manifests are mode `0600`. Symlinks, foreign ownership, unsafe
  modes, path traversal, wildcard origins, and foreign same-name registrations
  are rejected.
- The manifest allows the official Chrome Web Store origin plus path-derived
  development origins. Development IDs follow Chromium's
  `crx_file::id_util::GenerateIdForPath` for approved OpenClaw-owned paths.
- The relay uses connection-bound HMAC proofs. The per-host key is never sent in
  a URL, header, subprotocol, or frame during v2 authentication. On POSIX, a
  foreign-owned or non-regular key file is refused, and a group/other-readable
  owned file is tightened to `0600` or refused. Windows uses its ACL policy.

Install the official Store build for normal use. Only load unpacked copies you
trust: a key-matched unpacked build gets the same identity and native-host
access.

## Troubleshooting

```bash
openclaw browser extension status --json
openclaw browser doctor --browser-profile chrome
openclaw doctor
```

- **No native host was pre-registered:** check the per-browser refusal
  diagnostics above it and fix the reported path, ownership, or permission issue.
  It does not mean Chrome's user-data directory is missing. If Chrome has never
  run, launch it, then rerun `extension install`.
- **No extension ID detected:** keep Chrome running, rerun `extension install`,
  then add the Store extension. Use **Load unpacked** only for development, after
  the command says native bootstrap is ready.
- **Extension was loaded before native bootstrap:** restart Chrome once, then
  rerun the install flow.
- **Extension version mismatch:** reload the unpacked extension from
  `chrome://extensions` and rerun browser doctor. Fully restart Chrome if the
  versions still differ.
- **Waiting for local OpenClaw:** run `extension status`, then install or repair
  the native host.
- **Automatic setup disabled:** enable it in Settings or click **Use local
  OpenClaw**.
- **Manual setup required:** use the advanced pairing flow. This is expected for
  direct remote Gateway setups. On Windows, first check that the native
  executable and matching local CLI are installed and pass their ACL and context
  checks.
- **Relay unavailable:** for `/browser/extension` pairings, confirm the Gateway
  is running. For direct loopback `/extension` pairings, check native host
  registration, wake-up support in the extension build, automatic setup, and
  that the port still belongs to an extension profile. Allow for the one-minute
  wake-up limit, then run browser doctor.

See [Browser](/tools/browser) for the full profile model and the managed
`openclaw` and Chrome MCP `user` profiles.
