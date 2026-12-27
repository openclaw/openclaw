import { getGlobalHookRunner } from "../../plugins/hook-runner-global.js";
import type {
  PluginHookReplyPayloadSendingContext,
  PluginHookReplyUsageState,
} from "../../plugins/hook-types.js";
import { applyVoicePass, type VoiceDeps } from "../../voice/voice-core.js";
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
  voiceDeps?: VoiceDeps,
): Promise<ReplyPayload | null> {
  // Native voice pass first: the primary model did the work, a second model may
  // put the finished answer into the agent's wording. Fail-open by design.
  const incoming = await applyVoicePass(
    {
      payload: params.payload,
      kind: params.kind,
      ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
    },
    voiceDeps,
  );

  if (!hookRunner?.hasHooks("reply_payload_sending")) {
    return incoming;
  }

  const originalText = incoming.text;
  const result = await hookRunner.runReplyPayloadSending(
    {
      payload: incoming,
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
  const payload = copyReplyPayloadMetadata(incoming, result?.payload ?? incoming);
  const metadata = getReplyPayloadMetadata(incoming);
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
