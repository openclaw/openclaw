import { createMemo, createSignal, For, Match, onSettled, Show, Switch } from "solid-js";
import { createDeferredCore } from "../../../src/shared/deferred.ts";
import { pathForRoute } from "../app-route-paths.ts";
import type { ApplicationContext } from "../app/context-types.ts";
import type { ExecApprovalDecision } from "../app/exec-approval.ts";
import type { MentionsCapability } from "../app/mentions.ts";
import { isMobileNavLayout } from "../app/mobile-nav-layout.ts";
import { isCustodianPanelAvailable } from "../app/panel-availability.ts";
import { retryControlUiImport } from "../app/stale-chunk-reload.ts";
import type { UpdateProgress } from "../app/update-confirmation.ts";
import { registerPluginNotificationsEnglish } from "../i18n/locales/en-plugin-notifications.ts";
import { registerSidebarAttentionEnglish } from "../i18n/locales/en-sidebar-attention.ts";
import { formatUiError } from "../lib/format-error.ts";
import { canCallGatewayMethod } from "../lib/gateway-methods.ts";
import { bindSheetDismissGesture, slideSheetOut } from "../lib/motion/sheet-dismiss.ts";
import {
  projectGateway,
  projectMentions,
  projectPluginNotifications,
  projectOverlays,
} from "../lib/reactive/application.ts";
import { useApplication } from "../lib/reactive/context.ts";
import { registerEnglishCatalog, t } from "../lib/reactive/i18n.ts";
import { createScrollStateRef } from "../lib/reactive/scroll-state.ts";
import {
  sharedAgentIdentityProjection,
  sharedAgentsProjection,
  sharedSessionsRevision,
} from "../lib/reactive/shared-application-projections.ts";
import { createTimeout } from "../lib/reactive/timers.ts";
import {
  resolveSessionNavigationAgentId,
  sessionNavigationTarget,
} from "../lib/sessions/route-navigation.ts";
import { showToast } from "../lib/toast.ts";
import { createApprovalDecisionPresentation } from "./approval-decision-presentation.ts";
import { registerModalSurface } from "./overlay-registry.ts";
import "../styles/sidebar-menus.css";
import "../styles/sidebar-issues.css";
import { CUSTODIAN_PANEL_TOGGLE_EVENT } from "./panel-toggle-contract.ts";
import type { SidebarAttentionDismissal } from "./sidebar-attention-dismissals.ts";
import {
  inboxEntryIdentity,
  sidebarInboxEntryDismissals,
  sidebarInboxEntryMatchesTab,
  sidebarInboxTabCounts,
  type SidebarAttentionItem,
  type SidebarInboxEntry,
} from "./sidebar-attention-entries.ts";
import {
  SidebarAttentionFocusContext,
  type SidebarAttentionFocus,
  type SidebarAttentionFocusKind,
} from "./sidebar-attention-focus.ts";
import "../styles/hub-tabs.css";
import { SidebarAttentionStoreOwner } from "./sidebar-attention-store.ts";
import { canOpenGatewayHealthChat } from "./sidebar-gateway-health.ts";
import { createSidebarPersonalExit } from "./sidebar-inbox-rows.ts";
import {
  renderSidebarApprovalItem as SidebarApprovalItem,
  SidebarIssueItem,
  renderSidebarMentionItem as SidebarMentionItem,
  renderSidebarPluginNotificationItem as SidebarPluginNotificationItem,
  renderSidebarUpdateSurface as SidebarUpdateSurface,
} from "./sidebar-issue-item.tsx";
import { ISSUE_TABS, type IssueTab } from "./sidebar-issues-tabs.ts";
import { renderSidebarOutboxItem as SidebarOutboxItem } from "./sidebar-outbox-item.tsx";
import { HubTabs } from "./solid/hub-tabs.tsx";
import { Icon } from "./solid/icon.tsx";
import "./menu-surface.ts";
import { Menu, type MenuItem } from "./solid/menu.tsx";

