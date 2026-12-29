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
  reportFailure: () => void,
) {
  const lines = new Map<string, string>();
  let messageId: string | undefined;
  let pending = Promise.resolve();
  let state: "open" | "sealed" | "closed" | "failed" = "open";

  const publish = (status?: string) => {
    const text = [[...lines.values()].join("\n"), status].filter(Boolean).join("\n\n");
    pending = pending
      .then(async () => {
        if (state === "failed" || (status ? !messageId : state !== "open")) {
          return;
        }
        const card = buildStructuredCard(text, { header, updateMulti: true });
        if (!messageId) {
          messageId = (await sendCardFeishu({ ...target, card })).messageId;
        } else {
          await editMessageFeishu({
            cfg: target.cfg,
            accountId: target.accountId,
            messageId,
            card,
          });
        }
      })
      .catch(() => {
        state = "failed";
        reportFailure();
      });
    return pending;
  };

  const onItemEvent: NonNullable<GetReplyOptions["onItemEvent"]> = async (item) => {
    if (
      state !== "open" ||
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
    await publish();
    return false;
  };

  return {
    onItemEvent,
    stop() {
      if (state === "open") {
        state = "sealed";
      }
    },
    close(status: string) {
      if (state === "closed" || state === "failed") {
        return pending;
      }
      state = "closed";
      return lines.size ? publish(status) : pending;
    },
  };
}
