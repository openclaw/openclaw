import { asOptionalRecord as toRecord } from "@openclaw/normalization-core/record-coerce";
import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { isWellFormedApprovalId } from "../../packages/gateway-protocol/src/schema/approval-id.js";
import type { ChannelApprovalKind } from "../infra/approval-types.js";
import {
  renderMessagePresentationChartFallbackText,
  renderMessagePresentationTableFallbackText,
  type MessagePresentationChartBlock,
  type MessagePresentationChartSegment,
  type MessagePresentationChartSeries,
  type MessagePresentationTableBlock,
  type MessagePresentationTableCell,
} from "./presentation-data-fallback.js";

export type {
  MessagePresentationChartBlock,
  MessagePresentationChartSegment,
  MessagePresentationChartSeries,
  MessagePresentationTableBlock,
  MessagePresentationTableCell,
};

const PRESENTATION_FALLBACK_CONTINUATION = Symbol.for(
  "openclaw.presentation.fallback-continuation",
);

export type InteractiveButtonStyle = "primary" | "secondary" | "success" | "danger";

export type MessagePresentationTone = "info" | "success" | "warning" | "danger" | "neutral";

export type MessagePresentationButtonStyle = InteractiveButtonStyle;

type QuestionPresentationAction =
  | {
      type: "question";
      questionId: string;
      optionValue: string;
    }
  | {
      type: "question";
      questionId: string;
      intent: "custom-input";
    };

export type ModelPickerAction = (
  | {
      intent: "show-providers";
      cursor?: string;
    }
  | {
      intent: "show-models";
      providerToken: string;
      cursor?: string;
    }
  | {
      intent: "show-recents";
      cursor?: string;
    }
  | {
      intent: "choose-model";
      providerToken: string;
      modelToken: string;
    }
  | {
      intent: "choose-runtime";
      providerToken: string;
      modelToken: string;
      runtimeToken: string;
    }
  | { intent: "reset" }
  | { intent: "cancel" }
) & {
  type: "model-picker";
  version: 1;
  snapshotToken: string;
  readonly command?: never;
  readonly value?: never;
};

export type MessagePresentationAction =
  | {
      type: "command";
      command: string;
    }
  | {
      type: "callback";
      value: string;
    }
  | ModelPickerAction
  | {
      type: "approval";
      approvalId: string;
      approvalKind: ChannelApprovalKind;
      decision: "allow-once" | "allow-always" | "deny";
    }
  | QuestionPresentationAction
  | {
      type: "url";
      url: string;
    }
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

type LegacyMessagePresentationAction = Exclude<MessagePresentationAction, ModelPickerAction>;

export type MessagePresentationButton = {
  label: string;
  action?: MessagePresentationAction;
  /**
   * Legacy opaque callback value sent when the button is pressed.
   * Prefer action for new presentation controls.
   * @deprecated Use action.
   */
  value?: string;
  /** @deprecated Use an action with type "url". */
  url?: string;
  /** @deprecated Use an action with type "web-app". */
  webApp?: {
    url: string;
  };
  /**
   * @deprecated Use an action with type "web-app". Accepted for legacy JSON payloads only.
   */
  web_app?: {
    url: string;
  };
  priority?: number;
  disabled?: boolean;
  reusable?: boolean;
  style?: InteractiveButtonStyle;
};

export type MessagePresentationOption = {
  label: string;
  action?: Extract<MessagePresentationAction, { type: "command" | "callback" | "model-picker" }>;
  /** @deprecated Use action. */
  value?: string;
};

export function resolveMessagePresentationActionValue(
  action: MessagePresentationAction | undefined,
): string | undefined {
  if (action?.type === "command") {
    return action.command;
  }
  if (action?.type === "callback") {
    return action.value;
  }
  return undefined;
}

export function resolveMessagePresentationControlValue(control: {
  action?: MessagePresentationAction;
  value?: string;
}): string | undefined {
  if (control.action !== undefined) {
    const action = normalizePresentationAction(control.action);
    return action ? resolveMessagePresentationActionValue(action) : undefined;
  }
  return control.value;
}

