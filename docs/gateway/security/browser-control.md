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

Enabling browser control gives the model a real browser. If that profile already has logged-in sessions, the model can access those accounts and data - treat browser profiles as sensitive state.

- Prefer a dedicated profile for the agent (the default `openclaw` profile); avoid your personal daily-driver profile.
- Keep host browser control disabled for sandboxed agents unless you trust them.
- Treat browser downloads as untrusted input; prefer an isolated downloads directory.
- Disable browser sync/password managers in the agent profile if possible.
- Snapshots replace password, one-time-code, and card number/security code field values with `[redacted]` across managed and Chrome MCP existing-session profiles. They also mask labels and descriptions that repeat a captured value, including coincidental matches across frames. The optional Links list also hides matching display text from masked links. Another link with the same display text can be masked too. Link destinations remain visible. A scoped snapshot can still show a copy from a field outside the selection.
- If Chrome MCP cannot identify an empty text box or a field showing password bullets, the snapshot stops. An empty text box could be a password input. Retry while the password is hidden so OpenClaw can mark the input before you reveal it. When the input is known but only bullets are available, OpenClaw hides names and descriptions across the capture. You can still use element refs.
- If a field lookup fails, OpenClaw treats the value reported by the browser as sensitive. This can also hide an unrelated label that repeats the value.
- On large forms, a snapshot can reach its comparison limit. OpenClaw hides any labels and descriptions it could not finish checking, including names in element refs. You can still act on the refs. Each snapshot starts with a fresh limit.
- Snapshots mark observed password inputs with an empty `data-openclaw-password` attribute so they stay masked if revealed. The page can block, see, remove, or copy the marker. A clone with the marker is masked too. A revealed password can still be readable if the page prevents marking, reveals it before inspection, or replaces the input without the marker. Masking reduces accidental exposure. Keep using a dedicated profile.
- For remote gateways, "browser control" is equivalent to "operator access" to whatever that profile can reach.
- Keep Gateway and node hosts tailnet-only; avoid exposing browser control ports to LAN or public internet.
- Disable browser proxy routing when not needed (`gateway.nodes.browser.mode="off"`).
- Chrome MCP existing-session mode is not "safer" - it can act as you in whatever that host Chrome profile can reach.
- Browser Relay Authentication v2 never sends the persistent extension relay
  key. The extension and external CDP clients verify a signed server challenge
  before returning a short-lived, one-time, connection-bound HMAC proof. Proofs
  bind the protocol version, role, transport, method, resource, flow, profile,
  and relay instance; replay on the same or another socket fails.
- `browser.extensionRelay.allowLegacyAuth` defaults to `true` for one migration
  window. This temporarily accepts old Bearer, Basic, and token-subprotocol
  relay clients. Update every relay client, then set it to `false`. V2 clients
  never downgrade after a failed proof or unsupported response.
- Chrome extension pairing stores its access mode in extension-owned Chrome
  storage, not Gateway config. **All tabs** exposes every eligible ordinary tab
  in that Chrome profile except session-paused tabs; **Selected tabs** uses the
  OpenClaw tab group as its ACL. Existing pairings migrate to **Selected tabs**,
  while new personal-browser pairings recommend **All tabs**. Incognito and
  internal Chrome pages remain excluded in either mode.
- Automatic Chrome extension setup uses an origin-locked native messaging
  manifest discovered from an exact unpacked extension path in Chrome profile
  metadata. The one-shot host accepts only a versioned request with a fresh
  nonce, caps input at 4 KiB, validates the Chrome-supplied origin, and returns
  only a locally owned pairing. It never transfers a remote Gateway key.
- Native-host manifests, launchers, and status output contain no pairing key.
  OpenClaw refuses symlinks, unsafe ownership/modes, wildcard origins, and
  foreign registrations using the same host name. Windows uses the manual
  pairing fallback until an executable native-host path is supported.
