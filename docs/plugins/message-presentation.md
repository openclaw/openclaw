---
summary: "Semantic message cards, charts, tables, controls, fallback text, and delivery hints for channel plugins"
title: "Message presentation"
read_when:
  - Adding or modifying message card, chart, table, button, or select rendering
  - Building a channel plugin that supports rich outbound messages
  - Changing message tool presentation or delivery capabilities
  - Debugging provider-specific card/block/component rendering regressions
---

Message presentation is OpenClaw's shared contract for rich outbound chat UI. Agents, CLI commands, approval flows, and plugins describe the message once, and each channel plugin renders the best native shape it can.

Do not add provider-native fields to the shared message tool by default. A native extension requires explicit maintainer approval, a channel-owned schema, documented cross-channel behavior, and capabilities that `presentation` cannot express. Discord `components` is the approved built-in exception for modal forms, media galleries, file blocks, sections with accessories, and styled containers.

## Contract

```ts
import type {
  MessagePresentation,
  ReplyPayloadDelivery,
} from "openclaw/plugin-sdk/interactive-runtime";
```

```ts
type MessagePresentation = {
  title?: string;
  /** Link the title opens. */
  titleUrl?: string;
  tone?: "neutral" | "info" | "success" | "warning" | "danger";
  blocks: MessagePresentationBlock[];
};

type MessagePresentationBlock =
  | { type: "text"; text: string }
  | { type: "context"; text: string }
  | { type: "divider" }
  | { type: "buttons"; buttons: MessagePresentationButton[] }
  | { type: "select"; placeholder?: string; options: MessagePresentationOption[] }
  | {
      type: "chart";
      chartType: "pie";
      title: string;
      segments: Array<{ label: string; value: number }>;
    }
  | {
      type: "chart";
      chartType: "bar" | "area" | "line";
      title: string;
      categories: string[];
      series: Array<{ name: string; values: number[] }>;
      xLabel?: string;
      yLabel?: string;
    }
  | {
      type: "table";
      caption: string;
      headers: string[];
      rows: Array<Array<string | number>>;
      rowHeaderColumnIndex?: number;
    };

type MessagePresentationAction =
  | { type: "command"; command: string }
  | { type: "callback"; value: string }
  | {
      type: "approval";
      approvalId: string;
      approvalKind: "exec" | "plugin";
      decision: "allow-once" | "allow-always" | "deny";
    }
  | {
      type: "question";
      questionId: string;
      optionValue: string;
    }
  | {
      type: "question";
      questionId: string;
      intent: "custom-input";
    }
  | { type: "url"; url: string }
  | {
      type: "web-app";
      url: string;
      widgetId?: string;
    }
  | {
      type: "web-app";
      url?: string;
      widgetId: string;
    };

type MessagePresentationButton = {
  label: string;
  action?: MessagePresentationAction;
  /** Legacy callback value. Prefer action for new controls. */
  value?: string;
  /** @deprecated Use an action with type "url". */
  url?: string;
  /** @deprecated Use an action with type "web-app". */
  webApp?: { url: string };
  /** @deprecated Use an action with type "web-app". */
  web_app?: { url: string };
  priority?: number;
  disabled?: boolean;
  reusable?: boolean;
  style?: "primary" | "secondary" | "success" | "danger";
};

type MessagePresentationOption = {
  label: string;
  action?: Extract<MessagePresentationAction, { type: "command" | "callback" }>;
  /** Legacy callback value. Prefer action for new controls. */
  value?: string;
};

type ReplyPayloadDelivery = {
  pin?:
    | boolean
    | {
        enabled: boolean;
        notify?: boolean;
        required?: boolean;
      };
};
```

### Button actions

| `action.type` | Behavior                                                                                                                                                                                                |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `command`     | Runs a native slash command through core's command path.                                                                                                                                                |
| `callback`    | Carries opaque data through the channel's interaction path. Channels must not treat it as a slash command.                                                                                              |
| `approval`    | Identifies a durable operator approval, its `exec` or `plugin` kind, and the decision. Channels resolve it through the approval service; they must not parse `/approve` text or infer kind from the ID. |
| `question`    | One choice for a live OpenClaw question. Runtime-authored only; agents and plugins must not create question IDs. `intent: "custom-input"` switches to a free-text answer.                               |
| `url`         | Opens a normal link.                                                                                                                                                                                    |
| `web-app`     | Opens a channel-native web app. Set `url`, or `widgetId` for an OpenClaw-hosted widget; at least one is required. With both, a channel can prefer the hosted widget.                                    |

