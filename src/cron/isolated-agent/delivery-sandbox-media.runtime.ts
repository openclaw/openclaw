import { resolveSandboxRuntimeStatusAsync } from "../../agents/sandbox/runtime-status.js";
import type { ReplyPayload } from "../../auto-reply/reply-payload.js";
import {
  applyPreparedReplyMedia,
  createReplyMediaSourcePreparer,
} from "../../auto-reply/reply/reply-media-paths.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  createOutboundPayloadPlanWithAdmittedReasoning,
  projectOutboundPayloadPlanForDelivery,
} from "../../infra/outbound/payloads.js";
import { resolveSendableOutboundReplyParts } from "../../infra/outbound/reply-payload-parts.js";

export async function prepareSandboxAnnouncementMedia(params: {
  cfg: OpenClawConfig;
  agentId: string;
  sessionKey: string;
  workspaceDir: string;
  channel?: string;
  accountId?: string;
  bestEffort: boolean;
  payloads: ReplyPayload[];
}): Promise<ReplyPayload[]> {
  const status = await resolveSandboxRuntimeStatusAsync({
    cfg: params.cfg,
    agentId: params.agentId,
    sessionKey: params.sessionKey,
  });
  if (!status.sandboxed) {
    return params.payloads;
  }
  const prepare = createReplyMediaSourcePreparer({
    cfg: params.cfg,
    sessionKey: params.sessionKey,
    agentId: params.agentId,
    workspaceDir: params.workspaceDir,
    messageProvider: params.channel,
    accountId: params.accountId,
  });
  const prepared: ReplyPayload[] = [];
  for (const payload of projectOutboundPayloadPlanForDelivery(
    createOutboundPayloadPlanWithAdmittedReasoning(params.payloads),
  )) {
    const media = await prepare(resolveSendableOutboundReplyParts(payload).mediaUrls);
    const failure = params.bestEffort
      ? undefined
      : media.find(({ outcome }) => "failure" in outcome)?.outcome;
    if (failure && "failure" in failure) {
      throw new Error(
        `${failure.failure.label} could not be attached from the sandbox: ${failure.failure.code}.` +
          (failure.failure.code === "file-not-found"
            ? " Check that the automation saved this file in its workspace before announcing it."
            : ""),
      );
    }
    prepared.push(applyPreparedReplyMedia(payload, media));
  }
  return prepared;
}
