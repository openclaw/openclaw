import type { MessageEntity } from "grammy/types";
import type { OutboundDeliveryFormattingOptions } from "openclaw/plugin-sdk/channel-outbound";
import type {
  MarkdownTableMode,
  OpenClawConfig,
  TelegramAccountConfig,
} from "openclaw/plugin-sdk/config-contracts";
import {
  chunkByParagraph,
  resolveChunkMode,
  type ChunkMode,
} from "openclaw/plugin-sdk/reply-chunking";
import {
  escapeTelegramHtml,
  markdownToTelegramChunks,
  markdownToTelegramHtml,
  renderTelegramHtmlText,
  splitTelegramHtmlChunks,
  telegramHtmlToPlainTextFallback,
} from "./format.js";
import type { InputRichBlock, TelegramRichBlocksDegradationReason } from "./rich-block-model.js";
import {
  buildTelegramRichMarkdownPlan,
  splitTelegramRichMessageTextChunks,
  type TelegramInputRichMessage,
} from "./rich-message.js";
import { resolveTelegramRichMessages, resolveTelegramTableMode } from "./rich-messages-config.js";
import {
  splitTelegramPlainTextChunks,
  withTelegramPlainFallback,
  warnTelegramRichBlocksDegradations,
} from "./rich-plain-fallback.js";
import { resolveTelegramTextChunkLimit } from "./text-chunk-limit.js";

export type TelegramTextDeliveryPage = {
  plainText: string;
  sourceText: string;
  sourceTextMode: "html" | "markdown";
  fullSourceText?: string;
  htmlText?: string;
  /** A code-only page must remain inert even when formatted delivery is rejected. */
  literalOnly?: true;
  richMessage?: TelegramInputRichMessage;
  degradationReasons?: readonly TelegramRichBlocksDegradationReason[];
  fallback?: readonly TelegramTextDeliveryPage[];
};

type TelegramTextPlanParams = {
  text: string;
  maxChars: number;
  tableMode?: MarkdownTableMode;
  chunkMode?: ChunkMode;
  textMode?: "html" | "plain";
  richMessages?: boolean;
  richMessage?: TelegramInputRichMessage;
  degradationReasons?: readonly TelegramRichBlocksDegradationReason[];
  skipEntityDetection?: boolean;
  warn?: (message: string) => void;
};

function plainPage(text: string): TelegramTextDeliveryPage {
  return {
    plainText: text,
    sourceText: text,
    sourceTextMode: "markdown",
  };
}

/** Use the same account and renderer for ordinary sends and queued command pages. */
export function planTelegramOutboundTextPages(
  text: string,
  params: {
    cfg: OpenClawConfig;
    accountId: string;
    accountConfig: TelegramAccountConfig;
    formatting?: OutboundDeliveryFormattingOptions;
    linkPreview?: boolean;
    warn?: (message: string) => void;
  },
): TelegramTextDeliveryPage[] {
  const { cfg, accountId, formatting } = params;
  const html = formatting?.parseMode === "HTML";
  const rich = { cfg, accountId, accountConfig: params.accountConfig, htmlTextMode: html };
  const tableMode = formatting?.tableMode ?? resolveTelegramTableMode(rich);
  return planTelegramTextDeliveryPages({
    text: html ? renderTelegramHtmlText(text, { textMode: "html", tableMode }) : text,
    maxChars: Math.min(
      formatting?.textLimit ?? Infinity,
      resolveTelegramTextChunkLimit({ cfg, accountId, formatting }),
    ),
    tableMode,
    chunkMode: formatting?.chunkMode ?? resolveChunkMode(cfg, "telegram", accountId),
    richMessages: resolveTelegramRichMessages(rich),
    skipEntityDetection: (params.linkPreview ?? params.accountConfig.linkPreview) === false,
    ...(html ? { textMode: "html" as const } : {}),
    warn: params.warn,
  });
}

function isCommandTextBlock(block: InputRichBlock): boolean {
  switch (block.type) {
    case "blockquote":
    case "details":
      return block.blocks.every(isCommandTextBlock);
    case "list":
      return block.items.every(
        (item) => !item.has_checkbox && item.blocks.every(isCommandTextBlock),
      );
    case "paragraph":
    case "heading":
    case "pre":
    case "table":
    case "footer":
    case "pullquote":
    case "mathematical_expression":
    case "divider":
    case "anchor":
      return true;
    default:
      return false; // Media, locations and future transport effects retain ordinary settlement.
  }
}

