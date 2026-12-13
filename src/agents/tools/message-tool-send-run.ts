import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { resolveSessionThreadInfo } from "../../channels/plugins/session-conversation.js";
import { normalizeAnyChannelId } from "../../channels/registry-normalize.js";
import { resolveSessionStorePathCore } from "../../config/sessions.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  resolveMessageActionOutcome,
  type MessageActionResult,
} from "../../infra/outbound/message-action-contracts.js";
import { hasAcceptedMessageActionResult } from "../../infra/outbound/message-action-result-acceptance.js";
import { resolveOutboundSessionRoute } from "../../infra/outbound/outbound-session.js";
import { readToolResultDetails } from "../tool-result-error.js";
import { ToolInputError } from "./common.js";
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
  sessionKey: string;
  message: string;
  options: SessionsSendToolOptions;
};

export type MessageSendRunOutcome =
  | { status: "started"; runId?: string }
  | { status: "not_started"; posted: boolean; reason: string }
  | { status: "unknown"; reason: string };

function refuse(reason: string): never {
  throw new ToolInputError(`run=true: ${reason} Nothing was sent.`);
}

export async function prepareMessageSendRun(params: {
  args: Record<string, unknown>;
  cfg: OpenClawConfig;
  channel?: string;
  accountId?: string;
  agentId?: string;
  ownSessionKeys: ReadonlyArray<string | undefined>;
  sessionsSend?: SessionsSendToolOptions;
}): Promise<MessageSendRun> {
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
  const threadId = normalizeOptionalString(args.threadId);
  const channel = normalizeAnyChannelId(params.channel);
  if (!channel || !target || !message || !params.agentId) {
    refuse("channel, target and message are required.");
  }
  const route = await resolveOutboundSessionRoute({
    cfg,
    channel,
    agentId: params.agentId,
    accountId: params.accountId,
    target,
    ...(threadId ? { threadId } : {}),
  });
  if (!route) {
    refuse(`${channel} cannot resolve a session for this target.`);
  }
  if (params.ownSessionKeys.includes(route.sessionKey)) {
    refuse("the target is this conversation; reply directly instead.");
  }
  if (
    cfg.tools?.sessions?.allowThreadTargets !== true &&
    resolveSessionThreadInfo(route.sessionKey).threadId
  ) {
    refuse("starting a thread or topic session needs tools.sessions.allowThreadTargets.");
  }
  const storePath = resolveSessionStorePathCore(cfg.session?.store, { agentId: params.agentId });
  const entry = await readSessionEntryReadOnlyInWorker({
    agentId: params.agentId,
    sessionKey: route.sessionKey,
    storePath,
  });
  if (!entry) {
    refuse(
      "no existing session is bound to this target; it only starts conversations that already exist.",
    );
  }
  return {
    sessionKey: route.sessionKey,
    message,
    options: params.sessionsSend,
  };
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
  if (result.sessionRoute?.sessionKey !== run.sessionKey) {
    return {
      status: "not_started",
      posted: true,
      reason:
        "The message was posted, but not to the conversation that was checked, so no session was started. Do not resend the message.",
    };
  }
  const tool = createSessionsSendTool({
    ...run.options,
    replyDestination: {
      channel: result.channel,
      to: result.to,
      ...(result.accountId ? { accountId: result.accountId } : {}),
      ...(result.sessionRoute.threadId ? { threadId: result.sessionRoute.threadId } : {}),
    },
  });
  try {
    const started = readToolResultDetails(
      await tool.execute(
        `${toolCallId}:run`,
        { sessionKey: run.sessionKey, message: run.message, mode: "followup", timeoutSeconds: 0 },
        signal,
      ),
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
