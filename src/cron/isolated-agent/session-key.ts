import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { canonicalizeMainSessionAlias } from "../../config/sessions/main-session.js";
import type { SessionScope } from "../../config/sessions/types.js";
import { isCronSessionKey, toAgentStoreSessionKey } from "../../routing/session-key.js";
import { normalizeCronScheduledToolPolicy } from "../scheduled-tool-policy.js";
import { isDetachedCronSessionTarget } from "../session-target.js";
import type { CronJob, CronStoredJob } from "../types.js";

export function resolveCronAgentSessionKey(params: {
  sessionKey: string;
  agentId: string;
  mainKey?: string | undefined;
  cfg?: { session?: { scope?: SessionScope; mainKey?: string } };
}): string {
  const raw = toAgentStoreSessionKey({
    agentId: params.agentId,
    requestKey: params.sessionKey.trim(),
    mainKey: params.mainKey,
  });
  return canonicalizeMainSessionAlias({
    cfg: params.cfg,
    agentId: params.agentId,
    sessionKey: raw,
  });
}

export function resolveCronRunSessionKeys(params: {
  job: CronJob & Pick<CronStoredJob, "sourceConversation">;
  sessionKey?: string;
  agentId: string;
  cfg: { session?: { scope?: SessionScope; mainKey?: string } };
}) {
  const { job, agentId, cfg } = params;
  const baseSessionKey = (params.sessionKey?.trim() || `cron:${job.id}`).trim();
  const currentBoundSourceKey =
    job.sessionTarget === "current" ? job.sessionKey?.trim() : undefined;
  const usesDetachedRunSession =
    isDetachedCronSessionTarget(job.sessionTarget) || Boolean(currentBoundSourceKey);
  const baseSessionKeyIsCron =
    baseSessionKey.startsWith("cron:") || isCronSessionKey(baseSessionKey);
  const agentSessionKey = resolveCronAgentSessionKey({
    sessionKey: usesDetachedRunSession && !baseSessionKeyIsCron ? `cron:${job.id}` : baseSessionKey,
    agentId,
    mainKey: cfg.session?.mainKey,
    cfg,
  });
  const resolvedBaseSessionKey = resolveCronAgentSessionKey({
    sessionKey: currentBoundSourceKey ?? baseSessionKey,
    agentId,
    mainKey: cfg.session?.mainKey,
    cfg,
  });
  const sourceSessionKey =
    currentBoundSourceKey && resolvedBaseSessionKey !== agentSessionKey
      ? resolvedBaseSessionKey
      : undefined;
  const policy = normalizeCronScheduledToolPolicy(job.scheduledToolPolicy);
  const ownerSessionKey =
    policy?.mode === "account"
      ? resolveCronAgentSessionKey({
          sessionKey: policy.ownerSessionKey,
          agentId,
          mainKey: cfg.session?.mainKey,
          cfg,
        })
      : undefined;
  const permissionSourceSessionKey = usesDetachedRunSession
    ? (sourceSessionKey ?? ownerSessionKey)
    : undefined;
  const depthSourceSessionKey = usesDetachedRunSession
    ? (permissionSourceSessionKey ??
      normalizeOptionalString(job.owner?.sessionKey) ??
      normalizeOptionalString(job.sourceConversation?.sessionKey))
    : undefined;
  return {
    baseSessionKey,
    usesDetachedRunSession,
    agentSessionKey,
    sourceSessionKey,
    permissionSourceSessionKey,
    depthSourceSessionKey,
  };
}
