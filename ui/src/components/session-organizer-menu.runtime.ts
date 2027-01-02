import { retryControlUiImport } from "../app/stale-chunk-reload.ts";
import { listen } from "../lib/reactive/listener.ts";
import type { SidebarSessionsGrouping } from "../lib/sessions/grouping.ts";
import type { runSessionNavigationAction } from "../lib/sessions/session-menu-navigation.ts";
import {
  storeSidebarSessionStatusFilter,
  storeSidebarSessionsGrouping,
  storeSidebarSessionsShowCron,
  storeSidebarSessionsShowPreview,
  storeSidebarSessionsShowSystem,
  type SidebarRecentSession,
  type SidebarSessionMutationScope,
  type SidebarSessionStatusFilter,
} from "./app-sidebar-session-types.ts";
import type { SessionMenuAction } from "./session-menu-solid.tsx";
import type { SessionOrganizer } from "./session-organizer.ts";

type SidebarSessionAction = Exclude<
  SessionMenuAction,
  {
    kind: Parameters<typeof runSessionNavigationAction>[0] | "open-in" | "move-session" | "plugin";
  }
>;

const pendingNestedSessions = new WeakMap<
  SessionOrganizer,
  WeakMap<SidebarSessionMutationScope["client"], Set<string>>
>();

export function isCreatingNestedSession(
  organizer: SessionOrganizer,
  client: SidebarSessionMutationScope["client"] | null | undefined,
  key: string,
): boolean {
  return Boolean(client && pendingNestedSessions.get(organizer)?.get(client)?.has(key));
}

export function createNestedSession(
  organizer: SessionOrganizer,
  session: SidebarRecentSession,
): Promise<void> {
  let pendingByClient = pendingNestedSessions.get(organizer);
  if (!pendingByClient) {
    pendingByClient = new WeakMap();
    pendingNestedSessions.set(organizer, pendingByClient);
  }
  const clients = pendingByClient;
  return organizer.runOperation(async (operations, scope) => {
    let pending = clients.get(scope.client);
    if (!pending) {
      pending = new Set();
      clients.set(scope.client, pending);
    }
    if (pending.has(session.key)) {
      return;
    }
    pending.add(session.key);
    organizer.notify();
    try {
      await operations.createChildSession(organizer.deps, session, scope, { fork: false });
    } finally {
      pending.delete(session.key);
      organizer.notify();
    }
  });
}

function canPreviewSidebarPromotion(
  organizer: SessionOrganizer,
  session: SidebarRecentSession,
): boolean {
  const grouping = organizer.deps.effectiveSessionsGrouping();
  if (
    organizer.deps.sidebarSnapshot ||
    (grouping !== "category" && grouping !== "none") ||
    !session.isChild ||
    !session.sessionId ||
    session.archived ||
    session.sidebarRoot ||
    organizer.isPersonalSessionPin(session.key) ||
    !organizer.deps.isUngroupedPromotion(session)
  ) {
    return false;
  }
  const matches = (row: Pick<SidebarRecentSession, "key" | "sessionId">) =>
    row.key === session.key && row.sessionId === session.sessionId;
  if (!organizer.deps.selectedAgentSessionResult()?.sessions.some(matches)) {
    return false;
  }
  const rows = organizer.deps.selectedAgentSessionRows(organizer.deps.getSessionNavigationState());
  const destination = organizer.deps
    .zonedVisibleSections(rows)
    .sections.find((section) => section.id === "ungrouped");
  return Boolean(
    destination &&
    destination.visibleRowCount > 0 &&
    destination.totalRowCount < destination.visibleLimit &&
    organizer.deps.sessionProjection
      .visibleTree(destination.rows, organizer.deps)
      .some((row) => row.isChild && matches(row)),
  );
}

