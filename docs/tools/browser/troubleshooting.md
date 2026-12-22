---
summary: "Fix browser startup, navigation blocks, Linux launch failures, and WSL2 Gateway with Windows Chrome"
title: "Browser troubleshooting"
read_when:
  - The browser will not start or a page will not load
  - You need to tell a CDP readiness failure from a policy block
  - Browser control fails on Linux, especially with snap Chromium
  - The Gateway runs in WSL2 and Chrome runs on Windows
---

## Slow first browser request

Managed Chrome starts on demand when an operation needs it. A ready browser
control service does not mean Chrome has finished starting. `tabs` checks the
current browser without launching it.

Startup allows up to two minutes for profile bootstrap, launch, and CDP
readiness, and does not spend the action timeout. Cancelling one caller does not
cancel a shared launch; stopping or resetting the browser does. If startup runs
out of time, the error names the profile and startup deadline: inspect the
browser startup logs before retrying.

OpenClaw never starts an `attachOnly` CDP browser, but it waits up to about 30
seconds for one that is listening and still starting. If the endpoint refuses
the connection, the operation fails immediately: start the browser or its
socket, then retry.

## Browser service rate limit (HTTP 429)

Wait for the delay in the error, or for a session to become free if no delay was given. OpenClaw does not automatically repeat the browser action.

## Inspection times out but screenshots work

Snapshots and page-text reads use an automation connection that can go stale
while tab listing and screenshots still work. Retry the inspection once with the
same profile and target ID. If it still fails, run `openclaw browser doctor` and
inspect a screenshot before restarting the Gateway. A browser-rendered HTTP
error, such as `403 Forbidden`, means the website denied access; it does not
show whether a profile or resource exists.

## Output directory errors

If an output fails with `Invalid path: must stay within output directory`, set
the output directory to its resolved path. Browser outputs reject
user-created symlinks anywhere in the directory path, including when the final
directory already exists. The macOS `/tmp` and `/var` system aliases remain
supported.

## CDP startup failure vs navigation SSRF block

These are different failure classes.

- **CDP startup or readiness failure** means OpenClaw cannot confirm that the browser control plane is healthy.
- **Navigation SSRF block** means the browser control plane is healthy, but a page navigation target is rejected by policy.

Common examples:

- CDP startup or readiness failure:
  - `Chrome CDP websocket for profile "openclaw" is not reachable after start`
  - `Remote CDP for profile "<name>" is not reachable at <cdpUrl>`
  - `Port <port> is in use for profile "<name>" but not by openclaw` when a
    loopback external CDP service is configured without `attachOnly: true`
- Navigation SSRF block:
  - `open`, `navigate`, snapshot, or tab-opening flows fail with a browser/network policy error while `start` and `tabs` still work
  - An address typed into a tab the agent has used shows the browser's "is blocked" page with `ERR_BLOCKED_BY_CLIENT`: the [SSRF policy](/tools/browser/configuration#ssrf-policy) denies that address. Open it in a new tab, or allow the host with `browser.ssrfPolicy.allowedHostnames`.

Run these checks with the browser profile used by the affected workflow. Replace
`TAB_ID` with the ID returned by `open`.

```bash
openclaw browser --browser-profile openclaw start
openclaw browser --browser-profile openclaw tabs
openclaw browser --browser-profile openclaw open https://example.com
openclaw browser --browser-profile openclaw snapshot --target-id TAB_ID
```

How to read the results:

- If `start` fails with `not reachable after start`, troubleshoot CDP readiness first.
- If `start` succeeds but `tabs` fails, the control plane is still unhealthy. Treat this as a CDP reachability problem, not a page-navigation problem.
- If navigation reports a policy denial, inspect the rejected destination and the [SSRF policy](/tools/browser/configuration#ssrf-policy).
- If the snapshot contains the example page's text, HTTPS navigation and page inspection worked in this profile. For a signed-in workflow, reopen the saved page in that profile and confirm the expected workspace is visible.

On macOS, if Chrome displays `chrome://version` but public HTTPS pages time out,
check the login keychain in the desktop session on the Mac running Chrome. If
it is locked, unlock it in Keychain Access and repeat the public-page check.
While HTTPS is stalled, you can [sample the Chrome process in Activity Monitor](https://support.apple.com/guide/activity-monitor/run-system-diagnostics-actmntr2225/mac).
A sample repeatedly waiting in `copy_certificates_from_keychain` is evidence
that Chrome is waiting for macOS to load certificates.

A cold Playwright connection must initialize every existing page in the profile.
If a renderer is unresponsive, even a snapshot of a healthy tab can time out.
When the error names a page target, close that target in the browser or provider
dashboard and retry. If direct closure is unavailable, restart the affected
browser profile. OpenClaw does not automatically close user-owned tabs.

Important behavior details:

- Browser config defaults to an SSRF policy object that blocks disallowed destinations even when you do not configure `browser.ssrfPolicy`.
- For the local loopback `openclaw` managed profile, CDP health checks skip browser SSRF reachability enforcement for OpenClaw's own local control plane.
- Local managed Chrome gets up to 60 seconds for launch discovery, then up to 30 seconds for CDP readiness.
- A successful `start` or `tabs` result does not mean a later `open` or `navigate` target is allowed.
- Timed-out or cancelled page interactions and `browser navigate` requests cancel their pending navigation-policy checks, so `openclaw browser stop` is not blocked by a stalled DNS check.

Resetting or deleting a local managed profile stops a verified browser left by an
earlier Gateway runtime before moving its data. If a live profile owner cannot be
verified or stopped, OpenClaw preserves the profile data and reports the reason.
Close the browser using that profile and check its Chromium lock before retrying.
Locks naming another hostname remain unverified, including after a machine rename;
starting the browser also preserves that locked profile's preferences.

Security guidance:

- Do **not** relax browser SSRF policy by default.
- Prefer narrow exact-hostname `allowedHostnames` exceptions over broad private-network access.
- Use `dangerouslyAllowPrivateNetwork: true` only in intentionally trusted environments where private-network browser access is required and reviewed.

## No Chrome tabs found for profile="user"

You are using the `user` (`existing-session` / Chrome MCP) profile and no tabs
are open to attach to. Either use the managed browser
(`openclaw browser --browser-profile openclaw start`, or set
`browser.defaultProfile: "openclaw"`), or keep local Chrome running with at
least one open tab and retry with `--browser-profile user`.

`user` is host-only. On Linux servers, containers, or remote hosts, use a CDP
profile instead. See [existing-session limits](/tools/browser/existing-session#existing-session-feature-limitations).

## Linux

### Failed to start Chrome CDP on port 18800

```json
{ "error": "Error: Failed to start Chrome CDP on port 18800 for profile \"openclaw\"." }
```

On Ubuntu and most Linux distros, `apt install chromium` installs a snap
wrapper, not a real browser:

```text
Note, selecting 'chromium-browser' instead of 'chromium'
chromium-browser is already the newest version (2:1snap1-0ubuntu2).
```

Snap's AppArmor confinement interferes with how OpenClaw spawns and monitors
the browser process.

**Fix 1: install Google Chrome (recommended).**

```bash
wget https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb
sudo dpkg -i google-chrome-stable_current_amd64.deb
sudo apt --fix-broken install -y  # if there are dependency errors
```

Update `~/.openclaw/openclaw.json`:

```json
{
  "browser": {
    "enabled": true,
    "executablePath": "/usr/bin/google-chrome-stable",
    "headless": true,
    "noSandbox": true
  }
}
```

**Fix 2: use snap Chromium in attach-only mode.** Configure OpenClaw to attach
to a manually started browser instead of launching it:

```json
{
  "browser": {
    "enabled": true,
    "attachOnly": true,
    "headless": true,
    "noSandbox": true
  }
}
```

Start Chromium manually:

```bash
chromium-browser --headless --no-sandbox --disable-gpu \
  --remote-debugging-port=18800 \
  --user-data-dir=$HOME/.openclaw/browser/openclaw/user-data \
  about:blank &
```

Optionally auto-start it with a systemd user service:

```ini
# ~/.config/systemd/user/openclaw-browser.service
[Unit]
Description=OpenClaw Browser (Chrome CDP)
After=network.target

[Service]
ExecStart=/snap/bin/chromium --headless --no-sandbox --disable-gpu --remote-debugging-port=18800 --user-data-dir=%h/.openclaw/browser/openclaw/user-data about:blank
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
```

```bash
systemctl --user enable --now openclaw-browser.service
```

On Raspberry Pi, older VPS hosts, or slow storage, use a manually launched
browser with `attachOnly` when Chrome needs more time to become ready than the
managed-browser deadline permits.

### Other Linux launch failures

- `Socket path too long`: Chromium cannot fit its Unix socket under a long
  temporary-directory path. Managed launches use `/tmp` when the inherited temp
  path exceeds 50 bytes.
- `GPU process isn't usable. Goodbye.`: Chromium exhausted its GPU fallback
  options. Check the preceding Chrome stderr for the first GPU-process failure.
  An inherited jemalloc `LD_PRELOAD` with `MALLOC_CONF=background_thread:true`
  can break GPU subprocess launch (`error_code=1002`). Managed launches strip
  `MALLOC_CONF` and jemalloc entries from `LD_PRELOAD`, preserving other preload
  libraries; wrappers that re-add them must remove them before executing Chrome. Managed
  headless launches already use `--headless=new --disable-gpu`; remove custom
  GPU flags from `browser.extraArgs` and verify the browser executable works on
  the host. `--enable-unsafe-swiftshader` lowers WebGL security and is not a
  general fix.
- `The profile appears to be in use by another Chromium process`: stale
  `Singleton*` lock files in the managed profile directory. OpenClaw removes
  locks that point at a dead process on the current host and retries once. Locks naming another
  hostname are kept until you verify the profile is no longer in use, including
  after a machine rename.
- `Missing X server or $DISPLAY`: a visible browser was requested on a host
  without a desktop session. Local managed profiles are headless by default. If
  you set `OPENCLAW_BROWSER_HEADLESS=0`, `browser.headless: false`, or
  `browser.profiles.<name>.headless: false`, remove that override, set
  `OPENCLAW_BROWSER_HEADLESS=1`, start `Xvfb`, run
  `openclaw browser start --headless` for a one-shot managed launch, or run
  OpenClaw in a real desktop session.
- `error while loading shared libraries`: the host is missing a runtime library.
  `openclaw browser doctor` runs the managed executable with `--version` and
  reports the loader error as a failed **Chromium executable** check. Install
  the named library with your package manager, or use a browser package that
  includes it. Downloading Playwright's Chromium alone does not install system
  libraries.

### Verify the browser works

If a child browser exits during startup, the browser tool returns its exit code
or signal and captured stderr. After correcting the executable or launch
arguments, retry.

These calls go to the OpenClaw browser control service, not the Chrome CDP port.
Its port is derived from `gateway.port` (default `18791` = gateway port + 2).

```bash
curl -s http://127.0.0.1:18791/ | jq '{running, pid, chosenBrowser}'
curl -s -X POST http://127.0.0.1:18791/start
curl -s http://127.0.0.1:18791/tabs
```

### Config reference

| Option                      | Description                                                          | Default                                                            |
| --------------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `browser.enabled`           | Enable browser control                                               | `true`                                                             |
| `browser.executablePath`    | Path to a Chromium-based browser binary (Chrome/Brave/Edge/Chromium) | auto-detected (prefers the OS default browser when Chromium-based) |
| `browser.headless`          | Run without GUI                                                      | `true`                                                             |
| `OPENCLAW_BROWSER_HEADLESS` | Per-process override for local managed browser headless mode         | unset                                                              |
| `browser.noSandbox`         | Add `--no-sandbox` flag (needed for some Linux setups)               | `false`                                                            |
| `browser.attachOnly`        | Do not launch a browser; only attach to an existing one              | `false`                                                            |

## WSL2 Gateway with Windows Chrome

When the Gateway runs inside WSL2 and Chrome runs on Windows, CDP transport,
Control UI origin security, and token or pairing can each fail with similar
errors. Work through the layers below in order.

Use a raw remote CDP profile from WSL2 to Windows Chrome. The `existing-session`
driver (`user` profile) is host-local Chrome MCP, not a WSL2-to-Windows bridge;
use it only when the Gateway runs on the same host as Chrome.

Working architecture:

- WSL2 runs the Gateway on `127.0.0.1:18789`
- Windows opens the Control UI at `http://127.0.0.1:18789/`
- Windows Chrome exposes a CDP endpoint on port `9222`
- WSL2 can reach that Windows CDP endpoint
- OpenClaw points a browser profile at the address reachable from WSL2

Open the Control UI from Windows at `http://127.0.0.1:18789/` unless you have a
deliberate HTTPS setup. Plain HTTP on a LAN or tailnet address can trigger
insecure-origin and device-auth errors unrelated to CDP. See
[Control UI](/web/control-ui).

### Layer 1: Chrome serves CDP on Windows

```powershell
chrome.exe --remote-debugging-port=9222 --user-data-dir="$env:LOCALAPPDATA\OpenClaw\ChromeCDP"
```

Chrome 136 and later ignore remote-debugging switches for the default Chrome
data directory, so use a separate data directory as shown. See Chrome's
[remote-debugging security change](https://developer.chrome.com/blog/remote-debugging-port).

Verify from Windows:

```powershell
curl.exe http://127.0.0.1:9222/json/version
curl.exe http://127.0.0.1:9222/json/list
```

If this fails, check the Windows listeners. Chromium binds remote debugging to
`127.0.0.1` first and falls back to `[::1]` only if the IPv4 bind fails. A
`v4tov4` portproxy rule on `127.0.0.1:9222` can take that endpoint first, so
Chrome falls back to `[::1]:9222` while the rule forwards to itself and returns
an empty reply.

```powershell
netstat -ano | findstr :9222
netsh interface portproxy show all
curl.exe http://127.0.0.1:9222/json/version
curl.exe http://[::1]:9222/json/version
```

Use `tasklist /fi "PID eq <PID>"` for each PID from `netstat`.

- If `chrome.exe` answers on `127.0.0.1`, remove any portproxy rule that also
  listens on `127.0.0.1:9222`. Forward only the WSL2-reachable Windows adapter
  address to `127.0.0.1`.
- If `chrome.exe` answers only on `[::1]`, use `v4tov6`:

  ```powershell
  netsh interface portproxy add v4tov6 listenaddress=WINDOWS_HOST_OR_IP listenport=9222 connectaddress=::1 connectport=9222
  ```

Do not expose the CDP port on `0.0.0.0`, a LAN address, or a tailnet address:
CDP grants control of the browser session.

### Layer 2: WSL2 reaches the Windows endpoint

From WSL2, test the exact address you plan to use in `cdpUrl`:

```bash
curl http://WINDOWS_HOST_OR_IP:9222/json/version
curl http://WINDOWS_HOST_OR_IP:9222/json/list
```

`/json/version` should return Browser and Protocol-Version metadata, and
`/json/list` should return JSON (an empty array is fine). If this fails, fix the
address, firewall, or port forwarding before touching OpenClaw config.

### Layer 3: configure the browser profile

```json5
{
  browser: {
    enabled: true,
    defaultProfile: "remote",
    profiles: {
      remote: {
        cdpUrl: "http://WINDOWS_HOST_OR_IP:9222",
        attachOnly: true,
      },
    },
  },
}
```

Use the WSL2-reachable address and keep `attachOnly: true` for externally
managed browsers. `cdpUrl` accepts `http://`, `https://`, `ws://`, and `wss://`:
use HTTP(S) for `/json/version` discovery, or WS(S) when the provider gives you a
direct DevTools socket URL.

### Layer 4: Control UI

Open `http://127.0.0.1:18789/` from Windows and check that the page origin
matches `gateway.controlUi.allowedOrigins` and that token auth or pairing is
configured. Do not debug a Control UI auth problem as a browser problem.

### Layer 5: end-to-end browser control

From WSL2:

```bash
openclaw browser --browser-profile remote open https://example.com
openclaw browser --browser-profile remote tabs
```

The tab should open in Windows Chrome, and `snapshot`, `screenshot`, and
`navigate` should work from the same profile.

### Misleading errors

| Message                                                                                 | Meaning                                                                                                                                                                           |
| --------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `control-ui-insecure-auth`                                                              | UI origin/secure-context problem, not a CDP transport problem                                                                                                                     |
| `token_missing`                                                                         | auth configuration problem                                                                                                                                                        |
| `pairing required`                                                                      | device approval problem                                                                                                                                                           |
| `Remote CDP for profile "remote" is not reachable`                                      | WSL2 cannot reach the configured `cdpUrl`                                                                                                                                         |
| empty CDP reply / `other side closed` through a portproxy                               | Windows listener mismatch or a self-loop; inspect both loopback families and `netsh interface portproxy show all`                                                                 |
| `Browser attachOnly is enabled and CDP websocket for profile "remote" is not reachable` | the HTTP endpoint answered, but the DevTools WebSocket could not be opened                                                                                                        |
| stale viewport / dark-mode / locale / offline overrides after a remote session          | run `openclaw browser --browser-profile remote stop` to close the session and release the cached Playwright/CDP connection without restarting the Gateway or the external browser |
| timeout during CDP reachability                                                         | usually still CDP reachability, or a slow/unreachable remote endpoint                                                                                                             |
| `Playwright page enumeration timed out after 3000ms`                                    | the remote CDP connected, but its persistent tab read stalled                                                                                                                     |
| `No Chrome tabs found for profile="user"`                                               | local Chrome MCP profile selected where no host-local tabs are available                                                                                                          |

## Related

- [Browser](/tools/browser)
- [Browser profiles](/tools/browser/profiles)
- [Remote and hosted browsers](/tools/browser/remote)
