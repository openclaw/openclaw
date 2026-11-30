import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { CronJob, ModelAuthStatusResult } from "../api/types.ts";
import { t } from "../i18n/index.ts";
import { registerSidebarAttentionEnglish } from "../i18n/locales/en-sidebar-attention.ts";
import { isCronJobActiveFailure, isCronJobRunning } from "../lib/cron-status.ts";
import { formatUiExternalText } from "../lib/format-error.ts";
import { clampText, formatTimeAgo } from "../lib/format.ts";
import {
  hasRoutineOAuthExpiry,
  isMonitoredAuthProvider,
  listEffectiveModelAuthProviders,
} from "../lib/model-auth.ts";
import type { SidebarAttentionItem } from "./sidebar-attention-entries.ts";

registerSidebarAttentionEnglish();

const CRON_OVERDUE_GRACE_MS = 300_000;
const ALERT_QUESTION_MAX_LENGTH = 1_000;

export type CronAttentionJob = Pick<
  CronJob,
  "id" | "name" | "agentId" | "enabled" | "updatedAtMs"
> & {
  state: Pick<
    CronJob["state"],
    | "lastRunStatus"
    | "lastStatus"
    | "lastRunAtMs"
    | "nextRunAtMs"
    | "runningAtMs"
    | "autoDisabled"
    | "lastMeaningfulResult"
  >;
};

export function cronOverdueAt(job: CronAttentionJob, schedulerEnabled: boolean | null): number {
  return schedulerEnabled !== false &&
    job.enabled &&
    !isCronJobRunning(job) &&
    job.state?.nextRunAtMs != null
    ? job.state.nextRunAtMs + CRON_OVERDUE_GRACE_MS
    : Infinity;
}

export function buildSidebarAttentionEntries(params: {
  cronJobs: readonly CronAttentionJob[];
  cronSchedulerEnabled: boolean | null;
  cronOwnerByJobId?: ReadonlyMap<string, string>;
  modelAuthStatus: ModelAuthStatusResult | null;
  modelAuthAgentId?: string | null;
  now: number;
}): SidebarAttentionItem[] {
  const entries: SidebarAttentionItem[] = [];
  const attentionEntry = (
    item: Omit<SidebarAttentionItem, "category" | "dismissal" | "requiresAction" | "type">,
    category: SidebarAttentionItem["category"],
  ): SidebarAttentionItem => ({
    ...item,
    type: "attention",
    category,
    dismissal: { kind: item.kind, signature: item.signature },
    requiresAction: true,
  });

  const monitored = listEffectiveModelAuthProviders(params.modelAuthStatus?.providers ?? []).filter(
    isMonitoredAuthProvider,
  );
  const expired = monitored.filter(
    (provider) =>
      provider.status === "missing" ||
      (provider.status === "expired" && !hasRoutineOAuthExpiry("expired", provider.profiles)),
  );
  for (const provider of expired) {
    // Auth is agent-scoped; one agent's dismissal must not hide another's warning.
    const signature = params.modelAuthAgentId
      ? `agent:${params.modelAuthAgentId}\n${provider.provider}`
      : provider.provider;
    const fact = `${provider.displayName}: ${provider.status}`;
    const profiles = provider.profiles.filter((profile) => profile.reasonCode !== "setup_inactive");
    const failed = profiles.find(
      (candidate) => candidate.status === "expired" || candidate.status === "missing",
    );
    // Inventory includes excluded credentials; mixed types cannot identify the failing auth method.
    const profile =
      failed && profiles.every((candidate) => candidate.type === failed.type) ? failed : undefined;
    const scope = profile?.profileId ?? params.modelAuthAgentId?.trim();
    const status = t(
      profile?.type === "oauth"
        ? "attention.signInRequired"
        : profile?.type === "api_key"
          ? "attention.apiKeyRequired"
          : "attention.authExpired",
    );
    // Status snapshots refresh, so a known expiry keeps the row's arrival stable.
    const expiredAt = provider.expiry?.at;
    const arrivedAtMs =
      expiredAt !== undefined && expiredAt <= params.now
        ? expiredAt
        : (params.modelAuthStatus?.ts ?? params.now);
    const time = formatTimeAgo(Math.max(0, params.now - arrivedAtMs), { suffix: false });
    const detail = scope
      ? t("attention.modelAuthExpiredWithScope", { scope, status, time })
      : t("attention.modelAuthExpiredState", { status, time });
    const alertTitle = t("attention.modelAuthExpired", { providers: provider.displayName });
    entries.push(
      attentionEntry(
        {
          kind: "modelAuthExpired",
          severity: "error",
          icon: "plug",
          label: provider.displayName,
          detail,
          meta: {
            ...(scope ? { context: scope } : {}),
            status,
          },
          arrivedAtMs,
          inlineAction: {
            label: t(
              profile?.type === "oauth"
                ? "attention.signIn"
                : profile?.type === "api_key"
                  ? "attention.updateApiKey"
                  : "attention.reconnect",
            ),
            routeId: "model-providers",
          },
          signature,
          action: {
            kind: "askCustodian",
            alert: {
              id: `modelAuthExpired:${signature}`,
              title: alertTitle,
              facts: [fact],
              question: clampText(
                t("attention.alerts.modelAuthExpiredQuestion", { facts: fact }),
                ALERT_QUESTION_MAX_LENGTH,
              ),
              action: {
                label: t("routeTitles.modelProviders"),
                target: { kind: "navigate", routeId: "model-providers" },
              },
            },
          },
        },
        "system",
      ),
    );
  }
  for (const kind of ["cronFailed", "cronOverdue"] as const) {
    const failed = kind === "cronFailed";
    const blocker = (job: CronAttentionJob) => {
      const result = job.state.lastMeaningfulResult;
      return failed &&
        job.enabled &&
        !isCronJobActiveFailure(job) &&
        (result?.outcome === "blocked" || result?.outcome === "needs_attention")
        ? result
        : undefined;
    };
    const timestamp = (job: CronAttentionJob) =>
      (failed ? (blocker(job)?.atMs ?? job.state.lastRunAtMs) : job.state.nextRunAtMs) ??
      job.updatedAtMs;
    const jobs = params.cronJobs
      .filter((job) =>
        failed
          ? isCronJobActiveFailure(job) || blocker(job) !== undefined
          : params.now > cronOverdueAt(job, params.cronSchedulerEnabled),
      )
      .toSorted((left, right) => timestamp(right) - timestamp(left));
    for (const job of jobs) {
      const time = formatTimeAgo(Math.max(0, params.now - timestamp(job)));
      const context = params.cronOwnerByJobId?.get(job.id);
      const meaningfulBlocker = blocker(job);
      entries.push(
        attentionEntry(
          {
            kind,
            severity: failed && !meaningfulBlocker ? "error" : "warning",
            icon: "clock",
            label: job.name?.trim() || job.id,
            detail: meaningfulBlocker
              ? formatUiExternalText(meaningfulBlocker.summary)
              : t(failed ? "attention.automationFailed" : "attention.automationOverdue", { time }),
            meta: {
              ...(context ? { context } : {}),
              status: meaningfulBlocker
                ? t("chat.sessionDetails.automationAttention")
                : t(failed ? "attention.failed" : "attention.overdue"),
            },
            arrivedAtMs: timestamp(job),
            action: { kind: "navigate", routeId: "cron" },
            // A later overdue episode must resurface after its planned run changes.
            signature: meaningfulBlocker
              ? `${job.id}@${meaningfulBlocker.atMs}`
              : failed
                ? job.id
                : `${job.id}@${job.state.nextRunAtMs}`,
          },
          "automations",
        ),
      );
    }
  }

  return entries;
}

