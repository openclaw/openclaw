---
summary: "Local versus remote control, the node browser proxy, and hosted CDP providers"
title: "Remote and hosted browsers"
read_when:
  - The browser runs on a different machine from the Gateway
  - You are attaching to Browserless, Browserbase, or Notte
  - You need the accepted CDP URL shapes
---

## Local vs remote control

| Mode                       | Where the browser runs                                                                                                                                     |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Local control (default)    | On the Gateway host. OpenClaw can launch it.                                                                                                               |
| Remote control (node host) | On another machine that runs a [node host](/cli/node). The Gateway forwards browser actions to it. See [Nodes](/nodes) for pairing.                        |
| Remote CDP                 | At `browser.profiles.<name>.cdpUrl` (or `browser.cdpUrl`). OpenClaw attaches and never launches a browser. `headless` and `executablePath` have no effect. |

For a CDP service on loopback that you run yourself, such as Browserless in Docker, also
set `attachOnly: true`. Otherwise OpenClaw treats the port as its own managed browser.

`open`, `navigate`, and `openclaw browser start` can launch a stopped local browser.
Actions that name a tab cannot, because a new browser does not contain that tab.

`openclaw browser stop` stops a managed browser. For attach-only and remote CDP profiles
it only disconnects and clears overrides such as viewport, color scheme, locale, timezone,
and offline mode.

Remote CDP URLs can include auth: a query token
(`https://provider.example?token=<token>`) or HTTP Basic auth
(`https://user:pass@provider.example`). Keep tokens in environment variables or a secrets
manager, not in committed config files.

## Node browser proxy (zero-config default)

If the Gateway host has no local browser, OpenClaw can send browser calls to a connected
**node host** that has one. No extra config is needed. If the host has a browser, even a
stopped one, OpenClaw uses the host.

To choose explicitly, pass `target="node"` or `target="host"` on the call, use a `node`
selector, or set `gateway.nodes.browser.node`.

| Key                                   | Effect                                                                                                                                |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `gateway.nodes.browser.mode`          | `"auto"`: prefer the host, then a single connected browser node. `"manual"`: only a node you select or pin. `"off"`: never use nodes. |
| `gateway.nodes.browser.node`          | Pin a node.                                                                                                                           |
| `nodeHost.browserProxy.enabled`       | Set to `false` on the node to turn the proxy off there.                                                                               |
| `nodeHost.browserProxy.allowProfiles` | Limit which profile names the proxy may use. Empty: all configured profiles.                                                          |

- Profiles come from the node's own `browser.profiles` config.
- `create-profile`, `delete-profile`, and `reset-profile` never work through the proxy. Run
  them on the node.
- If a launch or page action fails, OpenClaw reports the error. It does not repeat the
  action on another machine.

Standalone runs such as `openclaw agent exec` use the host browser and need no Gateway
credentials for it. To let them find browser nodes through a local Gateway, set
`gateway.nodes.browser.mode="auto"`.

## Browserless (hosted remote CDP)

