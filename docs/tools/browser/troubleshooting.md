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

Managed Chrome starts when an operation needs it, so the first request can take longer.
Startup may take up to two minutes. If it runs out of time, the error names the profile:
check the browser startup logs before you retry.

OpenClaw never starts an `attachOnly` browser. It waits up to about 30 seconds for one that
is still starting. If the connection is refused, start the browser yourself, then retry.

## Browser service rate limit (HTTP 429)

Wait for the delay in the error, or for a session to become free if no delay was given. OpenClaw does not automatically repeat the browser action.

## Inspection times out but screenshots work

Retry the inspection once with the same profile and target ID. If it still fails, run
`openclaw browser doctor` and look at a screenshot before you restart the Gateway.

A page that shows an HTTP error such as `403 Forbidden` means the website denied access.

## Output directory errors

`Invalid path: must stay within output directory` means the output directory path contains
a symlink. Set the output directory to its resolved path. The macOS `/tmp` and `/var` aliases
are allowed.

## CDP startup failure vs navigation SSRF block

Run these commands to find out which problem you have:

```bash
openclaw browser --browser-profile openclaw start
openclaw browser --browser-profile openclaw tabs
openclaw browser --browser-profile openclaw open https://example.com
```

| Result                          | Meaning                                                                     |
| ------------------------------- | --------------------------------------------------------------------------- |
| `start` or `tabs` fails         | OpenClaw cannot reach the browser over CDP. Fix this first.                 |
| Only `open` or `navigate` fails | The browser works. The navigation policy or the page itself is the problem. |
| All three work                  | The browser is healthy. Another address can still be blocked by policy.     |

**CDP errors:**

- `Chrome CDP websocket for profile "openclaw" is not reachable after start`
- `Remote CDP for profile "<name>" is not reachable at <cdpUrl>`
- `Remote CDP for profile "<name>" could not resolve its CDP hostname: <cdpUrl>`:
  the resolver could not resolve the CDP host (for example `ENOTFOUND`). Check
  DNS for that host; no policy change is involved.
- `Remote CDP for profile "<name>" is blocked by the browser SSRF policy at
  <cdpUrl>`: the CDP reachability policy rejected a CDP address before any
  debugger connection was opened. The error says which phase applied. For the
  configured endpoint, the host was never contacted and one of these causes
  applies: a private or CGNAT address (for example Tailscale `100.64.0.0/10`)
  needs `browser.ssrfPolicy.allowedHostnames`; a host on `blockedHostnames`
  needs that rule reviewed. When the endpoint was reachable and Chrome advertised
  a debugger address OpenClaw did not grant, the block names the advertised
  socket instead, and fixing `cdpUrl` to match it (or allowing the discovered
  authority change) is the remedy. `openclaw browser doctor` reports the same
  block as its own failing state on its CDP checks — those checks read passive
  HTTP inventory only, so a passing doctor check does not exercise debugger
  WebSockets.
- `Port <port> is in use for profile "<name>" but not by openclaw`: you run your own CDP
  service on loopback. Set `attachOnly: true` for that profile.