export function resolveMessagePresentationButtonAction(
  button: Pick<MessagePresentationButton, "action" | "url" | "value" | "webApp" | "web_app">,
  options: { modelPicker: true },
): MessagePresentationAction | undefined;
export function resolveMessagePresentationButtonAction(
  button: Pick<MessagePresentationButton, "action" | "url" | "value" | "webApp" | "web_app">,
): LegacyMessagePresentationAction | undefined;
export function resolveMessagePresentationButtonAction(
  button: Pick<MessagePresentationButton, "action" | "url" | "value" | "webApp" | "web_app">,
  options?: { modelPicker?: boolean },
): MessagePresentationAction | undefined {
  if (button.action !== undefined) {
    const action = normalizePresentationAction(button.action);
    return action?.type === "model-picker" && options?.modelPicker !== true ? undefined : action;
  }
  if (button.url) {
    return { type: "url", url: button.url };
  }
  const webAppUrl = button.webApp?.url ?? button.web_app?.url;
  if (webAppUrl) {
    return { type: "web-app", url: webAppUrl };
  }
  return button.value ? { type: "callback", value: button.value } : undefined;
}

export function resolveMessagePresentationOptionAction(
  option: Pick<MessagePresentationOption, "action" | "value">,
  options: { modelPicker: true },
):
  | Extract<MessagePresentationAction, { type: "command" | "callback" | "model-picker" }>
  | undefined;
export function resolveMessagePresentationOptionAction(
  option: Pick<MessagePresentationOption, "action" | "value">,
): Extract<LegacyMessagePresentationAction, { type: "command" | "callback" }> | undefined;
export function resolveMessagePresentationOptionAction(
  option: Pick<MessagePresentationOption, "action" | "value">,
  options?: { modelPicker?: boolean },
):
  | Extract<MessagePresentationAction, { type: "command" | "callback" | "model-picker" }>
  | undefined {
  if (option.action !== undefined) {
    const action = normalizePresentationOptionAction(option.action);
    return action?.type === "model-picker" && options?.modelPicker !== true ? undefined : action;
  }
  return option.value ? { type: "callback", value: option.value } : undefined;
}

export type LegacyInteractiveReplyButton = MessagePresentationButton;

/** @deprecated Use MessagePresentationButton. */
export type InteractiveReplyButton = LegacyInteractiveReplyButton;

export type LegacyInteractiveReplyOption = MessagePresentationOption;

/** @deprecated Use MessagePresentationOption. */
export type InteractiveReplyOption = LegacyInteractiveReplyOption;

export type LegacyInteractiveReplyTextBlock = {
  type: "text";
  text: string;
};

export type LegacyInteractiveReplySelectBlock = {
  type: "select";
  placeholder?: string;
  options: LegacyInteractiveReplyOption[];
};

export type LegacyInteractiveReplyBlock =
  | LegacyInteractiveReplyTextBlock
  | MessagePresentationButtonsBlock
  | LegacyInteractiveReplySelectBlock;

/** @deprecated Use MessagePresentationBlock. */
export type InteractiveReplyBlock = LegacyInteractiveReplyBlock;

export type LegacyInteractiveReply = {
  blocks: LegacyInteractiveReplyBlock[];
};

export function reduceLegacyInteractiveReply<TState>(
  interactive: LegacyInteractiveReply | undefined,
  initialState: TState,
  reduce: (state: TState, block: LegacyInteractiveReplyBlock, index: number) => TState,
): TState {
  let state = initialState;
  for (const [index, block] of (interactive?.blocks ?? []).entries()) {
    state = reduce(state, block, index);
  }
  return state;
}

/** @deprecated Use MessagePresentation. */
export type InteractiveReply = LegacyInteractiveReply;

export type MessagePresentationTextBlock = {
  type: "text";
  text: string;
};

export type MessagePresentationContextBlock = {
  type: "context";
  text: string;
};

export type MessagePresentationDividerBlock = {
  type: "divider";
};

export type MessagePresentationButtonsBlock = {
  type: "buttons";
  buttons: MessagePresentationButton[];
};

export type MessagePresentationSelectBlock = {
  type: "select";
  placeholder?: string;
  options: MessagePresentationOption[];
};

export type MessagePresentationInteractiveBlock =
  | MessagePresentationButtonsBlock
  | MessagePresentationSelectBlock;

export type MessagePresentationBlock =
  | MessagePresentationTextBlock
  | MessagePresentationContextBlock
  | MessagePresentationDividerBlock
  | MessagePresentationButtonsBlock
  | MessagePresentationSelectBlock
  | MessagePresentationChartBlock
  | MessagePresentationTableBlock;

export type MessagePresentation = {
  title?: string;
  titleUrl?: string;
  tone?: MessagePresentationTone;
  blocks: MessagePresentationBlock[];
};

export type ReplyPayloadDeliveryPin = {
  enabled: boolean;
  notify?: boolean;
  required?: boolean;
};