export function isCronAttentionJob(job: unknown): job is CronAttentionJob {
  if (
    !isRecord(job) ||
    typeof job.id !== "string" ||
    !job.id ||
    typeof job.name !== "string" ||
    typeof job.enabled !== "boolean" ||
    typeof job.updatedAtMs !== "number" ||
    (job.agentId !== undefined && typeof job.agentId !== "string") ||
    !isRecord(job.state)
  ) {
    return false;
  }
  const state = job.state;
  const disabled = state.autoDisabled;
  const result = state.lastMeaningfulResult;
  return (
    [job.updatedAtMs, state.nextRunAtMs, state.lastRunAtMs, state.runningAtMs].every(
      (value) =>
        value === undefined || (typeof value === "number" && Number.isFinite(value) && value >= 0),
    ) &&
    [state.lastRunStatus, state.lastStatus].every(
      (value) => value === undefined || value === "ok" || value === "error" || value === "skipped",
    ) &&
    (result === undefined ||
      (isRecord(result) &&
        (result.outcome === "progress" ||
          result.outcome === "done" ||
          result.outcome === "blocked" ||
          result.outcome === "needs_attention") &&
        typeof result.summary === "string" &&
        typeof result.atMs === "number" &&
        Number.isFinite(result.atMs))) &&
    (disabled === undefined ||
      (isRecord(disabled) &&
        (disabled.reason === "consecutive-failures" || disabled.reason === "schedule-errors") &&
        typeof disabled.atMs === "number" &&
        Number.isFinite(disabled.atMs) &&
        disabled.atMs >= 0 &&
        typeof disabled.consecutiveErrors === "number" &&
        Number.isSafeInteger(disabled.consecutiveErrors) &&
        disabled.consecutiveErrors > 0))
  );
}
