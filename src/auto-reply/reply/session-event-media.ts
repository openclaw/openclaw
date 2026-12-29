import type { AdmittedRunOperatorAuthority } from "../../agents/admitted-run-operator-authority.types.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { isIncognitoSessionKey } from "../../routing/session-key.js";
import type { MsgContext } from "../templating.js";
import type { ReplyPayload } from "../types.js";

export async function attachSessionEventReplyMedia(params: {
  cfg: OpenClawConfig;
  agentId: string;
  sessionKey: string;
  storePath: string;
  binding: { sessionId: string; lifecycleRevision?: string };
  runId: string;
  payloads: ReplyPayload[];
  requester: MsgContext & Pick<Partial<AdmittedRunOperatorAuthority>, "participationCeiling">;
  permissionMode: SessionEntry["permissionMode"];
  warn: (message: string) => void;
  signal: AbortSignal;
  assertCurrent: () => void;
}): Promise<void> {
  const { agentId, binding, cfg, permissionMode, runId, sessionKey, storePath } = params;
  if (!params.payloads.length || isIncognitoSessionKey(sessionKey)) {
    return;
  }
  const { createStructuredOutboundPayloadPlan } = await import("../../infra/outbound/payloads.js");
  const plan = createStructuredOutboundPayloadPlan(params.payloads).filter(
    ({ payload }) => payload.sensitiveMedia !== true,
  );
  if (!plan.some(({ parts }) => parts.mediaUrls.length > 0)) {
    return;
  }
  const { finalizeAgentRunMedia } =
    await import("../../gateway/agent-turn/agent-run-final-media.js");
  await finalizeAgentRunMedia(
    {
      options: {},
      session: { agentId, cfg, sessionKey, storePath, sessionLoadOptions: { agentId } },
      requesterContext: params.requester,
      accountId: params.requester.AccountId,
      workerPermissions: permissionMode && { permissionMode },
      logGateway: { warn: params.warn },
      getRunId: () => runId,
      isCurrent: () => {
        params.assertCurrent();
        return true;
      },
      abortSignal: params.signal,
    },
    { payloads: params.payloads, storePath, ...binding },
    plan,
  );
}
