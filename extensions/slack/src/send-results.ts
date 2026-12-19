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

export type SlackPreparedRoute = Readonly<{
  requestedTo: string;
  recipientKind: "user" | "channel";
  recipientId: string;
  channelId: string;
  teamId?: string;
  threadTs?: string;
}>;

export type SlackSendResult = {
  messageId: string;
  channelId: string;
  receipt: MessageReceipt;
  threadTs?: string;
  meta?: {
    slackQuestionActionIds?: string[];
    slackQuestionMessageId?: string;
    [SLACK_QUESTION_FINALIZATION_BLOCKS]?: (Block | KnownBlock)[];
    slackPreparedRoute?: SlackPreparedRoute;
  };
};

const teamKey = Symbol.for("openclaw.messageAction.teamId");
const acceptedTextKey = Symbol("slack.acceptedPostText");
type SlackPostPart = SlackSendResult["receipt"]["parts"][number] & {
  [teamKey]?: string;
  [acceptedTextKey]?: string;
};

export function annotateSlackPostResult(
  result: SlackSendResult,
  teamId?: string,
  blocks?: (Block | KnownBlock)[],
  acceptedText?: string,
  preparedRoute?: SlackPreparedRoute,
): SlackSendResult {
  const parts: SlackPostPart[] = result.receipt.parts;
  for (const part of parts) {
    if (teamId) {
      part[teamKey] = teamId;
    }
    if (acceptedText !== undefined) {
      part[acceptedTextKey] = acceptedText;
    }
  }
  const slackQuestionActionIds = resolveSlackQuestionActionIds(blocks);
  return slackQuestionActionIds.length || preparedRoute
    ? {
        ...result,
        meta: {
          ...result.meta,
          ...(slackQuestionActionIds.length
            ? {
                slackQuestionActionIds,
                [SLACK_QUESTION_FINALIZATION_BLOCKS]: blocks,
              }
            : {}),
          ...(preparedRoute ? { slackPreparedRoute: preparedRoute } : {}),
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
  const questionResult = results.find((result) => result.meta?.slackQuestionActionIds?.length);
  const preparedRoutes = results
    .map((result) => result.meta?.slackPreparedRoute)
    .filter((route): route is SlackPreparedRoute => Boolean(route));
  const sharedPreparedRoute =
    preparedRoutes.length > 0 &&
    preparedRoutes.every(
      (route) =>
        route.requestedTo === preparedRoutes[0]?.requestedTo &&
        route.recipientKind === preparedRoutes[0]?.recipientKind &&
        route.recipientId === preparedRoutes[0]?.recipientId &&
        route.channelId === preparedRoutes[0]?.channelId &&
        route.teamId === preparedRoutes[0]?.teamId,
    )
      ? preparedRoutes[0]
      : undefined;
  const mergedMeta =
    questionResult?.meta || sharedPreparedRoute
      ? {
          ...questionResult?.meta,
          ...(questionResult?.meta
            ? {
                slackQuestionMessageId:
                  questionResult.meta.slackQuestionMessageId ?? questionResult.messageId,
              }
            : {}),
          ...(sharedPreparedRoute ? { slackPreparedRoute: sharedPreparedRoute } : {}),
        }
      : undefined;
  return {
    ...lastResult,
    receipt,
    ...(mergedMeta ? { meta: mergedMeta } : {}),
  };
}
