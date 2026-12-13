import { createMemo, createSignal, createUniqueId, For, onSettled, Show } from "solid-js";
import { pathForRoute } from "../../../app-route-paths.ts";
import { AutomationCard, AutomationCardClock } from "../../../components/automation-card.tsx";
import type { IconName } from "../../../components/icon-data.ts";
import { iconButtonClass, ROW_GLYPH_STROKE } from "../../../components/solid/icon-button.tsx";
import { Icon, sessionIcon } from "../../../components/solid/icon.tsx";
import { Menu, type MenuItem } from "../../../components/solid/menu.tsx";
import { registerChatSessionOptionalEnglish } from "../../../i18n/locales/en-chat-session-optional.ts";
import { registerCronEnglish } from "../../../i18n/locales/en-cron.ts";
import type { AutomationCreationCardPlan } from "../../../lib/chat/automation-creation-card.ts";
import {
  cronRunNotStartedMessage,
  isCronRunNotStartedNotice,
} from "../../../lib/cron/run-feedback.ts";
import { automationCardSchedule } from "../../../lib/cron/session-automation-schedule.ts";
import {
  watchCronJobDefinition,
  type CronJobObservation,
} from "../../../lib/cron/watch-job-definition.ts";
import { formatUiError } from "../../../lib/format-error.ts";
import { handleNavigationClick } from "../../../lib/navigation-click.ts";
import { useOptionalApplication } from "../../../lib/reactive/context.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import { showToast } from "../../../lib/toast.ts";
import "../../../styles/chat/created-automations.css";

registerEnglishCatalog(registerChatSessionOptionalEnglish);
registerEnglishCatalog(registerCronEnglish);

