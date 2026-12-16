import { Dynamic } from "@solidjs/web";
import { createMemo, createUniqueId, For, Loading, Show } from "solid-js";
import { presenceUserKey } from "../../../src/shared/presence-user.ts";
import { copyToClipboard } from "../lib/clipboard.ts";
import { handleContextMenuEvent } from "../lib/keyboard-shortcuts.ts";
import {
  presenceViewerActivity,
  presenceActivityLabel,
  presenceViewerLabel,
} from "../lib/presence-users.ts";
import { projectApplicationConfig } from "../lib/reactive/application.ts";
import { useOptionalApplication } from "../lib/reactive/context.ts";
import { t } from "../lib/reactive/i18n.ts";
import { showToast } from "../lib/toast.ts";
import type { AppSidebarRenderHost } from "./app-sidebar-render.tsx";
import { OpenClawIdAccessNavigation } from "./openclaw-id/access-navigation.tsx";
import { personActivityLink, personActivityRouting } from "./person-activity-link.ts";
import { sidebarOnlineCountFor } from "./sidebar-online-order.ts";
import { resolveSidebarOnline } from "./sidebar-online-state.ts";
import { Icon } from "./solid/icon.tsx";
import { Menu, type MenuEntry, type MenuHandle } from "./solid/menu.tsx";
import { ViewerAvatar } from "./solid/viewer-facepile.tsx";

