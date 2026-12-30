import type { Block, KnownBlock } from "@slack/web-api";
import {
  createMessageReceiptFromOutboundResults,
  type MessageReceipt,
} from "openclaw/plugin-sdk/channel-outbound";
import { jsonResult } from "openclaw/plugin-sdk/tool-results";
import {
  resolveSlackQuestionActionIds,
  SLACK_QUESTION_FINALIZATION_BLOCKS,
} from "./reply-action-ids.js";
import { formatSlackTarget, parseSlackTarget } from "./target-parsing.js";

export type SlackSendResult = {
  messageId: string;
  channelId: string;
  receipt: MessageReceipt;
  threadTs?: string;
  meta?: {
    slackQuestionActionIds: string[];
    slackQuestionMessageId?: string;
    [SLACK_QUESTION_FINALIZATION_BLOCKS]?: (Block | KnownBlock)[];
  };
};

const teamKey = Symbol.for("openclaw.messageAction.teamId");
const receiptDestinationKey = Symbol.for("openclaw.messageReceipt.destination");
const acceptedTextKey = Symbol("slack.acceptedPostText");
type SlackPostPart = SlackSendResult["receipt"]["parts"][number] & {
  [teamKey]?: string;
  [receiptDestinationKey]?: string;
  [acceptedTextKey]?: string;
};

function formatQualifiedSlackReceiptDestination(
  channelId: string | undefined,
  teamId: string | undefined,
): string | undefined {
  if (!channelId || !teamId) {
    return undefined;
  }
  try {
    const parsed = parseSlackTarget(channelId, { defaultKind: "channel" });
    if (!parsed) {
      return undefined;
    }
    return formatSlackTarget({
      teamId,
      kind: parsed.kind,
      id: parsed.id,
    });
  } catch {
    return undefined;
  }
}

export function annotateSlackReceiptWorkspace(
  receipt: MessageReceipt,
  fallbackChannelId: string | undefined,
  teamId?: string,
): void {
  if (!teamId) {
    return;
  }
  const parts: SlackPostPart[] = receipt.parts;
  for (const part of parts) {
    part[teamKey] = teamId;
    const destination = formatQualifiedSlackReceiptDestination(
      part.raw?.channelId ?? fallbackChannelId,
      teamId,
    );
    if (destination) {
      part[receiptDestinationKey] = destination;
    }
  }
}

export function annotateSlackPostResult(
  result: SlackSendResult,
  teamId?: string,
  blocks?: (Block | KnownBlock)[],
  acceptedText?: string,
): SlackSendResult {
  annotateSlackReceiptWorkspace(result.receipt, result.channelId, teamId);
  const parts: SlackPostPart[] = result.receipt.parts;
  for (const part of parts) {
    if (acceptedText !== undefined) {
      part[acceptedTextKey] = acceptedText;
    }
  }
  const slackQuestionActionIds = resolveSlackQuestionActionIds(blocks);
  return slackQuestionActionIds.length
    ? {
        ...result,
        meta: {
          ...result.meta,
          slackQuestionActionIds,
          [SLACK_QUESTION_FINALIZATION_BLOCKS]: blocks,
        },
      }
    : result;
}

export function slackActionSendResult(results: readonly SlackSendResult[]) {
  const result = mergeSlackSendResults(results);
  const parts: readonly SlackPostPart[] = result.receipt?.parts ?? [];
  const first = parts[0];
  const channelId = first?.raw?.channelId;
  const teamId = first?.[teamKey]?.toUpperCase();
  const sameRoute =
    channelId &&
    results.every((r) => r.receipt?.parts.length) &&
    parts.every(
      (part) =>
        part.raw?.channelId === channelId &&
        part[teamKey]?.toUpperCase() === teamId &&
        part[acceptedTextKey] !== undefined,
    );
  return Object.assign(jsonResult({ ok: true, result }), {
    [Symbol.for("openclaw.messageAction.sentPost")]: {
      channelId: sameRoute ? channelId : "",
      ...(sameRoute && teamId ? { teamId } : {}),
      messageIds: sameRoute ? result.receipt.platformMessageIds : [],
      text: sameRoute && parts.length === 1 ? (first?.[acceptedTextKey] ?? "") : "",
    },
  });
}

export function slackPostMutationResult(
  target: { channelId: string; teamId?: string },
  accountId: string,
  messageId: string,
  text?: string,
) {
  return Object.assign(jsonResult({ ok: true }), {
    [Symbol.for("openclaw.messageAction.appliedMutation")]: {
      channelId: target.channelId,
      teamId: target.teamId?.toUpperCase(),
      accountId,
      messageId,
      ...(text === undefined ? {} : { text }),
    },
  });
}

export function createSlackSendReceiptFromResults(
  results: readonly SlackSendResult[],
  threadTs?: string,
): MessageReceipt {
  const receipt = createMessageReceiptFromOutboundResults({ results, threadId: threadTs });
  const thread = threadTs ? { threadId: threadTs } : {};
  for (const [index, part] of receipt.parts.entries()) {
    Object.assign(part, { index, ...thread });
  }
  return Object.assign(receipt, thread);
}

export function mergeSlackSendResults(results: readonly SlackSendResult[]): SlackSendResult {
  const lastResult = results.at(-1);
  if (!lastResult) {
    throw new Error("Slack send plan produced no delivery.");
  }
  if (results.length === 1) {
    return lastResult;
  }
  const receipt = createSlackSendReceiptFromResults(results);
  const questionResult = results.find((result) => result.meta?.slackQuestionActionIds.length);
  return {
    ...lastResult,
    receipt,
    ...(questionResult?.meta
      ? {
          meta: {
            ...questionResult.meta,
            slackQuestionMessageId:
              questionResult.meta.slackQuestionMessageId ?? questionResult.messageId,
          },
        }
      : {}),
  };
}
