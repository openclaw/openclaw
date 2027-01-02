---
summary: "Optional automatic work journal built from periodic screen snapshots"
read_when:
  - You want a Dayflow-style timeline of your day in the Control UI
  - You are enabling or configuring the bundled Logbook plugin
  - You want standup summaries or day recall grounded in screen activity
title: "Logbook plugin"
---

The Logbook plugin turns screen activity into an automatic work journal. It
captures periodic screen snapshots from a paired node, summarizes them into
timestamped observations, and builds timeline cards in the
[Control UI](/web/control-ui). It can also generate daily standup notes and
answer questions about a tracked day.

Logbook stores its data on the Gateway under `<state-dir>/logbook/`, but sends
sampled screenshots to the configured vision model and derived text to the default
agent model. Use local models for both if screen content must stay on the machine.

Logbook is bundled and disabled by default. Enabling the plugin starts screen
capture, because `captureEnabled` defaults to `true`.

## Before you begin

You need:

- A connected node that exposes `screen.snapshot` or `logbook.snapshot`. The
  macOS app node needs Screen Recording permission. A headless macOS node host
  (`openclaw node run`) gets `logbook.snapshot` from the plugin.
- The official Codex plugin, enabled and authenticated. Sign in with
  `openclaw models auth login --provider openai`; see
  [Codex harness](/plugins/codex-harness) for other auth paths.
- A working default agent model.

## Quickstart

If the Codex plugin is not installed yet, install it:

```bash
openclaw plugins install @openclaw/codex
```

Then enable the Codex and Logbook plugins:

```bash
openclaw plugins enable codex
openclaw plugins enable logbook
```

Set a vision model:

```json5
{
  plugins: {
    entries: {
      codex: {
        enabled: true,
      },
      logbook: {
        enabled: true,
        config: {
          visionModel: "codex/gpt-6-astra",
        },
      },
    },
  },
}
```

If you use `plugins.allow`, include both `codex` and `logbook`. Changes apply
automatically with the default
[reload mode](/gateway/configuration/hot-reload). Then check the node and open the
dashboard:

```bash
openclaw plugins inspect logbook --runtime --json
openclaw nodes status --connected
openclaw nodes describe --node <idOrNameOrIp>
openclaw dashboard
```

The node description must include `screen.snapshot` or `logbook.snapshot`.
See [Node troubleshooting](/nodes/troubleshooting) if the command is missing.

The Logbook tab needs an `operator.write` Control UI session. The status row should
show **Capturing** without an error. A timeline card appears when the analysis
window closes, or you can select **Analyze now** after activity has been captured.

## How it works

1. **Capture**: every `captureIntervalSeconds` (default 30s), Logbook saves a
   screenshot from the node. Identical consecutive frames count as idle and are
   not analyzed.
2. **Observe**: after each analysis window (default 15 minutes), up to 16 active
   frames go to the vision model, which describes the activity. A gap longer than
   two minutes or local midnight also closes the window.
3. **Synthesize**: the descriptions become timeline cards (10-60 minutes each)
   with a title, summary, category, main app, and brief distractions.
4. **Prune**: frames older than `retentionDays` (default 14) are deleted.
   Cards, observations, and standups are kept.

Days and times use the Gateway's local timezone, not the browser's.

## Model and data flow

| Stage            | Data sent                                                 | Model                                              |
| ---------------- | --------------------------------------------------------- | -------------------------------------------------- |
| Observe          | Up to 16 sampled JPEG frames plus their capture times     | `visionModel`, or a Codex entry from `tools.media` |
| Synthesize cards | Timestamped observations and recent timeline cards        | Default agent model                                |
| Generate standup | Cards for the selected day and previous day               | Default agent model                                |
| Ask your day     | The question, selected-day cards, and recent observations | Default agent model                                |

## Configuration

```json5
{
  plugins: {
    entries: {
      codex: {
        enabled: true,
      },
      logbook: {
        enabled: true,
        config: {
          captureEnabled: true,
          captureIntervalSeconds: 30,
          analysisIntervalMinutes: 15,
          nodeId: "my-mac",
          screenIndex: 0,
          maxWidth: 1440,
          visionModel: "codex/gpt-6-astra",
          retentionDays: 14,
        },
      },
    },
  },
}
```

All Logbook config keys are optional. Numeric values are rounded to integers
and clamped to the supported range.

| Key                       | Default | Range or values         | Behavior                                                                 |
| ------------------------- | ------- | ----------------------- | ------------------------------------------------------------------------ |
| `captureEnabled`          | `true`  | boolean                 | Takes new snapshots; the timeline remains available when `false`         |
| `captureIntervalSeconds`  | `30`    | `5`-`600`               | Delay between capture attempts                                           |
| `analysisIntervalMinutes` | `15`    | `3`-`120`               | Analysis window; gaps and midnight can close it earlier                  |
| `nodeId`                  | unset   | node id or display name | Captures from one connected node only; matching is case-insensitive      |
| `screenIndex`             | `0`     | `0`-`16`                | Zero-based display index                                                 |
| `maxWidth`                | `1440`  | `480`-`3840`            | Maximum capture size; headless macOS applies it to the largest dimension |
| `visionModel`             | unset   | `provider/model`        | Model that reads the screenshots                                         |
| `retentionDays`           | `14`    | `1`-`365`               | Deletes old frames; cards, observations, and standups remain             |

