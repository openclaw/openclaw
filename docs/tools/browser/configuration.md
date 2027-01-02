---
summary: "The browser config block, tab cleanup, screenshot vision, ports, and SSRF policy"
title: "Browser configuration"
read_when:
  - You are writing the browser block in openclaw.json
  - You need the CDP port ranges or the SSRF policy options
  - You want a text-only model to read browser screenshots
---

## Configuration

Browser settings live in `~/.openclaw/openclaw.json`:

```json5
{
  browser: {
    enabled: true, // default: true
    evaluateEnabled: true, // default: true; false disables act:evaluate (arbitrary JS)
    ssrfPolicy: {
      // dangerouslyAllowPrivateNetwork: true, // opt in only for trusted private-network access
      // allowedHostnames: ["localhost"],
      // allowWildcardHostnamePrivateNetwork: true, // wildcard entries may reach private addresses
      // allowRfc2544BenchmarkRange: true, // trusted fake-IP proxy range
      // allowIpv6UniqueLocalRange: true, // trusted fake-IP proxy IPv6 range
    },
    // cdpUrl: "http://127.0.0.1:18792", // legacy single-profile override
    tabCleanup: {
      enabled: true, // default: true
    },
    // snapshotDefaults: { mode: "efficient" }, // default snapshot mode when the caller omits one
    defaultProfile: "openclaw",
    headless: true, // default for local managed profiles
    noSandbox: false,
    attachOnly: false,
    executablePath: "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
    profiles: {
      openclaw: { cdpPort: 18800 },
      work: {
        cdpPort: 18801,
        headless: true,
        executablePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      },
      user: {
        driver: "existing-session",
        attachOnly: true,
      },
      brave: {
        driver: "existing-session",
        attachOnly: true,
        userDataDir: "~/Library/Application Support/BraveSoftware/Brave-Browser",
      },
      remote: { cdpUrl: "http://10.0.0.42:9222" },
    },
  },
}
```

With Gateway hot reload enabled, browser changes apply without a Gateway
restart. Changing `browser.enabled`, `browser.evaluateEnabled`,
`browser.ssrfPolicy`, or `browser.extensionRelay.allowLegacyAuth` restarts browser
control: running browser operations are cancelled and OpenClaw-managed browsers
close, along with their tabs. Attached and remote browsers stay open.

`browser.snapshotDefaults.mode: "efficient"` sets the snapshot mode for calls
that do not pass `snapshotFormat` or `mode`. See
[Browser control API](/tools/browser-control) for per-call options.

After the first snapshot of a page, repeated AI or role snapshots mark new
elements with `[new]`. Existing-session snapshots do not.

### Tab cleanup ownership

OpenClaw cleans up only tabs that a session opened: through the browser tool's
`action: "open"`, or through that session's Browser panel in the Control UI. It
never closes tabs that were already open or that you opened outside OpenClaw.

- Tabs close when their session is reset or ends. This includes subagent, cron,
  and ACP sessions.
- `browser.tabCleanup` also closes idle tabs, and tabs above the per-session cap,
  in primary sessions. Turning it off does not stop cleanup when a session ends.
- Managed Chrome keeps at most about eight page tabs, regardless of
  `browser.tabCleanup`. Remote and attach-only profiles have no such cap.

Cleanup is best-effort. Some tabs are not closed after a Gateway restart, for
example tabs opened through Chrome MCP auto-connect. OpenClaw also stops tracking
a tab if its browser stays unreachable for over a day. Close those tabs manually.

### Screenshot vision (text-only model support)

If your main model cannot read images, OpenClaw can describe browser screenshots
as text. It uses your existing image-understanding configuration:

```json5
{
  tools: {
    media: {
      models: [
        { provider: "bytedance", model: "doubao-seed-2.0-pro", capabilities: ["image"] },
        // Add fallback candidates; first success wins
        { provider: "openai", model: "gpt-4o", capabilities: ["image"] },
      ],
    },
  },
  agents: {
    defaults: {
      // Existing image-model defaults are also honored.
      // imageModel: { primary: "openai/gpt-4o" },
    },
  },
}
```

