import { normalizeOptionalString } from "@openclaw/normalization-core";
import { markdownToIRWithMeta } from "../../packages/markdown-core/src/ir.js";
import { stripHeartbeatToken } from "../auto-reply/heartbeat.js";
import type { NormalizeReplySkipReason } from "../auto-reply/reply/normalize-reply-skip-reason.js";
import { isSilentReplyText } from "../auto-reply/tokens.js";

function extractVisibleMarkdownText(text: string): string {
  const { ir, tables } = markdownToIRWithMeta(text, {
    autolink: false,
    blockquotePrefix: "",
    enableTaskLists: true,
    headingStyle: "none",
    horizontalRuleText: "",
    linkify: false,
    tableMode: "block",
  });
  const edits: Array<{ start: number; end: number; replacement: string }> = [
    ...(ir.listItems ?? [])
      .flatMap((item) => [item.listMarker, item.taskMarker])
      .filter((range): range is { start: number; end: number } =>
        Boolean(range && range.end > range.start),
      )
      .map((range) => ({ start: range.start, end: range.end, replacement: "" })),
    ...tables.flatMap((table) => {
      const cells = [...table.headers, ...table.rows.flat()]
        .map((cell) => cell.trim())
        .filter(Boolean);
      if (cells.length === 0) {
        return [];
      }
      return [
        {
          start: table.placeholderOffset,
          end: table.placeholderOffset,
          replacement: `${cells.join("\n")}\n`,
        },
      ];
    }),
  ].toSorted((a, b) => a.start - b.start || a.end - b.end);
  if (edits.length === 0) {
    return ir.text.trim();
  }
  let output = "";
  let cursor = 0;
  for (const edit of edits) {
    if (edit.start > cursor) {
      output += ir.text.slice(cursor, edit.start);
    }
    output += edit.replacement;
    if (edit.end > cursor) {
      cursor = edit.end;
    }
  }
  return (output + ir.text.slice(cursor)).trim();
}

export function normalizeCronCompletionText(value: unknown): string | undefined {
  const text = normalizeOptionalString(value);
  if (!text) {
    return undefined;
  }
  const visible = extractVisibleMarkdownText(text);
  if (!visible || isSilentReplyText(text) || isSilentReplyText(visible)) {
    return undefined;
  }
  const visibleStripped = stripHeartbeatToken(visible, { mode: "message" });
  if (visibleStripped.shouldSkip) {
    return undefined;
  }
  const stripped = stripHeartbeatToken(text, { mode: "message" });
  if (stripped.shouldSkip) {
    return undefined;
  }
  return (
    (stripped.didStrip ? stripped.text : visibleStripped.didStrip ? visibleStripped.text : text) ||
    undefined
  );
}

type CronCompletionRunStatus = "ok" | "error" | "skipped";

type CronCompletionDeliveryStatus = "delivered" | "not-delivered" | "unknown" | "not-requested";

type CronCompletionJob = {
  delivery?: {
    bestEffort?: boolean;
  };
};

export type CronCompletionStatus = "succeeded" | "failed" | "unknown";

export function resolveCronCompletionStatus(params: {
  status?: CronCompletionRunStatus;
  delivered?: boolean;
  deliveryStatus?: CronCompletionDeliveryStatus;
  deliverySuppressionReason?: NormalizeReplySkipReason;
  requiredDelivery?: boolean;
}): CronCompletionStatus {
  if (params.status === "error" || params.status === "skipped") {
    return "failed";
  }
  if (params.status !== "ok") {
    return "unknown";
  }
  if (params.requiredDelivery === undefined) {
    return params.delivered === true ||
      params.deliveryStatus === "delivered" ||
      params.deliveryStatus === "not-requested"
      ? "succeeded"
      : "unknown";
  }
  if (
    !params.requiredDelivery ||
    params.deliveryStatus === "delivered" ||
    (params.deliveryStatus === "not-delivered" && params.deliverySuppressionReason !== undefined)
  ) {
    return "succeeded";
  }
  return params.deliveryStatus === "not-delivered" ? "failed" : "unknown";
}

export function resolveAdmittedCronCompletionStatus(
  job: CronCompletionJob,
  status: CronCompletionRunStatus,
  deliveryStatus: CronCompletionDeliveryStatus,
  deliverySuppressionReason?: NormalizeReplySkipReason,
): CronCompletionStatus {
  return resolveCronCompletionStatus({
    status,
    deliveryStatus,
    deliverySuppressionReason,
    requiredDelivery: job.delivery?.bestEffort !== true && deliveryStatus !== "not-requested",
  });
}