registerEnglishCatalog(registerSidebarAttentionEnglish);
registerEnglishCatalog(registerPluginNotificationsEnglish);
export type SidebarAttentionPanelPosition = { left: number } & (
  | { anchor: "top"; top: number }
  | { anchor: "bottom"; bottom: number }
);
export function sidebarAttentionPanelPosition(trigger: HTMLElement): SidebarAttentionPanelPosition {
  const rect = trigger.getBoundingClientRect();
  const rail = !trigger.closest(".shell--mobile-nav") ? trigger.closest(".sidebar-rail") : null;
  const width = Math.min(390, globalThis.innerWidth - 16);
  const preferredLeft = rail
    ? rail.getBoundingClientRect().right + 8
    : rect.left + rect.width / 2 - width / 2;
  const left = Math.max(8, Math.min(preferredLeft, globalThis.innerWidth - width - 8));
  return rect.top < globalThis.innerHeight / 2
    ? { left, anchor: "top", top: Math.max(8, rail ? rect.top : rect.bottom + 8) }
    : {
        left,
        anchor: "bottom",
        bottom: Math.max(
          8,
          rail ? globalThis.innerHeight - rect.bottom + 4 : globalThis.innerHeight - rect.top + 8,
        ),
      };
}

export async function openSidebarAttentionItem(
  item: SidebarAttentionItem,
  context: ApplicationContext,
  onNavigate: ApplicationContext["navigate"] | undefined,
  isCurrent: () => boolean,
): Promise<void> {
  if (item.action.kind === "navigate") {
    onNavigate?.(item.action.routeId);
    return;
  }
  if (item.action.kind === "openClawIdStandby" || item.action.kind === "guide") {
    return;
  }
  if (
    item.action.kind === "openClawIdBrowserApproval" ||
    item.action.kind === "openClawIdRecovery"
  ) {
    const client = context.gateway.snapshot.client;
    try {
      const { openOwnerInboxAction } = await retryControlUiImport(
        () => import("../lib/openclaw-id/open-browser-approval.ts"),
      );
      await openOwnerInboxAction(
        context,
        item.action,
        () => isCurrent() && client === context.gateway.snapshot.client,
      );
    } catch (error) {
      showToast({ message: formatUiError(error), severity: "error" });
    } finally {
      if (item.action.kind === "openClawIdRecovery") {
        context.sidebarAttention.refreshOpenClawId();
      }
    }
    return;
  }
  try {
    if (item.action.kind === "gatewayHealth") {
      const { hello, client } = context.gateway.snapshot;
      const currentAlert = () => {
        const snapshot = context.gateway.snapshot;
        if (
          !isCurrent() ||
          snapshot.hello !== hello ||
          snapshot.client !== client ||
          !canOpenGatewayHealthChat(snapshot)
        ) {
          return undefined;
        }
        const alert = context.sidebarAttention.entries.find(
          (entry) =>
            entry.type === "attention" &&
            entry.kind === item.kind &&
            entry.signature === item.signature,
        );
        return alert?.type === "attention" && alert.action.kind === "gatewayHealth"
          ? { label: alert.label, facts: alert.action.facts }
          : undefined;
      };
      if (!currentAlert()) {
        return;
      }
      const agentId = resolveSessionNavigationAgentId(context);
      const created = await context.sessions.createResult(
        { agentId },
        { reconciliation: "background" },
      );
      const alert = currentAlert();
      if (!created || !alert) {
        return;
      }
      const draft = t(
        item.action.repair
          ? "attention.gatewayHealth.repairQuestion"
          : "attention.gatewayHealth.investigateQuestion",
        { alert: alert.label, facts: alert.facts.join("\n") },
      );
      const { options } = sessionNavigationTarget({
        context,
        face: "chat",
        sessionKey: created.key,
        agentId,
        exactKey: true,
        focusComposer: true,
        draft,
      });
      (onNavigate ?? context.navigate)("chat", options);
      return;
    }
    const { custodianAlertStore } = await retryControlUiImport(
      () => import("../pages/custodian/custodian-alert-store.ts"),
    );
    if (!isCurrent()) {
      return;
    }
    custodianAlertStore.present(item.action.alert);
    if (isCustodianPanelAvailable(context.gateway)) {
      window.dispatchEvent(
        new CustomEvent(CUSTODIAN_PANEL_TOGGLE_EVENT, { detail: { open: true } }),
      );
    } else {
      (onNavigate ?? context.navigate)("custodian");
    }
  } catch (error) {
    if (isCurrent()) {
      showToast({ message: formatUiError(error), severity: "error" });
    }
  }
}

