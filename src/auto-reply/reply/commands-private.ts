import { randomUUID } from "node:crypto";
import {
  setChannelConversationBindingIdleTimeoutBySessionKeyAsync,
  setChannelConversationBindingMaxAgeBySessionKeyAsync,
} from "../../channels/plugins/conversation-bindings.js";
import { getChannelPlugin } from "../../channels/plugins/index.js";
import { isSharedMainDmSession } from "../../config/sessions/private-session.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { getSessionBindingService } from "../../infra/outbound/session-binding-service.js";
import { commandReply, defineAuthorizedTextCommand, matchCommandPrefix } from "./command-gates.js";
import { emitResetCommandHooks } from "./commands-reset-hooks.js";
import type { CommandHandler, HandleCommandsParams } from "./commands-types.js";
import { resolveConversationBindingContextFromMessage } from "./conversation-binding-input.js";

const PRIVATE_ON_REPLY =
  "Started a private session. I can still use what I remember, but OpenClaw won't save anything said here to memory or let other sessions search it. Shell commands can still write files, and a few other paths aren't covered: https://docs.openclaw.ai/concepts/session#private-dm-sessions";
const PRIVATE_OFF_REPLY = "Private session closed and sealed. Started a fresh normal session.";
const NOT_PRIVATE_REPLY =
  "This session is not private. Send /private on to start a private session.";
const SHARED_MAIN_REPLY =
  "/private needs a separate DM session. Ask the Gateway owner to set `session.dmScope` to `per-channel-peer`.";

async function endRoutedSession(params: HandleCommandsParams): Promise<void> {
  await emitResetCommandHooks({
    ...params,
    action: "new",
    sessionEntry: params.sessionStore?.[params.sessionKey] ?? params.sessionEntry,
    onObservedReplyDelivery: params.opts?.onObservedReplyDelivery,
  });
}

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
    if (mode === "" || mode === "status") {
      return commandReply(
        params.sessionEntry?.privateSession
          ? "This session is private: OpenClaw won't save it to memory or let other sessions search it. Send /private off to leave it."
          : NOT_PRIVATE_REPLY,
      );
    }
    const conversation = resolveConversationBindingContextFromMessage({
      cfg: params.cfg,
      ctx: params.ctx,
      commandTo: params.command.to,
    });
    if (!conversation) {
      return commandReply("/private is unavailable in this conversation.");
    }
    const bindings = getSessionBindingService();
    if (mode === "off" && params.sessionEntry?.privateSession !== true) {
      return commandReply(NOT_PRIVATE_REPLY);
    }
    try {
      if (mode === "off") {
        await endRoutedSession(params);
        const bound = await bindings.resolveByConversationAsync(conversation);
        if (bound) {
          await bindings.unbind({
            bindingId: bound.bindingId,
            scope: bound.conversation,
            reason: "private-off",
          });
        }
        return commandReply(PRIVATE_OFF_REPLY);
      }
      await endRoutedSession(params);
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
        throw new Error(created.error.message);
      }
      await bindings.bind({
        targetSessionKey: created.key,
        targetKind: "session",
        placement: "current",
        conversation,
        metadata: { boundBy: params.command.senderId },
      });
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
          throw new Error("the private binding could not be kept until /private off");
        }
      }
      return commandReply(PRIVATE_ON_REPLY);
    } catch (error) {
      return commandReply(`Could not complete /private ${mode}: ${formatErrorMessage(error)}.`);
    }
  },
);
