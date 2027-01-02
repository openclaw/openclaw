import type { JSX } from "@solidjs/web";
import { createMemo, createSignal } from "solid-js";
import { registerSessionMenuEnglish } from "../i18n/locales/en-session-menu.ts";
import { EDITOR_IDS, EDITOR_LABELS } from "../lib/editor-links.ts";
import { KEYBOARD_SHORTCUT_COMBOS } from "../lib/keyboard-shortcut-contract.ts";
import { formatRelativeTimestamp } from "../lib/reactive/format.ts";
import { t } from "../lib/reactive/i18n.ts";
import { createTimeout } from "../lib/reactive/timers.ts";
import { resolveSessionRowTitle } from "../lib/session-display.ts";
import { formatSessionSnoozeWakeTime, isSessionSnoozed } from "../lib/sessions/session-snooze.ts";
import { nativeListener } from "../lib/solid-native-listener.ts";
import { MenuShortcut } from "./menu-shortcut.tsx";
import { useSessionMenuAppearance } from "./session-icon-picker-solid.tsx";
import type {
  SessionMenuActions,
  SessionManagementActionKind,
  SessionMenuActionsState as MenuState,
} from "./session-menu-actions.ts";
import type { CompactSessionMenuView } from "./session-menu-compact.ts";
import { useSessionMenuDetails } from "./session-menu-details-solid.tsx";
import { sessionMenuIcon, sessionMenuItem } from "./session-menu-item.tsx";
import { useSessionSnoozeEntries } from "./session-menu-snooze.tsx";
import { HeaderSearch } from "./solid/header-search.tsx";
import { Icon, type IconName } from "./solid/icon.tsx";
import type { MenuControls, MenuEntry, MenuItem } from "./solid/menu.tsx";

registerSessionMenuEnglish();

type ItemOptions = {
  kind: SessionManagementActionKind;
  label: string;
  icon: IconName;
  shortcut?: string;
  title?: string;
};
type SubmenuOptions = {
  view: Exclude<CompactSessionMenuView, "root">;
  label: string;
  icon: IconName;
  disabled?: boolean;
  title?: string;
};

const GROUP_SEARCH_MIN_COUNT = 8;

const STANDARD_ITEMS = {
  "copy-session-preview-link": ["sessionsView.copySessionPreviewLink", "link"],
  "copy-markdown": ["sessionsView.copyMarkdown", "fileText"],
  "copy-session-id": ["sessionsView.copySessionId", "copy"],
  "open-new-tab": ["sessionsView.openNewTab", "externalLink"],
  "open-new-window": ["sessionsView.openNewWindow", "monitor"],
  "split-right": ["chat.splitView.splitRight", "columns2"],
  "split-below": ["sessionsView.splitBelow", "panelBottomOpen"],
} as const;

