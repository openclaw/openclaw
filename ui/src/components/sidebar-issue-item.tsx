import { For, Show, createMemo } from "solid-js";
import type {
  MentionInboxItem,
  PluginNotificationItem,
} from "../../../packages/gateway-protocol/src/index.js";
import { pathForRoute } from "../app-route-paths.ts";
import type { ApplicationContext } from "../app/context.ts";
import type { ExecApprovalDecision, ExecApprovalRequest } from "../app/exec-approval.ts";
import { hasNativeUpdateBridge } from "../app/native-link-routing.ts";
import type { UpdateProgress } from "../app/update-confirmation.ts";
import { isUpdateActionable } from "../app/update-schedule-projection.ts";
import { registerPluginNotificationsEnglish } from "../i18n/locales/en-plugin-notifications.ts";
import { registerSidebarAttentionEnglish } from "../i18n/locales/en-sidebar-attention.ts";
import { canCallGatewayMethod } from "../lib/gateway-methods.ts";
import { handleNavigationClick, shouldHandleNavigationClick } from "../lib/navigation-click.ts";
import type { PresenceViewer } from "../lib/presence-users.ts";
import { registerEnglishCatalog, t } from "../lib/reactive/i18n.ts";
import { sessionNavigationTarget } from "../lib/sessions/route-navigation.ts";
import { areUiSessionKeysEquivalent } from "../lib/sessions/session-key.ts";
import { pluginPageLocation } from "../plugins/page-location.ts";
import { SidebarApprovalRow } from "./exec-approval-card-solid.tsx";
import type { SidebarAttentionItem } from "./sidebar-attention-entries.ts";
import { sidebarAttentionFocusRef } from "./sidebar-attention-focus.ts";
import {
  SidebarDismissButton,
  SidebarNotificationCard,
  SidebarRowHeading,
} from "./sidebar-notification-card.tsx";
import { SidebarUpdateCard } from "./sidebar-update-card.tsx";
import { Icon } from "./solid/icon.tsx";
import { ViewerAvatar } from "./solid/viewer-facepile.tsx";
import { askBrandLabel } from "./theme-brand-label.ts";

registerEnglishCatalog(registerSidebarAttentionEnglish);
registerEnglishCatalog(registerPluginNotificationsEnglish);

type SidebarIssueItemHandlers = {
  basePath: string;
  onDismiss?: () => void;
  onNavigate: ApplicationContext["navigate"];
  onOpen: (item: SidebarAttentionItem) => void;
};

export function renderSidebarMentionItem(params: {
  mention: MentionInboxItem;
  context: Pick<ApplicationContext, "basePath" | "gateway">;
  dismissing: boolean;
  canDismiss: boolean;
  onDismiss: () => void;
  onNavigate: ApplicationContext["navigate"];
}) {
  const mention = createMemo(() => params.mention);
  const sender = createMemo<PresenceViewer>(() => ({
    id: mention().senderProfileId,
    identity: { type: "profile", id: mention().senderProfileId },
    name: mention().senderLabel,
    avatarUrl: mention().senderAvatarUrl,
    watchedSessions: [],
  }));
  const label = createMemo(() => t("attention.mentions.from", { sender: mention().senderLabel }));
  const target = createMemo(() => {
    const page = mention().pluginPage;
    if (page) {
      const tabs = params.context.gateway.snapshot.hello?.controlUiTabs;
      const options = pluginPageLocation(tabs, page.pluginId, page, params.context.basePath);
      return { route: options.route, options, href: options.pathname + options.search };
    }
    return {
      route: "chat" as const,
      ...sessionNavigationTarget({
        face: "chat",
        sessionKey: mention().sessionKey,
        fallbackAgentId: mention().agentId,
        basePath: params.context.basePath,
        row: { key: mention().sessionKey, displayName: mention().sessionTitle },
        exactKey: true,
      }),
    };
  });
  return (
    <Show when={mention().id} keyed>
      {(id) => (
        <article
          class="sidebar-mention-row"
          inert={params.dismissing}
          data-attention-kind="mention"
          data-mention-id={id}
          aria-label={label()}
        >
          <SidebarNotificationCard
            title={mention().sessionTitle}
            detail={label()}
            timestampMs={mention().createdAt}
            icon={<ViewerAvatar user={sender()} markAsViewer={false} variant="footer" />}
            onDismiss={params.onDismiss}
            dismissing={params.dismissing}
            dismissDisabled={!params.canDismiss}
            body={
              <>
                {mention().excerpt ? (
                  <p class="sidebar-mention-row__excerpt">{mention().excerpt}</p>
                ) : null}
                <div class="sidebar-issues-panel__actions sidebar-mention-row__actions">
                  <a
                    ref={sidebarAttentionFocusRef()}
                    class="sidebar-issues-panel__action sidebar-issues-panel__action--primary"
                    href={target().href}
                    onClick={(event) =>
                      handleNavigationClick(event, () => {
                        params.onNavigate(target().route, target().options);
                      })
                    }
                  >
                    {t("attention.mentions.open")}
                  </a>
                </div>
              </>
            }
          />
        </article>
      )}
    </Show>
  );
}