async function runMenuFocusHandoff<T>(
  organizer: SessionOrganizer,
  session: SidebarRecentSession,
  scope: SidebarSessionMutationScope,
  trigger: HTMLElement,
  options: {
    followMounted: boolean;
    matches: (row: SidebarRecentSession) => boolean;
    run: (onRefused: () => void) => Promise<T>;
  },
): Promise<T> {
  const doc = trigger.ownerDocument;
  const lifetime = new AbortController();
  let restoring = false;
  const cancel = (event?: Event) => {
    if (restoring) {
      return;
    }
    if (
      options.followMounted &&
      event?.type === "focusin" &&
      (event.target === trigger ||
        event.target === destination ||
        (event.target instanceof Element && event.target.closest('[role="menu"]') !== null))
    ) {
      return;
    }
    lifetime.abort();
  };
  for (const event of ["pointerdown", "keydown", "focusin"]) {
    listen(doc, event, cancel, { capture: true, signal: lifetime.signal });
  }
  const control = trigger.matches("[data-sidebar-session-menu]") ? "menu" : "link";
  let destination: HTMLElement | undefined;
  let replacement: HTMLElement | undefined;
  let refused = false;
  let focusedDestination = false;
  let restoredAfterRefusal = false;
  const focusControl = (target: HTMLElement | undefined) => {
    const activeOk =
      doc.activeElement === doc.body || (refused && doc.activeElement === destination);
    if (
      !target?.isConnected ||
      lifetime.signal.aborted ||
      trigger.isConnected ||
      !activeOk ||
      !organizer.deps.sessionData.isSessionMutationScopeCurrent(scope)
    ) {
      return false;
    }
    restoring = true;
    try {
      target.focus({ preventScroll: true });
    } finally {
      restoring = false;
    }
    return doc.activeElement === target;
  };
  const applyFocus = () => {
    if (refused) {
      if (!restoredAfterRefusal && focusControl(replacement)) {
        restoredAfterRefusal = true;
      }
    } else if (options.followMounted && !focusedDestination && focusControl(destination)) {
      focusedDestination = true;
    }
  };
  const mounted: NonNullable<SessionOrganizer["restorePromotionFocus"]> = (row, controls) => {
    if (row.key !== session.key || row.sessionId !== session.sessionId) {
      return;
    }
    const candidate = controls[control];
    if (candidate === trigger || !options.matches(row)) {
      return;
    }
    if (
      options.followMounted &&
      !refused &&
      (organizer.deps.pinnedMovePreview(row) || !organizer.isPersonalSessionPin(session.key))
    ) {
      destination = candidate;
      applyFocus();
      if (!focusedDestination && !lifetime.signal.aborted) {
        doc.defaultView?.requestAnimationFrame(applyFocus);
      }
      return;
    }
    replacement = candidate;
    applyFocus();
  };
  organizer.restorePromotionFocus = mounted;
  try {
    const result = await options.run(() => {
      refused = true;
      applyFocus();
    });
    const needsFrame = () =>
      refused ? !restoredAfterRefusal : options.followMounted && !focusedDestination;
    for (
      let frame = 0;
      frame < 2 && needsFrame() && !lifetime.signal.aborted && doc.defaultView;
      frame++
    ) {
      await new Promise<void>((resolve) => {
        doc.defaultView?.requestAnimationFrame(() => {
          applyFocus();
          resolve();
        });
      });
    }
    return result;
  } finally {
    lifetime.abort();
    if (organizer.restorePromotionFocus === mounted) {
      delete organizer.restorePromotionFocus;
    }
  }
}

async function promoteFromMenu(
  organizer: SessionOrganizer,
  session: SidebarRecentSession,
  scope: SidebarSessionMutationScope,
  promote: typeof import("./session-organizer-archive.runtime.ts").promoteSession,
  trigger?: HTMLElement | null,
) {
  const preview = canPreviewSidebarPromotion(organizer, session);
  const doc = trigger?.ownerDocument;
  if (!preview || !trigger || !doc || doc.activeElement !== trigger) {
    return promote(organizer.deps, session, scope, preview);
  }
  return runMenuFocusHandoff(organizer, session, scope, trigger, {
    followMounted: false,
    matches: (row) => Boolean(row.isChild),
    run: (onRefused) => promote(organizer.deps, session, scope, true, onRefused),
  });
}

async function moveToGroupFromMenu(
  organizer: SessionOrganizer,
  session: SidebarRecentSession,
  category: string | null,
  scope: SidebarSessionMutationScope,
  assignCategory: typeof import("./session-organizer-operations.runtime.ts").assignSessionCategory,
  trigger?: HTMLElement | null,
) {
  const unpin = category !== null && organizer.isPersonalSessionPin(session.key);
  if (!unpin || !trigger?.ownerDocument || !session.sessionId) {
    return assignCategory(organizer.deps, session, category, scope, { unpinOnMove: unpin });
  }
  return runMenuFocusHandoff(organizer, session, scope, trigger, {
    followMounted: true,
    matches: () => true,
    run: (onRefused) =>
      assignCategory(organizer.deps, session, category, scope, { unpinOnMove: unpin, onRefused }),
  });
}