/** Keep only ordinary native text, with no full draft source left in a suffix.
 * Precompute any real formatted-to-plain expansion before queue custody. */
export function freezeTelegramCommandPages(
  pages: readonly TelegramTextDeliveryPage[],
): TelegramTextDeliveryPage[] {
  if (
    pages.some(
      (page) =>
        !page.plainText.trim() ||
        (page.richMessage && !page.richMessage.blocks.every(isCommandTextBlock)),
    )
  ) {
    return [];
  }
  return pages.map(({ fullSourceText: _draftSource, ...page }) => {
    if (page.richMessage) {
      const chunks = splitTelegramPlainTextChunks(page.plainText);
      if (chunks.length > 1) {
        return {
          ...page,
          fallback: chunks.map((text) => ({
            ...plainPage(text),
            ...(page.literalOnly ? { literalOnly: true as const } : {}),
          })),
        };
      }
    }
    return page;
  });
}

function htmlPage(
  htmlText: string,
  plainText = telegramHtmlToPlainTextFallback(htmlText),
): TelegramTextDeliveryPage {
  const literalOnly =
    /^<pre><code(?: class="language-[^"]*")?>[^<]*<\/code><\/pre>$|^<(pre|code)>[^<]*<\/\1>$/u.test(
      htmlText,
    );
  return {
    htmlText,
    plainText,
    sourceText: htmlText,
    sourceTextMode: "html",
    ...(literalOnly ? { literalOnly: true } : {}),
  };
}

export function planTelegramTextDeliveryPages(
  params: TelegramTextPlanParams,
): TelegramTextDeliveryPage[] {
  const maxChars = Math.max(1, Math.floor(params.maxChars));
  if (params.richMessages && params.textMode !== "html" && params.textMode !== "plain") {
    const richPlan = params.richMessage
      ? {
          richMessage: params.richMessage,
          plainText: params.text,
          degradationReasons: params.degradationReasons ?? [],
        }
      : buildTelegramRichMarkdownPlan(params.text, {
          tableMode: params.tableMode,
          skipEntityDetection: params.skipEntityDetection,
        });
    if (!params.richMessage && richPlan.richMessage.blocks.length === 0 && params.text.trim()) {
      return [plainPage(params.text)];
    }
    const pages = splitTelegramRichMessageTextChunks({ plan: richPlan, textLimit: maxChars }).map(
      (chunk, index) => {
        const page = plainPage(chunk.plainText);
        page.richMessage = chunk.richMessage;
        if (chunk.richMessage.blocks.every((block) => block.type === "pre")) {
          page.literalOnly = true;
        }
        page.degradationReasons = params.richMessage
          ? index === 0
            ? params.degradationReasons
            : undefined
          : chunk.degradationReasons;
        return page;
      },
    );
    if (params.richMessage && pages.length === 0 && params.text.trim()) {
      return [
        {
          ...plainPage(params.text),
          richMessage: {
            blocks: [{ type: "paragraph", text: params.text }],
            ...(params.richMessage.skip_entity_detection ? { skip_entity_detection: true } : {}),
          },
          ...(params.degradationReasons?.length
            ? { degradationReasons: params.degradationReasons }
            : {}),
        },
      ];
    }
    return pages;
  }
  if (params.textMode === "plain") {
    return splitTelegramPlainTextChunks(params.text, maxChars)
      .map((text, index) => (index === 0 ? text.trimEnd() : text.trim()))
      .filter(Boolean)
      .map(plainPage);
  }
  if (params.textMode === "html") {
    const plainText = telegramHtmlToPlainTextFallback(params.text);
    try {
      const normalizedHtml = params.text.replace(/<br\s*\/?>/giu, "\n");
      const chunks = splitTelegramHtmlChunks(normalizedHtml, maxChars);
      return chunks.map((htmlText) =>
        Object.assign(htmlPage(htmlText, chunks.length === 1 ? plainText : undefined), {
          fullSourceText: normalizedHtml,
        }),
      );
    } catch (error) {
      params.warn?.(`telegram HTML chunk planning failed; sending plain text: ${String(error)}`);
      return splitTelegramPlainTextChunks(plainText, maxChars).map(plainPage);
    }
  }
  const markdownParts =
    params.chunkMode === "newline"
      ? chunkByParagraph(params.text, maxChars, { splitLongParagraphs: false })
      : [params.text];
  const pages: TelegramTextDeliveryPage[] = [];
  for (const markdown of markdownParts) {
    const chunks = markdownToTelegramChunks(markdown, maxChars, { tableMode: params.tableMode });
    if (!chunks.length && markdown) {
      pages.push(
        htmlPage(markdownToTelegramHtml(markdown, { tableMode: params.tableMode }), markdown),
      );
      continue;
    }
    pages.push(...chunks.map((chunk) => htmlPage(chunk.html)));
  }
  return pages;
}

