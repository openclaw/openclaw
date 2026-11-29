/// <reference lib="es2024.collection" />
/// <reference lib="es2024.object" />

import type { JSX } from "@solidjs/web";
import { Show, createMemo, createUniqueId } from "solid-js";
import type { SessionsListResult } from "../../api/types.ts";
import type { ApplicationGatewaySnapshot } from "../../app/context.ts";
import { iconButtonClass } from "../../components/solid/icon-button.tsx";
import { Icon } from "../../components/solid/icon.tsx";
import { Menu, type MenuEntry } from "../../components/solid/menu.tsx";
import { renderSessionOwnerChip } from "../../components/solid/session-presentation.tsx";
import { normalizeAgentLabel } from "../../lib/agents/display.ts";
import { formatRelativeTimestamp } from "../../lib/format.ts";
import { shouldHandleNavigationClick } from "../../lib/navigation-click.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { resolveSessionDisplayName } from "../../lib/session-display.ts";
import type { SessionCreatedActor } from "../../lib/session-owner.ts";
import {
  isSessionKeyAddressable,
  sessionNavigationTarget,
} from "../../lib/sessions/route-navigation.ts";
import { normalizeAgentId } from "../../lib/sessions/session-key.ts";
import { HoverMarquee } from "../../lib/solid/hover-marquee.tsx";
import { DashboardPreview } from "./dashboard-preview.tsx";
import type {
  DashboardGalleryFilters,
  DashboardGalleryHandlers,
  DashboardsRouteData,
} from "./gallery-filters.ts";

export type DashboardRow = SessionsListResult["sessions"][number];

/** An agent author without a label of its own reads as the agent's name. */
function dashboardAuthor(row: DashboardRow, { fallbackAgentId, agents }: DashboardsRouteData) {
  const actor = row.createdActor ?? row.owner?.actor;
  const id = actor?.id?.trim() || row.agentId?.trim() || fallbackAgentId;
  const agent =
    !actor?.id?.trim() || actor.type === "agent"
      ? agents.find((entry) => normalizeAgentId(entry.id) === normalizeAgentId(id))
      : undefined;
  const label = actor?.label?.trim() || (agent ? normalizeAgentLabel(agent) : id);
  // Without an actor id the author is the session's agent, drawn with its agent avatar.
  const avatar: SessionCreatedActor = actor?.id?.trim()
    ? actor
    : { type: "agent", id, label, identity: { type: "agent", id } };
  return { id, label, avatar };
}

export type DashboardAuthorOption = ReturnType<typeof dashboardAuthor> & {
  count: number;
  displayName: string;
};

/** Resolve display names against the whole gallery, not the currently filtered rows. */
export function dashboardAuthors(data: DashboardsRouteData | undefined, selfId?: string) {
  const authors = new Map<string, DashboardAuthorOption>();
  const bySession = new Map<string, DashboardAuthorOption>();
  if (data?.result) {
    for (const row of data.result.sessions) {
      const actor = dashboardAuthor(row, data);
      let author = authors.get(actor.id);
      if (!author) {
        author = {
          ...actor,
          displayName: actor.id === selfId ? t("dashboardsPage.you") : actor.label,
          count: 0,
        };
        authors.set(actor.id, author);
      }
      author.count++;
      bySession.set(row.key, author);
    }
  }
  const options = [...authors.values()];
  const byName = Map.groupBy(options, (author) => author.displayName.normalize("NFC"));
  for (const group of byName.values()) {
    if (group.length < 2) {
      continue;
    }
    for (const author of group) {
      // A projected profile ID can differ from its stored actor alias. Keep the latter for selection.
      const identity = author.avatar.identity;
      const id = identity?.type === "profile" ? identity.id : author.id;
      if (author.displayName !== id) {
        author.displayName = `${author.displayName} · ${id}`;
      }
    }
  }
  return { options, bySession };
}

type DashboardGroup = { key: string; label?: JSX.Element; rows: DashboardRow[] };

