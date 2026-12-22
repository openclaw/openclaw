import { createMemo, For, lazy, Show } from "solid-js";
import { presenceViewerLabel } from "../lib/presence-users.ts";
import { t } from "../lib/reactive/i18n.ts";
import { projectSessionGroupId, splitSidebarProjectRows } from "../lib/sessions/grouping.ts";
import type {
  RenderableSessionSection,
  SidebarSessionListHost,
  PersonHeaders,
} from "./app-sidebar-session-render-types.ts";
import { renderSessionTree as SessionTree } from "./app-sidebar-session-row-render.tsx";
import { canWriteSidebarGroups, type SidebarRecentSession } from "./app-sidebar-session-types.ts";
import {
  createSidebarRenameScope,
  SidebarRenameScope,
  orderWhileRenaming,
} from "./sidebar-rename-order.ts";
import { createSidebarSessionWindow } from "./sidebar-session-window.tsx";
import { SidebarViewBoundary } from "./sidebar-view-boundary.tsx";
const SessionGroupHeader = lazy(() => import("./sidebar-session-group-header.tsx"));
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
  const renameScope = createSidebarRenameScope();
  const projectRows = createMemo(() =>
    section().project && host().sessionsNestProjectGroups
      ? splitSidebarProjectRows(section().rows)
      : undefined,
  );
  const directRows = () => projectRows()?.direct ?? section().rows;
  const displayRows = createMemo((previous: readonly SidebarRecentSession[] | undefined) =>
    orderWhileRenaming(directRows(), previous, renameScope.editing),
  );
  const collapsed = createMemo(
    () =>
      (section().renderHeader || section().id.startsWith("agent:")) &&
      host().collapsedSessionSections.has(section().id),
  );
  const sessionWindow = createSidebarSessionWindow(displayRows, host, () => !collapsed());
  const label = createMemo(() => {
    const sectionValue = section();
    const { personOwner: personOwnerValue, category: groupValue } = sectionValue;
    const personIdentityValue = personOwnerValue?.identity;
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
              : (sectionValue.projectCategory ?? groupValue ?? t("chat.sidebar.otherSessions"));
  });
  const zone = createMemo(() => {
    const sectionValue = section();
    const { personOwner: personOwnerValue, category: groupValue } = sectionValue;
    return personOwnerValue
      ? "person"
      : sectionValue.id === "pinned"
        ? "pinned"
        : sectionValue.project
          ? "project"
          : sectionValue.groups
            ? "groups"
            : groupValue
              ? "category"
              : sectionValue.projectCategory
                ? "project-category"
                : "threads";
  });
  const canWriteGroups = createMemo(() => canWriteSidebarGroups(host()));
  const pinned = createMemo(() => section().id === "pinned");
  const derivedSection = createMemo(() =>
    Boolean(
      pinned() ||
      section().personOwner ||
      section().project ||
      section().projectCategory ||
      section().id.startsWith("agent:"),
    ),
  );
  const sectionDrag = (event: DragEvent) => {
    if (pinned() || !derivedSection()) {
      host().sessionOrganizer.sectionDrag(
        event,
        section().id,
        section().category,
        canWriteGroups(),
      );
    }
  };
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
        <SidebarViewBoundary
          fallback={
            <div class="sidebar-recent-sessions__head">
              <button
                type="button"
                class="sidebar-session-group-toggle"
                aria-expanded={collapsed() ? "false" : "true"}
                onClick={() => host().toggleSection(section().id)}
              >
                {label()}
              </button>
            </div>
          }
        >
          <SessionGroupHeader
            host={host()}
            section={section()}
            personHeaders={personHeaders()}
            label={label()}
            collapsed={collapsed()}
            derived={derivedSection()}
            draggable={!derivedSection() && canWriteGroups()}
          />
        </SidebarViewBoundary>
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
                <SidebarRenameScope value={renameScope}>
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
                </SidebarRenameScope>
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
              section().visibleRowCount < section().totalRowCount ||
              section().visibleRowCount > section().collapsedVisibleRowCount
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
