import { Errored, For, Loading, Show, createMemo, createUniqueId, latest } from "solid-js";
import { Icon } from "../../components/solid/icon.tsx";
import { MenuHeading } from "../../components/solid/menu-heading.tsx";
import { Menu, type MenuEntry, type MenuItem } from "../../components/solid/menu.tsx";
import { MiddleTruncated, splitEnd } from "../../components/solid/middle-truncated.tsx";
import { registerSystemsEnglish } from "../../i18n/locales/en-systems.ts";
import { prettifyPlatform } from "../../lib/platform-label.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { createPendingFocus } from "../../lib/reactive/pending-focus.ts";
import { projectOwner } from "../../lib/reactive/projection.ts";
import { defineSolidBridge, type SolidBridgeElement } from "../../lib/solid-bridge.ts";
import type { SystemsInventoryRow } from "./systems-data.ts";
import { busyPercent, isMachine, workerHostId } from "./systems-fleet.ts";
import { createSystemsRead } from "./systems-read.ts";
import "../../styles/systems.css";
import {
  SYSTEMS_OVERVIEW_ID,
  type Systems,
  type SystemsSortMode,
  type SystemsStatusFilter,
} from "./systems-state.ts";
import { systemMeasurements } from "./systems-telemetry.ts";

registerEnglishCatalog(registerSystemsEnglish);

const sortOptions = [
  { value: "name", labelKey: "systems.alphabetical" },
  { value: "online-first", labelKey: "systems.onlineFirst" },
  { value: "offline-first", labelKey: "systems.offlineFirst" },
] as const satisfies ReadonlyArray<{ value: SystemsSortMode; labelKey: string }>;
const statusOptions = [
  { value: "all", labelKey: "systems.all" },
  { value: "online", labelKey: "systems.online" },
  { value: "offline", labelKey: "systems.offline" },
] as const satisfies ReadonlyArray<{ value: SystemsStatusFilter; labelKey: string }>;

export function systemName(row: SystemsInventoryRow): string {
  const named =
    row.gatewaySystemInfo?.machineName ?? row.environment.label ?? row.node?.displayName;
  if (named) {
    return named;
  }
  if (row.environment.id === "gateway") {
    return t("systems.host");
  }
  const worker = row.environment.worker;
  if (worker?.profileId) {
    return `${worker.providerId} · ${worker.profileId}`;
  }
  return row.environment.id;
}

export function repeatedSystemNames(rows: readonly SystemsInventoryRow[]): ReadonlySet<string> {
  const names = rows.map(systemName);
  return new Set(names.filter((name, index) => names.indexOf(name) !== index));
}

function shortId(id: string): string {
  return id.slice(id.lastIndexOf(":") + 1, id.lastIndexOf(":") + 7);
}

function systemKind(row: SystemsInventoryRow): "host" | "worker" | "node" | "device" {
  if (row.environment.id === "gateway") {
    return "host";
  }
  if (row.environment.type === "node") {
    return "node";
  }
  return row.environment.worker && row.environment.worker.providerId !== "device"
    ? "worker"
    : "device";
}

export function systemKindLabel(row: SystemsInventoryRow): string {
  const kind = systemKind(row);
  const profile = row.environment.worker?.profileId;
  return kind === "worker" && profile
    ? t("systems.cloudProfile", { profile })
    : t("systems." + kind);
}

export function isSshMachine(row: SystemsInventoryRow): boolean {
  return row.environment.id.startsWith("node:ssh:");
}

export function systemStatus(row: SystemsInventoryRow): string {
  if (isSshMachine(row)) {
    return t("systems.onDemand");
  }
  return t(
    row.environment.status === "available"
      ? "systems.online"
      : row.environment.status === "unavailable"
        ? "systems.offline"
        : "systems.statuses." + row.environment.status,
  );
}

export function systemPlatform(row: SystemsInventoryRow): string | undefined {
  if (isSshMachine(row)) {
    return t("systems.onDemand");
  }
  const platform = row.gatewaySystemInfo?.osLabel ?? row.environment.platform ?? row.node?.platform;
  return platform ? prettifyPlatform(platform, row.node?.deviceFamily) : undefined;
}

