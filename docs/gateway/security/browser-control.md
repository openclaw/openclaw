---
summary: "What giving the model a real browser exposes, control API auth, remote CDP credentials, and the SSRF policy that bounds it"
read_when:
  - Enabling browser control or the Chrome extension relay
  - Deciding which browser profile an agent may drive
  - Reviewing how the browser control API authenticates
  - Handling remote CDP tokens
  - Tuning the browser SSRF allow and block lists
title: "Browser security"
sidebarTitle: "Browser control"
---

## Browser control risks

Browser control gives the model a real browser. It can use every account that is signed in to that profile, so treat the profile as sensitive.

- Use a dedicated profile for the agent, such as the default `openclaw` profile. Do not use your personal profile.
- Turn off browser sync and password managers in the agent profile.
- Attaching to your existing Chrome (`existing-session`) is not safer. The agent can act as you anywhere that Chrome is signed in.
- Keep host browser control off for sandboxed agents unless you trust them.
- Treat downloads as untrusted, and keep them in a separate directory.
- With a remote Gateway, browser control is as powerful as operator access. Treat node pairing like admin access.
- Keep the Gateway, node hosts, and browser control ports on a private network such as your tailnet. Do not expose them on a LAN, the public internet, or Tailscale Funnel.
- Set `gateway.nodes.browser.mode="off"` when you do not need to control a browser on a node.

To drive a browser on another machine, run a node host there. See [Remote and hosted browsers](/tools/browser/remote).

### Passwords in page snapshots

Snapshots replace passwords, one-time codes, and card details with `[redacted]`. This reduces accidental exposure but is not a guarantee: a page can block or evade it. Nearby labels that repeat a masked value can be hidden too, and you can still use their element refs. If a snapshot stops at a password field, hide the password and retry.

### Chrome extension

- **All tabs** lets the agent use every ordinary tab in that Chrome profile, except tabs you pause. **Selected tabs** limits it to the OpenClaw tab group. Incognito and internal Chrome pages are never included.
- `browser.extensionRelay.allowLegacyAuth` (default `true`) accepts older relay clients that send a reusable credential. Update every relay client, then set it to `false`.
- On Windows, pair the extension manually.

## Control API authentication

The browser control HTTP API listens on loopback only and accepts shared-secret auth only: the Gateway token as a bearer token, `x-openclaw-password`, or HTTP Basic with the Gateway password. Tailscale identity headers and `trusted-proxy` auth do not work here.

If no shared secret is configured when the API starts:

| `gateway.auth.mode` | What OpenClaw does                                                                                          |
| ------------------- | ----------------------------------------------------------------------------------------------------------- |
| `none`              | Generates a token and saves it as `gateway.auth.token`.                                                     |
| `trusted-proxy`     | Generates a password in memory only. External clients of this API need an explicit `gateway.auth.password`. |
| `password`          | Generates nothing. Set the password yourself.                                                               |

For a stable secret, set `gateway.auth.token` or `gateway.auth.password`, or the `OPENCLAW_GATEWAY_TOKEN` or `OPENCLAW_GATEWAY_PASSWORD` environment variable.

## Remote CDP credentials

- Use HTTPS or WSS endpoints and short-lived tokens where possible.
- Treat CDP URLs and tokens as secrets. Keep them in environment variables or a secrets manager, not in config files.
- Keep the Gateway and node hosts on a private network.

## Local preview access

An agent with unrestricted execution on the Gateway host can open `localhost`, `127.0.0.1`, and `::1` on any port in the managed local Chrome. This includes unrelated services on that machine. It applies only when `browser.ssrfPolicy` is not set, `tools.gatewayPolicy` permits `exec`, and Playwright is available.

Setting `browser.ssrfPolicy` to anything, even `{}`, turns this off. Restricted or sandboxed agents, remote browsers, and externally managed profiles never get it.

## Browser SSRF policy (strict by default)

By default, the browser cannot open private or internal addresses directly.

| Key                                                      | Default | Meaning                                                                                                                                                                                                                                                    |
| -------------------------------------------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `browser.ssrfPolicy.dangerouslyAllowPrivateNetwork`      | Unset   | `true` allows private addresses. `false` blocks them and also requires every redirect to be checked.                                                                                                                                                       |
| `browser.ssrfPolicy.allowedHostnames`                    | None    | Hosts to allow, including blocked names such as `localhost`. Wildcards such as `*.example.com` work.                                                                                                                                                       |
| `browser.ssrfPolicy.allowWildcardHostnamePrivateNetwork` | Unset   | `true` lets wildcard `allowedHostnames` entries reach private addresses. Unset, a wildcard entry alone does not grant private-network access. Loopback, link-local, and cloud-metadata destinations stay blocked, and `blockedHostnames` still wins first. |
| `browser.ssrfPolicy.blockedHostnames`                    | None    | Hosts to deny. These win over every allow rule. `*.example.com` does not cover `example.com`; add both.                                                                                                                                                    |

`tools.web.fetch.ssrfPolicy.blockedHostnames` does the same for web fetches. The retired `allowPrivateNetwork` key is invalid; rename it to `dangerouslyAllowPrivateNetwork`.

```json5
{
  browser: {
    ssrfPolicy: {
      dangerouslyAllowPrivateNetwork: false,
      allowedHostnames: ["*.example.com", "example.com", "localhost"],
    },
  },
}
```

With `dangerouslyAllowPrivateNetwork: false`, `existing-session` profiles and raw CDP connections refuse to open web pages, because OpenClaw cannot check their redirects there. Use the managed `openclaw` browser. See [Browser configuration](/tools/browser/configuration#configuration).

A blocked page shows `ERR_BLOCKED_BY_CLIENT`, or the tab stays where it was. If a page changes while OpenClaw checks it, take a new snapshot and retry.

<Warning>
This policy is not a firewall. It checks page navigation. It does not stop `fetch` and other background requests, Service Workers, the first request of a popup, or tabs OpenClaw has not used. With the default setting, `existing-session` and raw CDP check only the first and final URL, so a redirect can still reach a private address. For full enforcement, use network rules or a filtering proxy.
</Warning>
