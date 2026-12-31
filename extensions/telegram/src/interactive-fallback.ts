import {
  adaptMessagePresentationForChannel,
  legacyInteractiveReplyToPresentation,
  isMessagePresentationInteractiveBlock,
  normalizeMessagePresentation,
  normalizeLegacyInteractiveReply,
  renderMessagePresentationFallbackText,
  resolveLegacyInteractiveTextFallback,
  stampAgentControls,
  type MessagePresentation,
  type MessagePresentationInteractiveBlock,
  type MessagePresentationTableBlock,
} from "openclaw/plugin-sdk/interactive-runtime";
import {
  copyReplyPayloadMetadata,
  resolveAskUserQuestionOptionIndices,
  type ReplyPayload,
} from "openclaw/plugin-sdk/reply-payload";
import {
  appendTelegramDroppedControlFallback,
  buildTelegramPresentationButtons,
  resolveTelegramInlineButtons,
  type TelegramButtonBuildOptions,
  type TelegramDroppedControl,
  type TelegramInlineButtons,
} from "./button-types.js";
import { escapeTelegramHtml, escapeTelegramHtmlAttr } from "./format-html.js";
import { buildInlineKeyboard } from "./inline-keyboard.js";
import {
  canPlaceTelegramButtonRows,
  placeTelegramButtonRows,
  type TelegramButtonPlacement,
} from "./rich-button-rows.js";