export function useSessionMenuEntries(
  actions: SessionMenuActions,
  readState: () => MenuState,
  options: { openInExtra?: () => readonly MenuEntry[]; controls?: MenuControls } = {},
) {
  const state = readState();
  const archiveShortcut = () =>
    state.archiveShortcut && state.selectionCount === 1 && !state.session.archived
      ? KEYBOARD_SHORTCUT_COMBOS.archiveSession
      : undefined;
  const batch = () => state.selectionCount > 1;
  const count = () => String(state.selectionCount);
  const disabled = (kind: SessionManagementActionKind) =>
    actions.actionDisabled(kind, actions.actionExtraDisabled(kind));
  const appearance = useSessionMenuAppearance(
    readState,
    (kind) => actions.actionDisabled(kind),
    (action) => actions.runAction(action),
    options.controls?.ref,
  );
  const details = useSessionMenuDetails(actions, readState, disabled, options.controls);
  const ownerStatus = actions.ownerMenu.snapshot;
  const involvementAvailable = createMemo(() => actions.involvementAvailable);
  const appearanceContent = createMemo(() => appearance.render(), { lazy: true });
  const snoozeEntries = createMemo(() => useSessionSnoozeEntries(actions, readState), {
    lazy: true,
  });
  const content = (id: string, value: JSX.Element): MenuEntry => ({
    kind: "content",
    id,
    content: value,
  });
  const separator = (id: string) =>
    content(id, <div class="session-menu__separator" role="separator" />);
  const communicationDivider = separator("communication-divider");
  const involvementDivider = separator("involvement-divider");
  const deleteDivider = separator("delete-divider");
  const groupActionsDivider = separator("group-actions-divider");
  const item = (entry: ItemOptions): MenuItem =>
    sessionMenuItem({
      id: entry.kind,
      label: entry.label,
      icon: entry.icon,
      disabled: disabled(entry.kind),
      attributes: {
        title: state.actionDisabledReasons[entry.kind] ?? entry.title,
        "data-shortcut": entry.shortcut,
        "aria-keyshortcuts": entry.shortcut?.toUpperCase(),
        "data-new-tab-action":
          entry.kind === "open-new-tab" || entry.kind === "open-new-window" ? "" : undefined,
      },
      details: entry.shortcut ? (
        <MenuShortcut
          shortcut={entry.shortcut}
          alias={entry.kind === "toggle-archived" ? archiveShortcut() : undefined}
        />
      ) : undefined,
    });
  const submenu = (entry: SubmenuOptions): MenuItem => {
    const shortcut = !state.compact && entry.view === "icon" ? "i" : undefined;
    return {
      id: state.compact ? `compact:open-${entry.view}` : `submenu:${entry.view}`,
      label: entry.label,
      labelClass: "session-menu__text",
      class: {
        "session-menu__item": true,
        "people-menu__submenu": !state.compact && entry.view === "assign-owner",
        "session-menu__list-submenu":
          !state.compact &&
          (entry.view === "assign-owner" || entry.view === "group" || entry.view === "hand-over"),
        "session-menu__advanced": !state.compact && entry.view === "advanced",
      },
      disabled: entry.disabled,
      attributes: {
        title: entry.title,
        "data-shortcut": shortcut,
        "aria-keyshortcuts": shortcut?.toUpperCase(),
      },
      icon: sessionMenuIcon(entry.icon),
      details: (
        <>
          {shortcut ? <MenuShortcut shortcut={shortcut} /> : undefined}
          {state.compact ? (
            <span class="session-menu__icon session-menu__chevron" aria-hidden="true">
              <Icon name="chevronRight" />
            </span>
          ) : undefined}
        </>
      ),
      children: state.compact ? undefined : () => body(entry.view),
      closeOnSelect: false,
      onBeforeShow:
        entry.view === "icon" || entry.view === "group" || entry.view === "hand-over"
          ? () => prepareView(entry.view)
          : undefined,
    };
  };
  const archive = (): MenuItem =>
    item({
      kind: "toggle-archived",
      label: t(
        state.session.archiving
          ? "sessionsView.archiving"
          : batch()
            ? state.session.archived
              ? "sessionsView.restoreSessionCount"
              : "sessionsView.archiveSessionCount"
            : state.session.archived
              ? "sessionsView.restoreSession"
              : "sessionsView.archiveSession",
        { count: count() },
      ),
      icon: state.session.archived ? "archiveRestore" : "archive",
      shortcut: "a",
    });
  const involvement = (): MenuEntry[] =>
    involvementAvailable() && !batch() && state.session.hiddenFromInvolvingMe !== undefined
      ? [
          item({
            kind: "toggle-involving-me",
            label: t(
              state.session.hiddenFromInvolvingMe
                ? "sessionsView.showInInvolvingMe"
                : "sessionsView.hideFromInvolvingMe",
            ),
            icon: state.session.hiddenFromInvolvingMe ? "eye" : "eyeOff",
          }),
        ]
      : [];
  const deleteAction = () =>
    item({
      kind: "delete",
      label: t(batch() ? "sessionsView.deleteSessionCount" : "sessionsView.deleteSessionMenu", {
        count: count(),
      }),
      icon: "trash",
      shortcut: "d",
    });
  const [groupQuery, setGroupQuery] = createSignal("");
  function prepareView(view: CompactSessionMenuView) {
    if (view === "group" || view === "hand-over") {
      setGroupQuery("");
      if (view === "hand-over") {
        actions.loadHandOverTargets("");
      }
    } else if (view === "icon") {
      appearance.prepare();
    }
  }
  const chatSearch = createTimeout(() => actions.loadHandOverTargets(groupQuery().trim()), 200);
  const searchEntry = (id: string, label: () => string, onSearch?: () => void) =>
    content(
      id,
      <div
        class="people-menu__search session-menu__group-search"
        ref={nativeListener("click", (event) => event.stopPropagation())}
      >
        <HeaderSearch
          label={label()}
          query={groupQuery()}
          controlRef={() => options.controls?.ref()}
          inputProps={{ "data-search": "", "data-form-control": "" }}
          onQueryChange={(query) => {
            setGroupQuery(query);
            onSearch?.();
          }}
        />
      </div>,
    );
  const groupSearchEntry = searchEntry("groups-search", () => t("sessionsView.searchGroups"));
  const chatSearchEntry = searchEntry(
    "chats-search",
    () => t("sessionsView.searchChats"),
    () => chatSearch.schedule(),
  );
  const noMatches = (id: string, label: string) =>
    content(
      id,
      <div class="people-menu__status" role="status">
        {label}
      </div>,
    );
  const matchesQuery = (label: string) => {
    const terms = groupQuery().trim().toLocaleLowerCase().normalize("NFC").split(/\s+/u);
    const text = label.toLocaleLowerCase().normalize("NFC");
    return terms.every((term) => text.includes(term));
  };
  function handOverOptions(): MenuEntry[] {
    const targets = actions
      .handOverTargets()
      .map((row) => ({ key: row.key, label: resolveSessionRowTitle(row), at: row.updatedAt }));
    const matches = targets.filter((target) => matchesQuery(target.label));
    const list = actions.handOverList;
    const searched = groupQuery().trim() === actions.handOverSearch[0]();
    return [
      ...(targets.length > GROUP_SEARCH_MIN_COUNT || actions.hasMoreChats ? [chatSearchEntry] : []),
      ...(matches.length
        ? matches.map((target) => ({
            id: `hand-over:${encodeURIComponent(target.key)}`,
            label: target.label,
            class: "session-menu__item",
            labelClass: "session-menu__text",
            details:
              matches.some((other) => other !== target && other.label === target.label) &&
              formatRelativeTimestamp(target.at),
            disabled: actions.actionDisabled("hand-over"),
          }))
        : [
            {
              id: "chats-empty",
              label:
                list?.error ??
                t(searched && list?.readSucceeded ? "sessionsView.noChatsMatch" : "common.loading"),
              class: "session-menu__item",
              labelClass: "session-menu__text",
              disabled: true,
              focusableWhenDisabled: true,
            },
          ]),
      ...(list?.error
        ? [{ id: "chats-retry", label: t("common.retry"), closeOnSelect: false }]
        : []),
    ];
  }
  function groupOptions(): MenuEntry[] {
    const groups = state.groups.filter(matchesQuery);
    const choices = groups.map((group) => ({
      label: group,
      value: `move-to-group:${encodeURIComponent(group)}`,
      checked: state.session.category === group,
      radio: true,
    }));
    const commands = [
      ...(state.session.category
        ? [
            {
              label: t(
                state.session.categoryClearReturnsToGroups
                  ? "sessionsView.moveBackToGroups"
                  : "sessionsView.removeFromGroup",
              ),
              value: "move-to-group:",
              checked: false,
              radio: false,
            },
          ]
        : []),
      { label: t("sessionsView.newGroup"), value: "new-group", checked: false, radio: false },
    ];
    const row = (entry: (typeof choices)[number]): MenuEntry => {
      const kind = entry.value === "new-group" ? "new-group" : "move-to-group";
      return {
        id: entry.value,
        label: entry.label,
        class: "session-menu__item",
        type: entry.radio ? "radio" : undefined,
        checked: entry.checked,
        disabled: actions.actionDisabled(kind),
        attributes: { title: state.actionDisabledReasons[kind] },
        content: <span class="session-menu__text">{entry.label}</span>,
        details:
          entry.radio && entry.checked ? (
            <span class="session-menu__check" aria-hidden="true">
              <Icon name="check" />
            </span>
          ) : undefined,
      };
    };
    return [
      ...(state.groups.length > GROUP_SEARCH_MIN_COUNT ? [groupSearchEntry] : []),
      ...(groups.length || !state.groups.length
        ? choices.map(row)
        : [noMatches("groups-empty", t("sessionsView.noGroupsMatch"))]),
      ...(state.groups.length ? [groupActionsDivider] : []),
      ...commands.map(row),
    ];
  }
  const items = (kinds: readonly (keyof typeof STANDARD_ITEMS)[]) =>
    kinds.map((kind) =>
      item({ kind, label: t(STANDARD_ITEMS[kind][0]), icon: STANDARD_ITEMS[kind][1] }),
    );
  function body(view: CompactSessionMenuView): MenuEntry[] {
    switch (view) {
      case "advanced": {
        const involvementEntries = state.involvingMeContext ? [] : involvement();
        return [
          submenu({
            view: "icon",
            label: t("sessionsView.setIconColorMenu"),
            icon: "palette",
            disabled: actions.actionDisabled("set-icon") && actions.actionDisabled("set-color"),
            title:
              state.actionDisabledReasons["set-icon"] ?? state.actionDisabledReasons["set-color"],
          }),
          item({
            kind: "fork",
            label: t("sessionsView.forkSession"),
            icon: "copy",
            shortcut: "f",
            title: state.forkFromLastCompleted
              ? t("sessionsView.forkFromLastCompleted")
              : undefined,
          }),
          submenu({ view: "copy", label: t("sessionsView.copyDetails"), icon: "copy" }),
          communicationDivider,
          ...details.communication(),
          details.readStatus,
          ...(involvementEntries.length ? [involvementDivider, ...involvementEntries] : []),
          deleteDivider,
          deleteAction(),
        ];
      }
      case "snooze":
        return snoozeEntries()();
      case "copy":
        return [
          ...(state.navigationAllowed ? items(["copy-session-preview-link"]) : []),
          ...items(["copy-markdown", "copy-session-id"]),
        ];
      case "open-in":
        return [
          ...(state.navigationAllowed ? items(["open-new-tab", "open-new-window"]) : []),
          ...(state.splitAllowed ? items(["split-right", "split-below"]) : []),
          ...(options.openInExtra?.() ?? []),
          ...(state.worktreePath
            ? [
                content(
                  "editors-heading",
                  <div class="session-menu__info">{t("sessionsView.workspaceEditors")}</div>,
                ),
                ...EDITOR_IDS.map((editor) => ({
                  id: `open-in:${editor}`,
                  label: EDITOR_LABELS[editor],
                  class: "session-menu__item",
                  disabled: actions.actionDisabled("open-in"),
                })),
              ]
            : []),
        ];
      case "icon":
        return [content("appearance", appearanceContent())];
      case "group":
        return groupOptions();
      case "hand-over":
        return handOverOptions();
      case "assign-owner":
        return ownerStatus().owners.length > 1 ? details.ownerOptions() : details.ownerStatus();
      case "root":
        break;
    }
    return [];
  }
  const primary = (): MenuEntry[] => [
    ...(!batch() && state.session.pinnable !== false && !state.session.isChild
      ? [
          item({
            kind: "toggle-pin",
            label: t(
              state.session.pinned ? "sessionsView.unpinSession" : "sessionsView.pinSession",
            ),
            icon: state.session.pinned ? "pinOff" : "pin",
            shortcut: "p",
          }),
        ]
      : []),
    ...(!batch()
      ? [
          item({
            kind: "rename",
            label: t("sessionsView.renameSessionMenu"),
            icon: "edit",
            shortcut: "r",
          }),
        ]
      : []),
    item({
      kind: "toggle-unread",
      label: t(
        batch()
          ? state.session.unread
            ? "sessionsView.markReadCount"
            : "sessionsView.markUnreadCount"
          : state.session.unread
            ? "sessionsView.markRead"
            : "sessionsView.markUnread",
        { count: count() },
      ),
      icon: state.session.unread ? "eye" : "circle",
      shortcut: "u",
    }),
    ...(!batch() && state.navigationAllowed
      ? [
          item({
            kind: "copy-session-link",
            label: t("sessionsView.copyLink"),
            icon: "link",
            shortcut: "c",
          }),
        ]
      : []),
    ...(!batch() &&
    (state.navigationAllowed || state.splitAllowed || state.worktreePath || options.openInExtra)
      ? [
          submenu({
            view: "open-in",
            label: t("sessionsView.openInEditorMenu"),
            icon: "externalLink",
          }),
        ]
      : []),
    ...(!batch() && state.session.placementAction
      ? [
          item({
            kind: "move-session",
            label: t(
              state.session.placementAction === "dispatch"
                ? "sessionsView.moveToCloud"
                : state.session.placementAction === "retry"
                  ? "sessionsView.retrySessionMove"
                  : "sessionsView.moveSession",
            ),
            icon: "cloud",
          }),
        ]
      : []),
    ...(batch() ? [archive()] : []),
  ];
  function organization(): MenuEntry[] {
    const owners = ownerStatus();
    const canAssign = owners.owners.length > 1;
    return [
      ...(!batch() && actions.ownerMenu.showAssignmentRow()
        ? [
            submenu({
              view: "assign-owner",
              label: t(!canAssign && owners.loading ? "common.loading" : "sessionsView.assignTo"),
              icon: "users",
              disabled: canAssign ? actions.actionDisabled("assign-owner") : !owners.error,
              title: state.actionDisabledReasons["assign-owner"],
            }),
          ]
        : []),
      submenu({
        view: "group",
        label: t(batch() ? "sessionsView.moveToGroupMenuCount" : "sessionsView.moveToGroupMenu", {
          count: count(),
        }),
        icon: "folder",
        disabled: actions.actionDisabled("move-to-group"),
        title: state.actionDisabledReasons["move-to-group"],
      }),
      ...(!batch() && state.session.isChild
        ? [
            item({
              kind: "move-to-top-level",
              label: t(
                actions.handedOver ? "sessionsView.takeBack" : "sessionsView.moveToTopLevel",
              ),
              icon: "arrowUpRight",
            }),
          ]
        : !batch() && actions.canHandOver
          ? [
              submenu({
                view: "hand-over",
                label: t("sessionsView.handOver"),
                icon: "workflow",
                disabled: actions.actionDisabled("hand-over"),
                title: state.actionDisabledReasons["hand-over"],
              }),
            ]
          : []),
      ...(state.involvingMeContext ? involvement() : []),
      ...(!batch() && !actions.actionExtraDisabled("snooze")
        ? [
            isSessionSnoozed(
              { snoozedUntil: state.session.snoozedUntil ?? undefined },
              state.session.snoozeTime ?? Date.now(),
            )
              ? item({
                  kind: "wake",
                  label: `${t("sessionsView.wakeSession")} · ${formatSessionSnoozeWakeTime(state.session.snoozedUntil!)}`,
                  icon: "clock",
                })
              : submenu({
                  view: "snooze",
                  label: t("sessionsView.snooze"),
                  icon: "clock",
                  disabled: actions.actionDisabled("snooze"),
                  title: state.actionDisabledReasons.snooze,
                }),
          ]
        : []),
      ...(!batch() ? [archive()] : []),
    ];
  }
  const advanced = () => [
    submenu({ view: "advanced", label: t("sessionsView.advanced"), icon: "settings" }),
  ];
  const backDivider = separator("back-divider");
  const compact = (view: CompactSessionMenuView): MenuEntry[] => [
    {
      id: view === "icon" || view === "copy" ? "compact:back-advanced" : "compact:back",
      label: t("common.back"),
      class: "session-menu__item session-menu__back",
      icon: sessionMenuIcon("arrowLeft"),
      closeOnSelect: false,
    },
    backDivider,
    ...body(view),
  ];
  return { appearance, prepareView, primary, organization, advanced, deleteAction, compact };
}
