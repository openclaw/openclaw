import type { JSX } from "@solidjs/web";
import { createMemo, createProjection, createSignal, merge, onSettled, Show } from "solid-js";
import { serializeSidebarEntry } from "../../../app-navigation.ts";
import { isNativeLocalGateway } from "../../../app/native-editor-locality.runtime.ts";
import { resolveSidebarSessionParentKey } from "../../../components/app-sidebar-session-parent.ts";
import { BoardGrantedCapabilities } from "../../../components/board/board-widget-capabilities.solid.tsx";
import { boardWidgetMenuEntries } from "../../../components/board/board-widget-menu.tsx";
import { activateMenuShortcut } from "../../../components/menu-shortcut-activation.ts";
import { sessionMenuReasons } from "../../../components/session-menu-access.ts";
import {
  SessionMenuActions,
  type SessionMenuData,
} from "../../../components/session-menu-actions.ts";
import { compactSessionMenuViewForValue } from "../../../components/session-menu-compact.ts";
import { sessionMenuDataFromRow } from "../../../components/session-menu-data.ts";
import { useSessionMenuEntries } from "../../../components/session-menu-view.tsx";
import { createSessionOwnerMenu } from "../../../components/session-owner-menu.ts";
import { sessionMenuPlacementAction } from "../../../components/session-placement-action.ts";
import { Icon, type IconName } from "../../../components/solid/icon.tsx";
import type { MenuEntry, MenuItem } from "../../../components/solid/menu.tsx";
import { registerChatSessionOptionalEnglish } from "../../../i18n/locales/en-chat-session-optional.ts";
import { formatRelativeTimestamp } from "../../../lib/format.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import { listen } from "../../../lib/reactive/listener.ts";
import { readSessionMethodAccess } from "../../../lib/session-method-access.ts";
import { collectKnownSessionGroups } from "../../../lib/sessions/grouping.ts";
import {
  canDeleteSessionRows,
  isNativeCatalogAdoptionSessionKey,
  isPinnableUiSessionRow,
  parseAgentSessionKey,
  resolveUiConfiguredMainKey,
  resolveUiConversationIdentity,
} from "../../../lib/sessions/session-key.ts";
import {
  canCopySessionMarkdown,
  canSplitSessionView,
} from "../../../lib/sessions/session-menu-navigation.ts";
import { canPromoteSidebarSession } from "../../../lib/sessions/sidebar-placement.ts";
import { isChatBubbleMode, setChatBubbleMode } from "../chat-bubble-mode.ts";
import { ChatPaneHeaderMemo } from "../chat-pane-header-memo.ts";
import { ChatPaneNativeSessionActions } from "../chat-pane-native-session-actions.ts";
import { runChatHeaderSessionAction } from "../chat-pane-session-menu-actions.ts";
import type { HeaderMenuAction, HeaderMenuActionKind } from "../chat-pane-session-menu-contract.ts";
import { buildContinueInTerminalCommand } from "../continue-in-terminal-command.ts";
import {
  createMobileHeaderSessionMenu,
  createHeaderMenuPresentation,
} from "./chat-header-session-menu-mobile.tsx";
import type {
  HeaderMenuContentProps,
  HeaderMenuProps,
  HeaderMenuVersions,
  CompactMenuView,
} from "./chat-header-session-menu.tsx";
import { useChatQuickActionEntries } from "./chat-quick-action.tsx";
import { useChatSessionSharingMenu } from "./chat-session-sharing-menu.tsx";
import { canManageChatSessionSharing } from "./chat-session-sharing-shared.tsx";

registerEnglishCatalog(registerChatSessionOptionalEnglish);

const COMPACT_MENU_VIEW_BY_VALUE: Record<string, CompactMenuView> = {
  "compact:open-sharing": "sharing",
  "compact:open-view": "view",
  "compact:open-versions": "versions",
};

const VIEW_SETTINGS = [
  ["reasoning", "chatShowThinking", "chat.view.reasoning", false, true],
  ["tool-calls", "chatShowToolCalls", "chat.view.toolCalls", true, true],
  ["commentary", "chatPersistCommentary", "chat.view.commentary", undefined, true],
  ["inline-commands", "chatInlineCommands", "chat.view.inlineCommands", false, false],
] as const;

