import {
  buildOutboundSessionContext,
  createMessageReceiptFromOutboundResults,
  sendDurableMessageBatch,
} from "openclaw/plugin-sdk/channel-outbound";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { SlackActionContext } from "./action-context.js";
import { SLACK_PRIVATE_ACTION_DELIVERY_RESULT } from "./action-threading.js";
import type { sendSlackMessage } from "./actions.js";
import type { SlackSendResult } from "./send.js";
import { slackContextTargetsMatch } from "./targets.js";

/** Keeps native action fanout and its accepted receipt inside one core settlement. */
export async function sendNativeSlackActionMessage(params: {
  action: string;
  cfg: OpenClawConfig;
  accountId: string;
  context?: SlackActionContext;
  to: string;
  text: string;
  options: Parameters<typeof sendSlackMessage>[2];
  send: typeof sendSlackMessage;
}): Promise<SlackSendResult> {
  const { context, to, text, options } = params;
  const replyReference =
    context?.hasRepliedRef && slackContextTargetsMatch(to, context)
      ? context.hasRepliedRef
      : undefined;
  const sendNative = async (content: string) =>
    await params.send(to, content, {
      ...options,
      ...(replyReference
        ? {
            [SLACK_PRIVATE_ACTION_DELIVERY_RESULT]: () => {
              replyReference.value = true;
            },
          }
        : {}),
    });
  let result: SlackSendResult;
  const native: { send?: Promise<SlackSendResult>; text: string } = { text };
  if (params.action === "sendMessage" && (text.trim() || options.mediaUrl)) {
    const delivered = await sendDurableMessageBatch({
      cfg: params.cfg,
      channel: "slack",
      to,
      accountId: params.accountId,
      payloads: [{ text, ...(options.mediaUrl ? { mediaUrl: options.mediaUrl } : {}) }],
      threadId: options.threadTs,
      session: buildOutboundSessionContext({ cfg: params.cfg, sessionKey: context?.sessionKey }),
      onPayload: (payload) => {
        native.text = payload.text;
      },
      mediaAccess: context?.mediaAccess,
      skipQueue: true,
      deps: { slack: async () => await (native.send ??= sendNative(native.text)) },
    });
    if (delivered.status === "failed" || delivered.status === "partial_failed") {
      throw delivered.error;
    }
    if (!native.send) {
      throw new Error(`Slack sendMessage was suppressed before delivery (${delivered.status}).`);
    }
    result = await native.send;
  } else {
    result = await sendNative(text);
  }
  // Injected native senders may report only their complete delivery result.
  if (replyReference) {
    replyReference.value = true;
  }
  return result;
}

export function mergeSlackSendResults(results: readonly SlackSendResult[]): SlackSendResult {
  const lastResult = results.at(-1);
  if (!lastResult) {
    throw new Error("Slack send plan produced no delivery.");
  }
  if (results.length === 1) {
    return lastResult;
  }
  // A logical send can span media, rendered segments, and nested text chunks.
  // Keep every accepted ID while retaining the legacy final-message scalar fields.
  const receipt = createMessageReceiptFromOutboundResults({ results });
  receipt.parts.forEach((part, index) => {
    part.index = index;
  });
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