type SystemsSidebarProps = { controller?: Systems };
function SystemsSidebarContent(props: SystemsSidebarProps) {
  const projection = createMemo(() =>
    props.controller ? projectOwner(props.controller, (value) => value) : null,
  );
  const controller = () => projection()?.read();
  return (
    <Show when={controller()?.current()}>
      <SystemsInventory controller={controller()!} />
    </Show>
  );
}
function SystemsInventory(props: { controller: Systems }) {
  const menuId = createUniqueId();
  const controller = () => props.controller;
  const inventoryRead = createSystemsRead(() => controller().inventoryRead);
  const readStatus = () => {
    latest(inventoryRead.read);
    return null;
  };
  const query = createMemo(() =>
    controller().state.query.trim().toLocaleLowerCase().normalize("NFC"),
  );
  const repeatedNames = createMemo(() => repeatedSystemNames(controller().state.rows));
  const rows = createMemo(() => {
    const sortMode = controller().state.sortMode;
    return controller()
      .state.rows.filter((row) => {
        const matchesStatus =
          controller().state.statusFilter === "all" ||
          (!isSshMachine(row) &&
            row.environment.status ===
              (controller().state.statusFilter === "online" ? "available" : "unavailable"));
        return (
          matchesStatus &&
          [
            systemName(row),
            row.environment.id,
            systemPlatform(row) ?? "",
            row.environment.platform ?? row.node?.platform ?? "",
          ].some((value) => value.toLocaleLowerCase().normalize("NFC").includes(query()))
        );
      })
      .toSorted((a, b) => {
        if (sortMode !== "name") {
          const firstStatus = sortMode === "online-first" ? "available" : "unavailable";
          const statusOrder =
            Number(b.environment.status === firstStatus) -
            Number(a.environment.status === firstStatus);
          if (statusOrder) {
            return statusOrder;
          }
        }
        return (
          systemName(a).localeCompare(systemName(b), undefined, {
            numeric: true,
            sensitivity: "base",
          }) || a.environment.id.localeCompare(b.environment.id)
        );
      });
  });
  let list: HTMLDivElement;
  let search: HTMLInputElement;
  createPendingFocus(
    () => {
      rows();
      const button = list?.ownerDocument.activeElement;
      if (!(button instanceof HTMLButtonElement) || !list.contains(button)) {
        return null;
      }
      return {
        button,
        removed:
          button.dataset.systemId !== undefined &&
          !controller().state.rows.some((row) => row.environment.id === button.dataset.systemId),
        neighbors: [button.nextElementSibling, button.previousElementSibling],
      };
    },
    {
      requested: (target) =>
        Boolean(
          target &&
          (target.removed || list.contains(target.button)) &&
          list.ownerDocument.activeElement === list.ownerDocument.body,
        ),
      focus: (target) => {
        if (!target) {
          return;
        }
        if (list.contains(target.button)) {
          target.button.focus({ preventScroll: true });
          return;
        }
        const neighbor = target.neighbors.find(
          (element): element is HTMLButtonElement =>
            element instanceof HTMLButtonElement && list.contains(element),
        );
        (neighbor ?? search).focus();
      },
    },
  );
  const filterItem = (
    prefix: "sort" | "status",
    option: { value: string; labelKey: string },
    checked: boolean,
  ): MenuItem => ({
    id: `${prefix}:${option.value}`,
    label: t(option.labelKey),
    type: "radio",
    checked,
    class: "sidebar-session-sort-menu__item",
    content: <span class="session-menu__text">{t(option.labelKey)}</span>,
    details: (
      <span class="session-menu__check" aria-hidden="true">
        {checked ? <Icon name="check" /> : null}
      </span>
    ),
  });
  const filterItems = createMemo((): readonly MenuEntry[] => [
    {
      kind: "content",
      id: "sort-heading",
      content: <MenuHeading label={t("systems.sortBy")} />,
    },
    ...sortOptions.map((option) =>
      filterItem("sort", option, controller().state.sortMode === option.value),
    ),
    {
      kind: "content",
      id: "status-heading",
      content: (
        <>
          <div class="session-menu__separator" role="separator" />
          <MenuHeading label={t("systems.status")} />
        </>
      ),
    },
    ...statusOptions.map((option) =>
      filterItem("status", option, controller().state.statusFilter === option.value),
    ),
  ]);
  const renderRow = (row: () => SystemsInventoryRow) => {
    const online = () => row().environment.status === "available";
    const platform = createMemo(() => systemPlatform(row()));
    const status = () => systemStatus(row());
    const busy = () => (online() ? busyPercent(row()) : undefined);
    const repeated = () => repeatedNames().has(systemName(row()));
    return (
      <button
        class="systems-machine systems-focus"
        type="button"
        data-status={row().environment.status}
        data-system-id={row().environment.id}
        aria-pressed={row().environment.id === controller().state.selectedId ? "true" : "false"}
        aria-description={
          platform() && platform() !== status() ? `${status()} · ${platform()}` : status()
        }
        onClick={() => controller().select(row().environment.id)}
      >
        <i
          class="systems-dot"
          data-status={isSshMachine(row()) ? "on-demand" : row().environment.status}
          aria-hidden="true"
        />
        <span class="systems-machine__text sidebar-recent-session__text">
          <MiddleTruncated class="systems-machine__name" {...splitEnd(systemName(row()))} />
          <Show when={repeated()}>
            <MiddleTruncated class="systems-machine__meta" {...splitEnd(row().environment.id)} />
          </Show>
          <span class="systems-machine__meta text-ellipsis">
            {!online()
              ? status()
              : row().environment.worker
                ? repeated()
                  ? null
                  : shortId(row().environment.id)
                : [row().environment.id === "gateway" ? t("systems.gateway") : null, platform()]
                    .filter(Boolean)
                    .join(" · ") || null}
          </span>
        </span>
        <Show when={busy() !== undefined}>
          <span class="systems-machine__busy systems-num">{busy()}%</span>
        </Show>
      </button>
    );
  };
  const machines = createMemo(() => rows().filter(isMachine));
  // Name order lists every machine together; the status sorts split online and offline groups.
  const byName = () => controller().state.sortMode === "name";
  const onlineMachines = createMemo(() =>
    byName()
      ? machines()
      : machines()
          .filter((row) => row.environment.status === "available")
          .toSorted(
            (a, b) =>
              Number(b.environment.id === "gateway") - Number(a.environment.id === "gateway"),
          ),
  );
  const offlineMachines = createMemo(() =>
    byName() ? [] : machines().filter((row) => row.environment.status !== "available"),
  );
  // Only available device folders whose machine is listed fold into it; any other worker
  // (transitional, failed, or with an unknown host) keeps its own row and status.
  const foldedHost = (row: SystemsInventoryRow) => {
    const hostId = workerHostId(row);
    return hostId && row.environment.status === "available"
      ? controller().state.rows.find((candidate) => candidate.environment.id === hostId)
      : undefined;
  };
  const workspaces = createMemo(() => {
    const byHost = new Map<SystemsInventoryRow, number>();
    for (const row of rows()) {
      const host = foldedHost(row);
      if (host) {
        byHost.set(host, (byHost.get(host) ?? 0) + 1);
      }
    }
    return [...byHost].map(([host, count]) => ({ host, count }));
  });
  const cloudWorkers = createMemo(() =>
    rows().filter((row) => !isMachine(row) && foldedHost(row) === undefined),
  );
  const fleetSummary = createMemo(() => {
    const online = controller().state.rows.filter(
      (row) => isMachine(row) && row.environment.status === "available" && !isSshMachine(row),
    );
    const cores = online.reduce(
      (total, row) => total + (systemMeasurements(row)?.cpuCount ?? 0),
      0,
    );
    return t("systems.overviewMeta", { online: String(online.length), cores: String(cores) });
  });
  const offlineFirst = () => controller().state.sortMode === "offline-first";
  const offlineGroup = () => (
    <Show when={offlineMachines().length}>
      <details
        class="systems-group systems-group--offline"
        data-group="offline"
        open={
          offlineFirst() ||
          controller().state.statusFilter === "offline" ||
          offlineMachines().some((row) => row.environment.id === controller().state.selectedId)
        }
      >
        <summary>
          <Icon name="chevronRight" />
          {t("systems.offlineGroup", { count: String(offlineMachines().length) })}
        </summary>
        <For each={offlineMachines()} keyed={(row) => row.environment.id}>
          {renderRow}
        </For>
      </details>
    </Show>
  );
  return (
    <section class="systems-sidebar" aria-label={t("systems.inventory")}>
      <div class="systems-filter">
        <span aria-hidden="true">
          <Icon name="search" />
        </span>
        <input
          type="search"
          ref={(element) => (search = element)}
          aria-label={t("systems.search")}
          placeholder={t("systems.search")}
          value={controller().state.query}
          onInput={(event) => controller().updatePresentation({ query: event.currentTarget.value })}
        />
        <Menu
          id={menuId}
          class="systems-filter-menu"
          panelClass="sidebar-session-sort-menu"
          placement="bottom-end"
          label={t("systems.filterSort")}
          triggerClass={[
            "systems-filter__sort systems-small-icon systems-focus sidebar-session-sort",
            { "sidebar-session-sort--filtered": controller().state.statusFilter !== "all" },
          ]}
          triggerAttributes={{ title: t("systems.filterSort") }}
          trigger={<Icon name="listFilter" />}
          items={filterItems()}
          onSelect={(item) => {
            const value = item.id;
            const sort = sortOptions.find((option) => value === `sort:${option.value}`);
            const status = statusOptions.find((option) => value === `status:${option.value}`);
            if (sort) {
              controller().updatePresentation({ sortMode: sort.value });
            } else if (status) {
              controller().updatePresentation({ statusFilter: status.value });
            }
          }}
        />
        <button
          type="button"
          class="systems-filter__refresh systems-small-icon systems-focus"
          aria-label={t("systems.refresh")}
          disabled={inventoryRead.pending() || !controller().connected()}
          onClick={() => void controller().refresh("manual")}
        >
          <Icon name="refresh" />
        </button>
      </div>
      <Show when={inventoryRead.receipt()} keyed>
        {(receipt) => (
          <Errored fallback={null}>
            <Loading on={receipt}>{readStatus()}</Loading>
          </Errored>
        )}
      </Show>
      <div
        ref={(element) => (list = element)}
        class="systems-sidebar__list"
        aria-busy={inventoryRead.pending() ? "true" : "false"}
      >
        {inventoryRead.pending() && !controller().state.inventory ? (
          <p class="systems-sidebar__empty" role="status">
            {t("systems.loading")}
          </p>
        ) : null}
        <Show when={controller().state.inventory !== null}>
          <button
            class="systems-machine systems-machine--overview systems-focus"
            type="button"
            aria-pressed={controller().state.selectedId === SYSTEMS_OVERVIEW_ID ? "true" : "false"}
            onClick={() => controller().select(SYSTEMS_OVERVIEW_ID)}
          >
            <span class="systems-machine__glyph" aria-hidden="true">
              <Icon name="layoutGrid" />
            </span>
            <span class="systems-machine__text sidebar-recent-session__text">
              <span class="systems-machine__name text-ellipsis">{t("systems.overview")}</span>
              <span class="systems-machine__meta text-ellipsis">{fleetSummary()}</span>
            </span>
          </button>
        </Show>
        {offlineFirst() ? offlineGroup() : null}
        <Show when={onlineMachines().length}>
          <section class="systems-group" data-group="machines">
            <h3>{t("systems.machines")}</h3>
            <For each={onlineMachines()} keyed={(row) => row.environment.id}>
              {renderRow}
            </For>
          </section>
        </Show>
        <Show when={workspaces().length}>
          <section class="systems-group" data-group="workspaces">
            <h3>{t("systems.workspaces")}</h3>
            <For each={workspaces()} keyed={(entry) => entry.host.environment.id}>
              {(entry) => (
                <button
                  class="systems-machine systems-focus"
                  type="button"
                  data-status="available"
                  aria-pressed="false"
                  onClick={() => controller().select(entry().host.environment.id)}
                >
                  <i class="systems-dot" data-status="available" aria-hidden="true" />
                  <span class="systems-machine__text sidebar-recent-session__text">
                    <MiddleTruncated
                      class="systems-machine__name"
                      {...splitEnd(
                        t(entry().count === 1 ? "systems.foldersOnOne" : "systems.foldersOn", {
                          count: String(entry().count),
                          machine: systemName(entry().host),
                        }),
                      )}
                    />
                    <span class="systems-machine__meta text-ellipsis">
                      {t("systems.workspacesHint")}
                    </span>
                  </span>
                </button>
              )}
            </For>
          </section>
        </Show>
        <Show when={cloudWorkers().length}>
          <section class="systems-group" data-group="workers">
            <h3>{t("systems.workers")}</h3>
            <For each={cloudWorkers()} keyed={(row) => row.environment.id}>
              {renderRow}
            </For>
          </section>
        </Show>
        {offlineFirst() ? null : offlineGroup()}
        {controller().state.inventory !== null && rows().length === 0 ? (
          <p class="systems-sidebar__empty">
            {t(
              query() || controller().state.statusFilter !== "all"
                ? "systems.noMatches"
                : "systems.empty",
            )}
          </p>
        ) : null}
      </div>
    </section>
  );
}

defineSolidBridge<SystemsSidebarProps>("openclaw-systems-sidebar", SystemsSidebarContent, {
  properties: { controller: { default: undefined, attribute: false } },
});

declare global {
  interface HTMLElementTagNameMap {
    "openclaw-systems-sidebar": SolidBridgeElement<SystemsSidebarProps>;
  }
}
