import { Errored, For, Loading, Show, createMemo, createUniqueId, latest } from "solid-js";
import { Icon } from "../../components/solid/icon.tsx";
import { MenuHeading } from "../../components/solid/menu-heading.tsx";
import { Menu, type MenuEntry, type MenuItem } from "../../components/solid/menu.tsx";
import { registerSystemsEnglish } from "../../i18n/locales/en-systems.ts";
import { prettifyPlatform } from "../../lib/platform-label.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { createPendingFocus } from "../../lib/reactive/pending-focus.ts";
import { projectOwner } from "../../lib/reactive/projection.ts";
import { defineSolidBridge, type SolidBridgeElement } from "../../lib/solid-bridge.ts";
import type { SystemsInventoryRow } from "./systems-data.ts";
import { createSystemsRead } from "./systems-read.ts";
import "../../styles/systems.css";
import type { Systems, SystemsSortMode, SystemsStatusFilter } from "./systems-state.ts";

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
  if (worker) {
    // A worker is best known by the session placed on it; otherwise by its
    // provider profile, matching the chat placement label.
    const placed = row.sessions.find((relation) => relation.kind === "placement")?.session;
    if (placed) {
      return placed.displayName ?? placed.label ?? placed.key;
    }
    if (worker.profileId) {
      return `${worker.providerId} · ${worker.profileId}`;
    }
  }
  return row.environment.id;
}

export function countSystemNames(rows: readonly SystemsInventoryRow[]) {
  const counts = new Map<string, number>();
  for (const row of rows) {
    const name = systemName(row);
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return counts;
}

export function systemTargetIdentity(
  row: SystemsInventoryRow,
  counts: ReadonlyMap<string, number>,
): string | undefined {
  const name = systemName(row);
  return name !== row.environment.id && (counts.get(name) ?? 0) > 1
    ? row.environment.id
    : undefined;
}

/** Short, stable fragment of a Gateway-owned id for telling same-profile workers apart. */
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
  // Provider metadata distinguishes provisioned cloud devices from generic workers.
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

export function systemStatus(row: SystemsInventoryRow): string {
  return t(
    row.environment.status === "available"
      ? "systems.online"
      : row.environment.status === "unavailable"
        ? "systems.offline"
        : "systems.statuses." + row.environment.status,
  );
}

export function systemPlatform(row: SystemsInventoryRow): string | undefined {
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
  const nameCounts = createMemo(() => countSystemNames(controller().state.rows));
  const rows = createMemo(() => {
    const sortMode = controller().state.sortMode;
    return controller()
      .state.rows.filter((row) => {
        const matchesStatus =
          controller().state.statusFilter === "all" ||
          row.environment.status ===
            (controller().state.statusFilter === "online" ? "available" : "unavailable");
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
        removed: !controller().state.rows.some(
          (row) => row.environment.id === button.dataset.systemId,
        ),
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
    const identity = () => systemTargetIdentity(row(), nameCounts());
    return (
      <button
        class="systems-machine systems-focus"
        type="button"
        data-status={row().environment.status}
        data-system-id={row().environment.id}
        aria-pressed={row().environment.id === controller().state.selectedId ? "true" : "false"}
        aria-description={platform() ? `${status()} · ${platform()}` : status()}
        onClick={() => controller().select(row().environment.id)}
      >
        <i class="systems-machine__dot" aria-hidden="true" />
        <span class="systems-machine__text">
          <span class="systems-machine__name">{systemName(row())}</span>
          <Show when={identity()}>
            {(id) => <span class="systems-machine__meta systems-machine__identity">{id()}</span>}
          </Show>
          <span class="systems-machine__meta text-ellipsis">
            {!online()
              ? status()
              : row().environment.worker
                ? identity()
                  ? null
                  : shortId(row().environment.id)
                : (platform() ?? null)}
          </span>
        </span>
        {row().environment.desktop ? (
          <span class="systems-machine__desktop">
            <Icon name="monitor" />
            <span class="sr-only">{t("systems.desktop")}</span>
          </span>
        ) : null}
      </button>
    );
  };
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
            "systems-filter__sort systems-small-icon sidebar-session-sort",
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
          class="systems-filter__refresh systems-small-icon"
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
        <For
          each={rows().filter((row) => systemKind(row) === "host")}
          keyed={(row) => row.environment.id}
        >
          {renderRow}
        </For>
        <For each={["node", "worker", "device"] as const}>
          {(kind) => {
            const group = createMemo(() => rows().filter((row) => systemKind(row) === kind));
            return (
              <Show when={group().length}>
                <section class="systems-group">
                  <h3>
                    {t(
                      kind === "node"
                        ? "systems.nodes"
                        : kind === "worker"
                          ? "systems.workers"
                          : "systems.devices",
                    )}
                  </h3>
                  <For each={group()} keyed={(row) => row.environment.id}>
                    {renderRow}
                  </For>
                </section>
              </Show>
            );
          }}
        </For>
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