export type ReplyPayloadDelivery = {
  pin?: boolean | ReplyPayloadDeliveryPin;
};

function normalizeButtonStyle(value: unknown): InteractiveButtonStyle | undefined {
  const style = normalizeOptionalLowercaseString(value);
  return style === "primary" || style === "secondary" || style === "success" || style === "danger"
    ? style
    : undefined;
}

function normalizePresentationTone(value: unknown): MessagePresentationTone | undefined {
  const tone = normalizeOptionalLowercaseString(value);
  return tone === "info" ||
    tone === "success" ||
    tone === "warning" ||
    tone === "danger" ||
    tone === "neutral"
    ? tone
    : undefined;
}

const MODEL_PICKER_TOKEN_MAX_LENGTH = 128;
const MODEL_PICKER_TOKEN_PATTERN = /^[A-Za-z0-9_-]+$/u;

function normalizeModelPickerToken(value: unknown): string | undefined {
  const token = normalizeOptionalString(value);
  return token &&
    token.length <= MODEL_PICKER_TOKEN_MAX_LENGTH &&
    MODEL_PICKER_TOKEN_PATTERN.test(token)
    ? token
    : undefined;
}

function normalizeModelPickerAction(
  record: Record<string, unknown>,
): ModelPickerAction | undefined {
  if (record.type !== "model-picker" || record.version !== 1) {
    return undefined;
  }
  const snapshotToken = normalizeModelPickerToken(record.snapshotToken);
  if (!snapshotToken) {
    return undefined;
  }
  const intent = record.intent;
  const base = { type: "model-picker", version: 1, snapshotToken } as const;
  if (intent === "reset" || intent === "cancel") {
    return { ...base, intent };
  }
  if (intent === "show-providers" || intent === "show-recents" || intent === "show-models") {
    const cursor = normalizeModelPickerToken(record.cursor);
    if (record.cursor !== undefined && !cursor) {
      return undefined;
    }
    if (intent !== "show-models") {
      return { ...base, intent, ...(cursor ? { cursor } : {}) };
    }
    const providerToken = normalizeModelPickerToken(record.providerToken);
    return providerToken
      ? { ...base, intent, providerToken, ...(cursor ? { cursor } : {}) }
      : undefined;
  }
  if (intent === "choose-model" || intent === "choose-runtime") {
    const providerToken = normalizeModelPickerToken(record.providerToken);
    const modelToken = normalizeModelPickerToken(record.modelToken);
    if (!providerToken || !modelToken) {
      return undefined;
    }
    if (intent === "choose-model") {
      return { ...base, intent, providerToken, modelToken };
    }
    const runtimeToken = normalizeModelPickerToken(record.runtimeToken);
    return runtimeToken ? { ...base, intent, providerToken, modelToken, runtimeToken } : undefined;
  }
  return undefined;
}

function normalizePresentationAction(raw: unknown): MessagePresentationAction | undefined {
  const record = toRecord(raw);
  if (!record) {
    return undefined;
  }
  const type = normalizeOptionalLowercaseString(record.type);
  if (type === "command") {
    const command = normalizeOptionalString(record.command);
    return command ? { type: "command", command } : undefined;
  }
  if (type === "callback") {
    const value = normalizeOptionalString(record.value);
    return value ? { type: "callback", value } : undefined;
  }
  if (type === "model-picker") {
    return normalizeModelPickerAction(record);
  }
  if (type === "approval") {
    if (record.type !== "approval") {
      return undefined;
    }
    const approvalId = record.approvalId;
    const approvalKind = record.approvalKind;
    const decision = record.decision;
    if (
      typeof approvalId !== "string" ||
      !isWellFormedApprovalId(approvalId) ||
      (approvalKind !== "exec" && approvalKind !== "plugin" && approvalKind !== "system-agent") ||
      (decision !== "allow-once" && decision !== "allow-always" && decision !== "deny")
    ) {
      return undefined;
    }
    return { type: "approval", approvalId, approvalKind, decision };
  }
  if (type === "question") {
    if (record.type !== "question") {
      return undefined;
    }
    const questionId = record.questionId;
    const optionValue = record.optionValue;
    if (typeof questionId !== "string" || !isWellFormedApprovalId(questionId)) {
      return undefined;
    }
    const intent = record.intent;
    if (intent === undefined) {
      return typeof optionValue === "string" && optionValue.trim()
        ? { type: "question", questionId, optionValue }
        : undefined;
    }
    if (intent === "custom-input") {
      return { type: "question", questionId, intent };
    }
    return undefined;
  }
  if (type === "url") {
    const url = normalizeOptionalString(record.url);
    return url ? { type: "url", url } : undefined;
  }
  if (type === "web-app") {
    const url = normalizeOptionalString(record.url);
    const widgetId = normalizeOptionalString(record.widgetId);
    if (url) {
      return { type: "web-app", url, ...(widgetId ? { widgetId } : {}) };
    }
    return widgetId ? { type: "web-app", widgetId } : undefined;
  }
  return undefined;
}

