import type { GatewayBrowserClient } from "../api/gateway.ts";
import type { CronJob, GatewaySessionRow, SessionsPatchResult } from "../api/types.ts";
import { gatewayPresentationScope } from "../app/gateway-presentation-scope.ts";
import { retryControlUiImport } from "../app/stale-chunk-reload.ts";
import { t } from "../i18n/index.ts";
import { registerSessionAutomationEnglish } from "../i18n/locales/en-session-automation.ts";
import { canManageCronJob } from "../lib/cron/human-owner.ts";
import { patchCronJobDefinition } from "../lib/cron/job-definition.ts";
import { showToast } from "../lib/toast.ts";
import {
  readSessionAutomations,
  type SessionAutomationScope,
  type SessionAutomationTarget,
} from "./session-automation-read.ts";

registerSessionAutomationEnglish();

function liveClient(
  scope: SessionAutomationScope,
  presentation: ReturnType<typeof gatewayPresentationScope>,
) {
  return gatewayPresentationScope(scope.gateway) === presentation
    ? scope.gateway.snapshot.client
    : null;
}

export async function pauseAutomation(
  client: GatewayBrowserClient,
  job: CronJob,
  current: () => boolean,
): Promise<boolean | undefined> {
  const within = (timeoutMs: number) => ({ background: true, timeoutMs }) as const;
  for (let attempt = 0; attempt < 2 && current(); attempt++) {
    const saved = await patchCronJobDefinition(client, job, { enabled: false }, within(10_000))
      .catch(() => client.request<CronJob>("cron.get", { id: job.id }, within(5_000)))
      .catch(() => null);
    if (!saved) {
      return undefined;
    }
    if (saved.id === job.id && !saved.enabled) {
      return true;
    }
    if (saved.configRevision !== job.configRevision) {
      return false;
    }
  }
  return current() ? false : undefined;
}

export async function reportArchivedAutomations(
  scope: SessionAutomationScope,
  targets: readonly SessionAutomationTarget[],
  result: SessionsPatchResult["automationPause"],
  presentation = gatewayPresentationScope(scope.gateway),
  chosen?: ReadonlySet<string>,
  chosenNames: readonly string[] = [],
): Promise<void> {
  const linked = targets.some((target) => target.hasAutomation);
  if (result?.status === "completed" || (!result && !linked)) {
    return;
  }
  const warn = (
    message: string,
    retry?: { ids?: ReadonlySet<string>; names: readonly string[] },
    actionLabel = t("sessionsView.automationsTryAgain"),
  ) => {
    const chat = targets.length === 1 ? targets[0]?.label : undefined;
    showToast({
      severity: "warning",
      message,
      description: chat,
      durationMs: null,
      dedupeKey: JSON.stringify([
        message,
        targets.map(({ key, sessionId }) => [key, sessionId]),
        [...(retry?.ids ?? [])],
      ]),
      ...(retry
        ? {
            actionLabel,
            actionTargets: [...retry.names, ...(chat ? [chat] : [])],
            onAction: () =>
              void reportArchivedAutomations(
                scope,
                targets,
                result,
                presentation,
                retry.ids,
                retry.names,
              ),
          }
        : {}),
    });
  };
  const describe = (group: readonly CronJob[]) => ({
    names: group.map((job) => `“${job.displayName ?? job.name}”`),
    ids: new Set(group.map(({ id }) => id)),
  });
  const client = liveClient(scope, presentation);
  const current = () => client !== null && liveClient(scope, presentation) === client;
  const read = async () => {
    if (!client) {
      return null;
    }
    const archived: SessionAutomationTarget[] = [];
    for (const { hasAutomation: _, ...target } of targets) {
      const { session } = await client.request<{ session: GatewaySessionRow | null }>(
        "sessions.describe",
        { key: target.key, agentId: target.agentId ?? scope.selectedAgentId },
      );
      if (session?.archived && session.sessionId === target.sessionId) {
        archived.push(target);
      }
    }
    return readSessionAutomations(
      { ...scope, client, signal: undefined },
      archived,
      current,
      "all",
    );
  };
  const jobs = await read().catch(() => null);
  const reviewed = (jobs ?? []).filter((job) => !chosen || chosen.has(job.id));
  const left: CronJob[] = [];
  const unknown: CronJob[] = [];
  for (const job of reviewed.filter(({ enabled }) => enabled)) {
    const paused = chosen && client ? await pauseAutomation(client, job, current) : false;
    if (paused === undefined) {
      unknown.push(job);
    } else if (!paused) {
      left.push(job);
    }
  }
  if (gatewayPresentationScope(scope.gateway) !== presentation) {
    return;
  }
  if (!jobs) {
    if (chosen || result?.reason !== "requires-admin") {
      warn(t("sessionsView.automationsUnchecked"), { ids: chosen, names: chosenNames });
    } else if (linked) {
      warn(t("sessionsView.archiveAutomationSkipped"));
    }
    return;
  }
  if (unknown.length) {
    const { names, ids } = describe(unknown);
    warn(t("sessionsView.automationsPauseUnknown", { names: names.join(", ") }), { ids, names });
  }
  for (const own of [false, true]) {
    const group = left.filter((job) => canManageCronJob(scope.gateway, job) === own);
    const { names, ids } = describe(group);
    if (names.length && own) {
      warn(
        t("sessionsView.automationsStillOn", { names: names.join(", ") }),
        { ids, names },
        t("sessionsView.automationsPause"),
      );
    } else if (names.length) {
      warn(t("sessionsView.automationsAdminOnly", { names: names.join(", ") }));
    }
  }
  if (chosen && reviewed.length && !left.length && !unknown.length) {
    showToast({ severity: "success", message: t("sessionsView.automationsPaused") });
  } else if (linked && !jobs.length && result?.reason === "requires-admin") {
    warn(t("sessionsView.archiveAutomationSkipped"));
  } else if (!chosen && !left.length && result?.reason === "update" && result.failures.disabled) {
    warn(t("sessionsView.automationsNotUpdated"));
  }
}

type RestoreTarget = SessionAutomationTarget & { label: string };
export function notifyConfirmedRestore(
  scope: SessionAutomationScope,
  session: RestoreTarget,
  result: SessionsPatchResult,
  current: () => boolean,
) {
  if (
    !current() ||
    !session.sessionId ||
    result.entry?.sessionId !== session.sessionId ||
    result.entry.archivedAt ||
    result.key !== session.key
  ) {
    return;
  }
  offerAutomationReview(scope, session, current);
}

export function offerAutomationReview(
  scope: SessionAutomationScope,
  session: RestoreTarget,
  current: () => boolean,
) {
  const isCurrent = () =>
    !scope.signal?.aborted && current() && scope.gateway.snapshot.client === scope.client;
  const review = () => {
    if (isCurrent()) {
      void retryControlUiImport(() => import("./session-automation-resume.runtime.tsx"))
        .then(({ reviewPausedAutomations }) => reviewPausedAutomations(scope, session, isCurrent))
        .catch(() => {
          if (isCurrent()) {
            showToast({
              severity: "warning",
              message: t("sessionsView.automationsUnchecked"),
              durationMs: null,
              actionLabel: t("sessionsView.automationsTryAgain"),
              onAction: review,
            });
          }
        });
    }
  };
  showToast({
    severity: "success",
    message: t("sessionsView.restoredReview", { session: session.label }),
    signal: scope.signal,
    actionLabel: t("sessionsView.restoredReviewAction"),
    onAction: review,
  });
}
