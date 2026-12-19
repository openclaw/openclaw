import { AsyncLocalStorage } from "node:async_hooks";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { getLoadedChannelPlugin } from "../../channels/plugins/index.js";
import {
  ConversationDeliveryInputError,
  getConversationDeliveryOperation,
} from "../../config/sessions/conversation-delivery-store.js";
import {
  prepareConversationRegistryScope,
  resolveCurrentConversationByDelivery,
} from "../../config/sessions/conversation-registry.js";
import { resolveConversationRouteFingerprint } from "../../config/sessions/conversation-route-fingerprint.js";
import { bindRoomPostFence } from "../../gateway/in-process-room-post.js";
import type { RoomPostBeforeInput } from "../../gateway/in-process-session-run.js";
import {
  enforceCrossContextPolicy,
  resolveAllowedMessageActions,
} from "../../infra/outbound/outbound-policy.js";
import { splitMediaFromOutput } from "../../media/parse.js";
import { resolveAgentRoute } from "../../routing/resolve-route.js";
import {
  annotateInterSessionPromptText,
  type InputProvenance,
} from "../../sessions/input-provenance.js";
import {
  getGatewayToolCallerIdentity,
  resolveGatewayToolOperatorSelection,
} from "./gateway-caller-context.js";
import {
  bindAgentToolGatewayRequest,
  getInProcessGatewayToolContext,
} from "./in-process-gateway.js";
import type { MessageToolOptions } from "./message-tool-execution.types.js";
import { enforceSourceReplyOnlyTextDirectives } from "./message-tool-source-policy.js";
import type { createMessageToolTurnAuthority } from "./message-tool-turn-authority.js";
import { sanitizeMessageToolVisiblePayload } from "./message-tool-visible-content.js";
import {
  observeRoomHandoff,
  uncertainPostNextStep,
  rejectedPostNextStep,
  refusedRoomInput,
  rememberRoomInputRefusal,
  type RoomHandoffReceipt,
} from "./room-handoff-receipt.js";
import { readSessionCommunicationEndpoint } from "./sessions-send-communication-endpoint.js";
import { prepareSessionsSendCommunication } from "./sessions-send-communication.js";

type Turn = ReturnType<ReturnType<typeof createMessageToolTurnAuthority>["beginInvocation"]>;
const fields = new Set(["action", "run", "channel", "accountId", "target", "message", "requestId"]);

function handoffNextStep(reason: string): string {
  switch (reason) {
    case "request_id_conflict":
      return "Nothing new was posted. To inspect the existing request, reuse its ID with the original target and text.";
    case "room_binding_ambiguous":
      return "No request was posted. Ask the operator to resolve the destination room's binding or choose another room.";
    case "room_binding_unavailable":
    case "room_binding_changed":
      return "Ask the operator to verify both groups have distinct, current bindings on the same account and agent.";
    case "room_single_account_required":
      return "Handoffs require a single configured account. Use an ordinary send if only a post is needed.";
    case "room_lookup_unavailable":
      return "Room lookup is temporarily unavailable. Retry later with the same request ID, target and text.";
    case "room_group_unverified":
      return "Ask the operator to check the channel's API credentials and access to both group rooms.";
    case "post_permission_denied":
    case "turn_permission_denied":
      return "Ask the operator to check the sending agent's message and session permissions.";
    case "provider_not_enabled":
      return "This channel does not support handoffs. Use an ordinary send if only a post is needed.";
    case "invalid_request":
    case "invalid_text":
      return "Use a nonempty text message, an exact room target and an optional request ID of up to 128 characters.";
    case "self_handoff":
    case "exact_room_required":
      return "Choose the exact address of a different bound group on the same account.";
    case "post_rejected":
      return rejectedPostNextStep;
    default:
      return uncertainPostNextStep;
  }
}