function normalizeButton(raw: unknown): InteractiveReplyButton | undefined {
  const record = toRecord(raw);
  if (!record) {
    return undefined;
  }
  const label = normalizeOptionalString(record.label) ?? normalizeOptionalString(record.text);
  const value =
    normalizeOptionalString(record.value) ??
    normalizeOptionalString(record.callbackData) ??
    normalizeOptionalString(record.callback_data);
  const url = normalizeOptionalString(record.url);
  const webAppRecord = toRecord(record.webApp) ?? toRecord(record.web_app);
  const webAppUrl = normalizeOptionalString(webAppRecord?.url);
  const action =
    record.action !== undefined ? normalizePresentationAction(record.action) : undefined;
  if (
    !label ||
    (record.action !== undefined && !action) ||
    (!action && !value && !url && !webAppUrl)
  ) {
    return undefined;
  }
  const priority =
    typeof record.priority === "number" && Number.isFinite(record.priority)
      ? record.priority
      : undefined;
  return {
    label,
    ...(action ? { action } : {}),
    ...(value ? { value } : {}),
    ...(url ? { url } : {}),
    ...(webAppUrl ? { webApp: { url: webAppUrl } } : {}),
    ...(priority !== undefined ? { priority } : {}),
    ...(record.disabled === true ? { disabled: true } : {}),
    ...(record.reusable === true ? { reusable: true } : {}),
    style: normalizeButtonStyle(record.style),
  };
}

function normalizeOption(raw: unknown): InteractiveReplyOption | undefined {
  const record = toRecord(raw);
  if (!record) {
    return undefined;
  }
  const label = normalizeOptionalString(record.label) ?? normalizeOptionalString(record.text);
  const value = normalizeOptionalString(record.value);
  const action = normalizePresentationOptionAction(record.action);
  if (!label || (record.action !== undefined && !action) || (!action && !value)) {
    return undefined;
  }
  return { label, ...(action ? { action } : {}), ...(value ? { value } : {}) };
}

function normalizePresentationOptionAction(raw: unknown): MessagePresentationOption["action"] {
  const action = normalizePresentationAction(raw);
  return action?.type === "command" ||
    action?.type === "callback" ||
    action?.type === "model-picker"
    ? action
    : undefined;
}

function normalizeList<T>(value: unknown, normalizeEntry: (entry: unknown) => T | undefined): T[] {
  return Array.isArray(value)
    ? value.map((entry) => normalizeEntry(entry)).filter((entry): entry is T => Boolean(entry))
    : [];
}

function normalizeInteractiveBlock(raw: unknown): InteractiveReplyBlock | undefined {
  const record = toRecord(raw);
  if (!record) {
    return undefined;
  }
  const type = normalizeOptionalLowercaseString(record.type);
  if (type === "text") {
    const text = normalizeOptionalString(record.text);
    return text ? { type: "text", text } : undefined;
  }
  return normalizeInteractiveControls(record, type);
}

function normalizeInteractiveControls(
  record: Record<string, unknown>,
  type: string | undefined,
): MessagePresentationInteractiveBlock | undefined {
  if (type === "buttons") {
    const buttons = normalizeList(record.buttons, normalizeButton);
    return buttons.length > 0 ? { type: "buttons", buttons } : undefined;
  }
  if (type === "select") {
    const options = normalizeList(record.options, normalizeOption);
    return options.length > 0
      ? {
          type: "select",
          placeholder: normalizeOptionalString(record.placeholder),
          options,
        }
      : undefined;
  }
  return undefined;
}

function normalizeChartSegments(value: unknown): MessagePresentationChartSegment[] | undefined {
  if (!Array.isArray(value) || value.length === 0) {
    return undefined;
  }
  const segments = value.map((entry) => {
    const record = toRecord(entry);
    const label = normalizeOptionalString(record?.label);
    const segmentValue = record?.value;
    return label && typeof segmentValue === "number" && Number.isFinite(segmentValue)
      ? { label, value: segmentValue }
      : undefined;
  });
  return segments.every((segment): segment is MessagePresentationChartSegment =>
    Boolean(segment && segment.value > 0),
  )
    ? segments
    : undefined;
}

