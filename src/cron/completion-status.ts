import { normalizeOptionalString } from "@openclaw/normalization-core";
import { flattenMarkdownToPlainText } from "@openclaw/normalization-core/markdown-plain-text";
import { stripHeartbeatToken } from "../auto-reply/heartbeat.js";
import type { NormalizeReplySkipReason } from "../auto-reply/reply/normalize-reply-skip-reason.js";
import { isSilentReplyText } from "../auto-reply/tokens.js";

function extractVisibleMarkdownText(text: string): string {
  const lines = text.split(/\r?\n/);
  const outsideLines: string[] = [];
  const fencedChunks: string[] = [];
  let openFence: { char: string; length: number; quoteDepth: number } | undefined;
  let currentFenceLines: string[] = [];

  for (const line of lines) {
    const quotePrefixMatch = /^(?: {0,3}>[ \t]?)+/.exec(line);
    const quotePrefix = quotePrefixMatch?.[0] ?? "";
    const quoteDepth = quotePrefix ? (quotePrefix.match(/>/g)?.length ?? 0) : 0;
    const unquoted = quotePrefix ? line.slice(quotePrefix.length) : line;

    if (!openFence) {
      const openMatch = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)$/.exec(unquoted);
      const marker = openMatch?.[1];
      const fenceChar = marker?.[0];
      const info = openMatch?.[2] ?? "";
      if (marker && fenceChar && (fenceChar === "~" || !info.includes("`"))) {
        openFence = { char: fenceChar, length: marker.length, quoteDepth };
        currentFenceLines = [];
        continue;
      }
      outsideLines.push(line);
      continue;
    }
    if (openFence.quoteDepth > 0 && quoteDepth < openFence.quoteDepth) {
      const body = currentFenceLines.join("\n").trim();
      if (body) {
        fencedChunks.push(body);
      }
      openFence = undefined;
      currentFenceLines = [];
      outsideLines.push(line);
      continue;
    }
    const contentLine = openFence.quoteDepth > 0 ? unquoted : line;
    const closeMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(contentLine);
    const closer = closeMatch?.[1];
    if (closer && closer[0] === openFence.char && closer.length >= openFence.length) {
      const body = currentFenceLines.join("\n").trim();
      if (body) {
        fencedChunks.push(body);
      }
      openFence = undefined;
      currentFenceLines = [];
      continue;
    }
    currentFenceLines.push(contentLine);
  }
  if (openFence) {
    const body = currentFenceLines.join("\n").trim();
    if (body) {
      fencedChunks.push(body);
    }
  }

  const outsideText = outsideLines
    .join("\n")
    .replace(/`{3,}([^\r\n]*?)`{3,}/g, (_match, inner: string) => {
      const trimmed = inner.trim();
      if (trimmed) {
        fencedChunks.push(trimmed);
      }
      return " ";
    });
  const plainOutside = flattenMarkdownToPlainText(outsideText).trim();
  const visibleParts = [...(plainOutside ? [plainOutside] : []), ...fencedChunks];
  return visibleParts.join("\n").trim();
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
