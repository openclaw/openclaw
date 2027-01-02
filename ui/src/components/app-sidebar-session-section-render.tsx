import { createMemo, createSignal, For, lazy, onSettled, Show, useContext } from "solid-js";
import { presenceUserKey } from "../../../src/shared/presence-user.ts";
import { pathForRoute } from "../app-route-paths.ts";
import { handleNavigationClick } from "../lib/navigation-click.ts";
import { presenceActivityLabel, presenceViewerLabel } from "../lib/presence-users.ts";
import { t } from "../lib/reactive/i18n.ts";
import { projectSessionGroupId, splitSidebarProjectRows } from "../lib/sessions/grouping.ts";
import { renderHoverMarquee } from "../lib/solid/hover-marquee.tsx";
import type {
  RenderableSessionSection,
  SidebarSessionListHost,
  PersonHeaders,
} from "./app-sidebar-session-render-types.ts";
import { renderSessionTree as SessionTree } from "./app-sidebar-session-row-render.tsx";
import { renderSidebarSessionSectionHeader as SessionSectionHeader } from "./app-sidebar-session-section-header.tsx";
import {
  canWriteSidebarGroups,
  rowDemandsVisibility,
  RowVisibilityReason,
  type SidebarRecentSession,
} from "./app-sidebar-session-types.ts";
import { showsSessionActivity } from "./session-leading-indicator.ts";
import { SidebarOrderScope, SidebarScrollContext } from "./sidebar-context-controller.ts";
import type { SidebarOrderHold } from "./sidebar-session-order.ts";
import { createSidebarSessionWindow } from "./sidebar-session-window.tsx";
import { SidebarViewBoundary } from "./sidebar-view-boundary.tsx";
import { Icon } from "./solid/icon.tsx";
import { renderNewSessionLink as NewSessionLink } from "./solid/new-session-link.tsx";

const SessionPagination = lazy(() => import("./app-sidebar-session-pagination.tsx"));
export { SessionSection as renderSessionSection };