type TelegramTextPageSender<TPlain, THtml, TRich> = {
  page: TelegramTextDeliveryPage;
  context: string;
  warn: (message: string) => void;
  sender: {
    sendPlain: (
      text: string,
      fallback?: { index: number; count: number },
      label?: string,
      entities?: MessageEntity[],
    ) => Promise<TPlain>;
    sendHtml: (html: string) => Promise<THtml>;
    sendRich: (richMessage: TelegramInputRichMessage) => Promise<TRich>;
  };
  /** Drafts keep HTML transport for source-mode pages even when the rendered text is empty. */
  html?: boolean;
  fallbackLimit?: number;
};

// Yield outside the transport fallback catch. Observing an accepted message may
// fail, but must never turn that visible message into another send attempt.
export async function* sendTelegramTextPageParts<TPlain, THtml, TRich>(
  params: TelegramTextPageSender<TPlain, THtml, TRich>,
): AsyncGenerator<{
  result: TPlain | THtml | TRich;
  page: TelegramTextDeliveryPage;
  fallbackRemaining?: number;
}> {
  const { page } = params;
  const html = params.html ?? Boolean(page.htmlText);
  if (!page.richMessage && !html) {
    yield {
      result: page.literalOnly
        ? await params.sender.sendPlain(page.plainText, undefined, undefined, [
            { type: "pre", offset: 0, length: page.plainText.length },
          ])
        : await params.sender.sendPlain(page.plainText),
      page,
    };
    return;
  }
  if (page.richMessage) {
    warnTelegramRichBlocksDegradations({
      context: params.context,
      reasons: page.degradationReasons ?? [],
      warn: params.warn,
    });
  }
  const delivery = await withTelegramPlainFallback<
    { result: THtml | TRich } | { chunks: string[]; label: string }
  >({
    kind: page.richMessage ? "rich" : "html",
    context: params.context,
    plainText: page.plainText,
    warn: params.warn,
    ...(page.richMessage ? { limit: params.fallbackLimit } : {}),
    sendFormatted: async () => ({
      result: page.richMessage
        ? await params.sender.sendRich(page.richMessage)
        : await params.sender.sendHtml(page.htmlText ?? page.sourceText),
    }),
    sendPlain: async (plan, label) => ({
      chunks:
        page.fallback?.map((part) => part.plainText) ??
        (page.richMessage ? plan.chunks : [plan.plainText]),
      label,
    }),
  });
  if ("result" in delivery) {
    yield { result: delivery.result, page };
    return;
  }
  for (const [index, text] of delivery.chunks.entries()) {
    yield {
      result: await params.sender.sendPlain(
        text,
        page.richMessage ? { index, count: delivery.chunks.length } : undefined,
        delivery.label,
        page.literalOnly ? [{ type: "pre", offset: 0, length: text.length }] : undefined,
      ),
      ...(page.fallback && index === 0 ? { fallbackRemaining: page.fallback.length - 1 } : {}),
      page: {
        plainText: text,
        sourceText: page.literalOnly
          ? `<pre><code>${escapeTelegramHtml(text)}</code></pre>`
          : escapeTelegramHtml(text),
        sourceTextMode: "html",
        ...(page.literalOnly ? { literalOnly: true } : {}),
      },
    };
  }
}

export async function deliverTelegramTextPage<TPlain, THtml, TRich>(
  params: TelegramTextPageSender<TPlain, THtml, TRich>,
): Promise<Array<{ result: TPlain | THtml | TRich; page: TelegramTextDeliveryPage }>> {
  const delivered: Array<{ result: TPlain | THtml | TRich; page: TelegramTextDeliveryPage }> = [];
  for await (const part of sendTelegramTextPageParts(params)) {
    delivered.push(part);
  }
  return delivered;
}
