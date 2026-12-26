---
summary: "Present hosted widgets in the macOS panel"
read_when:
  - Showing an agent-created widget on a Mac
  - Controlling the macOS widget panel from a paired node
  - Debugging hosted widget navigation
title: "Widget panel"
doc-schema-version: 1
---

The macOS app has a native panel for widgets that an agent creates. Ask the agent to use
[`show_widget`](/tools/show-widget) with `presentation.target: "node_panel"`. If no
eligible Mac is connected, the widget still appears inline in chat and the result
explains how to retry.

The panel only displays widgets. To use a widget's actions, open it in Control UI chat or
a [session dashboard](/web/dashboards).

## Panel behavior

- The panel is borderless, resizable, and anchored near the menu bar or mouse
  cursor.
- Presenting a widget does not switch apps or take keyboard focus.
- Only one widget panel is visible at a time.
- The app remembers the panel's size and position per session.

Canvas can be disabled from **Dashboard → Settings → This Mac → Capabilities**. When it is disabled,
panel commands return `CANVAS_DISABLED`.

## Agent path

The tool offers `node_panel` only while a widget presenter plugin is active.

```json
{
  "title": "Build status",
  "widget_code": "<main><h1>Build passed</h1></main>",
  "presentation": { "target": "node_panel" }
}
```

The result names the Mac that was used. It must be a connected macOS node that declares
`canvas.present`.

## Node commands

You can also control the panel from the CLI:

```bash
openclaw nodes canvas present --node <id>
openclaw nodes canvas navigate --node <id> "/__openclaw__/canvas/documents/<document-id>/index.html"
openclaw nodes canvas hide --node <id>
```

- `present` shows the panel. It also accepts optional target and placement arguments.
- `navigate` loads a hosted widget path or an app-local URL. Pass the document path; do
  not build or copy a capability URL.
- `hide` hides the panel without changing its document.

App-local content uses `openclaw-canvas://<session>/<path>`. Files must stay inside the
session's Canvas folder in Application Support.

## Migrating documents from a custom root

If you set `plugins.entries.canvas.config.host.root` or the older `canvasHost.root`, run
`openclaw doctor --fix`. It moves your documents into `canvas/documents` in the state
directory. Documents left in the old folder are unavailable until then.

If doctor warns about permissions or a target conflict, fix that and rerun it. Do not
remove the root setting yourself; doctor removes it when no documents remain.

## Related

- [Show widget](/tools/show-widget)
- [Session dashboards](/web/dashboards)
- [macOS app](/platforms/macos)
- [Nodes](/nodes)
