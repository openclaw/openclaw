---
name: openai-whisper-api
description: "OpenAI Audio Transcriptions API via curl using gpt-transcribe."
homepage: https://platform.openai.com/docs/guides/speech-to-text
metadata:
  {
    "openclaw":
      {
        "emoji": "🌐",
        "requires": { "bins": ["curl", "node"], "env": ["OPENAI_API_KEY"] },
        "primaryEnv": "OPENAI_API_KEY",
        "install":
          [
            {
              "id": "brew",
              "kind": "brew",
              "formula": "curl",
              "bins": ["curl"],
              "label": "Install curl (brew)",
            },
          ],
      },
  }
---

# OpenAI transcriptions API

Transcribe audio through `/v1/audio/transcriptions`. For a trusted compatible endpoint, set `OPENAI_BASE_URL` including its API prefix (usually `/v1`). The script sends the recording and bearer credential there.

## Quick start

```bash
"{baseDir}/scripts/transcribe.sh" /path/to/audio.m4a
```

Defaults:

- Model: `gpt-transcribe` on hosted OpenAI (`gpt-4o-transcribe` when `OPENAI_BASE_URL` targets a custom compatible endpoint; pass `--model` to override).
- Output: replaces the input filename extension with `.txt` (e.g. `audio.m4a` → `audio.txt`). Use `--out` to select another path.

## Useful flags

```bash
"{baseDir}/scripts/transcribe.sh" /path/to/audio.ogg --model gpt-transcribe --out /tmp/transcript.txt
"{baseDir}/scripts/transcribe.sh" /path/to/audio.m4a --language en
"{baseDir}/scripts/transcribe.sh" /path/to/audio.m4a --prompt "Speaker names: Peter, Daniel"
"{baseDir}/scripts/transcribe.sh" /path/to/audio.m4a --json --out /tmp/transcript.json
"{baseDir}/scripts/transcribe.sh" /path/to/audio.ogg --model gpt-4o-transcribe-diarize --json
```

Notes:

- Supported upload formats include `mp3`, `mp4`, `mpeg`, `mpga`, `m4a`, `wav`, `webm`.
- 25 MB upload limit on the hosted API.
- For `gpt-transcribe`, `--language` sends OpenAI's `languages[]` field and requests `json` (extracting `.text` unless `--json` is set).
- Speaker labels currently use legacy `gpt-4o-transcribe-diarize`, which OpenAI shuts down on February 26, 2027 (along with `whisper-1`, `gpt-4o-transcribe`, and `gpt-4o-mini-transcribe`); the script sends `chunking_strategy=auto` and rejects `--prompt`.

## API key

Set `OPENAI_API_KEY`, or configure it in the active OpenClaw config file (`$OPENCLAW_CONFIG_PATH`, default `~/.openclaw/openclaw.json`). Optionally set `OPENAI_BASE_URL`:

```json5
{
  skills: {
    entries: {
      "openai-whisper-api": {
        apiKey: "OPENAI_KEY_HERE",
      },
    },
  },
}
```