- Run a **node host** on the browser machine and let the Gateway proxy browser actions when the Gateway is remote from the browser (see [Remote and hosted browsers](/tools/browser/remote)); treat node pairing like admin access, keep Gateway and node host on the same tailnet, and avoid exposing relay/control ports over LAN, public internet, or Tailscale Funnel.

## Control API authentication

Browser control is loopback-only; access flows through the Gateway's auth or node pairing.

- The standalone loopback browser HTTP API uses **shared-secret auth only**:
  gateway token bearer auth, `x-openclaw-password`, or HTTP Basic auth with the
  configured gateway password.
- Tailscale Serve identity headers and `gateway.auth.mode: "trusted-proxy"` do
  **not** authenticate this API.
- If an HTTP listener (the standalone browser server or a sandbox browser bridge)
  starts and no shared-secret auth is configured, OpenClaw generates a
  browser-control credential for it:
  - When `gateway.auth.mode` is `none`, it generates a token and persists it as
    `gateway.auth.token`.
  - When `gateway.auth.mode` is `trusted-proxy`, it generates a password that
    stays in the Gateway process and is never written to config. Under
    trusted-proxy auth, `gateway.auth.password` is also a local Gateway login,
    and changing it restarts the Gateway. Out-of-process clients of the
    standalone API therefore need an explicit `gateway.auth.password`.
  - Auto-generation is skipped when an explicit string credential is already
    configured for that mode, or when `gateway.auth.mode` is `password`.
- The Gateway's in-process browser service has no HTTP listener. Starting it on
  first browser use never generates a credential or writes config.
- Configure `gateway.auth.token`, `gateway.auth.password`, `OPENCLAW_GATEWAY_TOKEN`, or
  `OPENCLAW_GATEWAY_PASSWORD` explicitly if you want a stable secret you control.

## Remote CDP credentials

- Prefer encrypted endpoints (HTTPS or WSS) and short-lived tokens where possible.
- Treat remote CDP URLs and tokens as secrets; prefer env vars or a secrets manager over long-lived tokens in config files.
- Keep the Gateway and any node hosts on a private network (Tailscale); avoid public exposure.

## Local preview access

When `browser.ssrfPolicy` is absent, agents with unrestricted execution on the
Gateway host can navigate to `localhost`, `127.0.0.1`, and `::1` on any port in
OpenClaw's own live, managed local Chrome. This includes unrelated services bound
to loopback, consistent with that agent's existing host execution access.
For Gateway-managed execution, `tools.gatewayPolicy` must also permit `exec`;
independently authorized native harness execution keeps its own authority.

Any explicit `browser.ssrfPolicy`, including `{}`, disables this automatic
exception. Restricted or sandboxed agents, remote browser targets, externally
managed profiles, and browsers reached through a tunnel do not qualify. A live
OpenClaw-owned process is required; a loopback CDP address alone is insufficient.
Playwright is also required.

The exception lasts for one tool invocation. OpenClaw checks its authority again
before navigation and before each intercepted redirect hop, including
out-of-process iframe documents. It does not widen stored policy or grant private
network access to other tools. After the invocation ends, a loopback page it opened stays
open and can reload itself or follow links within its own origin, but a document
it requests from another loopback origin (a different port, for example) is
stopped. A runtime config reload ends the current grant; the next assistant turn
prepares it again.

## Browser SSRF policy (strict by default)

Direct navigation to private/internal destinations stays blocked unless you explicitly opt in or configure a destination exception.

