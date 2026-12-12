import type { JSX } from "@solidjs/web";
import {
  Show,
  action,
  createMemo,
  createOptimistic,
  createSignal,
  Errored,
  latest,
  onSettled,
} from "solid-js";
import type { UpdateRunServingIdentity } from "../../../src/infra/update-run-history-projection.ts";
import type { UpdateRunRecord } from "../../../src/infra/update-run-record.ts";
import type { UpdateAvailable, UpdateScheduleState } from "../api/types.ts";
import { canReloadControlUiDocument } from "../app/document-reload-guard.ts";
import {
  hasNativeUpdateBridge,
  NATIVE_UPDATE_AVAILABILITY_CHANGED_EVENT,
} from "../app/native-link-routing.ts";
import { shellNavWidthReader } from "../app/shell-nav-width-preview.ts";
import {
  confirmAndStartUpdate,
  type ConfirmAndStartUpdateParams,
  type UpdateProgress,
} from "../app/update-confirmation.ts";
import type { ApplicationStatusBanner } from "../app/update-overlay-helpers.ts";
import { projectUpdateRun } from "../app/update-run-projection.ts";
import {
  formatUpdateCampaignLabel,
  formatUpdateTargetLabel,
  isFinishingUpdateCampaign,
  isUpdateActionable,
} from "../app/update-schedule-projection.ts";
import { registerSidebarAttentionEnglish } from "../i18n/locales/en-sidebar-attention.ts";
import { registerUpdateActionsEnglish } from "../i18n/locales/en-update-actions.ts";
import { registerEnglishCatalog, t } from "../lib/reactive/i18n.ts";
import { listen } from "../lib/reactive/listener.ts";
import "../styles/sidebar-update-card.css";
import { createInterval } from "../lib/reactive/timers.ts";
import { shellDockReservationReader } from "./dock-reservation-preview.ts";
import { sidebarAttentionFocusRef } from "./sidebar-attention-focus.ts";
import { isUpdateRunAttentionVisible } from "./sidebar-attention-update.ts";
import { SidebarNotificationCard } from "./sidebar-notification-card.tsx";
import "./tooltip.ts";
import { Icon } from "./solid/icon.tsx";
import { UpdateGitRevisions } from "./solid/update-git-revisions.tsx";

registerEnglishCatalog(registerSidebarAttentionEnglish);
// Update titles and finishing-campaign copy.
registerEnglishCatalog(registerUpdateActionsEnglish);

export type SidebarUpdateCardProps = {
  compact: boolean;
  updateAvailable: UpdateAvailable | null;
  updateSchedule: UpdateScheduleState | null;
  heldUpdateCampaignId: string | null;
  updateBusy: boolean;
  updateRun: UpdateRunRecord | null;
  updateRunAcknowledged: boolean;
  connected: boolean;
  serving?: UpdateRunServingIdentity;
  onCheckStatus?: () => Promise<boolean>;
  prepareRetry?: ConfirmAndStartUpdateParams["prepareRetry"];
  onAcknowledge?: () => void;
  statusBanner: ApplicationStatusBanner | null;
  watchUpdateProgress?: (listener: (progress: UpdateProgress) => void) => () => void;
  canUpdate: boolean;
  canNativeUpdate: boolean;
  canStartNativeUpdate?: ConfirmAndStartUpdateParams["canStartNativeUpdate"];
  canHoldUpdate: boolean;
  onUpdate: () => void;
  captureUpdateTarget?: () => () => boolean;
  refreshRequired: boolean;
  onRefresh: () => Promise<boolean>;
  onHoldUpdate: () => Promise<boolean>;
  onReviewUpdate: () => void;
  onDismiss?: () => void;
};