export async function executeRoomHandoff(params: {
  options?: MessageToolOptions;
  args: Record<string, unknown>;
  signal?: AbortSignal;
  toolCallId: string;
  getTurn: () => Turn;
}): Promise<RoomHandoffReceipt> {
  const { options, args, signal } = params;
  const receipt: RoomHandoffReceipt = {
    post: "not_attempted",
    turn: "not_started",
    final: "not_started",
  };
  const reject = (reason: string): RoomHandoffReceipt => ({
    ...receipt,
    reason,
    nextStep: handoffNextStep(reason),
  });
  let phase = "post_permission_denied";
  let communication: Awaited<ReturnType<typeof prepareSessionsSendCommunication>> | undefined;
  let released = false;
  let claimed = false;
  let admissionRefused: RoomHandoffReceipt | undefined;
  const inSender = AsyncLocalStorage.snapshot();
  try {
    const { config, authorization, hasChannelTurnContext } = params.getTurn();
    const caller = getGatewayToolCallerIdentity();
    const context = getInProcessGatewayToolContext();
    const agentId = caller?.agentId;
    const sourceKey = caller?.sessionKey;
    const sourceId = options?.sessionId;
    const accountId = authorization?.requesterAccountId;
    const toolContext = authorization?.toolContext;
    const channel = toolContext?.currentChannelProvider;
    if (
      !context ||
      !agentId ||
      !sourceKey ||
      !sourceId ||
      !options?.runId ||
      caller?.operationalRunInstance?.runId !== options.runId ||
      sourceKey !== options.agentSessionKey ||
      !hasChannelTurnContext ||
      !accountId ||
      !channel ||
      !toolContext?.currentChannelId ||
      options.sourceReplyOnly ||
      options.scheduledToolPolicy ||
      !caller.assertToolAllowed ||
      (options.inputProvenance && options.inputProvenance.kind !== "external_user") ||
      (options.inboundEventKind && options.inboundEventKind !== "user_request") ||
      (args.channel !== undefined && args.channel !== channel) ||
      (args.accountId !== undefined && args.accountId !== accountId)
    ) {
      return reject(phase);
    }
    const plugin = getLoadedChannelPlugin(channel);
    const verifyGroup = plugin?.messaging?.verifyRoomHandoffGroup;
    if (!plugin || !verifyGroup) {
      return reject("provider_not_enabled");
    }
    if (
      Object.keys(args).some((key) => !fields.has(key)) ||
      typeof args.target !== "string" ||
      !args.target.trim() ||
      typeof args.message !== "string" ||
      !args.message.trim() ||
      (args.requestId !== undefined &&
        (typeof args.requestId !== "string" ||
          !args.requestId.trim() ||
          args.requestId.length > 128))
    ) {
      return reject("invalid_request");
    }
    const requestId =
      typeof args.requestId === "string"
        ? args.requestId
        : `call-${sha256Hex(JSON.stringify([options.runId, params.toolCallId]))}`;
    receipt.requestId = requestId;
    const normalize = (value: string) => plugin.messaging?.normalizeTarget?.(value);
    const origin = normalize(toolContext.currentChannelId);
    if (!origin || toolContext.currentChatType !== "group") {
      return reject("room_group_unverified");
    }
    const target = normalize(args.target);
    if (!target || !plugin.messaging?.targetResolver?.looksLikeId?.(args.target)) {
      return reject("exact_room_required");
    }
    if (origin === target) {
      return reject("self_handoff");
    }
    phase = "invalid_text";
    if (
      sanitizeMessageToolVisiblePayload(args, sourceKey) ||
      typeof args.message !== "string" ||
      !args.message.trim() ||
      splitMediaFromOutput(args.message, { extractMarkdownImages: true }).mediaUrls?.length
    ) {
      return reject(phase);
    }
    enforceSourceReplyOnlyTextDirectives(args);
    const message = args.message;
    phase = "post_permission_denied";
    const assertSourceCurrent = () => {
      signal?.throwIfAborted();
      if (released || (!claimed && getLoadedChannelPlugin(channel) !== plugin)) {
        throw new Error("Room handoff source is no longer current.");
      }
    };
    assertSourceCurrent();
    caller.assertToolAllowed("message");
    caller.assertToolAllowed("conversations_send");
    for (const snapshot of new Set([config, context.getRuntimeConfig()])) {
      const allow = resolveAllowedMessageActions({ cfg: snapshot, agentId });
      if (!allow?.includes("send") || !allow.includes("send_and_run")) {
        return reject(phase);
      }
      enforceCrossContextPolicy({
        cfg: snapshot,
        agentId,
        action: "send",
        args: { to: target },
        channel,
        toolContext,
      });
    }
    phase = "turn_permission_denied";
    caller.assertToolAllowed("sessions_send");
    const scope = {
      ...(await prepareConversationRegistryScope({ agentId, config })),
      roomHandoff: true as const,
    };
    const resolved = await resolveCurrentConversationByDelivery(scope, {
      channel,
      accountId,
      target,
    });
    assertSourceCurrent();
    if (resolved.ambiguous) {
      return reject("room_binding_ambiguous");
    }
    const room = resolved.conversation;
    if (
      !room ||
      !room.sessionId ||
      !room.sessionKey ||
      room.kind !== "group" ||
      room.role !== "primary" ||
      room.accountId !== accountId ||
      room.channel !== channel ||
      room.threadId ||
      room.parentConversationRef ||
      normalize(room.target) !== target
    ) {
      return reject("room_binding_unavailable");
    }
    if (plugin.config.listAccountIds(config).length !== 1) {
      return reject("room_single_account_required");
    }
    const sourceRoom = await resolveCurrentConversationByDelivery(scope, {
      channel,
      accountId,
      target: origin,
    });
    const sender = sourceRoom.ambiguous ? undefined : sourceRoom.conversation;
    if (
      sourceRoom.ambiguous ||
      !sender ||
      sender.kind !== "group" ||
      sender.role !== "primary" ||
      sender.accountId !== accountId ||
      sender.channel !== channel ||
      sender.sessionId !== sourceId ||
      sender.sessionKey !== sourceKey ||
      sender.threadId ||
      sender.parentConversationRef ||
      normalize(sender.target) !== origin
    ) {
      return reject("room_binding_unavailable");
    }
    const sourceRoute = resolveAgentRoute({
      cfg: config,
      channel,
      accountId,
      peer: { kind: "group", id: sender.peerId },
    });
    const route = resolveAgentRoute({
      cfg: config,
      channel,
      accountId,
      peer: { kind: "group", id: room.peerId },
    });
    if (
      sourceRoute.groupScope === "main" ||
      sourceRoute.agentId !== agentId ||
      sourceRoute.sessionKey !== sourceKey ||
      route.groupScope === "main" ||
      route.agentId !== agentId ||
      route.sessionKey !== room.sessionKey ||
      sourceKey === room.sessionKey
    ) {
      return reject("room_binding_unavailable");
    }
    const binding = { ...scope, sessionId: room.sessionId, sessionKey: room.sessionKey };
    const read = (sessionKey: string) =>
      readSessionCommunicationEndpoint({
        config,
        endpoint: { agentId, sessionKey, storePath: scope.storePath },
        assertCurrent: assertSourceCurrent,
      });
    const [source, destination] = await Promise.all([read(sourceKey), read(binding.sessionKey)]);
    if (
      source.entry?.sessionId !== sourceId ||
      destination.entry?.sessionId !== binding.sessionId ||
      destination.entry.chatType !== "group" ||
      destination.entry.spawnedBy ||
      destination.entry.delivery?.kind !== "external" ||
      destination.entry.delivery.origin?.chatType !== "group"
    ) {
      return reject("room_binding_unavailable");
    }
    const operationId =
      "room-post-" + sha256Hex(JSON.stringify([agentId, sourceKey, sourceId, requestId]));
    const fingerprint = resolveConversationRouteFingerprint(room);
    const runId =
      "room-run-" +
      sha256Hex(
        JSON.stringify([operationId, room.conversationRef, binding.sessionKey, binding.sessionId]),
      );
    const intent = {
      operationKind: "send" as const,
      conversationRef: room.conversationRef,
      sourceSessionKey: sourceKey,
      message,
    };
    const authority = {
      conversationRef: room.conversationRef,
      expectedSessionKey: binding.sessionKey,
      expectedSessionId: binding.sessionId,
      expectedRouteFingerprint: fingerprint,
    };
    const inputProvenance: InputProvenance = {
      kind: "inter_session",
      sourceSessionKey: sourceKey,
      sourceChannel: channel,
      sourceTool: "message.send.run",
    };
    const dispatchMessage = annotateInterSessionPromptText(message, inputProvenance);
    const postBeforeInput: RoomPostBeforeInput = (admission) =>
      inSender(async () => {
        phase = "room_binding_changed";
        if (
          admission.agentId !== agentId ||
          admission.sessionKey !== binding.sessionKey ||
          admission.sessionId !== binding.sessionId ||
          admission.channel !== channel ||
          admission.accountId !== accountId ||
          !admission.to ||
          normalize(admission.to) !== target ||
          admission.threadId != null ||
          !admission.deliver ||
          !communication
        ) {
          throw new Error("Room handoff route changed.");
        }
        const prepared = communication;
        const assertCurrent = () => {
          prepared.assertCurrent();
          admission.assertCurrent();
        };
        const current = await resolveCurrentConversationByDelivery(scope, {
          channel,
          accountId,
          target,
        });
        if (
          current.ambiguous ||
          current.conversation?.sessionId !== binding.sessionId ||
          current.conversation?.sessionKey !== binding.sessionKey ||
          current.conversation?.conversationRef !== room.conversationRef
        ) {
          throw new Error("Room no longer has one exact owner.");
        }
        phase = "room_lookup_unavailable";
        if (
          !(await verifyGroup({ cfg: config, accountId, target: origin })) ||
          !(await verifyGroup({ cfg: config, accountId, target }))
        ) {
          phase = "room_group_unverified";
          throw new Error("Room handoff requires two verified group conversations.");
        }
        phase = "post_permission_denied";
        const post = bindAgentToolGatewayRequest({ hostedOnly: true, forwardAbortSignal: false });
        const sent = await post<{ status: string }>({
          method: "conversations.send",
          config,
          signal,
          sessionMutationCommitGuard: assertCurrent,
          params: bindRoomPostFence(
            {
              agentId,
              sourceSessionKey: sourceKey,
              conversationRef: room.conversationRef,
              message,
              operationId,
            },
            {
              authority,
              origin,
              signal,
              onClaimed: () => {
                claimed = true;
                phase = "post_unconfirmed";
                receipt.post = "unknown";
              },
            },
          ),
        }).catch(async (error: unknown) => {
          if (claimed) {
            const settled = await getConversationDeliveryOperation(
              scope,
              operationId,
              intent,
            ).catch(() => undefined);
            if (settled?.status === "rejected" || settled?.status === "suppressed") {
              receipt.post = "rejected";
              phase = "post_rejected";
            }
          }
          throw error;
        });
        if (!claimed) {
          phase = "handoff_already_claimed";
          throw new Error("Only the caller that claimed the room post may admit input.");
        }
        receipt.post =
          sent.status === "sent"
            ? "confirmed"
            : sent.status === "suppressed"
              ? "rejected"
              : "unknown";
        if (receipt.post !== "confirmed") {
          phase = receipt.post === "rejected" ? "post_rejected" : "post_unconfirmed";
          throw new Error("No confirmed room post.");
        }
        phase = "admission_unconfirmed";
        return () => {
          admissionRefused = refusedRoomInput(requestId);
          rememberRoomInputRefusal(context, runId);
        };
      });
    communication = await prepareSessionsSendCommunication({
      config,
      source,
      target: destination,
      message,
      dispatchMessage,
      inputProvenance,
      assertSourceCurrent,
      access: { expectedSessionId: binding.sessionId },
      allowApproval: false,
      signal,
      roomHandoff: { postBeforeInput, isClaimed: () => claimed },
      callGateway: bindAgentToolGatewayRequest({ hostedOnly: true, forwardAbortSignal: false }),
    });
    phase = "room_binding_unavailable";
    const prior = await getConversationDeliveryOperation(scope, operationId, intent);
    if (prior) {
      const observed = await observeRoomHandoff({
        record: prior,
        scope: binding,
        context,
        runId,
        requestId,
      });
      communication.assertCurrent();
      return observed;
    }
    phase = "turn_permission_denied";
    const selection = resolveGatewayToolOperatorSelection({ requireRequesterOrigin: true });
    selection.assertCurrent();
    const result = await communication.callGateway<{
      status?: string;
      runId?: string;
      admissionPending?: boolean;
    }>({
      method: "agent",
      agentToolCaller: {
        agentId,
        sessionKey: sourceKey,
        runtimePolicySessionKey: caller.runtimePolicySessionKey,
        requesterOrigin: selection.requesterOrigin,
        assertCurrent: selection.assertCurrent,
      },
      params: {
        agentId,
        sessionKey: binding.sessionKey,
        idempotencyKey: runId,
        message: dispatchMessage,
        inputProvenance,
        channel: "webchat",
        replyChannel: channel,
        replyAccountId: accountId,
        replyTo: room.target,
        deliver: true,
        bestEffortDeliver: false,
        sourceReplyDeliveryMode: "automatic",
      },
      timeoutMs: 30_000,
    });
    if (admissionRefused) {
      return admissionRefused;
    }
    if (
      receipt.post === "confirmed" &&
      result.runId === runId &&
      result.status === "accepted" &&
      !result.admissionPending
    ) {
      return { ...receipt, turn: "accepted", final: "pending" };
    }
    const existing = await getConversationDeliveryOperation(scope, operationId, intent);
    if (existing) {
      return await observeRoomHandoff({
        record: existing,
        scope: binding,
        context,
        runId,
        requestId,
      });
    }
    return reject("admission_unconfirmed");
  } catch (error) {
    if (error instanceof ConversationDeliveryInputError) {
      return reject("request_id_conflict");
    }
    if (admissionRefused) {
      return admissionRefused;
    }
    if (receipt.post === "confirmed") {
      receipt.turn = "unknown";
      receipt.final = "unknown";
    }
    return reject(phase);
  } finally {
    released = true;
    communication?.close();
  }
}
