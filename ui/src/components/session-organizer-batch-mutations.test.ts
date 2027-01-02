/* @vitest-environment jsdom */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionsPatchMutation } from "../../../packages/gateway-protocol/src/schema/sessions-patch.js";
import { createDeferred } from "../../../test/helpers/promise.js";
import { GatewayRequestError } from "../api/gateway-connect-errors.ts";
import { loadSettings, patchSettings } from "../app/settings.ts";
import { t } from "../i18n/index.ts";
import {
  customSnoozeStorageKey,
  readCustomSnooze,
  rememberCustomSnooze,
} from "../lib/sessions/custom-snooze.ts";
import type { SessionDeleteOutcome } from "../lib/sessions/session-capability.ts";
import { showToast } from "../lib/toast.ts";
import {
  answerConfirmDialog,
  createModalDialogTestFixture,
  installDialogPolyfill,
  waitForConfirmDialogActions,
} from "../test-helpers/modal-dialog.ts";
import { createStorageMock } from "../test-helpers/storage.ts";
import type { SidebarRecentSession } from "./app-sidebar-session-types.ts";
import { markableHiddenRuns, sessionMenuReasons } from "./session-menu-access.ts";
import type { SessionMenuAction } from "./session-menu-solid.tsx";
import {
  createHarness as createBaseHarness,
  endArchiveUndoWindow,
  sessionRow,
  sessionTarget,
} from "./session-organizer-batch-mutations.test-support.ts";
import { patchSessionRows } from "./session-organizer-batch-mutations.ts";
import {
  archiveSessionWithUndo,
  assignSessionCategory,
  createSessionGroup,
  deleteSession,
  deleteSessionGroup,
  deleteSessionsBatch,
  patchSession,
  runBatchSessionAction,
  stopCloudWorker,
  snoozeSessionWithUndo,
} from "./session-organizer-operations.runtime.ts";

vi.mock("../lib/toast.ts", () => ({ showToast: vi.fn() }));

function filingTarget(row: SidebarRecentSession) {
  return {
    ...sessionTarget(row),
    expectedSidebarRoot: row.sidebarRoot === true,
    expectedSidebarParentKey: row.sidebarParentKey ?? null,
    expectedArchived: false,
    expectedCategory: row.category ?? null,
  };
}

