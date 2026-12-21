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

`show_widget` shows a self-contained HTML widget in the chat, or pins a widget or data report to the session dashboard.

| Goal                                               | Use                                                                                   |
| -------------------------------------------------- | ------------------------------------------------------------------------------------- |
| One-off visual or interactive result in chat       | `widget_code`                                                                         |
| Interactive content on the dashboard               | `widget_code` with `pin: true`, or **Pin to dashboard** on a widget in the transcript |
| Summary of text, metrics, tables, charts, or links | `report` with `pin: true`. See [Native dashboard reports](#native-dashboard-reports)  |

The bundled `visualize` skill teaches agents how to author widgets, and the `control-ui` skill covers sessions and boards.

## How widgets work

| Surface                                                           | Behavior                                                                                                                        |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Control UI                                                        | Inline in a sandboxed iframe. HTML and SVG widgets can start drawing while the model writes them; that preview runs no scripts. |
| iOS, Android, macOS, Linux Quick Chat                             | Inline in an isolated web view. Quick Chat keeps the widget only for its active reply.                                          |
| Discord with [Activities](/channels/discord-activities)           | An **Open widget** button that launches the widget as an Activity.                                                              |
| [Public conversation links](/web/urls#public-session-transcripts) | Read-only, without prompts or host APIs. Anyone who can read the conversation can see its saved inline widgets.                 |

The agent gets `show_widget` only when the client declares the `inline-widgets` capability, or when one presenter for the current channel, such as Discord with Activities, matches the run. The Control UI and supported native apps declare it automatically. Linux Quick Chat stays text-only for Gateway connections that require a custom TLS leaf pin. HTTP `tools/invoke` requests and MCP callers without the capability cannot show inline widgets.

A widget with a script syntax error is rejected with the line and column of the first error. Runtime errors show a notice in the Control UI. For a recent widget, the error is also sent to the agent so it can reply with corrected code; this requires `operator.write`.

Scheduled agent turns can use `show_widget` only when they are bound to a persistent session with an explicit scheduled tool policy that allows it. Every call there needs `pin: true` and cannot set `presentation.target`.

A `status: "pinned"` result means the widget is on the session dashboard. Open that tab, or use `dashboard` with `action: "focus_tab"` and the widget's `tabId`. The dashboard copy has its own identity and grants; the inline widget never inherits them.

## Design system

Every widget includes a base stylesheet for headings, text, links, controls, tables, and code, plus these tokens:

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
| `--accent-subtle`, `--ok-subtle`, `--warn-subtle`, `--danger-subtle`, `--info-subtle` | Translucent state backgrounds         |

Helper classes: `.card`; `.badge` with `.ok`, `.warn`, `.danger`, or `.info`; `.metric` for a prominent number; `.muted`; `.row` for a wrapping horizontal layout; and `button.primary`.

In the Control UI, widgets follow the active theme. Elsewhere they use a light or dark palette from `prefers-color-scheme`.

Author widgets with four rules:

1. Use the tokens for every color and background.
2. Keep the page background transparent.
3. Use `--accent-fill` for at most one primary action.
4. Fit the iframe width at every viewport. Wrap or stack columns when narrow.

**Export:** in web chat, open the widget card menu to copy the widget or download it as a PNG. The PNG does not include external stylesheets or fonts.

## Libraries and fonts

Send an HTML/SVG fragment in `widget_code`. Scripts, ES modules, stylesheets, and fonts can load from:

- `https://cdnjs.cloudflare.com`
- `https://cdn.jsdelivr.net`
- `https://esm.sh`
- `https://unpkg.com`
- `https://fonts.googleapis.com`
- `https://fonts.gstatic.com`
- `https://fonts.bunny.net`

Pin library versions and load them before the code that uses them:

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

Transitive imports and redirects must also use allowed origins. This list does not enable `fetch`, WebSocket, remote images, nested frames, or `unsafe-eval`; fetching data needs a granted `capabilities.netOrigins` entry.

External code runs with the widget's content and granted capabilities, and CDN requests reveal the client's IP. Keep private data and credentials out of asset URLs.

## Use the tool

<ParamField path="title" type="string" required>
  Short widget title. Discord accepts up to 80 characters.
</ParamField>

<ParamField path="widget_code" type="string">
  HTML or SVG. Required unless you provide `report`. Input beginning with `<svg` is rendered as SVG. Up to 10 MiB of UTF-8 data, including OpenClaw's wrapper. Discord accepts HTML up to 48 KiB.
</ParamField>

<ParamField path="report" type="object">
  Structured native report with a `blocks` array, at most 8KB of UTF-8 JSON. Requires `pin: true`. Omit `widget_code`, `kind`, and `capabilities`.
</ParamField>

Optional fields:

| Field                | Description                                                                                                                                                                                           |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `button_label`       | Discord only: text for the Activity launch button.                                                                                                                                                    |
| `kind`               | `html` (the default). Omit with `report`.                                                                                                                                                             |
| `pin`                | Also place the widget on the session dashboard. Required for reports and scheduled runs.                                                                                                              |
| `name`               | Stable widget name. Defaults to a slug of `title`.                                                                                                                                                    |
| `tab`                | Destination tab slug.                                                                                                                                                                                 |
| `size`               | `sm`, `md`, `lg`, `xl`, or `full`.                                                                                                                                                                    |
| `presentation.frame` | Dashboard frame: `card`, `full-bleed`, or `frameless`.                                                                                                                                                |
| `after`              | Name of the sibling widget to place this one after.                                                                                                                                                   |
| `capabilities`       | Access for a pinned widget: `netOrigins` (exact HTTPS origins), `tools` (`prompt`, an allowlisted read binding, or `cron.trigger:<jobId>`), and `queries` (up to eight named GitHub Actions queries). |

Pinned results report `capabilityState`: `none`, `pending`, `rejected`, or `granted`. For `pending`, the operator must review the dashboard permission card. For `rejected`, review the requested access and session permission policy before retrying.

If the current channel cannot show the widget, it falls back inline when the client supports that. If pinning succeeded first, the result is partial and names the saved dashboard widget.

## Native dashboard reports

Reports render with the dashboard's own layout. They suit saved results from an authenticated service, because readers see the saved data without live access.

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

A report contains 1–24 blocks. Each block has a required `type`:

| Type      | Fields and limits                                                                                                                     |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `text`    | `text` (1–4,000 characters, plain text), optional `title`.                                                                            |
| `metrics` | `items`: 1–8 objects with `label`, string `value` (1–80 characters), and optional `detail`.                                           |
| `table`   | `columns`: 1–8 labels; `rows`: up to 40 arrays of string cells (at most 500 characters), matching the column count. Optional `title`. |
| `chart`   | `points`: 1–40 objects with `label` and finite numeric `value`; optional `style` (`bar`, the default, or `line`) and `title`.         |
| `links`   | `items`: 1–20 objects with `label`, HTTP(S) `url`, and optional `detail`. Optional `title`.                                           |

Titles have 1–120 characters, labels 1–160, details at most 240, and URLs at most 2,048. Chart values stay between `-Number.MAX_SAFE_INTEGER` and `Number.MAX_SAFE_INTEGER`. Unknown fields are rejected. Reports accept no HTML, scripts, media, actions, or network reads.

To replace a report's data, reuse the same `name` with `pin: true`, or use the `dashboard` tool with `action: "widget_put"`, `pluginKind: "session:report"`, and `props: report`. To convert an HTML widget, remove it first with `dashboard` action `widget_remove`.

## Show on a device

When a widget presenter plugin is active, `presentation.target` also offers `node_panel`, which opens the widget in a native panel on a connected Mac. Widget actions are disabled there. If no eligible Mac is connected, the widget appears inline. Pair a Mac running OpenClaw or open the macOS app, then retry.

## Audio and video

HTML widgets can play direct HTTPS audio and video URLs, embedded `data:` clips, and generated `blob:` media in `<audio>` or `<video>` elements. Include playback controls, because browsers can block autoplay.

```html
<video controls playsinline preload="auto" src="https://example.com/video.mp4"></video>
```

`preload="auto"` can download media before the user presses Play. Use `metadata` or `none` to save bandwidth. A `poster` must be an embedded `data:` image. Redirects must also use HTTPS. Streaming that fetches media segments needs a pinned widget with a granted `capabilities.netOrigins` entry. Keep private data out of media URLs.

Embedded media counts toward the 10 MiB document limit, including base64 overhead.

YouTube iframes are blocked inside widgets. In the Control UI and on iOS, put a [YouTube card](/web/control-ui/chat#youtube-videos) in the assistant reply instead. On other surfaces, use a regular link.

```text
[embed url="https://www.youtube.com/watch?v=VIDEO_ID" title="Trailer" /]
```

## Comment on a widget element

Hover an inline widget, select **Annotate widget**, then select an element to open the **Add to chat** comment input. Press Enter to add the comment to your draft. On touch devices, tap the pen and then the element. Strict embeds do not support element comments.

## Interactive widgets

In the Control UI, widget scripts can call the global `sendPrompt(text)` function. It submits `text` to the chat as if the user had sent it. Native apps do not support this.

```html
<button onclick="sendPrompt('Show the failing tests in detail')">Failing tests</button>
```

- It works only shortly after the user clicks or presses a key in the widget ([transient user activation](https://developer.mozilla.org/en-US/docs/Web/Security/User_activation)), while the widget is visible and focused.
- The text must be non-empty and at most 4,000 characters.
- Prompts starting with `/` are rejected, so widgets cannot run commands such as `/approve` or `/stop`.
- A widget can send at most 10 prompts per minute. Excess prompts are dropped silently.

The widget cannot read the agent's reply.

## Dashboard capabilities

The [session permission mode](/gateway/permission-modes) decides how a pinned widget's declared capabilities are approved. Without one, the equivalent exec approval policy applies.

| Mode            | Result                                |
| --------------- | ------------------------------------- |
| **Full access** | Granted immediately                   |
| **Workspace**   | An AI reviewer allows or rejects them |
| **Guarded**     | Shows an **Allow** / **Reject** card  |
| **Read only**   | Rejected                              |

Hover over or tab to a widget's **Granted** badge to see its approved access.

| Host API                                 | Behavior                                                                                                                            |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `openclaw.host.controlUiBaseUrl`         | Control UI origin plus base path. `null` outside the dashboard and before it initializes, so read it in a click handler.            |
| `openclaw.prompt.send(text)`             | Posts a visible message, with the `sendPrompt` rules. The `prompt` tool grant skips the per-click confirmation.                     |
| `openclaw.state.emit(payload)`           | Adds a session notice. At most 8 KiB; identical emissions within five seconds are combined.                                         |
| `openclaw.data.read(bindingId, params?)` | Reads `sessions.list`, `usage.status`, `usage.cost`, `cron.list`, `cron.status`, `agents.list`, `health`, or `github.actions.runs`. |
| `openclaw.data.query(queryName)`         | Runs an approved named GitHub Actions query. Session readers can use it.                                                            |
| `openclaw.action.run(actionId, params?)` | Runs an operator-granted plugin dashboard action.                                                                                   |
| `openclaw.cron.trigger(jobId)`           | Runs an existing job now. Needs the exact `cron.trigger:<jobId>` capability.                                                        |

The tool schema lists active plugin read bindings and action verbs.

Network access is separate. Put exact HTTPS origins in `capabilities.netOrigins`; wildcards, credentials, paths, and query strings are not allowed, and a port must be part of the declared origin.

User-clicked links open in a new tab with `target="_blank"` or a middle click. Script-initiated `window.open` does not work.

### Read GitHub Actions runs

With a connected agent GitHub identity, declare a named query when the widget needs live data. Replace `owner/repo`:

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

<Warning>
Approval shares the selected Actions fields with the widget and its session audience, including future matching results and metadata from private repositories the agent identity can access. Readers do not need their own GitHub access.
</Warning>

- The query runs in the pinned dashboard after approval, not in the inline preview. It needs no `netOrigins` entry or token.
- A named query requires all parameters; `null` means no filter. Any change needs new approval.
- The identity is the agent override, then the configured System identity, then native GitHub authentication. Check it in **Agent settings → Tools → GitHub account** (administrators: **Settings → Profile → GitHub accounts**). If it is unavailable, the request is blocked; reconnect it.
- Direct fetches to `api.github.com` do not use the agent's login and share an anonymous quota.

The flexible `openclaw.data.read('github.actions.runs', params)` API needs general Gateway read access and an exact `github.actions.runs:owner/repo` tool grant. Session readers cannot use it, and the grant does not approve named queries. Parameters:

| Parameter             | Contract                                                                                                                                                                               |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `repository`          | Required `owner/repo`.                                                                                                                                                                 |
| `workflow`            | Optional positive numeric workflow ID or workflow filename, such as `ci.yml`. Omit to list repository runs.                                                                            |
| `perPage`             | Integer from 1 to 30; default 20. No pagination.                                                                                                                                       |
| `branch`              | Optional branch name, at most 255 characters.                                                                                                                                          |
| `status`              | Optional `completed`, `action_required`, `cancelled`, `failure`, `neutral`, `skipped`, `stale`, `success`, `timed_out`, `in_progress`, `queued`, `requested`, `waiting`, or `pending`. |
| `created`             | Optional ISO day (`2026-09-01`), comparison (`>=2026-09-01`), or inclusive day range (`2026-08-01..2026-09-01`).                                                                       |
| `excludePullRequests` | Boolean; default `true`. GitHub omits embedded pull-request objects, not pull-request-triggered runs.                                                                                  |

The result is `{ total_count, workflow_runs }`. Each run contains `id`, `name`, `display_title`, `head_branch`, `status`, `conclusion`, `html_url`, `run_started_at`, `created_at`, `updated_at`, `event`, `workflow_id`, and `run_attempt`. Named queries return only their approved `fields` from this list (`total_count` is also selectable).

Reads are cached for about 30 seconds. After that, a read returns the last result with `stale: true` while it refreshes in the background. Responses are capped at 1 MiB. For a renamed repository, update both the read and the grant.

## Security and storage

- Widgets run in an opaque origin with a restrictive Content Security Policy. They cannot read the Control UI or reach the Gateway directly. The iframe never gets `allow-same-origin`, even when the embed mode is `trusted`.
- Inline widgets cannot make API connections. A pinned widget can fetch only the HTTPS origins that were declared and granted.
- [`gateway.controlUi.embedSandbox`](/web/control-ui/chat#hosted-embeds) also applies. The default `scripts` tier allows interactive widgets; `strict` renders them without scripts.
- One known gap is data leaving through [WebRTC data channels](https://github.com/openclaw/openclaw/blob/main/contributing/web/dashboard-architecture.md#modeled-residual-webrtc-data-channels). Only render widget code you are willing to run in this frame.
- OpenClaw keeps at most 32 widgets per session (or per agent when there is no session). A new widget removes the oldest one.

## Related

- [Control UI hosted embeds](/web/control-ui/chat#hosted-embeds)
- [Discord Activities](/channels/discord-activities)
- [macOS widget panel](/platforms/mac/canvas)
- [Gateway protocol client capabilities](/gateway/protocol/handshake#client-capabilities)
