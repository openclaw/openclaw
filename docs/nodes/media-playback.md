---
summary: "Inline audio and video playback across the Control UI and native apps"
read_when:
  - Playing or troubleshooting audio and video attachments in chat
  - Comparing media format support across OpenClaw clients
  - Debugging playback metadata, transcoding, or codec availability
title: "Media playback"
---

OpenClaw chat clients play audio clips and video attachments from the assistant inline. The Gateway can convert formats that not every client plays.

This page covers playback only. See [Image and media support](/nodes/images) for sending media to channels, [Media understanding](/nodes/media-understanding) for transcripts and descriptions, and [Talk mode](/nodes/talk) for live voice. For large videos that you upload in the Control UI, see [video preparation](/web/control-ui/chat#video-preparation-compatibility).

## Client support

| Client          | Notes                                                                                                                                                               |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Control UI      | Audio cards with play, seek, and download, plus native video controls. Space plays or pauses; Left/Right seek by five seconds. Only one audio card plays at a time. |
| iOS and macOS   | Press **Play** to load and start audio. Leaving the attachment stops it. With a pinned TLS certificate, video downloads before it plays.                            |
| Android         | Loads audio on demand and streams video. Playback needs a connection, even for messages that you can read offline.                                                  |
| Linux companion | Formats depend on GStreamer. See [Linux media codecs](/platforms/linux#media-codecs).                                                                               |

<a id="audio-previews-and-loading" />

## Portable formats

These formats play in every client. OpenClaw converts the others that it recognizes:

| Kind  | Plays everywhere                                                                            | Converted when possible                                            | Converted to                                             |
| ----- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ | -------------------------------------------------------- |
| Audio | MP3; AAC in M4A/MP4; PCM WAV                                                                | AAC, AIFF, AMR/AMR-WB, CAF, FLAC, Ogg/Opus/Vorbis, WebM audio, WMA | AAC in M4A (`audio/mp4`)                                 |
| Video | H.264 MP4/M4V with a portable profile and 4:2:0 pixel format; AAC or MP3 audio when present | AVI, FLV, Matroska/MKV, QuickTime/MOV, WebM, ASF, WMV              | H.264/AAC MP4 with 4:2:0 pixel format, at most 1920×1080 |

## Lazy playback renditions

OpenClaw converts a file the first time a client plays it. The Control UI shows **Preparing playback** meanwhile. If conversion is not possible, you get the original file and can still download it. Sources can be up to 20 minutes long. Converted copies are kept for seven days, independently of `attachments.ttlHours`.

For custom clients: both Gateway media routes, `/api/chat/media/outgoing/.../full` and the Control UI assistant-media route, accept `?playback=1`. While the copy is being prepared, the route returns HTTP `202` with `{ "status": "preparing" }`; retry, or check with `HEAD`. Attachment metadata can report `playback: "native"` or `playback: "transcode"`. Images and documents are always served as the original file.

## Managed attachments and access

To attach a local file in an assistant reply, put `MEDIA:/absolute/path/movie.mp4` on its own line. The session must be allowed to read that path. For an app or development server, use a [portal](/gateway/portals) instead.

Remote `MEDIA:` references must be public HTTPS URLs without credentials. A rejected reference shows an error in the chat. `MEDIA:` inside a sentence or a code block stays as text.

For custom clients, `artifacts.download` returns the file as base64 or as a short-lived URL. Do not store that URL; request a new one when needed. Resolve it against the Gateway URL, including any path prefix from a reverse proxy. For example, a Gateway at `wss://gateway.example/openclaw` serves media under `https://gateway.example/openclaw/api/chat/media/outgoing/`.

These URLs support:

- `Range` requests with HTTP `206 Partial Content` for seeking
- `ETag` and `If-Range` for resuming downloads of managed originals
- `HEAD` requests

Local assistant files and converted copies do not support `If-Range`; such a request returns the full file.

## Metadata and limits

Chat attachments may include `sizeBytes`, `durationMs`, `width`, and `height`. Duration and video dimensions need `ffprobe` on the Gateway host. Missing values do not block playback.

Assistant attachments in the Control UI have these limits per file:

| Kind        | Maximum size |
| ----------- | -----------: |
| Image       |       12 MiB |
| Local audio |        4 GiB |
| Local video |        4 GiB |

Channels have their own limits. For transcription and description, see [Limits and errors](/nodes/images#limits-and-errors).

## Troubleshooting

### Duration or dimensions are missing

Check that `ffprobe` is on the `PATH` of the Gateway host:

```bash
ffprobe -version
```

Playback can still work without it.

### A recognized format downloads instead of playing

Check both tools on the Gateway host:

```bash
ffmpeg -version
ffprobe -version
```

Without them, or when the file cannot be converted, OpenClaw serves the original.

### Playback stays in preparing state

Wait briefly and retry. Files longer than 20 minutes or in an unsupported format are not converted.

### Linux reports a codec error

See [Linux media codecs](/platforms/linux#media-codecs).

### Android shows a media row while offline

That is expected. The message is saved on the phone, but the media is not. Reconnect, then play it again.

## Related

- [Image and media support](/nodes/images)
- [Audio and voice notes](/nodes/audio)
- [Media overview](/tools/media-overview)
- [Text to speech](/tools/tts)
- [Linux app](/platforms/linux)
