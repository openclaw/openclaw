---
summary: "How Markdown in replies appears on each channel, table and link settings, and how to write a channel formatter"
read_when:
  - A table, link, or quote looks wrong on a channel
  - You are changing markdown formatting or chunking for outbound channels
  - You are adding a new channel formatter or style mapping
  - You are debugging formatting regressions across channels
title: "Markdown formatting"
---

<a id="pipeline" />
<a id="chunking-rules" />
<a id="link-policy" />

Agents write replies in Markdown. OpenClaw converts them to each channel's own format,
and keeps formatting intact when it splits a long message.

| Channel  | Formatting                                                                                                    | Links                                                     |
| -------- | ------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| Matrix   | HTML, including tables                                                                                        | HTML links                                                |
| Signal   | Plain text with style ranges                                                                                  | `label (url)`, or just the URL when the label is the same |
| Slack    | mrkdwn (`*bold*`, `_italic_`, `` `code` ``)                                                                   | `<url\|label>`                                            |
| Telegram | HTML (`<b>`, `<i>`, `<s>`, `<code>`, `<pre><code>`, `<tg-spoiler>`). Tables and headings need `richMessages`. | `<a href="url">label</a>`                                 |
| WhatsApp | WhatsApp style markers                                                                                        | -                                                         |

Google Chat links become `<url|label>`, or `label (url)` when the label has formatting.

## Table handling

`markdown.tables` controls how a channel converts Markdown tables, per
channel and optionally per account:

| Mode      | Behavior                                                                |
| --------- | ----------------------------------------------------------------------- |
| `code`    | Render as an aligned ASCII table inside a code block (fallback default) |
| `bullets` | Convert each row into `label: value` bullet points                      |
| `block`   | Keep native tables where the channel supports them; otherwise `code`    |
| `off`     | Send the table text unchanged                                           |

Defaults: `block` for Matrix and Telegram, `off` for Mattermost, `bullets` for Signal and
WhatsApp, and `code` for all others. On Telegram, `block` acts as `code` unless the
account has `richMessages` on.

```json5
{
  channels: {
    discord: {
      markdown: { tables: "code" },
      accounts: {
        work: {
          markdown: { tables: "off" },
        },
      },
    },
  },
}
```

In `bullets` mode, Discord and Matrix keep images with empty labels.
Matrix shows the HTTP or HTTPS address in formatted messages when the label
has no visible text. For other image sources, Matrix shows `[Image]`.

## Spoilers

`||spoiler||` works on Matrix, Signal and Telegram. Matrix replaces hidden text
with `[Spoiler]` in the plain message body. Other channels show the markup as plain text.

## Collapsible details

`<details><summary>Label</summary>` becomes a collapsible section in the Control UI and
on Telegram accounts with `richMessages: true`. Other channels show the label in bold,
followed by the full text.

## Adding or updating a channel formatter

This section is for people who write channel plugins. OpenClaw parses Markdown into an
intermediate representation (IR): plain text plus style and link ranges.

1. **Parse once** with `markdownToIR(...)`, passing channel-appropriate
   options (`autolink`, `headingStyle`, `blockquotePrefix`, `tableMode`).
2. **Render** with `renderMarkdownWithMarkers(...)` and a style-marker map (or
   custom style-range logic for transports like Signal).
3. **Chunk** with `chunkMarkdownIR(...)` or
   `renderMarkdownIRChunksWithinLimit(...)`. The latter returns the measured
   `rendered` payload; use it directly instead of rendering the source again.
4. **Wire the adapter** to call the new chunker and renderer from the
   outbound send path.
5. **Test** with format tests plus an outbound delivery test if the channel
   chunks.

To replace or insert text before you render it, use `applyMarkdownTextEdits(text, edits)`
from `openclaw/plugin-sdk/text-chunking`. It returns the new `text`, and `mapOffset` to
convert old positions.

### Images without visible labels

These options in `openclaw/plugin-sdk/text-chunking` let your formatter handle
images whose labels have no visible text. You can also import
`convertMarkdownTables` from `openclaw/plugin-sdk/markdown-table-runtime`.

| Function                               | Option                                        | Type    | Default        | Effect                                                                                           |
| -------------------------------------- | --------------------------------------------- | ------- | -------------- | ------------------------------------------------------------------------------------------------ |
| `convertMarkdownTables`                | `preserveImageMarkdown` in the third argument | boolean | `false`        | In `bullets` mode, keep the original image Markdown even when the cell would otherwise be empty. |
| `markdownToIR`, `markdownToIRWithMeta` | `emptyImageText`                              | string  | No replacement | Insert the supplied text for an empty image label. Visible labels keep their text.               |

Use `preserveImageMarkdown` only if the channel can display the image or its
address. A formatter that strips image Markdown can leave an empty bullet.
Matrix uses `emptyImageText: "[Image]"` when it hides spoilers in the plain
message body.

### IR example

Input Markdown:

```markdown
Hello **world** - see [docs](https://docs.openclaw.ai).
```

IR (schematic):

```json
{
  "text": "Hello world - see docs.",
  "styles": [{ "start": 6, "end": 11, "style": "bold" }],
  "links": [{ "start": 19, "end": 23, "href": "https://docs.openclaw.ai" }]
}
```

## Common gotchas

- Keep Slack tokens (`<@U123>`, `<#C123>`, `<https://...>`) when you escape text.
- Escape text outside tags for Telegram.
- IR and Signal style ranges use UTF-16 offsets.
- Keep the last newline in a code block, so that the closing fence is on its own line.
- OpenClaw removes `<final>` tags from replies. To show the tag itself, put it in inline
  code or a code block.

## Related

<CardGroup cols={2}>
  <Card title="Streaming and chunking" href="/concepts/streaming" icon="bars-staggered">
    Outbound streaming behavior, chunk boundaries, and channel-specific delivery.
  </Card>
  <Card title="System prompt" href="/concepts/system-prompt" icon="message-lines">
    What the model sees before the conversation, including injected workspace files.
  </Card>
</CardGroup>