- Default: `browser.ssrfPolicy.dangerouslyAllowPrivateNetwork` unset, so direct navigation to private/internal/special-use destinations stays blocked. The retired `allowPrivateNetwork` key is invalid; rename it to `dangerouslyAllowPrivateNetwork`.
- Existing-session reads and guarded actions check the current page after waiting for other Chrome MCP operations. If a page changes during the check or capture, OpenClaw rejects the affected result. Take a new snapshot and try again.
- CDP and Playwright document reads check the committed main document that produces the result. A screenshot waiting for an element may follow an allowed navigation. OpenClaw rejects a denied or unidentified main document before returning or saving its content. Response-body reads use the producing document's recorded origins, including observed redirects. Navigating the tab afterward does not change those origins. These checks cannot undo browser requests already sent.
- **Default-mode redirect limitation:** Chrome MCP (`existing-session`) and raw CDP fallback check the requested and final URLs, without inspecting intermediate redirects. A permitted public URL can redirect to a private destination before the final-URL check rejects the result. That rejection cannot undo a request already sent.
- Explicit strict mode: set `browser.ssrfPolicy.dangerouslyAllowPrivateNetwork: false` to require redirect-hop inspection. Chrome MCP refuses `http(s)` navigation and tab opens before dispatch because it cannot provide that inspection; raw CDP fallback likewise refuses network tab creation. Use the managed browser with driver `openclaw` for strict navigation. See [Browser configuration](/tools/browser/configuration#configuration) for the additional strict-mode URL requirements.
- Opt-in: set `dangerouslyAllowPrivateNetwork: true` to allow those destinations.
- `browser.ssrfPolicy.blockedHostnames` denies exact hosts and wildcard subdomains before DNS and any allow rule, including private-network exceptions. `*.example.com` does not block the apex `example.com`; add both to block the entire domain. An empty or absent list adds no denials. `tools.web.fetch.ssrfPolicy.blockedHostnames` provides the same policy for guarded fetches, including redirects.
- In strict mode, use wildcard-aware `allowedHostnames` entries for patterns like `*.example.com` and exact host exceptions, including otherwise-blocked names like `localhost`. A wildcard entry alone does not grant private-network access: set `browser.ssrfPolicy.allowWildcardHostnamePrivateNetwork: true` as an explicit opt-in before wildcard matches may resolve to private addresses. Loopback, link-local, and cloud-metadata destinations stay blocked, and `blockedHostnames` still wins first.
- Retained console messages, page errors, network requests, and dialog details follow the navigation policy of the documents that produced them. Moving a tab to an allowed page does not make a denied document's history readable. History from allowed documents remains available.
- Direct navigation requests are preflight checked. During the action and bounded post-action grace, guarded Playwright interactions (click, coordinate click, hover, drag, scroll, select, press, type, form fill, and evaluate) intercept policy-denied top-level and subframe document loads before HTTP request bytes, then best-effort re-check the final `http(s)` URL. Document interception stays on a tab after the first guarded navigation or interaction, so a document the page requests between actions is checked against the configured policy and stopped when denied. Documents from the origin the tab or frame is already on stay allowed, so a page can reload itself and follow its own links. A denied navigation that a page script requested is cancelled and the tab keeps its page; one the page did not request (address bar, reload or back) shows the browser's blocked page (`ERR_BLOCKED_BY_CLIENT`). Either way the request does not leave the browser. This lasts while the Gateway's connection to that browser is up; after a reconnect, a tab is covered again from its next guarded navigation or interaction.
- Before each fresh managed Chrome launch, OpenClaw best-effort disables network prediction, suppressing Chromium's observed speculative preconnect for those denied loads. This is defense in depth, not a policy boundary: a browser reused across a control-service restart and other browser backends may not share the hardening. Page routing remains request-level interception, not a network firewall: a popup's first request, Service Worker traffic, `fetch`/XHR and other subresource requests, and documents in tabs OpenClaw has not navigated or acted on can bypass it. On browsers OpenClaw did not launch with that preference (attach-only, extension relay and existing-session profiles), a speculation-rules prefetch of a denied URL that is same-site with the current page reaches the denied server, and a later navigation to it commits the denied document from the prefetch cache without any intercepted request. Final-URL checks remain detection/quarantine defense; complete prevention requires owner-side egress isolation or a policy-enforcing proxy.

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