function SessionSection(params: {
  host: SidebarSessionListHost;
  section: RenderableSessionSection;
  personHeaders: PersonHeaders | undefined;
}) {
  const host = createMemo(() => params.host),
    section = createMemo(() => params.section),
    personHeaders = createMemo(() => params.personHeaders);
  const scroll = useContext(SidebarScrollContext);
  const [editing, setEditing] = createSignal<SidebarOrderHold>();
  const orderHold = () => {
    const pointer = scroll?.pointerHold();
    return editing() ?? (pointer?.section === section().id ? pointer : undefined);
  };
  const projectRows = createMemo(() =>
    section().project && host().sessionsNestProjectGroups
      ? splitSidebarProjectRows(section().rows)
      : undefined,
  );
  const directRows = () => projectRows()?.direct ?? section().rows;
  const displayRows: () => readonly SidebarRecentSession[] = createMemo(
    (previous: readonly SidebarRecentSession[] | undefined) =>
      orderHold()?.arrange(directRows(), previous ?? []) ?? directRows(),
  );
  const collapsed = createMemo(
    () =>
      !section().labelOnly &&
      (section().renderHeader || section().id.startsWith("agent:")) &&
      host().collapsedSessionSections.has(section().id),
  );
  const sessionWindow = createSidebarSessionWindow(displayRows, host, () => !collapsed());
  const toggle = () => host().toggleSection(section().id);
  const group = createMemo(() => section().category);
  const personOwner = createMemo(() => section().personOwner);
  const personIdentity = createMemo(() => personOwner()?.identity);
  const presence = createMemo(() => {
    const personIdentityValue = personIdentity();
    const personHeadersValue = personHeaders();
    return personIdentityValue?.type === "profile"
      ? personHeadersValue?.presence.get(personIdentityValue.id)
      : undefined;
  });
  const personCard = createMemo(() => {
    const owner = personOwner();
    const identity = owner?.identity;
    return owner && identity?.type === "profile" && identity.id !== personHeaders()?.selfProfileId
      ? { id: owner.id, identity }
      : undefined;
  });
  const personCardKey = createMemo(() => {
    const personCardValue = personCard();
    return personCardValue ? presenceUserKey(personCardValue) : undefined;
  });
  const presenceLabel = createMemo(() => {
    const presenceValue = presence();
    return presenceValue ? presenceActivityLabel(presenceValue) : undefined;
  });
  const presenceId = createMemo(() => {
    const presenceValue = presence();
    const personIdentityValue = personIdentity();
    return presenceValue && personIdentityValue
      ? `sidebar-person-presence-${personIdentityValue.id}`
      : undefined;
  });
  const label = createMemo(() => {
    if (section().id === "running") {
      return t("presence.filters.running");
    }
    const personOwnerValue = personOwner();
    const personIdentityValue = personIdentity();
    const sectionValue = section();
    const groupValue = group();
    return personOwnerValue
      ? personIdentityValue?.type === "profile"
        ? presenceViewerLabel({
            id: personIdentityValue.id,
            name: personOwnerValue.label?.trim() || undefined,
          })
        : personOwnerValue.label || personOwnerValue.id
      : sectionValue.id === "pinned"
        ? t("chat.sidebar.pinned")
        : sectionValue.id === "agent:multi"
          ? t("chat.sidebar.multiAgent")
          : sectionValue.project
            ? sectionValue.project.name
            : sectionValue.groups
              ? t("chat.sidebar.groups")
              : sectionValue.work
                ? t("chat.sidebar.coding")
                : (sectionValue.projectCategory ?? groupValue ?? t("chat.sidebar.otherSessions"));
  });
  const zone = createMemo(() => {
    const personOwnerValue = personOwner();
    const sectionValue = section();
    const groupValue = group();
    return personOwnerValue
      ? "person"
      : sectionValue.id === "pinned"
        ? "pinned"
        : sectionValue.project
          ? "project"
          : sectionValue.groups
            ? "groups"
            : sectionValue.work
              ? "coding"
              : groupValue
                ? "category"
                : sectionValue.projectCategory
                  ? "project-category"
                  : "threads";
  });
  const collapsedRunningDot = createMemo(
    () =>
      collapsed() &&
      (section().work || section().id === "ungrouped") &&
      (section().collapsedRunning ?? section().rows.some(showsSessionActivity)),
  );
  const collapsedAttentionDot = createMemo(
    () =>
      collapsed() &&
      section().rows.some((row) => rowDemandsVisibility(row, RowVisibilityReason.Attention)),
  );
  const newSessionAccess = createMemo(() => host().readNewSessionAccess());
  const canWriteGroups = createMemo(() => canWriteSidebarGroups(host()));
  const pinned = createMemo(() => section().id === "pinned");
  const derivedSection = createMemo(() =>
    Boolean(
      pinned() ||
      personOwner() ||
      section().project ||
      section().projectCategory ||
      section().id.startsWith("agent:"),
    ),
  );
  const sectionDrag = (event: DragEvent) => {
    if (section().id === "running") {
      event.stopPropagation();
      return;
    }
    if (pinned() || !derivedSection()) {
      host().sessionOrganizer.sectionDrag(event, section().id, group(), canWriteGroups());
    }
  };
  const chevron = (
    <span class="sidebar-session-group-toggle__lead" aria-hidden="true">
      <span class="sidebar-session-group-toggle__icon">
        <Icon name={collapsed() ? "chevronRight" : "chevronDown"} />
      </span>
    </span>
  );
  const ownerAvatar = createMemo(() => {
    const owner = personOwner();
    return owner ? (
      <span class="sidebar-session-group-toggle__person">
        <openclaw-viewer-avatar
          prop:identity={owner.identity}
          prop:user={{
            id: owner.id,
            name: owner.label,
            avatarUrl: owner.avatarUrl,
            watchedSessions: [],
          }}
          prop:markAsViewer={false}
          variant="session"
          aria-hidden="true"
        />
        {presence() ? (
          <span
            id={presenceId() ?? undefined}
            class={[
              "sidebar-session-group-presence",
              `sidebar-session-group-presence--${presence()}`,
            ]}
            role="img"
            aria-label={presenceLabel()}
          />
        ) : undefined}
      </span>
    ) : undefined;
  });
  const labelText = createMemo(() =>
    renderHoverMarquee(label(), "sidebar-recent-sessions__label-text"),
  );
  const headerStatus = createMemo(() =>
    collapsedRunningDot() || collapsedAttentionDot() ? (
      <>
        {collapsedRunningDot() ? (
          <span
            class="session-run-spinner sidebar-session-group-running"
            role="img"
            aria-label={t("sessionsView.activeRun")}
            title={t("sessionsView.activeRun")}
          />
        ) : undefined}
        {collapsedAttentionDot() ? (
          <span
            class="sidebar-session-group-attention"
            role="img"
            aria-label={t("sessionsView.attentionRequired")}
            title={t("sessionsView.attentionRequired")}
          />
        ) : undefined}
      </>
    ) : undefined,
  );
  let personHeader: HTMLElement | undefined;
  onSettled(() => () => {
    if (host().presencePeople?.get(section().id) === personHeader) {
      host().presencePeople?.delete(section().id);
    }
  });
  return (
    <div
      class={[
        "sidebar-recent-sessions__group",
        `sidebar-recent-sessions__group--zone-${zone()}`,
        host().sessionOrganizer.sidebarSectionDropTarget?.sectionId === section().id &&
          `sidebar-recent-sessions__group--section-drop-${host().sessionOrganizer.sidebarSectionDropTarget?.position}`,
        {
          "sidebar-recent-sessions__group--headless": !section().renderHeader,
          "sidebar-recent-sessions__group--inline-owner":
            !section().renderHeader &&
            (section().id.startsWith("person:") ||
              (section().id === "ungrouped" && host().sessionsGrouping === "person")),
          "sidebar-recent-sessions__group--collapsed": collapsed(),
          "sidebar-recent-sessions__group--dragging":
            host().sessionOrganizer.draggingSidebarSection === section().id,
          "sidebar-recent-sessions__group--session-drop":
            host().sessionOrganizer.sessionDropTarget === section().id,
        },
      ]}
      style={
        section().projectCategory ? { "margin-inline-start": "var(--sidebar-inset)" } : undefined
      }
      data-session-section={section().id}
      data-zone={zone()}
      onDragOver={sectionDrag}
      onDragLeave={(event) => host().sessionOrganizer.sectionDragLeave(event, section().id)}
      onDrop={sectionDrag}
    >
      {section().renderHeader ? (
        <SessionSectionHeader
          sectionId={section().id}
          organizer={host().sessionOrganizer}
          status={
            headerStatus()
              ? {
                  content: headerStatus(),
                  label: label(),
                  expanded: !collapsed(),
                  onToggle: toggle,
                }
              : undefined
          }
          draggable={!section().labelOnly && !derivedSection() && canWriteGroups()}
          onContextMenu={(() => {
            const currentGroup = group();
            return currentGroup
              ? (event: MouseEvent) => {
                  event.preventDefault();
                  host().sidebarMenus.openSessionGroupMenu(
                    currentGroup,
                    event.clientX,
                    event.clientY,
                    null,
                  );
                }
              : undefined;
          })()}
          content={
            <>
              {section().labelOnly ? (
                <span class="sidebar-session-group-status">
                  <span class="sidebar-session-group-toggle__lead" aria-hidden="true" />
                  {labelText()}
                </span>
              ) : personCard() ? (
                <>
                  <button
                    type="button"
                    class="sidebar-session-group-toggle sidebar-session-group-toggle--lead"
                    aria-expanded={collapsed() ? "false" : "true"}
                    aria-label={label()}
                    onClick={toggle}
                  >
                    {chevron}
                  </button>
                  <button
                    ref={(element) => {
                      personHeader = element;
                      host().presencePeople?.set(section().id, element);
                    }}
                    type="button"
                    class="sidebar-session-group-person"
                    data-person-card=""
                    data-person-card-key={personCardKey()}
                    aria-haspopup="dialog"
                    aria-expanded="false"
                    aria-label={t("presence.card.details", {
                      name: label(),
                    })}
                    aria-describedby={presenceId() ?? undefined}
                  >
                    {ownerAvatar()}
                    {labelText()}
                  </button>{" "}
                </>
              ) : (
                <button
                  type="button"
                  class="sidebar-session-group-toggle"
                  aria-expanded={collapsed() ? "false" : "true"}
                  aria-label={label()}
                  aria-description={
                    [
                      collapsedRunningDot() && t("sessionsView.activeRun"),
                      collapsedAttentionDot() && t("sessionsView.attentionRequired"),
                    ]
                      .filter(Boolean)
                      .join(", ") || undefined
                  }
                  title={section().project?.path ?? undefined}
                  onClick={toggle}
                >
                  {chevron}
                  {ownerAvatar()}
                  {labelText()}
                </button>
              )}
              {group() || section().id === "ungrouped" ? (
                <NewSessionLink
                  basePath={host().basePath}
                  agentId={host().expandedAgentId()}
                  target={{ group: group() ?? "" }}
                  class="sidebar-session-group-actions sidebar-new-session"
                  label={t("sessionsView.newSessionInGroup", { group: label() })}
                  tooltip={t("chat.runControls.newSession")}
                  disabledReason={(() => {
                    const access = newSessionAccess();
                    return access.allowed ? undefined : access.reason;
                  })()}
                  onOpen={(agentId, target) => host().requestOpenNewSession(agentId, target)}
                />
              ) : undefined}
              <Show when={group()}>
                {(currentGroup) => (
                  <button
                    type="button"
                    class="sidebar-session-group-actions"
                    title={t("sessionsView.groupOptions")}
                    aria-label={t("sessionsView.groupMenu", {
                      group: currentGroup(),
                    })}
                    aria-haspopup="menu"
                    aria-expanded={
                      host().sidebarMenus.sessionGroupMenu?.group === currentGroup()
                        ? "true"
                        : "false"
                    }
                    onClick={(event) => {
                      event.stopPropagation();
                      const trigger = event.currentTarget;
                      const rect = trigger.getBoundingClientRect();
                      host().sidebarMenus.openSessionGroupMenu(
                        currentGroup(),
                        rect.right,
                        rect.bottom + 4,
                        trigger,
                      );
                    }}
                  >
                    <Icon name="moreHorizontal" />
                  </button>
                )}
              </Show>
              {}
              <Show when={!derivedSection()}>
                <a
                  class="sidebar-session-group-actions sidebar-session-group-open"
                  href={pathForRoute("sessions", host().basePath)}
                  title={t("sessionsView.openSessionsPage")}
                  aria-label={t("sessionsView.openSessionsPage")}
                  onClick={(event) =>
                    handleNavigationClick(event, () => host().onNavigate?.("sessions"))
                  }
                >
                  <Icon name="sessionPanelExpand" />
                </a>
              </Show>
            </>
          }
        />
      ) : undefined}
      {collapsed() ? undefined : (
        <>
          {directRows().length > 0 ? (
            <div class="sidebar-recent-sessions__list" role="list" aria-label={label()}>
              <div
                ref={sessionWindow.bind}
                class="sidebar-session-window"
                role="presentation"
                style={{ "padding-block-end": sessionWindow.trailingSpace() }}
              >
                <SidebarOrderScope value={setEditing}>
                  <For each={sessionWindow.rows()} keyed={(session) => session.key}>
                    {(session) => (
                      <SessionTree
                        host={host()}
                        session={session()}
                        pinReorder={pinned()}
                        window={sessionWindow}
                        listPosition={{
                          index: displayRows().indexOf(session()),
                          count: directRows().length,
                        }}
                      />
                    )}
                  </For>
                </SidebarOrderScope>
              </div>
            </div>
          ) : undefined}
          <For each={projectRows()?.groups ?? []} keyed={([name]) => name}>
            {(slice) => {
              const subgroup = createMemo((): RenderableSessionSection => {
                const [name, rows] = slice();
                return {
                  id: projectSessionGroupId(section().project!.path, name),
                  projectCategory: name,
                  rows,
                  totalRowCount: rows.length,
                  visibleRowCount: rows.length,
                  visibleLimit: rows.length,
                  collapsedVisibleRowCount: rows.length,
                  renderHeader: true,
                };
              });
              return (
                <SessionSection host={host()} section={subgroup()} personHeaders={undefined} />
              );
            }}
          </For>
          <Show
            when={
              section().id !== "work" &&
              (section().visibleRowCount < section().totalRowCount ||
                section().visibleRowCount > section().collapsedVisibleRowCount)
            }
          >
            <SidebarViewBoundary fallback={false}>
              <SessionPagination host={host()} section={section()} />
            </SidebarViewBoundary>
          </Show>
        </>
      )}
    </div>
  );
}
