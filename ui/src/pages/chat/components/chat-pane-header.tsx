import { Show, createMemo, lazy, merge, onSettled, type Element } from "solid-js";
import { isIncognitoSessionKey } from "../../../../../src/shared/incognito-session-key.js";
import { beginNativeWindowDrag } from "../../../app/native-window-drag.ts";
import { canRetryGatewayStatus } from "../../../components/gateway-status.ts";
import { PersonAvatarLink } from "../../../components/person-activity-link-solid.tsx";
import { personActivityLink } from "../../../components/person-activity-link.ts";
import { IconButton } from "../../../components/solid/icon-button.tsx";
import { Icon } from "../../../components/solid/icon.tsx";
import { ShortcutHint } from "../../../components/solid/kbd.tsx";
import { MobileNavToggle } from "../../../components/solid/mobile-nav-toggle.tsx";
import { renderSessionOwnerChip } from "../../../components/solid/session-presentation.tsx";
import { StrokeIcon } from "../../../components/solid/stroke-icon.tsx";
import { registerChatSessionEnglish } from "../../../i18n/locales/en-chat-session.ts";
import "../../../components/tooltip.ts";
import { sessionParticipantIdentityKey } from "../../../lib/chat/sender-label.ts";
import { redactLoginFailureError } from "../../../lib/connection-hints.ts";
import { KEYBOARD_SHORTCUT_COMBOS } from "../../../lib/keyboard-shortcut-contract.ts";
import { elementRef } from "../../../lib/reactive/element-ref.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import { HoverMarquee } from "../../../lib/solid/hover-marquee.tsx";
import { projectSessionPeople } from "../chat-mobile-people.ts";
import { PaneHeaderPresence, PaneSubagentStop } from "../chat-pane-header-view.tsx";
import { hasOfflineChatDevice } from "../chat-pane-placement.ts";
import { ChatDetails } from "./chat-details.tsx";
import {
  ChatPanelHeaderActions,
  ChatDashboardMenu,
  ChatPaneLayoutMenu,
} from "./chat-header-panel-actions.tsx";
import { ChatLazyBoundary } from "./chat-lazy-boundary.tsx";
import { AgentCrumb, IdentityCrumbs } from "./chat-pane-header-identity.tsx";
import type { ChatPaneHeaderPresentation, ChatPaneHeaderProps } from "./chat-pane-header.types.ts";
import type { MobileHeaderSlots } from "./chat-pane-mobile-chrome.runtime.tsx";
import { ChatPaneMobileComposition } from "./chat-pane-mobile-composition.tsx";
import { ChatPanePlacement } from "./chat-pane-placement.tsx";
import { ChatSessionPublicIndicator } from "./chat-session-sharing-shared.tsx";
import {
  ChatSessionSharing,
  ChatSessionSharingPlaceholder,
} from "./chat-session-sharing.solid.tsx";

registerEnglishCatalog(registerChatSessionEnglish);

const ContinueInTerminalDialog = lazy(() => import("./continue-in-terminal-dialog.tsx"), {
  export: "ContinueInTerminalDialog",
});

export function PaneHeaderView(props: ChatPaneHeaderPresentation) {
  return (
    <>
      <ChatPaneHeader {...props.header} />
      <Show when={props.continueInTerminal}>
        {(dialog) => (
          <ChatLazyBoundary onClose={() => dialog().onClose()}>
            <ContinueInTerminalDialog {...dialog()} />
          </ChatLazyBoundary>
        )}
      </Show>
    </>
  );
}

function DetailsGlyph() {
  return (
    <StrokeIcon stroke-width="1.6" aria-hidden="true">
      <circle cx="5" cy="7" r="3" />
      <circle cx="5" cy="17" r="3" />
      <path d="M13 7h8M13 17h8" />
    </StrokeIcon>
  );
}

