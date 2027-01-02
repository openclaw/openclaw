---
summary: "Send and receive images, audio, video, and documents: CLI options, WhatsApp rules, templates, and limits"
read_when:
  - Modifying media pipeline or attachments
title: "Image and media support"
---

This page covers media that you send with `openclaw message send --media`, media in agent replies, and inbound media. For players in the Control UI and native apps, see [Media playback](/nodes/media-playback).

## CLI Surface

`openclaw message send --target <dest> --media <path-or-url> [--message <caption>]`

- `--media <path-or-url>` — attach an image, audio, video, or document from a local path or URL. The caption is optional.
- `--gif-playback` — treat video media as GIF playback (WhatsApp only).
- `--force-document` — avoid compression by the channel. On Slack it keeps the original image. On Telegram and WhatsApp it sends images, GIFs, and videos as documents. On WhatsApp it also sends audio as a document.
- `--reply-to <id>`, `--thread-id <id>`, `--pin`, `--silent` — same as for text messages.
- `--dry-run` — print the resolved payload and skip sending.
- `--json` — print the result as JSON: `{ action, channel, dryRun, handledBy, messageId?, payload }`.

## Message tool attachment metadata

For `buffer` attachments, `contentType` wins over `mimeType`, and both win over the type in a data URL. For `reply`, `sendAttachment`, `upload-file`, and `setGroupIcon`, the top-level type also wins over the type in `attachments[]`. Explicit filenames are kept.

## WhatsApp Web channel behavior

`channels.whatsapp.mediaMaxMb` (default 50MB) limits every type of media.

- **Images** are optimized to fit the limit. Opaque images become JPEG, at most 2048px on the long side. Images with transparency stay PNG. A JPEG, PNG, or WebP that is already small enough is sent unchanged.
- **GIFs and animated WebP** are sent unchanged, or rejected if too large.
- **Audio** is sent as a voice note. OpenClaw converts it to Opus/OGG with `ffmpeg`, up to 20 minutes, unless it is already OGG or Opus. With `--force-document`, the original file is sent as a document instead.
- **Video** is sent unchanged. To loop it like a GIF, send an MP4 with `--gif-playback` (`gifPlayback: true`).
- **Documents** keep their filename when available.

## Auto-Reply Pipeline

- A reply can carry `text`, `mediaUrl`, and `mediaUrls`. Several files are sent one at a time.
- Image syntax inside code stays as text. It is not sent as an attachment.

## Inbound Media To Commands

- OpenClaw saves inbound media to a local file and sets these template variables:
  - `{{AttachmentUrl}}` — original URL or provider reference.
  - `{{AttachmentPath}}` — local file path.
  - `{{AttachmentContentType}}` — MIME content type.
  - `{{AttachmentDir}}` — directory containing the local path.
  - `{{AttachmentIndex}}` — attachment number, starting at zero.
- By default, OpenClaw keeps these files. To remove old ones automatically, set `attachments.ttlHours` (1-168). Files that a turn is using are not removed.
- When file tools are limited to the workspace, or the session has its own Docker sandbox, the files are placed inside the workspace, for example at `media/inbound/<filename>`. Sessions that share a workspace can find each other's files; use separate sandboxes to isolate them.
- If you tighten [session permissions](/gateway/permission-modes) and the agent can no longer read a file, attach it again.
- `{{MediaPath}}`, `{{MediaUrl}}`, `{{MediaType}}`, and `{{MediaDir}}` are deprecated aliases for the `{{Attachment*}}` names; migrate to the new names. See [Media legacy projection](/plugins/sdk-migration/compatibility-policy#media-legacy-projection).
- [Media understanding](/nodes/media-understanding) can replace media with an `[Image]`, `[Audio]`, or `[Video]` text block before the agent runs. By default it handles only the first attachment of each type.

## Limits and errors

If file pickup rejects a hardlinked attachment, export it as a new standalone file
from its source app into an allowed media folder, then send the exported file.
Granting more directory permissions does not resolve a hardlink refusal. Other
eligible attachments in the same reply can still be sent.

**Sending on WhatsApp:** `channels.whatsapp.mediaMaxMb` (default 50MB) applies to every type. Media that is too large or cannot be read logs an error, and the reply is skipped.

**Default limits by type,** when the channel sets none: 16MB for audio and video, and 100MB for documents.

**Media understanding:**

| Type  | Default limit | Setting                      |
| ----- | ------------- | ---------------------------- |
| Image | 10MB          | `tools.media.image.maxBytes` |
| Audio | 20MB          | `tools.media.audio.maxBytes` |
| Video | 50MB          | `tools.media.video.maxBytes` |

An entry in `tools.media.models[]` can set its own `maxBytes`. Media above the limit is not described, but the agent still replies.

`agents.defaults.imageQuality` applies only to the image tool.

## Related

- [Camera capture](/nodes/camera)
- [Media understanding](/nodes/media-understanding)
- [Media playback](/nodes/media-playback)
- [Audio and voice notes](/nodes/audio)
