import { randomUUID } from "node:crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  setChannelConversationBindingIdleTimeoutBySessionKeyAsync,
  setChannelConversationBindingMaxAgeBySessionKeyAsync,
} from "../../channels/plugins/conversation-bindings.js";
import { getChannelPlugin } from "../../channels/plugins/index.js";
import { isSharedMainDmSession } from "../../config/sessions/private-session.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { getSessionBindingService } from "../../infra/outbound/session-binding-service.js";
import type {
  ConversationRef,
  SessionBindingRecord,
} from "../../infra/outbound/session-binding.types.js";
import { commandReply, defineAuthorizedTextCommand, matchCommandPrefix } from "./command-gates.js";
import type {
  CommandHandler,
  CommandHandlerResult,
  HandleCommandsParams,
} from "./commands-types.js";
import { resolveConversationBindingContextFromMessage } from "./conversation-binding-input.js";

const PRIVATE_ON_REPLY =
  "Started a private session. I can still use what I remember, but OpenClaw won't save anything said here to memory or let other sessions search it. Shell commands can still write files, and a few other paths aren't covered: https://docs.openclaw.ai/concepts/session#private-dm-sessions";
const PRIVATE_OFF_REPLY = "Private session closed and sealed.";
const PRIVATE_OFF_FRESH_REPLY = `${PRIVATE_OFF_REPLY} Started a fresh normal session.`;
const PRIVATE_OFF_RETURN_REPLY = `${PRIVATE_OFF_REPLY} This conversation is back on the session it used before /private on.`;
const PRIVATE_STATUS_REPLY =
  "This session is private: OpenClaw won't save it to memory or let other sessions search it. Send /private off to leave it.";
const RETURN_SESSION_KEY = "privateReturnSessionKey";
const RETURN_BINDING = "privateReturnBinding";
const NOT_PRIVATE_REPLY =
  "This session is not private. Send /private on to start a private session.";
const SHARED_MAIN_REPLY =
  "/private needs a separate DM session. Ask the Gateway owner to set `session.dmScope` to `per-channel-peer`.";

export const handlePrivateCommand: CommandHandler = defineAuthorizedTextCommand(
  { label: "/private", match: (body) => matchCommandPrefix(body, "/private") },
  async (params, rawMode) => {
    const mode = rawMode.trim().toLowerCase();
    if (mode !== "" && mode !== "on" && mode !== "off" && mode !== "status") {
      return commandReply("Usage: /private on|off|status");
    }
    if (params.isGroup) {
      return commandReply("/private works only in direct messages.");
    }
    if (
      isSharedMainDmSession({
        cfg: params.cfg,
        agentId: params.agentId,
        sessionKey: params.sessionKey,
      })
    ) {
      return commandReply(SHARED_MAIN_REPLY);
    }
    const isPrivate = params.sessionEntry?.privateSession === true;
    if (mode === "" || mode === "status") {
      return commandReply(isPrivate ? PRIVATE_STATUS_REPLY : NOT_PRIVATE_REPLY);
    }
    if (mode === "off" && !isPrivate) {
      return commandReply(NOT_PRIVATE_REPLY);
    }
    if (mode === "on" && isPrivate) {
      return commandReply(PRIVATE_STATUS_REPLY);
    }
    const conversation = resolveConversationBindingContextFromMessage({
      cfg: params.cfg,
      ctx: params.ctx,
      commandTo: params.command.to,
    });
    const bindings = getSessionBindingService();
    if (
      !conversation ||
      (mode === "on" && !bindings.getCapabilities(conversation).placements.includes("current"))
    ) {
      return commandReply("/private is unavailable in this conversation.");
    }
    return mode === "on"
      ? await startPrivateSession(params, conversation)
      : await closePrivateSession(params, conversation);
  },
);

