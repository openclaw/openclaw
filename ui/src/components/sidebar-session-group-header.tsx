import { createMemo, onSettled, Show } from "solid-js";
import { presenceUserKey } from "../../../src/shared/presence-user.ts";
import { pathForRoute } from "../app-route-paths.ts";
import { handleNavigationClick } from "../lib/navigation-click.ts";
import { presenceActivityLabel } from "../lib/presence-users.ts";
import { t } from "../lib/reactive/i18n.ts";
import { renderHoverMarquee } from "../lib/solid/hover-marquee.tsx";
import type {
  RenderableSessionSection,
  SidebarSessionListHost,
  PersonHeaders,
} from "./app-sidebar-session-render-types.ts";
import { renderSidebarSessionSectionHeader as SessionSectionHeader } from "./app-sidebar-session-section-header.tsx";
import { rowDemandsVisibility, RowVisibilityReason } from "./app-sidebar-session-types.ts";
import { Icon } from "./solid/icon.tsx";
import { renderNewSessionLink as NewSessionLink } from "./solid/new-session-link.tsx";
export default function SessionGroupHeader(params: {
  host: SidebarSessionListHost;
  section: RenderableSessionSection;
  personHeaders: PersonHeaders | undefined;
  label: string;
  collapsed: boolean;
  draggable: boolean;
  derived: boolean;
}) {
  const host = () => params.host,
    section = () => params.section,
    personHeaders = () => params.personHeaders,
    label = () => params.label,
    collapsed = () => params.collapsed;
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
  const collapsedRunningDot = createMemo(
    () =>
      collapsed() &&
      section().id === "ungrouped" &&
      section().rows.some((row) => rowDemandsVisibility(row, RowVisibilityReason.ActiveRun)),
  );
  const collapsedAttentionDot = createMemo(
    () =>
      collapsed() &&
      section().rows.some((row) => rowDemandsVisibility(row, RowVisibilityReason.Attention)),
  );
  const newSessionAccess = createMemo(() => host().readNewSessionAccess());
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
      draggable={params.draggable}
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
          {personCard() ? (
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
                  host().sidebarMenus.sessionGroupMenu?.group === currentGroup() ? "true" : "false"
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
          <Show when={!params.derived}>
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
  );
}
