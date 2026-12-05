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
  resolveTelegramPlainFallbackLabel,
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

export function freezeTelegramCommandPages(
  pages: readonly TelegramTextDeliveryPage[],
): TelegramTextDeliveryPage[] {
  // Never adopt a rich media, map, or group as an ordinary text reply.
  function textOnly(block: InputRichBlock): boolean {
    switch (block.type) {
      case "photo":
      case "video":
      case "audio":
      case "animation":
      case "voice_note":
      case "map":
      case "collage":
      case "slideshow":
        return false;
      case "details":
      case "blockquote":
        return block.blocks.every(textOnly);
      case "list":
        return block.items.every((item) => item.blocks.every(textOnly));
      default:
        return true;
    }
  }
  if (pages.some((p) => !p.plainText.trim() || p.richMessage?.blocks.some((b) => !textOnly(b)))) {
    return [];
  }
  return pages.map(({ fullSourceText: _draftSource, ...page }) => {
    if (page.richMessage) {
      const fallback = plainFallbackPages(page);
      if (fallback.length > 1) {
        page.fallback = fallback;
      }
    }
    return page;
  });
}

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

function plainFallbackPages(page: TelegramTextDeliveryPage, limit?: number) {
  const chunks = page.richMessage
    ? splitTelegramPlainTextChunks(page.plainText, limit)
    : [page.plainText];
  return chunks.map((text) => {
    const part = plainPage(text);
    part.literalOnly = page.literalOnly;
    return part;
  });
}

type TextFallback = { index: number; count: number };
export type TelegramTextContent = {
  text: string;
  richMessage?: TelegramInputRichMessage;
  parseMode?: "HTML";
  entities?: MessageEntity[];
};
type TextHeadRequest<T> = (
  content: TelegramTextContent,
  fallback?: TextFallback,
  label?: string,
) => Promise<T>;
type TextPageOperation<T> = {
  page: TelegramTextDeliveryPage;
  context: string;
  warn: (message: string) => void;
  send: TextHeadRequest<T>;
  /** Drafts may preserve HTML source mode for an empty render. */
  html?: boolean;
};

// One provider content attempt. A formatting rejection is evidence for expansion,
// never permission for this operation to choose or send its successor.
export async function attemptTelegramTextHead<T>(
  { page, context, warn, send, html }: TextPageOperation<T>,
  fallback?: TextFallback,
  label?: string,
): Promise<{ kind: "sent"; result: T } | { kind: "expand"; label: string }> {
  const content: TelegramTextContent = { text: page.plainText };
  if (page.richMessage) {
    warnTelegramRichBlocksDegradations({ context, warn, reasons: page.degradationReasons ?? [] });
    content.richMessage = page.richMessage;
  } else if (html ?? Boolean(page.htmlText)) {
    content.parseMode = "HTML";
    content.text = page.htmlText ?? page.sourceText;
  } else if (page.literalOnly) {
    content.entities = [{ type: "pre", offset: 0, length: content.text.length }];
  }
  try {
    return { kind: "sent", result: await send(content, fallback, label) };
  } catch (error) {
    const kind = content.richMessage ? "rich" : content.parseMode ? "html" : undefined;
    const reason =
      kind &&
      resolveTelegramPlainFallbackLabel(error, { kind, context, warn, plainText: page.plainText });
    if (!reason) {
      throw error;
    }
    return { kind: "expand", label: reason };
  }
}

// Only nonqueued sends own this in-memory fallback loop. Observers run outside
// the transport catch: an accepted message must never be retried as a rejection.
export async function runTelegramTextPage<T>(
  params: TextPageOperation<T> & { fallbackLimit?: number },
  accepted: (
    result: T,
    page: TelegramTextDeliveryPage,
    plainFallback: boolean,
  ) => Promise<void> | void,
  rejection?: { record: (error: unknown) => void; drainFallback?: boolean },
) {
  let pages: readonly TelegramTextDeliveryPage[] = [params.page];
  let label: string | undefined;
  for (let index = 0; index < pages.length; index++) {
    const page = pages[index]!;
    const fallback = label && params.page.richMessage ? { index, count: pages.length } : undefined;
    let attempt;
    try {
      attempt = await attemptTelegramTextHead(
        { ...params, page, html: label ? false : params.html },
        fallback,
        label,
      );
    } catch (error) {
      if (!rejection) {
        throw error;
      }
      rejection.record(error);
      if (!(fallback && rejection.drainFallback)) {
        return false;
      }
      continue;
    }
    if (attempt.kind === "expand") {
      pages = plainFallbackPages(page, params.fallbackLimit);
      label = attempt.label;
      index = -1;
      continue;
    }
    await accepted(attempt.result, page, label !== undefined);
  }
  return true;
}

/** Editing and draft preview replace one physical message; retain its accepted snapshot. */
export async function deliverTelegramTextPage<T>(params: TextPageOperation<T>) {
  let delivered!: { result: T; page: TelegramTextDeliveryPage };
  await runTelegramTextPage(
    { ...params, fallbackLimit: Number.MAX_SAFE_INTEGER },
    (result, page, plainFallback) => {
      if (!plainFallback) {
        delivered = { result, page };
        return;
      }
      const escaped = escapeTelegramHtml(page.plainText);
      delivered = {
        result,
        page: {
          ...page,
          sourceText: page.literalOnly ? `<pre><code>${escaped}</code></pre>` : escaped,
          sourceTextMode: "html",
        },
      };
    },
  );
  return delivered;
}
