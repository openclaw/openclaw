---
summary: "Show HTML widgets on supported chat surfaces or pin native data reports to dashboards"
title: "Show widget"
sidebarTitle: "Show widget"
read_when:
  - You want an agent to render an interactive result in web chat, a native app, or Discord
  - You want to pin a report with metrics, tables, charts, or links to a dashboard
  - You want widget buttons to send follow-up prompts into the chat
  - You want to theme widgets with the shared design tokens
  - You need the show_widget input, security, or retention contract
---

`show_widget` is a core tool that shows a self-contained HTML widget on the user's current surface. OpenClaw renders it inline in the Control UI and in iOS, Android, macOS, and Linux Quick Chat transcripts. The Linux dashboard uses the browser Control UI. In a Discord session with [Activities](/channels/discord-activities) enabled, the Discord plugin posts an **Open widget** button that launches it as an Activity.

For a pinned data report, provide a structured `report` with `pin: true`. Reports render directly in the Control UI dashboard using its native typography and layout, without a document frame. Use HTML for arbitrary interactive content or an inline preview. See [Native dashboard reports](#native-dashboard-reports).

The bundled `visualize` skill teaches both inline code explanations (architecture,
execution traces, performance comparisons, and UI mockups) and persistent
dashboard content. The `control-ui` skill owns session and board organization.
Keep one-off visuals inline; pin for an explicit dashboard request or multiple
non-code visualizations that belong together.

## How widgets work

For HTML widgets, OpenClaw parses every inline JavaScript `<script>` (classic and module; scripts with `src` or a non-JavaScript `type` are skipped) and wraps the code in a standard HTML document. A syntax error rejects the call with the line and column of the first error, so a broken script is never hosted.

The Control UI renders the document in a sandboxed, dedicated-origin iframe. Conversation readers, including guests, can view saved inline widgets, and [public conversation links](/web/urls#public-session-transcripts) show them read-only without prompts or host APIs. iOS, Android, macOS, and Linux Quick Chat use isolated web views. Full chat clients restore widgets after history reload; Quick Chat keeps the widget for its active reply.

In the Control UI, an inline HTML or SVG widget starts drawing while the model is still writing it, when the agent runtime streams tool arguments. The preview cannot run scripts, respond to controls, follow links, or load network resources. The saved widget replaces it on success; on cancel or validation failure the preview disappears. Previews are not restored on reload.

In a Discord session with Activities configured, the Discord presenter stores the document and posts an **Open widget** button in the current channel. The model still makes one `show_widget` call.

In Control UI sessions, set `pin: true` or use **Pin to dashboard** on a transcript widget to place it on the session dashboard. The dashboard copy gets its own identity and capability grants; the inline preview never inherits them.

The wrapper document adds host bridges for the widget:

- **Size:** reports content height; the chat fits the iframe between 48 and 8000 pixels.
- **Host APIs:** the global `sendPrompt(text)` helper plus `openclaw.prompt`, `openclaw.state`, `openclaw.data`, and `openclaw.cron`. See [Interactive widgets](#interactive-widgets) and [Dashboard capabilities](#dashboard-capabilities).
- **Errors:** uncaught exceptions and unhandled rejections (at most three per document load, messages capped at 500 UTF-16 units) show a notice in the Control UI. For widgets rendered within ten minutes of their message, one report per document is sent to the agent as a session wake event (shared limit: 10 reports per key per 60 seconds), so it can reply with corrected code. If a run is active, the event waits for the next available turn. Forwarding requires `operator.write`; session write scopes alone are not enough. The wake turn cannot render inline widgets, so inline `show_widget` calls there are refused with guidance to retry from the open Control UI. Native apps do not report runtime errors.
- **Theme:** applies the Control UI design tokens as CSS variables on load and on every theme change.
- **Snapshot:** renders the widget as a PNG for export.
- **Scrollbars:** hides embedded scrollbar chrome inline while keeping scrolling.

Widget scripts cannot reach the Control UI or Gateway directly. The document runs in an opaque origin with a restrictive Content Security Policy.

OpenClaw exposes `show_widget` only when the originating Gateway client declares the `inline-widgets` capability, or exactly one current-channel presenter (such as Discord with Activities configured) matches the run. The Control UI and supported native apps declare the capability automatically. Linux Quick Chat stays text-only for Gateway connections that require a custom TLS leaf pin. Other channel runs do not receive the tool.

An agent-turn automation bound to a persistent session with an explicit scheduled tool policy may allow `show_widget` without an inline client. Every call there requires `pin: true`, writes to the bound session dashboard, and cannot set `presentation.target`. Detached cron-run sessions and scheduled jobs without an explicit tool cap cannot use the tool.

A session that keeps its recorded widget capability can create or update pinned widgets after a restart without reconnecting a browser. Inline previews still require a connected client with `inline-widgets`.

A `status: "pinned"` result means the widget is on the session dashboard. Open that dashboard tab, or use `dashboard` with `action: "focus_tab"` and the widget's `tabId`. Do not open widget hosting URLs in the Browser panel.

This works with embedded, Codex app-server, and CLI-backed model backends. Authenticated direct HTTP `tools/invoke` requests and MCP callers without `inline-widgets` cannot request inline rendering, but can use a presenter that matches their current-channel context.

## Design system

Every Canvas widget includes a classless base stylesheet and a small token set:

| Token                                                                                 | Purpose                               |
| ------------------------------------------------------------------------------------- | ------------------------------------- |
| `--surface`                                                                           | Page-level surface color              |
| `--card`                                                                              | Card, button, and code background     |
| `--elevated`                                                                          | Elevated form-control background      |
| `--text`                                                                              | Default body and control text         |
| `--text-strong`                                                                       | Headings and prominent values         |
| `--muted`                                                                             | Secondary text and subtle borders     |
| `--border`                                                                            | Standard separators and card borders  |
| `--border-strong`                                                                     | Strong control borders                |
| `--accent`                                                                            | Links and focus rings                 |
| `--accent-fill`                                                                       | Primary action fill                   |
| `--accent-fg`                                                                         | Text on a primary action              |
| `--ok`                                                                                | Success state                         |
| `--warn`                                                                              | Warning state                         |
| `--danger`                                                                            | Error or destructive state            |
| `--info`                                                                              | Informational state                   |
| `--radius`                                                                            | Shared control and card corner radius |
| `--font-body`                                                                         | Host body font stack                  |
| `--font-mono`                                                                         | Host monospace font stack             |
| `--accent-subtle`, `--ok-subtle`, `--warn-subtle`, `--danger-subtle`, `--info-subtle` | Derived translucent state backgrounds |

Bare headings, paragraphs, links, buttons, inputs, selects, textareas, tables, and code blocks receive base styles. Helper classes provide common patterns:

- `.card` for a bordered content surface
- `.badge`, plus `.ok`, `.warn`, `.danger`, or `.info`, for compact status labels
- `.metric` for a prominent numeric value
- `.muted` for secondary text
- `.row` for a wrapping horizontal layout
- `button.primary` for the primary action

In the Control UI, widgets follow the active theme (including custom themes) without reloading. Elsewhere, widgets use the built-in light or dark palette selected by `prefers-color-scheme`.

Author widgets with four rules:

1. Use the design variables for every color and background. Do not hardcode color values.
2. Keep the page background transparent so the widget belongs to its host surface.
3. Reserve `--accent-fill` for at most one primary action.
4. Fit the iframe width at every viewport. Avoid fixed page or card widths. Use fluid sizing and wrap or stack multi-column layouts when narrow. Use horizontal scrolling only when exact geometry must remain.

**Export:** In web chat, open the widget card menu to copy the rendered widget or download it as a PNG. The PNG exporter does not inline external stylesheets or fonts; check the export when using them.

## Libraries and fonts

Send an HTML/SVG fragment in `widget_code`, with optional `<style>`, `<link>`, and
`<script>` tags. OpenClaw supplies the document shell. The default widget policy
allows scripts, ES module imports, stylesheets, and fonts from:

- `https://cdnjs.cloudflare.com`
- `https://cdn.jsdelivr.net`
- `https://esm.sh`
- `https://unpkg.com`
- `https://fonts.googleapis.com`
- `https://fonts.gstatic.com`
- `https://fonts.bunny.net`

Use version-pinned libraries and load them before the code that uses them:

```html
<div id="chart">Loading chart…</div>
<script src="https://cdn.jsdelivr.net/npm/d3@7.9.0/dist/d3.min.js" crossorigin="anonymous"></script>
<script>
  const chart = document.getElementById("chart");
  if (typeof d3 === "undefined") {
    chart.textContent = "Chart library unavailable. Try again when the CDN is reachable.";
  } else {
    chart.textContent = "";
    d3.select(chart)
      .selectAll("p")
      .data([3, 5, 8])
      .join("p")
      .text((value) => `Value: ${value}`);
  }
</script>
```

Transitive imports, stylesheet URLs, font files, and redirects must also use
allowed origins. No library is preloaded. Strict embed mode disables scripts.

This allowlist does not enable `fetch`, WebSocket, arbitrary remote images,
nested frames, or `unsafe-eval`; fetching data needs a granted
`capabilities.netOrigins` entry. External code runs inside the widget with its
content and granted capabilities, so choose libraries accordingly. CDN requests
reveal the client's IP and requested asset to the CDN. Keep private data and
credentials out of asset URLs.

## Use the tool

The core tool requires `title` and one content input: `widget_code` for HTML or SVG, or `report` for a native dashboard report.

<ParamField path="title" type="string" required>
  Short widget title shown by the destination surface. HTML documents also use it as the document title. Discord accepts up to 80 characters.
</ParamField>

<ParamField path="widget_code" type="string">
  Required for HTML or SVG. Omit when providing `report`. For HTML, core parses every inline JavaScript `<script>` (classic and module), skipping scripts with `src` or a non-JavaScript `type`. The call is rejected with the line and column of the first syntax error, so a widget with a broken script is never hosted. For inline-widget clients, input beginning with `<svg` after trimming is rendered in SVG mode. HTML and SVG accept up to 10 MiB of UTF-8 data, including OpenClaw's wrapper in the final document. The Discord presenter accepts HTML source up to 48 KiB.
</ParamField>

<ParamField path="report" type="object">
  Structured native report with a `blocks` array. Requires `pin: true`. Omit `widget_code`, `kind`, and `capabilities`. Device presentation is unavailable. Maximum 8KB of UTF-8 JSON. See [Native dashboard reports](#native-dashboard-reports).
</ParamField>

Discord also accepts optional `button_label` text for the Activity launch button.

Optional dashboard placement fields:

- `kind`: `html` (the default). Applies to `widget_code`. Omit with `report`.
- `pin`: also place an HTML widget on the session dashboard. Required for reports and on the pinned-only scheduled surface.
- `name`: stable widget name. Defaults to a slug of `title`.
- `tab`: destination tab slug.
- `size`: one of `sm`, `md`, `lg`, `xl`, or `full`.
- `presentation.frame`: pinned dashboard frame: `card`, `full-bleed`, or `frameless`.
- `after`: sibling widget name after which to place the widget.
- `capabilities`: access requested by a pinned widget. `netOrigins` contains exact HTTPS origins. `tools` contains `prompt`, an allowlisted read binding, or an exact `cron.trigger:<jobId>` action. `queries` contains up to eight complete named GitHub Actions queries for live sharing with session readers.

Pinned results also report `capabilityState`: `none`, `pending`, `rejected`, or
`granted`. A saved widget is not necessarily authorized to read data. For
`pending`, ask the operator to review the dashboard permission card. For
`rejected`, review the requested access and session permission policy with the
operator before retrying. The inline preview does not inherit dashboard grants.

If current-channel presentation fails, the widget falls back inline when the originating client supports inline widgets; otherwise the tool fails. When `pin: true` succeeded first, the result is partial and names the saved dashboard widget.

## Native dashboard reports

Use a report for a pinned summary made of text, metrics, tables, simple charts, and links. Reports suit saved results from an authenticated service: session readers see the saved data without live query authority.

```json
{
  "title": "Weekly delivery report",
  "name": "weekly-delivery",
  "pin": true,
  "size": "lg",
  "report": {
    "blocks": [
      {
        "type": "metrics",
        "items": [{ "label": "Completed", "value": "24", "detail": "This week" }]
      },
      {
        "type": "table",
        "columns": ["Team", "Completed"],
        "rows": [
          ["Platform", "14"],
          ["Product", "10"]
        ]
      }
    ]
  }
}
```

The result names the pinned dashboard widget. Reports create no inline preview, device panel, or Discord Activity.

Each block has a required `type`:

| Type      | Fields and limits                                                                                                                                           |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `text`    | `text` (1–4,000 characters), optional `title`. Text is plain text.                                                                                          |
| `metrics` | `items`: 1–8 objects with `label`, string `value` (1–80 characters), and optional `detail`.                                                                 |
| `table`   | `columns`: 1–8 labels; `rows`: up to 40 arrays of string cells. Every row must match the column count; cells have at most 500 characters. Optional `title`. |
| `chart`   | `points`: 1–40 objects with `label` and finite numeric `value`; optional `style` (`bar`, the default, or `line`) and `title`.                               |
| `links`   | `items`: 1–20 objects with `label`, HTTP(S) `url`, and optional `detail`. Optional `title`.                                                                 |

A report contains 1–24 blocks and at most 8KB of encoded JSON. Titles have 1–120 characters, labels 1–160, details at most 240, and URLs at most 2,048. Chart values stay between `-Number.MAX_SAFE_INTEGER` and `Number.MAX_SAFE_INTEGER`. Unknown fields are rejected. Reports accept no HTML, CSS, scripts, media, executable actions, network reads, or Gateway RPCs. Links are ordinary navigation.

Reuse the same `name` and `pin: true` with a new `report` object to replace a report's data. The `dashboard` tool can also create or update it with `action: "widget_put"`, `pluginKind: "session:report"`, and `props: report`. To convert an existing HTML widget, first remove it with `dashboard` action `widget_remove`, then create the report. A same-name update cannot change the widget's content owner.

## Show on a device

When a widget presenter plugin is active, `presentation.target` also offers `node_panel`. OpenClaw creates the same hosted widget document, selects a connected widget-panel-capable Mac, and opens its native panel at that document. The tool result names the selected Mac.

If no eligible Mac is connected or the node command fails, the widget still appears inline in chat and the result explains how to recover. Pair a Mac running OpenClaw or open the macOS app, then retry. Widgets shown in a native panel are render-only. Widget actions are disabled there.

## Audio and video

HTML widgets can play direct HTTPS audio and video URLs, embedded `data:` clips,
and generated `blob:` media in `<audio>` or `<video>` elements, in inline
previews, pinned dashboards, and native panels. Include playback controls so the
user can start playback when the browser blocks autoplay.

```html
<video controls playsinline preload="auto" src="https://example.com/video.mp4"></video>
```

The authoring default `preload="auto"` loads a first frame without autoplaying,
which can download media before the user presses Play. Use `metadata` or `none`
to save bandwidth. For a cover image, set `poster` to an embedded `data:` image;
HTTPS poster images are blocked.

YouTube page URLs are not video files, and YouTube iframes are blocked inside
widgets. In the Control UI and on iOS, use a
[YouTube card](/web/control-ui/chat#youtube-videos) instead:

```text
[embed url="https://www.youtube.com/watch?v=VIDEO_ID" title="Trailer" /]
```

Put this shortcode in the assistant reply, not in `widget_code`. It needs no
`show_widget` call. On other surfaces, use a regular YouTube link.

Media URLs must use HTTPS, including across redirects. Script-driven streaming
that fetches media segments needs a pinned widget with a granted
`capabilities.netOrigins` entry. Media hosts see the client's request; keep
private data and credentials out of media URLs.

Embedded media counts toward the 10 MiB document limit, including base64
overhead. For larger clips, use an HTTPS URL or a normal media attachment.

## Comment on a widget element

Hover an inline widget and select **Annotate widget** beside Pin and More.
Hover a live element to see its outline, then select it to open the same
**Add to chat** comment input used for selected chat text. Press Enter to
add the comment to your existing draft without sending it or activating the
widget element. On touch devices, tap the pen and then the element.

Strict embeds do not support element comments.

## Interactive widgets

In the Control UI, widget scripts can drive the conversation. The wrapper document defines a global `sendPrompt(text)` function. Calling it submits `text` to the chat as if the user had typed and sent the message. Wire it to buttons or other controls to build interactive flows such as pickers, quizzes, or drill-down dashboards. Native apps render interactive widget code but do not expose this chat prompt bridge.

```html
<button onclick="sendPrompt('Show the failing tests in detail')">Failing tests</button>
```

Every prompt is validated on both sides of the frame boundary:

- `sendPrompt` requires [transient user activation](https://developer.mozilla.org/en-US/docs/Web/Security/User_activation): it works only shortly after the user clicks or presses a key in the widget, so calling it on load does nothing. Browsers that do not expose user activation reject prompts.
- Only the original widget document can send prompts; navigating the frame away ends that ability.
- The widget frame must be visible in the transcript and hold focus.
- The text must be non-empty after trimming and at most 4,000 characters.
- Prompts starting with `/` are rejected, so widget code cannot trigger chat commands such as `/approve` or `/stop`.
- Each widget document may send at most 10 prompts per rolling minute. Excess prompts are dropped silently.

Accepted prompts appear as regular user messages and start a normal agent turn in the widget's session. The widget cannot read the agent's reply.

## Dashboard capabilities

Pinned HTML widgets expose one ticket-bound host API. An explicit [session permission mode](/gateway/permission-modes) determines how declared capabilities are approved: **Full access** grants them immediately. **Workspace** uses an AI reviewer and rejects anything it does not allow. **Guarded** shows an **Allow** / **Reject** card. **Read only** rejects them. Without an explicit session mode, the equivalent configured exec approval policy applies.

To inspect a widget's approved network origins, host tools, and named queries, hover over its
**Granted** badge or reach the badge with **Tab**. **Escape** dismisses the
capabilities tooltip; **Enter** reopens it without changing the grant.

- `openclaw.host.controlUiBaseUrl` is the Control UI origin plus base path. It is `null` before the dashboard host initializes and outside the dashboard, so read it in a click handler, not at script start.
- `openclaw.prompt.send(text)` requires transient user activation and posts a visible composer message. Declaring and receiving the `prompt` tool grant skips the extra per-click confirmation. Validation, focus checks, and rate limits still apply.
- `openclaw.state.emit(payload)` adds a session notice. Payloads are capped at 8 KiB, and identical client emissions within five seconds are coalesced.
- `openclaw.data.read(bindingId, params?)` resolves only at the Gateway. Core bindings are `sessions.list`, `usage.status`, `usage.cost`, `cron.list`, `cron.status`, `agents.list`, `health`, and the repository-scoped `github.actions.runs` binding below.
- `openclaw.data.query(queryName)` runs a declared and approved named GitHub Actions query. Session readers can use this API; they cannot supply query parameters or use the flexible `data.read` API with the same view ticket.
- `openclaw.action.run(actionId, params?)` invokes an operator-granted plugin dashboard action verb through its write-scoped Gateway method.
- `openclaw.cron.trigger(jobId)` runs an existing job now only when the exact `cron.trigger:<jobId>` capability was granted.

User-clicked `http` and `https` links open in a new tab (`noopener`, `noreferrer`) for a primary click on a `target="_blank"` link or a middle click on any link. A widget's own `preventDefault` still cancels the click. Script-initiated `window.open` does not work. The macOS app opens links in the default browser. A failed link request shows a notice in the widget.

Host APIs live under `window.openclaw`, so widgets can define their own `open` function.

Network access is separate from host tools. Put exact HTTPS origins in `capabilities.netOrigins`. Once the session policy grants them, only those origins enter the widget's `connect-src`. Wildcards, credentials, paths, query strings, and undeclared origins remain blocked. A literal port is allowed only when it is part of the declared origin.

The tool schema lists active plugin read bindings and action verbs, with action parameter schemas when provided. Disabled plugins are not listed.

### Read GitHub Actions runs

With a usable connected agent GitHub identity, declare a named query when live
refresh is required. For example, give `show_widget` this input, replacing
`owner/repo`:

```json
{
  "title": "Workflow runs",
  "name": "workflow-runs",
  "pin": true,
  "capabilities": {
    "queries": [
      {
        "name": "main-ci",
        "bindingId": "github.actions.runs",
        "params": {
          "repository": "owner/repo",
          "workflow": "ci.yml",
          "branch": "main",
          "status": null,
          "created": null,
          "perPage": 20,
          "excludePullRequests": true
        },
        "fields": ["display_title", "status", "conclusion"]
      }
    ]
  },
  "widget_code": "<pre id='runs'>Loading…</pre><script>openclaw.data.query('main-ci').then(data=>{document.getElementById('runs').textContent=data.workflow_runs.map(run=>run.display_title+': '+(run.conclusion||run.status)).join('\\n')}).catch(error=>{document.getElementById('runs').textContent=String(error)});</script>"
}
```

The read runs in the pinned dashboard after approval, not the inline preview.
No `netOrigins` declaration or token is needed. Repository names are
case-insensitive. All parameters are required; `null` means all workflows or
branches, or no status/date filter. Approval covers the complete stored query,
including returned fields, so changing any part of it requires renewed approval.
Session readers send only the query name and cannot override parameters.
Existing `github.actions.runs:owner/repo` tool grants do not approve named
queries, and network-origin grants authorize neither form. Pinning does not
query Actions or verify repository permission; those checks happen on read.

Direct browser fetches to `api.github.com` do not use the agent's login and share
GitHub's anonymous IP quota; use a named query instead. Check the effective
account in **Agent settings → Tools → GitHub account** (administrators: **Settings
→ Profile → GitHub accounts**).

**Approval shares the selected Actions fields with the widget and its session
audience, including future matching results and metadata from private
repositories accessible to the selected agent identity.** Readers do not need
their own GitHub access. The identity is the agent override, then the configured
System identity, then native GitHub authentication. An unavailable identity
blocks the request (and saving the widget) with reconnect guidance; it never
retries anonymously or uses another account.

For refreshable widgets, keep the last successful data and a separate error
element, and show a **Refresh** control.

The flexible `openclaw.data.read('github.actions.runs', params)` API requires
general Gateway read access and an exact `github.actions.runs:owner/repo` tool
grant. Session readers cannot use it. Parameters:

| Parameter             | Contract                                                                                                                                                                               |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `repository`          | Required `owner/repo`.                                                                                                                                                                 |
| `workflow`            | Optional positive numeric workflow ID or workflow filename, such as `ci.yml`. Omit to list repository runs.                                                                            |
| `perPage`             | Integer from 1 to 30; default 20. No pagination.                                                                                                                                       |
| `branch`              | Optional branch name, at most 255 characters.                                                                                                                                          |
| `status`              | Optional `completed`, `action_required`, `cancelled`, `failure`, `neutral`, `skipped`, `stale`, `success`, `timed_out`, `in_progress`, `queued`, `requested`, `waiting`, or `pending`. |
| `created`             | Optional ISO day (`2026-09-01`), comparison (`>=2026-09-01`), or inclusive day range (`2026-08-01..2026-09-01`).                                                                       |
| `excludePullRequests` | Boolean; default `true`. GitHub omits embedded pull-request objects, not pull-request-triggered runs.                                                                                  |

Other fields are rejected. The result keeps GitHub's `{ total_count, workflow_runs }`
shape. Each run contains only `id`, `name`, `display_title`, `head_branch`,
`status`, `conclusion`, `html_url`, `run_started_at`, `created_at`, `updated_at`,
`event`, `workflow_id`, and `run_attempt`. Named queries return only their
approved `fields` from this list (`total_count` is also selectable).

The upstream response is capped at 1 MiB and results at 30 runs. Successful reads are cached for about 30 seconds;
after that, a read returns the last result with `stale: true` while a refresh
runs in the background, so show a refreshing indicator when the flag is present.
A failed background refresh drops the cached result, so the next read retries
GitHub. Every delivery, including a cached result, rechecks session visibility,
the view ticket, widget revision, approved query, and grant revocation.
Rate limits, access denial, and upstream failures return guidance. Redirects are
refused; for a renamed repository, update both the read and the grant.

## Security and storage

Widget documents use restrictive Content Security Policies. Inline style and script and the listed public CDN scripts, stylesheets, and fonts are allowed; other external resource loads remain blocked. Inline transcript widgets cannot make API connections. A pinned dashboard widget can fetch only exact HTTPS origins that the agent declared and the session policy granted.

The widget iframe always omits `allow-same-origin`, even when the embed mode is `trusted`, so widget scripts cannot read the parent application origin. In `strict` mode, widgets render without scripts. Native clients use isolated, nonpersistent web views and block navigation away from the widget. Opening a widget URL directly still runs it in an opaque origin. Only render widget code you are willing to execute in that isolated frame.

The iframe also follows [`gateway.controlUi.embedSandbox`](/web/control-ui/chat#hosted-embeds). The default `scripts` tier supports interactive widgets while preserving origin isolation.

The accepted WebRTC data-channel egress residual is documented in [Dashboard Architecture](https://github.com/openclaw/openclaw/blob/main/contributing/web/dashboard-architecture.md#modeled-residual-webrtc-data-channels).

Canvas retains at most 32 widgets per session (or per agent when no session is available). Creating another widget removes the oldest document in that scope.

## Related

- [Control UI hosted embeds](/web/control-ui/chat#hosted-embeds)
- [Discord Activities](/channels/discord-activities)
- [macOS widget panel](/platforms/mac/canvas)
- [Gateway protocol client capabilities](/gateway/protocol/handshake#client-capabilities)