Tag screenshot-capable entries with the `image` capability. Use
`tools.media.models` for fallbacks, timeouts, byte limits, profiles, and provider
request settings. If image understanding is unavailable or fails, the agent gets
the original image.

If the main model supports vision and no image-understanding model is configured,
the model reads the screenshot directly.

Screenshots are visible to the agent only. To share one in a channel, ask the
agent to send it.

### Ports and reachability

- The control service listens on loopback, on `gateway.port` + 2 (default
  `18791`). `OPENCLAW_GATEWAY_PORT` takes priority over `gateway.port`.
- Local `openclaw` profiles use CDP ports `18800`-`18899` by default. The range
  starts 9 ports above the control port. `openclaw browser create-profile` picks a
  port and saves it as `cdpPort`.
- A profile you write by hand must set `cdpPort`, or `cdpUrl` for a remote
  endpoint. Otherwise config validation fails with
  `Profile must set cdpPort or cdpUrl`.
- `existing-session` profiles ignore `cdpPort` and can use `cdpUrl`. See
  [Custom Chrome MCP launch](/tools/browser/existing-session#custom-chrome-mcp-launch).
- `extension` profiles manage their own port and reject `cdpUrl`.
- After several launch failures in a row, OpenClaw pauses new launch attempts for
  that profile for a short time. Fix the startup problem, or restart the Gateway
  after the repair.

### SSRF policy

The SSRF policy decides which addresses the browser may open.

| Key under `browser.ssrfPolicy`        | Effect                                                                                                                                                                                                                                                                                             |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dangerouslyAllowPrivateNetwork`      | Unset: allow public hosts, block private destinations. `true`: allow private destinations. `false`: strict mode, described below.                                                                                                                                                                  |
| `allowedHostnames`                    | Allow these hosts while the rest of the private network stays blocked.                                                                                                                                                                                                                             |
| `allowWildcardHostnamePrivateNetwork` | Let wildcard `allowedHostnames` entries such as `*.nexus.lan` reach private addresses. Unset or `false`, existing wildcard entries do not become private-network grants on upgrade. The apex is not covered by a wildcard, and loopback, link-local, and cloud-metadata destinations stay blocked. |
| `blockedHostnames`                    | Always deny these hosts. See [Browser config](/gateway/config-browser-ui-desktop#browser).                                                                                                                                                                                                         |
| `allowRfc2544BenchmarkRange`          | Allow the trusted fake-IP proxy range.                                                                                                                                                                                                                                                             |
| `allowIpv6UniqueLocalRange`           | Allow the trusted fake-IP proxy IPv6 range.                                                                                                                                                                                                                                                        |

Without a `browser.ssrfPolicy` block, unrestricted agents on the same host may open
any loopback port in OpenClaw's own local Chrome. Any explicit policy, including
`{}`, turns this exception off. See
[Local preview access](/gateway/security/browser-control#local-preview-access).

**Strict mode** (`dangerouslyAllowPrivateNetwork: false`):

- URLs must use an IP address unless the hostname is in `allowedHostnames`.
- Frames on hostnames that are not listed are denied too.
- `existing-session` profiles refuse `http(s)` navigation and new tabs. Use the
  managed browser with driver `openclaw`.
- `cdpUrl` endpoints are checked as well.

**What a block looks like.** A navigation that a page script requested is
cancelled and the tab keeps its page. A denied address you type, reload, or go back
to shows the browser's blocked page (`ERR_BLOCKED_BY_CLIENT`). A page-wide snapshot
fails with a navigation-policy error if one of its frames is denied.

<Warning>
The policy is not a network firewall. It checks page and frame navigations. It does
not cover `fetch`/XHR and other subresources, Service Worker traffic, a popup's
first request, prefetches in browsers that OpenClaw did not launch, or tabs that
OpenClaw has not navigated or acted on. In the default mode, Chrome MCP and raw CDP
connections do not inspect intermediate redirects, so a public URL can reach a
private destination before the result is rejected. For complete egress isolation,
use a policy-enforcing proxy or isolate the host.
</Warning>

**Remote endpoints.** Use the regular `openclaw` driver for Browserless,
Browserbase, Notte, and other remote CDP providers. `existing-session` profiles
with an explicit `cdpUrl`, `--browserUrl`, or `--wsEndpoint` are rejected unless
private-network browser access is allowed. CDP discovery that redirects to a
different host is rejected unless the policy allows it.

**Proxies.** The managed browser connects directly and ignores `HTTP_PROXY`,
`HTTPS_PROXY`, `ALL_PROXY`, and `NO_PROXY`. To proxy it, pass Chrome flags such as
`--proxy-server=...` or `--proxy-pac-url=...` in `browser.extraArgs`. These flags
are blocked unless private-network browser access is allowed.

### Profile behavior

Browser and default profile:

- `defaultProfile` is `openclaw`, the managed browser. Set `"user"` to use your
  signed-in browser.
- `executablePath` can be global or per managed profile. The per-profile value wins.
  Paths accept `~`.
- Auto-detection uses the system default browser if it is Chromium-based. Otherwise
  it tries Chrome, Brave, Edge, Chromium, then Chrome Canary, and last full Chromium
  in the Playwright cache. It never downloads a browser. See
  [Chromium browsers](/tools/browser/chromium-browsers).
- `noSandbox` (default `false`) adds `--no-sandbox`, which some Linux setups need.
- `extraArgs` adds launch flags to managed browsers.

Drivers:

- `driver: "existing-session"` attaches through Chrome DevTools MCP, with
  auto-connect or `cdpUrl`. Set `userDataDir` for a non-default Chromium profile such
  as Brave or Edge. See [Existing session](/tools/browser/existing-session).
- `driver: "extension"` drives your signed-in Chrome through the
  [Chrome extension](/tools/chrome-extension). It is the only signed-in mode that
  works with nobody at the computer.
- `attachOnly: true` never launches a browser. If the endpoint accepts connections
  but is still starting, the first operation waits up to about 30 seconds. A refused
  connection fails at once.

Headless mode:

- Managed profiles are headless by default on every platform. Set `headless: false`
  globally or per profile for a visible window. The per-profile value wins.
- `OPENCLAW_BROWSER_HEADLESS=1` forces headless for the current process, and `0`
  forces a visible window.
- `openclaw browser start --headless` or `POST /start?headless=true` applies to one
  launch and overrides the environment variable. Existing-session, attach-only, and
  remote profiles reject it.
- A visible window on a Linux host without a display fails with reason
  `no_display_for_headed_profile`. The error's `details` contain `profile`,
  `requestedHeadless`, `headlessSource`, and `displayPresent`.
- `openclaw browser --json status` reports `headlessSource` as `env`, `profile`,
  `config`, `request`, or `default`. For a running managed browser it also shows
  graphics details.
- Headless managed Chrome runs with `--disable-gpu`.
- Headless browsers cannot show a passkey dialog. See
  [Passkeys in headless browsers](/tools/browser/profiles#passkeys-in-headless-browsers).

Headless shell:

- OpenClaw never selects Chromium's headless shell automatically. On Linux and
  macOS, set `executablePath` to the shell binary in a separate profile and keep that
  profile headless. Windows managed profiles require full Chromium.
- Do not reuse a full Chromium profile with headless shell: switching can discard its
  localStorage.
- Headless shell has its own third-party license obligations.

## Related

- [Chromium browsers](/tools/browser/chromium-browsers)
- [Browser profiles](/tools/browser/profiles)
- [Browser troubleshooting](/tools/browser/troubleshooting)
