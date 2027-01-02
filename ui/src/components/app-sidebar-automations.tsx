import { GatewayProtocolRequestError } from "@openclaw/gateway-client/browser";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, For, latest, onSettled, Show } from "solid-js";
import type { CronCompactJob } from "../api/types.ts";
import { pathForRoute } from "../app-route-paths.ts";
import { gatewayPresentationScope } from "../app/gateway-presentation-scope.ts";
import { readGatewayOperatorAccess } from "../app/operator-access.ts";
import { registerCronEnglish } from "../i18n/locales/en-cron.ts";
import { hasMissedCronDelivery } from "../lib/cron-status.ts";
import { automationGroups } from "../lib/cron/automation-groups.ts";
import { automationsFilter } from "../lib/cron/automations-filter.ts";
import { isCronInventoryInvalidation } from "../lib/cron/inventory-connection.ts";
import { readCronInventory } from "../lib/cron/inventory.ts";
import {
  forgetLoadedCronJobs,
  loadedCronJobs,
  subscribeSignInRefused,
} from "../lib/cron/loaded-jobs.ts";
import { formatUiError } from "../lib/format-error.ts";
import { createCompactMsFormatter, createMsFormatter } from "../lib/format.ts";
import { canCallGatewayMethod } from "../lib/gateway-methods.ts";
import { handleContextMenuEvent } from "../lib/keyboard-shortcuts.ts";
import { handleNavigationClick } from "../lib/navigation-click.ts";
import { formatCronCadence } from "../lib/presenter.ts";
import { projectGateway } from "../lib/reactive/application.ts";
import { useApplication } from "../lib/reactive/context.ts";
import { registerEnglishCatalog, t } from "../lib/reactive/i18n.ts";
import { createDocumentVisibility } from "../lib/reactive/platform.ts";
import { projectOwner } from "../lib/reactive/projection.ts";
import { createSectionItemsSource, sectionLocation } from "../lib/section-navigation.ts";
import { resolveSessionNavigationAgentId } from "../lib/sessions/route-navigation.ts";
import { normalizeAgentId } from "../lib/sessions/session-key.ts";
import type { AppSidebarRenderHost } from "./app-sidebar-render.tsx";
import { AutomationRowMenu, type AutomationMenuPoint } from "./automation-row-menu.tsx";
import { SidebarListGroup } from "./sidebar-list-group.tsx";
import { Icon } from "./solid/icon.tsx";
import { InlineAlert } from "./solid/inline-alert.tsx";

registerEnglishCatalog(registerCronEnglish);

const formatLastRun = createCompactMsFormatter();
const formatTimeToday = createMsFormatter({ hour: "numeric", minute: "2-digit" });
const formatLaterDay = createMsFormatter({ month: "short", day: "numeric" });

const sidebarGroups = ["attention", "results", ...automationGroups] as const;
type SidebarGroup = (typeof sidebarGroups)[number];

function automationByline(job: CronCompactJob, group: SidebarGroup): string {
  if (group === "results") {
    return job.lastMeaningfulResult?.summary ?? "";
  }
  const delivery =
    (job.enabled || group === "history") &&
    job.runningAtMs === undefined &&
    hasMissedCronDelivery(job)
      ? t("cron.runs.deliveryNotDelivered")
      : undefined;
  if (group === "history") {
    const last =
      job.lastRunAtMs == null
        ? t("cron.form.noNextRun")
        : t("cron.jobState.lastRunAt", { at: formatLastRun(job.lastRunAtMs) });
    return [delivery, last].filter(Boolean).join(" · ");
  }
  const cadence = job.schedule ? formatCronCadence({ schedule: job.schedule }) : undefined;
  const nextMs = job.enabled ? job.nextRunAtMs : undefined;
  const next = !job.enabled
    ? t("cron.tabs.paused")
    : job.runningAtMs !== undefined
      ? t("cron.runs.runStatusRunning")
      : nextMs
        ? new Date(nextMs).toDateString() === new Date().toDateString()
          ? t("cron.scheduleLabel.today", { time: formatTimeToday(nextMs) })
          : formatLaterDay(nextMs)
        : undefined;
  return [delivery, next, cadence].filter(Boolean).join(" · ");
}