export function ChatPaneHeader(props: ChatPaneHeaderProps) {
  // Pane activation must not replace the pointer target before its click.
  const detailsGlyph = <DetailsGlyph />;
  // One retained picker follows Dashboard between its side and main surfaces.
  // Its facts come directly from this reactive native header projection.
  const dashboardControls = (
    <ChatDashboardMenu
      {...props}
      mobile={props.mergedChrome}
      widgetMenu={props.dashboardWidgetMenu}
    />
  );
  onSettled(() => {
    props.setDashboardControls?.(dashboardControls);
    return () => props.setDashboardControls?.(undefined);
  });
  const Details = (detailsProps: {
    placement?: Parameters<typeof ChatPanePlacement>[0];
    onOpenMachine: () => void;
  }) => {
    const chat = createMemo(() => {
      const source = props.detailsControl?.chat;
      return source
        ? merge(source, {
            environment: merge(
              () => source.environment ?? {},
              () => ({
                placement: detailsProps.placement,
                onOpenMachine:
                  props.detailsControl?.nativePresentation === "mobile"
                    ? detailsProps.onOpenMachine
                    : undefined,
              }),
            ),
          })
        : undefined;
    });
    return (
      <Show when={props.detailsControl !== undefined}>
        <ChatDetails
          {...props.detailsControl!}
          chat={chat()}
          triggerContent={!props.mergedChrome ? detailsGlyph : undefined}
          mobileBindings={
            props.detailsControl?.mobileBindings
              ? {
                  ...props.detailsControl.mobileBindings,
                  versions: props.mobileVersions,
                }
              : undefined
          }
        />
      </Show>
    );
  };
  return (
    <ChatPaneMobileComposition
      header={props}
      details={Details}
      renderHeader={(sessionMenu, machineName, mountedDetails, mobileChrome) => (
        <ChatPaneHeaderChrome
          {...props}
          mobileChrome={mobileChrome}
          details={mountedDetails}
          sessionMenu={sessionMenu}
          machineName={machineName()}
        />
      )}
    />
  );
}

