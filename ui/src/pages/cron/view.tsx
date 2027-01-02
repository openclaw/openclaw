import type { JSX } from "@solidjs/web";
import { lazy, Loading, Errored, Show } from "solid-js";
import { SidebarAutomations } from "../../components/app-sidebar-automations.tsx";
import { AutomationResetReview } from "../../components/automation-reset-review.tsx";
import { SidebarViewBoundary } from "../../components/sidebar-view-boundary.tsx";
import { Icon } from "../../components/solid/icon.tsx";
import { InlineAlert } from "../../components/solid/inline-alert.tsx";
import { PanelEmptyState } from "../../components/solid/panel-empty-state.tsx";
import { SettingsPage, SettingsSection } from "../../components/solid/settings-ui.tsx";
import { registerCronEnglish } from "../../i18n/locales/en-cron.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { useApplication } from "../../lib/reactive/context.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { sectionListsItems } from "../../lib/section-navigation.ts";
import { BackRow, ErrorBanner, NoticeBanner } from "./view-controls.tsx";
import { RunsSection } from "./view-runs.tsx";
import type { CronProps } from "./view-types.ts";
import "../../styles/chat/startup-layout.css";
import "../../styles/chat/text.css";
import "../../styles/cron.css";
import "../../components/tooltip.ts";
registerEnglishCatalog(registerCronEnglish);
const DetailView = lazy(() => import("./view-detail.tsx"), { export: "DetailView" });
export function CronView(props: CronProps) {
  const mode = () => (props.editingJob ? "job" : props.createOpen ? "create" : "overview");
  const canCreate = () => props.canCreate ?? props.canManage;
  const sidebarListsJobs = () => sectionListsItems("automations");
  const disconnected = () =>
    !props.connected && (props.jobs.length === 0 || !sidebarListsJobs() || props.unresolvedJob);
  const connectionLabel = () => t(`connection.${props.connectionStatus ?? "connecting"}`);
  const knownEmpty = () =>
    props.connected &&
    props.jobsLoaded &&
    !props.listError &&
    !(props.jobs.length > 0 && sidebarListsJobs());
  const initialRead = () =>
    !props.jobsLoaded &&
    (props.connected || props.gateway?.snapshot.phase === "connecting") &&
    !props.activityOpen &&
    !props.listsJobs &&
    !props.connectionStatus &&
    !props.error &&
    !props.statusError;
  const PendingDetail = () => (
    <section class="cron-page">
      <SettingsPage>
        <BackRow {...props} />
        <ErrorBanner error={props.error} statusError={props.statusError} />
        <Show when={!props.error}>
          <div
            class="skeleton"
            style={{ width: "144px", height: "20px", margin: "5px 0" }}
            role="status"
            aria-label={props.connected ? t("common.loading") : connectionLabel()}
          />
        </Show>
      </SettingsPage>
    </section>
  );
  return (
    <>
      {mode() === "overview" &&
      !props.listError &&
      (initialRead() || (props.unresolvedJob && props.connected)) ? (
        <PendingDetail />
      ) : mode() === "overview" && props.activityOpen ? (
        <ActivityView {...props} />
      ) : mode() === "overview" && props.listsJobs ? (
        <>
          <OverviewNotices {...props} />
          <PageAutomations
            offline={
              <PanelEmptyState
                icon={<Icon name="automations" />}
                heading={t("tabs.cron")}
                description={connectionLabel()}
              />
            }
          />
        </>
      ) : mode() === "overview" ? (
        <>
          <OverviewNotices {...props} />
          <div class="cron-overview-empty">
            <PanelEmptyState
              icon={<Icon name="automations" />}
              heading={t(knownEmpty() ? "cron.list.emptyTitle" : "tabs.cron")}
              description={
                disconnected() ? connectionLabel() : (props.listError ?? t("cron.list.emptyHint"))
              }
              action={
                props.listError && !disconnected() ? (
                  <button type="button" class="btn btn--sm" onClick={() => void props.onRefresh()}>
                    {t("common.retry")}
                  </button>
                ) : canCreate() || !sidebarListsJobs() ? (
                  <span class="row">
                    <Show when={canCreate()}>
                      <button
                        type="button"
                        class="btn primary btn--sm"
                        data-test-id="cron-new-task"
                        onClick={() => props.onOpenCreate()}
                      >
                        <Icon name="plus" /> {t("cron.list.newTask")}
                      </button>
                    </Show>
                    <Show when={!sidebarListsJobs()}>
                      <a class="btn btn--sm" href="?activity" data-app-route="">
                        {t("cron.list.runHistory")}
                      </a>
                    </Show>
                  </span>
                ) : undefined
              }
            />
          </div>
        </>
      ) : (
        <Errored
          fallback={(error, reset) => (
            <div role="alert">
              {formatUiError(error())}
              <button class="btn" onClick={reset}>
                {t("common.retry")}
              </button>
            </div>
          )}
        >
          <Loading fallback={<PendingDetail />}>
            <DetailView {...props} mode={mode()} />
          </Loading>
        </Errored>
      )}
    </>
  );
}

function OverviewNotices(props: CronProps) {
  return (
    <>
      <Show when={props.attached && props.connected && !props.activityOpen && props.gateway} keyed>
        {(gateway) => <AutomationResetReview gateway={gateway} />}
      </Show>
      <Show when={props.status?.enabled === false}>
        <InlineAlert
          tone="warning"
          data-test-id="cron-scheduler-banner"
          title={t("cron.list.schedulerOff")}
        >
          {t("cron.runNotStarted.stopped")}
        </InlineAlert>
      </Show>
      <ErrorBanner error={props.error} statusError={props.statusError} />
      <NoticeBanner notice={props.notice} />
    </>
  );
}

function PageAutomations(props: { offline: JSX.Element }) {
  const app = useApplication();
  return (
    <div class="cron-overview-list">
      <SidebarViewBoundary>
        <SidebarAutomations
          host={{
            basePath: app.basePath,
            activeRouteId: "cron",
            onNavigate: (route, options) => app.navigate(route, options),
          }}
          offline={props.offline}
        />
      </SidebarViewBoundary>
    </div>
  );
}

function ActivityView(props: CronProps) {
  return (
    <section class="cron-page" data-panel-mode="activity">
      <SettingsPage wide>
        <BackRow {...props} />
        <OverviewNotices {...props} />
        <SettingsSection title={t("cron.list.runHistory")}>
          <div class="cron-activity">
            <RunsSection {...props} showJobName />
          </div>
        </SettingsSection>
      </SettingsPage>
    </section>
  );
}
