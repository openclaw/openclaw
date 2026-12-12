import type { CallbackQuery, Message } from "grammy/types";
import {
  resolveApprovalOverGateway,
  type ApprovalResolveResult,
} from "openclaw/plugin-sdk/approval-gateway-runtime";
import type { ChannelApprovalKind } from "openclaw/plugin-sdk/approval-handler-runtime";
import type { parseExecApprovalCommandText } from "openclaw/plugin-sdk/approval-reply-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  buildPluginBindingResolvedText,
  parsePluginBindingApprovalCustomId,
  resolvePluginConversationBindingApproval,
} from "openclaw/plugin-sdk/conversation-runtime";
import { isApprovalNotFoundError } from "openclaw/plugin-sdk/error-runtime";
import { logVerbose } from "openclaw/plugin-sdk/runtime-env";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { TelegramApprovalCallback } from "./approval-callback-data.js";
import {
  buildTelegramCanonicalApprovalTerminalText,
  buildTelegramInvalidApprovalTerminalText,
  buildTelegramLegacyApprovalTerminalText,
} from "./approval-terminal.js";
import type { TelegramCallbackMessageActions } from "./bot-handlers.callback-actions.js";
import {
  buildSyntheticContext,
  buildSyntheticTextMessage,
} from "./bot-handlers.message-context.js";
import type { TelegramMessagePipeline } from "./bot-handlers.message-pipeline.js";
import type { RegisterTelegramHandlerParams } from "./bot-handlers.types.js";
import type { TelegramChannelIngressResolver } from "./bot-message-context.types.js";
import {
  createTelegramSpooledReplayDeferredParticipant,
  getTelegramSpooledReplayDeferredParticipant,
  isTelegramSpooledReplayUpdate,
  resolveTelegramUpdateReceivedAtSeconds,
} from "./bot-processing-outcome.js";
import { withResolvedTelegramForumFlag } from "./bot/helpers.js";
import type { TelegramContext } from "./bot/types.js";
import { normalizeTelegramButtonStyle, type TelegramCallbackButton } from "./button-types.js";
import {
  isTelegramExecApprovalApprover,
  isTelegramExecApprovalAuthorizedSender,
} from "./exec-approvals.js";
import { dispatchTelegramPluginInteractiveHandler } from "./interactive-dispatch.js";
import {
  isTelegramEditTargetMissingError,
  isTelegramMessageHasNoTextError,
} from "./network-errors.js";
import { buildInlineKeyboard } from "./send.js";
import { normalizeTelegramPlainTextChunks } from "./telegram-text-delivery.js";
import { TELEGRAM_TEXT_CHUNK_LIMIT, TELEGRAM_TEXT_MESSAGE_LIMIT } from "./text-chunk-limit.js";

export type TelegramCallbackMessageRuntime = Pick<
  TelegramMessagePipeline,
  "processMessageWithReplyChain" | "resolveTelegramSessionState"
>;

export class TelegramRetryableCallbackError extends Error {
  constructor(public override readonly cause: unknown) {
    super(String(cause));
    this.name = "TelegramRetryableCallbackError";
  }
}

export const isPermanentTelegramCallbackEditError = (err: unknown): boolean =>
  isTelegramEditTargetMissingError(err) || isTelegramMessageHasNoTextError(err);

function isApprovalAlreadyResolvedError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  const record = error as {
    gatewayCode?: unknown;
    details?: { reason?: unknown } | null;
  };
  const reason = record.details?.reason;
  return (
    record.gatewayCode === "APPROVAL_ALREADY_RESOLVED" ||
    (record.gatewayCode === "INVALID_REQUEST" && reason === "APPROVAL_ALREADY_RESOLVED") ||
    /approval already resolved/i.test(error.message)
  );
}

type LegacyApprovalCallback = NonNullable<ReturnType<typeof parseExecApprovalCommandText>>;

