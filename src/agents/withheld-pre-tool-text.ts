import { isPromiseLike } from "@openclaw/normalization-core/promise-like";
import { resolveSendableOutboundReplyParts } from "openclaw/plugin-sdk/reply-payload";
import { parseReplyDirectives } from "../auto-reply/reply/reply-directives.js";
import { isSilentReplyText } from "../auto-reply/tokens.js";
import { settleProgressVisibilityCallbackResult } from "../channels/progress-visibility.js";
import type { AgentMessage } from "./runtime/index.js";
import { extractToolResultId } from "./tool-call-id.js";

export const WITHHELD_PRE_TOOL_TEXT_NOTICE =
  "Note: Your text before this tool call was not delivered to the user (this channel only delivers the final reply after tool calls). Include any important details or questions from it in your final response.";

const MEDIA_OR_VOICE_RE = /(?:^|\n)\s*(?:MEDIA:|\[\[audio_as_voice\]\])/i;

export type WithheldPreToolRecord = {
  message?: AgentMessage;
  toolCallIds: readonly string[];
  eligible: boolean;
  visible: boolean;
  decided: boolean;
  pending: Set<Promise<void>>;
};
export type WithheldPreToolTracker = ReturnType<typeof createWithheldPreToolTracker>;

export function hasEligiblePreToolText(msg: Extract<AgentMessage, { role: "assistant" }>): boolean {
  if (msg.openclawDelivery?.audioAsVoice || msg.openclawDelivery?.mediaUrls?.length) {
    return false;
  }
  const blocks = Array.isArray(msg.content) ? msg.content : [];
  const cut = blocks.findIndex((b) => b.type === "toolCall");
  const preTool = blocks
    .slice(0, cut >= 0 ? cut : blocks.length)
    .filter((b): b is { type: "text"; text: string } => b.type === "text")
    .map((b) => b.text)
    .join("\n");
  const parsed = parseReplyDirectives(preTool);
  const trimmed = parsed.text?.trim();
  const { mediaUrls } = resolveSendableOutboundReplyParts(parsed, { text: "" });
  return (
    Boolean(trimmed) &&
    !isSilentReplyText(trimmed) &&
    !MEDIA_OR_VOICE_RE.test(trimmed!) &&
    mediaUrls.length === 0 &&
    !parsed.audioAsVoice
  );
}

async function waitBounded(pending: Promise<void>[], ms: number, signal?: AbortSignal) {
  if (pending.length === 0 || ms <= 0 || signal?.aborted) {
    return;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let done!: () => void;
  try {
    await Promise.race([
      Promise.all(pending),
      new Promise<void>((resolve) => {
        done = () => resolve();
        timer = setTimeout(done, ms);
        timer.unref?.();
        signal?.addEventListener("abort", done, { once: true });
      }),
    ]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", done);
  }
}

function findTargetIndex(messages: AgentMessage[], r: WithheldPreToolRecord): number {
  const ids = new Set(r.toolCallIds);
  const idOf = (m?: AgentMessage) =>
    m?.role === "toolResult" && Array.isArray(m.content) ? extractToolResultId(m) : undefined;
  const start = r.message ? messages.lastIndexOf(r.message) : -1;
  if (start >= 0) {
    for (let i = start + 1; i < messages.length && messages[i]?.role !== "assistant"; i++) {
      if (ids.has(idOf(messages[i]) ?? "")) {
        return i;
      }
    }
  }
  let best = -1;
  for (let i = messages.length - 1; i >= 0 && ids.size > 0; i--) {
    best = ids.delete(idOf(messages[i]) ?? "") ? i : best;
  }
  return best;
}

export function createWithheldPreToolTracker(options?: { observationWaitMs?: number }) {
  const waitMs = options?.observationWaitMs ?? 2_000;
  const records: WithheldPreToolRecord[] = [];
  const track = (r: WithheldPreToolRecord | undefined, p: Promise<void>) => {
    if (!r) {
      return;
    }
    const settled = p.catch(() => {});
    void settled.finally(() => r.pending.delete(settled));
    r.pending.add(settled);
  };
  return {
    openRecord(): WithheldPreToolRecord {
      const r: WithheldPreToolRecord = {
        toolCallIds: [],
        eligible: false,
        visible: false,
        decided: false,
        pending: new Set(),
      };
      records.push(r);
      return r;
    },
    registerEligible(
      r: WithheldPreToolRecord | undefined,
      message: AgentMessage,
      ids: readonly string[],
    ) {
      if (r && ids.length > 0) {
        Object.assign(r, { message, toolCallIds: ids, eligible: true });
      }
    },
    trackPending: track,
    observe<T extends boolean | void | Promise<boolean | void>>(
      r: WithheldPreToolRecord | undefined,
      cb: () => T,
    ): T {
      const result = cb();
      if (!r || r.decided) {
        return result;
      }
      if (isPromiseLike(result)) {
        track(
          r,
          settleProgressVisibilityCallbackResult(result).then((o) => {
            r.visible = r.visible || (o.visible && !r.decided);
          }),
        );
      } else if (result !== false) {
        r.visible = true;
      }
      return result;
    },
    async annotateOutgoingMessages(messages: AgentMessage[], signal?: AbortSignal) {
      const deadline = Date.now() + waitMs;
      for (let pass = 0; pass < 2; pass++) {
        const pending = records
          .filter((r) => r.eligible && !r.visible && !r.decided)
          .flatMap((r) => Array.from(r.pending));
        if (pending.length === 0) {
          break;
        }
        await waitBounded(pending, deadline - Date.now(), signal);
      }
      let next: AgentMessage[] | undefined;
      for (const r of records) {
        if (!r.eligible || r.visible || r.toolCallIds.length === 0) {
          continue;
        }
        r.decided = true;
        const idx = findTargetIndex(messages, r);
        const target = idx >= 0 ? (next ?? messages)[idx] : undefined;
        const has =
          target?.role === "toolResult" &&
          Array.isArray(target.content) &&
          target.content.some(
            (b) => b.type === "text" && b.text.includes(WITHHELD_PRE_TOOL_TEXT_NOTICE),
          );
        if (target?.role === "toolResult" && Array.isArray(target.content) && !has) {
          next ??= messages.slice();
          next[idx] = {
            ...target,
            content: [
              ...target.content,
              { type: "text" as const, text: WITHHELD_PRE_TOOL_TEXT_NOTICE },
            ],
          };
        }
      }
      return next ?? messages;
    },
    clear() {
      records.length = 0;
    },
  };
}