export function createCronInventory(agentId: () => string | null = () => null) {
  const app = useApplication();
  const gateway = projectGateway(app.gateway);
  const [revision, setRevision] = createSignal(0);
  onSettled(() =>
    app.gateway.subscribeEvents((event) => {
      if (event.event === "cron" || isCronInventoryInvalidation(event)) {
        setRevision((value) => value + 1);
      }
    }),
  );
  onSettled(() => subscribeSignInRefused(() => setRevision((value) => value + 1)));
  const visible = createDocumentVisibility();
  type Inventory = { jobs: CronCompactJob[]; error: string | null; pending?: boolean };
  const inventory = createMemo(async (): Promise<Inventory> => {
    revision();
    gateway.revision();
    const scope = agentId();
    const snapshot = app.gateway.snapshot;
    const key = `${gatewayPresentationScope(app.gateway).key}:${scope ?? ""}`;
    const retained = (error: string | null = null): Inventory => {
      const jobs = loadedCronJobs(app.gateway).get(key);
      return { jobs: jobs ?? [], error, pending: !jobs && !error };
    };
    if (snapshot.phase !== "connected") {
      return retained();
    }
    if (!snapshot.client || !canCallGatewayMethod(snapshot, "cron.list", "operator.read")) {
      return { jobs: [], error: null };
    }
    if (!visible()) {
      return retained();
    }
    const loaded = loadedCronJobs(app.gateway);
    const rows: CronCompactJob[] = [];
    let offset = 0;
    try {
      while (true) {
        const page = await readCronInventory(snapshot.client, {
          includeDisabled: true,
          compact: true,
          limit: 200,
          offset,
          sortBy: "name",
          sortDir: "asc",
          ...(scope ? { agentId: scope } : {}),
        });
        rows.push(...page.jobs);
        if (!page.hasMore || !page.nextOffset || page.nextOffset <= offset) {
          loaded.set(key, rows);
          return { jobs: rows, error: null };
        }
        offset = page.nextOffset;
      }
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") {
        return retained();
      }
      if (
        error instanceof GatewayProtocolRequestError &&
        !error.retryable &&
        asOptionalRecord(error.details)?.code !== "unavailable"
      ) {
        forgetLoadedCronJobs(app.gateway);
      }
      return retained(formatUiError(error));
    }
  });
  return { app, inventory, retry: () => setRevision((value) => value + 1) };
}