export function createTelegramCallbackApprovalRuntime(params: {
  accountId: RegisterTelegramHandlerParams["accountId"];
  runtimeCfg: OpenClawConfig;
  senderId: string;
  actions: TelegramCallbackMessageActions;
}) {
  const { accountId, runtimeCfg, senderId, actions } = params;
  const { clearCallbackButtons, editCallbackMessage, replyToCallbackChat } = actions;

  const resolveAuthorizedApprovalKinds = (): ChannelApprovalKind[] => {
    const context = { cfg: runtimeCfg, accountId, senderId };
    const pluginApprover = isTelegramExecApprovalApprover(context);
    const kinds: ChannelApprovalKind[] = [];
    if (isTelegramExecApprovalAuthorizedSender(context) || pluginApprover) {
      kinds.push("exec");
    }
    if (pluginApprover) {
      kinds.push("plugin");
    }
    return kinds;
  };

  const clearTerminalApprovalButtons = async () => {
    try {
      // First-answer-wins returns applied:false to losing surfaces. Their controls
      // are stale too, so cleanup follows canonical terminal truth, not local authorship.
      await clearCallbackButtons();
    } catch (editErr) {
      const errStr = String(editErr);
      if (
        errStr.includes("message is not modified") ||
        errStr.includes("there is no text in the message to edit")
      ) {
        return;
      }
      logVerbose(`telegram: failed to clear approval callback buttons: ${errStr}`);
    }
  };

  const terminalizeApprovalMessage = async (text: string) => {
    try {
      await editCallbackMessage(text, { reply_markup: { inline_keyboard: [] } });
      return;
    } catch (editErr) {
      const errStr = String(editErr);
      const alreadyTerminal = errStr.includes("message is not modified");
      if (!alreadyTerminal) {
        logVerbose(`telegram: failed to render terminal approval receipt: ${errStr}`);
      }
      // Preserve the terminal state even when Telegram no longer permits a text edit.
      await clearTerminalApprovalButtons();
      if (alreadyTerminal) {
        return;
      }
    }
    try {
      await replyToCallbackChat(text);
    } catch (sendErr) {
      logVerbose(`telegram: failed to send terminal approval receipt: ${String(sendErr)}`);
    }
  };
  const terminalizeLegacyApproval = async (
    receipt: Parameters<typeof buildTelegramLegacyApprovalTerminalText>[0],
  ) => await terminalizeApprovalMessage(buildTelegramLegacyApprovalTerminalText(receipt));

  const resolveCanonicalApproval = async (
    approvalCallback: TelegramApprovalCallback,
  ): Promise<ApprovalResolveResult> =>
    await resolveApprovalOverGateway({
      cfg: runtimeCfg,
      approvalId: approvalCallback.approvalId,
      approvalKind: approvalCallback.approvalKind,
      decision: approvalCallback.decision,
      channel: "telegram",
      accountId,
      senderId,
    });

  const terminalizeCanonicalApproval = async (
    approvalCallback: TelegramApprovalCallback,
    result: Awaited<ReturnType<typeof resolveCanonicalApproval>>,
  ) =>
    await terminalizeApprovalMessage(
      buildTelegramCanonicalApprovalTerminalText({
        result,
        fallbackApprovalId: approvalCallback.approvalId,
      }),
    );

  const handleCanonical = async (approvalCallback: TelegramApprovalCallback): Promise<void> => {
    const authorizationKind = approvalCallback.approvalKind === "plugin" ? "plugin" : "exec";
    if (!resolveAuthorizedApprovalKinds().includes(authorizationKind)) {
      logVerbose(
        `Blocked telegram approval callback from ${senderId || "unknown"} (not authorized)`,
      );
      return;
    }
    try {
      const result = await resolveCanonicalApproval(approvalCallback);
      if (!result.applied) {
        logVerbose(
          `telegram: approval callback already resolved ${approvalCallback.approvalId} ` +
            `status=${result.approval.status}`,
        );
      }
      await terminalizeCanonicalApproval(approvalCallback, result);
    } catch (resolveErr) {
      logVerbose(
        `telegram: failed to resolve approval callback ${approvalCallback.approvalId}: ${String(resolveErr)}`,
      );
      if (isApprovalNotFoundError(resolveErr) || isApprovalAlreadyResolvedError(resolveErr)) {
        await terminalizeLegacyApproval({
          approvalId: approvalCallback.approvalId,
          outcome: "no-longer-pending",
        });
        return;
      }
      throw new TelegramRetryableCallbackError(resolveErr);
    }
  };

  const handleMalformedReserved = async (): Promise<void> => {
    if (resolveAuthorizedApprovalKinds().length === 0) {
      logVerbose(
        `Blocked malformed telegram approval callback from ${senderId || "unknown"} (not authorized)`,
      );
      return;
    }
    logVerbose(`telegram: consumed malformed reserved approval callback from ${senderId}`);
    await terminalizeApprovalMessage(buildTelegramInvalidApprovalTerminalText());
  };

  const handleLegacy = async (approvalCallback: LegacyApprovalCallback): Promise<void> => {
    const approvalKinds = resolveAuthorizedApprovalKinds();
    if (approvalKinds.length === 0) {
      logVerbose(
        `Blocked telegram approval callback from ${senderId || "unknown"} (not authorized)`,
      );
      return;
    }

    for (const approvalKind of approvalKinds) {
      const canonicalCallback: TelegramApprovalCallback = {
        type: "approval",
        approvalId: approvalCallback.approvalId,
        approvalKind,
        decision: approvalCallback.decision,
      };
      try {
        // Legacy callbacks lack an owner. Probe only adapters this sender may use.
        await resolveApprovalOverGateway({
          cfg: runtimeCfg,
          approvalId: approvalCallback.approvalId,
          decision: approvalCallback.decision,
          channel: "telegram",
          accountId,
          senderId,
          resolveMethod: approvalKind,
        });
        await terminalizeLegacyApproval({
          approvalId: approvalCallback.approvalId,
          decision: approvalCallback.decision,
          outcome: "resolved-here",
        });
        return;
      } catch (resolveErr) {
        if (isApprovalNotFoundError(resolveErr)) {
          continue;
        }
        if (isApprovalAlreadyResolvedError(resolveErr)) {
          try {
            const result = await resolveCanonicalApproval(canonicalCallback);
            await terminalizeCanonicalApproval(canonicalCallback, result);
          } catch (canonicalError) {
            if (
              !isApprovalNotFoundError(canonicalError) &&
              !isApprovalAlreadyResolvedError(canonicalError)
            ) {
              throw new TelegramRetryableCallbackError(canonicalError);
            }
            logVerbose(
              `telegram: recorded approval lookup failed after stale legacy callback ` +
                `${approvalCallback.approvalId}: ${String(canonicalError)}`,
            );
            await terminalizeLegacyApproval({
              approvalId: approvalCallback.approvalId,
              outcome: "no-longer-pending",
            });
          }
          return;
        }
        logVerbose(
          `telegram: failed to resolve approval callback ${approvalCallback.approvalId}: ${String(resolveErr)}`,
        );
        throw new TelegramRetryableCallbackError(resolveErr);
      }
    }

    logVerbose(`telegram: approval callback not found ${approvalCallback.approvalId}`);
    if (!approvalKinds.includes("plugin")) {
      return;
    }
    await terminalizeLegacyApproval({
      approvalId: approvalCallback.approvalId,
      outcome: "no-longer-pending",
    });
  };

  return { handleCanonical, handleMalformedReserved, handleLegacy };
}
const MULTI_SELECT_PREFIX = "OC_MULTI|";
const MULTI_SELECT_TOGGLE_PREFIX = `${MULTI_SELECT_PREFIX}toggle|`;
const SELECT_PREFIX = "OC_SELECT|";
const SELECTED_PREFIX = "✅ ";

