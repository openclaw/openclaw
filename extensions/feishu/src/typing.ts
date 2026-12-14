import type { ClawdbotConfig, RuntimeEnv } from "../runtime-api.js";
import { resolveFeishuRuntimeAccount } from "./accounts.js";
import { createFeishuClient } from "./client.js";
import { getFeishuRuntime } from "./runtime.js";
import {
  FeishuBackoffError,
  getBackoffCodeFromResponse,
  isFeishuBackoffError,
} from "./typing-backoff.js";

const TYPING_EMOJI = "Typing";

export type TypingIndicatorState = {
  messageId: string;
  reactionId: string | null;
};

async function requestTypingReaction<T, R>(
  request: () => Promise<T>,
  operation: "add" | "remove",
  readResponse: (response: T) => R,
  runtime?: RuntimeEnv,
): Promise<R | undefined> {
  const indicator = `typing indicator${operation === "remove" ? " removal" : ""}`;
  try {
    const response = await request();
    const backoffCode = getBackoffCodeFromResponse(response);
    if (backoffCode !== undefined) {
      if (getFeishuRuntime().logging.shouldLogVerbose()) {
        runtime?.log(
          `[feishu] ${indicator} response contains backoff code ${backoffCode}, stopping keepalive`,
        );
      }
      throw new FeishuBackoffError(backoffCode);
    }
    return readResponse(response);
  } catch (err) {
    if (isFeishuBackoffError(err)) {
      if (getFeishuRuntime().logging.shouldLogVerbose()) {
        runtime?.log(`[feishu] ${indicator} hit rate-limit/quota, stopping keepalive`);
      }
      throw err;
    }
    if (getFeishuRuntime().logging.shouldLogVerbose()) {
      runtime?.log(`[feishu] failed to ${operation} typing indicator: ${String(err)}`);
    }
    return undefined;
  }
}

export async function addTypingIndicator(params: {
  cfg: ClawdbotConfig;
  messageId: string;
  accountId?: string;
  runtime?: RuntimeEnv;
}): Promise<TypingIndicatorState> {
  const { cfg, messageId, accountId, runtime } = params;
  const account = resolveFeishuRuntimeAccount({ cfg, accountId });
  if (!account.configured) {
    return { messageId, reactionId: null };
  }

  const client = createFeishuClient(account);

  const reactionId = await requestTypingReaction(
    () =>
      client.im.messageReaction.create({
        path: { message_id: messageId },
        data: { reaction_type: { emoji_type: TYPING_EMOJI } },
      }),
    "add",
    (response) => response.data?.reaction_id ?? null,
    runtime,
  );
  return { messageId, reactionId: reactionId ?? null };
}

export async function removeTypingIndicator(params: {
  cfg: ClawdbotConfig;
  state: TypingIndicatorState;
  accountId?: string;
  runtime?: RuntimeEnv;
}): Promise<void> {
  const { cfg, state, accountId, runtime } = params;
  if (!state.reactionId) {
    return;
  }

  const account = resolveFeishuRuntimeAccount({ cfg, accountId });
  if (!account.configured) {
    return;
  }

  const client = createFeishuClient(account);

  await requestTypingReaction(
    () =>
      client.im.messageReaction.delete({
        path: { message_id: state.messageId, reaction_id: state.reactionId! },
      }),
    "remove",
    () => undefined,
    runtime,
  );
}
