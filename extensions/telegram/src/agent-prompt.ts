import type { ChannelPlugin } from "openclaw/plugin-sdk/channel-core";
import { telegramMessageToolHints } from "./channel-actions.js";
import { resolveTelegramInlineButtonsScope } from "./inline-buttons.js";
import { resolveTelegramReactionLevel } from "./reaction-level.js";
import { resolveTelegramRichButtons, resolveTelegramRichMessages } from "./rich-messages-config.js";

export const telegramAgentPrompt: NonNullable<ChannelPlugin["agentPrompt"]> = {
  questionInputMode: "buttons",
  messageToolHints: telegramMessageToolHints,
  messageToolCapabilities: (params) =>
    resolveTelegramInlineButtonsScope(params) === "off" ? [] : ["inlineButtons"],
  inboundFormattingHints: ({ cfg, accountId }) => {
    if (resolveTelegramRichMessages({ cfg, accountId })) {
      return {
        text_markup: "markdown_telegram_rich",
        rules: [
          "Telegram rich ON (Bot API 10.3 blocks; OpenClaw maps markdown + these HTML islands to typed blocks).",
          'Supported: headings, tables (markdown, or `<table>` HTML for caption/colspan/rowspan/align), block/pull quotes (`<aside>` + `<cite>`), `<details><summary>` (+`open`), dividers `<hr/>`, sup/sub/mark/spoilers, code, anchors `<a name="x"></a>` + `<a href="#x">label</a>`, custom emoji `<tg-emoji emoji-id="...">`, maps `<tg-map lat="" long="" zoom=""/>`, collages/slideshows `<tg-collage>`/`<tg-slideshow>`, block media e.g. `<img src="https://..."/>` (+`<figure>`/`<figcaption>`).',
          "Math: `<tg-math>` inline, `<tg-math-block>` block; never `$...$`/`\\(...\\)`.",
          'Date/time in the reader\'s time zone, only with an exact Unix time in seconds: `<tg-time unix="1647531900" format="wDT">Thu, Mar 17 2022, 15:45 UTC</tg-time>` (format `r` relative, else `w?[dD]?[tT]?`).',
          "Not MarkdownV2/parse_mode.",
          "Lists, checklists, and inline formatting: Markdown (`- item`, `1. item`, `- [ ]`, `- [x]`, `**bold**`, `*italic*`, inline code, `[label](url)`) so Control UI also renders them; HTML only for supported rich features without Markdown equivalents. Collapse=`<details>` (not expandable blockquote).",
          "Media https URLs only, block-level only, captions/credits when useful; buttons plain text; normal files via attachments.",
          ...(resolveTelegramRichButtons({ cfg, accountId })
            ? [
                "Buttons inside messages ON: in a presentation with text, each `buttons`/`select` block shows as a button row right under the block before it, not below the message. For one action per item, alternate a text block and its buttons block. Give each item its own values. The buttons stay after a press; edit the message text to remove them.",
              ]
            : []),
        ],
      };
    }
    return {
      text_markup: "markdown",
      rules: [
        "Telegram rich OFF. Standard Telegram formatting only; no rich tables/details/block media/formulas.",
        "Owner can enable `richMessages` for this Telegram account.",
      ],
    };
  },
  reactionGuidance: ({ cfg, accountId }) => {
    const level = resolveTelegramReactionLevel({
      cfg,
      accountId: accountId ?? undefined,
    }).agentReactionGuidance;
    return level ? { level, channelLabel: "Telegram" } : undefined;
  },
};