describe("patchSessionRows", () => {
  it.each(["connected", "reconnecting"] as const)(
    "preserves tree guards with queued work while %s",
    async (phase) => {
      const h = createHarness({ phase });
      h.scope.gateway.snapshot.deferredIntentCount = 1;
      const row = {
        ...sessionRow(1),
        archiveGuard: { expectedArchived: false },
      };
      const result = await patchSessionRows(h.host, [row], { archived: true }, h.scope, {
        sessionScope: true,
      });
      expect(h.patch).not.toHaveBeenCalled();
      if (phase === "connected") {
        expect(result).toEqual([row]);
        expect(h.request.mock.calls[0]?.[1]).toMatchObject({
          targets: [{ ...sessionTarget(row), expectedArchived: false }],
        });
      } else {
        expect(result).toBeNull();
        expect(h.request).not.toHaveBeenCalled();
        expect(h.publishSessionMutationError).toHaveBeenCalled();
      }
    },
  );
  it("queues offline bulk archive as one mutation per selected row", async () => {
    const h = createHarness({ phase: "reconnecting" });
    h.scope.allowDeferred = true;
    h.scope.sessions.patch = vi.fn(async () => ({ queued: true as const }));
    const rows = [sessionRow(0), sessionRow(1)];
    await expect(
      patchSessionRows(h.host, rows, { archived: true }, h.scope, { sessionScope: true }),
    ).resolves.toEqual(rows);
    expect(h.scope.sessions.patch).toHaveBeenCalledTimes(2);
    expect(h.request).not.toHaveBeenCalled();
    expect(h.publishSessionMutationError).not.toHaveBeenCalled();
  });
  it.each([true, false])(
    "retires only a confirmed archive's personal pin (accepted: %s)",
    async (accepted) => {
      const h = createHarness();
      const row = makeRow(1, { pinned: false });
      const pin = "session:" + row.key;
      const retained = ["session:agent:main:other", "session-rail:" + row.key, "route:usage"];
      let entries = [pin, ...retained];
      h.host.pruneSidebarSessionEntry = (key) => {
        entries = entries.filter((entry) => entry !== "session:" + key);
      };
      if (!accepted) {
        h.patch.mockRejectedValueOnce(new Error("archive rejected"));
      }
      const result = await patchSession(h.host, row, { archived: true }, h.scope);
      expect(result).toBe(accepted ? "completed" : "failed");
      expect(entries).toEqual(accepted ? retained : [pin, ...retained]);
    },
  );

  it.each(["move", "create"])(
    "preserves mixed group placement and target order for %s",
    async (action) => {
      const h = createHarness();
      const rows = [
        makeRow(0, { pinnable: false, isChild: false, hasSidebarParent: false }),
        makeRow(1, { pinnable: false, isChild: true, sidebarParentKey: "agent:main:previous" }),
        makeRow(4, { pinnable: false, isChild: true, sidebarParentKey: "agent:main:other" }),
        makeRow(6, { category: "Planning", isChild: true }),
        makeRow(2, { key: "agent:main:subagent:hidden", pinnable: false, isChild: false }),
        makeRow(3, { pinnable: true, sidebarRoot: true, isChild: false }),
        makeRow(5, { category: "Planning", isChild: true, sidebarParentKey: "agent:main:parent" }),
      ];
      if (action === "create") {
        h.host.knownSessionGroups = () => ["Projects"];
        await expect(createSessionGroup(h.host, "Projects", rows, h.scope)).resolves.toBe(
          "completed",
        );
      } else {
        await h.action({ kind: "move-to-group", category: "Projects" }, rows, false);
      }
      expect(h.request.mock.calls.map(([, params]) => params)).toEqual([
        { targets: [sessionTarget(rows[0]!)], patch: { category: "Projects" } },
        {
          targets: rows.slice(1, 4).map(filingTarget),
          patch: { category: "Projects", sidebarRoot: true },
        },
        { targets: rows.slice(4).map(sessionTarget), patch: { category: "Projects" } },
      ]);
      expect(h.publishSessionMutationError).not.toHaveBeenCalled();
    },
  );

  it.each([null, "Projects"])(
    "keeps the saved thread when a grouped chat changes to %s",
    async (category) => {
      const h = createHarness();
      h.host.knownSessionGroups = () => ["Projects"];
      const row = makeRow(1, {
        category: "Planning",
        isChild: true,
        sidebarParentKey: "agent:main:parent",
      });
      await expect(assignSessionCategory(h.host, row, category, h.scope)).resolves.toBe(
        "completed",
      );
      expect(h.patch).toHaveBeenCalledExactlyOnceWith(row.key, { category }, expect.anything());
    },
  );

  it("unpins selected sessions already in the group or confirmed moved, but not rejected rows", async () => {
    const placed = makeRow(0, { category: "Planning" });
    const moved = sessionRow(1);
    const rejected = sessionRow(2);
    const h = createHarness({ failedKeys: [rejected.key] });
    await h.action(
      { kind: "move-to-group", category: "Planning" },
      [placed, moved, rejected],
      false,
    );
    expect(h.pruneSidebarSessionEntry.mock.calls).toEqual([[placed.key], [moved.key]]);
    expect(h.request.mock.calls.map(([, params]) => params)).toEqual([
      { targets: [sessionTarget(moved), sessionTarget(rejected)], patch: { category: "Planning" } },
    ]);
  });

  it("rejects a hidden worker as a tree root before reading or changing descendants", async () => {
    const h = createHarness();
    const root = {
      ...sessionRow(0),
      key: "agent:main:subagent:hidden",
      hasArchiveDescendants: true,
    };
    h.scope.sessions.describe = vi.fn(async () => ({
      session: {
        key: root.key,
        sessionId: root.sessionId,
        kind: "direct" as const,
        updatedAt: null,
      },
    }));
    await archiveSessionWithUndo(h.host, root, h.scope);
    expect(h.request).not.toHaveBeenCalled();
    expectError(h, expect.objectContaining({ message: t("sessionsView.archiveTreeRootRequired") }));
  });

  it("binds Mark as read to the current session identity", async () => {
    const row = sessionRow(0);
    const h = createHarness();

    await expect(patchSession(h.host, row, { unread: false }, h.scope)).resolves.toBe("completed");

    expectPatch(h, row, { unread: false });
  });

  it.each(["operator.write", "operator.sessions.write", "operator.admin"])(
    "acknowledges hidden runs conditionally with %s",
    async (scope) => {
      const run = makeRow(1, { key: "agent:main:subagent:done", isChild: true });
      const parent = withHiddenRun(run, { unread: false });
      const h = createHarness({ scopes: [scope] });
      expect(menuReason(h, [parent], "toggle-unread")).toBeUndefined();

      await h.action({ kind: "toggle-unread" }, [parent], true);
      await h.action({ kind: "toggle-unread" }, [parent], false);

      expect(h.request.mock.calls.map(([, params]) => params)).toEqual([
        { targets: [sessionTarget(parent)], patch: { unread: false } },
        { targets: [sessionTarget(parent)], patch: { unread: true } },
      ]);
      expect(h.acknowledgeHiddenRuns).toHaveBeenCalledExactlyOnceWith([run], {
        agentId: "main",
        publishErrors: true,
      });
      expect(h.patch).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["foreign selection", true, "operator.sessions.write", "member"],
    ["read-only scope", true, "operator.sessions.read", "owner"],
    ["unavailable method", false, "operator.sessions.write", "owner"],
  ] as const)("denies unread changes for %s", async (_name, advertised, scope, sharingRole) => {
    const h = createHarness({
      methods: advertised ? ["sessions.patch", "sessions.patchMany"] : [],
      scopes: [scope],
    });
    const rows = [sessionRow(0), makeRow(1, { sharingRole })];
    expect(menuReason(h, rows, "toggle-unread")).toBeDefined();
    await h.action({ kind: "toggle-unread" }, rows, false);
    expectNoCalls(h.request, h.patch);
    expect(h.publishSessionMutationError).toHaveBeenCalledOnce();
  });

  it("marks your side chats read with their main chat and leaves other people's alone", async () => {
    const mine = makeRow(1, { isSideChat: true, unread: true });
    const theirs = makeRow(2, {
      isSideChat: true,
      unread: true,
      sharingRole: "member" as const,
    });
    const withMine = withHiddenRun(mine);
    const parent = {
      ...withMine,
      subagentSummary: { ...withMine.subagentSummary!, unreadHiddenRuns: [mine, theirs] },
    };
    const h = createHarness({ scopes: ["operator.sessions.write"] });
    expect(markableHiddenRuns(h.scope.gateway.snapshot, parent)).toEqual([mine]);
    await h.action({ kind: "toggle-unread" }, [parent], true);
    expect(h.request.mock.calls.map(([, params]) => params)).toEqual([
      { targets: [sessionTarget(parent)], patch: { unread: false } },
      { targets: [sessionTarget(mine)], patch: { unread: false } },
    ]);
    expect(h.acknowledgeHiddenRuns).toHaveBeenCalledWith([], expect.anything());
    expect(h.publishSessionMutationError).not.toHaveBeenCalled();
  });

  it("leaves foreign hidden runs unread when an owner marks the parent read", async () => {
    const run = makeRow(1, { key: "agent:main:subagent:foreign", sharingRole: "member" as const });
    const parent = withHiddenRun(run);
    const h = createHarness({ scopes: ["operator.sessions.write"] });
    await h.action({ kind: "toggle-unread" }, [parent], true);
    expect(h.request).toHaveBeenCalledOnce();
    expect(h.acknowledgeHiddenRuns).toHaveBeenCalledWith([run], {
      agentId: "main",
      publishErrors: true,
    });
    expectNoCalls(h.patch, h.publishSessionMutationError);
  });

  it("preflights every lifecycle identity before dispatching the first chunk", async () => {
    const h = createHarness();
    const rows = batchRows(101);
    rows[100] = { ...rows[100]!, sessionId: undefined };

    await expect(h.patchRows(rows, { archived: false })).resolves.toBeNull();

    expect(h.request).not.toHaveBeenCalled();
    expectError(h, "This action needs a saved session.");
  });

  it("dispatches 101 rows as ordered protocol-sized chunks and refreshes once", async () => {
    const rows = batchRows(101);
    const h = createHarness();

    const archived = await h.patchRows(rows, { archived: true, unread: false });

    expect(h.request.mock.calls).toEqual(
      [rows.slice(0, 100), rows.slice(100)].map((chunk) => [
        "sessions.patchMany",
        { targets: chunk.map(sessionTarget), patch: { archived: true, unread: false } },
        { timeoutMs: 10 * 60_000 },
      ]),
    );
    expect(archived).toEqual(rows);
    expect(h.pruneSidebarSessionEntry.mock.calls.map(([key]) => key)).toEqual(
      rows.map((row) => row.key),
    );
    expect(h.reconcileMutation).toHaveBeenCalledOnce();
  });

  it.each([
    { current: false, staleAfterRequest: undefined, count: 1, requests: 0 },
    { current: true, staleAfterRequest: 1, count: 101, requests: 1 },
  ])("stops stale scopes after $requests dispatched chunks", async (scenario) => {
    const h = createHarness(scenario);
    const rows = batchRows(scenario.count);
    await expect(h.patchRows(rows, { archived: true })).resolves.toBeNull();
    expect(h.request).toHaveBeenCalledTimes(scenario.requests);
    expect(h.reconcileMutation).not.toHaveBeenCalled();
  });

  it("keeps ordered partial outcomes and prunes only successful archived rows", async () => {
    const archiveGuard = {
      expectedSidebarRoot: false,
      expectedCategory: null,
      expectedArchived: false,
    };
    const rows = batchRows(3).map((row) => Object.assign(row, { archiveGuard }));
    const h = createHarness({ failedKeys: [rows[0]!.key, rows[2]!.key] });

    await expect(h.patchRows(rows, { archived: true })).resolves.toEqual([rows[1]]);

    expect(h.request).toHaveBeenCalledWith(
      "sessions.patchMany",
      expect.objectContaining({
        targets: rows.map((row) => ({ ...sessionTarget(row), ...archiveGuard })),
        patch: { archived: true },
      }),
      expect.anything(),
    );
    expect(h.pruneSidebarSessionEntry).toHaveBeenCalledExactlyOnceWith(rows[1]!.key);
    expectError(
      h,
      `${rows[0]!.label}: failed ${rows[0]!.key}; ${rows[2]!.label}: failed ${rows[2]!.key}`,
    );
    expect(h.reconcileMutation).toHaveBeenCalledOnce();
  });

  it.each([
    ["rejected archive", 1, "invalid archive request"],
    ["later chunk rejection", 2, "unknown method: sessions.patchMany"],
  ] as const)("reports %s and retains completed chunks", async (_name, at, message) => {
    const rejection = new GatewayRequestError({ code: "INVALID_REQUEST", message });
    const h = createHarness({ requestFailure: { at, error: rejection } });
    const rows = batchRows(at === 1 ? 1 : 101);
    const result = await h.patchRows(rows, { archived: true });
    if (at === 1) {
      expect(result).toBeNull();
      expect(h.reconcileMutation).not.toHaveBeenCalled();
    } else {
      expect(result).toEqual(rows.slice(0, 100));
      expect(h.reconcileMutation).toHaveBeenCalledOnce();
    }
    expect(h.request).toHaveBeenCalledTimes(at);
    expectError(h, at === 1 ? rejection : message);
  });

  it.each<[string, Parameters<typeof createHarness>[0], SessionsPatchMutation, string | null]>([
    [
      "disconnected",
      { phase: "stopped" },
      { category: "Projects" },
      "Connect to the Gateway to change sessions.",
    ],
    ["method metadata unavailable", { methods: null }, { archived: true }, null],
    [
      "operator.write missing",
      { scopes: ["operator.read"] },
      { archived: true },
      "You don’t have permission to do this.",
    ],
  ])("sends no mutation when %s", async (_name, options, patch, error) => {
    const h = createHarness(options);
    await expect(h.patchRows([sessionRow(0)], patch)).resolves.toBeNull();
    expectNoCalls(h.request, h.reconcileMutation);
    expect(h.publishSessionMutationError).toHaveBeenCalledOnce();
    if (error !== null) {
      expectError(h, error);
    }
  });

  it.each([
    { scope: "operator.sessions.write", archived: true },
    { scope: "operator.sessions.write", archived: false },
    { scope: "operator.write", archived: true },
    { scope: "operator.write", archived: false },
  ])("keeps archive=$archived owner-only with $scope", async ({ scope, archived }) => {
    const h = createHarness({
      scopes: ["operator.read", scope, "operator.questions", "operator.approvals", "operator.talk"],
    });
    const own = makeRow(0, { archived: !archived, sharingRole: "owner" as const });
    const member = makeRow(1, { archived: !archived, sharingRole: "member" as const });
    expect(menuReason(h, [own, member], "toggle-archived")).toBe(
      "Only the session creator or an admin can make this change.",
    );
    await expect(
      h.patchRows([own, member], { archived }, { sessionScope: true }),
    ).resolves.toBeNull();
    expectNoCalls(h.request, h.reconcileMutation);
    expectError(h, "Only the session creator or an admin can make this change.");

    await expect(h.patchRows([own], { archived }, { sessionScope: true })).resolves.toEqual([own]);
    expect(h.request).toHaveBeenCalledOnce();
    expect(h.request.mock.calls[0]?.[1]).toMatchObject({
      targets: [{ key: own.key }],
      patch: { archived },
    });
  });
});

