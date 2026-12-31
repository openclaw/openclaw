import type { SessionsPatchResult } from "../../../packages/gateway-protocol/src/index.js";
import { isSameSessionOccurrence } from "../../config/sessions/session-archive-undo.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  disableCronJobsBoundToSessions,
  type CronSessionLifecycleTarget,
} from "../../cron/job-session-bindings.js";
import { prepareSessionMutationFacts } from "../session-sharing-preparation.js";
import { sessionLog } from "./sessions-shared.js";
import type { GatewayRequestContext, SessionMutationAuthorization } from "./types.js";

export type AutomationLifecycleTarget = CronSessionLifecycleTarget & {
  archivedAt?: number;
  assertCurrent: () => void;
  storePath: string;
};

export async function reconcileSessionAutomations(params: {
  action: "archive" | "delete";
  cfg: OpenClawConfig;
  context: GatewayRequestContext;
  callerCanManageCron: boolean;
  readSessionSharing?: SessionMutationAuthorization["readTargetSharing"];
  sessions: ReadonlyMap<string, AutomationLifecycleTarget>;
}): Promise<SessionsPatchResult["automationPause"]> {
  if (!params.sessions.size) {
    return undefined;
  }
  if (!params.callerCanManageCron) {
    return { status: "skipped", reason: "requires-admin" };
  }
  const releases: Array<() => void> = [];
  try {
    const guards = new Map<string, () => void>();
    const prepareGuard = async (sessionKey: string) => {
      const cached = guards.get(sessionKey);
      if (cached) {
        return cached;
      }
      const target = params.sessions.get(sessionKey)!;
      const address = { sessionKey, agentId: target.agentId };
      const admitted = params.readSessionSharing;
      const fallback = admitted
        ? undefined
        : await prepareSessionMutationFacts({ cfg: params.cfg, ...address, allowMissing: true });
      if (fallback) {
        releases.push(fallback.release);
      }
      const guard = () => {
        target.assertCurrent();
        const current = admitted
          ? admitted(address).target
          : fallback?.readCurrent(params.context.getRuntimeConfig()).target;
        const storage = current ?? fallback?.storageTarget;
        if (
          !storage ||
          storage.canonicalKey !== sessionKey ||
          storage.agentId !== target.agentId ||
          storage.storePath !== target.storePath ||
          (params.action === "delete"
            ? current !== null
            : !current ||
              !isSameSessionOccurrence(target, current.entry) ||
              target.archivedAt === undefined ||
              current.entry.archivedAt !== target.archivedAt)
        ) {
          throw new Error("Session changed during automation cleanup");
        }
      };
      guards.set(sessionKey, guard);
      return guard;
    };
    const { paused, retired, skipped, failures } = await disableCronJobsBoundToSessions({
      cron: params.context.cron,
      cfg: params.cfg,
      action: params.action,
      sessions: params.sessions,
      prepareGuard,
    });
    const counts = { paused, ...(retired ? { retired } : {}) };
    if (failures) {
      sessionLog.warn(
        `Session ${params.action}: failed to update ${failures.enabled + failures.disabled + failures.unknown} automation(s)`,
      );
      return { status: "failed", reason: "update", ...counts, skipped, failures };
    }
    return skipped
      ? { status: "skipped", reason: "changed", ...counts, skipped }
      : { status: "completed", ...counts };
  } catch {
    sessionLog.warn(`Session ${params.action}: failed to prepare automation cleanup`);
    return { status: "failed", reason: "list" };
  } finally {
    for (const release of releases) {
      release();
    }
  }
}
