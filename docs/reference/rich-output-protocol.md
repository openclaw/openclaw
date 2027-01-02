---
summary: "Rich output protocol for structured media, embeds, audio hints, and replies"
read_when:
  - Changing assistant output rendering in the Control UI
  - Debugging `[embed ...]`, structured media, reply, or audio presentation directives
title: "Rich output protocol"
---

Assistant output can carry these directives:

- `mediaUrl` / `mediaUrls` fields for attachments.
- `[[audio_as_voice]]` to send audio as a voice note.
- `[[reply_to_current]]` / `[[reply_to:<id>]]` to reply to a message.
- `[embed ...]` for rich content in the Control UI only.

## Media attachments

| Attachment     | Rule                                                                                                  |
| -------------- | ----------------------------------------------------------------------------------------------------- |
| Remote         | Public `https:` URLs only. `http:`, loopback, private, and internal hosts are rejected                |
| Local          | Absolute, workspace-relative, or `~/` paths. The agent's file-read policy and media type checks apply |
| Stored inbound | `media://inbound/<id>` from conversation history. The same checks apply                               |

In Control UI chat, relative paths start at the session's working directory. A missing file shows an attachment error. Files on another execution host must first be delivered as managed attachments.

<Warning>
Tools, plugins, browser output, message actions, and streaming block payloads must use structured attachment fields, not text commands. Reply payloads use `mediaUrl` / `mediaUrls`:

```json
{ "text": "Here is your image.", "mediaUrl": "/workspace/image.png" }
```

For `message(action=send)`, use `media` for one attachment or `attachments: [{media: ...}]` for several.
</Warning>

## Legacy `MEDIA:` lines

In automatic visible-reply mode, the model can put `MEDIA:` and the file reference on
their own line. The line can be plain, bold, italic, or in backticks. To show a
literal example, use a fenced or indented code block.

Valid automatic-mode assistant output:

```text
Here is the generated image.

MEDIA:/workspace/image.png
**MEDIA:/workspace/report.pdf**
`MEDIA:/workspace/clip.mp4`
```

These remain ordinary text and do not attach media:

```text
Example: **MEDIA:/workspace/image.png**
Here is your image: MEDIA:/workspace/image.png
```

Double-quote a reference when punctuation belongs to its path or URL, such as
`MEDIA:"https://example.com/video.mp4?token=ends,"`.

### WebChat commentary compatibility

In automatic mode, WebChat can also attach `MEDIA:` lines from the model's progress
messages while the task continues. A `before_message_write` hook can remove these
references but cannot add new ones. File-read policy and media checks still apply.

With `messages.visibleReplies: "message_tool"`, `MEDIA:` lines do not work. Use
`message(action=send)` with its attachment fields. See
[visible reply configuration](/gateway/config-agents/messages-and-talk#other-message-keys).

### Structured payloads and block streaming

With block streaming, send media in `mediaUrl` / `mediaUrls` fields. If the same URL
appears in a streamed block and in the final reply, OpenClaw delivers it once.

Markdown images stay text by default. A channel can choose to send them as media;
Telegram does.

## `[embed ...]`

Use `[embed ...]` to show rich content in the Control UI:

```text
[embed ref="cv_123" title="Status" /]
```

Rules:

- Only URL-backed embeds render: use `ref="..."` or `url="..."`. Inline HTML does not.
- Embeds render only in assistant messages.
- Links inside an embedded canvas do not open a new tab. Put them in the message text.
- `[view ...]` is not valid.

For a YouTube video, supply its URL directly:

```text
[embed url="https://www.youtube.com/watch?v=VIDEO_ID" title="Trailer" /]
```

The Control UI, iOS and Android show a thumbnail card and load the player when the user presses
**Play**. This works without `gateway.controlUi.allowExternalEmbedUrls`. In strict embed
mode the card shows a watch link instead. On other surfaces, use a normal YouTube link.
See [YouTube videos](/web/control-ui/chat#youtube-videos) for supported URLs and privacy.

## Stored rendering shape

An embed is stored in the assistant message as a `canvas` block:

```json
{
  "type": "canvas",
  "preview": {
    "kind": "canvas",
    "surface": "assistant_message",
    "render": "url",
    "viewId": "cv_123",
    "url": "/__openclaw__/canvas/documents/cv_123/index.html",
    "title": "Status",
    "preferredHeight": 320
  }
}
```

## Related

- [Hosted embeds](/web/control-ui/chat#hosted-embeds) - how the Control UI renders `[embed ...]` and its iframe sandbox policy
- [Typebox](/concepts/typebox)