export function ChatHeaderSessionMenuContent(inputs: HeaderMenuContentProps) {
  const [versionsOpen, setVersionsOpen] = createSignal(false);
  let versionsObserver: HeaderMenuVersions["onOpenChange"];
  const sessionDataMemo = new ChatPaneHeaderMemo<SessionMenuData>();
  const reasonsMemo = new ChatPaneHeaderMemo<Partial<Record<HeaderMenuActionKind, string>>>();
  const groupsMemo = new ChatPaneHeaderMemo<string[]>();
  const panePresentation = createMemo((): Partial<HeaderMenuProps> => {
    const menu = inputs.menuProps;
    const source = menu.actionSource;
    const row = source?.readRow();
    if (!source || !row) {
      return {};
    }
    const owner = source.readOwner();
    const snapshot = owner.context.gateway.snapshot;
    const agentsList = owner.context.agents.state.agentsList;
    const mainKey = resolveUiConfiguredMainKey({ agentsList, hello: snapshot.hello });
    const mainSessionKey = resolveUiConversationIdentity(
      { agentsList, hello: snapshot.hello },
      "main",
      parseAgentSessionKey(row.key)?.agentId ?? row.agentId,
    ).sessionKey;
    const pinnable = isPinnableUiSessionRow(row);
    const presentation = {
      label: menu.session.label,
      placementAction: sessionMenuPlacementAction(row, agentsList),
      isChild: canPromoteSidebarSession(
        row,
        Boolean(resolveSidebarSessionParentKey(row, new Set([mainSessionKey]))),
      ),
      archiving: owner.context.sessions.archiveVisibility(row.key) === "pending",
      pinned: owner.context.navigation.snapshot.sidebarEntries.includes(
        serializeSidebarEntry({ type: "session", key: row.key }),
      ),
      pinnable,
    };
    const session = sessionDataMemo.read(
      [
        ...Object.values(presentation),
        row.key,
        row.agentId,
        row.sessionId,
        row.snoozedUntil,
        row.unread,
        row.hiddenFromInvolvingMe,
        row.communication,
        row.effectiveCommunication,
        row.archived,
        row.category,
        row.icon,
        row.color,
      ],
      () => sessionMenuDataFromRow(row, presentation),
    );
    const sessionReasons = sessionMenuReasons({
      snapshot,
      placementRow: row,
      requiredProfile: agentsList?.sessionPlacement?.requiredProfile?.id,
      session: { ...row, pinnable },
    });
    const assignment = readSessionMethodAccess(snapshot, {
      method: "sessions.assignOwner",
      missingScopeReasonKey: "sessionsView.assignPermissionDenied",
      params: { key: row.key, owner: { type: "human", id: snapshot.selfUser?.id ?? "profile" } },
      requiredScope: "operator.write",
    });
    const terminal =
      snapshot.client && snapshot.phase === "connected"
        ? buildContinueInTerminalCommand({
            gatewayUrl: snapshot.client.gatewayUrl,
            sessionKey: row.key,
            rowAgentId: row.agentId,
            selectedAgentId: owner.context.agentSelection.state.selectedId ?? undefined,
          })
        : undefined;
    const terminalReason = !terminal
      ? t("chat.sessionHeader.continueInTerminal.disconnected")
      : terminal.ok
        ? undefined
        : t(
            terminal.reason === "query-routed"
              ? "chat.sessionHeader.continueInTerminal.queryRouted"
              : "chat.sessionHeader.continueInTerminal.unavailable",
          );
    const reasons = {
      ...sessionReasons,
      ...(!assignment.allowed ? { "assign-owner": assignment.reason } : {}),
      ...(terminalReason ? { "continue-in-terminal": terminalReason } : {}),
    };
    const groups = owner.context.sessions.state.groups;
    const sessions = owner.context.sessions.state.result?.sessions;
    return {
      session,
      worktreePath: row.execNode || !isNativeLocalGateway() ? null : source.workspaceRoot,
      copyMarkdownAllowed: canCopySessionMarkdown(snapshot),
      splitAllowed: canSplitSessionView(),
      mainKey,
      groups: groupsMemo.read([groups, sessions], () =>
        collectKnownSessionGroups(groups ?? [], sessions ?? []),
      ),
      actionDisabledReasons: reasonsMemo.read(Object.entries(reasons).flat(), () => reasons),
      archiveAllowed: owner.canArchiveHeaderSession(row),
      deleteAllowed:
        !isNativeCatalogAdoptionSessionKey(row.key) && canDeleteSessionRows([row], mainKey),
    };
  });
  const header = createHeaderMenuPresentation(() => inputs.menuProps.readPresentationActions?.());
  const props = createProjection(
    () => ({ ...inputs.menuProps, ...panePresentation(), ...header.props() }),
    null,
    { key: "id" },
  );
  const bubbleTargetKey = createMemo(
    () => inputs.menuProps.session.target?.key ?? props.session.target?.key,
  );
  const controls = inputs.controls;
  const presented = () => inputs.presented;
  const releaseVersionsObserver = () => {
    const observer = versionsObserver;
    versionsObserver = undefined;
    observer?.(false);
  };
  const presentVersions = (open: boolean) => {
    // Native teardown can follow removal of props.versions. Release the same
    // opening observer without retaining the former rows or menu descriptor.
    setVersionsOpen(open && !props.compact);
    if (open) {
      versionsObserver = props.versions?.onOpenChange;
      versionsObserver?.(true, close);
    } else {
      releaseVersionsObserver();
    }
  };
  const onAction = (action: HeaderMenuAction) => {
    if (props.onAction && props.onAction(action) !== false) {
      return;
    }
    const source = props.actionSource;
    if (source) {
      const row = source.readRow();
      if (row) {
        void runChatHeaderSessionAction(source.readOwner(), action, row);
      }
    }
  };
  const nativeActions = new ChatPaneNativeSessionActions();
  const sessionActions = createMemo(() => {
    const source = props.actionSource;
    const native =
      source && presented()
        ? nativeActions.read(
            source.readOwner().context,
            source.readRow(),
            source.stopDisabledReason,
            onAction,
          )
        : [];
    const actions = native.length ? [...native, ...props.sessionActions] : props.sessionActions;
    return header.sessionActions(actions);
  });
  const quickActions = useChatQuickActionEntries(sessionActions, false, "quick:");
  const viewActions = useChatQuickActionEntries(() => props.viewActions ?? [], true, "layout:");
  const mobile = () => props.mobile === true && Boolean(props.mobileHost) && !props.boardWidgetMenu;
  const state = merge(props, () => ({
    compact: mobile() || props.compact,
    selectionCount: 1,
    navigationAllowed: true,
    disabled: false,
  }));
  const readState = () => state;
  const close = () => {
    inputs.readMenu()?.close();
  };
  const actions = new SessionMenuActions(
    () => {
      void inputs.host.updateComplete.then(() => {
        if (inputs.compactView === "icon") {
          view.appearance.focusFirst();
        } else {
          inputs.readMenu()?.focusFirst();
        }
      });
    },
    readState,
    onAction,
    close,
    createSessionOwnerMenu(presented),
  );
  const view = useSessionMenuEntries(actions, readState, {
    controls,
    openInExtra: () => [
      {
        id: "continue-in-terminal",
        label: t("chat.sessionHeader.continueInTerminal.action"),
        class: "session-menu__item",
        labelClass: "session-menu__text",
        disabled: Boolean(props.actionDisabledReasons["continue-in-terminal"]),
        attributes: { title: props.actionDisabledReasons["continue-in-terminal"] },
        icon: (
          <span class="session-menu__icon" aria-hidden="true">
            <Icon name="terminal" />
          </span>
        ),
      },
    ],
  });
  const sharing = useChatSessionSharingMenu(
    merge(
      {
        session: undefined,
        state: undefined,
        onOpen: () => {},
        onVisibilityChange: () => {},
        onMemberChange: () => {},
      },
      () => props.sharing ?? {},
    ),
    controls,
  );
  const shortcut = (event: KeyboardEvent) => {
    if (props.paneTitle !== undefined || !actions.handleKeydown(event, view.appearance)) {
      activateMenuShortcut(inputs.readMenu()?.overlay.surface, event);
    }
  };
  onSettled(() => {
    const handle = inputs.readMenu();
    const stopShortcut = handle
      ? listen(handle.overlay.surface, "keydown", shortcut, true)
      : undefined;
    inputs.onReady({
      items,
      select,
      escape: (event) =>
        props.paneTitle === undefined && actions.handleKeydown(event, view.appearance),
      openChange: (isOpen) => {
        if (!isOpen) {
          presentVersions(false);
        }
        if (isOpen && props.paneTitle === undefined) {
          actions.loadOwners();
        } else if (!isOpen && !mobile()) {
          actions.advanced.close();
        }
      },
    });
    return () => {
      presentVersions(false);
      inputs.onReady(undefined);
      stopShortcut?.();
    };
  });
  const content = (id: string, value: JSX.Element): MenuEntry => ({
    kind: "content",
    id,
    content: value,
  });
  const separator = (id: string) =>
    content(id, <div class="session-menu__separator" role="separator" />);
  const paletteDivider = separator("palette-divider");
  const boardDivider = separator("board-divider");
  const viewDivider = separator("view-divider");
  const primaryDivider = separator("primary-divider");
  const organizationDivider = separator("organization-divider");
  const palette = (): MenuItem => ({
    id: "open-command-palette",
    label: t("chat.openCommandPalette"),
    class: "session-menu__item",
    labelClass: "session-menu__text",
    icon: (
      <span class="session-menu__icon" aria-hidden="true">
        <Icon name="search" />
      </span>
    ),
  });
  const mobileMenu = createMobileHeaderSessionMenu({
    view,
    currentOwner: () => props.currentOwner,
    category: () => props.session.category,
    viewOptions,
    host: () => props.mobileHost,
    source: () => inputs.readMenu()?.overlay.trigger,
    closeMenu: close,
    select: (item) => select(item, new CustomEvent("select", { cancelable: true, detail: item })),
  });
  const browserOnlyInfo = content(
    "browser-only",
    <div class="session-menu__info" role="note">
      {t("quickSettings.personal.browserOnly")}
    </div>,
  );
  function bubbleOptions(): MenuEntry[] {
    return props.bubbleModeEnabled
      ? [
          {
            id: "view:speech-bubbles",
            label: t("chat.view.speechBubbles"),
            class: "session-menu__item",
            labelClass: "session-menu__text",
            type: "checkbox" as const,
            checked: isChatBubbleMode(props.settings, bubbleTargetKey() ?? "", true, props.mainKey),
            disabled: props.onboarding,
            attributes: { title: props.onboarding ? t("chat.onboardingDisabled") : undefined },
            closeOnSelect: false,
          },
        ]
      : [];
  }
  function viewOptions(): MenuEntry[] {
    if (props.paneTitle !== undefined) {
      return [...bubbleOptions(), ...viewActions()];
    }
    return [
      ...VIEW_SETTINGS.map(([value, key, label, onboarding, defaultValue]) => ({
        id: `view:${value}`,
        label: t(label),
        class: "session-menu__item",
        labelClass: "session-menu__text",
        type: "checkbox" as const,
        checked:
          props.onboarding && onboarding !== undefined
            ? onboarding
            : (props.settings[key] ?? defaultValue),
        disabled: props.onboarding,
        attributes: { title: props.onboarding ? t("chat.onboardingDisabled") : undefined },
        closeOnSelect: false,
      })),
      ...bubbleOptions(),
      ...viewActions(),
      ...(props.viewContent ? [content("native-header-actions", props.viewContent)] : []),
      ...(props.preferencesBrowserOnly ? [browserOnlyInfo] : []),
    ];
  }
  function groupItems(viewName: "view" | "sharing" | "versions"): readonly MenuEntry[] {
    return viewName === "sharing"
      ? sharing.items()
      : viewName === "versions"
        ? versionItems()
        : viewOptions();
  }
  function versionItems(): MenuEntry[] {
    const versions = props.versions;
    if (!versions) {
      return [];
    }
    return [
      content(
        "versions-help",
        <div class="session-menu__info" role="note">
          {t("chat.sessionHeader.versionsHelp")}
        </div>,
      ),
      ...(versions.disabledReason
        ? [content("versions-disabled", <div role="status">{versions.disabledReason}</div>)]
        : []),
      ...(versions.query?.status === "error"
        ? [
            { id: "versions-error", label: versions.query.message, disabled: true },
            ...(versions.onRetry
              ? [{ id: "versions-retry", label: t("common.retry"), closeOnSelect: false }]
              : []),
          ]
        : versions.branches.length === 0
          ? [
              {
                id: "versions-status",
                label:
                  versions.query?.status === "ready"
                    ? t("chat.sessionHeader.versionsEmptyTitle")
                    : t("common.loading"),
                disabled: true,
              },
            ]
          : []),
      ...versions.branches.map((branch): MenuItem => {
        const relativeTime = formatRelativeTimestamp(Date.parse(branch.updatedAt ?? ""), {
          fallback: "",
        });
        return {
          id: `version:${branch.leafEntryId}`,
          label: branch.headline || t("chat.sessionHeader.untitledBranch"),
          class: "chat-pane__branch-item",
          disabled: branch.active || Boolean(versions.disabledReason),
          attributes: { "data-active": branch.active ? "true" : "false" },
          content: (
            <span class="chat-pane__branch-copy">
              <span class="chat-pane__branch-headline">
                {branch.headline || t("chat.sessionHeader.untitledBranch")}
              </span>
              <span class="chat-pane__branch-meta">
                {branch.active ? `${t("chat.sessionHeader.activeBranch")} · ` : ""}
                {t(
                  branch.messageCount === 1
                    ? "chat.sessionHeader.oneMessage"
                    : "chat.sessionHeader.messages",
                  { count: String(branch.messageCount) },
                )}
                {!branch.active && relativeTime ? ` · ${relativeTime}` : ""}
              </span>
            </span>
          ),
          details: branch.active ? (
            <span
              class="chat-pane__branch-active"
              aria-label={t("chat.sessionHeader.activeBranch")}
            >
              <Icon name="check" />
            </span>
          ) : (
            <span class="chat-pane__branch-more" aria-hidden="true">
              <Icon name="moreHorizontal" />
            </span>
          ),
        };
      }),
    ];
  }
  function versionsGroup(versions: HeaderMenuVersions): MenuItem {
    const item = group("versions", t("chat.sessionHeader.branches"), "history");
    return {
      ...item,
      onOpenChange: presentVersions,
      attributes: versions.disabledReason ? { title: versions.disabledReason } : undefined,
    };
  }
  function group(
    viewName: "view" | "sharing" | "versions",
    label: string,
    icon: IconName,
    disabled = false,
  ): MenuItem {
    return {
      id: props.compact ? `compact:open-${viewName}` : `submenu:${viewName}`,
      label,
      labelClass: "session-menu__text",
      class: "session-menu__item",
      disabled,
      icon: (
        <span class="session-menu__icon" aria-hidden="true">
          <Icon name={icon} />
        </span>
      ),
      details: props.compact ? (
        <span class="session-menu__icon session-menu__chevron" aria-hidden="true">
          <Icon name="chevronRight" />
        </span>
      ) : undefined,
      children: props.compact ? undefined : groupItems(viewName),
      closeOnSelect: false,
    };
  }
  function root(): MenuEntry[] {
    if (props.paneTitle !== undefined) {
      return [
        ...quickActions(),
        ...(props.bubbleModeEnabled || viewActions().length
          ? [group("view", t("chat.view.menu"), "eye")]
          : []),
        ...(props.versions &&
        (!props.versions.hidden || versionsOpen() || inputs.compactView === "versions")
          ? [versionsGroup(props.versions)]
          : []),
      ];
    }
    const board = props.boardWidgetMenu;
    return [
      ...(props.mobile === false ? [] : [palette()]),
      ...((props.mobile !== false || board) && props.onOpenDetails
        ? [
            {
              id: "session-details",
              label: t("chat.sessionDetails.menu"),
              class: "session-menu__item",
              labelClass: "session-menu__text",
              icon: (
                <span class="session-menu__icon" aria-hidden="true">
                  <Icon name="listChecks" />
                </span>
              ),
            },
          ]
        : []),
      ...(props.mobile === false ? [] : [paletteDivider]),
      ...(board
        ? [
            content(
              "board-heading",
              <>
                <div class="board-widget__page-menu-heading">
                  <strong>{board.widget.title || board.widget.name}</strong>
                </div>
                <BoardGrantedCapabilities widget={board.widget} presentation="details" />
              </>,
            ),
            ...(board.canMutate
              ? boardWidgetMenuEntries({
                  widget: board.widget,
                  tabs: board.tabs,
                  disabled: false,
                }).map((entry) => Object.assign(entry, { id: `board-widget:${entry.id}` }))
              : []),
            boardDivider,
          ]
        : []),
      ...(props.compact &&
      props.sharing?.session &&
      canManageChatSessionSharing(props.sharing.session)
        ? [
            group(
              "sharing",
              t("chat.sessionSharing.menu"),
              "users",
              Boolean(props.sharing.openDisabledReason),
            ),
          ]
        : []),
      ...quickActions().filter((entry) => entry.id === "quick:open-split-view"),
      group("view", t("chat.view.menu"), "eye"),
      ...(props.versions &&
      (!props.versions.hidden || versionsOpen() || inputs.compactView === "versions")
        ? [versionsGroup(props.versions)]
        : []),
      viewDivider,
      ...view.primary(),
      primaryDivider,
      ...view.organization(),
      ...quickActions().filter((entry) => entry.id !== "quick:open-split-view"),
      organizationDivider,
      ...view.advanced(),
    ];
  }
  const backDivider = separator("back-divider");
  const items = createMemo(
    (): MenuEntry[] => {
      const current = inputs.compactView;
      if (mobile()) {
        return current === "snooze" || current === "open-in"
          ? view.compact(current)
          : mobileMenu.root(root());
      }
      if (!props.compact || current === "root") {
        return root();
      }
      if (current !== "sharing" && current !== "view" && current !== "versions") {
        return view.compact(current);
      }
      return [
        {
          id: "compact:back",
          label: t("common.back"),
          class: "session-menu__item session-menu__back",
          icon: (
            <span class="session-menu__icon" aria-hidden="true">
              <Icon name="arrowLeft" />
            </span>
          ),
          closeOnSelect: false,
        },
        backDivider,
        ...(current === "sharing" && !props.sharing ? viewOptions() : groupItems(current)),
      ];
    },
    { lazy: true },
  );
  function select(item: MenuItem, event: CustomEvent<MenuItem>) {
    const value = item.id;
    if (mobile() && mobileMenu.open(value)) {
      event.preventDefault();
      return;
    }
    if (value.startsWith("board-widget:")) {
      props.boardWidgetMenu?.onSelect(value.slice("board-widget:".length));
      return;
    }
    const managementView = compactSessionMenuViewForValue(value);
    const nextView = managementView ?? COMPACT_MENU_VIEW_BY_VALUE[value];
    if (nextView) {
      event.preventDefault();
      if (nextView !== "versions") {
        presentVersions(false);
      }
      inputs.onCompactViewChange(nextView);
      if (managementView) {
        view.prepareView(managementView);
      } else if (nextView === "sharing" && !props.sharing?.openDisabledReason) {
        props.sharing?.onOpen();
      }
      onSettled(() => actions.focusCurrentView());
      return;
    }
    if (value === "session-details") {
      event.preventDefault();
      close();
      const trigger = inputs.readMenu()?.overlay.trigger;
      if (trigger) {
        props.onOpenDetails?.(trigger);
      }
      return;
    }
    if (value === "open-command-palette") {
      close();
      props.onOpenCommandPalette();
      return;
    }
    if (value.startsWith("layout:")) {
      const action = props.viewActions?.find(
        (candidate) => candidate.id === value.slice("layout:".length),
      );
      if (action && action.kind !== "status" && !action.disabled) {
        event.preventDefault();
        close();
        void action.onActivate();
      }
      return;
    }
    if (value.startsWith("quick:")) {
      const action = sessionActions().find(
        (candidate) => candidate.id === value.slice("quick:".length),
      );
      if (action && !action.disabled) {
        close();
        void action.onActivate();
      }
      return;
    }
    if (value.startsWith("version:")) {
      props.versions?.onSelect(value.slice("version:".length));
      return;
    }
    if (value === "versions-retry") {
      props.versions?.onRetry?.();
      return;
    }
    if (value.startsWith("view:")) {
      event.preventDefault();
      if (props.onboarding) {
        return;
      }
      const setting = value.slice("view:".length);
      const targetKey = bubbleTargetKey();
      const option = VIEW_SETTINGS.find(([id]) => id === setting);
      if (option) {
        props.onSettingsChange({ [option[1]]: !(props.settings[option[1]] ?? option[4]) });
      } else if (setting === "speech-bubbles" && props.bubbleModeEnabled && targetKey) {
        props.onSettingsChange(
          setChatBubbleMode(
            props.settings,
            targetKey,
            !isChatBubbleMode(props.settings, targetKey, props.bubbleModeEnabled, props.mainKey),
          ),
        );
      }
      return;
    }
    if (
      value.startsWith("visibility:") ||
      value.startsWith("permission:") ||
      value.startsWith("public:")
    ) {
      if (props.sharing) {
        void sharing.select(value);
      }
      return;
    }
    if (actions.handleSelect(value)) {
      event.preventDefault();
      return;
    }
    if (value === "continue-in-terminal" && !props.actionDisabledReasons[value]) {
      close();
      onAction({ kind: value });
    }
  }
  return (
    <>
      <Show when={!presented()}>
        {(_parked) => {
          onSettled(() => actions.advanced.close());
          return undefined;
        }}
      </Show>
      <Show
        when={props.compact && !mobile() && inputs.compactView === "versions" && props.versions}
        fallback={inputs.renderItems(items)}
      >
        {(_versions) => {
          // The rendered compact section owns demand through removal and re-add,
          // independently of the longer-lived parent menu.
          onSettled(() => {
            presentVersions(true);
            return releaseVersionsObserver;
          });
          return inputs.renderItems(items);
        }}
      </Show>
    </>
  );
}
