import { getActiveCronJobCount } from "../cron/active-jobs.js";
import { getSuspensionVisibleCronTaskRunCount } from "../cron/service/active-run-cancellation.js";
import type { GatewayActiveWorkInspectors } from "../infra/gateway-active-work.js";
import { redactSensitiveText } from "../logging/redact.js";
import {
  forEachRpcSource,
  getRpcSourceIdentity,
  isRpcSourceQueued,
  type RpcSourceRef,
} from "../sessions/session-controller.rpc-sources.js";
import type { GatewayRequestContext } from "./server-methods/shared-types.js";
import { captureGatewayScopeMatcher } from "./session-runtime-scope.js";

const isActiveChatRun = (entry: RpcSourceRef) =>
  !entry.input.abortSignal.aborted &&
  !entry.input.retirementRequested &&
  entry.input.phase !== "consumed" &&
  !isRpcSourceQueued(entry);

const hasTerminalPersistence = (entry: RpcSourceRef) =>
  entry.adapter.controlUiVisible !== false &&
  entry.adapter.projectSessionTerminalPersisted !== true &&
  (entry.adapter.projectSessionTerminalPending === true ||
    entry.adapter.projectSessionTerminalPersistence !== undefined);

export function createGatewayServerActiveWorkInspectors(
  context: Pick<GatewayRequestContext, "terminalSessions" | "resolveGatewayContext"> & {
    cron: Pick<GatewayRequestContext["cron"], "getSuspensionBlockerCount">;
  },
): Partial<GatewayActiveWorkInspectors> {
  const matchesGateway = captureGatewayScopeMatcher(context.resolveGatewayContext);
  const visitMatching = (
    matches: (entry: RpcSourceRef) => boolean,
    visit: (entry: RpcSourceRef, runId: string) => void,
  ) => {
    forEachRpcSource((entry, runId) => {
      if (matches(entry) && matchesGateway(entry.input)) {
        visit(entry, runId);
      }
    });
  };
  const count = (matches: (entry: RpcSourceRef) => boolean) => {
    let total = 0;
    visitMatching(matches, () => total++);
    return total;
  };
  const holders = (matches: (entry: RpcSourceRef) => boolean) => {
    const names: string[] = [];
    visitMatching(matches, (entry, runId) => {
      names.push(`run=${runId} session=${getRpcSourceIdentity(entry).sessionKey}`);
    });
    return names;
  };
  return {
    getCronRuns: () =>
      Math.max(getActiveCronJobCount(), getSuspensionVisibleCronTaskRunCount()) +
      (context.cron.getSuspensionBlockerCount?.() ?? 0),
    getChatRuns: () => count(isActiveChatRun),
    getChatRunHolders: () => holders(isActiveChatRun),
    getQueuedTurns: () => count(isRpcSourceQueued),
    getTerminalPersistence: () => count(hasTerminalPersistence),
    getTerminalPersistenceHolders: () => holders(hasTerminalPersistence),
    getTerminalPersistenceDiagnostics: () => {
      const now = Date.now();
      let oldestAgeMs: number | null = 0;
      const runIds: string[] = [];
      visitMatching(hasTerminalPersistence, (entry, runId) => {
        if (runIds.length < 8) {
          runIds.push(
            redactSensitiveText(runId, { mode: "tools" })
              .replace(/\p{Cc}/gu, " ")
              .slice(0, 256),
          );
        }
        const observedAt = entry.adapter.projectSessionTerminalObservedAt;
        if (observedAt === undefined) {
          oldestAgeMs = null;
        } else if (oldestAgeMs !== null) {
          oldestAgeMs = Math.max(oldestAgeMs, now - observedAt);
        }
      });
      return { oldestAgeMs, runIds };
    },
    getTerminalSessions: () => context.terminalSessions?.size ?? 0,
  };
}
