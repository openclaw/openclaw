import { getRuntimeConfig } from "../config/io.js";
import { resolveCronJobSessionBindings } from "../cron/job-session-bindings.js";
import type { CronJob } from "../cron/types.js";
import type { getChildLogger } from "../logging.js";
import { runOutsideAsyncWorkScope } from "../shared/async-work-scope.js";
import type { GatewayBroadcastFn } from "./server-broadcast-types.js";
import type { GatewayCronServiceContract } from "./server-cron-contract.js";
import type { GatewayRequestContext } from "./server-methods/types.js";
import { invalidateSessionAutomationIndex } from "./session-automation-index.js";
import { withPreparedEventRow } from "./session-event-prepared-row.js";
import { prepareSessionEventProjection } from "./session-event-projection.js";
import type { SessionRowReadView } from "./session-row-prepared-read.js";
import { getSessionRowProjection } from "./session-row-projection-access.js";
import type { SessionRowProjection } from "./session-row-projection.js";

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
      const publish = (
        read?: SessionRowReadView,
        ancestors?: ReturnType<SessionRowProjection["ancestorRows"]>,
      ) =>
        params.broadcast(
          "sessions.changed",
          { sessionKey, agentId, reason: "cron-binding", ts: Date.now() },
          {
            dropIfSlow: true,
            ...(read && projection
              ? {
                  prepareSessionProjection: prepareSessionEventProjection(projection, read, {
                    ancestors,
                    reuseEnvelope: true,
                  }),
                }
              : {}),
          },
        );
      if (projection) {
        void runOutsideAsyncWorkScope(() =>
          withPreparedEventRow(projection, { key: sessionKey, agentId }, (read, ancestors) => {
            if (
              params.resolveGatewayContext?.() === context &&
              getSessionRowProjection(context) === projection
            ) {
              publish(read, ancestors);
            }
          }),
        ).catch((error: unknown) =>
          params.logger.warn({ error }, "Cron session publication failed"),
        );
      } else {
        publish();
      }
    }
  };
}