export function renderSidebarPluginNotificationItem(params: {
  notification: PluginNotificationItem;
  context: Pick<ApplicationContext, "basePath" | "gateway">;
  dismissing: boolean;
  onDismiss: () => void;
  onMute: () => void;
  onNavigate: ApplicationContext["navigate"];
}) {
  const notification = createMemo(() => params.notification);
  const target = createMemo(() => {
    const { page } = notification();
    const tabs = params.context.gateway.snapshot.hello?.controlUiTabs;
    return pluginPageLocation(tabs, page.pluginId, page, params.context.basePath);
  });
  return (
    <Show when={notification().id} keyed>
      {(id) => (
        <article
          class="sidebar-mention-row"
          inert={params.dismissing}
          data-attention-kind="plugin"
          data-plugin-notification-id={id}
          aria-label={`${notification().pluginName}: ${notification().title}`}
        >
          <SidebarNotificationCard
            title={notification().title}
            detail={notification().pluginName}
            timestampMs={notification().alertedAt}
            icon={<Icon name="plug" />}
            onDismiss={params.onDismiss}
            dismissing={params.dismissing}
            body={
              <>
                <Show when={notification().body}>
                  {(body) => <p class="sidebar-mention-row__excerpt">{body()}</p>}
                </Show>
                <div class="sidebar-issues-panel__actions sidebar-mention-row__actions">
                  <a
                    ref={sidebarAttentionFocusRef()}
                    class="sidebar-issues-panel__action sidebar-issues-panel__action--primary"
                    href={target().pathname + target().search}
                    onClick={(event) =>
                      handleNavigationClick(event, () => {
                        params.onNavigate(target().route, target());
                      })
                    }
                  >
                    {t("attention.mentions.open")}
                  </a>
                  <button
                    ref={sidebarAttentionFocusRef()}
                    type="button"
                    class="sidebar-issues-panel__action"
                    onClick={() => params.onMute()}
                  >
                    {t("pluginNotifications.mute", { plugin: notification().pluginName })}
                  </button>
                </div>
              </>
            }
          />
        </article>
      )}
    </Show>
  );
}

export function renderSidebarApprovalItem(params: {
  approval: ExecApprovalRequest;
  pending?: boolean;
  context: ApplicationContext;
  onNavigate: ApplicationContext["navigate"];
  onDecision: (event: Event, approvalId: string, decision: ExecApprovalDecision) => void;
}) {
  const snapshot = () => params.context.overlays.snapshot;
  const sessionKey = createMemo(() => params.approval.request.sessionKey?.trim());
  const session = () => {
    const key = sessionKey();
    return key
      ? params.context.sessions.state.result?.sessions.find((candidate) =>
          areUiSessionKeysEquivalent(candidate.key, key),
        )
      : undefined;
  };
  const sessionTarget = createMemo(() => {
    const key = sessionKey();
    return key
      ? sessionNavigationTarget({ context: params.context, face: "chat", sessionKey: key })
      : null;
  });
  return (
    <SidebarApprovalRow
      approval={params.approval}
      busy={params.pending || snapshot().approvalBusy}
      connected={params.context.gateway.snapshot.phase === "connected"}
      canGrant={snapshot().approvalCanGrant}
      error={snapshot().approvalErrors.get(params.approval.id) ?? null}
      openSessionHref={sessionTarget()?.href}
      sessionTitle={session()?.displayName?.trim() || session()?.label?.trim()}
      onDecision={params.onDecision}
      onOpenSession={(event) => {
        if (!shouldHandleNavigationClick(event)) {
          return;
        }
        event.preventDefault();
        const target = sessionTarget();
        if (target) {
          params.onNavigate("chat", target.options);
        }
      }}
    />
  );
}

