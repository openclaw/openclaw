import { For } from "solid-js";
import type { CronCompactJob, CronJob, CronJobsListResult } from "../api/types.ts";
import type { ApplicationGatewaySnapshot } from "../app/gateway.ts";
import { readGatewayOperatorAccess } from "../app/operator-access.ts";
import { t } from "../i18n/index.ts";
import { registerSessionOrganizationEnglish } from "../i18n/locales/en-session-organization.ts";
import { automationCardSchedule } from "../lib/cron/session-automation-schedule.ts";
import { recoveryPeriod } from "../lib/format-duration.ts";
import { canCallGatewayMethod } from "../lib/gateway-methods.ts";
import { resolveUiConversationIdentity } from "../lib/sessions/session-key.ts";
import { AutomationCard, AutomationCardClock } from "./automation-card.tsx";
import type { ConfirmDialogOptions } from "./confirm-dialog.ts";
import "./session-automation-confirm.css";

registerSessionOrganizationEnglish();

const LISTED_AUTOMATION_LIMIT = 10;

type SessionAutomationTarget = {
  key: string;
  agentId?: string;
  sessionId?: string;
  label?: string;
  hasAutomation?: boolean;
};

type BoundAutomationNotice = {
  message: string;
  jobs?: readonly CronCompactJob[];
  automationCount: number;
  showEffects?: boolean;
};

function hasBoundAutomation(sessions: readonly SessionAutomationTarget[]): boolean {
  return sessions.some((session) => session.hasAutomation === true);
}

type BoundAutomationRequest = {
  sessions: readonly SessionAutomationTarget[];
  gateway: { snapshot: ApplicationGatewaySnapshot };
  selectedAgentId?: string;
  signal?: AbortSignal;
};

export function confirmWithBoundAutomations<T>(
  request: BoundAutomationRequest,
  present: (notice: BoundAutomationNotice | null) => Promise<T>,
  confirmed: (result: T) => boolean,
): Promise<T> {
  if (!hasBoundAutomation(request.sessions)) {
    return present(null);
  }
  return readBoundAutomationNotice(request).then(async (notice) => {
    const logContext = { action: "archive" as const, automationCount: notice.automationCount };
    logBoundAutomationConfirm(logContext, "shown");
    const result = await present(notice);
    logBoundAutomationConfirm(logContext, confirmed(result) ? "confirmed" : "cancelled");
    return result;
  });
}

async function readBoundAutomationNotice(
  params: BoundAutomationRequest,
): Promise<BoundAutomationNotice> {
  const targets = params.sessions.filter((session) => session.hasAutomation === true);
  const { jobs, total, incomplete } = await listBoundAutomations(
    params.gateway.snapshot,
    targets,
    params,
  );
  const single = params.sessions.length === 1 ? params.sessions[0] : undefined;
  const mixed = incomplete || total > LISTED_AUTOMATION_LIMIT || jobs.some(endsOnArchive);
  const showEffects = readGatewayOperatorAccess(params.gateway.snapshot).canAdmin;
  const retention = jobs.find(endsOnArchive)?.retirementRetentionMs;
  const message = !showEffects
    ? t("sessionsView.archiveAdminOnly")
    : mixed
      ? retention
        ? t("sessionsView.automationArchiveRetention", { period: recoveryPeriod(retention) })
        : t("sessionsView.automationArchiveEffects")
      : t(
          single
            ? "sessionsView.automationPauseArchiveOne"
            : "sessionsView.automationPauseArchiveOther",
          { session: single?.label ?? single?.key ?? "", count: String(targets.length) },
        );
  if (jobs.length === 0) {
    return {
      message: message + "\n\n" + t("sessionsView.automationPauseUnlisted"),
      automationCount: targets.length,
    };
  }
  return {
    message: incomplete
      ? message + "\n\n" + t("sessionsView.automationArchiveIncomplete")
      : message,
    jobs: jobs.slice(0, LISTED_AUTOMATION_LIMIT),
    showEffects: showEffects && mixed,
    automationCount: total,
  };
}

function endsOnArchive(job: CronCompactJob) {
  return job.lifetime === "temporary" && job.sessionRelation === "source";
}

async function listBoundAutomations(
  snapshot: ApplicationGatewaySnapshot,
  targets: readonly SessionAutomationTarget[],
  params: { selectedAgentId?: string; signal?: AbortSignal },
): Promise<{ jobs: CronCompactJob[]; total: number; incomplete: boolean }> {
  const client = snapshot.client;
  if (
    !client ||
    !canCallGatewayMethod(snapshot, "cron.list", "operator.read", { requireAdvertisement: false })
  ) {
    return { jobs: [], total: 0, incomplete: true };
  }
  const pages = await Promise.all(
    targets.map(async (target) => {
      const identity = resolveUiConversationIdentity(
        snapshot,
        target.key,
        target.agentId ?? params.selectedAgentId,
      );
      try {
        return await client.request<CronJobsListResult<CronCompactJob>>(
          "cron.list",
          {
            sessionKey: identity.sessionKey,
            ...(target.sessionId ? { sessionId: target.sessionId } : {}),
            ...(identity.agentId ? { sessionAgentId: identity.agentId } : {}),
            archiveEffects: true,
            includeDisabled: true,
            compact: true,
            includeDeliveryPreviews: false,
            sortBy: "name",
            limit: LISTED_AUTOMATION_LIMIT,
          },
          { signal: params.signal },
        );
      } catch {
        return null;
      }
    }),
  );
  const jobs = new Map<string, CronCompactJob>();
  let unlisted = 0;
  for (const page of pages) {
    const listed = Array.isArray(page?.jobs) ? page.jobs : [];
    for (const job of listed) {
      if (jobs.get(job.id)?.sessionRelation !== "source") {
        jobs.set(job.id, job);
      }
    }
    unlisted += Math.max(0, (page?.total ?? 0) - listed.length);
  }
  return {
    jobs: [...jobs.values()],
    total: jobs.size + unlisted,
    incomplete: pages.some((page) => !page),
  };
}

