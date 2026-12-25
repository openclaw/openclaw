import { isCronSessionDisplayKey } from "../../../src/shared/session-list-visibility.ts";
import {
  parseSidebarEntry,
  serializeSidebarEntry,
  type SidebarZoneEntry,
} from "../app-navigation.ts";
import {
  beginControlUiInteraction,
  classifyControlUiErrorOutcome,
} from "../app/interaction-timing.ts";
import { retryControlUiImport } from "../app/stale-chunk-reload.ts";
import {
  readSessionDragData,
  readSidebarSectionDragData,
  readSidebarRouteDragData,
  sessionDragActive,
  sidebarSectionDragActive,
  sidebarRouteDragActive,
  writeSidebarRouteDragData,
} from "../lib/sessions/drag.ts";
import { sidebarReturnSection } from "../lib/sessions/grouping.ts";
import { isSessionDeferredPatch } from "../lib/sessions/patch.ts";
import {
  areUiSessionKeysEquivalent,
  resolveUiSessionRowAgentId,
  canToggleSessionPin,
} from "../lib/sessions/session-key.ts";
import {
  resolveUiSessionPlacementParentKey,
  canPromoteSidebarSession,
} from "../lib/sessions/sidebar-placement.ts";
import { findSidebarSessionInTree } from "./app-sidebar-session-navigation-logic.ts";
import {
  loadStoredCollapsedSessionSections,
  storeCollapsedSessionSections,
  type SidebarRecentSession,
  type SidebarSectionDropTarget,
  type SidebarSessionMutationResult,
  type SidebarSessionMutationScope,
  type SidebarSessionPatch,
} from "./app-sidebar-session-types.ts";
import { sidebarSessionHasArchiveDescendants } from "./session-menu-descendants.ts";
import type { SessionOrganizerDependencies } from "./session-organizer-types.ts";

export type { SessionOrganizerDependencies } from "./session-organizer-types.ts";

type SessionOrganizerOperations = typeof import("./session-organizer-operations.runtime.ts");

function staysInDropTarget(event: DragEvent): boolean {
  return (
    event.relatedTarget instanceof Node &&
    (event.currentTarget as HTMLElement).contains(event.relatedTarget)
  );
}

function dropPosition(
  event: DragEvent,
  target = event.currentTarget as HTMLElement,
): "before" | "after" {
  const bounds = target.getBoundingClientRect();
  return event.clientY < bounds.top + bounds.height / 2 ? "before" : "after";
}

export class SessionOrganizer {
  declare restorePromotionFocus?: (
    row: SidebarRecentSession,
    controls: import("./app-sidebar-session-catalogs.ts").CatalogRowControls,
  ) => void;
  readonly sectionHeaders = new Map<string, HTMLElement>();
  collapsedSessionSections = loadStoredCollapsedSessionSections();
  draggingSession: SidebarRecentSession | null = null;
  get draggingSessionKey() {
    return this.draggingSession?.key ?? null;
  }
  draggingSidebarSection: string | null = null;
  sessionDropTarget: string | null = null;
  parentDropTarget: string | null = null;
  sidebarSectionDropTarget: SidebarSectionDropTarget | null = null;
  draggingSidebarEntry: string | null = null;
  sidebarZoneDragActive = false;
  sidebarZoneDropTarget: {
    entry: string;
    position: "before" | "after";
  } | null = null;
  sessionListRemovalDrop = false;

  constructor(
    readonly deps: SessionOrganizerDependencies,
    readonly notify: () => void,
  ) {}

  private async loadOperations(
    scope: SidebarSessionMutationScope,
  ): Promise<SessionOrganizerOperations | null> {
    try {
      return await retryControlUiImport(() => import("./session-organizer-operations.runtime.ts"));
    } catch (error) {
      this.deps.sessionData.publishSessionMutationError(scope, error);
      return null;
    }
  }

  async runOperation(
    run: (
      operations: SessionOrganizerOperations,
      scope: SidebarSessionMutationScope,
    ) => Promise<unknown>,
    allowDeferred = false,
  ): Promise<void> {
    const scope = this.deps.sessionData.beginSessionMutation(allowDeferred);
    if (scope) {
      try {
        const operations = await this.loadOperations(scope);
        if (operations) {
          await run(operations, scope);
        }
      } catch (error) {
        this.deps.sessionData.publishSessionMutationError(scope, error);
      }
    }
  }

