---
summary: "Matrix MessagePresentation metadata for OpenClaw-aware clients"
read_when:
  - Building Matrix clients that render OpenClaw rich responses
  - Debugging com.openclaw.presentation event content
title: "Matrix presentation metadata"
---

OpenClaw attaches normalized `MessagePresentation` metadata to outbound Matrix `m.room.message` events under the `com.openclaw.presentation` content key.

Stock Matrix clients keep rendering the plain text `body`. OpenClaw-aware clients can read the structured metadata and render native UI such as buttons, selects, context rows, and dividers.

## Event content

```json
{
  "msgtype": "m.text",
  "body": "Select model\n\nChoose model:\n- DeepSeek",
  "com.openclaw.presentation": {
    "version": 1,
    "type": "message.presentation",
    "title": "Select model",
    "tone": "info",
    "blocks": [
      {
        "type": "select",
        "placeholder": "Choose model",
        "options": [
          {
            "label": "DeepSeek",
            "value": "/model deepseek/deepseek-chat -s"
          }
        ]
      }
    ]
  }
}
```

- `version` is `1` and `type` is `"message.presentation"`. Ignore other versions, other `type` values, and unknown block types.
- `title` and `tone` (`info`, `success`, `warning`, `danger`, `neutral`) are optional hints.
- Buttons and select options can carry a typed `action` (`{ "type": "command", "command": "/..." }` or `{ "type": "callback", "value": "..." }`) alongside the legacy string `value`. Prefer `action` when both are present.

## Fallback behavior

OpenClaw always writes a readable plain text version into `body`. Keep it available for copy, search, notifications, and accessibility.

- `title`, `text`, and `context` content renders as plain lines.
- Buttons with a `command` action render as ``label: `/command` `` so the command stays copyable. Buttons with a `callback` action or only a legacy `value` render label-only so opaque callback values stay private; disabled buttons are always label-only. URL and web-app buttons render as `label: URL`.
- Select blocks render the placeholder (or `Options:`) as a heading plus label-only option lines.
- If nothing renders, for example a divider-only presentation, the body falls back to `---`.

## Supported blocks

The Matrix outbound adapter advertises native support for:

- `buttons`
- `select`
- `context`
- `divider`

`text` blocks appear in the fallback body. Ignore unknown fields and block types instead of failing the whole message.

## Interactions

Matrix has no button callbacks. To support a button or select, resolve its value (`action.command`, then `action.value`, then `value`) and send that value to the same room as a normal message, encrypted when the room is encrypted.

## Relationship to approval metadata

Approval prompts use `com.openclaw.approval`, which carries the approval state, decisions, and exec or plugin details. If an event has both keys, use the approval metadata.

## Media messages

OpenClaw sends one Matrix event per media URL, and splits long text across events. Caption text and presentation metadata are on the first event only.
