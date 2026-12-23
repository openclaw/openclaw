---
summary: "Model-emitted TTS directives, the /tts slash commands, and per-user preferences"
title: "Text-to-speech commands and directives"
read_when:
  - You want the model to change voice or speed for one reply
  - You need the /tts command surface
  - You are looking for where local TTS preferences are stored
---

## Model-driven directives

The assistant can add `[[tts:...]]` directives to change the voice, model, or speed
for one reply. Text in a `[[tts:text]]...[[/tts:text]]` block is spoken but not
shown:

```text
Here you go.

[[tts:speakerVoiceId=pMsXgVXv3BLzUgSXRplE model=eleven_v3 speed=1.1]]
[[tts:text]](laughs) Read the song once more.[[/tts:text]]
```

With `tts.auto: "tagged"`, only replies with directives produce audio. Directives are
removed from the visible text. Examples inside Markdown code stay visible and are not
spoken.

`provider=...` is ignored unless `modelOverrides.allowProvider: true`. Keys that the
selected provider does not support are ignored and reported as TTS warnings.

**Available directive keys:**

- `provider` (registered provider id; requires `allowProvider: true`)
- `speakerVoice` / `speakerVoiceId` (legacy aliases: `voice`, `voiceName`, `voice_name`, `google_voice`, `voiceId`)
- `model` / `google_model`
- `stability`, `similarityBoost`, `style`, `speed`, `useSpeakerBoost`
- `vol` / `volume` (MiniMax volume, `(0, 10]`)
- `pitch` (MiniMax integer pitch, −12 to 12; fractional values are truncated)
- `emotion` (Volcengine emotion tag)
- `applyTextNormalization` (`auto|on|off`)
- `languageCode` (ISO 639-1)
- `seed`

To turn directives off:

```json5
{ tts: { modelOverrides: { enabled: false } } }
```

To also allow provider switching:

```json5
{ tts: { modelOverrides: { enabled: true, allowProvider: true, allowSeed: false } } }
```

## Slash commands

Single command `/tts`. On Discord, OpenClaw also registers `/voice` because
`/tts` is a built-in Discord command — text `/tts ...` still works.

```text
/tts off | on | status
/tts chat on | off | default
/tts latest
/tts provider <id>
/tts persona <id> | off
/tts limit <chars>
/tts summary off
/tts audio <text>
```

<Note>
Commands require an authorized sender (allowlist/owner rules apply) and either
`commands.text` or native command registration must be enabled.
</Note>

Behavior notes:

- `/tts on` writes the local TTS preference to `always`; `/tts off` writes it to `off`.
- `/tts chat on|off|default` writes a session-scoped auto-TTS override for the current chat.
- `/tts persona <id>` writes the local persona preference; `/tts persona off` clears it.
- `/tts latest` reads the latest assistant reply from the current session transcript and sends it as audio once.
- `/tts audio` generates a one-off audio reply (does **not** toggle TTS on).
- `/tts limit <chars>` accepts **100–4096** (4096 is the Telegram caption/message max); values outside that range are rejected.
- `limit` and `summary` are stored in **local prefs**, not the main config.
- `/tts status` includes fallback diagnostics for the latest attempt, with the outcome and reason for each attempt.
- `/status` shows the active TTS mode plus configured provider, model, voice, and custom endpoint when TTS is enabled.

## Per-user preferences

Slash commands save their settings in `~/.openclaw/settings/tts.json`. To move the file,
set `OPENCLAW_TTS_PREFS`. To give agents separate files, set
`agents.entries.<id>.tts.prefsPath`. `openclaw doctor --fix` migrates the retired global
`tts.prefsPath`.

If the file is unreadable or contains malformed JSON, OpenClaw warns and uses the
configured defaults. Commands that change settings refuse until you repair the file or
its permissions.

| Stored field | Effect                                                                           |
| ------------ | -------------------------------------------------------------------------------- |
| `auto`       | Local auto-TTS override (`always`, `off`, …)                                     |
| `provider`   | Local primary provider override                                                  |
| `persona`    | Local persona override                                                           |
| `maxLength`  | Summary/truncation threshold (default `1500` chars, `/tts limit` range 100–4096) |
| `summarize`  | Summary toggle (default `true`)                                                  |

These override `tts` and `agents.entries.*.tts` on that host.