Without `nodeId`, Logbook prefers a connected app node, then a headless node, and
switches nodes when one fails.

**Pause capture** stops new snapshots for everyone using this Gateway, until the
plugin reloads or the Gateway restarts. Queued snapshots are still analyzed. To keep
capture off across restarts, set `captureEnabled: false`.

### Vision model selection

Logbook uses `visionModel` when set, otherwise the first image-capable Codex entry
under `tools.media.models`. Other media providers do not work with Logbook. Setting
`tools.media.image.enabled: false` turns off the fallback, but not an explicit
`visionModel`.

## Dashboard tab

- **Timeline**: expandable cards per activity with category colors, the main
  app, distraction chips, and a snapshot keyframe.
- **Day at a glance**: focus ratio, category breakdown, top apps.
- **Daily standup**: turns yesterday plus today into a ready-to-paste update.
- **Ask your day**: natural-language questions answered from the tracked
  timeline ("when did I review the gateway PR?").
- **Analyze now**: closes the current capture window immediately. It works on queued
  activity regardless of which date you are viewing.

## Gateway methods

Logbook registers these Gateway RPC methods:

| Method                | Parameters               | Scope            | Result                                                                   |
| --------------------- | ------------------------ | ---------------- | ------------------------------------------------------------------------ |
| `logbook.status`      | none                     | `operator.read`  | Capture, analysis, model, node, Gateway day, and Gateway timezone status |
| `logbook.days`        | none                     | `operator.read`  | Days with timeline-card counts and card time bounds                      |
| `logbook.timeline`    | `{ day?: "YYYY-MM-DD" }` | `operator.read`  | Derived cards and day statistics; defaults to the Gateway's current day  |
| `logbook.frames`      | `{ startMs, endMs }`     | `operator.write` | Frame metadata in the requested epoch-millisecond range                  |
| `logbook.frame`       | `{ frameId }`            | `operator.write` | One raw JPEG frame as base64                                             |
| `logbook.standup`     | `{ day?, refresh? }`     | `operator.write` | Cached or regenerated standup text for a day                             |
| `logbook.ask`         | `{ day?, question }`     | `operator.write` | Timeline-grounded answer for a day                                       |
| `logbook.capture.set` | `{ paused }`             | `operator.write` | Session-only pause state and updated status                              |
| `logbook.analyze.now` | none                     | `operator.write` | Starts pending analysis, or returns a reason it could not start          |

Reading raw screenshots, spending model tokens, and changing state require
`operator.write`. A read-only client can still call the derived-text methods.

## Privacy notes

- Snapshots can contain anything on screen, including secrets. Frames leave the
  machine only as sampled input to the vision model.
- Observations, recent cards, and questions go to the default agent model. Check
  the data-handling policy of both providers.
- Frames, the timeline database, and temporary captures are written with
  owner-only file permissions.
- To block all screen capture, add `screen.snapshot` to
  `gateway.nodes.commands.deny`. This also blocks `logbook.snapshot`.

## Troubleshooting

### The Logbook tab is missing

Check that:

1. `openclaw plugins list --enabled` includes `logbook`.
2. `plugins.allow`, if set, includes both `logbook` and `codex`.
3. The Control UI connection has `operator.write`.

### Capture reports an error

```bash
openclaw nodes status --connected
openclaw nodes describe --node <idOrNameOrIp>
openclaw logs --follow
```

- Confirm the node exposes `screen.snapshot` or `logbook.snapshot`.
- Grant Screen Recording permission on the capture Mac.
- If `nodeId` is configured, confirm it matches the node id or display name.
- Check that `gateway.nodes.commands.deny` does not contain
  `screen.snapshot`.

After three consecutive failures, Logbook waits ten capture intervals, then
retries.

### Captures succeed but no cards appear

- A **Model missing** status means no compatible vision model was found. Enable and
  authenticate the Codex plugin, or set a valid `visionModel`. Captured frames wait
  and are analyzed after you fix it.
- Wait for `analysisIntervalMinutes`, or select **Analyze now**.
- An unchanged screen is idle and is not analyzed. Change the visible screen before
  testing.
- If the latest batch shows an error, fix the model or auth problem and select
  **Analyze now**. Failed batches are not retried on their own.

## Related

- [Manage plugins](/plugins/manage-plugins)
- [Codex harness](/plugins/codex-harness)
- [Media understanding](/nodes/media-understanding)
- [Nodes](/nodes)
- [Node troubleshooting](/nodes/troubleshooting)
- [Control UI](/web/control-ui)