export type SidebarAttentionPanelParams = {
  entries: readonly SidebarInboxEntry[];
  isNew?: (entry: SidebarInboxEntry) => boolean;
  onClose: () => void;
  onDismiss: (dismissal: SidebarAttentionDismissal) => void;
  onNavigate: ApplicationContext["navigate"];
  onOpen: (item: SidebarAttentionItem) => void;
  listRef?: (element: HTMLDivElement | null) => void;
  panelPosition: SidebarAttentionPanelPosition;
  watchUpdateProgress?: (listener: (progress: UpdateProgress) => void) => () => void;
};

function createSidebarAttentionFocus(
  root: () => HTMLElement,
  list: () => HTMLElement | null,
): SidebarAttentionFocus {
  const targets = new Map<HTMLElement, SidebarAttentionFocusKind>();
  const ordered = (row: boolean) =>
    [...targets]
      .filter(
        ([element, kind]) =>
          element.isConnected &&
          root().contains(element) &&
          !element.closest("[inert]") &&
          (row ? kind !== "control" : kind !== "row-only"),
      )
      .map(([element]) => element)
      .toSorted((left, right) =>
        left.compareDocumentPosition(right) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1,
      );
  return {
    async keepRow(target, work) {
      const row = target.closest("[data-approval-id]");
      const inRow = (element: HTMLElement) => row?.contains(element) ?? false;
      const focused = document.activeElement;
      let rowIndex = ordered(true).findIndex(inRow);
      const removal = createDeferredCore();
      const observer = new MutationObserver(() => {
        if (target.isConnected) {
          rowIndex = ordered(true).findIndex(inRow);
        } else {
          removal.resolve();
        }
      });
      observer.observe(root(), { childList: true, subtree: true });
      try {
        await Promise.race([work, removal.promise]);
      } finally {
        observer.disconnect();
      }
      onSettled(() => {
        const current = document.activeElement;
        const moved = current !== focused && current !== document.body;
        if (!root().isConnected || target.isConnected || moved) {
          return;
        }
        const remaining = ordered(true);
        const next =
          remaining.find(inRow) ??
          remaining[Math.min(Math.max(rowIndex, 0), remaining.length - 1)] ??
          list();
        next?.focus();
      });
    },
    add(element, kind = "control") {
      targets.set(element, kind);
    },
    ref(kind = "control") {
      let element: HTMLElement | undefined;
      onSettled(() => {
        if (!element) {
          return undefined;
        }
        const target = element;
        targets.set(target, kind);
        return () => targets.delete(target);
      });
      return (target) => {
        element = target;
      };
    },
    rows: () => ordered(true),
    controls: () =>
      ordered(false).filter((element) => {
        const closedDetails = element.closest("details:not([open])");
        const insideSummary =
          element.tagName === "SUMMARY" || Boolean(element.parentElement?.closest("summary"));
        return (
          !element.hasAttribute("disabled") &&
          !element.closest("[hidden]") &&
          (!closedDetails || insideSummary)
        );
      }),
  };
}

