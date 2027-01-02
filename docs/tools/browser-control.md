---
summary: "OpenClaw browser control API, snapshots and refs, batch actions, and waits"
read_when:
  - Scripting or debugging the agent browser via the local control API
  - Adding custom browser automation with snapshots and refs
title: "Browser control API"
---

This page covers the local control HTTP API and scripting patterns. For setup and
configuration, see [Browser](/tools/browser). For every subcommand, see the
[CLI reference](/cli/browser).

## Control API (optional)

The Gateway can expose a loopback HTTP API for local integrations. It is off by
default: set `OPENCLAW_EAGER_BROWSER_CONTROL_SERVER=1` in the gateway service
environment and restart the gateway. The CLI and agent tools work without it.

- Status/start/stop: `GET /`, `GET /doctor`, `POST /start`, `POST /stop`, `POST /reset-profile`
- Profiles: `GET /profiles`, `POST /profiles/create`, `DELETE /profiles/:name`
- Tabs: `GET /tabs`, `POST /tabs/open`, `POST /tabs/focus`, `DELETE /tabs/:targetId`, `POST /tabs/action`
- Snapshot/screenshot/stream: `GET /snapshot`, `POST /screenshot`, `POST /screencast`
- Actions: `POST /navigate`, `POST /act`, `POST /operator/input`
- Hooks: `POST /hooks/file-chooser`, `POST /hooks/dialog`
- Downloads: `POST /download`, `POST /wait/download`
- Permissions: `POST /permissions/grant`
- Debugging: `GET /console`, `GET /errors`, `GET /requests`, `GET /dialogs`, `POST /pdf`, `POST /trace/start`, `POST /trace/stop`, `POST /highlight`
- Network: `POST /response/body`
- State: `GET /cookies`, `POST /cookies/set`, `POST /cookies/clear`, `GET /storage/:kind`, `POST /storage/:kind/set`, `POST /storage/:kind/clear`
- Settings: `POST /set/offline`, `POST /set/headers`, `POST /set/credentials`, `POST /set/geolocation`, `POST /set/media`, `POST /set/timezone`, `POST /set/locale`, `POST /set/device`

Request rules:

- **Profile:** all endpoints accept `?profile=<name>`.
- **Headless:** `POST /start?headless=true` requests one headless launch for local
  managed profiles without changing config. Attach-only, remote CDP, and
  existing-session profiles reject it.
- **Tab IDs:** `targetId` accepts `suggestedTargetId` from `GET /tabs` or
  `POST /tabs/open` (preferred), labels, and `tabId` handles such as `t1`. Raw CDP
  target ids and unique prefixes work but can change. Handles belong to one browser
  host or node and profile.
- **Extension tabs:** profiles with `driver: "extension"` can also return
  `webExtensionTabId`, the numeric Chrome WebExtensions tab ID. Use it only for
  WebExtensions APIs; it can change after a reconnect.
- **Batched tab actions:** `POST /tabs/action` accepts
  `{"action":"new"|"label"|"select"|"close"|"list", ...}`. Prefer the
  single-purpose routes.

**Authentication:** if shared-secret gateway auth is configured, send
`Authorization: Bearer <gateway token>`, `x-openclaw-password: <gateway password>`, or
HTTP Basic auth with that password. The API does **not** accept trusted-proxy or
Tailscale Serve identity headers. With `gateway.auth.mode` set to `none` or
`trusted-proxy`, these routes do not inherit those modes, so keep them loopback-only.

**Routing:** the `browser.request` Gateway method accepts `target: "host"`, or
`target: "node"` with `node: "<node-id>"`, and the profile in `query.profile`. An
explicit route does not fall back to another host. Omit it for automatic routing.

**Blocked URLs:** when a tab's URL fails validation, the listing returns `url: ""` and
`urlUnavailableReason`: `navigation_blocked` (navigation rules rejected it) or
`navigation_check_failed` (it could not be validated, for example because DNS failed;
refresh to check again). Navigation-policy errors
carry `reason: "navigation_blocked"`. You can always close such a tab, also with
`targetIdMode=raw`.

### Unpartitioned cookies

Clients that cannot represent partitioned cookies can request
`GET /cookies?partition=unpartitioned`, also through `browser.request` and the public
`openclaw/plugin-sdk/gateway-runtime` client:

```json
{
  "method": "GET",
  "path": "/cookies",
  "query": {
    "profile": "openclaw",
    "targetId": "<selected-target-id>",
    "partition": "unpartitioned"
  }
}
```

Check for `cookiePartition: "unpartitioned"` in the response before you use the rows,
because older hosts may ignore the query. Rows with any partition metadata are
excluded. The request fails if the browser does not support this read. Other
`partition` values are rejected.

### Operator input

`POST /operator/input` delivers human input from the Control UI browser panel. The body
has an optional `targetId` and `inputs`, an ordered list of up to 100 entries:
`{"kind":"press","key":...}`, `{"kind":"insertText","text":...}`, or
`{"kind":"clickCoords","x":...,"y":...}`. Agent tools use `POST /act`.

Other Gateway clients can send left-button gestures through the same endpoint.

- `mouseDown`, `mouseMove`, and `mouseUp` each take finite, non-negative
  `x` and `y` coordinates in viewport CSS pixels, just like `clickCoords`.
  Send a down, any moves, and an up to drag with the left button. A gesture
  may span requests from the same connection and tab. Send those requests in
  order. The button is released after five seconds without a pointer update,
  or when that connection disconnects: to keep a still press held longer (a
  press-and-hold check), repeat `mouseMove` at the same point. Use
  `clickCoords` for clicks. A release without a held button has no effect.
- A held button belongs to the Gateway connection that pressed it. While it is
  held, `mouseDown`, `mouseMove`, `mouseUp`, and `clickCoords` from any other
  caller fail with HTTP `409` (through `browser.request`, an `INVALID_REQUEST`
  error); keys and text still go through.
- `mouseDown`, `mouseMove`, and `mouseUp` need the caller's own Gateway
  connection to the browser host. Requests proxied to a browser node, sent
  through a session browser, or made in-process by a plugin fail with code
  `ACT_INVALID_REQUEST` (HTTP `400`; through `browser.request`, an
  `INVALID_REQUEST` error with that code in its details). Use `clickCoords`
  there.

A main-frame navigation stops the remaining inputs. The response contains `sent`
(inputs delivered) and `navigated: true` when later inputs were withheld.
Existing-session profiles answer `501` with code `OPERATOR_INPUT_UNSUPPORTED`.

### Screencast stream

`POST /screencast` returns a single-use token for a live view of a tab.

| Body field              | Default      | Range       |
| ----------------------- | ------------ | ----------- |
| `targetId`              | selected tab | —           |
| `maxWidth`, `maxHeight` | 1280         | 320 to 2000 |
| `quality` (JPEG)        | 70           | 30 to 90    |

The response contains `token`, `wsPath`, `expiresAtMs`, `targetId`, and `url`. Resolve
`wsPath` against the Gateway URL and open a WebSocket at
`/browser/screencast?token=<token>`. The token expires after 60 seconds and works once;
other use returns HTTP 401. Tokens minted through a Gateway connection are revoked, and
their viewers closed, when that connection ends. Viewers send no messages, and slow
viewers skip frames.

Text messages are JSON with `type` `ready` (`targetId`, `url`, `title`), `meta` (updated
`url` and `title`), or `error`. Binary messages contain:

1. A four-byte unsigned big-endian JSON header length.
2. That many bytes of UTF-8 JSON: `{ "url", "cssWidth", "cssHeight", "scrollX", "scrollY", "ts" }`.
3. The JPEG bytes.

`cssWidth` and `cssHeight` are the layout viewport in CSS pixels. `ts` is the CDP frame
timestamp.

| Close code | Meaning                                                          |
| ---------- | ---------------------------------------------------------------- |
| 4001       | Token invalid or expired (normally HTTP 401 before upgrade)      |
| 4003       | `navigation_blocked`                                             |
| 4004       | `target_closed`, including a profile lifecycle change            |
| 4005       | Unsupported streaming                                            |
| 4006       | `authority_revoked`: the Gateway connection ended or was revoked |
| 1012       | Gateway shutting down                                            |

Existing-session profiles and missing Playwright return HTTP 501 with
`code: "SCREENCAST_UNSUPPORTED"` and `reason: "existing-session"` or `"playwright"`.
Node-routed requests fail with `INVALID_REQUEST` and details
`{ "code": "SCREENCAST_UNSUPPORTED", "reason": "node" }`. Use `POST /screenshot` in
those cases.

### `/act` error contract