export function renderSidebarUpdateSurface(params: {
  context: Pick<ApplicationContext, "gateway" | "overlays">;
  onDismiss?: () => void;
  onNavigate: () => void;
  watchUpdateProgress: ((listener: (progress: UpdateProgress) => void) => () => void) | undefined;
}) {
  const context = params.context;
  const snapshot = () => params.context.overlays.snapshot;
  const gateway = () => params.context.gateway.snapshot;
  const canCheck = () => canCallGatewayMethod(gateway(), "update.status", "operator.admin");
  const prepareRetry = async () => {
    const canRetry = () => {
      const liveGateway = context.gateway.snapshot;
      const liveUpdate = context.overlays.snapshot;
      return (
        !hasNativeUpdateBridge() &&
        liveGateway.phase === "connected" &&
        canCallGatewayMethod(liveGateway, "update.status", "operator.admin") &&
        canCallGatewayMethod(liveGateway, "update.run", "operator.admin") &&
        !liveUpdate.updateRunning &&
        !liveUpdate.updateReconciliationPending &&
        liveUpdate.updateSchedule?.campaign?.state !== "applying"
      );
    };
    if (!canRetry() || !(await context.overlays.refreshUpdateStatus()) || !canRetry()) {
      return null;
    }
    const { updateAvailable, updateSchedule } = context.overlays.snapshot;
    return isUpdateActionable(updateAvailable, updateSchedule, false)
      ? { updateAvailable, updateSchedule }
      : null;
  };
  return (
    <SidebarUpdateCard
      class="sidebar-issues-panel__update"
      data-attention-kind="updateAvailable"
      compact={true}
      updateAvailable={snapshot().updateAvailable}
      updateSchedule={snapshot().updateSchedule}
      heldUpdateCampaignId={snapshot().heldUpdateCampaignId}
      updateBusy={snapshot().updateRunning || snapshot().updateReconciliationPending}
      updateRun={snapshot().updateRun}
      updateRunAcknowledged={snapshot().updateRunAcknowledged}
      connected={gateway().phase === "connected"}
      serving={gateway().hello?.server}
      onAcknowledge={() => context.overlays.acknowledgeUpdateRun()}
      prepareRetry={prepareRetry}
      canStartNativeUpdate={() =>
        canCallGatewayMethod(context.gateway.snapshot, "update.run", "operator.admin")
      }
      onCheckStatus={canCheck() ? () => context.overlays.refreshUpdateStatus() : undefined}
      statusBanner={snapshot().updateStatusBanner}
      watchUpdateProgress={params.watchUpdateProgress}
      canUpdate={canCheck() && canCallGatewayMethod(gateway(), "update.run", "operator.admin")}
      canNativeUpdate={canCallGatewayMethod(gateway(), "update.run", "operator.admin")}
      canHoldUpdate={canCallGatewayMethod(gateway(), "update.hold", "operator.admin")}
      onUpdate={() => void context.overlays.runUpdate()}
      captureUpdateTarget={context.overlays.captureUpdateTarget}
      refreshRequired={false}
      onHoldUpdate={() => context.overlays.holdUpdate()}
      onReviewUpdate={params.onNavigate}
      onDismiss={params.onDismiss}
    />
  );
}

function SidebarItemMeta(props: { item: SidebarAttentionItem }) {
  return (
    <Show
      when={props.item.meta}
      fallback={
        <span class="sidebar-issues-panel__state" title={props.item.detail}>
          {props.item.detail}
        </span>
      }
    >
      {(meta) => (
        <span class="sidebar-issues-panel__state-row" title={props.item.detail}>
          <span class="sidebar-issues-panel__meta-status">{meta().status}</span>
          {meta().context ? (
            <>
              <span aria-hidden="true">·</span>
              <span class="sidebar-issues-panel__meta-context">{meta().context}</span>
            </>
          ) : null}
        </span>
      )}
    </Show>
  );
}

function SidebarIssueContent(props: { item: SidebarAttentionItem }) {
  return (
    <>
      <span class="sidebar-issues-panel__icon" aria-hidden="true">
        <Icon name={props.item.icon} />
      </span>
      <span class="sidebar-issues-panel__content">
        <SidebarRowHeading title={props.item.label} timestampMs={props.item.arrivedAtMs} />
        <SidebarItemMeta item={props.item} />
      </span>
    </>
  );
}