function expectNoCalls(...spies: unknown[]) {
  for (const spy of spies) {
    expect(spy).not.toHaveBeenCalled();
  }
}
function expectError(h: OperationsHarness, error: unknown) {
  expect(h.publishSessionMutationError).toHaveBeenCalledWith(h.scope, error);
}
function expectPatch(
  h: OperationsHarness,
  row: SidebarRecentSession,
  patch: SessionsPatchMutation,
) {
  expect(h.patch).toHaveBeenLastCalledWith(row.key, patch, {
    agentId: "main",
    expectedSessionId: row.sessionId,
  });
}
function expectArchive(h: OperationsHarness, rows: SidebarRecentSession[], archived: boolean) {
  expect(h.request.mock.calls.map(([method, params]) => [method, params])).toEqual([
    ["sessions.patchMany", { targets: rows.map(sessionTarget), patch: { archived } }],
  ]);
}
function batchRows(count: number) {
  return Array.from({ length: count }, (_, index) => sessionRow(index));
}
async function answer(decision: "confirm" | "cancel" = "confirm") {
  answerConfirmDialog(await waitForConfirmDialogActions(), decision);
}
function preservedWorktree(
  reason: NonNullable<SessionDeleteOutcome["worktreePreserved"]>["reason"],
  id = "wt-1",
  branch = "feature",
  path = "/tmp/worktree",
) {
  return { id, branch, path, reason };
}
type OperationsHarness = ReturnType<typeof createHarness>;
function makeRow(index: number, overrides: Partial<SidebarRecentSession>) {
  return { ...sessionRow(index), ...overrides };
}
function menuReason(
  h: OperationsHarness,
  rows: SidebarRecentSession[],
  action: keyof ReturnType<typeof sessionMenuReasons>,
) {
  return sessionMenuReasons({
    snapshot: h.scope.gateway.snapshot,
    session: rows[0]!,
    batchRows: rows,
  })[action];
}
function withHiddenRun(
  run: SidebarRecentSession,
  extra: Partial<SidebarRecentSession> = {},
): SidebarRecentSession {
  return makeRow(0, {
    ...extra,
    subagentSummary: {
      attention: { kind: "none" },
      runningChildCount: 0,
      unreadHiddenRuns: [run],
    },
  });
}
function createHarness(config?: Parameters<typeof createBaseHarness>[0]) {
  const h = createBaseHarness(config);
  return {
    ...h,
    action: (action: SessionMenuAction, rows: SidebarRecentSession[], unread = false) =>
      runBatchSessionAction(h.host, action, rows, unread, h.scope),
    patchRows: (
      rows: SidebarRecentSession[],
      patch: SessionsPatchMutation,
      options?: Parameters<typeof patchSessionRows>[4],
    ) => patchSessionRows(h.host, rows, patch, h.scope, options),
    snooze: (row: SidebarRecentSession, options: Parameters<typeof snoozeSessionWithUndo>[2]) =>
      snoozeSessionWithUndo(h.host, row, options, h.scope),
    remove: (row = sessionRow(0), options?: Parameters<typeof deleteSession>[3]) =>
      deleteSession(h.host, row, h.scope, options),
  };
}