  readonly patchSession = async (
    session: SidebarRecentSession,
    patch: SidebarSessionPatch,
    options: { sessionScope?: boolean } = {},
  ): Promise<SidebarSessionMutationResult> => {
    const editTiming = beginControlUiInteraction("session_edit");
    try {
      const scope = this.deps.sessionData.beginSessionMutation(isSessionDeferredPatch(patch));
      if (!scope) {
        editTiming?.cancel();
        return "stale";
      }
      const operations = await this.loadOperations(scope);
      if (!operations) {
        const result = this.deps.sessionData.isSessionMutationScopeCurrent(scope)
          ? "failed"
          : "stale";
        if (result === "failed") {
          editTiming?.finish("error");
        } else {
          editTiming?.cancel();
        }
        return result;
      }
      const result = await operations.patchSession(this.deps, session, patch, scope, options);
      if (result === "completed") {
        editTiming?.finish("ok");
      } else if (result === "failed") {
        editTiming?.finish("error");
      } else {
        editTiming?.cancel();
      }
      return result;
    } catch (err) {
      const outcome = classifyControlUiErrorOutcome(err);
      if (outcome) {
        editTiming?.finish(outcome);
      } else {
        editTiming?.cancel();
      }
      throw err;
    }
  };

  archiveSessionWithUndo(session: SidebarRecentSession, exitFrom?: HTMLElement): Promise<void> {
    return this.runOperation(
      (operations, scope) =>
        operations.archiveSessionWithUndo(
          this.deps,
          { ...session, hasArchiveDescendants: sidebarSessionHasArchiveDescendants(session) },
          scope,
          exitFrom,
        ),
      true,
    );
  }

  promoteSession(session: SidebarRecentSession): Promise<void> {
    return this.runOperation((operations, scope) =>
      operations.promoteSession(this.deps, session, scope),
    );
  }

  isPersonalSessionPin(key: string): boolean {
    return this.deps.sidebarEntries.includes(serializeSidebarEntry({ type: "session", key }));
  }

  setPersonalSessionPin(key: string, pinned?: boolean): void {
    const entry = serializeSidebarEntry({ type: "session", key });
    const wasPinned = this.deps.sidebarEntries.includes(entry);
    if (pinned === wasPinned) {
      // Dropping the row back onto Pinned keeps the saved pin, which still outranks a group move
      // that is already saving; record that intent even though the entries do not change.
      if (pinned) {
        this.deps.rememberSidebarPinIntent(key);
      }
      return;
    }
    if (wasPinned) {
      this.removeSidebarEntry(entry);
    } else {
      this.writeSidebarEntryAt(entry);
    }
  }

  startSidebarEntryDrag(event: DragEvent, entry: SidebarZoneEntry): void {
    if (!event.dataTransfer) {
      return;
    }
    const serialized = serializeSidebarEntry(entry);
    writeSidebarRouteDragData(event.dataTransfer, serialized);
    this.draggingSidebarEntry = serialized;
    this.sidebarZoneDragActive = this.isSidebarZoneDragCompatible(event.dataTransfer);
    this.notify();
  }

  finishSidebarEntryDrag() {
    this.draggingSidebarEntry = null;
    this.draggingSession = null;
    this.sidebarZoneDropTarget = null;
    this.sidebarZoneDragActive = false;
    this.sessionListRemovalDrop = false;
    this.notify();
  }

  get isDraggingChildSession(): boolean {
    return (
      this.draggingSession !== null &&
      !this.draggingSession.archived &&
      canPromoteSidebarSession(this.draggingSession)
    );
  }

  get draggingPinToOther(): boolean {
    const pin = this.draggingSession;
    return (
      pin !== null &&
      this.draggingSidebarEntry === serializeSidebarEntry({ type: "session", key: pin.key }) &&
      sidebarReturnSection(pin, this.deps.effectiveSessionsGrouping(), true) === "ungrouped" &&
      this.deps.isOrdinaryPinRoot(pin)
    );
  }