A tap sends a command or value as the tapper's own input. The `message` action therefore refuses a control whose text carries an `/exec` directive that sets `security=full` or `ask=off`. Directives that tighten exec settings still send.

**Agent-owned callbacks.** When an agent or operator authors a callback through a `message` action, core marks the value. A plugin interactive handler registered for the namespace gets the tap first, without the mark. Otherwise the agent receives `callback_data: <value>`, without expiry. Channels decode it with `agentControlText(data)` from `openclaw/plugin-sdk/interactive-runtime`, which returns `undefined` for other values. The mark uses 2 bytes of the channel's value limit. Official plugins on the 2026.11.12 stable line import the same helpers from the JavaScript-only `openclaw/plugin-sdk/agent-control-runtime`, which stays available.

**Questions by channel.** Other question shapes show label text, and users can answer in plain text. Always state the free-text route in visible text.

| Channel        | Choice buttons                                                  | After the question ends                                                                 |
| -------------- | --------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Telegram       | Yes, plus **Other…** with Force Reply for free text             | Message is edited and its actions removed                                               |
| Discord, Slack | Yes                                                             | Message is edited and its actions removed                                               |
| Mattermost     | Yes                                                             | Buttons stay unless that click answered it; later or denied clicks get private feedback |
| LINE           | Direct chats only, up to four controls per card; text elsewhere | Message cannot be edited; a later tap gets a notice                                     |

The built-in [`ask_user`](/tools/ask-user) tool is available only on Discord, Slack, Telegram, and WebChat.

### Other button fields

| Field                               | Behavior                                                                                                                                  |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `label`                             | Required. Also used in text fallback.                                                                                                     |
| `style`                             | Advisory. Map unsupported styles to a safe default; do not fail the send.                                                                 |
| `priority`                          | When action limits force drops, higher-priority buttons are kept first. Otherwise authored order is preserved.                            |
| `disabled`                          | Needs `supportsDisabled`; otherwise the button becomes label-only text, even with a `command` action.                                     |
| `reusable`                          | Keeps the action available after use, where supported. Use it for safe repeats such as refresh, not for approvals or destructive actions. |
| `value`, `url`, `webApp`, `web_app` | Legacy inputs, still accepted. Use `action` in new code.                                                                                  |

### Selects, charts, and tables

| Block  | Rules                                                                                                                                                                                                                                 |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Select | `options[].action` accepts only `command` or `callback`; `options[].value` is legacy. `placeholder` is advisory.                                                                                                                      |
| Chart  | `pie` requires positive segment values. `bar`, `area`, and `line` need one finite value per category in every series, in order. Category labels and series names must be unique.                                                      |
| Table  | `caption` is required and non-empty. `headers` needs at least one unique, non-empty label, and `rows` at least one row with one cell per header. Cells are non-empty strings or finite numbers. `rowHeaderColumnIndex` is zero-based. |

Invalid chart and table blocks are dropped, not repaired. The `message` tool rejects the whole send when a table has no `caption`.

Native charts and tables are opt-in through `presentationCapabilities.charts` and `presentationCapabilities.tables`. Other channels receive all the data as plain text:

```text
Open pipeline (table)
- Account: Acme; Stage: Won; ARR: 125000
- Account: Globex; Stage: Review; ARR: 82000
```

There is no separate `report` type. Compose a report from `title`, `tone`, and blocks.

## Producer examples

Card with buttons:

```json
{
  "title": "Deploy approval",
  "tone": "warning",
  "blocks": [
    { "type": "text", "text": "Canary is ready to promote." },
    { "type": "context", "text": "Build 1234, staging passed." },
    {
      "type": "buttons",
      "buttons": [
        {
          "label": "Approve",
          "action": { "type": "callback", "value": "deploy:approve" },
          "style": "success"
        },
        {
          "label": "Decline",
          "action": { "type": "callback", "value": "deploy:decline" },
          "style": "danger"
        }
      ]
    }
  ]
}
```

