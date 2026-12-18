import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { ReplyToMode } from "../../config/types.js";

export function isSingleUseReplyToMode(mode: ReplyToMode): boolean {
  return mode === "first" || mode === "batched";
}

export function createReplyReferencePlanner(options: {
  replyToMode: ReplyToMode;
  existingId?: string;
  startId?: string;
  allowReference?: boolean;
  hasReplied?: boolean;
}) {
  let hasReplied = options.hasReplied ?? false;
  const allowReference = options.allowReference !== false;
  const existingId = normalizeOptionalString(options.existingId);
  const startId = normalizeOptionalString(options.startId);

  const resolve = (): string | undefined => {
    if (
      !allowReference ||
      options.replyToMode === "off" ||
      (isSingleUseReplyToMode(options.replyToMode) && hasReplied)
    ) {
      return undefined;
    }
    return existingId ?? startId;
  };

  return {
    peek: resolve,
    use() {
      const id = resolve();
      if (id) {
        hasReplied = true;
      }
      return id;
    },
    markSent() {
      hasReplied = true;
    },
    hasReplied: () => hasReplied,
  };
}
