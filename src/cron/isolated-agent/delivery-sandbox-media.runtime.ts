import { resolveSandboxRuntimeStatusAsync } from "../../agents/sandbox/runtime-status.js";
import type { ReplyPayload } from "../../auto-reply/reply-payload.js";
import { createReplyMediaPathNormalizer } from "../../auto-reply/reply/reply-media-paths.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  createOutboundPayloadPlanWithAdmittedReasoning,
  projectOutboundPayloadPlanForDelivery,
} from "../../infra/outbound/payloads.js";

export async function prepareSandboxAnnouncementMedia(params: {
  cfg: OpenClawConfig;
  agentId: string;
  sessionKey: string;
  workspaceDir: string;
  channel?: string;
  accountId?: string;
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
  const normalizeMediaPaths = createReplyMediaPathNormalizer({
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
    prepared.push(await normalizeMediaPaths(payload));
  }
  return prepared;
}
