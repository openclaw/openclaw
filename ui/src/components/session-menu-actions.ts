import { createSignal } from "solid-js";
import { isCronSessionDisplayKey } from "../../../src/shared/session-list-visibility.ts";
import type { GatewaySessionRow } from "../api/types.ts";
import { registerSessionPlacementEnglish } from "../i18n/locales/en-session-placement.ts";
import { EDITOR_IDS, type EditorId } from "../lib/editor-links.ts";
import { resolveAsciiShortcutKey } from "../lib/keyboard-shortcuts.ts";
import { projectGateway } from "../lib/reactive/application.ts";
import { useOptionalApplication } from "../lib/reactive/context.ts";
import { projectSessionList } from "../lib/reactive/domain-capabilities.ts";
import type { SessionCreatedActor, SessionOwnerOption } from "../lib/session-owner.ts";
import { customSnoozeStorageKey, readCustomSnooze } from "../lib/sessions/custom-snooze.ts";
import {
  canArchiveSessionRow,
  canToggleSessionPin,
  isSubagentSessionKey,
  resolveUiConfiguredMainKey,
  resolveUiSessionRowAgentId,
} from "../lib/sessions/session-key.ts";
import { canMoveSidebarSession, canNestSidebarSession } from "../lib/sessions/sidebar-move.ts";
import { resolveUiSessionPlacementParentKey } from "../lib/sessions/sidebar-placement.ts";
import {
  createSessionMenuSettings,
  type SessionCommunicationMenuAction,
} from "./session-menu-settings.ts";
import { createSessionOwnerMenu } from "./session-owner-menu.ts";
import "../styles/sidebar-menus.css";

registerSessionPlacementEnglish();

export type SessionMenuData = {
  label: string;
  placementAction?: "dispatch" | "move" | "retry";
  target?: { key: string; agentId?: string };
  row?: GatewaySessionRow;
  sessionId: string | null;
  isChild?: boolean;
  pinnable?: boolean;
  pinned: boolean;
  unread: boolean;
  archived: boolean;
  snoozedUntil: number | null;
  snoozeTime?: number;
  hiddenFromInvolvingMe?: boolean;
  communication?: GatewaySessionRow["communication"];
  effectiveCommunication?: GatewaySessionRow["effectiveCommunication"];
  archiving?: boolean;
  category: string | null;
  icon: string | null;
  color: string | null;
  categoryClearReturnsToGroups: boolean;
};

const SIMPLE_SESSION_ACTIONS = [
  "copy-session-id",
  "copy-session-link",
  "copy-session-preview-link",
  "copy-markdown",
  "open-new-tab",
  "open-new-window",
  "split-right",
  "split-below",
  "reset-appearance",
  "toggle-pin",
  "toggle-unread",
  "toggle-involving-me",
  "rename",
  "fork",
  "move-session",
  "new-group",
  "toggle-archived",
  "move-to-top-level",
  "delete",
] as const;

export type SessionManagementAction =
  | {
      [Kind in (typeof SIMPLE_SESSION_ACTIONS)[number]]: { kind: Kind };
    }[(typeof SIMPLE_SESSION_ACTIONS)[number]]
  | { kind: "open-in"; editor: EditorId; path: string }
  | SessionCommunicationMenuAction
  | { kind: "set-icon"; icon: string | null }
  | { kind: "set-color"; color: string | null }
  | { kind: "assign-owner"; owner: Pick<SessionOwnerOption, "type" | "id"> }
  | { kind: "move-to-group"; category: string | null }
  | { kind: "hand-over"; parentKey: string }
  | { kind: "snooze"; snoozedUntil: number; rememberCustom?: boolean }
  | { kind: "wake" };

export type SessionManagementActionKind = SessionManagementAction["kind"];

export type SessionMenuActionsState = {
  involvingMeContext?: boolean;
  session: SessionMenuData;
  selectionCount: number;
  compact: boolean;
  disabled: boolean;
  actionDisabledReasons: Partial<Record<SessionManagementActionKind, string>>;
  forkDisabled: boolean;
  forkFromLastCompleted: boolean;
  archiveAllowed: boolean;
  snoozeAllowed?: boolean;
  archiveShortcut?: boolean;
  deleteAllowed: boolean;
  groups: readonly string[];
  currentOwner: SessionCreatedActor | null;
  worktreePath: string | null;
  navigationAllowed: boolean;
  copyMarkdownAllowed: boolean;
  splitAllowed: boolean;
};

export class SessionMenuActions {
  private readonly context = useOptionalApplication();
  private readonly gateway = this.context ? projectGateway(this.context.gateway) : undefined;
  private readonly agentChats =
    this.context &&
    projectSessionList({ sessions: this.context.sessions, scope: { includeGlobal: false } });
  private readonly foundChats =
    this.context &&
    projectSessionList({ sessions: this.context.sessions, scope: { includeGlobal: false } });
  readonly handOverSearch = createSignal("");
  readonly advanced;
  openCustomSnooze?: () => void;
  customSnoozeKeydown?: (event: KeyboardEvent) => boolean;

