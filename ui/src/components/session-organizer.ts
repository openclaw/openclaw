import {
  parseSidebarEntry,
  serializeSidebarEntry,
  type PersistedSidebarRoute,
  type SidebarZoneEntry,
} from "../app-navigation.ts";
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
      return await import("./session-organizer-operations.runtime.ts");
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

  promoteSession(session: SidebarRecentSession): Promise<void> {
    return this.runOperation((operations, scope) =>
      operations.promoteSession(this.deps, session, scope),
    );
  }

  isPersonalSessionPin(key: string): boolean {
    return this.deps.sidebarEntries.includes(serializeSidebarEntry({ type: "session", key }));
  }

  setPersonalSessionPin(key: string, pinned: boolean): void {
    const entry = serializeSidebarEntry({ type: "session", key });
    if (pinned) {
      if (!this.isPersonalSessionPin(key)) {
        this.writeSidebarEntryAt(entry, undefined, undefined);
      }
    } else {
      this.removeSidebarEntry(entry);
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

  startSidebarRouteDrag(event: DragEvent, route: PersistedSidebarRoute) {
    if (!event.dataTransfer) {
      return;
    }
    writeSidebarRouteDragData(event.dataTransfer, route);
    this.draggingSidebarEntry = serializeSidebarEntry({ type: "route", route });
    this.sidebarZoneDragActive = true;
    this.notify();
  }

  startSidebarPluginDrag(event: DragEvent, key: string) {
    if (!event.dataTransfer) {
      return;
    }
    const entry = serializeSidebarEntry({ type: "plugin", key });
    writeSidebarRouteDragData(event.dataTransfer, entry);
    this.draggingSidebarEntry = entry;
    this.sidebarZoneDragActive = true;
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
    const key = this.draggingSessionKey;
    return (
      key !== null &&
      this.draggingSidebarEntry === serializeSidebarEntry({ type: "session", key }) &&
      this.deps.personalPinReturnsToOther(key)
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

  private draggedSidebarNavigation(dataTransfer: DataTransfer | null) {
    const route = readSidebarRouteDragData(dataTransfer);
    const routeEntry = parseSidebarEntry(route ? `route:${route}` : null);
    if (routeEntry?.type === "route") {
      return routeEntry;
    }
    return parseSidebarEntry(route);
  }

  private draggedSidebarEntry(dataTransfer: DataTransfer | null): string | null {
    const navigation = this.draggedSidebarNavigation(dataTransfer);
    if (navigation) {
      return serializeSidebarEntry(
        navigation.type === "session" ? { ...navigation, rail: true } : navigation,
      );
    }
    const sessionKey = readSessionDragData(dataTransfer);
    return sessionKey
      ? serializeSidebarEntry({ type: "session", key: sessionKey, rail: true })
      : null;
  }

  private isSidebarZoneDragCompatible(dataTransfer: DataTransfer | null): boolean {
    const entry = this.draggingSidebarEntry
      ? parseSidebarEntry(this.draggingSidebarEntry)
      : this.draggedSidebarNavigation(dataTransfer);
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
    const target = event.currentTarget as HTMLElement;
    const bounds = target.getBoundingClientRect();
    this.sidebarZoneDropTarget = {
      entry: targetEntry,
      position: event.clientY < bounds.top + bounds.height / 2 ? "before" : "after",
    };
    this.notify();
  }

  handleSidebarZoneDragLeave(event: DragEvent) {
    const current = event.currentTarget as HTMLElement;
    if (event.relatedTarget instanceof Node && current.contains(event.relatedTarget)) {
      return;
    }
    this.sidebarZoneDropTarget = null;
    this.sidebarZoneDragActive = this.isSidebarZoneDragCompatible(null);
    this.notify();
  }

  /** Insert `entry` into the freshest canonical order at the captured drop slot. */
  writeSidebarEntryAt(
    entry: string,
    targetEntry: string | undefined,
    position: "before" | "after" | undefined,
  ) {
    const next = this.deps
      .reconciledSidebarZone()
      .sidebarEntries.filter((candidate) => candidate !== entry);
    const targetIndex = targetEntry ? next.indexOf(targetEntry) : -1;
    const offset = position === "after" ? 1 : 0;
    next.splice(targetIndex < 0 ? next.length : targetIndex + offset, 0, entry);
    this.deps.onUpdateSidebarEntries?.(next);
  }

  handleSidebarZoneDrop(event: DragEvent, targetEntry?: string) {
    const entry = this.draggedSidebarEntry(event.dataTransfer);
    if (!entry) {
      return;
    }
    // Consume before the self-drop bailout: an unhandled drop would bubble to
    // the zone container and append the entry at the end.
    event.preventDefault();
    event.stopPropagation();
    if (targetEntry === entry) {
      this.finishSidebarEntryDrag();
      return;
    }
    const position = this.sidebarZoneDropTarget?.position;
    const parsedEntry = parseSidebarEntry(entry);
    const session =
      parsedEntry?.type === "session"
        ? this.deps.findSidebarMenuSessionByKey(parsedEntry.key)
        : undefined;
    if (session && !session.pinnable) {
      this.finishSidebarEntryDrag();
      return;
    }
    this.writeSidebarEntryAt(entry, targetEntry, position);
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
    const current = event.currentTarget as HTMLElement;
    if (!(event.relatedTarget instanceof Node && current.contains(event.relatedTarget))) {
      this.sessionListRemovalDrop = false;
      this.notify();
    }
  }

  handleSessionListDrop(event: DragEvent) {
    const entry = this.draggedSidebarNavigation(event.dataTransfer);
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
        const target = this.sectionHeaders.get(sectionId) ?? (event.currentTarget as HTMLElement);
        const bounds = target.getBoundingClientRect();
        this.sidebarSectionDropTarget = {
          sectionId,
          position: event.clientY < bounds.top + bounds.height / 2 ? "before" : "after",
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
    const groupsReturn =
      sectionId === "groups" &&
      session &&
      sidebarReturnSection(session, grouping, fromPinned) === "groups";
    const personalReturn =
      fromPinned &&
      (sectionId === "ungrouped" ? this.draggingPinToOther : groupsReturn && !session.category);
    event.stopPropagation();
    if (
      !pinned &&
      !personalReturn &&
      !(
        canWriteGroups &&
        grouping === "category" &&
        (groupsReturn || category || sectionId === "ungrouped")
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
      if (pinned && session.pinnable && targetEntry && targetSessionKey !== key) {
        const target = this.sidebarZoneDropTarget;
        this.writeSidebarEntryAt(
          serializeSidebarEntry({ type: "session", key: session.key }),
          targetEntry,
          target?.entry === targetEntry ? target.position : "before",
        );
      } else if (personalReturn || (pinned && session.pinnable)) {
        this.setPersonalSessionPin(session.key, pinned);
      } else if (!pinned && !session.snapshot) {
        void this.assignSessionCategory(session, category ?? null, fromPinned);
      }
    }
    this.finishSessionDrag();
  }

  sectionDragLeave(event: DragEvent, sectionId: string) {
    const current = event.currentTarget as HTMLElement;
    if (event.relatedTarget instanceof Node && current.contains(event.relatedTarget)) {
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