function worktreeHarness(reason: NonNullable<SessionDeleteOutcome["worktreePreserved"]>["reason"]) {
  const h = createHarness({
    ...destructiveHarness,
    methods: [...destructiveHarness.methods, "worktrees.remove"],
  });
  h.deleteOne.mockResolvedValueOnce({
    deleted: true,
    worktreePreserved: preservedWorktree(reason),
  } as never);
  return h;
}
const destructiveHarness = {
  methods: ["sessions.delete", "sessions.reclaim", "sessions.groups.delete"],
  scopes: ["operator.write", "operator.admin"],
};

function cloudWorkerRow(hasActiveRun: boolean): SidebarRecentSession {
  return makeRow(0, {
    hasActiveRun,
    cloudWorkerStopAction: {
      method: "sessions.reclaim",
      requiredScope: "operator.write",
      blocksActiveRun: true,
      copyKey: "sessionsView.stopCloudWorker",
    },
  });
}

const destructiveOperations = [
  {
    name: "batch delete",
    run: (h: OperationsHarness) =>
      deleteSessionsBatch(h.host, [sessionRow(0), sessionRow(1)], h.scope),
    mutation: (h: OperationsHarness) => h.deleteMany,
    staleMessage: t("sessionsView.deleteSessionsStale", { count: "2" }),
  },
  {
    name: "session delete",
    run: (h: OperationsHarness) => h.remove(),
    mutation: (h: OperationsHarness) => h.deleteOne,
    staleMessage: t("sessionsView.deleteSessionStale", { session: sessionRow(0).label }),
  },
  {
    name: "cloud worker stop",
    run: (h: OperationsHarness) => stopCloudWorker(h.host, cloudWorkerRow(false), h.scope),
    mutation: (h: OperationsHarness) => h.request,
    staleMessage: t("sessionsView.stopCloudWorkerStale", { session: cloudWorkerRow(false).label }),
  },
  {
    name: "session-group delete",
    run: (h: OperationsHarness) => deleteSessionGroup(h.host, "Group A", h.scope),
    mutation: (h: OperationsHarness) => h.groupsDelete,
    staleMessage: t("sessionsView.deleteGroupStale", { group: "Group A" }),
  },
] as const;

