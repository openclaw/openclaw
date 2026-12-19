import { listAgentIds } from "../../agents/agent-scope-config.js";
import {
  holdsRetainedCronRun,
  retainedCronRunBaseKey,
} from "../../config/sessions/cron-run-retention.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { tryResolveCronJobEffectiveAgentId } from "../../cron/agent-id.js";
import type { CronRunLogEntry } from "../../cron/run-log-types.js";
import { resolveCronSessionTargetSessionKey } from "../../cron/session-target.js";
import type { CronJob } from "../../cron/types.js";
import { isIncognitoSessionKey, parseAgentSessionKey } from "../../routing/session-key.js";
import { getCronManagementAuthority } from "../cron-creator-authority-grant.js";
import { requireSessionRowProjection } from "../session-row-projection-access.js";
import { prepareProjectedSessionSharing } from "../session-sharing.js";
import { resolveSessionStoreIdentity } from "../session-store-key.js";
import { resolveCronJobOwnerAgentId } from "./cron-caller-scope.js";
import type { GatewayClient, GatewayRequestContext } from "./types.js";

type CronSessionVisibility = ((
  sessionKey: string,
  agentId?: string,
  run?: Pick<CronRunLogEntry, "sessionId" | "jobId">,
) => boolean) & {
  allowUnbound: boolean;
};

function resolveCronVisibilityPolicy(client: GatewayClient | null, cfg: OpenClawConfig) {
  const identity = client?.internal?.agentRuntimeIdentity;
  if (
    (identity && getCronManagementAuthority(identity)) ||
    client?.internal?.scheduledRequesterCeiling
  ) {
    return undefined;
  }
  const sharing = prepareProjectedSessionSharing({ client, cfg, isMember: () => false });
  // Role ceilings and independent confidentiality both select the projected read path.
  return sharing.entryFilter
    ? {
        allowUnbound:
          sharing.sessionCap !== "none" &&
          sharing.sessionCap !== "invited" &&
          !cfg.session?.sharing?.accessPolicy,
      }
    : undefined;
}

export function createCronSessionVisibility(
  client: GatewayClient | null,
  context: Pick<GatewayRequestContext, "getRuntimeConfig" | "sessionRowProjectionOwner">,
) {
  return {
    async prepare(): Promise<void> {
      if (!resolveCronVisibilityPolicy(client, context.getRuntimeConfig())) {
        return undefined;
      }
      const projection = requireSessionRowProjection(context);
      await projection.prepareSelection({ metadataOnly: true });
      await projection.prepareMembership();
    },
    resolve(): CronSessionVisibility | undefined {
      const policy = resolveCronVisibilityPolicy(client, context.getRuntimeConfig());
      if (!policy) {
        return undefined;
      }
      const visible = (
        sessionKey: string,
        agentId?: string,
        run?: Pick<CronRunLogEntry, "sessionId" | "jobId">,
      ) => {
        const cfg = context.getRuntimeConfig();
        const filter = resolveCronVisibilityPolicy(client, cfg);
        if (!filter) {
          return true;
        }
        const identity = resolveSessionStoreIdentity({ sessionKey, agentId, cfg });
        const projection = requireSessionRowProjection(context);
        let query = {
          agentId: identity.agentId,
          key: identity.canonicalKey,
        };
        const parsed = parseAgentSessionKey(sessionKey);
        if (
          parsed?.agentId === "main" &&
          !isIncognitoSessionKey(sessionKey) &&
          !listAgentIds(cfg).includes(parsed.agentId)
        ) {
          const retained = {
            agentId: parsed.agentId,
            key: `agent:${parsed.agentId}:${parsed.rest}`,
          };
          if (projection.capture(retained)) {
            query = retained;
          }
        }
        let target = projection.sharingTarget(query);
        const baseSessionKey = run && retainedCronRunBaseKey(query.key, query.agentId, run);
        if (!target && run && baseSessionKey) {
          const base = projection.sharingTarget({ agentId: query.agentId, key: baseSessionKey });
          if (holdsRetainedCronRun(base?.entry, run)) {
            target = base;
          }
        }
        const sharing = prepareProjectedSessionSharing({
          client,
          cfg,
          isMember: (candidate, id) =>
            projection.hasMembership(candidate.storePath, candidate.storeKey, id),
        });
        return Boolean(target && sharing.canReadTarget(target));
      };
      return Object.assign(visible, { allowUnbound: policy.allowUnbound });
    },
  };
}

function cronJobVisibilityTarget(job: CronJob | undefined, defaultAgentId?: string) {
  if (!job) {
    return undefined;
  }
  const sessionKey =
    job.owner?.sessionKey ??
    resolveCronSessionTargetSessionKey(job.sessionTarget) ??
    job.sessionKey;
  if (!sessionKey) {
    return undefined;
  }
  const agentId =
    resolveCronJobOwnerAgentId(job) ?? tryResolveCronJobEffectiveAgentId(job, defaultAgentId);
  return agentId ? { sessionKey, agentId } : undefined;
}

export function cronJobIsVisible(
  job: CronJob,
  visibility: CronSessionVisibility | undefined,
  defaultAgentId: string | undefined,
): boolean {
  if (!visibility) {
    return true;
  }
  const target = cronJobVisibilityTarget(job, defaultAgentId);
  // Legacy broad inventory includes ownerless jobs; their keyed runs still pass session ACLs.
  return target ? visibility(target.sessionKey, target.agentId) : visibility.allowUnbound;
}