async function startPrivateSession(
  params: HandleCommandsParams,
  conversation: ConversationRef,
): Promise<CommandHandlerResult> {
  const bindings = getSessionBindingService();
  const previous = await bindings.resolveByConversationAsync(conversation);
  const { createGatewaySession } = await import("../../gateway/session-create-service.js");
  const created = await createGatewaySession({
    cfg: params.cfg,
    key: `agent:${params.agentId}:private:${randomUUID()}`,
    agentId: params.agentId,
    displayName: "Private session",
    privateSession: true,
    commandSource: `${conversation.channel}:private`,
    creation: {
      via: "channel",
      actor: { type: "human", source: "channel", id: params.command.senderId },
    },
  });
  if (!created.ok) {
    return failedSwitch("on", created.error.message, "Your current session is unchanged.");
  }
  let binding: SessionBindingRecord;
  try {
    binding = await bindings.bind({
      targetSessionKey: created.key,
      targetKind: "session",
      placement: "current",
      conversation,
      metadata: {
        boundBy: params.command.senderId,
        idleTimeoutMs: 0,
        maxAgeMs: 0,
        ...(previous
          ? { [RETURN_BINDING]: returnBindingOf(previous) }
          : { [RETURN_SESSION_KEY]: params.sessionKey }),
      },
    });
  } catch (error) {
    return failedSwitch("on", formatErrorMessage(error), "Your current session is unchanged.");
  }
  const lifecycle = getChannelPlugin(conversation.channel)?.conversationBindings;
  if (lifecycle?.setIdleTimeoutBySessionKeyAsync || lifecycle?.setIdleTimeoutBySessionKey) {
    const pin = {
      channelId: conversation.channel,
      targetSessionKey: created.key,
      accountId: conversation.accountId,
    };
    const idle = await setChannelConversationBindingIdleTimeoutBySessionKeyAsync({
      ...pin,
      idleTimeoutMs: 0,
    });
    const maxAge = await setChannelConversationBindingMaxAgeBySessionKeyAsync({
      ...pin,
      maxAgeMs: 0,
    });
    if (idle.length === 0 || maxAge.length === 0) {
      await (previous
        ? restoreBinding(conversation, returnBindingOf(previous))
        : bindings.unbind({
            bindingId: binding.bindingId,
            scope: binding.conversation,
            reason: "private-on-failed",
          }));
      return failedSwitch(
        "on",
        "the private binding could not be kept until /private off",
        "Your current session is unchanged.",
      );
    }
  }
  return commandReply(PRIVATE_ON_REPLY);
}

async function closePrivateSession(
  params: HandleCommandsParams,
  conversation: ConversationRef,
): Promise<CommandHandlerResult> {
  const bindings = getSessionBindingService();
  const bound = await bindings.resolveByConversationAsync(conversation);
  const returnBinding = readReturnBinding(bound?.metadata?.[RETURN_BINDING]);
  try {
    if (returnBinding) {
      await restoreBinding(conversation, returnBinding);
      return commandReply(PRIVATE_OFF_RETURN_REPLY);
    }
    if (bound) {
      await bindings.unbind({
        bindingId: bound.bindingId,
        scope: bound.conversation,
        reason: "private-off",
      });
    }
  } catch (error) {
    return failedSwitch("off", formatErrorMessage(error), "This session is still private.");
  }
  const returnSessionKey = bound?.metadata?.[RETURN_SESSION_KEY];
  if (typeof returnSessionKey !== "string") {
    return commandReply(PRIVATE_OFF_REPLY);
  }
  const { performGatewaySessionReset } = await import("../../gateway/session-reset-service.js");
  const reset = await performGatewaySessionReset({
    key: returnSessionKey,
    agentId: params.agentId,
    operatorRoleActor: { kind: "system" },
    reason: "new",
    commandSource: `${conversation.channel}:private-off`,
  });
  return commandReply(
    reset.ok
      ? PRIVATE_OFF_FRESH_REPLY
      : `${PRIVATE_OFF_REPLY} A fresh normal session could not be started (${reset.error.message}); send /new to start one.`,
  );
}

type ReturnBinding = Pick<SessionBindingRecord, "targetSessionKey" | "targetKind" | "metadata">;

function returnBindingOf(record: SessionBindingRecord): ReturnBinding {
  return {
    targetSessionKey: record.targetSessionKey,
    targetKind: record.targetKind,
    ...(record.metadata ? { metadata: record.metadata } : {}),
  };
}

function readReturnBinding(value: unknown): ReturnBinding | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const { targetSessionKey, targetKind, metadata } = value;
  return typeof targetSessionKey === "string" &&
    (targetKind === "session" || targetKind === "subagent")
    ? { targetSessionKey, targetKind, ...(isRecord(metadata) ? { metadata } : {}) }
    : undefined;
}

async function restoreBinding(conversation: ConversationRef, binding: ReturnBinding) {
  await getSessionBindingService().bind({ ...binding, placement: "current", conversation });
}

function failedSwitch(mode: "on" | "off", reason: string, state: string): CommandHandlerResult {
  return commandReply(`Could not complete /private ${mode}: ${reason}. ${state}`);
}