export async function runSessionAction(
  organizer: SessionOrganizer,
  session: SidebarRecentSession,
  action: SidebarSessionAction,
  trigger?: HTMLElement | null,
): Promise<unknown> {
  switch (action.kind) {
    case "rename":
      return organizer.runOperation(
        (operations, scope) => operations.renameSession(organizer.deps, session, scope),
        true,
      );
    case "toggle-pin":
      return organizer.setPersonalSessionPin(session.key);
    case "toggle-unread":
      return session.subagentSummary?.unreadHiddenRuns?.length
        ? runBatchSessionAction(organizer, action, [session], true)
        : organizer.patchSession(session, { unread: !session.unread }, { sessionScope: true });
    case "set-color":
      return organizer.patchSession(session, { color: action.color }, { sessionScope: true });
    case "set-icon":
      return organizer.patchSession(session, { icon: action.icon }, { sessionScope: true });
    case "set-communication":
      return organizer.patchSession(session, { communication: action.communication });
    case "reset-appearance":
      return organizer.patchSession(session, { icon: null, color: null }, { sessionScope: true });
    case "toggle-involving-me": {
      const hidden = !session.hiddenFromInvolvingMe;
      return organizer.runOperation((operations, scope) =>
        operations.setSessionInvolvement(organizer.deps, session, hidden, scope),
      );
    }
    case "move-to-top-level":
      return organizer.runOperation((operations, scope) =>
        promoteFromMenu(organizer, session, scope, operations.promoteSession, trigger),
      );
    case "hand-over":
      return organizer.patchSession(
        session,
        { sidebarParentKey: action.parentKey, reportsToParent: true },
        { sessionScope: true },
      );
    case "move-to-group":
      return organizer.runOperation(
        (operations, scope) =>
          moveToGroupFromMenu(
            organizer,
            session,
            action.category,
            scope,
            operations.assignSessionCategory,
            trigger,
          ),
        true,
      );
    case "new-group":
      return createSessionGroup(organizer, [session]);
    case "wake":
      return organizer.patchSession(session, { snoozedUntil: null }, { sessionScope: true });
    case "toggle-archived":
      return session.archived
        ? organizer.patchSession(session, { archived: false }, { sessionScope: true })
        : organizer.archiveSessionWithUndo(session);
    default:
      return organizer.runOperation((operations, scope) => {
        switch (action.kind) {
          case "assign-owner":
            return operations.assignSessionOwner(organizer.deps, session, action.owner, scope);
          case "fork":
            return operations.createChildSession(organizer.deps, session, scope, { fork: true });
          case "snooze":
            return operations.snoozeSessionWithUndo(organizer.deps, session, action, scope);
          case "stop-cloud-worker":
            return operations.stopCloudWorker(organizer.deps, session, scope);
          case "delete":
            return operations.deleteSession(organizer.deps, session, scope, { offerSkip: true });
          default:
            return action satisfies never;
        }
      }, action.kind === "delete");
  }
}

export async function runBatchSessionAction(
  organizer: SessionOrganizer,
  action: SessionMenuAction,
  rows: SidebarRecentSession[],
  allUnread: boolean,
): Promise<void> {
  if (action.kind === "new-group") {
    await createSessionGroup(organizer, rows);
    return;
  }
  await organizer.runOperation(
    (operations, scope) =>
      operations.runBatchSessionAction(organizer.deps, action, rows, allUnread, scope),
    action.kind === "toggle-archived" || action.kind === "delete",
  );
}

async function runDialog(
  organizer: SessionOrganizer,
  scope: SidebarSessionMutationScope,
  run: () => Promise<void>,
) {
  try {
    await run();
  } catch (error) {
    organizer.deps.sessionData.publishSessionMutationError(scope, error);
  }
}