type UniqueLabelsResult =
  | { labels: string[]; failedIndex?: undefined; duplicate?: undefined }
  | { labels?: undefined; failedIndex: number; duplicate: boolean };

function parseUniqueLabels(value: unknown): UniqueLabelsResult | undefined {
  if (!Array.isArray(value) || value.length === 0) {
    return undefined;
  }
  const labels: string[] = [];
  const seen = new Set<string>();
  for (const [index, entry] of value.entries()) {
    const normalized = normalizeOptionalString(entry);
    if (!normalized) {
      return { failedIndex: index, duplicate: false };
    }
    if (seen.has(normalized)) {
      return { failedIndex: index, duplicate: true };
    }
    seen.add(normalized);
    labels.push(normalized);
  }
  return { labels };
}

function normalizeUniqueLabels(value: unknown): string[] | undefined {
  return parseUniqueLabels(value)?.labels;
}

function normalizeChartSeries(params: {
  value: unknown;
  categoryCount: number;
}): MessagePresentationChartSeries[] | undefined {
  if (!Array.isArray(params.value) || params.value.length === 0) {
    return undefined;
  }
  const series = params.value.map((entry) => {
    const record = toRecord(entry);
    const name = normalizeOptionalString(record?.name);
    const values = record?.values;
    if (
      !name ||
      !Array.isArray(values) ||
      values.length !== params.categoryCount ||
      !values.every((value) => typeof value === "number" && Number.isFinite(value))
    ) {
      return undefined;
    }
    return { name, values: values as number[] };
  });
  if (
    !series.every((entry): entry is MessagePresentationChartSeries => Boolean(entry)) ||
    new Set(series.map((entry) => entry.name)).size !== series.length
  ) {
    return undefined;
  }
  return series;
}

function normalizeChartBlock(
  record: Record<string, unknown>,
): MessagePresentationChartBlock | undefined {
  const title = normalizeOptionalString(record.title);
  const chartType = normalizeOptionalLowercaseString(record.chartType);
  if (!title) {
    return undefined;
  }
  if (chartType === "pie") {
    const segments = normalizeChartSegments(record.segments);
    return segments ? { type: "chart", chartType, title, segments } : undefined;
  }
  if (chartType !== "bar" && chartType !== "area" && chartType !== "line") {
    return undefined;
  }
  const categories = normalizeUniqueLabels(record.categories);
  if (!categories) {
    return undefined;
  }
  const series = normalizeChartSeries({ value: record.series, categoryCount: categories.length });
  if (!series) {
    return undefined;
  }
  const xLabel = normalizeOptionalString(record.xLabel);
  const yLabel = normalizeOptionalString(record.yLabel);
  return {
    type: "chart",
    chartType,
    title,
    categories,
    series,
    ...(xLabel ? { xLabel } : {}),
    ...(yLabel ? { yLabel } : {}),
  };
}

export type PresentationTableBlockParseResult =
  | { block: MessagePresentationTableBlock; error?: undefined }
  | { block?: undefined; error: string };