function LiveAutomation(props: { jobId: string; name: string }) {
  const app = useOptionalApplication();
  const [state, publish] = createSignal<CronJobObservation>({
    loading: Boolean(app),
    writable: false,
  });
  let watch: ReturnType<typeof watchCronJobDefinition> | undefined;
  onSettled(() => {
    if (app) {
      const observer = watchCronJobDefinition(app.gateway, props.jobId, publish, {
        reuseForChat: true,
      });
      watch = observer;
      return () => observer.dispose();
    }
    return undefined;
  });
  const job = createMemo(() => state().job);
  const name = () => job()?.displayName ?? job()?.name ?? props.name;
  const schedule = createMemo(() => {
    const value = job()?.schedule;
    return value ? automationCardSchedule(value) : "";
  });
  const search = () => `?${new URLSearchParams({ job: props.jobId, tab: "settings" })}`;
  const href = () => pathForRoute("cron", app?.basePath ?? "") + search();
  const open = () => app?.navigate("cron", { search: search() });
  const menuId = createUniqueId();
  // The optimistic target shows while the write is in flight.
  const enabled = (saved: { enabled: boolean }) => state().saving ?? saved.enabled;
  const menuItem = (id: string, label: string, icon: IconName, rest: Partial<MenuItem> = {}) =>
    ({
      id,
      label,
      class: "session-menu__item",
      icon: (
        <span class="session-menu__icon" aria-hidden="true">
          <Icon name={icon} />
        </span>
      ),
      content: <span class="session-menu__text">{label}</span>,
      ...rest,
    }) satisfies MenuItem;
  const menuItems = (saved: NonNullable<CronJobObservation["job"]>): MenuItem[] => {
    const locked = !state().writable;
    const active = enabled(saved);
    return [
      menuItem(
        "toggle",
        t(active ? "chat.sessionAutomation.pause" : "chat.sessionAutomation.resume"),
        active ? "pause" : "play",
        { disabled: locked || state().saving !== undefined },
      ),
      // A paused script copy must be reviewed and resumed before it may run.
      ...(saved.enabled || saved.payloadSource?.kind !== "scriptCopy"
        ? [
            menuItem("run", t("cron.actions.runNow"), "zap", {
              disabled: locked || state().running,
            }),
          ]
        : []),
      menuItem("open", t("chat.sessionAutomation.open"), "arrowUpRight", { href: href() }),
    ];
  };
  const runNow = () => {
    const runName = name();
    void watch?.run()?.then(
      (result) => {
        if (!result.ok || ("ran" in result && !result.ran)) {
          showToast({
            severity: isCronRunNotStartedNotice(result) ? "info" : "error",
            message: cronRunNotStartedMessage(result),
          });
        } else {
          showToast({
            severity: "success",
            message: t("chat.sessionAutomation.runStarted", { name: runName }),
          });
        }
      },
      (error: unknown) => showToast({ severity: "error", message: formatUiError(error) }),
    );
  };
  return (
    <>
      <Show
        when={job()}
        fallback={
          <>
            <div class="automation-card__copy chat-created-automations__copy" role="status">
              <strong>{props.name}</strong>
              <small>
                {t(
                  state().readFailure === "not-found"
                    ? "chat.sessionAutomation.removed"
                    : state().loading
                      ? "chat.sessionAutomation.created"
                      : "chat.sessionAutomation.unavailable",
                )}
              </small>
            </div>
            <span class="chat-created-automations__action">
              <Show when={state().readFailure === "retryable" && !state().loading}>
                <button
                  type="button"
                  class="chat-created-automations__retry"
                  aria-label={t("common.retry")}
                  title={t("common.retry")}
                  onClick={() => void watch?.retry()}
                >
                  <Icon name="refresh" />
                </button>
              </Show>
            </span>
          </>
        }
      >
        {(loaded) => (
          <>
            <a
              class="automation-card__copy chat-created-automations__copy chat-created-automations__link"
              href={href()}
              onClick={(event) => app && handleNavigationClick(event, open)}
            >
              <strong>{name()}</strong>
              <small>
                {enabled(loaded())
                  ? schedule()
                  : schedule()
                    ? t("chat.sessionAutomation.pausedSchedule", { schedule: schedule() })
                    : t("cron.detail.paused")}
              </small>
            </a>
            <span class="chat-created-automations__action">
              <Menu
                lazy="while-open"
                id={`chat-automation-${menuId}`}
                class="chat-created-automations__menu"
                label={t("cron.actions.moreJob", { name: name() })}
                triggerClass={[
                  iconButtonClass({ size: 28, glyph: "row" }),
                  "chat-created-automations__menu-trigger",
                ]}
                triggerAttributes={{ title: t("cron.actions.moreJob", { name: name() }) }}
                trigger={sessionIcon("moreHorizontal", 12, ROW_GLYPH_STROKE)}
                placement="bottom-end"
                items={menuItems(loaded())}
                onSelect={(item) => {
                  if (item.id === "toggle") {
                    watch?.setEnabled(!enabled(loaded()));
                  } else if (item.id === "run") {
                    runNow();
                  }
                }}
                onNavigate={open}
              />
            </span>
          </>
        )}
      </Show>
      {state().error && (
        <small class="chat-created-automations__error" role="alert">
          {state().error}
        </small>
      )}
    </>
  );
}

export function ChatCreatedAutomations(props: { plan: AutomationCreationCardPlan }) {
  const single = () => !props.plan.grouped;
  return (
    <AutomationCard
      class={
        single()
          ? "chat-created-automations chat-created-automations--single"
          : "chat-created-automations"
      }
      label={t("chat.sessionDetails.automations")}
    >
      <Show when={!single()}>
        <h3 class="chat-created-automations__heading">
          <AutomationCardClock class="chat-created-automations__clock" />
          {t("chat.sessionDetails.automations")}
        </h3>
      </Show>
      <ul class="chat-created-automations__rows" role="list">
        <For each={props.plan.rows} keyed={(row) => row.jobId}>
          {(row) => (
            <li
              class="chat-created-automations__row"
              data-slot-id={row().slotId}
              data-job-id={row().jobId}
            >
              <Show when={single()}>
                <AutomationCardClock class="chat-created-automations__clock" tile />
              </Show>
              <LiveAutomation jobId={row().jobId} name={row().name} />
            </li>
          )}
        </For>
      </ul>
    </AutomationCard>
  );
}