function startOfDay(time: number) {
  const date = new Date(time);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

export function dashboardGroups(
  bySession: ReadonlyMap<string, DashboardAuthorOption>,
  rows: DashboardRow[],
  group: DashboardGalleryFilters["group"],
): DashboardGroup[] {
  if (group === "updated") {
    const today = startOfDay(Date.now());
    const week = today - 6 * 24 * 60 * 60 * 1000;
    const buckets = Object.groupBy(rows, (row) => {
      const updatedAt = row.updatedAt ?? 0;
      return updatedAt >= today ? "today" : updatedAt >= week ? "week" : "earlier";
    });
    const headings = [
      ["today", "dashboardsPage.groupToday"],
      ["week", "dashboardsPage.groupThisWeek"],
      ["earlier", "dashboardsPage.groupEarlier"],
    ] as const;
    return headings.flatMap(([key, label]) =>
      buckets[key] ? [{ key, label: t(label), rows: buckets[key] }] : [],
    );
  }
  if (group === "author") {
    const groups = new Map<string, DashboardGroup>();
    for (const row of rows) {
      const author = bySession.get(row.key)!;
      const known = groups.get(author.id);
      if (known) {
        known.rows.push(row);
      } else {
        groups.set(author.id, {
          key: author.id,
          label: (
            <>
              {renderSessionOwnerChip(author.avatar, "row")}
              <span
                title={
                  author.displayName === t("dashboardsPage.you") ? author.label : author.displayName
                }
              >
                {author.displayName}
              </span>
            </>
          ),
          rows: [row],
        });
      }
    }
    return [...groups.values()];
  }
  return [{ key: "all", rows }];
}

type DashboardEntryProps = {
  author: DashboardAuthorOption;
  data: DashboardsRouteData;
  row: DashboardRow;
  handlers: DashboardGalleryHandlers;
  gatewaySnapshot?: ApplicationGatewaySnapshot;
  variant: "card" | "row";
  contentRef?: (element: HTMLElement) => void;
};

/** Actions beside the entry's link: pinning the dashboard to the sidebar rail. */
function DashboardActions(props: {
  sessionKey: string;
  class: string;
  pinned: boolean;
  onTogglePin: (sessionKey: string) => void;
}) {
  const id = `dashboard-actions-${createUniqueId()}`;
  const items = createMemo((): MenuEntry[] => [
    {
      id: "pin",
      label: t(props.pinned ? "dashboardsPage.unpinFromSidebar" : "dashboardsPage.pinToSidebar"),
      icon: <Icon name={props.pinned ? "pinOff" : "pin"} />,
    },
  ]);
  return (
    <Menu
      lazy="while-open"
      id={id}
      class={props.class}
      placement="bottom-end"
      label={t("dashboardsPage.actions")}
      triggerClass={iconButtonClass({ size: 28 })}
      triggerAttributes={{ title: t("dashboardsPage.actions") }}
      trigger={<Icon name="moreHorizontal" />}
      items={items()}
      onSelect={(item) => {
        if (item.id === "pin") {
          props.onTogglePin(props.sessionKey);
        }
      }}
    />
  );
}

/** One dashboard as a grid card or a list row; both share the title, author and time treatment. */
export function DashboardEntry(props: DashboardEntryProps) {
  const target = createMemo(() =>
    isSessionKeyAddressable(props.row.key, props.data.globalScope)
      ? sessionNavigationTarget({
          face: "dashboard",
          sessionKey: props.row.key,
          fallbackAgentId:
            props.row.key === "global"
              ? props.row.agentId?.trim() || props.data.fallbackAgentId
              : props.data.fallbackAgentId,
          basePath: props.data.basePath,
          row: props.row,
          mainKey: props.data.mainKey,
        })
      : null,
  );
  const title = createMemo(() => resolveSessionDisplayName(props.row.key, props.row));
  const running = () => props.row.status === "running";
  const prefix = () => (props.variant === "row" ? "dashboard-row" : "dashboard-card");
  let entry!: HTMLElement;
  const preview = () => (
    <DashboardPreview
      gatewaySnapshot={props.gatewaySnapshot}
      sessionKey={props.row.key}
      agentId={props.row.agentId}
    />
  );
  const spinner = () => (
    <span
      class="session-run-spinner"
      role="img"
      aria-label={t("dashboardsPage.running")}
      title={t("dashboardsPage.running")}
    />
  );
  const titleText = () => (
    <HoverMarquee
      content={title()}
      class="dashboard-card__title"
      options={{ loop: true, host: () => entry }}
    />
  );
  const authorLine = () => (
    <>
      {renderSessionOwnerChip(props.author.avatar, "row")}
      <HoverMarquee
        content={props.author.displayName}
        class="dashboard-card__author-name"
        options={{ stationary: true, host: () => entry }}
      />
    </>
  );
  const updated = () => (
    <Show when={props.row.updatedAt} fallback={t("dashboardsPage.updatedUnknown")}>
      {(updatedAt) => (
        <>
          <span class="dashboard-card__updated-label">{t("dashboardsPage.updatedLabel")}</span>{" "}
          <span class="dashboard-card__updated-time">{formatRelativeTimestamp(updatedAt())}</span>
        </>
      )}
    </Show>
  );
  const Content = () => (
    <Show
      when={props.variant === "row"}
      fallback={
        <>
          <div class="dashboard-preview" aria-hidden="true" inert>
            <div class="dashboard-preview__sheet">{preview()}</div>
          </div>
          <div class="dashboard-card__body">
            <div class="dashboard-card__heading">
              <h2>{titleText()}</h2>
              {/* Reserved even while idle, so a run starting never shifts the title. */}
              <span class="dashboard-card__status">
                <Show when={running()}>{spinner()}</Show>
              </span>
            </div>
            <div class="dashboard-card__meta">
              <span class="dashboard-card__author">{authorLine()}</span>
              <span class="dashboard-card__updated">{updated()}</span>
            </div>
          </div>
        </>
      }
    >
      <>
        <div class="dashboard-row__thumb" aria-hidden="true" inert>
          <div class="dashboard-row__canvas">{preview()}</div>
        </div>
        {/* In a row the spinner follows the title instead of holding the row's end. */}
        <div class="dashboard-row__title">
          <h2>{titleText()}</h2>
          <Show when={running()}>{spinner()}</Show>
        </div>
        <div class="dashboard-row__author dashboard-card__author">{authorLine()}</div>
        <div class="dashboard-row__updated dashboard-card__updated">{updated()}</div>
      </>
    </Show>
  );
  return (
    <article
      ref={(element) => (entry = element)}
      class={prefix()}
      data-dashboard-session={props.row.key}
    >
      <Show
        when={target()}
        fallback={
          <div class={`${prefix()}__main`} ref={(element) => props.contentRef?.(element)}>
            <Content />
          </div>
        }
      >
        {(destination) => (
          <a
            ref={(element) => props.contentRef?.(element)}
            class={`${prefix()}__main`}
            href={destination().href}
            aria-label={title()}
            onClick={(event: MouseEvent) => {
              const current = target();
              if (current && props.handlers.onNavigate && shouldHandleNavigationClick(event)) {
                event.preventDefault();
                props.handlers.onNavigate("dashboard", current.options);
              }
            }}
          >
            <Content />
          </a>
        )}
      </Show>
      <Show when={props.handlers.onTogglePin}>
        {(onTogglePin) => (
          <DashboardActions
            sessionKey={props.row.key}
            class={props.variant === "row" ? "dashboard-row__actions" : "dashboard-card__actions"}
            pinned={props.handlers.isPinned?.(props.row.key) ?? false}
            onTogglePin={onTogglePin()}
          />
        )}
      </Show>
    </article>
  );
}