export function withBoundAutomationNotice<T extends ConfirmDialogOptions>(
  options: T,
  notice: BoundAutomationNotice,
): T {
  const jobs = notice.jobs;
  return {
    ...options,
    skipPreference: undefined,
    message: options.message ? options.message + "\n\n" + notice.message : notice.message,
    ...(jobs
      ? {
          details: () => (
            <BoundAutomationCards
              archive={notice.showEffects === true}
              jobs={jobs}
              total={notice.automationCount}
            />
          ),
        }
      : {}),
    confirmLabel: t("sessionsView.archiveAnyway"),
  };
}

export function deleteAutomationDetails(jobs: readonly CronJob[], retentionMs?: number) {
  const stopping: string[] = [];
  const pausing: string[] = [];
  const paused: string[] = [];
  const unchanged: string[] = [];
  let mayRun = false;
  for (const job of jobs) {
    const name = job.displayName ?? job.name;
    if (job.sessionRelation !== "source") {
      unchanged.push(
        t(
          job.sessionRelation === "target"
            ? "sessionsView.deleteAutomationTarget"
            : "sessionsView.deleteAutomationUnknown",
          { name },
        ),
      );
      mayRun ||= job.enabled;
    } else if (job.state?.retiredAtMs !== undefined) {
      unchanged.push(t("sessionsView.deleteAutomationRetired", { name }));
    } else if (job.lifetime === "temporary") {
      stopping.push(name);
    } else if (job.enabled) {
      pausing.push(name);
    } else {
      paused.push(name);
    }
  }
  const groups = [
    {
      names: stopping,
      title: t("sessionsView.deleteAutomationRetire", { count: String(stopping.length) }),
      note: retentionMs
        ? t("sessionsView.deleteAutomationRetention", { period: recoveryPeriod(retentionMs) })
        : undefined,
    },
    {
      names: pausing,
      title: t("sessionsView.deleteAutomationPause", { count: String(pausing.length) }),
      note: t("sessionsView.deleteAutomationKeepPaused"),
    },
    {
      names: paused,
      title: t("sessionsView.deleteAutomationKeep", { count: String(paused.length) }),
    },
    {
      names: unchanged,
      title: t("sessionsView.deleteAutomationUnchanged", { count: String(unchanged.length) }),
      note: mayRun ? t("sessionsView.deleteAutomationRunning") : undefined,
    },
  ] as const;
  return () => (
    <div
      class="stack"
      style={{ "overflow-wrap": "anywhere", "font-size": "var(--control-ui-text-sm)" }}
    >
      <For each={groups.filter((group) => group.names.length > 0)}>
        {(group) => (
          <section>
            <strong>{group.title}</strong>
            <ul class="bound-automation-cards__list" role="list">
              <For each={group.names}>{(name) => <li>{name}</li>}</For>
            </ul>
            {"note" in group && group.note ? <div class="muted">{group.note}</div> : undefined}
          </section>
        )}
      </For>
      <div class="muted">{t("sessionsView.deleteAutomationCopies")}</div>
    </div>
  );
}

function BoundAutomationCards(props: {
  archive: boolean;
  jobs: readonly CronCompactJob[];
  total: number;
}) {
  return (
    <AutomationCard>
      <ul class="bound-automation-cards__list" role="list">
        <For each={props.jobs}>
          {(job) => (
            <li class="bound-automation-cards__row">
              <AutomationCardClock tile />
              <div class="automation-card__copy">
                <strong>{job.displayName ?? job.name}</strong>
                {props.archive ? (
                  <small>
                    {t(
                      endsOnArchive(job)
                        ? "sessionsView.automationEnds"
                        : "sessionsView.automationPauses",
                    )}
                  </small>
                ) : undefined}
                {job.schedule ? <small>{automationCardSchedule(job.schedule)}</small> : undefined}
              </div>
            </li>
          )}
        </For>
      </ul>
      {props.total > props.jobs.length ? (
        <p class="bound-automation-cards__more">
          {t("sessionsView.automationPauseMore", {
            count: String(props.total - props.jobs.length),
          })}
        </p>
      ) : undefined}
    </AutomationCard>
  );
}

export function logBoundAutomationConfirm(
  notice: { action: "archive" | "delete"; automationCount: number },
  outcome: "shown" | "confirmed" | "cancelled",
) {
  console.info("[session-automation-confirm] " + notice.action + " " + outcome, {
    automations: notice.automationCount,
  });
}
