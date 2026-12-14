import {
  hasOutboundMedia,
  resolveOutboundMediaUrls,
} from "../../infra/outbound/reply-payload-parts.js";
import { getGlobalHookRunner } from "../../plugins/hook-runner-global.js";
import type {
  PluginHookReplyPayloadSendingContext,
  PluginHookReplyUsageState,
} from "../../plugins/hook-types.js";
import {
  copyReplyPayloadMetadata,
  getReplyPayloadMetadata,
  setReplyPayloadMetadata,
  type ReplyPayload,
} from "../reply-payload.js";
import type { ReplyDispatchKind } from "./reply-dispatcher.types.js";

export async function runReplyPayloadSendingHook(
  params: {
    payload: ReplyPayload;
    kind: ReplyDispatchKind;
    channel?: string;
    sessionKey?: string;
    runId?: string;
    usageState?: PluginHookReplyUsageState;
    context: PluginHookReplyPayloadSendingContext;
  },
  hookRunner = getGlobalHookRunner(),
): Promise<ReplyPayload | null> {
  if (!hookRunner?.hasHooks("reply_payload_sending")) {
    return params.payload;
  }

  const originalText = params.payload.text;
  const result = await hookRunner.runReplyPayloadSending(
    {
      payload: params.payload,
      kind: params.kind,
      channel: params.channel,
      sessionKey: params.sessionKey,
      runId: params.runId,
      usageState: params.usageState,
    },
    params.context,
  );

  if (result?.cancel) {
    return null;
  }
  const payload = copyReplyPayloadMetadata(params.payload, result?.payload ?? params.payload);
  if (
    params.kind === "block" &&
    originalText !== payload.text &&
    (!payload.text?.trim() || hasOutboundMedia(payload))
  ) {
    setReplyPayloadMetadata(payload, { blockTextBeforeHook: originalText ?? "" });
  }
  if (params.kind === "block" && getReplyPayloadMetadata(payload)?.replyMediaSelectionChanged) {
    setReplyPayloadMetadata(payload, {
      blockMediaBeforeHook: resolveOutboundMediaUrls(params.payload),
    });
  }
  const metadata = getReplyPayloadMetadata(params.payload);
  if (
    params.kind === "final" &&
    params.runId &&
    (metadata?.runFailureReply || metadata?.terminalProviderError) &&
    payload.text?.trim() &&
    payload.text !== originalText
  ) {
    setReplyPayloadMetadata(payload, { rewrittenFailure: { runId: params.runId, originalText } });
  }
  return payload;
}