function ChatPaneHeaderChrome(
  props: ChatPaneHeaderProps & {
    mobileChrome: MobileHeaderSlots;
    details: Element;
    sessionMenu: Element;
    machineName?: string;
  },
) {
  const mobile = () => props.mobileChrome.active;
  let deviceStatus: HTMLSpanElement | undefined;
  const headerPeople = () =>
    projectSessionPeople(
      props.session,
      (props.mobileSharing ?? props.sharingControl)?.state?.result,
    ).filter(
      (person) =>
        !props.session?.owner?.actor.identity ||
        sessionParticipantIdentityKey(person.identity) !==
          sessionParticipantIdentityKey(props.session.owner.actor.identity),
    );
  const hasSharingControl = () =>
    props.sharingControl !== undefined || (!props.narrow && props.sharingPlaceholder !== undefined);
  const incognito = () =>
    (props.incognito ?? props.session?.incognito) || isIncognitoSessionKey(props.session?.key);

  const incognitoControl = (
    <Show when={incognito()}>
      <openclaw-tooltip
        prop:content={t("sessionsView.incognitoDescriptionTooltip")}
        placement="bottom"
        prop:openOnClick={true}
      >
        <IconButton
          class={
            mobile() ? "mobile-header__control mobile-header__incognito" : "chat-pane__incognito"
          }
          icon="incognito"
          label={t("sessionsView.incognitoLabel")}
          tooltip={false}
        />
      </openclaw-tooltip>
    </Show>
  );
  return (
    <div
      ref={[elementRef(props.onHeaderRef), (element) => props.mobileChrome.register(element)]}
      class={[
        "chat-pane__responsive-header",
        {
          "chat-pane__header": !mobile(),
          "agent-chat__header--mobile": mobile(),
          "mobile-header--incognito": mobile() && incognito(),
          "chat-pane__header--mobile": !mobile() && props.mergedChrome,
          "chat-pane__header--agent": !mobile() && Boolean(props.agent) && props.mergedChrome,
          "chat-pane__header--closable": props.onClosePane !== undefined,
          "chat-pane__header--stacked-status":
            !mobile() &&
            props.narrow &&
            (props.mergedChrome || !props.detailsControl) &&
            (props.runningSubagentCount ?? 0) > 0,
        },
      ]}
      role="group"
      inert={mobile() && !props.mobileChrome.presented}
      aria-label={(mobile() ? undefined : props.agent?.name) ?? props.title}
      tabindex={-1}
      onMouseDown={(event) => {
        if (!mobile()) {
          beginNativeWindowDrag(event);
        }
      }}
    >
      <div class={mobile() ? "mobile-header__leading" : "chat-pane__header-leading"}>
        <span
          class={props.mergedChrome && !mobile() ? "chat-pane__menu-slot" : "chat-pane__phone-slot"}
        >
          <openclaw-tooltip>
            <Show when={props.mergedChrome && !mobile()}>
              <span slot="content">
                <ShortcutHint
                  label={props.navDrawerOpen ? t("nav.collapse") : t("nav.expand")}
                  combo={KEYBOARD_SHORTCUT_COMBOS.toggleSidebar}
                />
              </span>
            </Show>
            <MobileNavToggle
              class={
                props.mergedChrome && !mobile()
                  ? "chat-pane__nav-toggle"
                  : "mobile-header__navigation"
              }
              open={props.navDrawerOpen ?? false}
              status={props.mergedChrome && !mobile() ? props.gatewayStatus?.kind : undefined}
            />
          </openclaw-tooltip>
        </span>
        {mobile() && incognitoControl}
        <Show when={mobile() || !props.agent || !props.mergedChrome || props.editing}>
          <IdentityCrumbs {...props} mobileHost={mobile()} />
        </Show>
        <span class="chat-pane__phone-slot">{props.mobileChrome.people}</span>
        <div class={mobile() ? "mobile-header__capsule" : "chat-pane__identity-actions"}>
          <span class="chat-pane__phone-slot">{props.mobileChrome.panelControls}</span>
          <span class={mobile() ? "mobile-header__actions" : "chat-pane__menu-slot"}>
            {props.sessionMenu}
          </span>
          <Show
            when={
              !props.mergedChrome &&
              !props.gatewayStatus?.kind &&
              hasOfflineChatDevice(props.session) &&
              props.machineName
            }
          >
            <span
              ref={(element) => {
                deviceStatus = element;
              }}
              class="chat-pane__device-offline"
              role="status"
              aria-live="polite"
            >
              <Icon name="monitor" />
              <HoverMarquee
                class="chat-pane__device-name"
                content={props.machineName}
                options={{ loop: true, host: () => deviceStatus }}
              />
              <span aria-hidden="true">·</span>
              <span>{t("sessionsView.machineOffline")}</span>
            </span>
          </Show>
        </div>
        <Show when={!mobile() && props.publicAccessIndicator}>
          {(indicator) => <ChatSessionPublicIndicator {...indicator()} />}
        </Show>
        {props.mergedChrome || props.detailsControl || hasSharingControl() ? undefined : (
          <PersonAvatarLink
            standalone
            link={
              props.showOwnerChip
                ? personActivityLink(
                    props.session?.owner?.actor.identity?.type === "profile"
                      ? props.session.owner.actor.identity.id
                      : undefined,
                    props.personActivity,
                    props.session?.owner?.actor.label,
                  )
                : null
            }
          >
            {renderSessionOwnerChip(
              props.showOwnerChip ? props.session?.owner?.actor : undefined,
              "header",
              props.session?.owner?.assignedAt !== undefined ? "owned" : "created",
              props.ownerViewing,
            )}
          </PersonAvatarLink>
        )}
        {!props.mergedChrome &&
        !props.detailsControl &&
        props.showOwnerChip &&
        headerPeople().length ? (
          <openclaw-viewer-facepile
            class="chat-pane__participants"
            prop:staticParticipants={headerPeople()}
            prop:totalCount={Math.max(props.session?.participantCount ?? 0, headerPeople().length)}
            prop:maxVisible={4}
            prop:personActivity={props.personActivity}
          />
        ) : undefined}
        <Show
          when={
            !mobile() && props.detailsControl?.nativePresentation !== "desktop"
              ? props.placementControl
              : undefined
          }
        >
          {(placement) => <ChatPanePlacement {...placement()} />}
        </Show>
      </div>
      <Show when={!mobile() && props.mergedChrome ? props.agent : undefined}>
        {(agent) => (
          <div class="chat-pane__header-agent">
            <AgentCrumb {...props} agent={agent()} />
          </div>
        )}
      </Show>
      <div class="chat-pane__header-trailing">
        <Show when={props.panelActionDestinations?.main}>
          <ChatPanelHeaderActions
            {...props.panelDefinitions?.find(
              (definition) =>
                definition.slot ===
                props.sidebarLayout?.columns[0]?.panels.find(
                  (panel) => panel.id === props.sidebarLayout?.mainPanelId,
                )?.slot,
            )}
          />
        </Show>
        <Show when={props.onToggleConversation}>
          <button
            type="button"
            class="btn btn--ghost chat-pane__chat-toggle"
            aria-pressed={props.conversationVisible ? "true" : "false"}
            title={t(
              props.conversationVisible ? "chat.sidePanel.hideChat" : "chat.sidePanel.showChat",
            )}
            onClick={() => props.onToggleConversation?.()}
          >
            <Icon name="messageSquare" />
            <span>{t("chat.sidePanel.conversation")}</span>
          </button>
        </Show>
        <div class="chat-pane__actions">
          <Show when={!props.mergedChrome}>
            <Show
              when={
                props.gatewayStatus?.kind && props.gatewayStatus.kind !== "connected"
                  ? props.gatewayStatus.kind
                  : null
              }
            >
              {(kind) => (
                <openclaw-tooltip
                  prop:content={
                    props.gatewayStatus?.lastError
                      ? redactLoginFailureError(props.gatewayStatus.lastError)
                      : ""
                  }
                >
                  <div class="chat-pane__connection">
                    {/* Visual only: the app shell's live region owns connection announcements. */}
                    <span class="chat-pane__connection-state">
                      <span
                        class={[
                          "chat-pane__connection-icon",
                          {
                            btn__spinner:
                              kind() !== "offline" &&
                              kind() !== "reload-required" &&
                              kind() !== "suspended" &&
                              kind() !== "suspending",
                          },
                        ]}
                        aria-hidden="true"
                      >
                        <Show
                          when={
                            kind() === "offline" ||
                            kind() === "reload-required" ||
                            kind() === "suspended" ||
                            kind() === "suspending"
                          }
                        >
                          <Icon
                            name={
                              kind() === "offline" || kind() === "reload-required"
                                ? "alertTriangle"
                                : "pause"
                            }
                          />
                        </Show>
                      </span>
                      {props.savedConversation
                        ? t("chat.savedConversation", { status: t(`connection.${kind()}`) })
                        : t(`connection.${kind()}`)}
                    </span>
                    <Show when={canRetryGatewayStatus(kind()) && props.gatewayStatus?.onRetry}>
                      <span class="chat-pane__connection-divider" aria-hidden="true" />
                      <button
                        type="button"
                        class="chat-pane__connection-retry"
                        onClick={() => props.gatewayStatus?.onRetry?.()}
                      >
                        {t("common.retry")}
                      </button>
                    </Show>
                  </div>
                </openclaw-tooltip>
              )}
            </Show>
          </Show>
          <Show when={!props.narrow && (props.mergedChrome || !props.detailsControl)}>
            <RunningSubagents count={props.runningSubagentCount} />
          </Show>
          <Show when={props.runAction}>{(action) => <PaneSubagentStop {...action()} />}</Show>
          {!mobile() && incognitoControl}
          <Show when={!props.mergedChrome}>
            <Show when={props.presence}>
              {(presence) => <PaneHeaderPresence {...presence()} />}
            </Show>
          </Show>
          <Show
            when={props.sharingControl}
            fallback={
              <Show when={!props.narrow && props.sharingPlaceholder}>
                {(display) => <ChatSessionSharingPlaceholder display={display()} />}
              </Show>
            }
          >
            {(sharing) => <ChatSessionSharing {...sharing()} />}
          </Show>
          {props.details}
          {/* The observed row (and its menu) retires offline; cached Details stays local. */}
          <Show
            when={
              !props.session &&
              (props.mergedChrome || props.detailsControl?.externalTrigger) &&
              props.onOpenDetails
            }
          >
            <button
              type="button"
              class="chat-details-toggle"
              aria-label={t("chat.sessionDetails.title")}
              onClick={(event) => props.onOpenDetails?.(event.currentTarget)}
            >
              <Show
                when={!props.mergedChrome}
                fallback={
                  <>
                    <Icon name="listChecks" />
                    <span>{t("chat.sessionDetails.title")}</span>
                  </>
                }
              >
                <DetailsGlyph />
              </Show>
            </button>
          </Show>
          <Show when={props.mergedChrome && !mobile()}>
            <ChatPaneLayoutMenu {...props} mobile />
          </Show>
          <Show
            when={!props.mergedChrome && !props.externalPanelsToggle && props.onToggleSidePanel}
          >
            <IconButton
              size={28}
              class="chat-pane__panels-toggle"
              label={t("chat.sessionHeader.panels")}
              icon={
                props.sidebarLayout?.open === true && !props.sidebarLayout.expanded
                  ? "sessionPanelsActive"
                  : "sessionPanels"
              }
              aria-expanded={
                props.sidebarLayout?.open === true && !props.sidebarLayout.expanded
                  ? "true"
                  : "false"
              }
              onClick={() => props.onToggleSidePanel?.()}
            />
          </Show>
        </div>
        {/* Inactive panes hide session actions, but must keep their close control. */}
        <Show when={!props.mergedChrome && props.onClosePane}>
          <IconButton
            class="chat-pane__close"
            icon="x"
            label={t("chat.splitView.closePane")}
            tooltip={false}
            disabled={props.actionsDisabled}
            onClick={() => props.onClosePane?.(props.paneId)}
          />
        </Show>
      </div>
      <span class="chat-pane__phone-slot">{props.mobileChrome.notice}</span>
      <Show when={!mobile() && props.narrow && (props.mergedChrome || !props.detailsControl)}>
        <RunningSubagents count={props.runningSubagentCount} />
      </Show>
    </div>
  );
}

function RunningSubagents(props: { count?: number }) {
  return (
    <Show when={(props.count ?? 0) > 0}>
      <span class="chat-pane__subagents-running">
        <span aria-hidden="true">
          <Icon name="bot" />
        </span>
        {t("chat.sessionHeader.subagentsRunning", { count: String(props.count) })}
      </span>
    </Show>
  );
}