export function parsePresentationTableBlock(
  record: Record<string, unknown>,
  blockIndex: number,
): PresentationTableBlockParseResult {
  const prefix = `presentation.blocks[${blockIndex}]`;
  const caption = normalizeOptionalString(record.caption);
  if (!caption) {
    return { error: `${prefix}.caption required` };
  }
  if (!Array.isArray(record.headers) || record.headers.length === 0) {
    return { error: `${prefix}.headers must be a non-empty array` };
  }
  const parsedHeaders = parseUniqueLabels(record.headers);
  if (!parsedHeaders?.labels) {
    const index = parsedHeaders?.failedIndex ?? 0;
    return {
      error: parsedHeaders?.duplicate
        ? `${prefix}.headers[${index}] duplicates an earlier header`
        : `${prefix}.headers[${index}] must not be empty`,
    };
  }
  const headers = parsedHeaders.labels;
  if (!Array.isArray(record.rows) || record.rows.length === 0) {
    return { error: `${prefix}.rows must be a non-empty array` };
  }
  const rows: MessagePresentationTableCell[][] = [];
  for (const [rowIndex, row] of record.rows.entries()) {
    if (!Array.isArray(row) || row.length !== headers.length) {
      return { error: `${prefix}.rows[${rowIndex}] must have ${headers.length} cells` };
    }
    const cells: MessagePresentationTableCell[] = [];
    for (const [cellIndex, cell] of row.entries()) {
      const normalized =
        typeof cell === "number"
          ? Number.isFinite(cell)
            ? cell
            : undefined
          : normalizeOptionalString(cell);
      if (normalized === undefined) {
        return {
          error:
            typeof cell === "string"
              ? `${prefix}.rows[${rowIndex}][${cellIndex}] must not be empty`
              : `${prefix}.rows[${rowIndex}][${cellIndex}] must be a non-empty string or finite number`,
        };
      }
      cells.push(normalized);
    }
    rows.push(cells);
  }
  const rowHeaderColumnIndex = record.rowHeaderColumnIndex;
  if (
    rowHeaderColumnIndex !== undefined &&
    (typeof rowHeaderColumnIndex !== "number" ||
      !Number.isInteger(rowHeaderColumnIndex) ||
      rowHeaderColumnIndex < 0 ||
      rowHeaderColumnIndex >= headers.length)
  ) {
    return {
      error: `${prefix}.rowHeaderColumnIndex must be an integer between 0 and ${headers.length - 1}`,
    };
  }
  return {
    block: {
      type: "table",
      caption,
      headers,
      rows,
      ...(typeof rowHeaderColumnIndex === "number" ? { rowHeaderColumnIndex } : {}),
    },
  };
}

function normalizeTableBlock(
  record: Record<string, unknown>,
): MessagePresentationTableBlock | undefined {
  return parsePresentationTableBlock(record, 0).block;
}

export function normalizeLegacyInteractiveReply(raw: unknown): LegacyInteractiveReply | undefined {
  const record = toRecord(raw);
  if (!record) {
    return undefined;
  }
  const blocks = normalizeList(record.blocks, normalizeInteractiveBlock);
  return blocks.length > 0 ? { blocks } : undefined;
}

/** @deprecated Use normalizeMessagePresentation. */
export const normalizeInteractiveReply = normalizeLegacyInteractiveReply;

function isPresentationContinuation(raw: unknown): boolean {
  const record = toRecord(raw);
  return Boolean(
    record &&
    Object.getOwnPropertyDescriptor(record, PRESENTATION_FALLBACK_CONTINUATION)?.value === true,
  );
}

function normalizePresentationBlock(
  raw: unknown,
  followedByContinuation: boolean,
): MessagePresentationBlock | undefined {
  const record = toRecord(raw);
  if (!record) {
    return undefined;
  }
  const type = normalizeOptionalLowercaseString(record.type);
  if (type === "text" || type === "context") {
    const continuation = isPresentationContinuation(record);
    const text =
      (continuation || followedByContinuation) && typeof record.text === "string"
        ? record.text
        : normalizeOptionalString(record.text);
    const block: MessagePresentationBlock | undefined = text ? { type, text } : undefined;
    if (block && continuation) {
      Object.defineProperty(block, PRESENTATION_FALLBACK_CONTINUATION, { value: true });
    }
    return block;
  }
  if (type === "divider") {
    return { type: "divider" };
  }
  if (type === "chart") {
    return normalizeChartBlock(record);
  }
  if (type === "table") {
    return normalizeTableBlock(record);
  }
  return normalizeInteractiveControls(record, type);
}

export function normalizeMessagePresentation(raw: unknown): MessagePresentation | undefined {
  const record = toRecord(raw);
  if (!record) {
    return undefined;
  }
  const rawBlocks: unknown[] = Array.isArray(record.blocks) ? record.blocks : [];
  const blocks = rawBlocks.flatMap((block, index) => {
    const normalized = normalizePresentationBlock(
      block,
      isPresentationContinuation(rawBlocks[index + 1]),
    );
    return normalized ? [normalized] : [];
  });
  const title =
    isPresentationContinuation(rawBlocks[0]) && typeof record.title === "string"
      ? record.title
      : normalizeOptionalString(record.title);
  if (!title && blocks.length === 0) {
    return undefined;
  }
  const titleUrl = title ? normalizeOptionalString(record.titleUrl) : undefined;
  return {
    ...(title ? { title } : {}),
    ...(titleUrl ? { titleUrl } : {}),
    tone: normalizePresentationTone(record.tone),
    blocks,
  };
}

/**
 * @deprecated Use hasMessagePresentationBlocks.
 */
export const hasInteractiveReplyBlocks = hasLegacyInteractiveReplyBlocks;

