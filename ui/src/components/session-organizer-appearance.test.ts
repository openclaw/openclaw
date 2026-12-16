/* @vitest-environment jsdom */
import { expect, it, vi } from "vitest";
import { canRegenerateSessionTitle, sessionMenuReasons } from "./session-menu-access.ts";
import type { SessionMenuAction } from "./session-menu-solid.tsx";
import { createHarness, sessionRow } from "./session-organizer-batch-mutations.test-support.ts";
import { runSessionAction } from "./session-organizer-menu.runtime.ts";
import { SessionOrganizer } from "./session-organizer.ts";

it("offers title regeneration only for an advertised, writable, non-incognito session", () => {
  const methods = ["sessions.patch", "sessions.title.regenerate"];
  const { scope } = createHarness({ methods, scopes: ["operator.write"] });
  const row = sessionRow(1, { sessionId: "current" });
  const snapshot = scope.gateway.snapshot;
  expect(canRegenerateSessionTitle(snapshot, row)).toBe(true);
  expect(canRegenerateSessionTitle(snapshot, { ...row, sessionId: undefined })).toBe(false);
  expect(canRegenerateSessionTitle(snapshot, { ...row, incognito: true })).toBe(false);
  expect(
    canRegenerateSessionTitle(
      createHarness({ methods: ["sessions.patch"] }).scope.gateway.snapshot,
      row,
    ),
  ).toBe(false);
  expect(
    canRegenerateSessionTitle(
      createHarness({ methods, scopes: ["operator.read"] }).scope.gateway.snapshot,
      row,
    ),
  ).toBe(false);
});

it("names the blocked session actions for a read-only connection", () => {
  const h = createHarness({ scopes: ["operator.read"] });
  const row = sessionRow(1);
  expect(sessionMenuReasons({ snapshot: h.scope.gateway.snapshot, session: row })).toMatchObject({
    rename: "You need write access to rename this session.",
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
