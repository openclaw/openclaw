---
summary: "What the macOS app's health indicators mean and what to check"
read_when:
  - Debugging mac app health indicators
title: "Health checks (macOS)"
---

The macOS app shows the health of your Primary Gateway and its channels.

## Menu bar

The menu shows health only when something needs attention: an orange failure reason or a
red login requirement. Opening the menu refreshes it.

## Settings

- In the native **Connection… → Connection** tab, **Local Gateway** shows a health row: status
  dot, channel summary, and an optional failure detail line, with **Retry now** and
  **Open logs** buttons.
- **Dashboard → Settings → Channels** surfaces per-channel status and controls (login QR,
  logout, check, last disconnect/error).

The health row uses these states:

- Green: no reported failure. With no channels, it shows "No channels configured".
- Orange: a channel or the health request reports a failure, even if another channel
  is healthy.
- Red: linking is required and no healthy channel is available.
- Gray: health is pending, or the channel is disabled or not configured.

In **Debug**, the **Gateway** card shows **Ready** when the local Gateway can accept chat,
and **Unavailable** when it is running but cannot.

Health refreshes about every 60 seconds and on demand. It reads the Gateway's latest
health result; it does not run an active channel check or send messages.

## When in doubt

Use the CLI flow in [Gateway health](/gateway/health) (`openclaw status`,
`openclaw status --deep`, `openclaw health --json`) and run
`openclaw logs --follow`, filtering for `web-heartbeat` / `web-reconnect`.

## Related

- [Gateway health](/gateway/health)
- [macOS app](/platforms/macos)
