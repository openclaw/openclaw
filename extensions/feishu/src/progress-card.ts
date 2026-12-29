import { isChannelPartialDeliveryError } from "openclaw/plugin-sdk/channel-inbound";
import { compactChannelProgressDraftLine } from "openclaw/plugin-sdk/channel-outbound";
import type { GetReplyOptions } from "openclaw/plugin-sdk/reply-runtime";
import { stripReasoningTagsFromText } from "openclaw/plugin-sdk/text-chunking";
import { escapeFeishuCardPlainText } from "./native-card.js";
import {
  buildStructuredCard,
  editMessageFeishu,
  sendCardFeishu,
  type CardHeaderConfig,
} from "./send.js";

type ProgressTarget = Omit<Parameters<typeof sendCardFeishu>[0], "card">;

export function createFeishuProgressCard(
  target: ProgressTarget,
  header: CardHeaderConfig | undefined,
  reportFailure: (
    operation: "create" | "update" | "close",
    category: "missing receipt" | "request failed",
  ) => void,
) {
  const lines = new Map<string, string>();
  let messageId: string | undefined;
  let pending: Promise<void> | undefined;
  let dirty = false;
  let sealed = false;
  let failed = false;
  let terminal: string | undefined;

  // The CLI drains callbacks before returning its answer. Only idle waits for the
  // transport. While a write is pending, keep just the newest card snapshot.
  async function flush() {
    while (dirty && !failed) {
      dirty = false;
      const status = terminal;
      if (sealed && !status) {
        break;
      }
      const operation = !messageId ? "create" : status ? "close" : "update";
      try {
        const text = [[...lines.values()].join("\n"), status].filter(Boolean).join("\n\n");
        const card = buildStructuredCard(text, { header, updateMulti: true });
        if (!messageId) {
          messageId = (await sendCardFeishu({ ...target, card })).messageId;
          if (!messageId) {
            failed = true;
            reportFailure("create", "missing receipt");
          }
        } else {
          await editMessageFeishu({
            cfg: target.cfg,
            accountId: target.accountId,
            messageId,
            card,
          });
        }
      } catch (error) {
        failed = true;
        const missingReceipt =
          operation === "create" &&
          isChannelPartialDeliveryError(error) &&
          !error.deliveryResult.messageIds?.length;
        reportFailure(operation, missingReceipt ? "missing receipt" : "request failed");
      }
    }
    pending = undefined;
  }

  function publish() {
    dirty = true;
    pending ??= flush();
    return pending;
  }

  const onItemEvent: NonNullable<GetReplyOptions["onItemEvent"]> = (item) => {
    if (
      sealed ||
      failed ||
      item.commandBearing ||
      item.kind !== "preamble" ||
      (item.phase !== undefined && item.phase !== "end") ||
      item.hideFromChannelProgress ||
      item.suppressChannelProgress ||
      item.suppressDurableProgress
    ) {
      return false;
    }
    const text = compactChannelProgressDraftLine(
      stripReasoningTagsFromText(item.progressText ?? "", { mode: "strict", trim: "both" }),
      120,
    );
    if (!text) {
      return false;
    }
    const key = item.itemId || text;
    const line = "💬 " + escapeFeishuCardPlainText(text);
    if (lines.get(key) === line) {
      return false;
    }
    lines.set(key, line);
    if (lines.size > 8) {
      const first = lines.keys().next();
      if (!first.done) {
        lines.delete(first.value);
      }
    }
    publish();
    return false;
  };

  return {
    onItemEvent,
    stop() {
      sealed = true;
    },
    close(status: string) {
      sealed = true;
      if (terminal || failed || !lines.size) {
        return pending;
      }
      terminal = status;
      return publish();
    },
  };
}