export function hasLegacyInteractiveReplyBlocks(value: unknown): value is LegacyInteractiveReply {
  return Boolean(normalizeLegacyInteractiveReply(value));
}

export function hasMessagePresentationBlocks(value: unknown): value is MessagePresentation {
  return Boolean(normalizeMessagePresentation(value));
}

/**
 * @deprecated Avoid producing InteractiveReply payloads; send MessagePresentation directly.
 */
export function presentationToInteractiveReply(
  presentation: MessagePresentation,
): InteractiveReply | undefined {
  const blocks: InteractiveReplyBlock[] = [];
  if (presentation.title) {
    blocks.push({ type: "text", text: presentation.title });
  }
  for (const block of presentation.blocks) {
    if (block.type === "text" || block.type === "context") {
      blocks.push({ type: "text", text: block.text });
      continue;
    }
    if (block.type === "buttons") {
      const buttons: InteractiveReplyButton[] = [];
      for (const button of block.buttons.filter((candidate) =>
        resolveMessagePresentationButtonAction(candidate, { modelPicker: true }),
      )) {
        const action = button.action;
        const value = action ? resolveMessagePresentationActionValue(action) : button.value;
        const url = action ? (action.type === "url" ? action.url : undefined) : button.url;
        const webApp = action
          ? action.type === "web-app" && action.url
            ? { url: action.url }
            : undefined
          : (button.webApp ?? button.web_app);
        buttons.push({
          label: button.label,
          style: button.style,
          ...(action ? { action } : {}),
          ...(value ? { value } : {}),
          ...(url ? { url } : {}),
          ...(webApp ? { webApp } : {}),
          ...(button.priority !== undefined ? { priority: button.priority } : {}),
          ...(button.disabled === true ? { disabled: true } : {}),
          ...(button.reusable === true ? { reusable: true } : {}),
        });
      }
      if (buttons.length > 0) {
        blocks.push({ type: "buttons", buttons });
      }
      continue;
    }
    if (block.type === "chart") {
      blocks.push({ type: "text", text: renderMessagePresentationChartFallbackText(block) });
      continue;
    }
    if (block.type === "table") {
      blocks.push({ type: "text", text: renderMessagePresentationTableFallbackText(block) });
      continue;
    }
    if (block.type === "select") {
      blocks.push({
        type: "select",
        placeholder: block.placeholder,
        options: block.options.map((option) => {
          const action =
            option.action !== undefined
              ? resolveMessagePresentationOptionAction(option, { modelPicker: true })
              : undefined;
          const value =
            option.action !== undefined
              ? resolveMessagePresentationActionValue(action)
              : option.value;
          return Object.assign(
            { label: option.label },
            action ? { action } : {},
            value ? { value } : {},
          );
        }),
      });
    }
  }
  if (presentation.titleUrl) {
    blocks.push({ type: "text", text: presentation.titleUrl });
  }
  return blocks.length > 0 ? { blocks } : undefined;
}

export function isMessagePresentationInteractiveBlock(
  block: MessagePresentationBlock,
): block is MessagePresentationInteractiveBlock {
  return block.type === "buttons" || block.type === "select";
}

/**
 * @deprecated Avoid producing InteractiveReply payloads; send MessagePresentation directly.
 */
export function presentationToInteractiveControlsReply(
  presentation: MessagePresentation,
): InteractiveReply | undefined {
  return presentationToInteractiveReply({
    blocks: presentation.blocks.filter(isMessagePresentationInteractiveBlock),
  });
}

export function legacyInteractiveReplyToPresentation(
  interactive: LegacyInteractiveReply,
): MessagePresentation | undefined {
  const blocks = interactive.blocks.map((block): MessagePresentationBlock => {
    if (block.type === "text") {
      return { type: "text", text: block.text };
    }
    if (block.type === "buttons") {
      return { type: "buttons", buttons: block.buttons };
    }
    return {
      type: "select",
      placeholder: block.placeholder,
      options: block.options,
    };
  });
  return blocks.length > 0 ? { blocks } : undefined;
}

/**
 * @deprecated Legacy bridge for old InteractiveReply payloads. New producers should send MessagePresentation.
 */
export const interactiveReplyToPresentation = legacyInteractiveReplyToPresentation;

export function renderMessagePresentationControlFallbackLabel(
  control: Pick<
    MessagePresentationButton,
    "label" | "action" | "value" | "url" | "webApp" | "web_app" | "disabled"
  >,
): string {
  if (control.disabled) {
    return control.label;
  }
  const action = resolveMessagePresentationButtonAction(control);
  if (action?.type === "url" || (action?.type === "web-app" && action.url)) {
    return `${control.label}: ${action.url}`;
  }
  if (action?.type === "command") {
    return `${control.label}: \`${action.command}\``;
  }
  return control.label;
}