[Browserless](https://browserless.io) is a hosted Chromium service. Use the WebSocket URL
from its connection docs, with the region endpoint that matches your account:

```json5
{
  browser: {
    enabled: true,
    defaultProfile: "browserless",
    profiles: {
      browserless: {
        cdpUrl: "wss://production-sfo.browserless.io?token=<BROWSERLESS_API_KEY>",
      },
    },
  },
}
```

Replace `<BROWSERLESS_API_KEY>` with your token. An `https://` base URL also works.

### Browserless Docker on the same host

When Browserless runs in Docker and OpenClaw runs on the host, set `attachOnly: true`:

```json5
{
  browser: {
    enabled: true,
    defaultProfile: "browserless",
    profiles: {
      browserless: {
        cdpUrl: "ws://127.0.0.1:3000",
        attachOnly: true,
      },
    },
  },
}
```

`cdpUrl` must be reachable from the OpenClaw process. Set Browserless `EXTERNAL` to the
same address, such as `ws://127.0.0.1:3000` or `ws://browserless:3000`. Otherwise the HTTP
check can pass while the WebSocket connection fails.

Without `attachOnly`, OpenClaw may report that the port is in use but not owned by
OpenClaw.

## Direct WebSocket CDP providers

OpenClaw accepts three kinds of CDP URL:

| URL                                               | How OpenClaw connects                                                                |
| ------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `http(s)://host[:port]`                           | Looks up the WebSocket URL at `/json/version`. No fallback.                          |
| `ws(s)://host[:port]/devtools/<kind>/<id>`        | Connects directly.                                                                   |
| `ws(s)://host[:port]` without a `/devtools/` path | Tries `/json/version` first, then connects directly. Works for most hosted services. |

`<kind>` is `browser`, `page`, `worker`, `shared_worker`, or `service_worker`.
`openclaw browser doctor` tests the same way.

Chromium profiles on a loopback address, such as `127.0.0.1` or `localhost`,
list tabs over HTTP even when `cdpUrl` is a WebSocket URL. This includes
`attachOnly` profiles. `openclaw browser tabs` reads `/json/list` from the
endpoint, while startup checks can fall back to the WebSocket. If a proxy in
front of the browser answers HTTP requests with 404, `openclaw browser start`
can succeed and `openclaw browser tabs` still fails. Forward `/json/list`
through the proxy to fix this.

OpenClaw builds the `/json/list` URL from `cdpUrl`. It switches `ws` to `http`
and `wss` to `https`, removes a `/devtools/browser/<id>` or trailing `/cdp`
path, and keeps the rest of the path and the query string. For example,
`wss://127.0.0.1:8443/connect/<session>?token=<token>` becomes
`https://127.0.0.1:8443/connect/<session>/json/list?token=<token>`. Profiles on
a non-loopback address list tabs over the CDP WebSocket instead.

### Browserbase

[Browserbase](https://www.browserbase.com) runs cloud browsers with CAPTCHA solving,
stealth mode, and residential proxies.

```json5
{
  browser: {
    enabled: true,
    defaultProfile: "browserbase",
    profiles: {
      browserbase: {
        cdpUrl: "wss://connect.browserbase.com?apiKey=<BROWSERBASE_API_KEY>",
      },
    },
  },
}
```

[Sign up](https://www.browserbase.com/sign-up) and copy your API key from the
[Overview dashboard](https://www.browserbase.com/overview). Connecting creates a session
automatically. See [pricing](https://www.browserbase.com/pricing) and the
[Browserbase docs](https://docs.browserbase.com).

### Browser Use

[Browser Use](https://browser-use.com) provides managed cloud browsers.

```json5
{
  browser: {
    enabled: true,
    defaultProfile: "browser-use",
    profiles: {
      "browser-use": {
        cdpUrl: "wss://connect.browser-use.com?apiKey=<BROWSER_USE_API_KEY>&proxyCountryCode=us",
      },
    },
  },
}
```

[Sign up](https://cloud.browser-use.com) and copy your API key from
[Settings -> API Keys](https://cloud.browser-use.com/settings?tab=api-keys).

Optional query parameters: `profileId` for a persistent browser profile,
`proxyCountryCode` for country-specific routing, and `timeout` for the session duration in
minutes (maximum 240). See the
[Browser Use OpenClaw guide](https://docs.browser-use.com/cloud/tutorials/integrations/openclaw).

### Notte

[Notte](https://www.notte.cc) runs cloud browsers with stealth and residential proxies.

```json5
{
  browser: {
    enabled: true,
    defaultProfile: "notte",
    profiles: {
      notte: {
        cdpUrl: "wss://us-prod.notte.cc/sessions/connect?token=<NOTTE_API_KEY>",
      },
    },
  },
}
```

[Sign up](https://console.notte.cc) and copy your API key from the console settings page.
Connecting creates a session automatically. The session ends when the connection closes.
See [pricing](https://www.notte.cc/#pricing) and the [Notte docs](https://docs.notte.cc).

## Related

- [Browser configuration](/tools/browser/configuration)
- [Browser profiles](/tools/browser/profiles)
- [Browser troubleshooting](/tools/browser/troubleshooting)
