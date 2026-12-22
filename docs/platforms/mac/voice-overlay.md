---
summary: "Use the voice overlay, retry a failed send, and collect its logs"
read_when:
  - Using wake words and push-to-talk together
  - Debugging a stuck voice overlay or a failed voice send
title: "Voice overlay"
---

The voice overlay shows what your Mac heard before it sends it. For controls and
permissions, see [Voice wake](/platforms/mac/voicewake).

## Behavior

- With a wake word, the overlay sends after a silence.
- With push-to-talk, it sends when you release the key. An empty capture closes it.
- If you press the push-to-talk key while the overlay is open, it keeps the text and adds
  what you say next.
- While a message is being sent, the overlay shows progress. It plays the send chime and
  closes once the Gateway accepts the message.
- If sending fails, the text stays with a retry message. Click Send or use the send
  shortcut.
- Closing the overlay cancels a pending send, but cannot undo one the Gateway already
  accepted.

## Logging

The subsystem is `ai.openclaw`:

| Category                | Covers                          |
| ----------------------- | ------------------------------- |
| `voicewake.coordinator` | Voice sessions                  |
| `voicewake.overlay`     | The overlay                     |
| `voicewake.ptt`         | Push-to-talk hotkey and capture |
| `voicewake.runtime`     | Wake-word listening             |
| `voicewake.sync`        | Global settings sync            |
| `voicewake.forward`     | Sending transcripts             |

To debug a stuck overlay, stream the logs while you reproduce it:

```bash
sudo log stream --predicate 'subsystem == "ai.openclaw" AND category CONTAINS "voicewake"' --level info --style compact
```

## Related

- [macOS app](/platforms/macos)
- [Voice wake (macOS)](/platforms/mac/voicewake)
- [Talk mode](/nodes/talk)