  get customSnoozeKey(): string | null {
    const client = this.gateway?.read().snapshot.client;
    return client ? customSnoozeStorageKey(client.gatewayUrl, client.recoveryScope) : null;
  }

  constructor(
    readonly focusCurrentView: () => void,
    private readonly readState: () => SessionMenuActionsState,
    private readonly onAction: (action: SessionManagementAction) => void,
    private readonly onClose: () => void,
    readonly ownerMenu = createSessionOwnerMenu(),
  ) {
    this.advanced = createSessionMenuSettings({
      context: () => {
        this.gateway?.read();
        return this.context;
      },
      readState: () => this.readState(),
      runAction: (action) => this.runAction(action),
    });
  }

  get involvementAvailable(): boolean {
    return (
      this.gateway?.read().snapshot.hello?.policy?.hasMultipleSessionSharingIdentities === true
    );
  }

  private sourceRow(): GatewaySessionRow | undefined {
    const { row, target } = this.readState().session;
    return (
      row ?? this.context?.sessions.state.result?.sessions.find(({ key }) => key === target?.key)
    );
  }

  get handedOver(): boolean {
    return this.sourceRow()?.reportsToParent === true;
  }

  private canMove(row: GatewaySessionRow): boolean {
    const snapshot = this.gateway?.read().snapshot;
    const agentsList = this.context?.agents.state.agentsList;
    const mainKey = resolveUiConfiguredMainKey({ agentsList, hello: snapshot?.hello });
    return (
      !isSubagentSessionKey(row.key) &&
      canArchiveSessionRow(row, mainKey) &&
      canMoveSidebarSession(row, snapshot)
    );
  }

  get canHandOver(): boolean {
    const row = this.sourceRow();
    return row !== undefined && !isCronSessionDisplayKey(row.key) && this.canMove(row);
  }

  get hasMoreChats(): boolean {
    return this.agentChats?.read().pagination?.hasMore === true;
  }

  get handOverList() {
    return (this.handOverSearch[0]() ? this.foundChats : this.agentChats)?.read();
  }

  loadHandOverTargets(query = this.handOverSearch[0]()): void {
    this.handOverSearch[1](query);
    const search = query.split(/\s+/u).reduce((a, b) => (b.length > a.length ? b : a));
    const source = this.sourceRow();
    if (!this.context || !source) {
      return;
    }
    const { sessions } = this.context;
    const scope = {
      agentId: resolveUiSessionRowAgentId(source, "") || undefined,
      includeGlobal: false,
      includeDerivedTitles: true,
      rowMode: "sidebar",
      ...(search ? { search, searchTitlesOnly: true } : {}),
    } as const;
    (search ? this.foundChats : this.agentChats)?.replaceSource({ sessions, scope });
    void sessions.refreshList(scope);
  }

  handOverTargets(): GatewaySessionRow[] {
    const source = this.sourceRow();
    const byKey = new Map(
      [this.context?.sessions.state, this.agentChats?.read(), this.handOverList].flatMap((list) =>
        (list?.result?.sessions ?? []).map((row) => [row.key, row] as const),
      ),
    );
    const rows = [...byKey.values()];
    const isBelowSource = (target: GatewaySessionRow) => {
      const visited = new Set<string>();
      let key = resolveUiSessionPlacementParentKey(target);
      while (key && key !== source?.key && !visited.has(key)) {
        visited.add(key);
        key = resolveUiSessionPlacementParentKey(byKey.get(key));
      }
      return key !== undefined && key === source?.key;
    };
    return source
      ? rows.filter(
          (row) =>
            this.canMove(row) && canNestSidebarSession(source, row, () => isBelowSource(row)),
        )
      : [];
  }

  readonly loadOwners = () => {
    this.advanced.open();
    if (this.readState().selectionCount === 1) {
      this.ownerMenu.open();
    }
  };

  actionDisabled(kind: SessionManagementActionKind, extra = false): boolean {
    const state = this.readState();
    return state.disabled || extra || Boolean(state.actionDisabledReasons[kind]);
  }