describe("session organizer destructive confirmations", () => {
  let restoreDialogPolyfill: () => void;

  beforeEach(() => {
    restoreDialogPolyfill = installDialogPolyfill();
    vi.mocked(showToast).mockClear();
  });

  afterEach(() => {
    patchSettings({ sessionDeleteConfirm: true });
    document.body.replaceChildren();
    restoreDialogPolyfill();
  });

  it.each(["one chat", "several chats"] as const)(
    "shows only the lost-connection message when it ends the pause for %s",
    async (selection) => {
      const h = createHarness({
        ...destructiveHarness,
        methods: [...destructiveHarness.methods, "cron.list", "cron.update"],
      });
      const job = {
        id: "backup",
        name: "Nightly backup",
        enabled: true,
        canManage: true,
        sessionRelation: "source",
        configRevision: "reviewed",
        schedule: { kind: "every", everyMs: 86_400_000 },
        state: {},
      };
      h.request.mockImplementation(async (method) => {
        if (method === "cron.list") {
          return { jobs: [job], total: 1, hasMore: false };
        }
        Object.assign(h.scope.gateway.snapshot, { phase: "reconnecting" });
        h.retireScope();
        throw new Error("connection closed");
      });
      const pending =
        selection === "one chat"
          ? h.remove()
          : deleteSessionsBatch(h.host, [sessionRow(0), sessionRow(1)], h.scope);
      answerConfirmDialog(await waitForConfirmDialogActions(), "confirm");
      await pending;
      expect(vi.mocked(showToast).mock.calls).toEqual([
        [
          {
            severity: "warning",
            message: expect.stringContaining("because the connection was lost"),
            durationMs: null,
          },
        ],
      ]);
      expect(h.deleteOne).not.toHaveBeenCalled();
      expect(h.deleteMany).not.toHaveBeenCalled();
    },
  );

  it("keeps a preservation notice when optimistic navigation unmounts the initiating header", async () => {
    const h = createHarness(destructiveHarness);
    const response = createDeferred<SessionDeleteOutcome>();
    h.deleteOne.mockImplementationOnce(() => response.promise);
    const pending = h.remove();
    await answer();
    await vi.waitFor(() => expect(h.deleteOne).toHaveBeenCalledOnce());
    h.retireScope();
    response.resolve({ deleted: true, worktreePreserved: preservedWorktree("busy", "wt-busy") });
    await pending;
    expect(showToast).toHaveBeenCalledWith({
      severity: undefined,
      message: "Managed worktrees:\nfeature — workspace is busy",
    });
  });

  it.each([
    {
      name: "regular session",
      rows: [sessionRow(0)],
      text: "keeps an archived copy of this chat",
    },
    {
      name: "incognito flag",
      rows: [sessionRow(0, { incognito: true })],
      text: "without an archive",
    },
    {
      name: "incognito key",
      rows: [sessionRow(0, { key: "agent:main:dashboard:incognito-private" })],
      text: "without an archive",
    },
    {
      name: "incognito selection",
      rows: [sessionRow(0, { incognito: true }), sessionRow(1, { incognito: true })],
      text: "their chat history without an archive",
    },
    {
      name: "mixed selection",
      rows: [sessionRow(0), sessionRow(1, { incognito: true })],
      text: "Regular chat history is archived; incognito chat history is deleted without an archive",
    },
  ])("explains transcript retention for $name before deletion", async ({ rows, text }) => {
    const h = createHarness(destructiveHarness);
    const pending =
      rows.length === 1
        ? deleteSession(h.host, rows[0]!, h.scope)
        : deleteSessionsBatch(h.host, rows, h.scope);
    const actions = await waitForConfirmDialogActions();
    const message = document.body.querySelector("openclaw-modal-dialog")?.textContent;
    expect.soft(message).toContain(text);
    expect(h.deleteOne).not.toHaveBeenCalled();
    expect(h.deleteMany).not.toHaveBeenCalled();
    answerConfirmDialog(actions, "cancel");
    await pending;
    expect(h.deleteOne).not.toHaveBeenCalled();
    expect(h.deleteMany).not.toHaveBeenCalled();
  });

  it("renders the localized batch-delete copy in-app and deletes once accepted", async () => {
    const h = createHarness(destructiveHarness);
    const rows = [sessionRow(0), sessionRow(1)];
    const retryError = `Session ${rows[0]!.key} changed before deletion. Retry.`;
    h.deleteMany.mockResolvedValueOnce({
      deleted: [rows[1]!.key],
      errors: [{ target: { key: rows[0]!.key }, error: retryError }],
      preservedWorktrees: [
        preservedWorktree("busy", "wt-busy", "openclaw/busy", "/worktrees/busy"),
      ],
    });
    const alertSpy = vi.spyOn(window, "alert").mockImplementation(() => undefined);

    const pending = deleteSessionsBatch(h.host, rows, h.scope);
    const actions = await waitForConfirmDialogActions();
    expect(document.body.querySelector("openclaw-modal-dialog")?.textContent).toContain(
      "Delete 2 sessions?OpenClaw keeps archived copies of these chats.",
    );
    answerConfirmDialog(actions, "confirm");
    await pending;

    expect(h.deleteMany).toHaveBeenCalledWith(
      rows.map((row) => ({
        key: row.key,
        agentId: "main",
        expectedSessionId: row.sessionId,
        deleteTranscript: true,
      })),
    );
    expectError(h, `${rows[0]!.label}: ${retryError}`);
    expect(alertSpy).toHaveBeenCalledWith("Managed worktrees:\nopenclaw/busy — workspace is busy");
    alertSpy.mockRestore();
  });

  it.each(
    destructiveOperations.flatMap((operation) =>
      [false, true].map((retired) => ({ operation, retired })),
    ),
  )("cancels $operation.name safely (retired=$retired)", async ({ operation, retired }) => {
    const h = createHarness(destructiveHarness);
    const pending = operation.run(h);
    const actions = await waitForConfirmDialogActions();
    if (retired) {
      h.retireScope();
    } else {
      answerConfirmDialog(actions, "cancel");
    }
    await pending;
    expect(operation.mutation(h)).not.toHaveBeenCalled();
    if (!retired) {
      expect(h.publishSessionMutationError).not.toHaveBeenCalled();
      expect(showToast).not.toHaveBeenCalled();
      return;
    }
    expect(document.body.querySelector("openclaw-modal-dialog")).toBeNull();
    expect(showToast).toHaveBeenCalledWith({ severity: "error", message: operation.staleMessage });

    h.renewScope();
    const reopened = operation.run(h);
    await answer();
    await reopened;
    expect(operation.mutation(h)).toHaveBeenCalledOnce();
  });

  it("keeps a retired scope from navigating when the worktree prompt is cancelled", async () => {
    const h = worktreeHarness("cleanup-failed");
    const active = { ...makeRow(0, {}), active: true };

    const pending = h.remove(active);
    await answer();
    const worktreeActions = await waitForConfirmDialogActions();
    h.retireScope();
    answerConfirmDialog(worktreeActions, "cancel");
    await pending;

    expectNoCalls(h.request, h.replaceCurrentSession);
    expect(showToast).toHaveBeenCalledWith({
      severity: undefined,
      message: "Managed worktrees:\nfeature — cleanup failed",
    });
  });

  it.each(["snapshot failure", "preserved refusal", "request rejection"] as const)(
    "surfaces one forced worktree removal %s after confirmed session deletion",
    async (failure) => {
      const h = worktreeHarness("snapshot-failed");
      const rejection = new Error("worktree removal failed");
      if (failure === "snapshot failure") {
        h.request.mockResolvedValueOnce({
          removed: true,
          snapshotError: "nested gitlink",
        } as never);
      } else if (failure === "preserved refusal") {
        h.request.mockResolvedValueOnce({
          removed: false,
          preserved: {
            state: "preserved",
            reason: "nested gitlink",
            attempts: 1,
            nextAttemptAt: null,
          },
        } as never);
      } else {
        h.request.mockRejectedValueOnce(rejection);
      }

      const pending = h.remove();
      await answer();
      const worktreeActions = await waitForConfirmDialogActions();
      expect(document.body.querySelector("openclaw-modal-dialog")?.textContent).toContain(
        "Session needs attention: couldn’t save a recovery snapshot of the workspace.",
      );
      answerConfirmDialog(worktreeActions, "confirm");
      await pending;

      expect(h.request).toHaveBeenCalledWith("worktrees.remove", {
        id: "wt-1",
        force: true,
        retryPreserved: true,
      });
      expect(h.publishSessionMutationError).toHaveBeenCalledOnce();
      expectError(h, failure === "request rejection" ? rejection : "nested gitlink");
    },
  );

  it.each([
    { name: "sidebar opt-out", offerSkip: true, reset: false, confirm: false },
    { name: "reset preference", offerSkip: true, reset: true, confirm: true },
    { name: "non-sidebar caller", offerSkip: false, reset: false, confirm: true },
  ])("honors the delete confirmation's $name", async ({ offerSkip, reset, confirm }) => {
    patchSettings({ sessionDeleteConfirm: false });
    if (reset) {
      patchSettings({ sessionDeleteConfirm: true });
    }
    const h = createHarness(destructiveHarness);
    const row = sessionRow(0);
    const pending = h.remove(row, offerSkip ? { offerSkip } : undefined);
    if (confirm) {
      const actions = await waitForConfirmDialogActions();
      if (!offerSkip) {
        expect(document.body.querySelector(".exec-approval-skip")).toBeNull();
      }
      answerConfirmDialog(actions, "confirm");
    } else {
      expect(document.body.querySelector("openclaw-modal-dialog")).toBeNull();
    }
    await pending;
    expect(h.deleteOne).toHaveBeenCalledOnce();
    expect(h.deleteOne).toHaveBeenCalledWith(row.key, {
      agentId: "main",
      deleteTranscript: true,
      expectedSessionId: row.sessionId,
    });
  });

  it.each([1, 2])("shows the pause group before deleting %i conversations", async (count) => {
    patchSettings({ sessionDeleteConfirm: false });
    const h = createHarness({
      ...destructiveHarness,
      methods: [...destructiveHarness.methods, "cron.list", "cron.update"],
    });
    const original = h.request.getMockImplementation()!;
    h.request.mockImplementation(async (method, params, options) =>
      method === "cron.list"
        ? {
            jobs: [
              {
                id: "job-1",
                name: "Nightly digest",
                enabled: true,
                configRevision: "v1",
                sessionRelation: "source",
                canManage: true,
              },
            ],
            total: 1,
          }
        : original(method, params, options),
    );
    const rows = Array.from({ length: count }, (_, index) =>
      makeRow(index, { hasAutomation: true }),
    );
    const pending =
      count === 1
        ? h.remove(rows[0]!, { offerSkip: true })
        : deleteSessionsBatch(h.host, rows, h.scope);
    const actions = await waitForConfirmDialogActions();
    const section = document.body.querySelector(".confirm-dialog section");
    expect(section?.textContent).toContain("Nightly digest");
    expect(document.body.querySelector(".exec-approval-skip")).toBeNull();
    expect(actions.textContent).toContain(count === 1 ? "Delete chat" : "Delete chats");
    answerConfirmDialog(actions, "cancel");
    await pending;
    expect(h.deleteOne).not.toHaveBeenCalled();
    expect(h.deleteMany).not.toHaveBeenCalled();
    expect(h.request.mock.calls.some(([method]) => method === "cron.update")).toBe(false);
  });

  it.each(["cloud worker stop", "preserved worktree removal"])(
    "never offers an opt-out on %s",
    async (operation) => {
      patchSettings({ sessionDeleteConfirm: false });
      const h = worktreeHarness("foreign-lock");
      const pending =
        operation === "cloud worker stop"
          ? stopCloudWorker(h.host, cloudWorkerRow(false), h.scope)
          : h.remove();
      const actions = await waitForConfirmDialogActions();
      expect(document.body.querySelector(".exec-approval-skip")).toBeNull();
      answerConfirmDialog(actions, "cancel");
      await pending;
    },
  );

  it("refreshes the appearance settings view when the operator opts out", async () => {
    const h = createHarness(destructiveHarness);

    const pending = h.remove(sessionRow(0), { offerSkip: true });
    const actions = await waitForConfirmDialogActions();
    const skip = actions
      .closest("openclaw-modal-dialog")
      ?.querySelector<HTMLInputElement>('.exec-approval-skip input[type="checkbox"]');
    if (!skip) {
      throw new Error("expected the skip checkbox");
    }
    skip.checked = true;
    skip.dispatchEvent(new Event("change"));
    answerConfirmDialog(actions, "confirm");
    await pending;

    expect(h.refreshTheme).toHaveBeenCalledOnce();
    expect(loadSettings().sessionDeleteConfirm).toBe(false);
  });

  it("never opens the stop confirm for a reclaim target with an active run", async () => {
    const h = createHarness(destructiveHarness);

    await stopCloudWorker(h.host, cloudWorkerRow(true), h.scope);

    expect(document.body.querySelector("openclaw-modal-dialog")).toBeNull();
    expect(h.request).not.toHaveBeenCalled();
  });
});