  startSessionDrag(session: SidebarRecentSession, fromPinned = false): void {
    this.draggingSession = session;
    const shortcut = serializeSidebarEntry({
      type: "session",
      key: session.key,
      rail: fromPinned ? undefined : true,
    });
    this.draggingSidebarEntry = this.deps.sidebarEntries.includes(shortcut) ? shortcut : null;
    this.sidebarZoneDragActive = session.pinnable;
    this.notify();
  }

  dragOverSession(event: DragEvent, target: SidebarRecentSession, eligible: boolean) {
    const source = this.draggingSession;
    const data = event.dataTransfer;
    if (!source || source.category || !data || !sessionDragActive(data)) {
      return;
    }
    event.stopPropagation();
    const drop = event.type === "drop";
    const allowed =
      eligible &&
      !isCronSessionDisplayKey(source.key) &&
      !isCronSessionDisplayKey(target.key) &&
      !source.snapshot &&
      !source.archived &&
      !source.incognito &&
      source.sessionId &&
      resolveUiSessionRowAgentId(source, "") === resolveUiSessionRowAgentId(target, "") &&
      !areUiSessionKeysEquivalent(source.key, target.key) &&
      !areUiSessionKeysEquivalent(resolveUiSessionPlacementParentKey(source), target.key) &&
      !findSidebarSessionInTree(source.children, (row) => row.key === target.key);
    data.dropEffect = allowed ? "move" : "none";
    if (allowed) {
      event.preventDefault();
    }
    if (drop) {
      if (allowed && readSessionDragData(data) === source.key) {
        void this.patchSession(source, { sidebarParentKey: target.key }, { sessionScope: true });
      }
      this.finishSessionDrag();
    } else if (
      this.parentDropTarget !== (allowed ? target.key : null) ||
      this.sessionListRemovalDrop ||
      this.sessionDropTarget
    ) {
      this.sessionListRemovalDrop = false;
      this.sessionDropTarget = null;
      this.parentDropTarget = allowed ? target.key : null;
      this.notify();
    }
  }

  leaveSession(event: DragEvent, key: string) {
    if (this.parentDropTarget === key && !staysInDropTarget(event)) {
      this.parentDropTarget = null;
      this.notify();
    }
  }

  finishSessionDrag(): void {
    this.parentDropTarget = null;
    this.sessionDropTarget = null;
    this.finishSidebarEntryDrag();
  }

  startSidebarSectionDrag(sectionId: string): void {
    this.draggingSidebarSection = sectionId;
    this.notify();
  }

  finishSidebarSectionDrag(): void {
    this.draggingSidebarSection = null;
    this.sidebarSectionDropTarget = null;
    this.notify();
  }

  private isSidebarZoneDragCompatible(dataTransfer: DataTransfer | null): boolean {
    const entry = parseSidebarEntry(
      this.draggingSidebarEntry ?? readSidebarRouteDragData(dataTransfer),
    );
    const sessionKey =
      entry?.type === "session"
        ? entry.key
        : (this.draggingSessionKey ?? readSessionDragData(dataTransfer));
    if (sessionKey) {
      return this.deps.findSidebarMenuSessionByKey(sessionKey)?.pinnable !== false;
    }
    return Boolean(
      entry || sidebarRouteDragActive(dataTransfer) || sessionDragActive(dataTransfer),
    );
  }