  actionExtraDisabled(kind: SessionManagementActionKind): boolean {
    const state = this.readState();
    const { session } = state;
    const batch = state.selectionCount > 1;
    switch (kind) {
      case "open-in":
        return batch || !state.worktreePath;
      case "copy-session-link":
      case "copy-session-preview-link":
      case "open-new-tab":
      case "open-new-window":
        return batch || !state.navigationAllowed;
      case "copy-markdown":
        return batch || !state.copyMarkdownAllowed;
      case "split-right":
      case "split-below":
        return batch || !state.splitAllowed;
      case "reset-appearance":
        return batch || this.actionDisabled("set-icon") || this.actionDisabled("set-color");
      case "copy-session-id":
        return batch || !session.sessionId;
      case "toggle-pin":
        return batch || !canToggleSessionPin(session);
      case "snooze":
      case "wake":
        return batch || session.archived || !state.snoozeAllowed || !state.archiveAllowed;
      case "toggle-involving-me":
        return (
          !this.involvementAvailable ||
          batch ||
          session.hiddenFromInvolvingMe === undefined ||
          !session.sessionId
        );
      case "set-communication":
        return batch || !this.advanced.communicationAvailable;
      case "rename":
      case "set-icon":
      case "set-color":
      case "assign-owner":
        return batch;
      case "move-session":
        return batch || !session.placementAction || session.archived;
      case "fork":
        return batch || state.forkDisabled;
      case "move-to-group":
      case "new-group":
        return false;
      case "move-to-top-level":
        return batch || !session.isChild;
      case "hand-over":
        return batch || session.isChild === true;
      case "toggle-archived":
        return session.archiving === true || (!batch && !session.archived && !state.archiveAllowed);
      case "delete":
        return !state.deleteAllowed;
      case "toggle-unread":
        return false;
      default:
        return kind satisfies never;
    }
  }

  runAction(action: SessionManagementAction): void {
    if (this.actionDisabled(action.kind, this.actionExtraDisabled(action.kind))) {
      return;
    }
    if (
      action.kind !== "set-icon" &&
      action.kind !== "set-color" &&
      action.kind !== "reset-appearance"
    ) {
      this.onClose();
    }
    this.onAction(action);
  }

  handleSelect(value: string): boolean {
    if (this.advanced.handleSelect(value)) {
      return true;
    }
    if (value === "reload-owners") {
      this.ownerMenu.load();
      return true;
    }
    const kind = SIMPLE_SESSION_ACTIONS.find((candidate) => candidate === value);
    if (kind) {
      this.runAction({ kind });
      return true;
    }
    if (value === "snooze-reuse") {
      const snoozedUntil = readCustomSnooze(this.customSnoozeKey);
      if (snoozedUntil !== null) {
        this.runAction({ kind: "snooze", snoozedUntil });
      }
      return true;
    }
    if (value === "snooze-custom") {
      if (!this.actionDisabled("snooze", this.actionExtraDisabled("snooze"))) {
        this.openCustomSnooze?.();
      }
      return true;
    }
    if (value === "wake") {
      this.runAction({ kind: "wake" });
      return true;
    }
    if (value.startsWith("snooze:")) {
      const snoozedUntil = Number(value.slice("snooze:".length));
      if (Number.isFinite(snoozedUntil) && snoozedUntil > Date.now()) {
        this.runAction({ kind: "snooze", snoozedUntil });
      }
      return true;
    }
    if (value.startsWith("open-in:")) {
      const state = this.readState();
      const editor = EDITOR_IDS.find((candidate) => candidate === value.slice("open-in:".length));
      if (state.worktreePath && editor) {
        this.runAction({ kind: "open-in", editor, path: state.worktreePath });
      }
      return true;
    }
    if (value.startsWith("move-to-group:")) {
      const encodedCategory = value.slice("move-to-group:".length);
      this.runAction({
        kind: "move-to-group",
        category: encodedCategory ? decodeURIComponent(encodedCategory) : null,
      });
      return true;
    }
    if (value === "chats-retry") {
      this.loadHandOverTargets();
      return true;
    }
    if (value.startsWith("hand-over:")) {
      const parentKey = decodeURIComponent(value.slice("hand-over:".length));
      this.runAction({ kind: "hand-over", parentKey });
      return true;
    }
    const [action, type, encodedId] = value.split(":");
    if (action === "assign-owner" && (type === "human" || type === "agent") && encodedId) {
      this.runAction({ kind: "assign-owner", owner: { type, id: decodeURIComponent(encodedId) } });
      return true;
    }
    return false;
  }

  handleKeydown(event: KeyboardEvent, appearancePicker: { showIconGrid: () => void }): boolean {
    if (this.customSnoozeKeydown?.(event)) {
      return true;
    }
    const key = resolveAsciiShortcutKey(event);
    const kind = key === "f" ? "fork" : key === "d" ? "delete" : undefined;
    if (
      kind &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey &&
      !event
        .composedPath()
        .some(
          (node) =>
            node instanceof Element &&
            node.matches("input, textarea, select, [contenteditable=true]"),
        ) &&
      !this.actionDisabled(kind, this.actionExtraDisabled(kind))
    ) {
      event.preventDefault();
      event.stopPropagation();
      this.runAction({ kind });
      return true;
    }
    const input = event
      .composedPath()
      .find(
        (candidate): candidate is HTMLTextAreaElement =>
          candidate instanceof HTMLTextAreaElement &&
          candidate.classList.contains("session-menu__icon-custom-input"),
      );
    if (!input) {
      return false;
    }
    if (event.key === "Enter") {
      return true;
    }
    event.stopPropagation();
    if (event.key === "Escape") {
      event.preventDefault();
      appearancePicker.showIconGrid();
    }
    return true;
  }
}
