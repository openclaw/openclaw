import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { MessageReceiptPart } from "../channels/message/types.js";
import {
  getProgressPost,
  visibleMessageText,
  type ProgressPost,
} from "./embedded-agent-helpers/messaging-dedupe.js";
import type { MessagingToolSend } from "./embedded-agent-messaging.types.js";
import type { AgentToolResult } from "./runtime/index.js";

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
      if (action === "edit" && post.sendEvidence === "visibility-only") {
        continue;
      }
      const replacement =
        action === "edit" && post.messageIds.length === 1 ? mutation.text : undefined;
      Object.assign(post, visibleMessageText(typeof replacement === "string" ? replacement : ""));
      if (typeof replacement === "string") {
        continue;
      }
      const messageIds =
        action === "delete"
          ? post.messageIds.filter((id) => id !== mutation.messageId)
          : post.messageIds;
      if (post.sendEvidence && messageIds.length) {
        posts[i] = { ...post, sendEvidence: "visibility-only", messageIds };
      } else {
        posts.splice(i, 1);
      }
    }
  }
}

export function visibleMessagingToolEvidence(targets: MessagingToolSend[], texts: string[]) {
  let visible: MessagingToolSend[] | undefined;
  let remainingTexts: string[] | undefined;
  for (const [i, target] of targets.entries()) {
    const post = getProgressPost(target);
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