export function SidebarAutomations(props: {
  host: Pick<AppSidebarRenderHost, "basePath" | "activeRouteId" | "onNavigate">;
  offline?: JSX.Element;
}): JSX.Element {
  const { app, inventory, retry } = createCronInventory();
  const gateway = projectGateway(app.gateway);
  const scoped = createMemo(() => {
    const filterAgentId = automationsFilter().agentId;
    const agentId =
      filterAgentId === null
        ? null
        : normalizeAgentId(filterAgentId ?? resolveSessionNavigationAgentId(app));
    const defaultAgentId = app.agents.state.agentsList?.defaultId;
    return inventory().jobs.filter(
      (job) =>
        agentId === null ||
        ("effectiveAgentId" in job
          ? job.effectiveAgentId === agentId
          : normalizeAgentId(job.agentId ?? defaultAgentId ?? agentId) === agentId),
    );
  });
  const listed = createMemo(
    () => {
      const { pending, error } = inventory();
      if (pending) {
        return undefined;
      }
      return (
        Boolean(error) || typeof automationsFilter().agentId === "string" || scoped().length > 0
      );
    },
    { loadingValue: undefined },
  );
  createSectionItemsSource("automations", () => latest(listed));
  const shown = createMemo(() => {
    const filter = automationsFilter();
    const direction = filter.sortDir === "desc" ? -1 : 1;
    return scoped()
      .filter(
        (job) =>
          (filter.scheduleKind === "all" || job.scheduleKind === filter.scheduleKind) &&
          (filter.lastRun === "all" || (job.lastRunStatus ?? "unknown") === filter.lastRun) &&
          (filter.trigger === "all" || (filter.trigger === "conditional") === Boolean(job.trigger)),
      )
      .toSorted((left, right) => {
        if (filter.sort === "name") {
          return (
            direction *
            (left.displayName ?? left.name).localeCompare(right.displayName ?? right.name)
          );
        }
        const leftMs = left[filter.sort];
        const rightMs = right[filter.sort];
        return leftMs == null || rightMs == null
          ? Number(leftMs == null) - Number(rightMs == null)
          : direction * (leftMs - rightMs);
      });
  });
  const failedOrStopped = (job: CronCompactJob) =>
    job.autoDisabled || job.lastRunStatus === "error";
  const failing = (job: CronCompactJob) =>
    failedOrStopped(job) || (job.enabled && hasMissedCronDelivery(job));
  const attention = projectOwner(app.sidebarAttention, (owner) => owner);
  const unread = (job: CronCompactJob) =>
    !failing(job) &&
    job.lastMeaningfulResult !== undefined &&
    !attention.read().isAutomationResultRead(job.id, job.lastMeaningfulResult.atMs);
  const groups = createMemo(() => {
    const rows: Record<SidebarGroup, CronCompactJob[]> = {
      attention: [],
      results: [],
      active: [],
      paused: [],
      history: [],
    };
    const status = automationsFilter().status;
    for (const job of shown()) {
      const group = job.enabled ? "active" : job.oneShotEnded ? "history" : "paused";
      if (status === "all" || status === group) {
        rows[
          group !== "history" && failing(job) ? "attention" : unread(job) ? "results" : group
        ].push(job);
      }
    }
    return rows;
  });
  const opened = () =>
    new URLSearchParams(sectionLocation(app.gateway, "automations")?.options.search ?? "");
  const openedJob = () => opened().get("job");
  const activityCurrent = () => props.host.activeRouteId === "cron" && opened().has("activity");
  const cronPath = () => pathForRoute("cron", props.host.basePath);
  const jobSearch = (job: CronCompactJob) => `?job=${encodeURIComponent(job.id)}`;
  const openJob = (job: CronCompactJob) =>
    props.host.onNavigate?.("cron", { search: jobSearch(job) });
  const groupFailureIndicator = (jobs: CronCompactJob[], open: () => void) => {
    const job = jobs.find(failedOrStopped);
    const label = job && `${t("common.failed")} · ${job.displayName ?? job.name}`;
    return job ? (
      <a
        class="sidebar-session-group-status"
        href={`${cronPath()}${jobSearch(job)}`}
        aria-label={label}
        title={label}
        onClick={(event) =>
          handleNavigationClick(event, () => {
            open();
            openJob(job);
          })
        }
      >
        <span
          class="sidebar-session-group-attention sidebar-session-group-attention--danger"
          aria-hidden="true"
        />
      </a>
    ) : undefined;
  };
  const [menu, setMenu] = createSignal<AutomationMenuPoint | null>(null);
  const Row = (row: { job: CronCompactJob; group: SidebarGroup }) => {
    const current = () => props.host.activeRouteId === "cron" && openedJob() === row.job.id;
    let link: HTMLAnchorElement;
    let hold: ReturnType<typeof setTimeout> | undefined;
    let startX = 0,
      startY = 0,
      held = false;
    const cancelHold = () => {
      clearTimeout(hold);
      hold = undefined;
    };
    onSettled(() => cancelHold);
    const open = (event: MouseEvent | KeyboardEvent) =>
      handleContextMenuEvent(event, link, (anchor, x, y) => {
        cancelHold();
        if (!held) {
          setMenu({ id: row.job.id, anchor: anchor ?? link, x, y });
        }
      });
    return (
      <div class="sidebar-automations__item" onContextMenu={open} onKeyDown={open}>
        <a
          ref={(el) => (link = el)}
          class={[
            "nav-item sidebar-automations__row",
            {
              "nav-item--active": current(),
              "sidebar-automations__row--menu-open": menu()?.id === row.job.id,
            },
          ]}
          href={`${cronPath()}${jobSearch(row.job)}`}
          aria-current={current() ? "page" : undefined}
          onPointerDown={(event) => {
            held = false;
            cancelHold();
            if (event.pointerType !== "touch" || !event.isPrimary) {
              return;
            }
            startX = event.clientX;
            startY = event.clientY;
            hold = setTimeout(() => {
              held = true;
              setMenu({ id: row.job.id, anchor: link, x: startX, y: startY });
            }, 500);
          }}
          onPointerMove={(event) => {
            if (
              hold !== undefined &&
              Math.hypot(event.clientX - startX, event.clientY - startY) > 8
            ) {
              cancelHold();
            }
          }}
          onPointerUp={cancelHold}
          onPointerCancel={cancelHold}
          onClick={(event) => {
            if (held || menu()?.id === row.job.id) {
              event.preventDefault();
              held = false;
              return;
            }
            handleNavigationClick(event, () => openJob(row.job));
          }}
        >
          <span class="sidebar-automations__copy sidebar-row-copy">
            <span class="sidebar-automations__name text-ellipsis">
              {row.job.displayName ?? row.job.name}
            </span>
            <span class="sidebar-automations__byline sidebar-row-byline text-ellipsis">
              {[
                row.job.reauthorizationRequired && t("cron.attention.reauthorizationRequired"),
                automationByline(row.job, row.group),
              ]
                .filter(Boolean)
                .join(" · ")}
            </span>
          </span>
          <Show
            when={row.job.runningAtMs === undefined}
            fallback={<span class="session-run-spinner" aria-hidden="true" />}
          >
            <Show when={failedOrStopped(row.job)}>
              <span
                class="sidebar-automations__failed"
                role="img"
                aria-label={t("common.failed")}
              />
            </Show>
          </Show>
        </a>
        <button
          type="button"
          class="session-action sidebar-automations__more"
          aria-haspopup="menu"
          aria-label={t("cron.actions.moreJob", { name: row.job.displayName ?? row.job.name })}
          aria-expanded={menu()?.id === row.job.id ? "true" : "false"}
          onClick={(event) => {
            const anchor = event.currentTarget;
            const rect = anchor.getBoundingClientRect();
            setMenu(
              menu()?.id === row.job.id
                ? null
                : { id: row.job.id, anchor, x: rect.left, y: rect.bottom },
            );
          }}
        >
          <Icon name="moreHorizontal" />
        </button>
      </div>
    );
  };
  return (
    <nav class="sidebar-automations" aria-label={t("tabs.cron")}>
      <Show when={inventory().error}>
        {(error) => (
          <InlineAlert
            tone="danger"
            action={
              <button type="button" class="btn btn--sm" onClick={retry}>
                {t("common.retry")}
              </button>
            }
          >
            {error()}
          </InlineAlert>
        )}
      </Show>
      <Show when={readGatewayOperatorAccess(gateway.read().snapshot).canAdmin}>
        <a
          class="nav-item sidebar-automations__new"
          href={`${cronPath()}?new`}
          onClick={(event) =>
            handleNavigationClick(event, () => props.host.onNavigate?.("cron", { search: "?new" }))
          }
        >
          <span class="nav-item__icon" aria-hidden="true">
            <Icon name="plus" />
          </span>
          <span class="nav-item__text">{t("cron.list.newTask")}</span>
        </a>
      </Show>
      <a
        class={["nav-item", { "nav-item--active": activityCurrent() }]}
        href={`${cronPath()}?activity`}
        aria-current={activityCurrent() ? "page" : undefined}
        onClick={(event) =>
          handleNavigationClick(event, () =>
            props.host.onNavigate?.("cron", { search: "?activity" }),
          )
        }
      >
        <span class="nav-item__icon" aria-hidden="true">
          <Icon name="activity" />
        </span>
        <span class="nav-item__text">{t("cron.list.runHistory")}</span>
      </a>
      <Show
        when={
          gateway.read().snapshot.phase !== "connected" &&
          sidebarGroups.every((group) => groups()[group].length === 0)
        }
      >
        {props.offline}
      </Show>
      <For each={sidebarGroups}>
        {(group) => {
          const [open, setOpen] = createSignal(group !== "paused" && group !== "history");
          const filtered = () => automationsFilter().status === group;
          const [shownOpen, setShownOpen] = createSignal(() => filtered() || open());
          return (
            <Show when={groups()[group].length > 0}>
              <SidebarListGroup
                label={
                  group === "attention"
                    ? t("chat.sessionDetails.automationAttention")
                    : group === "results"
                      ? t("cron.list.unread")
                      : t(`cron.tabs.${group}`)
                }
                indicator={
                  group === "attention" ? undefined : group === "results" ? (
                    <span class="sidebar-session-group-count">{groups().results.length}</span>
                  ) : (
                    groupFailureIndicator(groups()[group], () =>
                      (filtered() ? setShownOpen : setOpen)(true),
                    )
                  )
                }
                open={shownOpen()}
                onToggle={() => (filtered() ? setShownOpen : setOpen)(!shownOpen())}
              >
                <For each={groups()[group]} keyed={(job) => job.id}>
                  {(job) => <Row job={job()} group={group} />}
                </For>
              </SidebarListGroup>
            </Show>
          );
        }}
      </For>
      <Show when={menu()} keyed>
        {(point) => {
          const job = () => shown().find((item) => item.id === point.id);
          return (
            <Show when={job()}>
              {(listedJob) => (
                <AutomationRowMenu
                  point={point}
                  job={listedJob()}
                  unread={unread(listedJob())}
                  currentJob={() => inventory().jobs.find((item) => item.id === point.id)}
                  navigate={(search) => props.host.onNavigate?.("cron", { search })}
                  onRemoved={() => {
                    if (openedJob() === point.id) {
                      props.host.onNavigate?.("cron", { search: "?activity" });
                    }
                  }}
                  onClose={() => setMenu((current) => (current === point ? null : current))}
                />
              )}
            </Show>
          );
        }}
      </Show>
    </nav>
  );
}
