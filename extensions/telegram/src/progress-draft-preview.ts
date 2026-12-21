import {
  compactChannelProgressDraftLine,
  formatChannelProgressDraftDiffStat,
  isChannelProgressAttentionLine,
  resolveChannelProgressDraftMaxLineChars,
  resolveChannelProgressDraftMaxLines,
  resolveChannelStreamingPreviewToolProgress,
  selectPlanChecklistSteps,
  type ChannelProgressDraftCompositorLine,
  type ChannelProgressDraftCompositorSnapshot,
} from "openclaw/plugin-sdk/channel-outbound";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveTelegramAccount } from "./accounts.js";
import type { TelegramDraftPreview } from "./draft-stream-message.js";
import { escapeTelegramHtml, renderTelegramHtmlText } from "./format.js";
import { resolveTelegramPreviewStreamMode } from "./preview-streaming.js";
import type { TelegramToolTiming } from "./progress-timing.js";
import type { InputRichBlock, RichText } from "./rich-block-model.js";
import { markdownToTelegramRichBlocks } from "./rich-blocks.js";
import { buildTelegramRichBlocksPlan } from "./rich-message.js";
import { resolveTelegramRichMessages } from "./rich-messages-config.js";

function isTelegramProgressPriorityLine(line: ChannelProgressDraftCompositorLine): boolean {
  if (typeof line === "string") {
    return false;
  }
  const status = line.status?.toLowerCase();
  if (line.kind === "item" && line.toolName?.trim() && status === "failed") {
    return false;
  }
  return (
    line.kind === "approval" || status === "failed" || status === "error" || status === "blocked"
  );
}

type ProgressText = { html: string; rich: RichText };

function styleProgressText(text: ProgressText, style: "bold" | "italic"): ProgressText {
  const tag = { bold: "b", italic: "i" }[style];
  return { html: `<${tag}>${text.html}</${tag}>`, rich: { type: style, text: text.rich } };
}

function literalProgressText(text: string, style?: "bold" | "italic"): ProgressText {
  const literal = { html: escapeTelegramHtml(text), rich: text };
  return style ? styleProgressText(literal, style) : literal;
}

function joinProgressText(parts: ProgressText[], separator: string): ProgressText {
  return {
    html: parts.map((part) => part.html).join(separator === "\n" ? "<br>" : separator),
    rich: parts.flatMap((part, index) => (index ? [separator, part.rich] : [part.rich])),
  };
}

function markdownProgressText(text: string): ProgressText {
  const { blocks } = markdownToTelegramRichBlocks(text, { skipEntityDetection: true });
  return {
    html: renderTelegramHtmlText(text),
    rich: blocks[0]?.type === "paragraph" ? blocks[0].text : text,
  };
}

function progressLineText(
  line: ChannelProgressDraftCompositorLine,
  maxLineChars: number,
  timing?: TelegramToolTiming,
): ProgressText {
  const compact = (text: string) => compactChannelProgressDraftLine(text, maxLineChars);
  if (
    typeof line === "string" ||
    (!line.icon && (!line.label || (line.kind === "item" && !line.toolName)))
  ) {
    const text = compact(typeof line === "string" ? line : line.text);
    return markdownProgressText(text);
  }
  const tool = Boolean(line.toolName);
  const when = tool ? timing?.read(line) : undefined;
  const suffix = when ? `· ${when.duration ?? "⏳"}` : undefined;
  const label = [line.icon, when?.stamp, line.label].filter(Boolean).join(" ");
  const detail =
    line.detail && line.detail !== line.label
      ? line.detail
      : !line.toolName && line.text.trim() !== label
        ? line.text
        : undefined;
  const status =
    line.status &&
    line.status !== "completed" &&
    !(when && line.status === "running") &&
    line.status !== line.detail
      ? line.status
      : undefined;
  const fixedChars =
    Array.from(label).length +
    (suffix ? Array.from(suffix).length + 1 : 0) +
    (status ? Array.from(status).length + 1 : 0);
  if (fixedChars >= maxLineChars) {
    if (when) {
      return progressLineText(line, maxLineChars);
    }
    return literalProgressText(compact([label, detail, status].filter(Boolean).join(" ")));
  }
  const heading = tool
    ? joinProgressText(
        [
          ...(line.icon ? [literalProgressText(line.icon)] : []),
          ...(when ? [literalProgressText(when.stamp, "bold")] : []),
          literalProgressText(line.label, "bold"),
        ],
        " ",
      )
    : literalProgressText(label, "bold");
  const parts = [heading];
  const detailPrefix = tool ? "· " : "";
  const detailSpacing = Array.from(detailPrefix).length + 1;
  if (detail && fixedChars + detailSpacing < maxLineChars) {
    const detailBudget = maxLineChars - fixedChars - detailSpacing;
    parts.push(
      literalProgressText(detailPrefix + compactChannelProgressDraftLine(detail, detailBudget)),
    );
  }
  if (status) {
    parts.push(literalProgressText(status, "italic"));
  }
  if (suffix) {
    parts.push(literalProgressText(suffix));
  }
  return joinProgressText(parts, " ");
}

