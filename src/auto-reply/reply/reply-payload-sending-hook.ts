import { getGlobalHookRunner } from "../../plugins/hook-runner-global.js";
import type {
  PluginHookReplyPayloadSendingContext,
  PluginHookReplyUsageState,
} from "../../plugins/hook-types.js";
import {
  copyReplyPayloadMetadata,
  getReplyPayloadMetadata,
  recordDeliveryHookTextEdit,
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
  const hookPayload = result?.payload ?? params.payload;
  const hookPayloadMetadata =
    hookPayload === params.payload ? undefined : getReplyPayloadMetadata(hookPayload);
  const payload = copyReplyPayloadMetadata(params.payload, hookPayload);
  if (hookPayloadMetadata?.deliveryHookTextEdit) {
    setReplyPayloadMetadata(payload, {
      deliveryHookTextEdited: true,
      deliveryHookTextEdit: hookPayloadMetadata.deliveryHookTextEdit,
    });
  } else {
    recordDeliveryHookTextEdit(payload, originalText, payload.text);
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
