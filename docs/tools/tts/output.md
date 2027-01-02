---
summary: "Per-channel audio formats, transcoding, and what Auto-TTS sends"
title: "Text-to-speech output and Auto-TTS behavior"
read_when:
  - You need the audio format a channel receives
  - You are debugging voice-note delivery or transcoding
  - You want to know when Auto-TTS summarizes or truncates a reply
---

## Output formats

| Target                                | Format                                                                                                |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Feishu / Matrix / Telegram / WhatsApp | Voice notes prefer **Opus** (`opus_48000_64` from ElevenLabs, `opus` from OpenAI).                    |
| Other channels                        | **MP3** (`mp3_44100_128` from ElevenLabs, `mp3` from OpenAI).                                         |
| Talk / telephony                      | Provider-native **PCM** (Inworld 22050 Hz, Google 24 kHz), or `ulaw_8000` from Gradium for telephony. |

Generated audio is saved with your other media and removed by normal media cleanup. See
[Media playback](/nodes/media-playback) for player formats and limits.

### Conversion with ffmpeg

Install `ffmpeg` on the Gateway host when a channel must convert the provider's audio to
Opus. If conversion fails, Feishu sends the original audio as a file. WhatsApp has no
fallback, so the send fails.

| Provider          | Audio file                                                            | Voice note                | Telephony              |
| ----------------- | --------------------------------------------------------------------- | ------------------------- | ---------------------- |
| Google Gemini     | WAV                                                                   | Opus (needs `ffmpeg`)     | PCM, 24 kHz            |
| Gradium           | WAV                                                                   | Opus                      | `ulaw_8000`, 8 kHz     |
| Inworld           | MP3                                                                   | Opus                      | PCM, 22050 Hz          |
| Local CLI         | Configured `outputFormat`                                             | Opus (needs `ffmpeg`)     | PCM, 16 kHz (`ffmpeg`) |
| Microsoft         | `outputFormat`, default `audio-24khz-48kbitrate-mono-mp3`             | Same as the audio file    | Not supported          |
| MiniMax           | MP3, 32 kHz                                                           | Opus (needs `ffmpeg`)     | Not supported          |
| OpenAI            | MP3, or `responseFormat`                                              | Opus, or `responseFormat` | PCM, 24 kHz            |
| Vercel AI Gateway | Upstream model's format (MP3 for `openai/tts-1`), or `responseFormat` | Opus (needs `ffmpeg`)     | Not supported          |
| xAI               | MP3, or `wav`, `pcm`, `mulaw`, `alaw`                                 | MP3                       | PCM, 24 kHz            |
| Xiaomi MiMo       | MP3, or WAV                                                           | Opus (needs `ffmpeg`)     | Not supported          |

- **Microsoft:** the service does not support every format. If the configured one fails, OpenClaw retries with MP3. For guaranteed Opus voice messages, use OpenAI or ElevenLabs. With the default English voice, mostly Chinese, Japanese, or Korean text uses `zh-CN-XiaoxiaoNeural`.
- **OpenAI:** a `responseFormat` that does not work for voice notes may arrive as an audio file.
- **Vercel AI Gateway:** OpenClaw detects the format from the returned bytes. Headerless formats such as `pcm` are not requested for voice notes, because `ffmpeg` cannot decode them; the upstream default container is used instead.

## Auto-TTS behavior

When `tts.auto` is on, OpenClaw speaks replies, except:

- Replies to slash commands and plugin commands. `/tts audio` and `/tts latest` still send audio.
- Replies that already contain media.
- Replies under 10 characters.
- Replies that are mostly fenced code.

With `mode: "final"`, audio is sent after the text is complete. On Telegram, the text
becomes the caption of the voice note, and text beyond the caption limit follows as a
message. Telegram therefore holds the text until the audio is ready, except in `tagged`
mode. If the audio fails, the text is sent alone.

Text inside `[[tts:text]]` is only spoken, never shown.

### Long replies

If a reply is longer than `maxLength` (default 1,500 characters):

- **Summary on** (default): OpenClaw summarizes it to about `maxLength` characters with `summaryModel` (or `agents.defaults.model.primary`), then speaks the summary.
- **Summary off or failed:** OpenClaw cuts the text at `maxLength` and speaks that.

The full text is still sent. See [Per-user preferences](/tools/tts/commands#per-user-preferences)
for both settings.