For a link button, use `{ "type": "url", "url": "https://example.com/release" }` as the action. For a Telegram Mini App, use `{ "type": "web-app", "url": "https://example.com/app" }`.

Select menu, chart, and table blocks:

```json
{
  "title": "Pipeline report",
  "tone": "info",
  "blocks": [
    {
      "type": "select",
      "placeholder": "Environment",
      "options": [
        { "label": "Canary", "action": { "type": "callback", "value": "env:canary" } },
        { "label": "Production", "action": { "type": "callback", "value": "env:prod" } }
      ]
    },
    {
      "type": "chart",
      "chartType": "line",
      "title": "Quarterly revenue",
      "categories": ["Q1", "Q2", "Q3"],
      "series": [
        { "name": "Product", "values": [120, 145, 138] },
        { "name": "Services", "values": [80, 95, 104] }
      ],
      "xLabel": "Quarter",
      "yLabel": "Revenue"
    },
    {
      "type": "table",
      "caption": "Open pipeline",
      "headers": ["Account", "Stage", "ARR"],
      "rows": [
        ["Acme", "Won", 125000],
        ["Globex", "Review", 82000]
      ],
      "rowHeaderColumnIndex": 0
    }
  ]
}
```

CLI send, and a pinned send:

```bash
openclaw message send --channel slack \
  --target channel:C123 \
  --message "Deploy approval" \
  --presentation '{"title":"Deploy approval","tone":"warning","blocks":[{"type":"text","text":"Canary is ready."},{"type":"buttons","buttons":[{"label":"Approve","action":{"type":"callback","value":"deploy:approve"},"style":"success"}]}]}'

openclaw message send --channel telegram \
  --target -1001234567890 \
  --message "Topic opened" \
  --pin
```

## Renderer contract

Channel plugins declare render support on their outbound adapter:

```ts
const adapter: ChannelOutboundAdapter = {
  deliveryMode: "direct",
  presentationCapabilities: {
    supported: true,
    buttons: true,
    selects: true,
    context: true,
    divider: true,
    charts: false,
    tables: false,
    limits: {
      actions: {
        maxActions: 25,
        maxActionsPerRow: 5,
        maxRows: 5,
        maxLabelLength: 80,
        maxValueBytes: 100,
        supportsStyles: true,
        supportsDisabled: false,
      },
      selects: {
        maxOptions: 25,
        maxLabelLength: 100,
        maxValueBytes: 100,
      },
      text: {
        maxLength: 2000,
        encoding: "characters",
        markdownDialect: "discord-markdown",
      },
    },
  },
  deliveryCapabilities: {
    pin: true,
  },
  renderPresentation({ payload, presentation, ctx }) {
    return renderNativePayload(payload, presentation, ctx);
  },
  async pinDeliveredMessage({ target, messageId, pin, assertDirectAdapterHandoff }) {
    assertDirectAdapterHandoff?.();
    await pinNativeMessage(target, messageId, { notify: pin.notify === true });
  },
};
```

When a capability depends on account configuration or formatting, add `resolvePresentationCapabilities({ cfg, accountId, formatting })`. It takes precedence for each delivery; keep the static object as the baseline. For example, Telegram renders native tables only on `richMessages` accounts and only for Markdown:

```ts
const adapter: ChannelOutboundAdapter = {
  presentationCapabilities: BASE_CAPABILITIES,
  resolvePresentationCapabilities: ({ cfg, accountId, formatting }) => ({
    ...BASE_CAPABILITIES,
    tables: isRichAccount(cfg, accountId) && formatting?.parseMode !== "HTML",
  }),
  // ...
};
```

Capability booleans say what the renderer supports natively. Optional `limits` tell core what to adapt first:

```ts
type ChannelPresentationCapabilities = {
  supported?: boolean;
  buttons?: boolean;
  selects?: boolean;
  context?: boolean;
  divider?: boolean;
  charts?: boolean;
  tables?: boolean;
  limits?: {
    actions?: {
      maxActions?: number;
      maxActionsPerRow?: number;
      maxRows?: number;
      maxLabelLength?: number;
      maxValueBytes?: number;
      supportsStyles?: boolean;
      supportsDisabled?: boolean;
      supportsLayoutHints?: boolean;
    };
    selects?: {
      maxOptions?: number;
      maxLabelLength?: number;
      maxValueBytes?: number;
    };
    text?: {
      maxLength?: number;
      encoding?: "characters" | "utf8-bytes" | "utf16-units";
      markdownDialect?: "plain" | "markdown" | "html" | "slack-mrkdwn" | "discord-markdown";
      supportsEdit?: boolean;
    };
  };
};
```

Renderers still own provider-specific validation such as native block counts, card size, and URL limits. If limits remove every control from a block, core keeps the labels as text.

## Core render flow

For CLI sends and standard message actions, core:

1. Normalizes the presentation and resolves the channel's adapter and capabilities.
2. Applies limits. Charts and tables become text unless the adapter sets `charts: true` or `tables: true`.
3. Calls `renderPresentation`. `presentation` is adapted to the limits; `sourcePresentation` keeps the normalized original.
4. Falls back to text when the adapter is absent or cannot render.
5. Sends the payload, then applies delivery metadata such as `delivery.pin`.

If your renderer falls back to text because a native card cannot fit, use `sourcePresentation` to keep full labels, and apply the channel's text and URL sanitation. Channel-local reply or preview paths that read `ReplyPayload` directly must use this flow or produce the same fallback.

## Degradation rules

Unsupported controls should degrade, not fail the send. The exception is `delivery.pin.required: true`, which reports a failure when the channel cannot pin.

Fallback text contains, in order, `title`, then blocks, then `titleUrl`:

| Content                      | Fallback                                                                                                               |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `text`, `context`, `divider` | Paragraphs, compact lines, and a visual separator                                                                      |
| Charts                       | Title, type, axes, categories, series, and values                                                                      |
| Tables                       | Caption, headers, and every row value                                                                                  |
| `titleUrl`                   | A linked title on channels that declare `titleLinks` (Slack, Telegram, Discord); otherwise a URL line after the blocks |

To supply your own plain-text version, set `presentationTextMode: "fallback"` on the reply payload. Channels that render the data blocks natively drop that text. It is sent as written when every `table` and `chart` degrades and no interactive block remains.

### Button value fallback visibility

| Action                                                               | Fallback text                                                               |
| -------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `command`                                                            | `` label: `command` ``, so users can run it manually                        |
| `callback` and legacy `value`                                        | Label only. The value is never exposed                                      |
| `approval`                                                           | Label only. Approval IDs and decisions are never exposed                    |
| `url`, URL-backed `web-app`, deprecated `url` / `webApp` / `web_app` | Label and URL                                                               |
| Hosted-widget-only `web-app`                                         | Label only                                                                  |
| Select options                                                       | Same rules: commands include the command text, other values stay label-only |

Adapters that add manual-command guidance must check the same blocks the fallback renderer uses, so the guidance appears only when a command is shown.

## Provider mapping

| Channel         | Native render target                | Notes                                                                                                            |
| --------------- | ----------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Discord         | Components and component containers | Also accepts Discord-specific `components` for layouts `presentation` cannot express.                            |
| Feishu          | Interactive cards                   | Disabled or unsupported buttons become label-only text; rejected URLs and callback values are omitted.           |
| Matrix          | Text plus structured event field    | Every block renders as fallback text, carried in a `com.openclaw.presentation` event field. No native widgets.   |
| Mattermost      | Text plus interactive props         | Selects and dividers degrade to text.                                                                            |
| Microsoft Teams | Adaptive Cards                      | Plain `message` text is included with the card. No selects, styles, or disabled state.                           |
| Slack           | Block Kit                           | Charts render as `data_visualization` and tables as `data_table`. Legacy `channelData.slack.blocks` still works. |
| Telegram        | Text plus inline keyboards          | Buttons and selects need inline button capability; otherwise text.                                               |
| Plain channels  | Text fallback                       | Readable output without a renderer.                                                                              |

## Presentation vs InteractiveReply

`InteractiveReply` is the older subset (text, buttons, selects) used by approval and interaction helpers. New code should accept or produce `MessagePresentation`. Existing `interactive` payloads are deprecated but still work.

