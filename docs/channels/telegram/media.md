---
summary: "3D previews, photo albums, voice notes, video notes, locations, venues, and stickers"
read_when:
  - Sharing a CAD render with alternate views and a Portal
  - Sending several photos as one Telegram album
  - Sending a voice note, video note, location, or venue
  - Enabling sticker sends and sticker search
title: "Telegram media and attachments"
sidebarTitle: "Media and attachments"
---

What OpenClaw can send to Telegram beyond text, and how inbound media reaches the agent.

## 3D previews

Open the viewer with the `portal` tool, then pass its returned `id` as `preview3d.portalId` (not a launch URL) to `message`. Attach the main render first. Each optional `views` label names the next image in order. Use a short caption and include the units in `dimensions`.

```json5
{
  action: "send",
  channel: "telegram",
  to: "123456789",
  message: "Enclosure",
  preview3d: {
    portalId: "p4321",
    dimensions: "80 × 45 × 20 mm",
    views: ["front", "side", "top"],
  },
  attachments: [
    { type: "image", media: "./renders/preview.png" },
    { type: "image", media: "./renders/front.png" },
    { type: "image", media: "./renders/side.png" },
    { type: "image", media: "./renders/top.png" },
  ],
}
```

For a single render, omit `views` and use `media` instead of `attachments`. Use PNG or JPEG files accessible to the sending agent. Only the render is sent initially. When inline buttons and message edits are allowed, tap **Front**, **Side**, or **Top** to replace it in place. Each alternate view must fit within 1 MB and the configured media limit. The Gateway keeps at most eight sets of alternate views in memory. View buttons expire after 15 minutes. If they expire or the Gateway restarts, ask for a fresh preview.

In eligible owner DMs, **Open 3D** opens just the viewer in the [Telegram Mini App](/channels/telegram/mini-app#open-a-3d-preview). The Portal needs a separate HTTPS origin reachable from your device. If the button expires, request a new preview or send `/controlui portal <id>`.

If the Mini App runtime is unavailable, owner DMs can receive a regular Control UI link instead. This link requires sign-in and can also appear in other DMs. With buttons off, check the photo caption. Groups receive no link. The preview does not publish the model, request a link preview, or change account settings.

A photo caption cannot contain rich blocks or a widget. If [rich messages or widgets](/channels/telegram/rich-messages) are enabled, send a separate `<details>` block for longer specifications or use `show_widget` for a small diagram. Telegram widgets cannot fetch the model. Keep the interactive viewer in the Portal.

## Media and attachments

<AccordionGroup>
  <Accordion title="Photo albums, audio, video, and stickers">
    ### Photo albums

    Send multiple image attachments in one `message` tool call. OpenClaw groups consecutive photos into Telegram albums of up to 10 images, in their original order. Automatic replies with multiple photos use the same grouping. A single photo, including a final remainder of one, is sent separately.

```json5
{
  action: "send",
  channel: "telegram",
  to: "123456789",
  message: "Trip photos",
  attachments: [
    { type: "image", media: "https://example.com/photo-1.jpg" },
    { type: "image", media: "https://example.com/photo-2.jpg" },
  ],
}
```

    The caption goes on the first photo. Text that exceeds the caption limit follows the album as a separate message. Photos sent as documents, other media types, and messages with inline buttons keep separate sends so their existing controls and delivery behavior are preserved.

    Media captions use Telegram HTML rather than rich message blocks. Rich lists become separate marker lines (including nested lists and checkboxes), and asides become blockquotes. HTML checkbox input types are case-insensitive. Caption edits use the same rendering; a plain-text retry keeps the visible text without counting formatting markers against the caption limit. Code examples keep their literal tags.

    ### Audio messages

    Telegram distinguishes voice notes from audio files. Default: audio-file behavior; tag `[[audio_as_voice]]` in the agent reply to force a voice-note send. Inbound voice-note transcripts reach the agent quoted under a machine-transcription label, with the same sender and authority as a typed message; mention detection uses the raw transcript so mention-gated voice messages keep working.

    When `ffprobe` is installed, OpenClaw includes the duration for OGG/Opus, MP3, and M4A uploads so Telegram can display it correctly. If duration probing fails, the upload still proceeds without duration metadata.

```json5
{
  action: "send",
  channel: "telegram",
  to: "123456789",
  media: "https://example.com/voice.ogg",
  asVoice: true,
}
```

    ### Video messages

    Telegram distinguishes video files from video notes. Video notes do not support captions; provided message text sends separately.

```json5
{
  action: "send",
  channel: "telegram",
  to: "123456789",
  media: "https://example.com/video.mp4",
  asVideoNote: true,
}
```

    ### Locations and venues

    Use the existing `send` action with one standalone `location` object. Coordinates send a native pin; adding both `name` and `address` sends a native venue card. Location sends cannot be combined with message text or media.

```json5
{
  action: "send",
  channel: "telegram",
  to: "123456789",
  location: {
    latitude: 48.858844,
    longitude: 2.294351,
    accuracy: 12,
    name: "Eiffel Tower",
    address: "Champ de Mars, Paris",
  },
}
```

    ### Stickers

    Inbound: static WEBP is downloaded and processed (placeholder `<media:sticker>`). When sticker media is unavailable, including animated TGS and video WEBM, OpenClaw uses the sticker's emoji as the message text. If no emoji is available, it uses `<media:sticker>`. Cached descriptions take precedence over this fallback.

    Sticker context fields: `Sticker.emoji`, `Sticker.setName`, `Sticker.fileId`, `Sticker.fileUniqueId`, `Sticker.cachedDescription`. Descriptions are cached in OpenClaw SQLite plugin state to reduce repeated vision calls.

    Sticker descriptions use the configured `agents.defaults.imageModel` before shared automatic image-model selection, including the provider's MiniMax image routing. The sticker description uses one selected model and does not try the configured fallback list if that model fails. A failed description is not cached; general media analysis can still run separately with its normal fallback handling.

    Enable sticker actions:

```json5
{
  channels: {
    telegram: {
      actions: {
        sticker: true,
      },
    },
  },
}
```

    Send:

```json5
{
  action: "sticker",
  channel: "telegram",
  to: "123456789",
  fileId: "CAACAgIAAxkBAAI...",
}
```

    Search cached stickers:

```json5
{
  action: "sticker-search",
  channel: "telegram",
  query: "cat waving",
  limit: 5,
}
```

  </Accordion>
</AccordionGroup>

## Inbound attachments that fail to download

A message's attachments (all photos of an album, all items of a forwarded burst) share two minutes for Telegram's `getFile` lookups and downloads, and replied-to media gets two more. If an attachment fails or runs out of time, OpenClaw still delivers the message: the agent sees the text with `[media unavailable: download failed]`, and the chat gets "⚠️ Failed to download media. Please try again." Messages sent after it in the same chat or topic are not held behind the failed attachment. In an album, the other photos still arrive. A message interrupted by a Gateway shutdown is replayed after restart instead.
