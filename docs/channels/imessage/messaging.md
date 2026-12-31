---
summary: "Split-send DM coalescing and automatic inbound recovery after a bridge or gateway restart"
read_when:
  - Debugging a command and its URL arriving as two turns
  - Understanding what happens to messages sent while the gateway was down
title: "iMessage message behavior"
sidebarTitle: "Message behavior"
---

<a id="coalescing-split-send-dms-command--url-in-one-composition"></a>

## Coalescing split-send DMs (command + URL in one composition)

Apple can store a command and its URL preview as two messages. `imsg` 0.13.1 and newer joins them. If they arrive as separate agent turns, update `imsg` on the Messages Mac:

```bash
brew update && brew upgrade imsg
```

No setting is needed. `openclaw doctor --fix` removes the retired `channels.imessage.coalesceSameSenderDms` key. To batch rapid text messages, use `messages.inbound`.

## Inbound recovery after a bridge or gateway restart

OpenClaw picks up messages missed while the Gateway was down. It skips old messages that Apple sometimes delivers late in a burst, and does not handle the same message twice. This is always on.

| Setup                                       | Missed messages recovered                                 |
| ------------------------------------------- | --------------------------------------------------------- |
| Gateway on the Messages Mac                 | Up to about 2 hours old, at most the 500 most recent rows |
| Remote Mac through an SSH `cliPath` wrapper | Up to about 15 minutes old                                |

Run the Gateway on the Messages Mac for the wider window.

If the saved recovery position cannot be read, the account does not start, so that no messages are skipped. Fix the reported state-store error, then restart the account.

### Operator-visible signal

Skipped old messages are logged:

```text
imessage: suppressed stale inbound backlog account=<id> sent=<iso> recovery=<bool> (<N> suppressed since start)
```

### Migration

`channels.imessage.catchup.*` is deprecated. Existing configs with `catchup.enabled: true` still work and control the recovery window. `openclaw doctor --fix` removes disabled `catchup` blocks.

If `catchup` is on and you update straight from a May 2026 version, the first start can handle already answered messages again, including any actions they triggered. This covers the last 30 minutes, or up to 12 hours if you raised both `catchup.firstRunLookbackMinutes` and `catchup.maxAgeMinutes`. To avoid it, turn `catchup` off before the update and back on once that time has passed.
