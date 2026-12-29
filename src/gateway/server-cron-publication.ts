import { getRuntimeConfig } from "../config/io.js";
import { resolveCronJobSessionBindings } from "../cron/job-session-bindings.js";
import type { CronJob, CronStoredJob } from "../cron/types.js";
import type { getChildLogger } from "../logging.js";
import { normalizeAgentId, parseAgentSessionKey } from "../routing/session-key.js";
import { onSessionIdentityMutation } from "../sessions/session-lifecycle-events.js";
import type { GatewayBroadcastFn } from "./server-broadcast-types.js";
import type { GatewayCronServiceContract } from "./server-cron-contract.js";
import { cronJobVisibilityTarget } from "./server-methods/cron-visibility.js";
import type { GatewayRequestContext } from "./server-methods/types.js";
import { invalidateSessionAutomationIndex } from "./session-automation-index.js";
import { getSessionRowProjection } from "./session-row-projection-access.js";
import { resolveSessionStoreIdentity } from "./session-store-key.js";

export function publishCronVisibilityTargetChanges(params: {
  broadcast: GatewayBroadcastFn;
  getJobs: () => readonly CronStoredJob[] | undefined;
  getDefaultAgentId: () => string | undefined;
}): () => void {
  return onSessionIdentityMutation((mutation) => {
    const keys = new Set([
      ...mutation.previous.sessionKeys,
      ...(mutation.kind === "delete" ? [] : mutation.current.sessionKeys),
    ]);
    if (keys.size === 0) {
      return;
    }
    const mutationAgentId = normalizeAgentId(mutation.agentId);
    const changed = (agentId: string, key: string) =>
      normalizeAgentId(agentId) === mutationAgentId && keys.has(key);
    const cfg = getRuntimeConfig();
    const defaultAgentId = params.getDefaultAgentId();
    const affected = params.getJobs()?.some((job) => {
      const target = cronJobVisibilityTarget(job, defaultAgentId);
      if (!target) {
        return false;
      }
      const parsed = parseAgentSessionKey(target.sessionKey);
      if (parsed?.agentId === "main" && changed("main", `agent:main:${parsed.rest}`)) {
        return true;
      }
      try {
        const identity = resolveSessionStoreIdentity({
          cfg,
          agentId: target.agentId,
          sessionKey: target.sessionKey,
        });
        return changed(identity.agentId, identity.canonicalKey);
      } catch {
        return true;
      }
    });
    if (affected) {
      params.broadcast("cron.inventory.changed", undefined, { dropIfSlow: true });
    }
  });
}

export function createGatewayCronPublisher(params: {
  broadcast: GatewayBroadcastFn;
  getCron: () => Pick<GatewayCronServiceContract, "getDefaultAgentId">;
  resolveGatewayContext?: () => GatewayRequestContext | undefined;
  logger: Pick<ReturnType<typeof getChildLogger>, "warn">;
}) {
  return (previous: CronJob | undefined, next: CronJob | undefined) => {
    invalidateSessionAutomationIndex();
    params.broadcast("cron.inventory.changed", undefined, { dropIfSlow: true });
    const cron = params.getCron();
    const bindings = new Map<string, { sessionKey: string; agentId: string }>();
    for (const job of [previous, next]) {
      if (job) {
        for (const [key, agentId] of resolveCronJobSessionBindings(job, {
          cfg: getRuntimeConfig(),
          defaultAgentId: cron.getDefaultAgentId(),
        })) {
          bindings.set(`${agentId}\0${key}`, { sessionKey: key, agentId });
        }
      }
    }
    for (const { sessionKey, agentId } of bindings.values()) {
      const context = params.resolveGatewayContext?.();
      const projection = getSessionRowProjection(context);
      const publish = () =>
        params.broadcast(
          "sessions.changed",
          { sessionKey, agentId, reason: "cron-binding", ts: Date.now() },
          { dropIfSlow: true },
        );
      if (projection) {
        void (async () => {
          do {
            await projection.ensureMaterialized();
          } while (projection.needsMaterialization);
          if (params.resolveGatewayContext?.() === context) {
            publish();
          }
        })().catch((error: unknown) =>
          params.logger.warn({ error }, "Cron session publication failed"),
        );
      } else {
        publish();
      }
    }
  };
}