`POST /act` returns `{ "error": "<message>", "code": "ACT_*" }` for validation, policy,
and interaction failures. Other runtime failures may omit `code`.

| Code                               | HTTP | Meaning                                                                                           |
| ---------------------------------- | ---- | ------------------------------------------------------------------------------------------------- |
| `ACT_KIND_REQUIRED`                | 400  | `kind` is missing or unrecognized.                                                                |
| `ACT_INVALID_REQUEST`              | 400  | The payload failed validation.                                                                    |
| `ACT_SELECTOR_UNSUPPORTED`         | 400  | `selector` was used with an unsupported action kind.                                              |
| `ACT_EVALUATE_DISABLED`            | 403  | Config disables `evaluate` (or `wait --fn`).                                                      |
| `ACT_TARGET_ID_MISMATCH`           | 403  | A top-level or batched `targetId` conflicts with the request target.                              |
| `ACT_OPERATION_FAILED`             | 500  | The element could not perform the action: a noneditable input, covered control, or ambiguous ref. |
| `ACT_EXISTING_SESSION_UNSUPPORTED` | 501  | Existing-session profiles do not support the action.                                              |

### Playwright requirement

| Needs Playwright (otherwise HTTP 501)          | Works without Playwright                                                                                                                |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `navigate` and `act`                           | ARIA snapshots                                                                                                                          |
| AI snapshots                                   | Role-style snapshots (`--interactive`, `--compact`, `--depth`, `--efficient`) when a per-tab CDP WebSocket is available, for inspection |
| CSS-selector element screenshots (`--element`) | Page screenshots for the managed `openclaw` browser (with that WebSocket) and for `existing-session` profiles                           |
| PDF export                                     | `existing-session` ref screenshots (`--ref`) from snapshot output                                                                       |

Element screenshots reject `--full-page` with
`fullPage is not supported for element screenshots`.

If you see `Playwright is not available in this gateway build`, reinstall or update
OpenClaw, then restart the gateway. For Docker, also install Chromium as shown below.

#### Docker Playwright install

Do not use `npx playwright` in Docker (npm override conflicts). Build Chromium into the
image; installing it in a one-off container is not durable:

```bash
OPENCLAW_INSTALL_BROWSER=1 ./scripts/docker/setup.sh
```

To keep browser downloads and caches, persist `/home/node` with `OPENCLAW_HOME_VOLUME` or
a bind mount. See [Docker](/install/docker).

## Snapshots and refs

| Style                                           | Command                                      | Example action                   |
| ----------------------------------------------- | -------------------------------------------- | -------------------------------- |
| AI (default with Playwright), refs like `f1e12` | `openclaw browser snapshot` or `--format ai` | `openclaw browser click f1e12`   |
| Role, refs like `e12`                           | `openclaw browser snapshot --interactive`    | `openclaw browser highlight e12` |
| ARIA tree, refs like `ax12`                     | `openclaw browser snapshot --format aria`    | `openclaw browser click ax12`    |

ARIA refs are actionable only when Playwright can bind them to the live page. Otherwise
use `--format ai` or `--interactive` to get action refs.