  handleSidebarZoneDragOver(event: DragEvent, targetEntry?: string) {
    if (!this.isSidebarZoneDragCompatible(event.dataTransfer)) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = "move";
    }
    this.sidebarZoneDragActive = true;
    if (!targetEntry) {
      this.sidebarZoneDropTarget = null;
      this.notify();
      return;
    }
    this.sidebarZoneDropTarget = { entry: targetEntry, position: dropPosition(event) };
    this.notify();
  }

  handleSidebarZoneDragLeave(event: DragEvent) {
    if (staysInDropTarget(event)) {
      return;
    }
    this.sidebarZoneDropTarget = null;
    this.sidebarZoneDragActive = this.isSidebarZoneDragCompatible(null);
    this.notify();
  }

  writeSidebarEntryAt(entry: string, targetEntry?: string, position?: "before" | "after") {
    const next = this.deps
      .reconciledSidebarZone()
      .sidebarEntries.filter((candidate) => candidate !== entry);
    const targetIndex = targetEntry ? next.indexOf(targetEntry) : -1;
    const offset = position === "after" ? 1 : 0;
    next.splice(targetIndex < 0 ? next.length : targetIndex + offset, 0, entry);
    const written = parseSidebarEntry(entry);
    // Only the personal pin a settled move would drop counts as a newer intent; a rail entry never
    // holds it.
    if (written?.type === "session" && !written.rail) {
      this.deps.rememberSidebarPinIntent(written.key);
    }
    this.deps.onUpdateSidebarEntries?.(next);
  }

  handleSidebarZoneDrop(event: DragEvent, targetEntry?: string) {
    const data = event.dataTransfer;
    const navigation = parseSidebarEntry(readSidebarRouteDragData(data));
    const key = navigation
      ? navigation.type === "session"
        ? navigation.key
        : null
      : readSessionDragData(data);
    const entry = key
      ? serializeSidebarEntry({ type: "session", key, rail: true })
      : navigation && serializeSidebarEntry(navigation);
    if (!entry) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (
      targetEntry !== entry &&
      (!key || this.deps.findSidebarMenuSessionByKey(key)?.pinnable !== false)
    ) {
      this.writeSidebarEntryAt(entry, targetEntry, this.sidebarZoneDropTarget?.position);
    }
    this.finishSidebarEntryDrag();
  }

  removeSidebarEntry(entry: string) {
    const next = this.deps
      .reconciledSidebarZone()
      .sidebarEntries.filter((candidate) => candidate !== entry);
    this.deps.onUpdateSidebarEntries?.(next);
  }

  handleSessionListDragOver(event: DragEvent) {
    const routeDrag = sidebarRouteDragActive(event.dataTransfer);
    if (!routeDrag && !this.isDraggingChildSession) {
      return;
    }
    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = "move";
    }
    this.sessionListRemovalDrop = true;
    this.notify();
  }

  handleSessionListDragLeave(event: DragEvent) {
    if (!staysInDropTarget(event)) {
      this.sessionListRemovalDrop = false;
      this.notify();
    }
  }

  handleSessionListDrop(event: DragEvent) {
    const entry = parseSidebarEntry(readSidebarRouteDragData(event.dataTransfer));
    if (entry) {
      event.preventDefault();
      const serialized = serializeSidebarEntry(entry);
      this.removeSidebarEntry(serialized);
      this.finishSidebarEntryDrag();
      return;
    }
    const sessionKey = readSessionDragData(event.dataTransfer);
    const session = this.draggingSession;
    if (session && session.key === sessionKey && this.isDraggingChildSession) {
      event.preventDefault();
      event.stopPropagation();
      void this.promoteSession(session);
    }
    this.finishSidebarEntryDrag();
  }

  saveCollapsedSessionSections(sections: ReadonlySet<string>) {
    this.collapsedSessionSections = new Set(sections);
    this.notify();
    storeCollapsedSessionSections(sections);
  }

  toggleSection(sectionId: string) {
    const collapsed = new Set(this.collapsedSessionSections);
    if (!collapsed.delete(sectionId)) {
      collapsed.add(sectionId);
    }
    this.saveCollapsedSessionSections(collapsed);
  }

  reorderSidebarSection(
    sourceSectionId: string,
    targetSectionId: string,
    position: "before" | "after",
  ): Promise<void> {
    return this.runOperation((operations, scope) =>
      operations.reorderSidebarSection(
        this.deps,
        sourceSectionId,
        targetSectionId,
        position,
        scope,
      ),
    );
  }

  assignSessionCategory(
    session: SidebarRecentSession,
    category: string | null,
    unpinOnMove = false,
    onRefused?: () => void,
  ): Promise<void> {
    return this.runOperation(
      (operations, scope) =>
        operations.assignSessionCategory(this.deps, session, category, scope, {
          unpinOnMove,
          onRefused,
        }),
      true,
    );
  }

  sectionDrag(
    event: DragEvent,
    sectionId: string,
    category?: string,
    canWriteGroups = true,
    targetSessionKey?: string,
  ) {
    const data = event.dataTransfer;
    if (!data) {
      return;
    }
    const drop = event.type === "drop";
    if (sidebarSectionDragActive(data)) {
      const source = drop ? readSidebarSectionDragData(data) : this.draggingSidebarSection;
      if (!canWriteGroups || !source || source === sectionId || sectionId === "pinned") {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      if (drop) {
        const target = this.sidebarSectionDropTarget;
        void this.reorderSidebarSection(
          source,
          sectionId,
          target?.sectionId === sectionId ? target.position : "before",
        );
        this.finishSidebarSectionDrag();
      } else {
        data.dropEffect = "move";
        this.sidebarSectionDropTarget = {
          sectionId,
          position: dropPosition(event, this.sectionHeaders.get(sectionId)),
        };
        this.sessionDropTarget = null;
        this.notify();
      }
      return;
    }
    if (!sessionDragActive(data)) {
      return;
    }
    const key = drop ? readSessionDragData(data) : this.draggingSessionKey;
    const pinned = sectionId === "pinned";
    const fromPinned = Boolean(
      key && this.draggingSidebarEntry === serializeSidebarEntry({ type: "session", key }),
    );
    const session = key
      ? (this.deps.findSidebarMenuSessionByKey(key) ??
        (pinned || fromPinned ? this.deps.reconciledSidebarZone().sessionRows.get(key) : undefined))
      : undefined;
    const grouping = this.deps.effectiveSessionsGrouping();
    const returnSection = session && sidebarReturnSection(session, grouping, fromPinned);
    const groupsReturn = sectionId === "groups" && returnSection === sectionId;
    const personalReturn =
      fromPinned &&
      session &&
      !session.category &&
      returnSection === sectionId &&
      this.deps.isOrdinaryPinRoot(session);
    event.stopPropagation();
    if (
      pinned
        ? !session || !canToggleSessionPin(session)
        : !personalReturn &&
          !(
            canWriteGroups &&
            grouping === "category" &&
            (category ||
              ((!fromPinned || session?.category) && (groupsReturn || sectionId === "ungrouped")))
          )
    ) {
      return;
    }
    event.preventDefault();
    const targetEntry =
      targetSessionKey && serializeSidebarEntry({ type: "session", key: targetSessionKey });
    if (!drop) {
      data.dropEffect = "move";
      this.sidebarSectionDropTarget = null;
      if (pinned && targetEntry) {
        this.sessionDropTarget = null;
        this.handleSidebarZoneDragOver(event, targetEntry);
      } else {
        this.sidebarZoneDropTarget = null;
        this.sessionDropTarget = sectionId;
        this.notify();
      }
      return;
    }
    if (session) {
      if (pinned && targetEntry && targetSessionKey !== key) {
        const target = this.sidebarZoneDropTarget;
        this.writeSidebarEntryAt(
          serializeSidebarEntry({ type: "session", key: session.key }),
          targetEntry,
          target?.entry === targetEntry ? target.position : "before",
        );
      } else if (personalReturn || pinned) {
        this.setPersonalSessionPin(session.key, pinned);
      } else if (!session.snapshot) {
        // A pinned row is only rendered inside a group section while its move previews the
        // destination, so the pin intent has to travel with that second drop too. A drop that
        // repeats the destination already in flight writes nothing, so it must not settle the
        // older pin either; that move keeps ownership of it.
        const target = category ?? null;
        const repeat =
          this.deps.pinnedMovePreview(session) && (session.category ?? null) === target;
        void this.assignSessionCategory(
          session,
          target,
          !repeat && (fromPinned || this.isPersonalSessionPin(session.key)),
        );
      }
    }
    this.finishSessionDrag();
  }

  sectionDragLeave(event: DragEvent, sectionId: string) {
    if (staysInDropTarget(event)) {
      return;
    }
    if (this.sessionDropTarget === sectionId) {
      this.sessionDropTarget = null;
      this.notify();
    }
    if (this.sidebarSectionDropTarget?.sectionId === sectionId) {
      this.sidebarSectionDropTarget = null;
      this.notify();
    }
  }
}
