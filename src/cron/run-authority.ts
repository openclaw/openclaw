import type { AdmittedRunContext } from "../agents/admitted-run-context.js";
import type { SessionWorkStartChangedReason } from "../config/sessions/work-start-error.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveCronAgentSessionKey } from "./isolated-agent/session-key.js";
import type { CronStoredJob } from "./types.js";

export class CronSessionLifecycleClaimError extends Error {
  readonly admissionDisposition = "session-conflict" as const;
  readonly reason?: SessionWorkStartChangedReason;

  constructor(
    sessionKey: string,
    message = `Session "${sessionKey}" changed while starting work. Retry.`,
    reason?: SessionWorkStartChangedReason,
  ) {
    super(message);
    this.reason = reason;
    this.name = "CronSessionLifecycleClaimError";
  }
}

export function resolveCronRunAdmissionSource(
  job: Pick<CronStoredJob, "owner" | "scheduledToolPolicy" | "payload" | "toolsAllowProvenance">,
): NonNullable<AdmittedRunContext["admissionSource"]> {
  return job.owner?.sessionKey ||
    job.owner?.accountId ||
    job.scheduledToolPolicy?.mode === "account" ||
    (job.payload.kind === "agentTurn" && job.payload.externalContentSource) ||
    job.toolsAllowProvenance?.channelRequester ||
    (job.toolsAllowProvenance && job.toolsAllowProvenance.callerOrigin?.kind !== "local")
    ? "requester-schedule"
    : "operator-schedule";
}

export function resolveCronSessionWorkspaceOwnershipError(params: {
  cfg: OpenClawConfig;
  agentId: string;
  sessionKey: string;
  ownerSessionKey: string | undefined;
  hasWorkspaceBinding: boolean;
  admissionSource: AdmittedRunContext["admissionSource"];
}): string | undefined {
  if (!params.hasWorkspaceBinding || params.admissionSource !== "requester-schedule") {
    return undefined;
  }
  const ownerSessionKey = params.ownerSessionKey?.trim();
  if (
    !ownerSessionKey ||
    resolveCronAgentSessionKey({
      sessionKey: ownerSessionKey,
      agentId: params.agentId,
      cfg: params.cfg,
      mainKey: params.cfg.session?.mainKey,
    }) !== params.sessionKey
  ) {
    return "This automation can only use the workspace of the conversation that created it. Edit it to run there or choose “Its own session” instead. To use the target’s saved workspace or worktree, create the automation from that conversation.";
  }
  return undefined;
}