type TelegramManagedSelectCallback =
  | { type: "multi-toggle"; value: string }
  | { type: "multi-clear" }
  | { type: "multi-submit" }
  | { type: "select"; value: string };

const parseTelegramManagedSelectCallback = (
  data: string,
): TelegramManagedSelectCallback | undefined => {
  if (data.startsWith(MULTI_SELECT_TOGGLE_PREFIX)) {
    return { type: "multi-toggle", value: data.slice(MULTI_SELECT_TOGGLE_PREFIX.length) };
  }
  if (data === `${MULTI_SELECT_PREFIX}clear`) {
    return { type: "multi-clear" };
  }
  if (data === `${MULTI_SELECT_PREFIX}submit`) {
    return { type: "multi-submit" };
  }
  if (data.startsWith(SELECT_PREFIX)) {
    return { type: "select", value: data.slice(SELECT_PREFIX.length) };
  }
  return undefined;
};

const cloneInlineKeyboardButtons = (message: Message): TelegramCallbackButton[][] =>
  (message.reply_markup?.inline_keyboard ?? [])
    .map((row) =>
      row.flatMap((button) => {
        if (!("callback_data" in button) || typeof button.callback_data !== "string") {
          return [];
        }
        const style = normalizeTelegramButtonStyle(button.style);
        return [
          { text: button.text, callback_data: button.callback_data, ...(style ? { style } : {}) },
        ];
      }),
    )
    .filter((row) => row.length > 0);

const isSelectedMultiButton = (button: TelegramCallbackButton): boolean =>
  /^✅\s*/.test(button.text);