export function SidebarUpdateCard(
  props: Partial<SidebarUpdateCardProps> & {
    class?: JSX.ClassValue;
    "data-attention-kind"?: string;
  },
) {
  let host!: HTMLElement;
  const [holdingCampaignId, setHoldingCampaignId] = createOptimistic<string | null>(null);
  const [nativeUpdateAvailable, setNativeUpdateAvailable] = createSignal(hasNativeUpdateBridge());
  const refreshScope = createMemo(() => ({ required: props.refreshRequired }), {
    equals: (before, after) => before.required === after.required,
  });
  const [refreshInFlight, setRefreshInFlight] = createSignal(() => {
    // Re-entering recovery starts with a fresh retry surface.
    refreshScope();
    return false;
  });
  const [refreshCompletion, setRefreshCompletion] = createSignal<
    { result: Promise<boolean> } | undefined
  >(() => {
    refreshScope();
    return undefined;
  });
  // A reload guard explains its own block (for example, an unsent message), so
  // only an unreachable document is this notice's failure.
  const refreshProblem = createMemo(
    () =>
      refreshCompletion()?.result.then((reloading) =>
        reloading ? null : canReloadControlUiDocument() ? "unreachable" : "blocked",
      ),
    { loadingValue: undefined },
  );
  const [targetCompletion, setTargetCompletion] = createSignal<{ result: Promise<boolean> }>();
  const targetReady = createMemo(() => targetCompletion()?.result ?? true, { loadingValue: true });
  const targetOutcome = createMemo(
    () =>
      targetCompletion()?.result.then((ready) => {
        if (!ready) {
          throw new Error("Update target check failed");
        }
        return null;
      }),
    { loadingValue: undefined },
  );
  const [checkingTarget, setCheckingTarget] = createOptimistic(false);
  const [expanded, setExpanded] = createSignal(false);
  const [now, setNow] = createSignal(Date.now());
  let refreshPending: ReturnType<typeof refreshScope> | undefined;
  let targetCheckPending = false;
  const updateNativeAvailability = () => setNativeUpdateAvailable(hasNativeUpdateBridge());
  onSettled(() =>
    listen(window, NATIVE_UPDATE_AVAILABILITY_CHANGED_EVENT, updateNativeAvailability),
  );
  createInterval(
    () => setNow(Date.now()),
    () => {
      const state = props.updateSchedule?.campaign?.state;
      return state === "countdown" || state === "waiting-for-idle" ? 1000 : undefined;
    },
  );
  const visibleStatusBanner = () =>
    props.statusBanner?.source === "read" || !props.updateRun ? props.statusBanner : null;
  function renderStatus() {
    const statusBanner = visibleStatusBanner();
    // The Gateway recorded this outcome; unlike the client's own update
    // metadata it stays true even when this client is stale.
    return statusBanner ? (
      <div
        class={["sidebar-update-card__status", `sidebar-update-card__status--${statusBanner.tone}`]}
        role="alert"
      >
        {statusBanner.text}
      </div>
    ) : (
      <Show when={!checkingTarget()}>
        <Errored
          fallback={
            <div class="sidebar-update-card__status sidebar-update-card__status--warn" role="alert">
              {t("updates.sidebar.checkFailed")}
            </div>
          }
        >
          {targetOutcome()}
        </Errored>
      </Show>
    );
  }

  const openRun = () => props.updateRun && confirmUpdate(props.updateRun);

  const visibleRun = createMemo(() =>
    isUpdateRunAttentionVisible(
      props.updateRun ?? null,
      props.updateRunAcknowledged ?? false,
      props.connected ? props.serving : undefined,
    )
      ? (props.updateRun ?? null)
      : null,
  );
  // A finishing restart completes what the finished run left owed, so its countdown leads
  // and that outcome stays beside it. Release campaigns keep the recorded run first.
  const finishedRunBehindRestart = createMemo(() => {
    const run = visibleRun();
    return run && run.status !== "running" && isFinishingUpdateCampaign(props.updateSchedule)
      ? run
      : null;
  });
  const leadingRun = () => (finishedRunBehindRestart() ? null : visibleRun());

  // A finishing restart has no target to refresh, so opening it keeps its countdown in view;
  // starting the update still checks first.
  const expansionChecksTarget = () =>
    Boolean(props.onCheckStatus) &&
    !nativeUpdateAvailable() &&
    !leadingRun() &&
    !isFinishingUpdateCampaign(props.updateSchedule);

  const checkStatus = action(async function* (pending: Promise<boolean>) {
    setCheckingTarget(true);
    const refreshed = await pending;
    yield;
    return refreshed;
  });

  const checkTarget = async () => {
    const check = props.onCheckStatus;
    if (!check) {
      return true;
    }
    if (targetCheckPending || props.connected === false || props.updateBusy) {
      return false;
    }
    targetCheckPending = true;
    // Observe the owner operation, not the action whose settlement these reads can hold.
    const completion = (async () => check())().catch(() => false);
    setTargetCompletion({ result: completion });
    try {
      return await checkStatus(completion);
    } finally {
      targetCheckPending = false;
    }
  };

  const startUpdate = async () => {
    const campaign = props.updateSchedule?.campaign;
    const busy = props.updateBusy || campaign?.state === "applying";
    const viaNativeApp = hasNativeUpdateBridge();
    const canStart = () => (viaNativeApp ? props.canNativeUpdate : props.canUpdate);
    // Native-app updates own their discovery; Gateway freshness cannot gate them.
    if (busy || !canStart() || (!viaNativeApp && !(await checkTarget()))) {
      return;
    }
    if (
      !host.isConnected ||
      props.connected === false ||
      hasNativeUpdateBridge() !== viaNativeApp ||
      !canStart() ||
      props.refreshRequired ||
      props.updateBusy ||
      props.updateSchedule?.campaign?.state === "applying" ||
      !isUpdateActionable(props.updateAvailable, props.updateSchedule, false)
    ) {
      return;
    }
    confirmUpdate(undefined, viaNativeApp);
  };

  function confirmUpdate(existingRun?: UpdateRunRecord, viaNativeApp = hasNativeUpdateBridge()) {
    const isCurrentTarget = props.captureUpdateTarget?.();
    if (!isCurrentTarget) {
      return;
    }
    const onUpdate = props.onUpdate ?? (() => undefined);
    void confirmAndStartUpdate({
      isCurrentTarget,
      existingRun,
      prepareRetry: viaNativeApp ? undefined : props.prepareRetry,
      prepareGatewayFallback: props.prepareRetry,
      canStartNativeUpdate: props.canStartNativeUpdate,
      startGatewayUpdate: onUpdate,
      onCheckStatus: props.onCheckStatus,
      onReviewUpdate: props.onReviewUpdate ?? (() => undefined),
      onAcknowledge: props.onAcknowledge,
      watchUpdateProgress: props.watchUpdateProgress,
      updateAvailable: props.updateAvailable ?? null,
      updateSchedule: props.updateSchedule ?? null,
      // Keep the preflight owner; a lost native bridge needs fresh Gateway reconfirmation.
      viaNativeApp,
    });
  }

  const holdUpdate = action(function* (campaignId: string) {
    setHoldingCampaignId(campaignId);
    yield props.onHoldUpdate?.();
  });

  const refreshControlUi = async () => {
    const scope = refreshScope();
    if (refreshPending === scope) {
      return;
    }
    refreshPending = scope;
    // A successful reload owns this affordance until document unload, not promise settlement.
    setRefreshInFlight(true);
    const completion = (async () => (await props.onRefresh?.()) ?? false)().catch(() => false);
    setRefreshCompletion({ result: completion });
    const reloading = await completion;
    if (scope !== refreshScope() || !props.refreshRequired) {
      return;
    }
    if (!reloading) {
      refreshPending = undefined;
      setRefreshInFlight(false);
    }
  };

  function compactSummary() {
    if (props.refreshRequired) {
      return {
        timestampMs: undefined,
        detail: t("chat.sidebar.serverUpdatedRefresh"),
        icon: <Icon name="refresh" />,
        severity: "warning" as const,
        title: t("chat.sidebar.serverUpdatedTitle"),
      };
    }
    const run = leadingRun();
    if (run) {
      const view = projectUpdateRun(run, props.connected ?? true);
      return {
        // The Inbox row already renders a status icon. The report keeps its own mark.
        title: view.headline.replace(/^[✅⚠ℹ↩⬆]\uFE0F? /u, ""),
        detail:
          props.statusBanner?.source === "read"
            ? props.statusBanner.text
            : !latest(targetReady)
              ? t("updates.sidebar.checkFailed")
              : view.compactLabel,
        timestampMs: run.status === "running" ? run.createdAtMs : run.finishedAtMs,
        icon: (
          <Icon
            name={
              run.status === "running"
                ? "refresh"
                : run.status === "succeeded"
                  ? "check"
                  : "alertTriangle"
            }
          />
        ),
        severity: run.status === "failed" ? ("error" as const) : ("warning" as const),
      };
    }
    const campaign = props.updateSchedule?.campaign;
    const busy = props.updateBusy || campaign?.state === "applying";
    const statusBanner = visibleStatusBanner();
    if (!statusBanner && !isUpdateActionable(props.updateAvailable, props.updateSchedule, busy)) {
      return null;
    }
    const targetLabel = formatUpdateTargetLabel(props.updateSchedule, props.updateAvailable);
    const campaignLabel = formatUpdateCampaignLabel(props.updateSchedule, now());
    const blocked = statusBanner && statusBanner.tone !== "info";
    const blockedReason = statusBanner?.text.trim() || t("updates.sidebar.blockedSummary");
    return {
      timestampMs: campaign?.announcedAtMs,
      detail: blocked
        ? campaign?.state === "waiting-for-idle" && targetLabel
          ? t("updates.sidebar.blockedWaiting", { target: targetLabel })
          : targetLabel
            ? `${targetLabel} · ${blockedReason}`
            : blockedReason
        : campaignLabel && targetLabel
          ? t("updates.sidebar.campaignTarget", { status: campaignLabel, target: targetLabel })
          : (campaignLabel ??
            targetLabel ??
            statusBanner?.text ??
            t("updates.sidebar.availableSummary")),
      icon: <Icon name={statusBanner ? "alertTriangle" : busy ? "refresh" : "download"} />,
      severity:
        statusBanner?.tone === "danger" || finishedRunBehindRestart()?.status === "failed"
          ? ("error" as const)
          : ("warning" as const),
      title: blocked
        ? t("updates.sidebar.blockedTitle")
        : isFinishingUpdateCampaign(props.updateSchedule)
          ? t("updates.sidebar.finishingTitle")
          : busy
            ? t("updates.sidebar.updating")
            : t("updates.sidebar.availableTitle"),
    };
  }

  function CompactCard() {
    const summary = createMemo(compactSummary);
    return (
      <Show when={summary()}>
        {(current) => (
          <SidebarNotificationCard
            title={current().title}
            detail={checkingTarget() ? t("updates.sidebar.checking") : current().detail}
            detailRole={
              !props.refreshRequired && leadingRun() && props.statusBanner?.source === "read"
                ? "alert"
                : undefined
            }
            timestampMs={current().timestampMs}
            icon={current().icon}
            severity={current().severity}
            onToggle={(open) => {
              setExpanded(open);
              if (open && expansionChecksTarget()) {
                void checkTarget();
              }
            }}
            onDismiss={props.onDismiss}
            body={
              <Show when={leadingRun() && !props.refreshRequired} fallback={<CompactDetails />}>
                <div class="sidebar-issues-panel__actions">
                  <button
                    ref={sidebarAttentionFocusRef()}
                    class="sidebar-issues-panel__action"
                    type="button"
                    onClick={openRun}
                  >
                    {t("updates.run.toast.details")}
                  </button>
                </div>
              </Show>
            }
            bodyClass="sidebar-update-issue__body"
          />
        )}
      </Show>
    );
  }

  function CompactDetails() {
    const statusBanner = () => {
      const banner = visibleStatusBanner();
      return banner?.source === "read" ? null : banner;
    };
    return (
      <Show when={statusBanner()} fallback={<Card />}>
        {(banner) => (
          <div class="sidebar-update-card sidebar-update-card--compact-details">
            <p class="sidebar-update-card__compact-reason" title={banner().text}>
              {banner().text}
            </p>
            <div class="sidebar-update-card__compact-actions">
              <button
                ref={sidebarAttentionFocusRef()}
                class="sidebar-update-card__review sidebar-update-card__review--primary"
                type="button"
                onClick={() => props.onReviewUpdate?.()}
              >
                {t("updates.reviewUpdate")}
              </button>
              <HoldUpdate />
            </div>
          </div>
        )}
      </Show>
    );
  }

  function HoldUpdate() {
    const campaign = createMemo(() => {
      const current = props.updateSchedule?.campaign;
      return current &&
        current.state !== "applying" &&
        props.canUpdate &&
        props.canHoldUpdate &&
        !props.updateBusy &&
        (current.holdUntilMs === undefined || current.holdUntilMs <= now()) &&
        props.heldUpdateCampaignId !== current.id
        ? current
        : null;
    });
    return (
      <Show when={campaign()}>
        {(current) => (
          <button
            ref={sidebarAttentionFocusRef()}
            class="sidebar-update-card__hold"
            type="button"
            disabled={holdingCampaignId() === current().id}
            onClick={() => void holdUpdate(current().id)}
          >
            {t("updates.holdOneHour")}
          </button>
        )}
      </Show>
    );
  }

  function RefreshCard() {
    const problem = () => (refreshInFlight() ? undefined : refreshProblem());
    const title = () => t("connection.workspace.reload.title");
    // Progress and problems replace the title; the pill keeps one line.
    const detail = () =>
      refreshInFlight()
        ? t("common.refreshing")
        : problem() === "unreachable"
          ? t("updates.refreshUnreachable")
          : problem() === "blocked"
            ? t("updates.refreshBlocked")
            : undefined;
    return (
      <div
        ref={[
          shellNavWidthReader(),
          shellDockReservationReader((side, total) =>
            side === "right" ? { "--shell-dock-reserve-right": total } : undefined,
          ),
        ]}
        class="refresh-notice"
        role="status"
        aria-live="polite"
      >
        {renderStatus()}
        <button
          ref={sidebarAttentionFocusRef()}
          class={[
            "refresh-notice__surface",
            { "refresh-notice__surface--warn": problem() === "unreachable" },
          ]}
          data-problem={problem() ?? undefined}
          aria-label={`${title()}: ${detail() ?? t("connection.workspace.reload.description")}`}
          type="button"
          disabled={refreshInFlight()}
          aria-busy={refreshInFlight() ? "true" : "false"}
          onClick={() => void refreshControlUi()}
        >
          <span class="refresh-notice__icon" aria-hidden="true">
            <Show
              when={!refreshInFlight()}
              fallback={<span class="btn__spinner refresh-notice__spinner" />}
            >
              <Icon name={problem() === "unreachable" ? "alertTriangle" : "refresh"} />
            </Show>
          </span>
          <span class="refresh-notice__label">{detail() ?? title()}</span>
          <Show when={!refreshInFlight()}>
            <span class="refresh-notice__action" aria-hidden="true">
              {problem() === "unreachable"
                ? t("common.retry")
                : t("connection.workspace.reloadAction")}
            </span>
          </Show>
        </button>
      </div>
    );
  }

  function RecordedRunCard(current: { run: UpdateRunRecord; beside?: boolean }) {
    const view = createMemo(() => projectUpdateRun(current.run, props.connected ?? true));
    return (
      <div class="sidebar-update-card" role="status" aria-live="polite">
        {/* Beside a campaign, that campaign's card owns the shared status. */}
        {current.beside ? null : renderStatus()}
        <button
          ref={sidebarAttentionFocusRef()}
          class="sidebar-update-card__action"
          type="button"
          onClick={openRun}
        >
          <span class="sidebar-update-card__icon" aria-hidden="true">
            <Icon
              name={
                current.run.status === "running"
                  ? "refresh"
                  : current.run.status === "succeeded"
                    ? "check"
                    : "alertTriangle"
              }
            />
          </span>
          <span class="sidebar-update-card__text sidebar-update-card__text--stacked">
            <span class="sidebar-update-card__title">{view().headline}</span>
            {view().compactLabel ? (
              <span class="sidebar-update-card__subtitle">{view().compactLabel}</span>
            ) : null}
          </span>
        </button>
      </div>
    );
  }

  function AvailableCard() {
    const campaign = () => props.updateSchedule?.campaign;
    const busy = () => props.updateBusy || campaign()?.state === "applying";
    // Expansion queues the target check; its first frame must already be busy.
    const checking = () =>
      checkingTarget() || (props.compact && !expanded() && expansionChecksTarget());
    const canUpdate = () => (nativeUpdateAvailable() ? props.canNativeUpdate : props.canUpdate);
    const actionable = () =>
      isUpdateActionable(props.updateAvailable, props.updateSchedule, busy());
    const countdownActive = () =>
      campaign()?.state === "countdown" || campaign()?.state === "waiting-for-idle";
    const text = createMemo(() => {
      const title = nativeUpdateAvailable()
        ? t("chat.sidebar.updateMacAndGateway")
        : t("chat.sidebar.updateGateway");
      const target = formatUpdateTargetLabel(props.updateSchedule, props.updateAvailable);
      const label = formatUpdateCampaignLabel(props.updateSchedule, now());
      return label
        ? target
          ? t("updates.sidebar.campaignTarget", { status: label, target })
          : label
        : busy()
          ? t("updates.sidebar.updating")
          : target
            ? `${title} · ${target}${props.updateAvailable?.channel === "beta" ? " (beta)" : ""}`
            : title;
    });
    function UpdateAction() {
      return (
        <button
          ref={sidebarAttentionFocusRef()}
          class={[
            "sidebar-update-card__action",
            { "sidebar-update-card__action--busy": busy() || checking() },
          ]}
          type="button"
          aria-disabled={canUpdate() ? undefined : "true"}
          disabled={busy() || checking()}
          aria-busy={checking() ? "true" : "false"}
          onClick={() => void startUpdate()}
        >
          <span class="sidebar-update-card__icon" aria-hidden="true">
            <Icon name={busy() || checking() ? "refresh" : "download"} />
          </span>
          <span
            class="sidebar-update-card__text"
            role={countdownActive() ? "timer" : undefined}
            aria-live={countdownActive() ? "off" : undefined}
          >
            {checking() ? t("updates.sidebar.checking") : text()}
          </span>
        </button>
      );
    }
    // An outcome with nothing left to act on is the whole card.
    return (
      <Show when={Boolean(props.statusBanner || actionable())}>
        <div
          class="sidebar-update-card"
          role={campaign() ? undefined : "status"}
          aria-live={campaign() ? undefined : "polite"}
        >
          {renderStatus()}
          <Show when={!actionable() && props.statusBanner?.source === "read"}>
            <button
              ref={sidebarAttentionFocusRef()}
              type="button"
              class="sidebar-update-card__review"
              disabled={checking() || props.connected === false}
              onClick={() => void checkTarget()}
            >
              {checking() ? t("updates.sidebar.checking") : t("connection.retryNow")}
            </button>
          </Show>
          <Show when={actionable()}>
            <div class="sidebar-update-card__actions">
              <Show
                when={canUpdate()}
                fallback={
                  <openclaw-tooltip open-on-click prop:content={t("updates.adminRequiredTooltip")}>
                    <UpdateAction />
                  </openclaw-tooltip>
                }
              >
                <UpdateAction />
              </Show>
              <HoldUpdate />
            </div>
          </Show>
          <Show when={props.statusBanner}>
            <button
              ref={sidebarAttentionFocusRef()}
              class="sidebar-update-card__review"
              type="button"
              onClick={() => props.onReviewUpdate?.()}
            >
              {t("updates.reviewUpdate")}
            </button>
          </Show>
          <Show when={actionable() && !busy() && !checking() && latest(targetReady)}>
            <UpdateGitRevisions
              schedule={props.updateSchedule}
              updateAvailable={props.updateAvailable}
              compareLinkRef={sidebarAttentionFocusRef()}
            />
          </Show>
        </div>
      </Show>
    );
  }

  function Card() {
    // Branch components retain their controls while the current run publishes progress.
    return (
      <Show
        when={props.refreshRequired}
        fallback={
          <Show
            when={leadingRun()}
            fallback={
              <>
                <AvailableCard />
                <Show when={finishedRunBehindRestart()}>
                  {(run) => <RecordedRunCard run={run()} beside />}
                </Show>
              </>
            }
          >
            {(current) => <RecordedRunCard run={current()} />}
          </Show>
        }
      >
        <RefreshCard />
      </Show>
    );
  }

  return (
    <openclaw-sidebar-update-card
      ref={(element) => (host = element)}
      style="display: contents"
      class={props.class}
      data-attention-kind={props["data-attention-kind"]}
    >
      <Show when={props.compact} fallback={<Card />}>
        <CompactCard />
      </Show>
    </openclaw-sidebar-update-card>
  );
}
