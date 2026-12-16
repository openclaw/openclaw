/* @vitest-environment jsdom */
import { expect, it, vi } from "vitest";
import * as toast from "../lib/toast.ts";
import { sessionMenuReasons } from "./session-menu-access.ts";
import type { SessionMenuAction } from "./session-menu-solid.tsx";
import { showSessionMoveUndo } from "./session-move.runtime.ts";
import { createHarness, sessionRow } from "./session-organizer-batch-mutations.test-support.ts";
import { runSessionAction } from "./session-organizer-menu.runtime.ts";
import { moveUnderSession } from "./session-organizer-operations.runtime.ts";
import { SessionOrganizer } from "./session-organizer.ts";

it.each(["source", "parent", "archived parent", "inherited parent"])(
  "does not offer an impossible Undo after promotion: %s",
  async (other) => {
    const h = createHarness({ scopes: ["operator.write"] });
    const parent = sessionRow(1, {
      sharingRole: other === "parent" || other === "inherited parent" ? "member" : "owner",
    });
    Object.assign(h.scope.sessions, { state: { result: null } });
    const source = {
      ...sessionRow(2, { sharingRole: other === "source" ? "member" : "owner" }),
      ...(other === "inherited parent"
        ? { parentSessionKey: parent.key }
        : {
            sidebarParentKey: parent.key,
            visibleSidebarParentKey: other === "archived parent" ? null : parent.key,
          }),
    };
    const show = vi.spyOn(toast, "showToast").mockReturnValue(true);
    try {
      h.scope.sessions.describe = vi.fn(async () => ({
        session: {
          key: parent.key,
          sessionId: parent.sessionId,
          sharingRole: parent.sharingRole,
          updatedAt: null,
          archived: other === "archived parent",
          kind: "direct" as const,
        },
      }));
      await showSessionMoveUndo(h.host, source, h.scope, { sidebarRoot: true }, "Moved");
      const notice = show.mock.calls.at(-1)?.[0];
      expect(notice?.message).toContain("can’t undo this move");
      expect(notice?.onAction).toBeUndefined();
    } finally {
      show.mockRestore();
    }
  },
);

it("names the blocked session actions for a read-only connection", () => {
  const h = createHarness({ scopes: ["operator.read"] });
  const row = sessionRow(1);
  expect(sessionMenuReasons({ snapshot: h.scope.gateway.snapshot, session: row })).toMatchObject({
    rename: "You need write access to rename this session.",
    "move-under-session": "You need write access to move this session under another session.",
    "move-to-top-level": "You need write access to move this session to the top level.",
    "set-icon": "You need write access to change this session’s appearance.",
    "toggle-archived": "You need write access to archive this session.",
    snooze: "You need write access to snooze this session.",
    wake: "You need write access to wake this session.",
    delete: "You don’t have permission to delete this session.",
  });
  expect(
    sessionMenuReasons({ snapshot: h.scope.gateway.snapshot, session: { ...row, archived: true } })[
      "toggle-archived"
    ],
  ).toBe("You need write access to restore this session.");
  expect(
    [false, true].map((archived) => {
      const batchRows = [sessionRow(1, { archived }), sessionRow(2, { archived })] as const;
      return sessionMenuReasons({
        snapshot: h.scope.gateway.snapshot,
        session: batchRows[0],
        batchRows,
      })["toggle-archived"];
    }),
  ).toEqual([
    "You need write access to archive the selected sessions.",
    "You need write access to restore the selected sessions.",
  ]);
});

it("names the session write requirement for marking one or more sessions read or unread", () => {
  const h = createHarness({ scopes: ["operator.read"] });
  const session = sessionRow(1, { unread: true });
  const snapshot = h.scope.gateway.snapshot;
  const batchRows = [session, sessionRow(2, { unread: false })];
  const reason = "You need session write access to mark sessions as read or unread.";
  expect([
    sessionMenuReasons({ snapshot, session })["toggle-unread"],
    sessionMenuReasons({ snapshot, session, batchRows })["toggle-unread"],
  ]).toEqual([reason, reason]);
});

it("names the Gateway write requirement for moving one or more sessions to a group", () => {
  const h = createHarness({ scopes: ["operator.read", "operator.sessions.write"] });
  const session = sessionRow(1, { category: "Projects" });
  const snapshot = h.scope.gateway.snapshot;
  const batchRows = [session, sessionRow(2, { category: "Projects" })];
  const reason = "You need Gateway write access to move sessions into or out of groups.";
  expect(sessionMenuReasons({ snapshot, session })["move-to-group"]).toBe(reason);
  expect(sessionMenuReasons({ snapshot, session, batchRows })["move-to-group"]).toBe(reason);
});

it("explains ownership to a writer who cannot move another person's session", () => {
  const h = createHarness({ scopes: ["operator.write"] });
  const reasons = sessionMenuReasons({
    snapshot: h.scope.gateway.snapshot,
    session: sessionRow(1, { sharingRole: "member" }),
  });
  expect(reasons["move-under-session"]).toBe(
    "Only the session creator or an admin can make this change.",
  );
});

