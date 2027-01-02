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
import {
  authorizeCurrentOperatorRoleScopes,
  resolveGatewayOperatorRoleActor,
} from "../operator-role-policy.js";
import { requireSessionRowProjection } from "../session-row-projection-access.js";
import { prepareProjectedSessionSharing } from "../session-sharing.js";
import { resolveSessionStoreIdentity } from "../session-store-key.js";
import { resolveCronJobOwnerAgentId } from "./cron-caller-scope.js";
import type { GatewayClient, GatewayRequestContext } from "./types.js";

type CronSessionVisibility = (
  sessionKey: string,
  agentId?: string,
  run?: Pick<CronRunLogEntry, "sessionId" | "jobId">,
) => boolean;

function resolveCronEntryFilter(
  client: GatewayClient | null,
  cfg: OpenClawConfig,
  preparedSharing?: Pick<
    ReturnType<typeof prepareProjectedSessionSharing>,
    "sessionCap" | "entryFilter"
  >,
) {
  const identity = client?.internal?.agentRuntimeIdentity;
  if (
    (identity && getCronManagementAuthority(identity)) ||
    client?.internal?.scheduledRequesterCeiling
  ) {
    return undefined;
  }
  const sharing =
    preparedSharing ?? prepareProjectedSessionSharing({ client, cfg, isMember: () => false });
  return sharing.sessionCap === "none" || sharing.sessionCap === "invited"
    ? sharing.entryFilter
    : undefined;
}

export function canReadSessionlessCronHistory(params: {
  client: GatewayClient | null;
  cfg: OpenClawConfig;
  sharing?: Pick<ReturnType<typeof prepareProjectedSessionSharing>, "sessionCap" | "entryFilter">;
}): boolean {
  const { client, cfg, sharing } = params;
  const operatorActor = resolveGatewayOperatorRoleActor(client);
  if (operatorActor?.kind === "operator" && authorizeCurrentOperatorRoleScopes(client, cfg)) {
    return false;
  }
  return !resolveCronEntryFilter(client, cfg, sharing);
}

export function createCronSessionVisibility(
  client: GatewayClient | null,
  context: Pick<GatewayRequestContext, "getRuntimeConfig" | "sessionRowProjectionOwner">,
) {
  function sessionQuery(sessionKey: string, agentId?: string) {
    const cfg = context.getRuntimeConfig();
    const parsed = parseAgentSessionKey(sessionKey);
    if (
      parsed?.agentId === "main" &&
      !isIncognitoSessionKey(sessionKey) &&
      !listAgentIds(cfg).includes(parsed.agentId)
    ) {
      const retained = { agentId: parsed.agentId, key: `agent:${parsed.agentId}:${parsed.rest}` };
      if (requireSessionRowProjection(context).capture(retained)) {
        return retained;
      }
    }
    const identity = resolveSessionStoreIdentity({ sessionKey, agentId, cfg });
    return { agentId: identity.agentId, key: identity.canonicalKey };
  }
  return {
    async prepare(options?: { sessionDetails?: boolean }): Promise<void> {
      const restricted = resolveCronEntryFilter(client, context.getRuntimeConfig());
      if (!restricted && !options?.sessionDetails) {
        return undefined;
      }
      const projection = requireSessionRowProjection(context);
      await projection.prepareSelection({ metadataOnly: true });
      if (restricted) {
        await projection.prepareMembership();
      }
    },
    sessionEntry(key: string, agentId?: string) {
      return requireSessionRowProjection(context).sharingTarget(sessionQuery(key, agentId))?.entry;
    },
    resolve(): CronSessionVisibility | undefined {
      if (!resolveCronEntryFilter(client, context.getRuntimeConfig())) {
        return undefined;
      }
      return (sessionKey, agentId, run) => {
        const cfg = context.getRuntimeConfig();
        const filter = resolveCronEntryFilter(client, cfg);
        if (!filter) {
          return true;
        }
        const projection = requireSessionRowProjection(context);
        const query = sessionQuery(sessionKey, agentId);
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
  return Boolean(target && visibility(target.sessionKey, target.agentId));
}