| Flag                                                  | Effect                                                                                                                                                                                                                                                      |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--efficient` (or `--mode efficient`)                 | Compact role snapshot. Set `browser.snapshotDefaults.mode: "efficient"` to make it the default (see [Gateway configuration](/gateway/config-browser-ui-desktop#browser)).                                                                                   |
| `--interactive`, `--compact`, `--depth`, `--selector` | Force a role snapshot. `--depth` does not count ignored nodes or unnamed generic wrappers.                                                                                                                                                                  |
| `--frame "<iframe>"`                                  | Scope a role snapshot, and its refs, to an iframe until the next role snapshot.                                                                                                                                                                             |
| `--labels`                                            | Add a screenshot with ref labels (prints `MEDIA:<path>`) and, with Playwright, an `annotations` array of bounding boxes. On `screenshot` it also works with `--full-page`, `--ref`, and `--element`. Existing-session profiles label page screenshots only. |
| `--urls`                                              | Append link destinations. Useful when link text is ambiguous.                                                                                                                                                                                               |

A `--selector` snapshot that matches nothing returns an empty snapshot at once. Use
`openclaw browser wait "<selector>"` first when the element appears later.

Ref behavior:

- `eN` and `axN` refs never move to a different element until the Gateway, or the node host
  running the browser, restarts. An element usually keeps its ref in later snapshots of the
  same style, but gets a new one if its role or name changes. Snapshots with `--frame` assign
  new refs each time. Always use the refs from the latest snapshot.
- Refs are **not stable across navigations**. If an action fails, run `snapshot` again
  and use a fresh ref. `eN` and `axN` refs missing from the latest snapshot fail immediately
  with `Unknown ref`.
- Use the returned ref rather than building a locator from the displayed name. A missing
  name can mean an empty name or one above 900 UTF-16 units.
- A batch stops after a main-frame navigation, a reload, or when the page closes. Its
  `aborted` summary gives the action number and skipped count.
- `/act` returns the current raw `targetId` when it can identify a replacement tab. Keep
  using stable tab ids or labels.
- Repeated AI and role snapshots of the same document mark new ref lines with `[new]` and
  return `newElements`. Existing-session and `--format aria` snapshots do not.

## Browser batch CLI

`openclaw browser batch` runs an array of `/act` actions in one call:

```bash
openclaw browser batch --actions '<json>'
openclaw browser batch --actions-file plan.json
openclaw browser batch --actions-file -   # read JSON from stdin
```

Each entry in `actions[]` is a `BrowserActRequest` with one of these kinds: `click`,
`clickCoords`, `type`, `press`, `hover`, `scrollIntoView`, `drag`, `select`, `fill`,
`resize`, `wait`, `evaluate`, `close`, `batch`. `open`, `navigate`, and `snapshot` are not
allowed. Existing-session profiles, including `profile="user"`, do not support `batch`.

- **Errors:** the batch stops on the first error. `--continue` sets `stopOnError=false`.
  Any failed entry makes the CLI exit nonzero.
- **Result:** `{ "results": [{ "ok": true }, { "ok": false, "error": "<message>" }, ...] }`,
  in order. Use `--json` for the full response. A nested batch takes one result and applies
  its own `stopOnError`.
- **Target:** `--target-id` scopes the batch to one tab. A nested `targetId` for another tab
  is rejected with `ACT_TARGET_ID_MISMATCH` before any action runs.
- **Size:** `--actions-file` and stdin input are capped at 1,000,000 bytes.
- **Refs:** take a `snapshot` before the batch. If an action navigates or changes the DOM,
  earlier refs can stop working, so split the plan and take a new snapshot.

## Wait power-ups

| Wait for         | Command                                            |
| ---------------- | -------------------------------------------------- |
| URL              | `openclaw browser wait --url "**/dash"`            |
| Load state       | `openclaw browser wait --load networkidle`         |
| JS predicate     | `openclaw browser wait --fn "window.ready===true"` |
| Visible selector | `openclaw browser wait "#main"`                    |

`existing-session` profiles, including the default `user` profile, reject `networkidle`.
Use `--url`, `--text`, a selector, or `--fn` there.

URL patterns: `*` matches within one path segment and `**` matches across `/`. A pattern
with `*` must match the whole URL, including any query string.

| Pattern                                            | Managed and raw CDP profiles | Existing-session profiles and `responsebody` |
| -------------------------------------------------- | ---------------------------- | -------------------------------------------- |
| `/**/`                                             | Also matches zero segments   | Needs both slashes                           |
| `{a,b}` and `\`                                    | Alternatives and escape      | Plain characters                             |
| No glob syntax, such as `https://example.com/dash` | Must equal the whole URL     | Matches any URL that contains it             |
| `*` alone                                          | Normal rule                  | Matches any URL                              |

You can combine waits:

```bash
openclaw browser wait "#main" \
  --url "**/dash" \
  --load networkidle \
  --fn "window.ready===true" \
  --timeout-ms 15000
```

## Security and privacy

- The openclaw browser profile may contain logged-in sessions. Treat it as sensitive.
- `browser act kind=evaluate`, `openclaw browser evaluate`, and `wait --fn` run arbitrary
  JavaScript in the page. Prompt injection can steer this. Set
  `browser.evaluateEnabled=false` if you do not need it.
- Keep the Gateway/node host private (loopback or tailnet-only), and tunnel and protect
  remote CDP endpoints. See [Browser security](/gateway/security/browser-control).

## Related

- [Browser](/tools/browser) - overview, configuration, profiles, security
- [`openclaw browser` CLI](/cli/browser) - every subcommand and flag
- [Browser troubleshooting](/tools/browser/troubleshooting)