export function AppSidebarOnline(props: { host: AppSidebarRenderHost }) {
  const host = props.host;
  const sectionId = "online";
  const config = useOptionalApplication()?.config;
  const applicationConfig = config && projectApplicationConfig(config);
  const openclawIdEnabled = () => applicationConfig?.read().openclawIdEnabled === true;
  const snapshot = () => host.sidebarSnapshot;
  const online = createMemo(() => resolveSidebarOnline(host));
  const counts = () => online().counts;
  const listUsers = () => online().listUsers;
  const routing = createMemo(() =>
    personActivityRouting(
      { basePath: host.basePath, navigate: (route, options) => host.onNavigate?.(route, options) },
      () => host.dismissTransientMenus(),
    ),
  );
  return (
    <section
      class="sidebar-online"
      aria-label={t("presence.peopleTitle")}
      data-session-section={sectionId}
    >
      {Boolean(host.peopleView?.directory()?.error) && (
        <button
          type="button"
          class="sidebar-online__retry"
          onClick={() => void host.peopleView?.directory()?.load(true)}
        >
          {t("presence.directoryFailed")}
        </button>
      )}
      {/* The Users section opens on Activity, its overview, above the people. */}
      <div class="sidebar-online__overview">
        {host.sidebarMenus.renderRoute("activity", host)}
        <Show when={openclawIdEnabled()}>
          <Loading>
            <OpenClawIdAccessNavigation host={host} />
          </Loading>
        </Show>
      </div>
      {/* The people below follow the filter: who is online, or every user. */}
      <div class="sidebar-section-heading">
        <span class="sidebar-recent-sessions__label-text">
          {host.people.presenceFilter === "online"
            ? t("presence.rosterTitle")
            : t("presence.usersTitle")}
        </span>
      </div>
      <div
        class="sidebar-online__list"
        aria-busy={host.peopleView?.directory()?.loading ? "true" : undefined}
      >
        {listUsers().length === 0 ? (
          <span class="sidebar-session-empty-hint">
            {host.peopleView?.directory()?.loading
              ? t("common.loading")
              : counts() === null
                ? t("presence.sessions.unavailable")
                : t("presence.filters.noMatches")}
          </span>
        ) : undefined}
        <For each={listUsers()} keyed={presenceUserKey}>
          {(readUser) => {
            const user = readUser;
            const activityState = () =>
              user().entries?.length === 0 ? "offline" : presenceViewerActivity(user());
            const workload = () => sidebarOnlineCountFor(counts(), user());
            const workloadLabel = () =>
              workload()
                ? t("presence.sessions.counts", {
                    open: String(workload()!.open),
                    running: String(workload()!.running),
                  })
                : t("presence.sessions.unavailable");
            const activity = createMemo(() =>
              personActivityLink(user().identity?.id, routing(), presenceViewerLabel(user())),
            );
            const menuId = `sidebar-person-${createUniqueId()}`;
            let person: HTMLElement;
            let menu: MenuHandle | undefined;
            const entry = () => `person:${user().identity?.id}`;
            const pinned = () => host.sidebarEntries.includes(entry());
            const openContextMenu = (event: MouseEvent | KeyboardEvent) => {
              const currentMenu = menu;
              if (currentMenu) {
                handleContextMenuEvent(event, person, () => {
                  currentMenu.overlay.setReturnTarget(person);
                  currentMenu.open();
                });
              }
            };
            const items = createMemo((): MenuEntry[] => [
              {
                id: "pin",
                label: t(pinned() ? "presence.menu.unpin" : "presence.menu.pin"),
                icon: <Icon name={pinned() ? "pinOff" : "pin"} />,
                disabled: Boolean(snapshot()),
              },
              {
                kind: "content",
                id: "separator",
                content: <hr class="sidebar-online__menu-separator" role="separator" />,
              },
              {
                id: "activity",
                label: t("presence.card.viewActivity"),
                icon: <Icon name="activity" />,
                href: activity()?.href,
              },
              {
                id: "new-tab",
                label: t("presence.menu.openNewTab"),
                icon: <Icon name="externalLink" />,
                href: activity()?.href,
                attributes: { target: "_blank", rel: "noopener noreferrer" },
              },
              {
                id: "copy",
                label: t("presence.menu.copyLink"),
                icon: <Icon name="copy" />,
              },
            ]);

            return (
              <div
                class="sidebar-online__row"
                draggable={!snapshot() && user().identity?.type === "profile" ? "true" : "false"}
                onDragStart={(event: DragEvent) => {
                  const identity = user().identity;
                  if (identity?.type === "profile") {
                    host.sessionOrganizer.startSidebarEntryDrag(event, {
                      type: "person",
                      profileId: identity.id,
                    });
                  }
                }}
                onDragEnd={() => host.sessionOrganizer.finishSidebarEntryDrag()}
              >
                <Dynamic
                  ref={(element: HTMLElement) => (person = element)}
                  component={activity() ? "a" : "button"}
                  class="sidebar-online__person"
                  type={activity() ? undefined : "button"}
                  href={activity()?.href ?? undefined}
                  onClick={activity()?.open ?? undefined}
                  onContextMenu={openContextMenu}
                  onKeyDown={openContextMenu}
                  data-person-card
                  data-online-user-id={user().id}
                  data-presence-activity={activityState()}
                  aria-description={`${activityState() === "offline" ? t("presence.offline") : presenceActivityLabel(presenceViewerActivity(user()))} · ${workloadLabel()}`}
                  title={workload() ? undefined : t("presence.sessions.unavailable")}
                  data-person-card-key={presenceUserKey(user())}
                  data-person-card-trigger
                  aria-haspopup="dialog"
                  aria-expanded="false"
                  aria-label={t(activity() ? "presence.card.ariaLabel" : "presence.card.details", {
                    name: presenceViewerLabel(user()),
                  })}
                >
                  <span class="sidebar-online__avatar" aria-hidden="true">
                    <ViewerAvatar user={user()} markAsViewer={false} variant="footer" />
                  </span>
                  <span class="sidebar-online__person-name">
                    <span class="sidebar-online__person-label">{presenceViewerLabel(user())}</span>
                  </span>
                  {workload() && (workload()!.open > 0 || workload()!.running > 0) ? (
                    <span class="sidebar-online__counts" aria-hidden="true">
                      <For each={["running", "open"] as const}>
                        {(kind) => (
                          <Show when={workload()![kind] > 0}>
                            <span
                              class={`sidebar-online__${kind}`}
                              data-session-count={kind}
                              title={t(`presence.sessions.${kind}Count`, {
                                count: String(workload()![kind]),
                              })}
                            >
                              <span
                                class={
                                  kind === "running"
                                    ? "session-run-spinner"
                                    : "sidebar-online__open-icon"
                                }
                              >
                                {kind === "running" ? undefined : <Icon name="messageCircle" />}
                              </span>
                              <span class="sidebar-online__count">{workload()![kind]}</span>
                            </span>
                          </Show>
                        )}
                      </For>
                    </span>
                  ) : undefined}
                </Dynamic>
                {user().identity?.type === "profile" && (
                  <Menu
                    id={menuId}
                    class="sidebar-online__menu"
                    triggerClass="sidebar-online__menu-trigger"
                    label={t("presence.menu.label", { name: presenceViewerLabel(user()) })}
                    trigger={<Icon name="moreHorizontal" />}
                    placement="bottom-end"
                    lazy
                    items={items()}
                    ref={(handle) => (menu = handle)}
                    onBeforeShow={() => host.dismissTransientMenus()}
                    onNavigate={() =>
                      routing().navigate(user().identity!.id, presenceViewerLabel(user()))
                    }
                    onSelect={(item) => {
                      if (item.id === "pin") {
                        if (pinned()) {
                          host.sessionOrganizer.removeSidebarEntry(entry());
                        } else {
                          host.sessionOrganizer.writeSidebarEntryAt(entry());
                        }
                      } else if (item.id === "copy") {
                        void copyToClipboard(
                          new URL(activity()!.href, window.location.href).href,
                        ).then((copied) =>
                          showToast({
                            severity: copied ? "success" : "error",
                            message: t(copied ? "common.copied" : "common.copyFailed"),
                          }),
                        );
                      }
                    }}
                  />
                )}
              </div>
            );
          }}
        </For>
      </div>
      {host.sessionData.ownerCounts.error ? (
        <button
          type="button"
          class="sidebar-online__retry"
          onClick={() => void host.sessionData.ownerCounts.refresh()}
        >
          {t("presence.sessions.retry")}
        </button>
      ) : undefined}
    </section>
  );
}
