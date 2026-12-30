import { createHash } from "node:crypto";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { tryResolveDefaultAgentId } from "../agents/agent-scope-config.js";
import { resolveConversationBindingContextFromMessage } from "../auto-reply/reply/conversation-binding-input.js";
import type { MsgContext } from "../auto-reply/templating.js";
import type { OpenClawConfig } from "../config/types.js";
import { logVerbose, shouldLogVerbose } from "../globals.js";
import type { HistoryDestinationSessionContext } from "../infra/outbound/session-context.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import { readBindingSelection } from "../sessions/binding-selection.js";
import { isAcpSessionKey } from "../sessions/session-key-utils.js";
import { createLazyRuntimeModule } from "../shared/lazy-runtime.js";
import { isDeliverableMessageChannel } from "../utils/message-channel.js";

const loadMessageRuntime = createLazyRuntimeModule(() => import("../channels/message/runtime.js"));

export const DEFAULT_ECHO_TRANSCRIPT_FORMAT = '📝 "{transcript}"';

export { formatAudioTranscriptForAgent } from "../shared/audio-transcript.js";

const TELEGRAM_TRANSCRIPT_ECHO_INTENT_PREFIX = "transcript-echo:v1:";
const TELEGRAM_TRANSCRIPT_ECHO_COMPLETION_RETENTION = {
  idPrefix: TELEGRAM_TRANSCRIPT_ECHO_INTENT_PREFIX,
  maxAgeMs: 24 * 60 * 60_000,
  maxEntries: 2_000,
} as const;

const capturedHistorySessions = new WeakMap<
  MsgContext,
  Promise<HistoryDestinationSessionContext | undefined>
>();

export async function captureEchoHistorySession(cfg: OpenClawConfig, ctx: MsgContext) {
  const captured = resolveEchoHistorySession(cfg, ctx);
  capturedHistorySessions.set(ctx, captured);
  await captured;
}

async function resolveEchoHistorySession(
  cfg: OpenClawConfig,
  ctx: MsgContext,
): Promise<HistoryDestinationSessionContext | undefined> {
  const historySessionKey = ctx.SessionKey;
  const channel = normalizeLowercaseStringOrEmpty(ctx.Provider ?? ctx.Surface);
  if (
    channel !== "telegram" ||
    tryResolveDefaultAgentId(cfg) !== undefined ||
    !historySessionKey ||
    !parseAgentSessionKey(historySessionKey) ||
    isAcpSessionKey(historySessionKey)
  ) {
    return undefined;
  }
  try {
    const conversation = resolveConversationBindingContextFromMessage({ cfg, ctx });
    if (!conversation) {
      return { historySessionKey };
    }
    const boundSessionKey = await readBindingSelection(conversation);
    return { historySessionKey, historySource: { conversation, boundSessionKey } };
  } catch (err) {
    logVerbose(`media: echo-transcript history session unknown: ${String(err)}`);
    return { historySessionKey, historySource: null };
  }
}

export async function sendTranscriptEcho(params: {
  ctx: MsgContext;
  cfg: OpenClawConfig;
  transcript: string;
  format?: string;
  logSuccess?: boolean;
  failureLogPrefix?: string;
}): Promise<void> {
  const { ctx, cfg, transcript } = params;
  const channel = ctx.Provider ?? ctx.Surface ?? "";
  const to = ctx.OriginatingTo ?? ctx.From ?? "";

  if (!channel || !to) {
    if (shouldLogVerbose()) {
      logVerbose("media: echo-transcript skipped (no channel/to resolved from ctx)");
    }
    return;
  }

  const normalizedChannel = normalizeLowercaseStringOrEmpty(channel);
  if (!isDeliverableMessageChannel(normalizedChannel)) {
    if (shouldLogVerbose()) {
      logVerbose(
        `media: echo-transcript skipped (channel "${normalizedChannel}" is not deliverable)`,
      );
    }
    return;
  }

  const text = (params.format ?? DEFAULT_ECHO_TRANSCRIPT_FORMAT).replace(
    "{transcript}",
    () => transcript,
  );
  let deliveryIntentId: string | undefined;
  if (normalizedChannel === "telegram") {
    const echoAccountId = ctx.AccountId;
    const echoMessageSid = ctx.MessageSid;
    const accountId = echoAccountId?.trim();
    const chatId = to
      .trim()
      .replace(/^telegram:/iu, "")
      .replace(/^(?:group|user):/iu, "")
      .replace(/:(?:direct-)?topic:[^:]+$/iu, "")
      .trim()
      .toLowerCase();
    const messageSid = echoMessageSid?.trim();
    if (accountId && chatId && !/\s/u.test(chatId) && messageSid) {
      const identity = JSON.stringify([accountId, chatId, messageSid]);
      const digest = createHash("sha256").update(identity).digest("hex");
      deliveryIntentId = `${TELEGRAM_TRANSCRIPT_ECHO_INTENT_PREFIX}${digest}`;
    }
  }

  const session =
    normalizedChannel === "telegram"
      ? await (capturedHistorySessions.get(ctx) ?? resolveEchoHistorySession(cfg, ctx))
      : undefined;

  try {
    const { sendDurableMessageBatchCore } = await loadMessageRuntime();
    const send = await sendDurableMessageBatchCore({
      cfg,
      channel: normalizedChannel,
      to,
      accountId: ctx.AccountId ?? undefined,
      threadId: ctx.MessageThreadId ?? undefined,
      payloads: [{ text }],
      ...(session ? { session } : {}),
      bestEffort: !deliveryIntentId,
      durability: deliveryIntentId ? "required" : "best_effort",
      ...(deliveryIntentId
        ? {
            deliveryIntentId,
            completionRetention: TELEGRAM_TRANSCRIPT_ECHO_COMPLETION_RETENTION,
          }
        : {}),
    });
    if (send.status === "failed") {
      throw send.error;
    }
    if ((params.logSuccess ?? true) && shouldLogVerbose()) {
      logVerbose(`media: echo-transcript sent to ${normalizedChannel}/${to}`);
    }
  } catch (err) {
    const prefix = params.failureLogPrefix ?? "media: echo-transcript delivery failed";
    logVerbose(`${prefix}: ${String(err)}`);
  }
}
