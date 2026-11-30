import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import type { MessageReceiptPart } from "../../channels/message/types.js";
import type { MessagingToolSend } from "../embedded-agent-messaging.types.js";
import type { AgentToolResult } from "../runtime/index.js";

// Spreads keep the live post; serializing a tool or run result never publishes its contents.
export const deliveredMessageTextKey = Symbol.for("openclaw.messageDelivery.deliveredText");
export const progressPostKey = Symbol.for("openclaw.messageDelivery.progressPost");
export type ProgressPost = {
  text: string;
  normalized: string;
  channel: string;
  accountId?: string;
  channelId?: string;
  teamId?: string;
  messageIds: readonly string[];
};
export function visibleMessageText(text: string) {
  return { text, normalized: normalizeTextForComparison(text) };
}

export type MessagingToolText = {
  text?: string;
  [deliveredMessageTextKey]?: string;
  [progressPostKey]?: ProgressPost;
};

const appliedMutation = Symbol.for("openclaw.messageAction.appliedMutation");
const receiptTeamId = Symbol.for("openclaw.messageAction.teamId");
export function readMessageReceiptTeamId(part?: MessageReceiptPart): string | undefined {
  return part && receiptTeamId in part && typeof part[receiptTeamId] === "string"
    ? part[receiptTeamId].toUpperCase()
    : undefined;
}

export function applyProgressPostMutation(
  posts: ProgressPost[],
  action: string,
  channel: string,
  accountId: string | undefined,
  result?: AgentToolResult<unknown>,
) {
  if (
    !posts.length ||
    (action !== "edit" && action !== "delete") ||
    !result ||
    !(appliedMutation in result)
  ) {
    return;
  }
  const details = asOptionalRecord(result.details);
  const mutation = asOptionalRecord(result[appliedMutation]);
  // Only the actual adapter stamps a completed write. Never infer a post from tool arguments.
  if (
    details?.ok !== true ||
    details.error ||
    details.dryRun ||
    details.sentBeforeError ||
    details.deliveryStatus === "partial_failed" ||
    details.complete === false ||
    !mutation ||
    typeof mutation.messageId !== "string" ||
    typeof mutation.channelId !== "string" ||
    (action === "edit" && typeof mutation.text !== "string")
  ) {
    return;
  }
  for (let i = posts.length - 1; i >= 0; i--) {
    const post = posts[i];
    if (
      post?.channel === channel &&
      post.accountId === (mutation.accountId ?? accountId) &&
      post.channelId === mutation.channelId &&
      post.teamId === mutation.teamId &&
      post.messageIds.includes(mutation.messageId)
    ) {
      // The text of one edited part no longer establishes the contents of a split send.
      const replacement =
        action === "edit" && post.messageIds.length === 1 ? mutation.text : undefined;
      Object.assign(post, visibleMessageText(typeof replacement === "string" ? replacement : ""));
      if (typeof replacement !== "string") {
        posts.splice(i, 1);
      }
    }
  }
}

export function currentMessagingToolText(target: MessagingToolText): string | undefined {
  return target[progressPostKey]?.text ?? target[deliveredMessageTextKey] ?? target.text;
}

/** Public snapshots retain only authored text that's still visible; rewrites stay on the post. */
export function visibleMessagingToolEvidence(targets: MessagingToolSend[], texts: string[]) {
  let visible: MessagingToolSend[] | undefined;
  let remainingTexts: string[] | undefined;
  for (const [i, target] of targets.entries()) {
    const post = target[progressPostKey];
    if (post && (!post.text || (target.text !== undefined && target.text !== post.text))) {
      visible ??= targets.slice(0, i);
      if (target.text) {
        remainingTexts ??= texts.slice();
        const index = remainingTexts.indexOf(target.text);
        if (index !== -1) {
          remainingTexts.splice(index, 1);
        }
      }
      if (post.text) {
        const { text: _previousText, ...route } = target;
        visible.push(route);
      }
    } else {
      visible?.push(target);
    }
  }
  return {
    messagingToolSentTargets: visible ?? targets,
    messagingToolSentTexts: remainingTexts ?? texts,
  };
}

/** Never publish a destination-only rewrite, or claim its requested text was sent. */
export function projectMessagingToolText(
  requested?: string,
  delivered?: string,
): MessagingToolText {
  if (delivered !== undefined && delivered !== requested) {
    return { [deliveredMessageTextKey]: delivered };
  }
  return requested ? { text: requested } : {};
}

export function normalizeTextForComparison(text: string): string {
  return normalizeLowercaseStringOrEmpty(text)
    .replace(/\p{Emoji_Presentation}|\p{Extended_Pictographic}/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function resolveCurrentSourceMessagingToolPartial(
  state: {
    currentSourceMessagingToolHeldPartial?: string;
    currentSourceMessagingToolSentTexts: Array<{ text: string; normalized: string }>;
  },
  params: {
    evtType: "text_delta" | "text_start" | "text_end";
    text: string;
    visibleDelta: string;
  },
): { hold: boolean; text: string } {
  const held = state.currentSourceMessagingToolHeldPartial;
  const text =
    held && params.evtType === "text_delta" && !params.text.startsWith(held)
      ? `${held}${params.visibleDelta || params.text}`
      : params.text;
  const normalized = state.currentSourceMessagingToolSentTexts.length
    ? normalizeTextForComparison(text)
    : "";
  // A confirmed current-source tool send already made this prefix visible.
  // Hold it until the assistant either repeats the sent text or diverges with new content.
  const hold =
    Boolean(normalized) &&
    state.currentSourceMessagingToolSentTexts.some(
      (sent) => sent.normalized === normalized || sent.normalized.startsWith(normalized),
    );
  state.currentSourceMessagingToolHeldPartial = hold ? text : undefined;
  return { hold, text };
}