export function renderMessagePresentationFallbackText(params: {
  presentation?: MessagePresentation;
  emptyFallback?: string | null;
  text?: string | null;
}): string {
  const lines: string[] = [];
  const text = normalizeOptionalString(params.text);
  if (text) {
    lines.push(text);
  }
  const presentation = params.presentation;
  if (!presentation) {
    return lines.join("\n\n");
  }
  if (presentation.title) {
    lines.push(presentation.title);
  }
  for (const block of presentation.blocks) {
    if (block.type === "text" || block.type === "context") {
      if (isPresentationContinuation(block) && lines.length) {
        lines[lines.length - 1] += block.text;
      } else {
        lines.push(block.text);
      }
      continue;
    }
    if (block.type === "buttons") {
      const labels = block.buttons
        .map(renderMessagePresentationControlFallbackLabel)
        .filter(Boolean);
      if (labels.length > 0) {
        lines.push(labels.map((label) => `- ${label}`).join("\n"));
      }
      continue;
    }
    if (block.type === "chart") {
      lines.push(renderMessagePresentationChartFallbackText(block));
      continue;
    }
    if (block.type === "table") {
      lines.push(renderMessagePresentationTableFallbackText(block));
      continue;
    }
    if (block.type === "select") {
      const labels = block.options
        .map(renderMessagePresentationControlFallbackLabel)
        .filter(Boolean);
      if (labels.length > 0) {
        const heading = block.placeholder ? `${block.placeholder}:` : "Options:";
        lines.push(`${heading}\n${labels.map((label) => `- ${label}`).join("\n")}`);
      }
    }
  }
  if (presentation.titleUrl) {
    lines.push(presentation.titleUrl);
  }
  const rendered = lines.join("\n\n");
  return rendered || normalizeOptionalString(params.emptyFallback) || "";
}

export function hasReplyChannelData(value: unknown): value is Record<string, unknown> {
  return Boolean(
    value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length > 0,
  );
}

export function hasReplyContent(params: {
  text?: string | null;
  mediaUrl?: string | null;
  mediaUrls?: ReadonlyArray<string | null | undefined>;
  interactive?: unknown;
  presentation?: unknown;
  hasChannelData?: boolean;
  extraContent?: boolean;
}): boolean {
  const text = normalizeOptionalString(params.text);
  const mediaUrl = normalizeOptionalString(params.mediaUrl);
  return Boolean(
    text ||
    mediaUrl ||
    params.mediaUrls?.some((entry) => Boolean(normalizeOptionalString(entry))) ||
    hasMessagePresentationBlocks(params.presentation) ||
    hasLegacyInteractiveReplyBlocks(params.interactive) ||
    params.hasChannelData ||
    params.extraContent,
  );
}

export function hasReplyPayloadContent(
  payload: {
    text?: string | null;
    mediaUrl?: string | null;
    mediaUrls?: ReadonlyArray<string | null | undefined>;
    interactive?: unknown;
    presentation?: unknown;
    channelData?: unknown;
    location?: unknown;
  },
  options?: {
    trimText?: boolean;
    hasChannelData?: boolean;
    extraContent?: boolean;
  },
): boolean {
  return hasReplyContent({
    text: payload.text,
    mediaUrl: payload.mediaUrl,
    mediaUrls: payload.mediaUrls,
    interactive: payload.interactive,
    presentation: payload.presentation,
    hasChannelData: options?.hasChannelData ?? hasReplyChannelData(payload.channelData),
    extraContent: options?.extraContent ?? payload.location != null,
  });
}

export function resolveLegacyInteractiveTextFallback(params: {
  text?: string;
  interactive?: LegacyInteractiveReply;
}): string | undefined {
  const text = normalizeOptionalString(params.text);
  if (text) {
    return params.text;
  }
  const interactiveText = (params.interactive?.blocks ?? [])
    .filter((block): block is LegacyInteractiveReplyTextBlock => block.type === "text")
    .map((block) => block.text.trim())
    .filter(Boolean)
    .join("\n\n");
  return interactiveText || params.text;
}
/** @deprecated Use renderMessagePresentationFallbackText with MessagePresentation. */
export const resolveInteractiveTextFallback = resolveLegacyInteractiveTextFallback;