export function SidebarIssueItem(props: {
  item: SidebarAttentionItem;
  handlers: SidebarIssueItemHandlers;
}) {
  const navigation = createMemo(() => {
    const action = props.item.action;
    return action.kind === "navigate" ? action : null;
  });
  const visibleFacts = createMemo(() => {
    const action = props.item.action;
    if (action.kind === "gatewayHealth") {
      return action.facts;
    }
    return action.kind === "askCustodian"
      ? action.alert.facts.filter((fact) => fact !== props.item.label)
      : action.kind === "openClawIdBrowserApproval"
        ? props.item.detail.split("\n")
        : action.kind === "openClawIdRecovery" || action.kind === "guide"
          ? [props.item.detail]
          : action.kind === "openClawIdStandby"
            ? props.item.detail.split("\n")
            : [];
  });
  return (
    <Show
      when={navigation()}
      fallback={
        <details
          class={[
            "sidebar-issues-panel__details",
            `sidebar-issues-panel__details--${props.item.severity}`,
          ]}
          data-attention-kind={props.item.kind}
        >
          <summary
            ref={sidebarAttentionFocusRef("row")}
            class="sidebar-issues-panel__summary"
            data-issue-row-focus
          >
            <SidebarIssueContent item={props.item} />
            <SidebarDismissButton
              itemLabel={props.item.label}
              onDismiss={props.handlers.onDismiss}
            />
          </summary>
          <div class="sidebar-issues-panel__body">
            {visibleFacts().length ? (
              <ul class="sidebar-issues-panel__facts">
                <For each={visibleFacts()}>{(fact) => <li>{fact}</li>}</For>
              </ul>
            ) : null}
            <Show when={props.item.action.kind === "guide" ? props.item.action : null}>
              {(guide) => (
                <div class="sidebar-issues-panel__actions">
                  <a
                    ref={sidebarAttentionFocusRef()}
                    class="sidebar-issues-panel__action sidebar-issues-panel__action--primary"
                    href={guide().href}
                    target="_blank"
                    rel="noreferrer"
                  >
                    {guide().label}
                  </a>
                </div>
              )}
            </Show>
            <Show
              when={
                props.item.action.kind !== "openClawIdStandby" &&
                props.item.action.kind !== "guide" &&
                (props.item.action.kind !== "gatewayHealth" || props.item.action.canOpenChat)
              }
            >
              <div class="sidebar-issues-panel__actions">
                <Show when={props.item.inlineAction}>
                  {(action) => (
                    <button
                      ref={sidebarAttentionFocusRef()}
                      type="button"
                      class="sidebar-issues-panel__action sidebar-issues-panel__action--primary"
                      onClick={() => props.handlers.onNavigate(action().routeId)}
                    >
                      {action().label}
                    </button>
                  )}
                </Show>
                <button
                  ref={sidebarAttentionFocusRef()}
                  type="button"
                  class={[
                    "sidebar-issues-panel__action",
                    { "sidebar-issues-panel__action--primary": !props.item.inlineAction },
                  ]}
                  onClick={() => props.handlers.onOpen(props.item)}
                >
                  {props.item.action.kind === "openClawIdRecovery" ||
                  props.item.action.kind === "openClawIdBrowserApproval"
                    ? props.item.action.label
                    : props.item.action.kind === "gatewayHealth"
                      ? t("attention.gatewayHealth.investigate")
                      : askBrandLabel()}
                </button>
                <Show when={props.item.action.kind === "gatewayHealth" ? props.item.action : null}>
                  {(health) => (
                    <button
                      ref={sidebarAttentionFocusRef()}
                      type="button"
                      class="sidebar-issues-panel__action"
                      onClick={() =>
                        props.handlers.onOpen({
                          ...props.item,
                          action: { ...health(), repair: true },
                        })
                      }
                    >
                      {t("attention.gatewayHealth.repair")}
                    </button>
                  )}
                </Show>
              </div>
            </Show>
          </div>
        </details>
      }
    >
      {(action) => (
        <div
          class={[
            "sidebar-issues-panel__details",
            `sidebar-issues-panel__details--${props.item.severity}`,
          ]}
          data-attention-kind={props.item.kind}
        >
          <div class="sidebar-issues-panel__summary sidebar-issues-panel__summary--navigation">
            <a
              ref={sidebarAttentionFocusRef("row")}
              class="sidebar-issues-panel__navigation-link"
              href={`${pathForRoute(action().routeId, props.handlers.basePath)}${action().search ?? ""}${action().hash ?? ""}`}
              data-issue-row-focus
              onClick={(event) =>
                handleNavigationClick(event, () => {
                  const { routeId, search, hash } = action();
                  props.handlers.onNavigate(routeId, search || hash ? { search, hash } : undefined);
                })
              }
            >
              <SidebarIssueContent item={props.item} />
            </a>
            <SidebarDismissButton
              itemLabel={props.item.label}
              onDismiss={props.handlers.onDismiss}
            />
          </div>
        </div>
      )}
    </Show>
  );
}