function SidebarInboxItem(props: {
  entry: SidebarInboxEntry;
  panel: SidebarAttentionPanelParams;
  approvalPending: boolean;
  onApprovalDecision: (event: Event, approvalId: string, decision: ExecApprovalDecision) => void;
  dismissMentions: (ids: readonly string[]) => void;
  dismissOpenedMention: MentionsCapability["dismiss"];
  readContext: () => ApplicationContext;
  isMentionDismissing: (id: string) => boolean;
  dismissPlugins: (ids: readonly string[]) => void;
  mutePlugin: (pluginId: string) => void;
  isPluginDismissing: (id: string) => boolean;
}) {
  const dismiss = () => {
    for (const dismissal of sidebarInboxEntryDismissals(props.entry)) {
      props.panel.onDismiss(dismissal);
    }
  };
  return (
    <Switch>
      <Match when={props.entry.type === "outbox" ? props.entry : null}>
        {(entry) => (
          <SidebarOutboxItem
            entry={entry()}
            onNavigate={(route, options) => props.panel.onNavigate(route, options)}
          />
        )}
      </Match>
      <Match when={props.entry.type === "approval" ? props.entry : null}>
        {(entry) => (
          <SidebarApprovalItem
            approval={entry().approval}
            pending={props.approvalPending}
            context={props.readContext()}
            onNavigate={(route, options) => props.panel.onNavigate(route, options)}
            onDecision={props.onApprovalDecision}
          />
        )}
      </Match>
      <Match when={props.entry.type === "attention" ? props.entry : null}>
        {(entry) => (
          <SidebarIssueItem
            item={entry()}
            handlers={{
              get basePath() {
                return props.readContext().basePath;
              },
              get onDismiss() {
                return props.entry.dismissal ? dismiss : undefined;
              },
              onNavigate: (route, options) => {
                const recovery = entry().inlineAction;
                if (recovery?.routeId === route && recovery.agentId) {
                  props.readContext().settingsAgentSelection.set(recovery.agentId);
                }
                props.panel.onNavigate(route, options);
              },
              onOpen: (item) => props.panel.onOpen(item),
            }}
          />
        )}
      </Match>
      <Match when={props.entry.type === "mention" ? props.entry : null}>
        {(entry) => (
          <SidebarMentionItem
            mention={entry().mention}
            context={props.readContext()}
            dismissing={props.isMentionDismissing(entry().mention.id)}
            canDismiss={canCallGatewayMethod(
              props.readContext().gateway.snapshot,
              "mentions.dismiss",
              "operator.read",
            )}
            onDismiss={() => props.dismissMentions([entry().mention.id])}
            onNavigate={(route, options) => {
              void props.dismissOpenedMention([entry().mention.id]);
              props.panel.onNavigate(route, options);
            }}
          />
        )}
      </Match>
      <Match when={props.entry.type === "plugin" ? props.entry : null}>
        {(entry) => (
          <SidebarPluginNotificationItem
            notification={entry().notification}
            context={props.readContext()}
            dismissing={props.isPluginDismissing(entry().notification.id)}
            onDismiss={() => props.dismissPlugins([entry().notification.id])}
            onMute={() => props.mutePlugin(entry().notification.page.pluginId)}
            onNavigate={(route, options) => {
              if (entry().notification.kind === "info") {
                props.dismissPlugins([entry().notification.id]);
              }
              props.panel.onNavigate(route, options);
            }}
          />
        )}
      </Match>
      <Match when={props.entry.type === "update"}>
        <SidebarUpdateSurface
          context={props.readContext()}
          onDismiss={props.entry.dismissal ? dismiss : undefined}
          onNavigate={() => props.panel.onNavigate("updates")}
          watchUpdateProgress={props.panel.watchUpdateProgress}
        />
      </Match>
    </Switch>
  );
}