Current helpers from `openclaw/plugin-sdk/interactive-runtime`:

| Helper                                                                                                   | Use                                                                                                                                                         |
| -------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `normalizeMessagePresentation(raw)`, `hasMessagePresentationBlocks(value)`                               | Validate untyped input, such as JSON from `--presentation`.                                                                                                 |
| `isMessagePresentationInteractiveBlock(block)`                                                           | Narrows a block to `buttons` or `select`.                                                                                                                   |
| `resolveMessagePresentationButtonAction(button)`, `resolveMessagePresentationOptionAction(option)`       | Return the typed action, accepting deprecated fields. An explicit `action` wins.                                                                            |
| `resolveMessagePresentationActionValue(action)`, `resolveMessagePresentationControlValue(control)`       | Read command or callback values only, never approval IDs or link targets.                                                                                   |
| `renderMessagePresentationFallbackText(...)`                                                             | Renders the whole presentation as text. Returns an empty string when nothing has a fallback, such as divider-only; pass `emptyFallback` if you need a body. |
| `renderMessagePresentationChartFallbackText(block)`, `renderMessagePresentationTableFallbackText(block)` | Render one data block as text.                                                                                                                              |
| `adaptMessagePresentationForChannel`, `applyPresentationActionLimits`, `presentationPageSize`            | Adapt to channel limits.                                                                                                                                    |
| `agentControlText(data)`                                                                                 | Decodes agent-owned callbacks.                                                                                                                              |

These are `@deprecated`, recorded as `message-presentation-legacy-bridges` on 2026-07-25 with a `removeAfter` date of 2026-10-01:

- `InteractiveReply`, `InteractiveReplyBlock`, `InteractiveReplyButton`, and `InteractiveReplyOption`
- `normalizeInteractiveReply(...)`, `hasInteractiveReplyBlocks(...)`, `resolveInteractiveTextFallback(...)`, and `reduceInteractiveReply(...)`
- `interactiveReplyToPresentation(...)`, `presentationToInteractiveReply(...)`, and `presentationToInteractiveControlsReply(...)`

For approvals:

| Instead of                               | Use                                  |
| ---------------------------------------- | ------------------------------------ |
| `buildApprovalInteractiveReply(...)`     | `buildApprovalPresentation(...)`     |
| `buildExecApprovalInteractiveReply(...)` | `buildExecApprovalPresentation(...)` |

These builders produce `/approve` commands. Code that owns a durable approval kind should use `buildTypedApprovalPresentation(...)`, `buildTypedExecApprovalPendingReplyPayload(...)`, or `buildTypedPluginApprovalPendingReplyPayload(...)`, which emit explicit `approval` actions.

## Delivery pin

Pinning is delivery behavior. Use `delivery.pin`, not provider-native fields such as `channelData.telegram.pin`.

- `pin: true` pins the first successfully delivered message or chunk.
- `pin.notify` and `pin.required` default to `false`.
- A failed optional pin leaves the sent message intact. A failed required pin reports a partial delivery failure and keeps the sent message and its receipt.

Manual `pin`, `unpin`, and `pins` message actions work on existing messages where the provider supports them.

In `pinDeliveredMessage`, call the optional `assertDirectAdapterHandoff` synchronously immediately before each provider request, including after queues and retries, because the delivery owner can close while you wait. Once a pin request is submitted, let it finish; do not discard an accepted pin or resend the message. Do not serialize the callback into a payload.

## Plugin author checklist

- Declare `presentation` from `describeMessageTool(...)` when the channel can render or safely degrade it.
- Add `presentationCapabilities`, including known `limits`, to the runtime outbound adapter.
- Implement `renderPresentation` in runtime code, and keep native UI libraries out of setup and catalog paths.
- Enforce final platform limits in the renderer and tests.
- Test fallback for charts, tables, buttons, selects, URL buttons, title/text duplication, and mixed `message` plus `presentation` sends.
- Set `deliveryCapabilities.pin` and `pinDeliveredMessage` only when the provider can pin the sent message id.

## Related docs

- [Message CLI](/cli/message)
- [Plugin SDK Overview](/plugins/sdk-overview)
- [Plugin Architecture](/plugins/architecture-internals#message-tool-schemas)