const communicationWriteReason =
  "You need Gateway write access to change how this session exchanges messages with other sessions.";

it.each([
  ["read-only creator", ["operator.read"], "owner", communicationWriteReason],
  ["session-scoped creator", ["operator.sessions.write"], "owner", communicationWriteReason],
  [
    "Gateway writer who is not the creator",
    ["operator.write"],
    "member",
    "Only the session creator or an admin can make this change.",
  ],
  ["Gateway writer who is the creator", ["operator.write"], "owner", undefined],
  ["Gateway admin who is not the creator", ["operator.admin"], "member", undefined],
] as const)(
  "shows the cross-session messaging permission for a %s",
  (_, scopes, sharingRole, reason) => {
    const h = createHarness({ scopes: [...scopes] });
    const session = sessionRow(1, { sharingRole });
    expect(
      sessionMenuReasons({ snapshot: h.scope.gateway.snapshot, session })["set-communication"],
    ).toBe(reason);
  },
);

const stopWriteReason = "You need Gateway write access to stop this session on its device.";

it.each([
  ["sessionsView.stopWorker", ["operator.read"], stopWriteReason],
  ["sessionsView.stopCloudWorker", ["operator.sessions.write"], stopWriteReason],
  ["sessionsView.stopWorker", ["operator.write"], undefined],
  ["sessionsView.stopCloudWorker", ["operator.write"], undefined],
] as const)(
  "distinguishes missing Gateway write for %s with scopes %j",
  (copyKey, scopes, reason) => {
    const h = createHarness({ methods: ["sessions.reclaim"], scopes: [...scopes] });
    expect(
      sessionMenuReasons({
        snapshot: h.scope.gateway.snapshot,
        session: sessionRow(1),
        cloudWorkerStopAction: {
          method: "sessions.reclaim",
          requiredScope: "operator.write",
          blocksActiveRun: true,
          copyKey,
        },
      })["stop-cloud-worker"],
    ).toBe(reason);
  },
);

const actions = [
  { kind: "set-icon", icon: "book" },
  { kind: "set-color", color: "blue" },
  { kind: "reset-appearance" },
] as const satisfies readonly SessionMenuAction[];

it.each(actions)("lets a session writer $kind on their own session", async (action) => {
  const h = createHarness({ scopes: ["operator.sessions.write"] });
  h.host.sessionData.beginSessionMutation = vi.fn(() => h.scope);
  const row = sessionRow(1);
  const reasons = sessionMenuReasons({ snapshot: h.scope.gateway.snapshot, session: row });
  expect(reasons["set-icon"]).toBeUndefined();
  expect(reasons["set-color"]).toBeUndefined();
  const organizer = new SessionOrganizer(h.host, vi.fn());

  await expect(runSessionAction(organizer, row, action)).resolves.toBe("completed");
  const patch =
    action.kind === "set-icon"
      ? { icon: "book" }
      : action.kind === "set-color"
        ? { color: "blue" }
        : { icon: null, color: null };
  expect(h.patch).toHaveBeenCalledExactlyOnceWith(row.key, patch, {
    agentId: "main",
    expectedSessionId: row.sessionId,
  });
  expect(h.publishSessionMutationError).not.toHaveBeenCalled();
});

it.each([
  { name: "another person's session", scopes: ["operator.sessions.write"], sharingRole: "viewer" },
  { name: "a read-only session", scopes: ["operator.sessions.read"], sharingRole: "owner" },
  { name: "unresolved ownership", scopes: ["operator.sessions.write"], sharingRole: undefined },
] as const)("keeps appearance disabled for $name", async ({ scopes, sharingRole }) => {
  const h = createHarness({ scopes: [...scopes] });
  h.host.sessionData.beginSessionMutation = vi.fn(() => h.scope);
  const row = sessionRow(1, { sharingRole });
  const reasons = sessionMenuReasons({ snapshot: h.scope.gateway.snapshot, session: row });
  expect(reasons["set-icon"]).toBeDefined();
  expect(reasons["set-color"]).toBeDefined();
  const organizer = new SessionOrganizer(h.host, vi.fn());

  for (const action of actions) {
    await expect(runSessionAction(organizer, row, action)).resolves.toBe("failed");
  }
  expect(h.patch).not.toHaveBeenCalled();
});

it("refuses to nest a chat under a visible session the writer does not manage", async () => {
  const h = createHarness({ scopes: ["operator.write"] });
  const destination = sessionRow(2, { sharingRole: "member" });
  expect(
    sessionMenuReasons({ snapshot: h.scope.gateway.snapshot, session: destination })[
      "move-under-session"
    ],
  ).toBeTruthy();
  await moveUnderSession(h.host, sessionRow(1), h.scope, destination);
  expect(h.patch).not.toHaveBeenCalled();
  expect(h.publishSessionMutationError).toHaveBeenCalledOnce();
});