describe("session organizer batch archive confirmation", () => {
  it.each([
    { activity: { hasActiveRun: true }, decision: "cancel" },
    { activity: { gatewayHasActiveRun: true }, decision: "confirm" },
    { activity: { hasActiveSubagentRun: true }, decision: "retire" },
  ] as const)(
    "waits for $decision before archiving active work",
    async ({ activity, decision }) => {
      const modal = createModalDialogTestFixture();
      const h = createHarness();
      const rows = [sessionRow(0), makeRow(1, { ...activity })];
      vi.mocked(showToast).mockClear();
      try {
        const pending = modal.track(h.action({ kind: "toggle-archived" }, rows, false));
        const actions = await waitForConfirmDialogActions();
        expect(document.body.textContent).toContain("This selection contains active work.");
        expectNoCalls(h.beginArchive, h.request);
        if (decision === "retire") {
          h.retireScope();
        } else {
          answerConfirmDialog(actions, decision);
        }
        await pending;
        if (decision === "confirm") {
          await endArchiveUndoWindow(h);
          expectArchive(h, rows, true);
          expect(h.finishArchive).toHaveBeenCalledTimes(rows.length);
        } else {
          expectNoCalls(h.beginArchive, h.request, h.reconcileMutation, h.pruneSidebarSessionEntry);
          expect(showToast).not.toHaveBeenCalled();
        }
      } finally {
        await modal.cleanup();
      }
    },
  );

  it.each([false, true])(
    "skips confirmation for idle archive and archived=%s restore",
    async (archived) => {
      const h = createHarness();
      const rows = [sessionRow(0), sessionRow(1)].map((row) =>
        Object.assign(row, { archived, hasActiveRun: true, gatewayHasActiveRun: false }),
      );
      await h.action({ kind: "toggle-archived" }, rows, false);
      expect(document.querySelector("openclaw-modal-dialog")).toBeNull();
      if (!archived) {
        await endArchiveUndoWindow(h);
      }
      expectArchive(h, rows, !archived);
    },
  );
});

