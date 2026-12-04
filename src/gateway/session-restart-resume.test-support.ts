import { expect } from "vitest";
import { createChannelParticipantAdmissionEvidence } from "../../test/helpers/channel-admission-evidence.js";
import { prepareChannelRunAdmission } from "../auto-reply/reply/channel-run-admission.js";
import { createChannelAdmissionAudit } from "../channels/message-access/admission-evidence.js";
import { loadExactSessionEntry } from "../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { claimAgentRunContext, releaseAgentRunContext } from "../infra/agent-run-registry.js";
import { persistGatewaySessionLifecycleEvent } from "./session-lifecycle-state.js";

/** Start evidence comes from the real admitted execution, not hand-authored recovery metadata. */
export async function startSystemChannelRun(params: {
  cfg: OpenClawConfig;
  target: { agentId: string; sessionKey: string; sessionId: string };
  runId: string;
  startedAt: number;
}) {
  const { cfg, target, runId, startedAt } = params;
  const claim = claimAgentRunContext(runId, target, { trackOwner: true, ownsContext: true });
  const audit = createChannelAdmissionAudit({ enabled: true });
  const admission = prepareChannelRunAdmission({
    cfg,
    runId,
    agentId: target.agentId,
    ingressKind: "channel",
    boundary: "auto-reply.agent-runner",
    evidence: createChannelParticipantAdmissionEvidence({
      audit,
      channelId: "test",
      participantId: "unlinked-sender",
    }),
  });
  try {
    await admission.admit("embedded");
    await persistGatewaySessionLifecycleEvent({
      agentId: target.agentId,
      sessionKey: target.sessionKey,
      event: {
        runId,
        sessionId: target.sessionId,
        ts: startedAt,
        data: { phase: "start", startedAt },
      },
    });
    expect(loadExactSessionEntry(target)?.entry).toMatchObject({
      lifecycleRunId: runId,
      lifecycleRestartRequester: {
        runId,
        sessionId: target.sessionId,
        sourceRunId: runId,
        operatorSource: null,
      },
    });
  } finally {
    admission.close();
    releaseAgentRunContext(runId, claim);
    audit.close();
  }
}