**Policy blocks:** when OpenClaw blocks a page, the action fails with a browser or network
policy error, or the tab shows an "is blocked" page with `ERR_BLOCKED_BY_CLIENT`. When it
blocks only an iframe, it normally cancels that request and still returns the agent's result.
Browser panel input and downloads report the error. OpenClaw blocks private destinations by
default, even without a `browser.ssrfPolicy` block. To allow a host, add it to
`browser.ssrfPolicy.allowedHostnames`. Use `dangerouslyAllowPrivateNetwork: true` only in
environments you trust. See [SSRF policy](/tools/browser/configuration#ssrf-policy).

**Snapshot times out and the error names another page:** that page is unresponsive. Close it
in the browser or provider dashboard and retry. If you cannot, restart the browser profile.

**Reset or delete refuses to move profile data:** a browser may still use the profile. Close
that browser and check the profile's Chromium lock, then retry. After a machine rename, the
old lock also blocks this.

## No Chrome tabs found for profile="user"

You selected the `user` profile, but your local Chrome has no open tabs. Either:

- keep Chrome running with at least one open tab, and retry with `--browser-profile user`, or
- use the managed browser: `openclaw browser --browser-profile openclaw start`, or set
  `browser.defaultProfile: "openclaw"`.

`user` works only on the host that runs Chrome. For Linux servers, containers, or remote
hosts, use a [remote CDP profile](/tools/browser/remote).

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

Snap's confinement stops OpenClaw from starting and monitoring the browser.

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

**Fix 2: start snap Chromium yourself.** Configure OpenClaw to attach to it:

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

Fix 2 also helps on a Raspberry Pi, an older VPS, or slow storage, where Chrome can be too
slow for the managed startup limit.

### Other Linux launch failures

| Error                                                          | Fix                                                                                                                                                                                                                                                                                                                    |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Socket path too long`                                         | The temporary directory path is too long for Chromium. Use a shorter one. OpenClaw already switches to `/tmp` for browsers it launches when the path exceeds 50 bytes.                                                                                                                                                 |
| `GPU process isn't usable. Goodbye.`                           | Remove custom GPU flags from `browser.extraArgs` and check that the browser runs on this host. If you use a wrapper script, make sure it does not set `MALLOC_CONF` or preload jemalloc through `LD_PRELOAD`. `--enable-unsafe-swiftshader` lowers WebGL security and is not a general fix.                            |
| `The profile appears to be in use by another Chromium process` | A stale `Singleton*` lock is left in the profile directory. OpenClaw removes locks of dead processes on this host. A lock that names another hostname stays, also after a machine rename: check that no browser uses the profile, then remove it.                                                                      |
| `Missing X server or $DISPLAY`                                 | You asked for a visible browser on a host without a desktop. Remove `OPENCLAW_BROWSER_HEADLESS=0`, `browser.headless: false`, or `browser.profiles.<name>.headless: false`. You can also set `OPENCLAW_BROWSER_HEADLESS=1`, run `openclaw browser start --headless` once, start `Xvfb`, or use a real desktop session. |
| `error while loading shared libraries`                         | Install the named library with your package manager, or use a browser package that includes it. Downloading Playwright's Chromium does not install system libraries. `openclaw browser doctor` shows this as a failed **Chromium executable** check.                                                                   |

<a id="config-reference" />

### Verify the browser works

These calls go to the OpenClaw browser control service on port `18791` (`gateway.port` + 2),
not to Chrome's CDP port:

```bash
curl -s http://127.0.0.1:18791/ | jq '{running, pid, chosenBrowser}'
curl -s -X POST http://127.0.0.1:18791/start
curl -s http://127.0.0.1:18791/tabs
```

For all settings, see [Browser configuration](/tools/browser/configuration).

## WSL2 Gateway with Windows Chrome

When the Gateway runs in WSL2 and Chrome runs on Windows, connection, Control UI, and pairing
problems can show similar errors. Work through the layers in order.

Use a remote CDP profile. The `user` profile does not work across WSL2 and Windows.

The working setup:

- The Gateway runs in WSL2 on `127.0.0.1:18789`.
- Chrome on Windows serves CDP on port `9222`, and WSL2 can reach it.
- A browser profile points to the address that WSL2 can reach.
- You open the Control UI on Windows at `http://127.0.0.1:18789/`. Plain HTTP on a LAN or
  tailnet address can cause unrelated origin and device-auth errors. See
  [Control UI](/web/control-ui).

### Layer 1: Chrome serves CDP on Windows

```powershell
chrome.exe --remote-debugging-port=9222 --user-data-dir="$env:LOCALAPPDATA\OpenClaw\ChromeCDP"
```

Chrome 136 and later need a separate data directory, as shown. See Chrome's
[remote-debugging security change](https://developer.chrome.com/blog/remote-debugging-port).

Verify from Windows:

```powershell
curl.exe http://127.0.0.1:9222/json/version
curl.exe http://127.0.0.1:9222/json/list
```

If this fails or returns an empty reply, a portproxy rule may occupy the port. Check the
listeners:

```powershell
netstat -ano | findstr :9222
netsh interface portproxy show all
curl.exe http://127.0.0.1:9222/json/version
curl.exe http://[::1]:9222/json/version
```

Use `tasklist /fi "PID eq <PID>"` for each PID from `netstat`.

- If `chrome.exe` answers on `127.0.0.1`, remove any portproxy rule that also listens on
  `127.0.0.1:9222`. Forward only the Windows address that WSL2 uses to `127.0.0.1`.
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

Both should return JSON; an empty list is fine. If this fails, fix the address, firewall, or
port forwarding before you change the OpenClaw config.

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

Keep `attachOnly: true`. `cdpUrl` also accepts `https://`, `ws://`, and `wss://`; see
[CDP URL types](/tools/browser/remote#direct-websocket-cdp-providers).

### Layer 4: Control UI

Open `http://127.0.0.1:18789/` from Windows. Check that the page origin matches
`gateway.controlUi.allowedOrigins` and that token auth or pairing is configured.

### Layer 5: end-to-end browser control

From WSL2:

```bash
openclaw browser --browser-profile remote open https://example.com
openclaw browser --browser-profile remote tabs
```

The tab should open in Windows Chrome.

### Misleading errors

| Message                                                                                 | Meaning                                                                                           |
| --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `control-ui-insecure-auth`                                                              | UI origin/secure-context problem, not a CDP transport problem                                     |
| `token_missing`                                                                         | auth configuration problem                                                                        |
| `pairing required`                                                                      | device approval problem                                                                           |
| `Remote CDP for profile "remote" is not reachable`                                      | WSL2 cannot reach the configured `cdpUrl`                                                         |
| empty CDP reply or `other side closed`                                                  | a portproxy rule forwards to itself, or Chrome listens on the other loopback address; see Layer 1 |
| `Browser attachOnly is enabled and CDP websocket for profile "remote" is not reachable` | the HTTP endpoint answered, but the DevTools WebSocket could not be opened                        |
| stale viewport, dark mode, locale, or offline settings after a remote session           | run `openclaw browser --browser-profile remote stop`                                              |
| timeout during CDP reachability                                                         | usually still CDP reachability, or a slow/unreachable remote endpoint                             |
| `Playwright page enumeration timed out after 3000ms`                                    | the remote CDP connected, but its persistent tab read stalled                                     |
| `No Chrome tabs found for profile="user"`                                               | local Chrome MCP profile selected where no host-local tabs are available                          |

## Related

- [Browser](/tools/browser)
- [Browser profiles](/tools/browser/profiles)
- [Remote and hosted browsers](/tools/browser/remote)