describe("session organizer snooze", () => {
  beforeEach(() => vi.mocked(showToast).mockClear());
  afterEach(() => vi.useRealTimers());

  it("snoozes the captured session and offers a scoped wake through Undo", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const now = new Date(2026, 8, 29, 9).getTime();
    vi.setSystemTime(now);
    const h = createHarness();
    const row = sessionRow(0);
    await h.snooze(row, { snoozedUntil: now + 3_600_000 });
    expectPatch(h, row, { snoozedUntil: now + 3_600_000 });
    const toast = vi.mocked(showToast).mock.calls.at(-1)?.[0];
    expect(toast).toMatchObject({ message: "Snoozed until 10:00 AM", actionLabel: "Undo" });
    expect(toast?.onAction).toBeTypeOf("function");
    toast?.onAction?.();
    expectPatch(h, row, { snoozedUntil: null });
    expect(h.pruneSidebarSessionEntry).not.toHaveBeenCalled();
    h.retireScope();
    toast?.onAction?.();
    expect(h.patch).toHaveBeenCalledTimes(2);
  });

  it("remembers only successful custom snoozes, preserving the slot on presets, failures, and undo", async () => {
    const h = createHarness();
    const storage = createStorageMock();
    vi.stubGlobal("localStorage", storage);
    Object.assign(h.scope.client, {
      gatewayUrl: "wss://snooze.example",
      recoveryScope: "test-account",
    });
    const key = customSnoozeStorageKey("wss://snooze.example", "test-account");
    const until = Date.now() + 86_400_000;
    try {
      rememberCustomSnooze(key, until);
      const error = new Error("denied");
      h.patch.mockRejectedValueOnce(error);
      await h.snooze(sessionRow(1), { snoozedUntil: until + 1000, rememberCustom: true });
      expect(readCustomSnooze(key)).toBe(until);
      expectError(h, error);
      expect(showToast).not.toHaveBeenCalled();
      await h.snooze(sessionRow(1), { snoozedUntil: until + 2000 });
      expect(readCustomSnooze(key)).toBe(until);
      await h.snooze(sessionRow(1), { snoozedUntil: until + 3000, rememberCustom: true });
      expect(readCustomSnooze(key)).toBe(until + 3000);
      vi.mocked(showToast).mock.calls.at(-1)?.[0].onAction?.();
      expect(readCustomSnooze(key)).toBe(until + 3000);
      h.retireScope();
      await h.snooze(sessionRow(1), { snoozedUntil: until + 4000, rememberCustom: true });
      expect(readCustomSnooze(key)).toBe(until + 3000);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
