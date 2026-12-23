import { asNullableRecord as asConfigRecord } from "@openclaw/normalization-core/record-coerce";
import {
  action,
  createMemo,
  createOptimistic,
  createSignal,
  Errored,
  For,
  isPending,
  latest,
  Loading,
  Show,
} from "solid-js";
import { isAcknowledgedAbandonedUpdateRun } from "../../../../src/infra/update-run-record.ts";
import { isReleaseUpdateRun } from "../../../../src/infra/update-run-timing.ts";
import {
  classifyUpdateOutcome,
  isReportableUpdateRun,
} from "../../../../src/shared/update-outcome-classification.ts";
import type { UpdateFailureReportNotice } from "../../app/overlays-types.ts";
import { historicalUpdateHeadline } from "../../app/update-guidance.ts";
import { formatUpdateRunDuration } from "../../app/update-run-projection.ts";
import { describeUpdateFailure } from "../../app/update-run-report.ts";
import {
  formatUpdateCampaignLabel,
  getUpdateGitComparison,
  getUpdateGitRevisions,
  isUpdateActionable,
} from "../../app/update-schedule-projection.ts";
import { Icon } from "../../components/solid/icon.tsx";
import { InlineAlert } from "../../components/solid/inline-alert.tsx";
import {
  RetryAction,
  SettingsPage,
  SettingsRow,
  SettingsSegmented,
  SettingsToggleRow,
} from "../../components/solid/settings-ui.tsx";
import { registerSettingsEnglish } from "../../i18n/locales/en-settings.ts";
import { registerUpdateActionsEnglish } from "../../i18n/locales/en-update-actions.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { formatTimeAgo } from "../../lib/format.ts";
import { getLocale, registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { SandboxWorkspacePreparationStatus } from "./sandbox-workspace-preparation.tsx";
import { DeviceUpdates } from "./updates-device.tsx";
import { UpdatesSchedule } from "./updates-schedule.tsx";
import {
  createUpdateHistory,
  DebugReport,
  UpdateWarnings,
  formatUpdateTime,
  PastUpdates,
  typicalUpdate,
  UpdateEvent,
  UpdateFailureDetails,
  UpdateSteps,
  updateTarget,
} from "./updates-timeline.tsx";
import {
  UPDATES_CHANNELS,
  type UpdatesChannel,
  type UpdatesCommandPresentation,
  type UpdatesViewProps,
} from "./updates-types.ts";

registerEnglishCatalog(registerUpdateActionsEnglish);
registerEnglishCatalog(registerSettingsEnglish);

const EARLIER_VERSION_DOCS = "https://docs.openclaw.ai/cli/update/repair-and-recovery";

function useCommand<T>(
  props: UpdatesViewProps,
  run: () => Promise<T>,
): [pending: () => boolean, start: () => Promise<void>] {
  const [pending, setPending] = createOptimistic(false);
  const present = action(function* (view: UpdatesCommandPresentation, request: Promise<T>) {
    if (view.isCurrent()) {
      setPending(true);
    }
    yield Promise.race([request.catch(() => {}), view.retired]);
  });
  return [
    pending,
    async () => {
      const view = props.captureCommandPresentation();
      const request = run();
      await Promise.resolve();
      return present(view, request);
    },
  ];
}

function FailureReportNotice(props: { notice: UpdateFailureReportNotice }) {
  const result = () => props.notice.result;
  const href = () => {
    const value = result();
    return "url" in value && value.url
      ? { href: value.url, label: t("updates.page.openIssue") }
      : "fallbackUrl" in value && value.fallbackUrl
        ? { href: value.fallbackUrl, label: t("updates.page.openPrefilledIssue") }
        : null;
  };
  const message = () => {
    const value = result();
    return "message" in value ? value.message : null;
  };
  return (
    <div class="updates-report-notice" role="status">
      <p>
        {t(
          {
            created: "updates.page.reportCreated",
            fallback: "updates.page.reportFallback",
            pending: "updates.page.reportPending",
            retryable: "updates.page.reportRetryable",
            duplicate: "updates.page.reportDuplicate",
            error: "updates.page.reportError",
          }[result().status],
        )}
      </p>
      <Show when={href()}>
        {(link) => (
          <a href={link().href} target="_blank" rel="noreferrer">
            {link().label}
          </a>
        )}
      </Show>
      <Show when={message()}>{(text) => <p class="muted">{text()}</p>}</Show>
    </div>
  );
}

function GatewayUpdates(props: UpdatesViewProps & { full: boolean; historyHref: string }) {
  const [confirmation, setConfirmation] = createSignal<Promise<void> | null>(null);
  const confirmationOutcome = createMemo(async () => confirmation());
  const [confirming, startUpdate] = useCommand(props, () => {
    const view = props.captureCommandPresentation();
    const pending = Promise.race([props.onUpdateNow(), view.retired]);
    void setConfirmation(() => pending);
    return pending;
  });
  const [holdingCampaignId, setHoldingCampaignId] = createOptimistic<string | null>(null);
  const presentHold = action(function* (
    view: UpdatesCommandPresentation,
    pending: Promise<boolean>,
    campaignId: string,
  ) {
    if (view.isCurrent()) {
      setHoldingCampaignId(campaignId);
    }
    yield Promise.race([pending, view.retired]);
  });
  const hold = async (campaignId: string) => {
    const view = props.captureCommandPresentation();
    const pending = props.onHoldUpdate();
    await Promise.resolve();
    return presentHold(view, pending, campaignId);
  };
  const [reporting, report] = useCommand(props, () =>
    props.onReportFailure(props.update.reportableUpdateFailureId!),
  );
  const completion = createMemo<{ error?: unknown } | null>(
    () =>
      props.statusRead?.then(
        () => ({}),
        (error: unknown) => ({ error }),
      ) ?? null,
    { loadingValue: null },
  );
  const checking = createMemo(
    () =>
      props.update.updateStatusRefreshing ||
      (Boolean(props.statusRead) && (isPending(completion) || latest(completion) === null)),
  );
  const history = createUpdateHistory({
    get client() {
      return props.historyClient;
    },
    get latestRun() {
      return props.update.updateRun;
    },
    get full() {
      return props.full;
    },
  });
  const serving = () =>
    props.connected ? { version: props.gatewayVersion, buildId: props.gatewayBuildId } : undefined;
  const schedule = () => props.update.updateSchedule;
  const hostInstall = () => {
    const install = schedule()?.install;
    return install?.kind === "host" ? install : undefined;
  };
  const canUpdate = () => props.canUpdate && !hostInstall();
  const run = () => props.update.updateRun;
  const restartScheduled = () => props.update.updateRunRestartScheduled;
  const historical = () => {
    const current = run();
    return current ? historicalUpdateHeadline(current, serving()) : null;
  };
  const settings = createMemo(() => {
    const update = asConfigRecord(props.configObject.update);
    const auto = asConfigRecord(update?.auto);
    const channel =
      UPDATES_CHANNELS.find((candidate) => candidate === update?.channel) ??
      UPDATES_CHANNELS.find((candidate) => candidate === schedule()?.channel) ??
      "stable";
    return {
      channel,
      autoEnabled:
        typeof auto?.enabled === "boolean" ? auto.enabled : (schedule()?.autoEnabled ?? false),
      expression: typeof auto?.schedule === "string" ? auto.schedule : undefined,
      extendedStable: channel === "extended-stable",
      checksDisabled: update?.checkOnStart === false,
      devPackage: channel === "dev" && schedule()?.install?.kind === "package",
    };
  });
  const comparison = () => getUpdateGitComparison(schedule(), props.update.updateAvailable);
  const branch = () => {
    const target = schedule()?.target;
    const ref =
      props.update.updateAvailable?.upstreamRef ??
      (target?.kind === "git" ? target.upstreamRef : undefined);
    return ref?.replace(/^origin\//u, "") ?? "main";
  };
  const commits = () => {
    const update = props.update.updateAvailable;
    const current = comparison();
    return current &&
      current.commitsBehind === update?.commitsBehind &&
      current.currentSha === update?.currentSha &&
      current.upstreamSha === update?.upstreamSha
      ? (update?.commits ?? [])
      : [];
  };
  const retryBlocked = () =>
    !props.connected ||
    !props.canAdmin ||
    !canUpdate() ||
    confirming() ||
    props.updateBusy ||
    checking();
  const checkRequired = () =>
    Boolean(
      props.update.updateStatusCheckBanner &&
      !isUpdateActionable(props.update.updateAvailable, schedule(), props.updateBusy) &&
      schedule()?.target?.kind !== "package" &&
      schedule()?.install?.git?.status !== "behind" &&
      schedule()?.install?.git?.status !== "diverged",
    );
  const updateTitle = () =>
    !props.canAdmin
      ? t("updates.adminRequiredTooltip")
      : checking() && !props.updateBusy
        ? t("updates.page.checking")
        : checkRequired()
          ? t("updates.page.checkRequired")
          : "";
  const typical = createMemo(() => typicalUpdate(history()), { loadingValue: null });

  const now = createMemo(
    () => {
      getLocale();
      const current = run();
      const banner = props.update.updateStatusBanner;
      if (current?.status === "running") {
        return {
          kind:
            (current.phase === "restarting" && !restartScheduled()) || !props.connected
              ? "restarting"
              : "running",
          run: current,
        } as const;
      }
      const failed =
        current &&
        !historical() &&
        !isAcknowledgedAbandonedUpdateRun(current) &&
        isReportableUpdateRun(current);
      if (failed) {
        return { kind: "failed", run: current } as const;
      }
      if (current && banner?.source === "read") {
        return { kind: "read-failed", text: banner.text } as const;
      }
      if (
        !current &&
        banner &&
        banner.tone !== "info" &&
        (!props.update.recordedUpdateAttempt ||
          classifyUpdateOutcome(props.update.recordedUpdateAttempt) !== "noop")
      ) {
        return { kind: "recorded", banner } as const;
      }
      if (schedule()?.campaign) {
        return { kind: "scheduled" } as const;
      }
      return { kind: "status" } as const;
    },
    {
      equals: (a, b) =>
        a.kind === b.kind &&
        ("run" in a ? a.run : null) === ("run" in b ? b.run : null) &&
        ("text" in a ? a.text : null) === ("text" in b ? b.text : null) &&
        ("banner" in a ? a.banner : null) === ("banner" in b ? b.banner : null),
    },
  );

  const checkInTimeline = () => !props.full && now().kind === "status" && canUpdate();

  const baseStatus = createMemo(() => {
    getLocale();
    const host = hostInstall();
    if (host) {
      return {
        tone: "muted",
        available: false,
        title: host.owner
          ? t("updates.page.managedBy", { name: host.owner.displayName })
          : t("updates.page.managedByHost"),
      } as const;
    }
    const git = schedule()?.install?.git;
    const update = props.update.updateAvailable;
    const behind = comparison()?.commitsBehind;
    if (typeof behind === "number" && behind > 0 && git?.status !== "diverged") {
      return {
        tone: "accent",
        available: true,
        title:
          behind === 1
            ? t("updates.history.now.newCommit", { branch: branch() })
            : t("updates.history.now.newCommits", { count: String(behind), branch: branch() }),
      } as const;
    }
    const target = schedule()?.target;
    const version =
      target?.kind === "package"
        ? target.version
        : update && update.latestVersion !== update.currentVersion
          ? update.latestVersion
          : undefined;
    if (version) {
      return {
        tone: "accent",
        available: true,
        title: t("updates.history.now.versionAvailable", { version }),
      } as const;
    }
    if (git?.status === "ahead") {
      return {
        tone: "muted",
        available: false,
        title: t(
          git.commitsAhead === 1 ? "updates.page.gitCommitAhead" : "updates.page.gitCommitsAhead",
          {
            count: String(git.commitsAhead),
          },
        ),
      } as const;
    }
    if (git?.status === "diverged") {
      return {
        tone: "warn",
        available: true,
        title: t("updates.page.gitDiverged", {
          ahead: String(git.commitsAhead),
          behind: String(git.commitsBehind),
        }),
      } as const;
    }
    if (git?.status === "unavailable") {
      return {
        tone: "warn",
        available: false,
        title:
          git.reason === "fetch-failed"
            ? t("updates.page.gitFetchFailed")
            : git.reason === "no-upstream"
              ? t("updates.page.gitNoUpstream")
              : t("updates.page.gitComparisonFailed"),
      } as const;
    }
    if (git?.status === "current" || schedule()?.install?.kind === "package") {
      return { tone: "ok", available: false, title: t("updates.history.now.upToDate") } as const;
    }
    return {
      tone: "muted",
      available: false,
      title: t(
        props.connected ? "updates.page.statusUnavailable" : "updates.history.now.reconnecting",
      ),
    } as const;
  });
  const statusTitle = () => {
    const check = props.update.updateStatusCheckBanner;
    const status = baseStatus();
    if (checking() && !props.updateBusy) {
      return { ...status, title: t("updates.page.checking"), checkFailed: false };
    }
    const readError = props.statusRead ? latest(completion)?.error : undefined;
    if (readError !== undefined) {
      return {
        ...status,
        tone: "warn" as const,
        title: formatUiError(readError),
        checkFailed: true,
      };
    }
    return check && !props.updateBusy
      ? { tone: "warn" as const, title: check.text, available: status.available, checkFailed: true }
      : { ...status, checkFailed: false };
  };

  const UpdateButton = (buttonProps: { label: string; primary?: boolean }) => (
    <button
      type="button"
      class={["btn", { primary: buttonProps.primary }]}
      title={updateTitle()}
      disabled={
        confirming() ||
        props.updateBusy ||
        checking() ||
        !props.connected ||
        !props.canAdmin ||
        !canUpdate() ||
        checkRequired()
      }
      onClick={() => void startUpdate()}
    >
      {props.updateBusy ? t("updates.page.updating") : buttonProps.label}
    </button>
  );

  const NowEvent = () => (
    <Show when={now()} keyed>
      {(state) => {
        if (state.kind === "running" || state.kind === "restarting") {
          const target = () => updateTarget(state.run);
          return (
            <UpdateEvent
              tone={props.connected ? "accent" : "warn"}
              busy={state.kind === "running"}
              icon="pause"
              title={
                state.kind === "restarting"
                  ? t("updates.history.now.restarting")
                  : restartScheduled()
                    ? t("updates.run.restartScheduled")
                    : target()
                      ? t("updates.history.now.updatingTo", { target: target()! })
                      : t("updates.history.now.updating")
              }
              when={t("updates.history.now.started", {
                time: formatTimeAgo(
                  Math.max(0, (props.nowMs ?? Date.now()) - state.run.createdAtMs),
                ),
              })}
              runId={state.run.runId}
            >
              <div class="settings-group updates-card" role="status" aria-live="polite">
                <UpdateSteps
                  run={state.run}
                  nowMs={props.nowMs}
                  connected={props.connected}
                  live={props.update.updateRunLive}
                  restartScheduled={restartScheduled()}
                />
                <p class="updates-card__note">
                  {state.kind === "restarting"
                    ? t("updates.dialog.restarting")
                    : isReleaseUpdateRun(state.run) && state.run.before.version
                      ? t("updates.history.now.leavePageRollback", {
                          version: state.run.before.version,
                        })
                      : t("updates.history.now.leavePage")}
                </p>
                <Show
                  when={
                    schedule()?.campaign && schedule()!.campaign!.id !== state.run.origin.campaignId
                  }
                >
                  <p class="updates-card__note updates-countdown" role="timer" aria-live="off">
                    {t("updates.history.now.next", {
                      status: formatUpdateCampaignLabel(schedule(), props.nowMs) ?? "",
                    })}
                  </p>
                </Show>
                <Show when={props.update.updateStatusBanner?.source === "read"}>
                  <p class="updates-card__note">{props.update.updateStatusBanner!.text}</p>
                </Show>
              </div>
            </UpdateEvent>
          );
        }
        if (state.kind === "failed") {
          const failure = createMemo(() => {
            getLocale();
            return describeUpdateFailure(state.run);
          });
          const askFirst = () =>
            failure().cause === "plugin-failed" && Boolean(props.update.diagnosableUpdateFailureId);
          const target = () => updateTarget(state.run);
          return (
            <UpdateEvent
              tone="danger"
              icon={state.run.status === "rolled-back" ? "rotateCcw" : "x"}
              title={
                target()
                  ? t("updates.history.now.couldntUpdate", { target: target()! })
                  : t("updates.history.now.didntFinish")
              }
              when={formatUpdateTime(state.run.createdAtMs)}
              runId={state.run.runId}
            >
              <p class="updates-event__body">{failure().summary}</p>
              <UpdateWarnings run={state.run} />
              <div class="settings-group updates-card" role="alert">
                <Show when={failure().next}>{(next) => <p>{next()}</p>}</Show>
                <div class="updates-actions">
                  <Show when={askFirst()}>
                    <DiagnoseButton primary />
                  </Show>
                  <button
                    type="button"
                    class={["btn", { primary: !askFirst() }]}
                    title={
                      !props.canAdmin
                        ? t("updates.adminRequiredTooltip")
                        : checking()
                          ? t("updates.page.checking")
                          : ""
                    }
                    disabled={retryBlocked()}
                    onClick={() => void startUpdate()}
                  >
                    {t("updates.page.retryUpdate")}
                  </button>
                  <Show when={!askFirst() && props.update.diagnosableUpdateFailureId}>
                    <DiagnoseButton />
                  </Show>
                  <Show when={props.update.reportableUpdateFailureId}>
                    <button
                      type="button"
                      class="btn btn--ghost"
                      title={props.canReport ? "" : t("updates.page.reportOwnerRequired")}
                      disabled={
                        reporting() ||
                        !props.canReport ||
                        props.updateBusy ||
                        checking() ||
                        props.update.updateFailureReportBusy
                      }
                      onClick={() => void report()}
                    >
                      {reporting() || props.update.updateFailureReportBusy
                        ? t("updates.page.reportSubmitting")
                        : t("updates.page.reportFailure")}
                    </button>
                  </Show>
                </div>
                <Show when={props.update.updateFailureReportNotice}>
                  {(notice) => <FailureReportNotice notice={notice()} />}
                </Show>
                <details class="updates-disclosure">
                  <summary>{t("updates.history.showDetails")}</summary>
                  <div class="updates-disclosure__body">
                    <UpdateSteps run={state.run} />
                    <UpdateFailureDetails run={state.run} shownNextAction={failure().next} />
                    <Show when={props.historyClient}>
                      {(client) => <DebugReport client={client()} runId={state.run.runId} />}
                    </Show>
                    <Show
                      when={
                        state.run.target.installationMethod !== "ocm" &&
                        !(
                          state.run.verification.rollbackOutcome?.status === "succeeded" &&
                          state.run.verification.serviceRunning &&
                          state.run.verification.coreReady
                        )
                      }
                    >
                      <p class="muted">{t("updates.triage.hostHint")}</p>
                    </Show>
                  </div>
                </details>
              </div>
            </UpdateEvent>
          );
        }
        if (state.kind === "read-failed" || state.kind === "recorded") {
          const recorded = state.kind === "recorded";
          const text = recorded ? state.banner.text : state.text;
          const retryable = () =>
            recorded &&
            state.banner.tone !== "info" &&
            classifyUpdateOutcome(props.update.recordedUpdateAttempt ?? { status: "error" }) ===
              "failed";
          return (
            <UpdateEvent tone="danger" icon="alertTriangle" title={statusTitle().title}>
              <p
                class="updates-event__body"
                role={state.kind === "read-failed" ? "alert" : undefined}
              >
                {text}
              </p>
              <RecordedUpdateDetails output={recorded ? state.banner.details : undefined} />
              <div class="updates-actions">
                <CheckButton label={t("updates.page.checkStatus")} />
                <Show when={props.update.diagnosableUpdateFailureId}>
                  <DiagnoseButton />
                </Show>
                <Show when={retryable()}>
                  <button
                    type="button"
                    class="btn primary"
                    disabled={retryBlocked()}
                    onClick={() => void startUpdate()}
                  >
                    {t("updates.page.retryUpdate")}
                  </button>
                </Show>
              </div>
            </UpdateEvent>
          );
        }
        const campaign = () => schedule()?.campaign;
        const holdVisible = () => {
          const current = campaign();
          return Boolean(
            current &&
            current.state !== "applying" &&
            canUpdate() &&
            props.canHoldUpdate &&
            !(
              current.holdUntilMs !== undefined && current.holdUntilMs > (props.nowMs ?? Date.now())
            ) &&
            props.update.heldUpdateCampaignId !== current.id,
          );
        };
        const revisions = () => getUpdateGitRevisions(schedule(), props.update.updateAvailable);
        const more = () => {
          const behind = comparison()?.commitsBehind;
          return typeof behind === "number" ? behind - commits().length : 0;
        };
        return (
          <UpdateEvent
            tone={
              state.kind === "scheduled"
                ? "accent"
                : statusTitle().tone === "ok"
                  ? "ok"
                  : statusTitle().tone === "warn"
                    ? "warn"
                    : statusTitle().available
                      ? "accent"
                      : "quiet"
            }
            icon={
              state.kind === "scheduled"
                ? "clock"
                : statusTitle().tone === "ok"
                  ? "check"
                  : statusTitle().tone === "warn"
                    ? "alertTriangle"
                    : "download"
            }
            title={statusTitle().title}
          >
            {}
            <Show
              when={historical()}
              fallback={
                <Show when={props.update.updateStatusBanner}>
                  {(banner) => (
                    <>
                      <p
                        class="updates-event__body"
                        role={banner().tone === "info" ? undefined : "status"}
                      >
                        {banner().text}
                      </p>
                      <RecordedUpdateDetails output={banner().details} />
                    </>
                  )}
                </Show>
              }
            >
              {(text) => <p class="updates-event__body">{text()}</p>}
            </Show>
            <Show when={campaign()}>
              <p class="updates-event__body updates-countdown" role="timer" aria-live="off">
                {(getLocale(), formatUpdateCampaignLabel(schedule(), props.nowMs))}
              </p>
            </Show>
            <Show
              when={statusTitle().available || statusTitle().checkFailed || campaign()}
              fallback={
                <>
                  <Show when={statusTitle().tone === "ok" && props.gatewayVersion}>
                    <p class="updates-event__body">
                      {schedule()?.install?.kind === "git"
                        ? t("updates.history.now.upToDateGit", {
                            branch: branch(),
                            version: props.gatewayVersion!,
                          })
                        : t("updates.history.now.upToDatePackage", {
                            version: props.gatewayVersion!,
                            channel: t(
                              `updates.channel.${settings().extendedStable ? "extendedStable" : settings().channel}`,
                            ),
                          })}
                    </p>
                  </Show>
                  <Show when={hostInstall()}>
                    {(host) => (
                      <p class="updates-event__body">
                        {host().owner?.updateHint ?? t("updates.page.hostUpdateHint")}
                      </p>
                    )}
                  </Show>
                  <Show when={canUpdate()}>
                    <div class="updates-actions">
                      <UpdateButton label={t("updates.history.now.updateAnyway")} />
                      <CheckButton label={t("updates.page.checkForUpdates")} />
                    </div>
                  </Show>
                </>
              }
            >
              <div class="settings-group updates-card">
                <Show when={commits().length}>
                  <ul class="updates-commits" aria-label={t("updates.page.commits")}>
                    <For each={commits()} keyed={(commit) => commit.sha}>
                      {(commit) => (
                        <li>
                          <code title={commit().sha}>{commit().sha.slice(0, 7)}</code>
                          <span>{commit().subject}</span>
                        </li>
                      )}
                    </For>
                  </ul>
                </Show>
                <Show when={more() > 0 || revisions()?.compareUrl}>
                  <p class="updates-card__note">
                    <Show when={more() > 0 && commits().length}>
                      {t("updates.history.now.moreCommits", { count: String(more()) })}{" "}
                    </Show>
                    <Show when={revisions()?.compareUrl}>
                      {(url) => (
                        <a href={url()} target="_blank" rel="noopener noreferrer">
                          {t("updates.history.now.compare")}
                          <Icon name="externalLink" />
                        </a>
                      )}
                    </Show>
                  </p>
                </Show>
                <div class="updates-actions">
                  <Show when={canUpdate()}>
                    <UpdateButton
                      primary={statusTitle().available}
                      label={
                        statusTitle().available
                          ? t("updates.history.now.updateAndRestart")
                          : t("updates.history.now.updateAnyway")
                      }
                    />
                  </Show>
                  <Show when={checkInTimeline()}>
                    <CheckButton label={t("updates.page.checkForUpdates")} />
                  </Show>
                  <Show when={holdVisible()}>
                    <button
                      type="button"
                      class="btn btn--ghost"
                      disabled={
                        holdingCampaignId() === campaign()?.id || props.updateBusy || checking()
                      }
                      onClick={() => void hold(campaign()!.id)}
                    >
                      {t("updates.holdOneHour")}
                    </button>
                  </Show>
                </div>
              </div>
            </Show>
          </UpdateEvent>
        );
      }}
    </Show>
  );

  const CheckButton = (buttonProps: { label: string }) => (
    <button
      type="button"
      class="btn updates-check"
      aria-busy={checking() ? "true" : undefined}
      title={
        checking()
          ? t("updates.page.checking")
          : props.canCheckStatus
            ? ""
            : t("updates.adminRequiredTooltip")
      }
      disabled={!props.canCheckStatus || checking() || props.updateBusy}
      onClick={() => void props.onCheckStatus()}
    >
      {buttonProps.label}
      <span
        class="btn__spinner"
        aria-hidden="true"
        style={checking() ? undefined : { visibility: "hidden", animation: "none" }}
      />
    </button>
  );

  const DiagnoseButton = (buttonProps: { primary?: boolean }) => (
    <button
      type="button"
      class={["btn", { primary: buttonProps.primary }]}
      title={props.canDiagnose ? "" : t("updates.adminRequiredTooltip")}
      disabled={
        reporting() ||
        !props.canDiagnose ||
        props.updateBusy ||
        checking() ||
        props.update.updateFailureReportBusy
      }
      onClick={() => props.onDiagnoseFailure(props.update.diagnosableUpdateFailureId!)}
    >
      <Icon name="wandSparkles" />
      {t("updates.history.now.askOpenClaw")}
    </button>
  );

  const nowRunId = () => {
    const state = now();
    return "run" in state ? state.run?.runId : undefined;
  };
  const channelOptions = (): Array<{ value: UpdatesChannel; label: string }> => [
    { value: "stable", label: t("updates.channel.stable") },
    { value: "beta", label: t("updates.channel.beta") },
    { value: "dev", label: t("updates.channel.dev") },
    ...(settings().extendedStable
      ? [{ value: "extended-stable" as const, label: t("updates.channel.extendedStable") }]
      : []),
  ];
  const installedAs = () => {
    const install = schedule()?.install;
    if (!install) {
      return t("common.na");
    }
    if (install.kind === "host") {
      return install.owner?.displayName ?? t("updates.installKind.host");
    }
    return install.kind === "git"
      ? t("updates.history.facts.installedOn", {
          kind: t("updates.installKind.git"),
          branch: branch(),
        })
      : t(`updates.installKind.${install.kind}`);
  };

  return (
    <>
      <Show when={!props.canAdmin}>
        <InlineAlert tone="warning" role="note">
          {t("updates.adminRequired")}
        </InlineAlert>
      </Show>
      <div class="updates-layout">
        <div class="updates-layout__main">
          <Show when={props.full}>
            <a class="updates-back" href={props.historyHref.split("?")[0]} data-app-route>
              <Icon name="arrowLeft" />
              {t("updates.history.back")}
            </a>
          </Show>
          <ol
            class="updates-timeline"
            aria-label={t(props.full ? "updates.history.title" : "updates.page.statusTitle")}
          >
            <Show when={!props.full}>
              <NowEvent />
            </Show>
            <Show
              when={props.historyClient}
              fallback={
                <Show when={!props.connected}>
                  <li class="updates-more muted">{t("updates.history.now.reconnecting")}</li>
                </Show>
              }
            >
              <Errored
                fallback={(error, reset) => (
                  <li class="updates-more">
                    <InlineAlert tone="danger" role="alert">
                      {t("updates.history.loadFailed")} {formatUiError(error())}
                      <RetryAction type="button" onRetry={reset} />
                    </InlineAlert>
                  </li>
                )}
              >
                <Loading
                  fallback={
                    <li class="updates-more muted" data-loading>
                      {t("updates.page.checking")}
                    </li>
                  }
                >
                  <PastUpdates
                    history={history}
                    client={props.historyClient ?? null}
                    full={props.full}
                    excludeRunId={props.full ? undefined : nowRunId()}
                    historyHref={props.historyHref}
                  />
                </Loading>
              </Errored>
            </Show>
          </ol>
          <Errored
            fallback={(error, reset) => (
              <InlineAlert tone="danger" role="alert">
                {formatUiError(error())}
                <RetryAction
                  type="button"
                  onRetry={() => {
                    reset();
                    void startUpdate();
                  }}
                />
              </InlineAlert>
            )}
          >
            <Loading>{latest(confirmationOutcome) ?? null}</Loading>
          </Errored>
        </div>
        <aside class="updates-layout__facts">
          <div class="settings-group updates-facts">
            <SettingsRow
              info
              stacked
              title={t("updates.history.facts.running")}
              control={
                <span class="updates-facts__version">
                  {props.gatewayVersion ? `OpenClaw ${props.gatewayVersion}` : t("common.na")}
                  <Show when={props.controlUiCommit}>
                    {(commit) => <code title={commit()}>{commit().slice(0, 7)}</code>}
                  </Show>
                </span>
              }
            />
            <SettingsRow
              info
              title={t("updates.history.facts.installedAs")}
              control={installedAs()}
            />
            <SettingsRow
              setting="update.channel"
              title={t("updates.page.channel")}
              stacked
              control={
                <SettingsSegmented
                  value={settings().channel}
                  options={channelOptions()}
                  ariaLabel={t("updates.page.channel")}
                  disabled={props.configBusy}
                  onChange={props.onChannelChange}
                />
              }
            />
            <SettingsToggleRow
              setting="update.checkOnStart"
              title={t("updates.page.checkForUpdates")}
              checked={!settings().checksDisabled}
              disabled={props.configBusy}
              onChange={props.onUpdateChecksChange}
            />
            <Show
              when={canUpdate()}
              fallback={
                <SettingsRow
                  info
                  title={t("updates.page.automaticUpdates")}
                  description={t(
                    props.connected ? "updates.page.hostManaged" : "updates.dialog.reconnecting",
                  )}
                />
              }
            >
              <SettingsToggleRow
                setting="update.auto.enabled"
                title={t("updates.page.automaticUpdates")}
                description={
                  settings().extendedStable
                    ? t("updates.page.extendedStableAutomaticHint")
                    : settings().devPackage
                      ? t("updates.page.devPackageAutomaticHint")
                      : settings().checksDisabled
                        ? t("updates.page.checksDisabledAutomaticHint")
                        : t("updates.page.automaticUpdatesDescription")
                }
                checked={!settings().extendedStable && settings().autoEnabled}
                disabled={
                  props.configBusy ||
                  settings().checksDisabled ||
                  settings().extendedStable ||
                  settings().devPackage
                }
                onChange={props.onAutomaticUpdatesChange}
              />
              <Show when={!settings().extendedStable && !settings().devPackage}>
                <UpdatesSchedule
                  expression={settings().expression}
                  disabled={
                    props.configBusy || settings().checksDisabled || !settings().autoEnabled
                  }
                  onChange={(expression) => props.onAutomaticScheduleChange(expression)}
                />
              </Show>
            </Show>
            <Errored fallback={null}>
              <Show when={typical()}>
                {(value) => (
                  <SettingsRow
                    info
                    stacked
                    title={t("updates.history.facts.typical")}
                    control={[
                      t("updates.history.facts.typicalValue", {
                        total: formatUpdateRunDuration(value().totalMs),
                      }),
                      value().downtimeMs !== undefined &&
                        t("updates.history.facts.typicalOffline", {
                          downtime: formatUpdateRunDuration(value().downtimeMs!),
                        }),
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  />
                )}
              </Show>
            </Errored>
          </div>
          <div class="updates-facts__links">
            <Show
              when={
                !checkInTimeline() &&
                (props.update.updateStatusCheckBanner || now().kind === "status")
              }
            >
              <CheckButton label={t("updates.page.checkForUpdates")} />
            </Show>
            <a href={EARLIER_VERSION_DOCS} target="_blank" rel="noreferrer">
              {t("updates.history.facts.earlierVersion")}
              <Icon name="externalLink" />
            </a>
            <a
              href="https://docs.openclaw.ai/cli/update/repair-and-recovery"
              target="_blank"
              rel="noreferrer"
            >
              {t("updates.page.troubleshoot")}
              <Icon name="externalLink" />
            </a>
          </div>
        </aside>
      </div>
    </>
  );
}

export function Updates(props: UpdatesViewProps & { full?: boolean; historyHref?: string }) {
  return (
    <div id="config-section-update">
      <SettingsPage wide>
        <SandboxWorkspacePreparationStatus status={props.sandboxWorkspacePreparation} />
        <Show when={!props.full && props.nativeDeviceSettings} keyed>
          {(capability) => (
            <DeviceUpdates
              capability={capability}
              captureCommandPresentation={props.captureCommandPresentation}
            />
          )}
        </Show>
        <Show when={props.commandScope ?? props} keyed>
          {(_scope) => (
            <GatewayUpdates
              {...props}
              full={props.full ?? false}
              historyHref={props.historyHref ?? "?tab=history"}
            />
          )}
        </Show>
      </SettingsPage>
    </div>
  );
}

function RecordedUpdateDetails(props: { output?: string }) {
  return (
    <Show when={props.output}>
      {(output) => (
        <details class="updates-output">
          <summary>{t("updates.run.details")}</summary>
          <pre class="code-block" tabindex={0}>
            {output()}
          </pre>
        </details>
      )}
    </Show>
  );
}
