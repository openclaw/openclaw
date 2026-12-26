import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { getChannelPlugin } from "../../channels/plugins/index.js";
import { resolveSessionThreadInfo } from "../../channels/plugins/session-conversation.js";
import { normalizeAnyChannelId } from "../../channels/registry-normalize.js";
import { resolveSessionStorePathCore } from "../../config/sessions.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  resolveMessageActionOutcome,
  type MessageActionInput,
  type MessageActionResult,
} from "../../infra/outbound/message-action-contracts.js";
import { hasAcceptedMessageActionResult } from "../../infra/outbound/message-action-result-acceptance.js";
import {
  buildAgentMainSessionKey,
  buildAgentPeerSessionKey,
  resolveLinkedDirectPeerId,
} from "../../routing/session-key.js";
import { readToolResultDetails } from "../tool-result-error.js";
import { ToolInputError } from "./common.js";
import { getInProcessGatewayToolContext } from "./in-process-gateway.js";
import { createSessionsSendTool } from "./sessions-send-tool.js";
import type { SessionsSendToolOptions } from "./sessions-send-tool.types.js";

const RUN_SEND_KEYS = new Set([
  "action",
  "channel",
  "target",
  "accountId",
  "message",
  "threadId",
  "silent",
  "idempotencyKey",
]);

export type MessageSendRun = {
  /** Set by checkRoute once the send's own resolved route passes. */
  sessionKey?: string;
  options: SessionsSendToolOptions;
  /** Runs on the route the send resolved, before anything is posted; throws to refuse. */
  checkRoute: NonNullable<MessageActionInput["checkSessionRoute"]>;
};

export type MessageSendRunOutcome =
  | { status: "started"; runId?: string }
  | { status: "not_started"; posted: boolean; reason: string }
  | { status: "unknown"; reason: string };

function refuse(reason: string): never {
  throw new ToolInputError(`run=true: ${reason} Nothing was sent.`);
}

export function prepareMessageSendRun(params: {
  args: Record<string, unknown>;
  cfg: OpenClawConfig;
  channel?: string;
  agentId?: string;
  ownSessionKeys: ReadonlyArray<string | undefined>;
  sessionsSend?: SessionsSendToolOptions;
}): MessageSendRun {
  const { args, cfg } = params;
  if (!params.sessionsSend) {
    refuse(
      "starting the destination session needs the sessions_send tool, which is not allowed here.",
    );
  }
  if (Object.keys(args).some((key) => args[key] !== undefined && !RUN_SEND_KEYS.has(key))) {
    refuse("send one text message to one explicit target with channel, target and message only.");
  }
  const target = normalizeOptionalString(args.target);
  const message = normalizeOptionalString(args.message);
  const channel = normalizeAnyChannelId(normalizeOptionalString(args.channel));
  if (!channel || !target || !message || !params.agentId) {
    refuse("channel, target and message are required.");
  }
  if (getInProcessGatewayToolContext()?.startupRequiredAgentId === params.agentId) {
    refuse(
      "this trusted agent cannot use run=true. Use sessions_send for a writable chat or omit run to post without starting a turn.",
    );
  }
  if (channel !== normalizeAnyChannelId(params.channel)) {
    refuse(`the send would not use the requested ${channel} channel.`);
  }
  // Gateway-mode channels post through another Gateway hop that does not report the posted text.
  if (getChannelPlugin(channel)?.outbound?.deliveryMode === "gateway") {
    refuse(
      `${channel} cannot confirm the posted text, so it cannot start the destination session.`,
    );
  }
  const agentId = params.agentId;
  const run: MessageSendRun = {
    options: params.sessionsSend,
    checkRoute: async (route, accountId) => {
      if (
        !route ||
        route.recipientSessionExact !== true ||
        // Only a per-account, per-channel direct session holds just this chat. Broader DM scopes and
        // identity links share one session across accounts or channels.
        (route.chatType === "direct" &&
          (resolveLinkedDirectPeerId({
            identityLinks: cfg.session?.identityLinks,
            channel,
            peerId: route.peer.id,
          }) !== null ||
            // The canonical ID of an identity link shares its session with the linked peers.
            Object.keys(cfg.session?.identityLinks ?? {}).some(
              (canonical) => canonical.trim().toLowerCase() === route.peer.id.trim().toLowerCase(),
            ) ||
            route.baseSessionKey !==
              buildAgentPeerSessionKey({
                agentId,
                channel,
                accountId,
                peerKind: "direct",
                peerId: route.peer.id,
                dmScope: "per-account-channel-peer",
              }))) ||
        route.sessionKey === buildAgentMainSessionKey({ agentId, mainKey: cfg.session?.mainKey })
      ) {
        refuse(`${channel} cannot resolve a session of its own for this target.`);
      }
      if (params.ownSessionKeys.includes(route.sessionKey)) {
        refuse("the target is this conversation; reply directly instead.");
      }
      if (
        cfg.tools?.sessions?.allowThreadTargets !== true &&
        (route.threadId != null || resolveSessionThreadInfo(route.sessionKey).threadId)
      ) {
        refuse("starting a thread or topic session needs tools.sessions.allowThreadTargets.");
      }
      const storePath = resolveSessionStorePathCore(cfg.session?.store, { agentId });
      const entry = await readSessionEntryReadOnlyInWorker({
        agentId,
        sessionKey: route.sessionKey,
        storePath,
      });
      if (!entry) {
        refuse(
          "no existing session is bound to this target; it only starts conversations that already exist.",
        );
      }
      for (const sessionKey of new Set(params.ownSessionKeys)) {
        const own = sessionKey
          ? await readSessionEntryReadOnlyInWorker({ agentId, sessionKey, storePath })
          : undefined;
        if (own?.completionOwnerSessionKey === route.sessionKey) {
          refuse("the target receives this session's completion report; it does not start a turn.");
        }
      }
      run.sessionKey = route.sessionKey;
    },
  };
  return run;
}

