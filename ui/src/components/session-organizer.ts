import {
  parseSidebarEntry,
  serializeSidebarEntry,
  type SidebarZoneEntry,
} from "../app-navigation.ts";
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
import { canToggleSessionPin } from "../lib/sessions/session-key.ts";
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
  readonly sectionHeaders = new Map<string, HTMLElement>();
  collapsedSessionSections = loadStoredCollapsedSessionSections();
  draggingSession: SidebarRecentSession | null = null;
  get draggingSessionKey() {
    return this.draggingSession?.key ?? null;
  }
  draggingSidebarSection: string | null = null;
  sessionDropTarget: string | null = null;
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
    const scope = this.deps.sessionData.beginSessionMutation(isSessionDeferredPatch(patch));
    if (!scope) {
      return "stale";
    }
    const operations = await this.loadOperations(scope);
    if (!operations) {
      return this.deps.sessionData.isSessionMutationScopeCurrent(scope) ? "failed" : "stale";
    }
    return operations.patchSession(this.deps, session, patch, scope, options);
  };

  /** `exitFrom` is the sidebar row to animate out once the archive is applied. */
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

  promoteSession(
    session: SidebarRecentSession,
    options?: { fromMenu: true; onRefused?: () => void },
  ): Promise<void> {
    return this.runOperation((operations, scope) =>
      operations.promoteSession(
        this.deps,
        session,
        scope,
        options?.fromMenu && this.deps.canPreviewSidebarPromotion?.(session),
        options?.onRefused,
      ),
    );
  }

  isPersonalSessionPin(key: string): boolean {
    return this.deps.sidebarEntries.includes(serializeSidebarEntry({ type: "session", key }));
  }

  setPersonalSessionPin(key: string, pinned?: boolean): void {
    const entry = serializeSidebarEntry({ type: "session", key });
    const wasPinned = this.deps.sidebarEntries.includes(entry);
    if (pinned === wasPinned) {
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
    return this.draggingSession?.isChild === true;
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

  finishSessionDrag(): void {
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
    // During dragover browsers protect payload reads, so use the source's key.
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

  /** Insert `entry` into the freshest canonical order at the captured drop slot. */
  writeSidebarEntryAt(entry: string, targetEntry?: string, position?: "before" | "after") {
    const next = this.deps
      .reconciledSidebarZone()
      .sidebarEntries.filter((candidate) => candidate !== entry);
    const targetIndex = targetEntry ? next.indexOf(targetEntry) : -1;
    const offset = position === "after" ? 1 : 0;
    next.splice(targetIndex < 0 ? next.length : targetIndex + offset, 0, entry);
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
    // Consume before the self-drop bailout: an unhandled drop would bubble to
    // the zone container and append the entry at the end.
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
    const sessionKey = this.draggingSessionKey ?? readSessionDragData(event.dataTransfer);
    const session = sessionKey ? this.deps.findSidebarMenuSessionByKey(sessionKey) : undefined;
    if (!routeDrag && !session?.isChild) {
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
    const session = sessionKey ? this.deps.findSidebarMenuSessionByKey(sessionKey) : undefined;
    if (session?.isChild) {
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
  ): Promise<void> {
    return this.runOperation(
      (operations, scope) =>
        operations.assignSessionCategory(this.deps, session, category, scope, { unpinOnMove }),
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
    // Browsers protect the payload during dragover; drop reads the transferred key.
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
        void this.assignSessionCategory(session, category ?? null, fromPinned);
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