const isMultiToggleButton = (button: TelegramCallbackButton): boolean =>
  button.callback_data.startsWith(MULTI_SELECT_TOGGLE_PREFIX);

export async function handleTelegramInteractiveCallback(params: {
  accountId: RegisterTelegramHandlerParams["accountId"];
  callback: CallbackQuery;
  ctx: Pick<TelegramContext, "me" | "getFile" | "update">;
  callbackMessage: Message;
  data: string;
  pluginCallbackData: string;
  callbackConversationId: string;
  callbackThreadId?: number;
  senderId: string;
  senderUsername: string;
  isGroup: boolean;
  isForum: boolean;
  storeAllowFrom: string[];
  /** The pressing sender, admitted by the router and bound to the turn a submit starts. */
  channelIngress: TelegramChannelIngressResolver;
  actions: TelegramCallbackMessageActions;
  messageRuntime: TelegramCallbackMessageRuntime;
  authorizeCallback: () => Promise<boolean>;
}): Promise<boolean> {
  const {
    accountId,
    callback,
    ctx,
    callbackMessage,
    data,
    pluginCallbackData,
    callbackConversationId,
    callbackThreadId,
    senderId,
    senderUsername,
    isGroup,
    isForum,
    storeAllowFrom,
    channelIngress,
    actions,
    messageRuntime,
    authorizeCallback,
  } = params;
  const { processMessageWithReplyChain } = messageRuntime;
  const {
    clearCallbackButtons,
    editCallbackButtons,
    editCallbackMessage,
    deleteCallbackMessage,
    replyToCallbackChat,
  } = actions;
  const buildSynthetic = (text: string) => {
    const message = buildSyntheticTextMessage({
      base: withResolvedTelegramForumFlag(callbackMessage, isForum),
      from: callback.from,
      text,
      date: resolveTelegramUpdateReceivedAtSeconds(ctx.update),
    });
    return { ctx: buildSyntheticContext(ctx, message), message };
  };
  const processSubmitText = async (text: string): Promise<"completed" | "skipped" | "dropped"> => {
    const synthetic = buildSynthetic(text);
    const participant = isTelegramSpooledReplayUpdate(synthetic.ctx.update)
      ? (getTelegramSpooledReplayDeferredParticipant() ??
        createTelegramSpooledReplayDeferredParticipant(`plugin-callback-submit:${callback.id}`) ??
        undefined)
      : undefined;
    try {
      const result = await processMessageWithReplyChain({
        ctx: synthetic.ctx,
        msg: synthetic.message,
        allMedia: [],
        storeAllowFrom,
        options: {
          spooledReplay: true,
          isolateSpooledReplaySettlement: true,
          forceWasMentioned: true,
          messageIdOverride: callback.id,
          channelIngressResolvers: [channelIngress],
        },
        spooledReplayAbortSignal: participant?.abortSignal,
      });
      if (result.kind !== "failed-retryable") {
        participant?.settle(result);
        return result.kind;
      }
      // The core session initializer owns conflict retries for this inbound path.
      throw new TelegramRetryableCallbackError(result.error);
    } catch (err) {
      participant?.settle({ kind: "failed-retryable", error: err });
      throw err;
    }
  };

  const pluginBindingApproval = parsePluginBindingApprovalCustomId(data);
  if (pluginBindingApproval) {
    let resolved: Awaited<ReturnType<typeof resolvePluginConversationBindingApproval>>;
    try {
      resolved = await resolvePluginConversationBindingApproval({
        approvalId: pluginBindingApproval.approvalId,
        decision: pluginBindingApproval.decision,
        senderId: senderId || undefined,
      });
    } catch (err) {
      throw new TelegramRetryableCallbackError(err);
    }
    await clearCallbackButtons();
    await replyToCallbackChat(buildPluginBindingResolvedText(resolved));
    return true;
  }

  const pluginCallback = await dispatchTelegramPluginInteractiveHandler({
    data: pluginCallbackData,
    ctx: {
      accountId,
      callbackId: callback.id,
      conversationId: callbackConversationId,
      parentConversationId: callbackThreadId != null ? String(callbackMessage.chat.id) : undefined,
      senderId: senderId || undefined,
      senderUsername: senderUsername || undefined,
      threadId: callbackThreadId,
      isGroup,
      isForum,
      auth: { isAuthorizedSender: await authorizeCallback() },
      callbackMessage: {
        messageId: callbackMessage.message_id,
        chatId: String(callbackMessage.chat.id),
        messageText: callbackMessage.text ?? callbackMessage.caption,
      },
    },
    respond: {
      reply: async ({ text, buttons }) => {
        const replyParams = buttons ? { reply_markup: buildInlineKeyboard(buttons) } : undefined;
        // A reply that already fits one message keeps the single-send path, so its keyboard
        // stays attached to the whole card instead of a chopped-off tail. The guard counts code
        // points, matching how Bot API measures the limit, and judges the string actually sent,
        // so astral characters stay intact and padding cannot smuggle a blank payload through.
        const chunks =
          text.trim().length > 0 && Array.from(text).length <= TELEGRAM_TEXT_MESSAGE_LIMIT
            ? [text]
            : normalizeTelegramPlainTextChunks(text, TELEGRAM_TEXT_CHUNK_LIMIT);
        if (chunks.length === 0) {
          return;
        }
        for (const [index, chunk] of chunks.entries()) {
          await replyToCallbackChat(chunk, index === chunks.length - 1 ? replyParams : undefined);
        }
      },
      editMessage: async ({ text, buttons }) => {
        await editCallbackMessage(
          text,
          buttons ? { reply_markup: buildInlineKeyboard(buttons) } : undefined,
        );
      },
      editButtons: async ({ buttons }) => {
        await editCallbackButtons(buttons);
      },
      clearButtons: async () => {
        await clearCallbackButtons();
      },
      deleteMessage: async () => {
        await deleteCallbackMessage();
      },
    },
    afterInvoke: async (result) => {
      if (result?.handled === false) {
        return;
      }
      const submitText = normalizeOptionalString(result?.submitText);
      if (!submitText || (await processSubmitText(submitText)) !== "completed") {
        return;
      }
      await clearCallbackButtons().catch((err: unknown) => {
        logVerbose(`telegram plugin callback button cleanup skipped: ${String(err)}`);
      });
    },
  });
  if (pluginCallback.handled) {
    return true;
  }

  const selectCallback = parseTelegramManagedSelectCallback(callback.data?.trimStart() ?? data);
  if (!selectCallback) {
    return false;
  }
  if (selectCallback.type === "multi-toggle" || selectCallback.type === "multi-clear") {
    const buttons = cloneInlineKeyboardButtons(callbackMessage).map((row) =>
      row.map((button) => {
        if (!isMultiToggleButton(button)) {
          return button;
        }
        const buttonValue = button.callback_data.slice(MULTI_SELECT_TOGGLE_PREFIX.length);
        const baseText = button.text.replace(/^✅\s*/, "");
        const wasSelected = isSelectedMultiButton(button);
        const selected =
          selectCallback.type === "multi-toggle" &&
          (buttonValue === selectCallback.value ? !wasSelected : wasSelected);
        return { ...button, text: selected ? `${SELECTED_PREFIX}${baseText}` : baseText };
      }),
    );
    if (buttons.length > 0) {
      try {
        await editCallbackButtons(buttons);
      } catch (editErr) {
        if (!String(editErr).includes("message is not modified")) {
          throw new TelegramRetryableCallbackError(editErr);
        }
      }
    }
    return true;
  }

  let text: string;
  if (selectCallback.type === "multi-submit") {
    const selected = cloneInlineKeyboardButtons(callbackMessage)
      .flat()
      .filter((button) => isMultiToggleButton(button) && isSelectedMultiButton(button))
      .map((button) => button.callback_data.slice(MULTI_SELECT_TOGGLE_PREFIX.length));
    text = `Multi-select submitted: ${selected.length > 0 ? selected.join(", ") : "none"}`;
  } else {
    try {
      await clearCallbackButtons();
    } catch (editErr) {
      const errStr = String(editErr);
      if (
        !errStr.includes("message is not modified") &&
        !errStr.includes("there is no text in the message to edit")
      ) {
        throw new TelegramRetryableCallbackError(editErr);
      }
    }
    text = `Single-select submitted: ${selectCallback.value}`;
  }
  const synthetic = buildSynthetic(text);
  await processMessageWithReplyChain({
    ctx: synthetic.ctx,
    msg: synthetic.message,
    allMedia: [],
    storeAllowFrom,
    options: {
      forceWasMentioned: true,
      messageIdOverride: callback.id,
      channelIngressResolvers: [channelIngress],
    },
  });
  return true;
}
