import type { CronJob, CronJobsListResult } from "../api/types.ts";
import { resolveUiConversationIdentity } from "../lib/sessions/session-key.ts";
import type { SidebarSessionMutationScope } from "./app-sidebar-session-types.ts";

export type SessionAutomationScope = Pick<
  SidebarSessionMutationScope,
  "gateway" | "client" | "signal" | "context"
> & {
  selectedAgentId?: string;
};
export type SessionAutomationTarget = {
  key: string;
  sessionId?: string;
  agentId?: string;
  hasAutomation?: boolean;
  label?: string;
};

export async function readSessionAutomations(
  scope: SessionAutomationScope,
  targets: readonly SessionAutomationTarget[],
  current: () => boolean,
  enabled: "all" | "disabled",
) {
  const jobs = new Map<string, CronJob>();
  for (const target of targets) {
    const identity = resolveUiConversationIdentity(
      scope.gateway.snapshot,
      target.key,
      target.agentId ?? scope.selectedAgentId,
    );
    let offset = 0;
    let revision: string | undefined;
    for (;;) {
      if (!current()) {
        return null;
      }
      const page = await scope.client.request<CronJobsListResult>(
        "cron.list",
        {
          sessionKey: identity.sessionKey,
          sessionAgentId: identity.agentId,
          sessionId: target.sessionId,
          enabled,
          includeDisabled: true,
          includeDeliveryPreviews: false,
          sortBy: "name",
          limit: 200,
          offset,
        },
        { signal: scope.signal },
      );
      if (!Array.isArray(page?.jobs) || (offset && revision !== page.snapshotRevision)) {
        return null;
      }
      revision = page.snapshotRevision;
      for (const job of page.jobs) {
        const previous = jobs.get(job.id);
        if (previous && previous.configRevision !== job.configRevision) {
          return null;
        }
        if (
          !previous ||
          job.sessionRelation === "source" ||
          (previous.sessionRelation === "target" && job.sessionRelation !== "target")
        ) {
          jobs.set(job.id, job);
        }
      }
      offset += page.jobs.length;
      if (!page.hasMore) {
        if (offset !== page.total || (enabled === "all" && target.hasAutomation && !offset)) {
          return null;
        }
        break;
      }
      if (!page.jobs.length || page.nextOffset !== offset || !revision) {
        return null;
      }
    }
  }
  return [...jobs.values()];
}