export async function createSessionGroup(
  organizer: SessionOrganizer,
  sessions: readonly SidebarRecentSession[] = [],
): Promise<void> {
  const scope = organizer.deps.sessionData.beginSessionMutation();
  if (!scope) {
    return;
  }
  const signal = organizer.deps.sessionData.sessionDraftSignal;
  await runDialog(organizer, scope, async () => {
    const { createSessionGroupDialog } = await retryControlUiImport(
      () => import("./session-organizer-group-dialogs.runtime.ts"),
    );
    await createSessionGroupDialog(organizer.deps, scope, signal, sessions, organizer.notify);
  });
}

export async function renameSessionGroupFromMenu(
  organizer: SessionOrganizer,
  group: string,
): Promise<void> {
  const scope = organizer.deps.sessionData.beginSessionMutation();
  if (!scope) {
    return;
  }
  const signal = organizer.deps.sessionData.sessionDraftSignal;
  await runDialog(organizer, scope, async () => {
    const { renameSessionGroupDialog } = await retryControlUiImport(
      () => import("./session-organizer-group-dialogs.runtime.ts"),
    );
    await renameSessionGroupDialog(organizer.deps, scope, signal, group, (next) => {
      const from = `category:${group}`;
      if (organizer.collapsedSessionSections.has(from)) {
        const collapsed = new Set(organizer.collapsedSessionSections);
        collapsed.delete(from);
        collapsed.add(`category:${next}`);
        organizer.saveCollapsedSessionSections(collapsed);
      }
      organizer.notify();
    });
  });
}

export function archiveSessionGroupFromMenu(
  organizer: SessionOrganizer,
  group: string,
): Promise<void> {
  return organizer.runOperation((operations, scope) =>
    operations.archiveSessionGroupWithUndo(organizer.deps, group, scope),
  );
}

export function deleteSessionGroupFromMenu(
  organizer: SessionOrganizer,
  group: string,
): Promise<void> {
  return organizer.runOperation(async (operations, scope) => {
    if (!(await operations.deleteSessionGroup(organizer.deps, group, scope))) {
      return;
    }
    const collapsed = new Set(organizer.collapsedSessionSections);
    collapsed.delete(`category:${group}`);
    organizer.saveCollapsedSessionSections(collapsed);
  });
}

export async function editSessionGroupDefaults(
  organizer: SessionOrganizer,
  group: string,
): Promise<void> {
  const scope = organizer.deps.sessionData.beginSessionMutation();
  if (!scope) {
    return;
  }
  await runDialog(organizer, scope, async () => {
    const { editSessionGroupDefaultsDialog } = await retryControlUiImport(
      () => import("./session-organizer-group-dialogs.runtime.ts"),
    );
    await editSessionGroupDefaultsDialog(organizer.deps, scope, group);
  });
}

export function setSessionsGrouping(
  organizer: SessionOrganizer,
  grouping: SidebarSessionsGrouping,
) {
  if (organizer.deps.sessionsGrouping !== grouping) {
    organizer.deps.releaseSidebarSnapshot();
  }
  organizer.deps.sessionsGrouping = grouping;
  storeSidebarSessionsGrouping(grouping);
  organizer.notify();
}

export function setSessionsShowCron(organizer: SessionOrganizer, show: boolean) {
  organizer.deps.sessionsShowCron = show;
  storeSidebarSessionsShowCron(show);
  organizer.notify();
}

export function setSessionsShowPreview(organizer: SessionOrganizer, show: boolean) {
  organizer.deps.sessionsShowPreview = show;
  storeSidebarSessionsShowPreview(show);
  organizer.notify();
}

export function setSessionsShowSystem(organizer: SessionOrganizer, show: boolean) {
  organizer.deps.sessionsShowSystem = show;
  storeSidebarSessionsShowSystem(show);
  organizer.notify();
}

export function setSessionsStatusFilter(
  organizer: SessionOrganizer,
  statusFilter: SidebarSessionStatusFilter,
) {
  if (statusFilter === organizer.deps.sessionsStatusFilter) {
    return;
  }
  organizer.deps.sessionsStatusFilter = statusFilter;
  organizer.deps.clearSessionSelection();
  organizer.deps.sessionData.resetSessionList();
  storeSidebarSessionStatusFilter(statusFilter);
  void organizer.deps.sessionData.refreshSidebarSessions();
  organizer.notify();
}