export function SidebarAttentionPanel(
  props: SidebarAttentionPanelParams,
  context: ApplicationContext = useApplication(),
  mentionSource: MentionsCapability = context.sidebarAttention.activate(SidebarAttentionStoreOwner),
) {
  const [selectedTab, setSelectedTab] = createSignal<IssueTab>("all");
  const isNew = (entry: SidebarInboxEntry) => props.isNew?.(entry) ?? false;
  const [overflowAbove, setOverflowAbove] = createSignal(false);
  const [overflowBelow, setOverflowBelow] = createSignal(false);
  let list: HTMLDivElement | null = null;
  const syncOverflowCue = (element: HTMLElement) => {
    setOverflowAbove(element.scrollTop > 2);
    setOverflowBelow(element.scrollHeight - element.scrollTop - element.clientHeight > 2);
  };
  const observeListScroll = createScrollStateRef(syncOverflowCue, { content: () => props.entries });
  const selectTab = (tab: IssueTab) => {
    setSelectedTab(tab);
    queueMicrotask(() => {
      if (list?.isConnected && selectedTab() === tab) {
        list.scrollTop = 0;
        syncOverflowCue(list);
      }
    });
  };
  let panel!: HTMLElement;
  let backdrop: HTMLElement | undefined;
  let grabber: HTMLElement | undefined;
  let closing = false;
  let headerMenuOpen = false;
  const focus = createSidebarAttentionFocus(
    () => panel,
    () => list,
  );
  const approvalDecision = createApprovalDecisionPresentation();
  const decideApproval = async (
    event: Event,
    approvalId: string,
    decision: ExecApprovalDecision,
  ) => {
    const target = event.currentTarget;
    if (!(target instanceof HTMLElement)) {
      return;
    }
    await focus.keepRow(
      target,
      approvalDecision.run(context.overlays.decideApproval(decision, approvalId)),
    );
  };
  const handleKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      if (!headerMenuOpen) {
        event.preventDefault();
        props.onClose();
      }
      return;
    }
    if (event.key !== "Tab" || !(event.currentTarget instanceof HTMLElement)) {
      return;
    }
    const rows = focus.controls();
    const first = rows[0];
    const last = rows.at(-1);
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last?.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first?.focus();
    }
  };
  const slideOutAndClose = () => {
    if (closing) {
      return;
    }
    closing = true;
    void (isMobileNavLayout() ? slideSheetOut(panel, backdrop) : Promise.resolve()).then(() =>
      props.onClose(),
    );
  };
  onSettled(() => {
    const releaseModal = registerModalSurface(panel);
    const stopApprovals = context.overlays?.subscribe((snapshot) => {
      if (!snapshot.approvalBusy) {
        approvalDecision.retire();
      }
    });
    const releaseGesture =
      isMobileNavLayout() && grabber
        ? bindSheetDismissGesture({
            surface: panel,
            handle: grabber,
            backdrop: () => backdrop,
            dismiss: () => props.onClose(),
          })
        : undefined;
    return () => {
      list = null;
      props.listRef?.(null);
      approvalDecision.retire();
      stopApprovals?.();
      releaseModal();
      releaseGesture?.();
    };
  });
  const mentions = projectMentions(mentionSource);
  const gateway = projectGateway(context.gateway);
  const overlays = context.overlays && projectOverlays(context.overlays);
  const agents = context.agents && sharedAgentsProjection(context.agents);
  const sessions = context.sessions && sharedSessionsRevision(context.sessions);
  const identities = context.agentIdentity && sharedAgentIdentityProjection(context.agentIdentity);
  const visibleEntries = createMemo(() =>
    props.entries.filter((entry) => sidebarInboxEntryMatchesTab(entry, selectedTab())),
  );
  const visibleDismissals = createMemo(() => visibleEntries().flatMap(sidebarInboxEntryDismissals));
  const visibleMentions = createMemo(() =>
    visibleEntries().flatMap((entry) => (entry.type === "mention" ? [entry.mention.id] : [])),
  );
  const mentionDismissals = createMemo(() =>
    canCallGatewayMethod(gateway.read().snapshot, "mentions.dismiss", "operator.read")
      ? visibleMentions().filter((id) => !mentions.read().dismissing.includes(id))
      : [],
  );
  const canDismissShown = createMemo(
    () =>
      visibleDismissals().length > 0 ||
      mentionDismissals().length > 0 ||
      visibleEntries().some((entry) => entry.type === "plugin"),
  );
  const hello = createMemo(() => gateway.read().snapshot.hello);
  const profile = createMemo(() => gateway.read().snapshot.selfUser?.identity?.id);
  const {
    exits,
    dismissRows: dismissMentions,
    retainExits,
  } = createSidebarPersonalExit(
    "mention",
    mentionSource,
    focus,
    () => list,
    () => {
      selectedTab();
      hello();
      profile();
    },
  );
  const pluginSource = context.sidebarAttention.pluginNotifications;
  const pluginNotifications = pluginSource && projectPluginNotifications(pluginSource);
  const pluginExit =
    pluginSource &&
    createSidebarPersonalExit(
      "plugin",
      pluginSource,
      focus,
      () => list,
      () => {
        selectedTab();
        hello();
        profile();
      },
    );
  const visiblePlugins = createMemo(() =>
    visibleEntries().flatMap((entry) => (entry.type === "plugin" ? [entry.notification.id] : [])),
  );
  const dismissShown = () => {
    for (const dismissal of visibleDismissals()) {
      props.onDismiss(dismissal);
    }
    if (mentionDismissals().length > 0) {
      dismissMentions(mentionDismissals());
    }
    if (visiblePlugins().length > 0) {
      pluginExit?.dismissRows(visiblePlugins());
    }
  };
  const headerMenuItems = createMemo((): MenuItem[] => [
    {
      id: "notifications",
      label: t("attention.mentions.notifications"),
      icon: <Icon name="settings" />,
      href: pathForRoute("notifications", context.basePath),
    },
    ...(canDismissShown()
      ? [
          {
            id: "dismiss-shown",
            label: t("attention.dismissShown"),
            icon: <Icon name="checkCheck" />,
          },
        ]
      : []),
  ]);
  const mentionsTab = createMemo(() => selectedTab() === "mentions");
  const mentionsShown = createMemo(
    () =>
      gateway.read().snapshot.phase === "connected" && (mentionsTab() || selectedTab() === "all"),
  );
  const mentionsLoading = createMemo(
    () => mentionsShown() && mentions.read().phase === "loading" && visibleEntries().length === 0,
  );
  const [loadingDue, setLoadingDue] = createSignal(() => {
    mentionsLoading();
    return false;
  });
  createTimeout(
    () => setLoadingDue(true),
    () => (mentionsLoading() ? 300 : undefined),
  );
  const showMentionStatus = createMemo(
    () =>
      mentionsShown() &&
      (mentions.read().error !== null ||
        (mentionsTab() && mentions.read().phase === "unavailable")),
  );
  const pluginError = createMemo(() =>
    gateway.read().snapshot.phase === "connected" &&
    (selectedTab() === "plugins" || selectedTab() === "all")
      ? (pluginNotifications?.read().error ?? null)
      : null,
  );
  const pluginsLoading = createMemo(
    () =>
      selectedTab() === "plugins" &&
      pluginNotifications?.read().phase === "loading" &&
      visibleEntries().length === 0,
  );
  const tabCounts = createMemo(() => sidebarInboxTabCounts(props.entries));
  const panelStyle = createMemo(() => {
    const position = props.panelPosition;
    const offset = position.anchor === "top" ? position.top : position.bottom;
    return `left:${position.left}px;${position.anchor}:${offset}px;--sidebar-issues-panel-${position.anchor}:${offset}px`;
  });
  const readContext = () => {
    gateway.revision();
    overlays?.revision();
    agents?.revision();
    sessions?.revision();
    identities?.revision();
    return context;
  };
  const renderedEntries = createMemo<{ entry: SidebarInboxEntry; identity: string }[]>(
    (previous) => {
      const currentGateway = gateway.read();
      const rows = visibleEntries().map((entry) => ({
        entry,
        identity: inboxEntryIdentity(
          entry,
          currentGateway.connectionRevision,
          currentGateway.snapshot.client?.recoveryScope,
        ),
      }));
      const retained = retainExits(rows, previous, mentions.read().error !== null);
      const pluginFailed = pluginNotifications?.read().error != null;
      return pluginExit?.retainExits(retained, previous, pluginFailed) ?? retained;
    },
  );
  return (
    <SidebarAttentionFocusContext value={focus}>
      <button
        ref={(element) => (backdrop = element)}
        type="button"
        class="sidebar-issues-panel__backdrop"
        aria-label={t("common.close")}
        onClick={slideOutAndClose}
      />
      <openclaw-menu-surface>
        <section
          ref={(element) => (panel = element)}
          id="sidebar-issues-panel"
          class="sidebar-issues-panel"
          role="dialog"
          aria-modal={isMobileNavLayout() ? "true" : undefined}
          aria-labelledby="sidebar-issues-panel-heading"
          style={panelStyle()}
          onKeyDown={handleKeyDown}
        >
          <div
            ref={(element) => (grabber = element)}
            class="sidebar-issues-panel__grabber"
            aria-hidden="true"
          />
          <header class="sidebar-issues-panel__header">
            <h2 id="sidebar-issues-panel-heading" class="sidebar-issues-panel__heading">
              {t("attention.issues")}
            </h2>
            <div class="sidebar-issues-panel__header-actions">
              <Menu
                id="sidebar-issues-actions"
                label={t("browser.moreActions")}
                pointerFocus="trigger"
                placement="bottom-end"
                triggerClass="sidebar-brand__icon sidebar-issues-panel__more"
                trigger={<Icon name="moreHorizontal" />}
                items={headerMenuItems()}
                ref={(handle) => {
                  if (handle.overlay.trigger) {
                    focus.add(handle.overlay.trigger);
                  }
                }}
                onOpenChange={(open) => {
                  headerMenuOpen = open;
                }}
                onNavigate={() => props.onNavigate("notifications")}
                onSelect={(item) => {
                  if (item.id === "dismiss-shown") {
                    dismissShown();
                  }
                }}
              />
              <button
                ref={focus.ref()}
                type="button"
                class="sidebar-brand__icon sidebar-issues-panel__mobile-close"
                aria-label={t("common.close")}
                onClick={() => props.onClose()}
              >
                <Icon name="x" />
              </button>
            </div>
          </header>
          {}
          <HubTabs
            id="sidebar-issues"
            active={selectedTab()}
            ariaLabel={t("attention.tabs.label")}
            panelId="sidebar-issues-tabpanel"
            class="sidebar-issues-panel__tabs"
            variant="sub"
            tabs={ISSUE_TABS.map((tab) => ({
              value: tab,
              label: t(`attention.tabs.${tab}`),
              count: tabCounts()[tab] || undefined,
            }))}
            onSelect={selectTab}
          />
          <div class="sidebar-issues-panel__list-wrap">
            <div
              ref={[
                focus.ref(),
                (element) => {
                  list = element;
                  observeListScroll(element);
                  props.listRef?.(element);
                },
              ]}
              id="sidebar-issues-tabpanel"
              class="sidebar-issues-panel__list"
              role="tabpanel"
              aria-labelledby={`sidebar-issues-tab-${selectedTab()}`}
              tabindex={0}
            >
              <Show when={showMentionStatus()}>
                <div class="sidebar-issues-panel__mentions-note" role="status">
                  <span>
                    {t(
                      mentions.read().error !== null
                        ? "attention.mentions.error"
                        : "attention.mentions.unavailable",
                    )}
                  </span>
                  <Show when={mentions.read().error !== null}>
                    <span>{mentions.read().error}</span>
                    <button
                      ref={focus.ref()}
                      type="button"
                      class="sidebar-issues-panel__action"
                      disabled={mentions.read().phase === "loading"}
                      onClick={() => void mentionSource.refresh()}
                    >
                      {t("attention.mentions.refresh")}
                    </button>
                  </Show>
                </div>
              </Show>
              <Show when={pluginError()}>
                {(error) => (
                  <div class="sidebar-issues-panel__mentions-note" role="status">
                    <span>{t("pluginNotifications.error")}</span>
                    <span>{error()}</span>
                    <button
                      ref={focus.ref()}
                      type="button"
                      class="sidebar-issues-panel__action"
                      onClick={() => void pluginSource?.refresh()}
                    >
                      {t("pluginNotifications.refresh")}
                    </button>
                  </div>
                )}
              </Show>
              <Show when={pluginsLoading()}>
                <div class="sidebar-issues-panel__loading" role="status">
                  <span class="btn__spinner" aria-hidden="true" />
                  <span class="sr-only">{t("pluginNotifications.loading")}</span>
                </div>
              </Show>
              <Show when={mentionsLoading() && loadingDue()}>
                <div class="sidebar-issues-panel__loading" role="status">
                  <span class="btn__spinner" aria-hidden="true" />
                  <span class="sr-only">{t("attention.mentions.loading")}</span>
                </div>
              </Show>
              <Show
                when={
                  renderedEntries().length === 0 &&
                  !mentionsLoading() &&
                  !showMentionStatus() &&
                  !pluginsLoading() &&
                  !pluginError()
                }
              >
                <div class="sidebar-issues-panel__empty">
                  <span class="sidebar-issues-panel__empty-icon" aria-hidden="true">
                    <Icon name="inbox" />
                  </span>
                  <strong>
                    {t(
                      mentionsTab()
                        ? "attention.mentions.emptyTitle"
                        : selectedTab() === "plugins"
                          ? "pluginNotifications.emptyTitle"
                          : "attention.emptyTitle",
                    )}
                  </strong>
                  <Show when={selectedTab() === "plugins"}>
                    <span>{t("pluginNotifications.emptyBody")}</span>
                  </Show>
                  <Show when={mentionsTab()}>
                    <span>{t("attention.mentions.emptyBody")}</span>
                  </Show>
                </div>
              </Show>
              <For each={renderedEntries()} keyed={(row) => row.identity}>
                {(row) => (
                  <div data-inbox-new={isNew(row().entry) ? "" : undefined}>
                    <Show when={isNew(row().entry)}>
                      <span class="sr-only">{t("attention.newRow")}</span>
                    </Show>
                    <SidebarInboxItem
                      entry={row().entry}
                      panel={props}
                      approvalPending={approvalDecision.deciding()}
                      onApprovalDecision={(event, id, decision) =>
                        void decideApproval(event, id, decision)
                      }
                      dismissMentions={dismissMentions}
                      dismissOpenedMention={mentionSource.dismiss}
                      readContext={readContext}
                      isMentionDismissing={(id) =>
                        exits().has(id) || mentions.read().dismissing.includes(id)
                      }
                      dismissPlugins={(ids) => pluginExit?.dismissRows(ids)}
                      mutePlugin={(pluginId) => void pluginSource?.mutePlugin(pluginId, true)}
                      isPluginDismissing={(id) => pluginExit?.exits().has(id) ?? false}
                    />
                  </div>
                )}
              </For>
            </div>
            <div
              class="sidebar-issues-panel__overflow-cue sidebar-issues-panel__overflow-cue--top"
              hidden={!overflowAbove()}
              aria-hidden="true"
            />
            <div
              class="sidebar-issues-panel__overflow-cue sidebar-issues-panel__overflow-cue--bottom"
              hidden={!overflowBelow()}
              aria-hidden="true"
            />
          </div>
          <Show when={selectedTab() === "plugins"}>
            <For
              each={pluginNotifications?.read().mutedPlugins ?? []}
              keyed={(plugin) => plugin.id}
            >
              {(plugin) => (
                <footer class="sidebar-issues-panel__mentions-note">
                  <span>{t("pluginNotifications.muted", { plugin: plugin().name })}</span>
                  <button
                    ref={focus.ref()}
                    type="button"
                    class="sidebar-issues-panel__action"
                    onClick={() => void pluginSource?.mutePlugin(plugin().id, false)}
                  >
                    {t("pluginNotifications.unmute", { plugin: plugin().name })}
                  </button>
                </footer>
              )}
            </For>
          </Show>
          <Show when={mentionsTab()}>
            <footer class="sidebar-issues-panel__mentions-note">
              <span>{t("attention.mentions.retention")}</span>
            </footer>
          </Show>
        </section>
      </openclaw-menu-surface>
    </SidebarAttentionFocusContext>
  );
}
