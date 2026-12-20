import { isDeepStrictEqual } from "node:util";
import { tryResolveAmbientOwnerAgentId } from "../agents/agent-scope-config.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { normalizeAccountId } from "../routing/account-id.js";
import { resolveFailureAlert } from "./service/failure-alerts.js";
import type { CronStoredJob } from "./types.js";

export function createCronDeliveryTargetGuard(cfg: OpenClawConfig, accountIds: readonly string[]) {
  const state = {
    deps: { cronConfig: cfg.cron, defaultAgentId: tryResolveAmbientOwnerAgentId(cfg) },
  };
  const supports = (id?: string) => !id || accountIds.includes(normalizeAccountId(id));
  return (
    job: CronStoredJob,
    to: string,
    matchesThread: (threadId?: string | number) => boolean,
  ) => {
    const { delivery } = job;
    if (
      delivery?.mode !== "announce" ||
      !supports(delivery.accountId) ||
      !matchesThread(delivery.threadId)
    ) {
      return false;
    }
    const before = resolveFailureAlert(state, job);
    const after = resolveFailureAlert(state, { ...job, delivery: { ...delivery, to } });
    if (isDeepStrictEqual(before, after)) {
      return true;
    }
    return (
      before?.mode === "announce" &&
      before.channel === delivery.channel &&
      before.to === delivery.to?.trim() &&
      supports(before.accountId) &&
      matchesThread(before.threadId) &&
      isDeepStrictEqual({ ...before, to }, after)
    );
  };
}