export function renderTelegramProgressDraftPreview(
  snapshot: ChannelProgressDraftCompositorSnapshot,
  options: {
    richMessages: boolean;
    maxLines: number;
    maxLineChars: number;
    toolProgress: boolean;
    silent?: boolean;
    toolTiming?: TelegramToolTiming;
  },
): TelegramDraftPreview {
  const { maxLines, maxLineChars } = options;
  const compact = (text: string) => compactChannelProgressDraftLine(text, maxLineChars);
  const activity =
    snapshot.statusHeadline || snapshot.plan?.length
      ? snapshot.lines.filter(
          (line) => typeof line !== "string" && !line.id?.startsWith("reasoning:"),
        )
      : snapshot.lines;
  const isPriorityLine = options.toolProgress
    ? isTelegramProgressPriorityLine
    : isChannelProgressAttentionLine;
  const attention = activity.filter(isPriorityLine);
  const checklist = selectPlanChecklistSteps(snapshot.plan ?? [], {
    maxLines:
      maxLines - Math.max(attention.length, options.toolProgress && activity.length ? 1 : 0),
  });
  const checklistLines = checklist.steps.length + (checklist.summary ? 1 : 0);
  const lineBudget = Math.max(0, maxLines - checklistLines);
  const lines = [...activity.filter((line) => !isPriorityLine(line)), ...attention];
  const visibleLines = lineBudget ? lines.slice(-lineBudget) : [];
  const diffStat =
    visibleLines.length + checklistLines < maxLines
      ? formatChannelProgressDraftDiffStat(snapshot.diffStat)
      : undefined;
  const label =
    checklistLines || visibleLines.length + (diffStat ? 1 : 0) < maxLines
      ? snapshot.label
      : undefined;
  const blocks: InputRichBlock[] = [];
  const html: string[] = [];
  const addParagraph = (text: ProgressText) => {
    blocks.push({ type: "paragraph", text: text.rich });
    html.push(text.html);
  };
  if (label) {
    addParagraph(literalProgressText(compact(label), "bold"));
  }
  if (snapshot.statusHeadline) {
    const text = compact(snapshot.statusHeadline);
    const plain = snapshot.statusHeadlineFormat === "plain";
    const status = plain ? literalProgressText(text) : markdownProgressText(text);
    addParagraph(label ? status : styleProgressText(status, "bold"));
  }
  if (visibleLines.length) {
    addParagraph(
      joinProgressText(
        visibleLines.map((line) => progressLineText(line, maxLineChars, options.toolTiming)),
        "\n",
      ),
    );
  }
  if (checklist.summary) {
    addParagraph(literalProgressText(compact(checklist.summary)));
  }
  if (checklist.steps.length) {
    blocks.push({
      type: "list",
      items: checklist.steps.map((step) => {
        const active = step.status === "in_progress";
        const text = literalProgressText(
          compact(active ? `${step.step} (in progress)` : step.step),
          active ? "bold" : undefined,
        );
        const completed = step.status === "completed";
        html.push(`${completed ? "[x]" : "[ ]"} ${text.html}`);
        return {
          blocks: [{ type: "paragraph", text: text.rich }],
          has_checkbox: true as const,
          is_checked: completed || undefined,
        };
      }),
    });
  }
  if (diffStat) {
    addParagraph(literalProgressText(compact(diffStat)));
  }
  const plan = buildTelegramRichBlocksPlan(blocks, { skipEntityDetection: true });
  return {
    ...(options.richMessages
      ? { text: plan.plainText, richMessage: plan.richMessage }
      : { text: html.join("<br>"), parseMode: "HTML" }),
    complete: true,
    linkPreview: false,
    silent: options.silent,
  };
}

export function renderTelegramAccountProgressDraftPreview(
  snapshot: ChannelProgressDraftCompositorSnapshot,
  params: { cfg: OpenClawConfig; accountId?: string | null },
): TelegramDraftPreview {
  const accountConfig = resolveTelegramAccount(params).config;
  const streamMode = resolveTelegramPreviewStreamMode(accountConfig);
  return renderTelegramProgressDraftPreview(snapshot, {
    richMessages: resolveTelegramRichMessages({ ...params, accountConfig }),
    toolProgress: resolveChannelStreamingPreviewToolProgress(
      accountConfig,
      streamMode !== "progress",
      streamMode,
    ),
    maxLines: resolveChannelProgressDraftMaxLines(accountConfig),
    maxLineChars: resolveChannelProgressDraftMaxLineChars(accountConfig),
  });
}
