---
summary: "Global voice wake words (Gateway-owned) and how they sync across nodes"
read_when:
  - Changing voice wake words behavior or defaults
  - Adding new node platforms that need wake word sync
title: "Voice wake"
---

Wake words are **one global list owned by the Gateway**. You can edit it from any node or app, and every connected client gets the change. There are no per-node lists.

- **Control UI**: wake-word editor under **Settings → Talk**.
- **macOS**: local Voice Wake enable/disable toggle. Requires macOS 26+; see [Voice wake (macOS)](/platforms/mac/voicewake) for runtime/PTT details.
- **iOS**: local Voice Wake enable/disable toggle in Settings. Uses on-device speech recognition where the language supports it.
- **Android**: local Voice Wake enable/disable toggle and wake-word editor in Settings → Voice. Requires Android on-device speech recognition.

## Storage

Wake words and routing rules live in the Gateway state database, `~/.openclaw/state/openclaw.sqlite` by default (override the state directory with `OPENCLAW_STATE_DIR`). To import old `settings/voicewake.json` and `settings/voicewake-routing.json` files, run `openclaw doctor --fix`.

## Protocol

### Trigger list

| Method          | Params                   | Result                   |
| --------------- | ------------------------ | ------------------------ |
| `voicewake.get` | none                     | `{ triggers: string[] }` |
| `voicewake.set` | `{ triggers: string[] }` | `{ triggers: string[] }` |

`voicewake.set` trims whitespace, drops empty entries, keeps at most 32 triggers, and truncates each to 64 characters. An empty result restores the defaults (`openclaw`, `claude`, `computer`).

### Routing (trigger to target)

Routing is **read-only**. There is no RPC, CLI command, or settings UI to create or edit routes. Routes imported by Doctor from legacy `settings/voicewake-routing.json` stay in use.

| Method                  | Params | Result                               |
| ----------------------- | ------ | ------------------------------------ |
| `voicewake.routing.get` | none   | `{ config: VoiceWakeRoutingConfig }` |

Example read response configuration (not a configuration file to edit):

```json
{
  "version": 1,
  "defaultTarget": { "mode": "current" },
  "routes": [{ "trigger": "robot wake", "target": { "sessionKey": "agent:main:main" } }],
  "updatedAtMs": 1730000000000
}
```

Each route `target` supports exactly one of:

- `{ "mode": "current" }`
- `{ "agentId": "main" }`
- `{ "sessionKey": "agent:main:main" }`

Limits: at most 32 routes, trigger text at most 64 characters. Route triggers match case-insensitively, ignoring punctuation around words and extra whitespace (`"Hey, Bot!!"` and `"hey bot"` match and count as duplicates).

### Events

| Event                       | Payload                              |
| --------------------------- | ------------------------------------ |
| `voicewake.changed`         | `{ triggers: string[] }`             |
| `voicewake.routing.changed` | `{ config: VoiceWakeRoutingConfig }` |

`voicewake.changed` goes to every client with read scope and every connected node. A node also gets both events when it connects. `voicewake.routing.changed` is sent only then.

## Client behavior

On Android, recognition stays on-device and can continue in the background while the app holds microphone access. If Android starts the app in the background, wake-word listening waits until you open it. It pauses during Talk, dictation, voice-note recording, and message playback.

## Related

- [Talk mode](/nodes/talk)
- [Audio and voice notes](/nodes/audio)
- [Media understanding](/nodes/media-understanding)