export async function startMessageSendRun(
  run: MessageSendRun,
  result: MessageActionResult,
  toolCallId: string,
  signal?: AbortSignal,
): Promise<MessageSendRunOutcome> {
  if (result.kind !== "send") {
    return {
      status: "not_started",
      posted: false,
      reason: "The post was not confirmed, so the destination session was not started.",
    };
  }
  const accepted = hasAcceptedMessageActionResult(result);
  const outcome = resolveMessageActionOutcome(result);
  if (!accepted || !outcome.ok) {
    return accepted || (!outcome.ok && outcome.sentBeforeError)
      ? {
          status: "not_started",
          posted: true,
          reason:
            "Only part of the message was posted, so the destination session was not started. Do not resend the message.",
        }
      : {
          status: "not_started",
          posted: false,
          reason: "The post was not confirmed, so the destination session was not started.",
        };
  }
  // The channel may place the post elsewhere than planned, e.g. a Discord forum creates a thread.
  const receipt = result.sendResult?.result;
  const receiptThreads =
    receipt && "receipt" in receipt
      ? [receipt.receipt?.threadId, ...(receipt.receipt?.parts ?? []).map((part) => part.threadId)]
      : [];
  if (
    result.sessionRoute?.sessionKey !== run.sessionKey ||
    receiptThreads.some(
      (thread) => thread !== undefined && thread !== result.sessionRoute?.threadId,
    )
  ) {
    return {
      status: "not_started",
      posted: true,
      reason:
        "The message was posted, but not to the conversation that was checked, so no session was started. Do not resend the message.",
    };
  }
  // Core delivery reports the text the channel received, after send hooks and prefixes.
  const deliveredText = result.handledBy === "core" ? result.deliveredText?.trim() : undefined;
  if (!deliveredText) {
    return {
      status: "not_started",
      posted: true,
      reason:
        "The message was posted, but its final text is unknown, so the destination session was not started. Do not resend the message.",
    };
  }
  if (signal?.aborted) {
    return {
      status: "not_started",
      posted: true,
      reason:
        "The message was posted, but the request was cancelled before the destination session started. Do not resend the message.",
    };
  }
  const tool = createSessionsSendTool({
    ...run.options,
    // sessions_send admission honors its option signal, not the execute argument.
    signal:
      signal && run.options.signal
        ? AbortSignal.any([signal, run.options.signal])
        : (signal ?? run.options.signal),
    replyDestination: {
      channel: result.channel,
      to: result.to,
      ...(result.accountId ? { accountId: result.accountId } : {}),
      ...(result.sessionRoute?.threadId ? { threadId: result.sessionRoute.threadId } : {}),
    },
  });
  try {
    const started = readToolResultDetails(
      await tool.execute(`${toolCallId}:run`, {
        sessionKey: run.sessionKey,
        message: deliveredText,
        mode: "followup",
        timeoutSeconds: 0,
      }),
    );
    if (started?.status === "accepted") {
      return {
        status: "started",
        ...(typeof started.runId === "string" ? { runId: started.runId } : {}),
      };
    }
    const error = normalizeOptionalString(started?.error) ?? "no result";
    return started?.status === "forbidden"
      ? {
          status: "not_started",
          posted: true,
          reason: `The message was posted, but the destination session was not started: ${error}. Do not resend the message.`,
        }
      : {
          status: "unknown",
          reason: `The message was posted, but the destination session may not have started: ${error}. Check that conversation before retrying; do not resend the message.`,
        };
  } catch (error) {
    return {
      status: "unknown",
      reason: `The message was posted, but starting the destination session failed: ${
        error instanceof Error ? error.message : String(error)
      }. Check that conversation before retrying; do not resend the message.`,
    };
  }
}