const TELEGRAM_CONTROL_ONLY_FALLBACK = "Choose an option.";
const MARKDOWN_PUNCTUATION = /[!-/:-@[-`{-~]/gu;

const TELEGRAM_PRESENTATION_CAPABILITIES = {
  supported: true,
  buttons: true,
  selects: true,
  context: true,
  divider: false,
  tables: false,
  titleLinks: true,
  limits: {
    actions: {
      maxActions: 100,
      maxActionsPerRow: 3,
      supportsStyles: false,
      supportsDisabled: false,
    },
    selects: {
      maxOptions: 100,
    },
    text: {
      markdownDialect: "markdown" as const,
    },
  },
};

export function resolveTelegramPresentationCapabilities(params: {
  richMessages: boolean;
}): typeof TELEGRAM_PRESENTATION_CAPABILITIES {
  const { limits } = TELEGRAM_PRESENTATION_CAPABILITIES;
  return params.richMessages
    ? {
        ...TELEGRAM_PRESENTATION_CAPABILITIES,
        tables: true,
        limits: { ...limits, actions: { ...limits.actions, supportsDisabled: true } },
      }
    : TELEGRAM_PRESENTATION_CAPABILITIES;
}

function escapeTelegramTableCellText(value: string | number): string {
  return escapeTelegramHtml(String(value)).replace(/\s+/g, " ").trim();
}

function renderTelegramTableIsland(block: MessagePresentationTableBlock): string {
  const caption = block.caption.trim()
    ? `<caption>${escapeTelegramTableCellText(block.caption)}</caption>`
    : "";
  const renderRow = (cells: readonly (string | number)[], header: "all" | number | undefined) =>
    `<tr>${cells
      .map((cell, index) => {
        const tag = header === "all" || index === header ? "th" : "td";
        return `<${tag}>${escapeTelegramTableCellText(cell)}</${tag}>`;
      })
      .join("")}</tr>`;
  const headerRow = renderRow(block.headers, "all");
  const bodyRows = block.rows.map((row) => renderRow(row, block.rowHeaderColumnIndex)).join("");
  return `<table>${caption}<thead>${headerRow}</thead><tbody>${bodyRows}</tbody></table>`;
}

function renderTelegramContextText(text: string): string {
  return text
    .split("\n")
    .map((line) => {
      const trimmed = line.trim();
      return trimmed && !/[_*]/.test(trimmed) ? `_${trimmed}_` : line;
    })
    .join("\n");
}

function renderTelegramRichFallbackText(presentation: MessagePresentation): string {
  const parts: string[] = [];
  if (presentation.title?.trim()) {
    parts.push(`**${presentation.title.trim()}**`);
  }
  for (const block of presentation.blocks) {
    const text =
      block.type === "table"
        ? renderTelegramTableIsland(block)
        : block.type === "context"
          ? renderTelegramContextText(block.text)
          : renderMessagePresentationFallbackText({ presentation: { blocks: [block] } });
    if (text.trim()) {
      parts.push(text);
    }
  }
  return parts.join("\n\n");
}

const telegramDroppedControlFallbacks = new WeakMap<object, string>();
export function markTelegramDroppedControlFallback(
  payload: ReplyPayload,
  textBefore: string,
  textAfter: string,
): ReplyPayload {
  if (textBefore !== textAfter) {
    telegramDroppedControlFallbacks.set(payload, textAfter.slice(textBefore.length));
  }
  return payload;
}
export function copyTelegramDroppedControlFallback<T extends ReplyPayload | undefined>(
  source: ReplyPayload,
  payload: T,
): T {
  const fallback = telegramDroppedControlFallbacks.get(source);
  if (payload && fallback) {
    telegramDroppedControlFallbacks.set(payload, fallback);
  }
  return payload;
}
export const applyTextToPayload = (payload: ReplyPayload, text: string): ReplyPayload =>
  payload.text === text
    ? payload
    : copyTelegramDroppedControlFallback(
        payload,
        copyReplyPayloadMetadata(payload, { ...payload, text }),
      );

export function canonicalizeTelegramPresentationPayload(
  payload: ReplyPayload,
  options?: {
    allowWebAppButtons?: boolean;
    richTables?: boolean;
    htmlText?: boolean;
    richButtons?: boolean;
  },
): ReplyPayload {
  const telegramData = payload.channelData?.telegram as
    | (Record<string, unknown> & {
        buttons?: Parameters<typeof resolveTelegramInlineButtons>[0]["buttons"];
        typedCallbackOwner?: unknown;
      })
    | undefined;
  const owned =
    telegramData?.typedCallbackOwner === "agent"
      ? stampAgentControls({ presentation: payload.presentation, interactive: payload.interactive })
      : payload;
  const normalizedPresentation = normalizeMessagePresentation(owned.presentation);
  if (!normalizedPresentation) {
    const nativeButtons = resolveTelegramInlineButtons({ buttons: telegramData?.buttons });
    if (!buildInlineKeyboard(nativeButtons) || payload.text?.trim()) {
      return payload;
    }
    return copyReplyPayloadMetadata(payload, { ...payload, text: TELEGRAM_CONTROL_ONLY_FALLBACK });
  }
  const richTables = options?.richTables === true;
  const presentation = adaptMessagePresentationForChannel({
    presentation: normalizedPresentation,
    capabilities: resolveTelegramPresentationCapabilities({ richMessages: richTables }),
  });

  const interactive = normalizeLegacyInteractiveReply(owned.interactive);
  const buttonOptions: TelegramButtonBuildOptions = {
    allowWebAppButtons: options?.allowWebAppButtons === true,
    supportsDisabled: richTables,
    questionOptionIndices: resolveAskUserQuestionOptionIndices(payload),
  };
  const existingButtons = resolveTelegramInlineButtons(
    {
      buttons: telegramData?.buttons,
      interactive,
    },
    buttonOptions,
  );
  const presentationControlsSelected = existingButtons === undefined;
  const fallbackBlocks: MessagePresentation["blocks"] = [];
  const nativeControlBlocks: MessagePresentationInteractiveBlock[] = [];
  const partitionControls = <T>(
    controls: readonly T[],
    blockFor: (controls: T[]) => MessagePresentationInteractiveBlock,
  ): boolean => {
    const native: T[] = [];
    const fallback: T[] = [];
    for (const control of controls) {
      const buttons = buildTelegramPresentationButtons(
        { blocks: [blockFor([control])] },
        buttonOptions,
      );
      (buttons?.length ? native : fallback).push(control);
    }
    if (native.length > 0) {
      nativeControlBlocks.push(blockFor(native));
    }
    if (fallback.length > 0) {
      fallbackBlocks.push(blockFor(fallback));
    }
    return fallback.length > 0;
  };
  const buildNativeRows = (blocks: MessagePresentationInteractiveBlock[]) =>
    buildTelegramPresentationButtons(
      adaptMessagePresentationForChannel({
        presentation: { blocks },
        capabilities: {
          limits: {
            actions: { maxLabelLength: 64, supportsDisabled: richTables },
            selects: { maxLabelLength: 64 },
          },
        },
      }),
      buttonOptions,
    );
  const placedControls: Array<{
    textBlocks: number;
    native: MessagePresentationInteractiveBlock[];
  }> = [];
  for (const block of presentation.blocks) {
    if (!presentationControlsSelected || !isMessagePresentationInteractiveBlock(block)) {
      fallbackBlocks.push(block);
      continue;
    }
    const firstNative = nativeControlBlocks.length;
    if (block.type === "buttons") {
      partitionControls(block.buttons, (buttons) => ({ type: "buttons", buttons }));
    } else if (
      !partitionControls(block.options, (blockOptions) => ({ ...block, options: blockOptions })) &&
      block.placeholder
    ) {
      fallbackBlocks.push({ type: "text", text: block.placeholder });
    }
    placedControls.push({
      textBlocks: fallbackBlocks.length,
      native: nativeControlBlocks.slice(firstNative),
    });
  }
  const presentationButtons = buildNativeRows(nativeControlBlocks);
  const buttons = existingButtons ?? presentationButtons;

  const { title, titleUrl, ...untitled } = presentation;
  const linkedTitle =
    title && titleUrl
      ? options?.htmlText === true
        ? `<b><a href="${escapeTelegramHtmlAttr(titleUrl)}">${escapeTelegramHtml(title)}</a></b>`
        : `**[${title.replace(MARKDOWN_PUNCTUATION, "\\$&")}](<${titleUrl.replace(/[<>\s]/gu, encodeURIComponent)}>)**`
      : undefined;
  const fallbackPresentation = linkedTitle
    ? { ...untitled, blocks: fallbackBlocks }
    : { ...presentation, blocks: fallbackBlocks };
  const fallbackText = [
    linkedTitle,
    richTables
      ? renderTelegramRichFallbackText(fallbackPresentation)
      : renderMessagePresentationFallbackText({ presentation: fallbackPresentation }),
  ]
    .filter(Boolean)
    .join("\n\n");
  const currentText =
    resolveLegacyInteractiveTextFallback({ text: payload.text, interactive })?.trim() ?? "";
  const textIsFallback = payload.presentationTextMode === "fallback";
  const hasFallback =
    fallbackText.length > 0 &&
    (currentText === fallbackText || currentText.endsWith(`\n\n${fallbackText}`));
  const text = textIsFallback
    ? nativeControlBlocks.length > 0
      ? fallbackText
      : richTables
        ? fallbackText || currentText
        : currentText || fallbackText
    : hasFallback
      ? currentText
      : [currentText, fallbackText].filter(Boolean).join("\n\n");
  const {
    presentation: _presentation,
    presentationTextMode: _presentationTextMode,
    ...withoutPresentation
  } = payload;
  const canonical: ReplyPayload = {
    ...withoutPresentation,
    text: text || (buttons ? TELEGRAM_CONTROL_ONLY_FALLBACK : ""),
  };
  if (buttons) {
    const buttonPlacement =
      richTables &&
      options?.richButtons === true &&
      canPlaceTelegramButtonRows(payload, normalizedPresentation)
        ? placeTelegramButtonRows({
            text,
            blockTexts: fallbackBlocks.map((block) =>
              renderTelegramRichFallbackText({ blocks: [block] }),
            ),
            controls: placedControls.map(({ textBlocks, native }) => ({
              textBlocks,
              rows: buildNativeRows(native)?.length ?? 0,
            })),
          })
        : undefined;
    canonical.channelData = {
      ...payload.channelData,
      telegram: {
        ...telegramData,
        buttons,
        ...(buttonPlacement ? { buttonPlacement } : {}),
      },
    };
  }
  return copyReplyPayloadMetadata(payload, canonical);
}

export function isTelegramControlOnlyText(text: string): boolean {
  return text.trim() === TELEGRAM_CONTROL_ONLY_FALLBACK;
}

export function resolveTelegramInteractiveTextFallback(params: {
  text?: string | null;
  interactive?: unknown;
  presentation?: unknown;
}): string | undefined {
  const interactive = normalizeLegacyInteractiveReply(params.interactive);
  const text = resolveLegacyInteractiveTextFallback({
    text: params.text ?? undefined,
    interactive,
  });
  if (text?.trim()) {
    return text;
  }
  const presentation = normalizeMessagePresentation(params.presentation);
  if (presentation) {
    const fallback = renderMessagePresentationFallbackText({
      text: params.text ?? undefined,
      presentation,
    });
    if (fallback.trim()) {
      return fallback;
    }
  }
  if (!interactive) {
    return text;
  }
  const interactivePresentation = legacyInteractiveReplyToPresentation(interactive);
  if (!interactivePresentation) {
    return text;
  }
  const fallback = renderMessagePresentationFallbackText({ presentation: interactivePresentation });
  return fallback.trim() ? fallback : text;
}
export function resolveFinalTelegramPresentationText(params: {
  payload: ReplyPayload;
  text: string;
  richMessages: boolean;
  allowWebAppButtons?: boolean;
}): string | undefined {
  if (!params.richMessages) {
    return undefined;
  }
  const presentation = normalizeMessagePresentation(params.payload.presentation);
  if (!presentation) {
    return undefined;
  }
  const droppedControls: TelegramDroppedControl[] = [];
  const buttonOptions: TelegramButtonBuildOptions = {
    allowWebAppButtons: params.allowWebAppButtons === true,
    supportsDisabled: true,
    questionOptionIndices: resolveAskUserQuestionOptionIndices(params.payload),
  };
  // SAFETY: untyped channelData buttons are only forwarded for resolver precedence; this path never reads their entries.
  const telegramData = params.payload.channelData?.telegram as
    | { buttons?: Parameters<typeof resolveTelegramInlineButtons>[0]["buttons"] }
    | undefined;
  resolveTelegramInlineButtons(
    {
      buttons: telegramData?.buttons,
      interactive: normalizeLegacyInteractiveReply(params.payload.interactive),
    },
    { ...buttonOptions, onDroppedControl: (control) => droppedControls.push(control) },
  );
  const suffix = telegramDroppedControlFallbacks.get(params.payload);
  const canonicalText =
    suffix && params.text.endsWith(suffix) ? params.text.slice(0, -suffix.length) : params.text;
  const canonicalInputText =
    suffix && params.payload.presentationTextMode !== "fallback"
      ? appendTelegramDroppedControlFallback(canonicalText, droppedControls)
      : canonicalText;
  const rendered = canonicalizeTelegramPresentationPayload(
    { ...params.payload, text: canonicalInputText },
    { richTables: true, allowWebAppButtons: params.allowWebAppButtons },
  ).text?.trimEnd();
  if (!rendered) {
    return undefined;
  }
  const finalText =
    params.payload.presentationTextMode === "fallback"
      ? appendTelegramDroppedControlFallback(rendered, droppedControls)
      : rendered;
  return finalText !== params.text.trimEnd() ? finalText : undefined;
}

/** The rows a finished preview can show inside its message, when its text is still theirs. */
export function resolveFinalTelegramButtonRows(params: {
  payload: ReplyPayload;
  text: string;
  richButtons: boolean;
  allowWebAppButtons?: boolean;
}): { buttons: TelegramInlineButtons; buttonPlacement: TelegramButtonPlacement } | undefined {
  if (!params.richButtons) {
    return undefined;
  }
  const canonical = canonicalizeTelegramPresentationPayload(
    { ...params.payload, text: params.text },
    { richTables: true, richButtons: true, allowWebAppButtons: params.allowWebAppButtons },
  );
  // SAFETY: canonicalizeTelegramPresentationPayload writes both fields with these types.
  const { buttons, buttonPlacement } = (canonical.channelData?.telegram ?? {}) as {
    buttons?: TelegramInlineButtons;
    buttonPlacement?: TelegramButtonPlacement;
  };
  return buttons && buttonPlacement && canonical.text?.trimEnd() === params.text.trimEnd()
    ? { buttons, buttonPlacement }
    : undefined;
}
