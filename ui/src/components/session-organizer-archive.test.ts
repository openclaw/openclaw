/* @vitest-environment jsdom */

import { assert, describe, expect, it, onTestFinished, vi } from "vitest";
import type { GatewaySessionRow } from "../api/types.ts";
import { t } from "../i18n/index.ts";
import { sessionsResult } from "../lib/sessions/session-capability.test-support.ts";
import type { SessionRefreshOptions } from "../lib/sessions/session-capability.ts";
import { showToast } from "../lib/toast.ts";
import { createCronJob } from "../test-helpers/cron.ts";
import {
  answerConfirmDialog,
  createModalDialogTestFixture,
  nextFrame,
  waitForConfirmDialogActions,
} from "../test-helpers/modal-dialog.ts";
import { waitForFast } from "../test-helpers/wait-for.ts";
import { isArchiveHeld } from "./session-archive-hold.ts";
import { reportArchivedAutomations } from "./session-automation-outcome.ts";
import {
  archiveConfirmedSessionsWithUndo,
  archiveSessionGroupWithUndo,
  archiveSessionWithUndo,
  confirmSessionArchive,
} from "./session-organizer-archive.runtime.ts";
import {
  createHarness,
  endArchiveUndoWindow,
  sessionRow,
  sessionTarget,
} from "./session-organizer-batch-mutations.test-support.ts";
import { patchSession } from "./session-organizer-patch.runtime.ts";

vi.mock("../lib/toast.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/toast.ts")>()),
  showToast: vi.fn(),
}));

function prepareArchiveTree(
  harness: ReturnType<typeof createHarness>,
  rows: GatewaySessionRow[],
  childrenByParent?: ReadonlyMap<string, GatewaySessionRow[]>,
) {
  const childrenOf = (key: string) =>
    childrenByParent?.get(key) ?? rows.filter((row) => row.parentSessionKey === key);
  for (const row of new Set([...rows, ...Array.from(childrenByParent?.values() ?? []).flat()])) {
    row.childSessions = childrenOf(row.key).map((child) => child.key);
  }
  let children: GatewaySessionRow[] = [];
  const describeSession = vi.fn(async () => ({ session: rows[0]! }));
  const refreshList = vi.fn(async (query?: SessionRefreshOptions) => {
    children = childrenOf(query?.spawnedBy ?? "");
  });
  harness.scope.sessions.describe = describeSession;
  harness.scope.sessions.refreshList = refreshList;
  harness.scope.sessions.listSnapshot = () => ({
    result: sessionsResult(children, 1),
    agentId: "main",
    loading: false,
    error: null,
  });
  return { describeSession, refreshList };
}

function gatewayRow(index: number, overrides: Partial<GatewaySessionRow> = {}): GatewaySessionRow {
  const { key, sessionId, sharingRole } = sessionRow(index);
  return { key, sessionId, sharingRole, kind: "direct", updatedAt: index, ...overrides };
}

function guardedTarget(index: number) {
  return {
    ...sessionTarget(sessionRow(index)),
    expectedSidebarRoot: false,
    expectedSidebarParentKey: null,
    expectedCategory: null,
  };
}

it("explains how to retry incomplete group enumeration before confirming or archiving", async () => {
  const h = createHarness();
  const group = "Projects";
  const page = {
    ...sessionsResult([gatewayRow(1, { category: group })]),
    totalCount: 2,
    hasMore: true,
    nextOffset: 1,
  };
  h.request.mockResolvedValue(page);

  await expect(archiveSessionGroupWithUndo(h.host, group, h.scope)).rejects.toThrow(
    "OpenClaw couldn’t load every session in this group, so it didn’t archive any. Choose Archive all again.",
  );
  expect(h.request.mock.calls.map(([method, params]) => [method, params])).toEqual([
    ["sessions.list", expect.objectContaining({ group, offset: 0 })],
    ["sessions.list", expect.objectContaining({ group, offset: 1 })],
  ]);
  expect(document.body.querySelector("openclaw-modal-dialog")).toBeNull();
  expect(h.patch).not.toHaveBeenCalled();
});

describe("session organizer nested archive choice", () => {
  it.each(["missing parent", "replaced parent", "child without a stable ID"] as const)(
    "reports that the attempt did not archive anything before confirmation (%s)",
    async (cause) => {
      const h = createHarness();
      const parent = { ...sessionRow(0), hasArchiveDescendants: true };
      const root = gatewayRow(0);
      const reads = prepareArchiveTree(h, [
        root,
        gatewayRow(1, { parentSessionKey: parent.key, sessionId: "" }),
      ]);
      h.scope.sessions.describe = vi.fn(async () => ({
        session:
          cause === "missing parent"
            ? null
            : cause === "replaced parent"
              ? { ...root, sessionId: "replacement" }
              : root,
      }));

      await archiveSessionWithUndo(h.host, parent, h.scope);

      expect(h.publishSessionMutationError).toHaveBeenCalledExactlyOnceWith(
        h.scope,
        expect.objectContaining({
          message:
            "OpenClaw couldn’t verify which sessions to archive. This attempt didn’t archive any. Open the menu and try again.",
        }),
      );
      expect(reads.refreshList).toHaveBeenCalledTimes(
        cause === "child without a stable ID" ? 1 : 0,
      );
      expect(document.body.querySelector("openclaw-modal-dialog")).toBeNull();
      expect(h.beginArchive).not.toHaveBeenCalled();
      expect(h.patch).not.toHaveBeenCalled();
      expect(h.request).not.toHaveBeenCalled();
    },
  );

  it("confirms only the selected offline parent without discovering or archiving its subtree", async () => {
    const h = createHarness({ phase: "reconnecting" });
    h.scope.allowDeferred = true;
    const root = { ...sessionRow(0), hasArchiveDescendants: true };
    const tree = prepareArchiveTree(h, [gatewayRow(0), gatewayRow(1)]);
    const modal = createModalDialogTestFixture();
    onTestFinished(() => modal.cleanup());
    const pending = modal.track(confirmSessionArchive(root, h.scope, () => true));
    const dialog = await waitForConfirmDialogActions();
    expect(document.body.textContent).toContain("Reconnect to archive the complete subtree.");
    answerConfirmDialog(dialog, "confirm");
    await expect(pending).resolves.toEqual({ kind: "single" });
    expect(tree.describeSession).not.toHaveBeenCalled();
    expect(tree.refreshList).not.toHaveBeenCalled();
  });
  it("includes unexpanded persistent descendants through workers but excludes independent branches", async () => {
    const modal = createModalDialogTestFixture();
    onTestFinished(() => modal.cleanup());
    const harness = createHarness();
    const root = gatewayRow(0);
    const worker = gatewayRow(1, { key: "agent:main:subagent:worker" });
    const child = gatewayRow(2);
    const grandchild = gatewayRow(3);
    const children = new Map([
      [
        root.key,
        [
          worker,
          gatewayRow(4, { sidebarRoot: true }),
          gatewayRow(5, { category: "Work" }),
          gatewayRow(6, { archived: true }),
          gatewayRow(7, { createdSurface: "side-chat", parentSessionKey: root.key }),
        ],
      ],
      [worker.key, [child]],
      [child.key, [grandchild]],
      [grandchild.key, [root]],
    ]);
    const reads = prepareArchiveTree(harness, [root], children);
    const pending = modal.track(
      confirmSessionArchive(
        { ...sessionRow(0), hasArchiveDescendants: true },
        harness.scope,
        () => true,
      ),
    );
    const actions = await waitForConfirmDialogActions();
    expect(actions.textContent).toContain("Archive all (3)");
    expect(harness.patch).not.toHaveBeenCalled();
    expect(harness.request).not.toHaveBeenCalled();
    answerConfirmDialog(actions, "confirm");
    const result = await pending;
    expect(result).toMatchObject({
      kind: "tree",
      rows: [
        {
          key: grandchild.key,
          archiveGuard: { expectedSidebarAncestors: [guardedTarget(2), guardedTarget(0)] },
        },
        { key: child.key, archiveGuard: { expectedSidebarAncestors: [guardedTarget(0)] } },
        { key: root.key, archiveGuard: { expectedCategory: null, expectedArchived: false } },
      ],
    });
    expect(result?.kind === "tree" && result.rows.at(-1)?.archiveGuard).not.toHaveProperty(
      "expectedSidebarAncestors",
    );
    expect(reads.refreshList.mock.calls.map(([query]) => query?.spawnedBy)).toEqual([
      root.key,
      worker.key,
      child.key,
      grandchild.key,
    ]);
  });

  it("does not return a partial tree when a child read fails or the connection changes", async () => {
    const harness = createHarness();
    const root = { ...sessionRow(0), hasArchiveDescendants: true };
    const reads = prepareArchiveTree(harness, [
      gatewayRow(0),
      gatewayRow(1, {
        parentSessionKey: root.key,
      }),
    ]);
    const isCurrent = () => harness.host.sessionData.isSessionMutationScopeCurrent(harness.scope);
    reads.refreshList.mockImplementation(async () => {
      throw new Error("unavailable");
    });
    await expect(confirmSessionArchive(root, harness.scope, isCurrent)).rejects.toThrow(
      "unavailable",
    );
    expect(await confirmSessionArchive(root, harness.scope, () => false)).toBeNull();
    expect(reads.describeSession).toHaveBeenCalledOnce();
    reads.refreshList.mockImplementation(async () => harness.retireScope());
    expect(await confirmSessionArchive(root, harness.scope, isCurrent)).toBeNull();
    expect(document.body.querySelector("openclaw-modal-dialog")).toBeNull();
    expect(harness.patch).not.toHaveBeenCalled();
    expect(harness.request).not.toHaveBeenCalled();
  });

  it("commits a held tree after navigation and reports its partial failure", async () => {
    const rows = [sessionRow(1), sessionRow(2), sessionRow(3)];
    const harness = createHarness({ failedKeys: [rows[1]!.key] });
    vi.mocked(showToast).mockClear();

    expect(archiveConfirmedSessionsWithUndo(harness.host, rows, harness.scope)).toBe("completed");
    expect(harness.beginArchive).toHaveBeenCalledTimes(3);
    expect(harness.request).not.toHaveBeenCalled();
    expect(lastToast().message).toBe(t("sessionsView.sessionsArchived", { count: "3" }));

    vi.mocked(harness.host.sessionData.isSessionMutationScopeCurrent).mockReturnValue(false);
    await endArchiveUndoWindow(harness);
    expect(harness.request.mock.calls.map(([, params]) => params)).toEqual([
      { targets: rows.map(sessionTarget), patch: { archived: true } },
    ]);
    expect(harness.finishArchive).toHaveBeenCalledTimes(3);
    expect(showToast).toHaveBeenCalledWith({
      severity: "error",
      message: expect.stringContaining(rows[1]!.key),
    });
    expect(harness.publishSessionMutationError).not.toHaveBeenCalled();
  });

  it.each([
    ["confirm", 3, 0],
    ["alternative", 3, 0],
    ["cancel", 3, 0],
    ["confirm", 2, 1],
  ] as const)(
    "honors %s for %s sessions with active work at depth %s",
    async (choice, count, activeDepth) => {
      const modal = createModalDialogTestFixture();
      onTestFinished(() => modal.cleanup());
      const harness = createHarness();
      const root = {
        ...sessionRow(0),
        hasArchiveDescendants: true,
        hasActiveRun: activeDepth === 0,
      };
      prepareArchiveTree(
        harness,
        Array.from({ length: count }, (_, index) =>
          gatewayRow(index, {
            hasActiveRun: index === activeDepth,
            ...(index > 0 ? { parentSessionKey: sessionRow(index - 1).key } : {}),
          }),
        ),
      );
      const pending = modal.track(archiveSessionWithUndo(harness.host, root, harness.scope));
      const actions = await waitForConfirmDialogActions();
      expect(document.body.textContent).toContain(
        "“Batch 0” has 1 directly nested session. If you archive only this session, that nested session moves to the top level.",
      );
      expect(document.body.textContent).toContain(t("sessionsView.archiveRunningSessions"));
      expect(actions.textContent).toContain(`Archive all (${count})`);
      expect(harness.patch).not.toHaveBeenCalled();
      expect(harness.request).not.toHaveBeenCalled();
      answerConfirmDialog(actions, choice);
      await pending;
      if (choice !== "cancel") {
        await endArchiveUndoWindow(harness);
      }
      expect(harness.patch).toHaveBeenCalledTimes(choice === "alternative" ? 1 : 0);
      expect(harness.request).toHaveBeenCalledTimes(choice === "confirm" ? 1 : 0);
      if (choice === "alternative") {
        expect(harness.patch).toHaveBeenCalledWith(
          root.key,
          { archived: true },
          { agentId: "main", expectedSessionId: root.sessionId },
        );
      } else if (choice === "confirm") {
        expect(harness.request.mock.calls[0]?.[1]).toEqual({
          targets: Array.from({ length: count }, (_, index) => count - index - 1).map((index) =>
            Object.assign(guardedTarget(index), {
              expectedArchived: false,
              ...(index > 0
                ? {
                    expectedSidebarAncestors: Array.from({ length: index }, (_, ancestor) =>
                      guardedTarget(index - ancestor - 1),
                    ),
                  }
                : {}),
            }),
          ),
          patch: { archived: true },
        });
      }
      expect(document.body.querySelector("openclaw-modal-dialog")).toBeNull();
      if (choice === "cancel") {
        expect(harness.beginArchive).not.toHaveBeenCalled();
      }
    },
  );

  it.each([false, true])(
    "keeps single archive when no descendants remain (hint=%s)",
    async (hint) => {
      const harness = createHarness();
      const root = { ...sessionRow(0), hasArchiveDescendants: hint };
      const reads = prepareArchiveTree(harness, [gatewayRow(0)]);
      await archiveSessionWithUndo(harness.host, root, harness.scope);
      await endArchiveUndoWindow(harness);
      expect(harness.patch).toHaveBeenCalledOnce();
      expect(harness.request).not.toHaveBeenCalled();
      expect(reads.describeSession).toHaveBeenCalledTimes(hint ? 1 : 0);
      expect(reads.refreshList).not.toHaveBeenCalled();
      expect(document.body.querySelector("openclaw-modal-dialog")).toBeNull();
    },
  );
});

function lastToast() {
  const toast = vi.mocked(showToast).mock.calls.at(-1)?.[0];
  assert(toast);
  return toast;
}

describe("held archive Undo window", () => {
  it("says nothing about automations when a non-admin archives a chat without any", async () => {
    const harness = createHarness();
    const row = sessionRow(1);
    harness.patch.mockImplementationOnce(async (key) => ({
      ok: true,
      key,
      automationPause: { status: "skipped", reason: "requires-admin" },
    }));
    await archiveSessionWithUndo(harness.host, row, harness.scope);
    const held = lastToast();
    held.onDismiss?.("timeout");
    await waitForFast(() => expect(harness.finishArchive).toHaveBeenCalledOnce());
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
    expect(lastToast()).toBe(held);
  });

  it("ignores an unconfirmed batch from a stale session scope", async () => {
    const harness = createHarness({ staleAfterRequest: 1 });
    const rows = [1, 2].map((index) => sessionRow(index, { hasAutomation: true }));
    archiveConfirmedSessionsWithUndo(harness.host, rows, harness.scope);
    const held = lastToast();
    held.onDismiss?.("timeout");
    await waitForFast(() => expect(harness.finishArchive).toHaveBeenCalledTimes(2));
    expect(lastToast()).toBe(held);
  });

  it("hides the session and lets Undo restore it without any Gateway write", async () => {
    const harness = createHarness();
    vi.mocked(showToast).mockClear();
    await archiveSessionWithUndo(harness.host, sessionRow(1), harness.scope);
    expect(harness.beginArchive).toHaveBeenCalledExactlyOnceWith(
      sessionRow(1).key,
      sessionRow(1).sessionId,
    );
    const held = lastToast();
    expect(held.message).toBe(t("sessionsView.sessionArchived"));
    expect(harness.patch).not.toHaveBeenCalled();

    held.onDismiss?.("action");
    held.onAction?.();
    expect(harness.finishArchive).toHaveBeenCalledOnce();
    held.onDismiss?.("timeout");
    window.dispatchEvent(new Event("pagehide"));
    await Promise.resolve();
    expect(harness.patch).not.toHaveBeenCalled();
    expect(harness.request).not.toHaveBeenCalled();
    expect(harness.finishArchive).toHaveBeenCalledOnce();
  });

  it.each(["timeout", "dismiss", "replaced"] as const)(
    "archives once the window closes by %s",
    async (reason) => {
      const harness = createHarness();
      await archiveSessionWithUndo(harness.host, sessionRow(1), harness.scope);
      const held = lastToast();
      held.onDismiss?.(reason);
      held.onDismiss?.(reason);
      expect(isArchiveHeld(sessionRow(1).key)).toBe(false);
      await waitForFast(() => expect(harness.finishArchive).toHaveBeenCalledOnce());
      expect(harness.patch).toHaveBeenCalledExactlyOnceWith(
        sessionRow(1).key,
        { archived: true },
        { agentId: "main", expectedSessionId: sessionRow(1).sessionId },
      );
      held.onAction?.();
      expect(harness.finishArchive).toHaveBeenCalledOnce();
    },
  );

  it("archives held sessions when the page is left before the window closes", async () => {
    const harness = createHarness();
    const rows = [sessionRow(1), sessionRow(2)];
    archiveConfirmedSessionsWithUndo(harness.host, rows, harness.scope);
    window.dispatchEvent(new Event("pagehide"));
    await waitForFast(() => expect(harness.finishArchive).toHaveBeenCalledTimes(2));
    expect(harness.request.mock.calls.map(([, params]) => params)).toEqual([
      { targets: rows.map(sessionTarget), patch: { archived: true } },
    ]);
    lastToast().onDismiss?.("timeout");
    await Promise.resolve();
    expect(harness.request).toHaveBeenCalledOnce();
  });
});

function withCronList(
  harness: ReturnType<typeof createHarness>,
  list: (params: Record<string, unknown>) => Promise<unknown>,
) {
  const original = harness.request.getMockImplementation()!;
  const cronList = vi.fn(list);
  harness.request.mockImplementation(async (method, params, options) =>
    method === "cron.list"
      ? cronList(params as Record<string, unknown>)
      : original(method, params, options),
  );
  return cronList;
}

const cronPage = (...jobs: { id: string; name: string; displayName?: string }[]) => ({
  jobs,
  total: jobs.length,
  offset: 0,
  limit: 10,
  hasMore: false,
  nextOffset: null,
});

function automationFixture(scopes = ["operator.admin"]) {
  const modal = createModalDialogTestFixture();
  onTestFinished(() => modal.cleanup());
  const info = vi.spyOn(console, "info").mockImplementation(() => {});
  onTestFinished(() => info.mockRestore());
  const harness = createHarness({ scopes });
  return { modal, harness };
}

describe("archive confirmation for bound automations", () => {
  it("does not promise automation changes when the archiver lacks administrator access", async () => {
    const { modal, harness } = automationFixture(["operator.write"]);
    withCronList(harness, async () => cronPage({ id: "report", name: "Weekly report" }));
    const row = sessionRow(1, { hasAutomation: true });
    const pending = modal.track(archiveSessionWithUndo(harness.host, row, harness.scope));
    const actions = await waitForConfirmDialogActions();
    expect(document.body.textContent).toContain("may keep running");
    answerConfirmDialog(actions, "cancel");
    await pending;
  });

  it("stops only temporary jobs from the exact creator session", async () => {
    const { modal, harness } = automationFixture();
    const row = { ...sessionRow(1), hasAutomation: true };
    withCronList(harness, async () => ({
      jobs: [
        {
          id: "owned",
          name: "Delivery check",
          lifetime: "temporary",
          sessionRelation: "source",
          retirementRetentionMs: 604800000,
        },
        { id: "target", name: "Reminder", lifetime: "temporary", sessionRelation: "target" },
        { id: "lasting", name: "Digest", lifetime: "lasting", sessionRelation: "source" },
        { id: "legacy", name: "Report", sessionRelation: "source" },
      ],
      total: 4,
    }));
    const pending = modal.track(archiveSessionWithUndo(harness.host, row, harness.scope));
    const actions = await waitForConfirmDialogActions();
    expect(document.body.textContent).toContain(
      "7 days to recover them in Automations before permanent deletion",
    );
    expect(
      Array.from(
        document.querySelectorAll(".bound-automation-cards__row"),
        (item) => item.textContent,
      ),
    ).toEqual([
      "Delivery checkStops now · Temporary",
      "ReminderPauses",
      "DigestPauses",
      "ReportPauses",
    ]);
    answerConfirmDialog(actions, "cancel");
    await pending;
  });

  it.each(["cancel", "confirm"] as const)(
    "honors %s before archiving a chat with bound automations",
    async (decision) => {
      const { modal, harness } = automationFixture();
      const cronList = withCronList(harness, async () =>
        cronPage({ id: "job-1", name: "Nightly digest" }),
      );
      const row = { ...sessionRow(1), hasAutomation: true };
      const pending = modal.track(archiveSessionWithUndo(harness.host, row, harness.scope));
      const actions = await waitForConfirmDialogActions();
      expect(cronList).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionKey: row.key,
          sessionId: row.sessionId,
          sessionAgentId: "main",
          archiveEffects: true,
          includeDisabled: true,
          compact: true,
        }),
      );
      expect(document.body.textContent).toContain("Nightly digest");
      answerConfirmDialog(actions, decision);
      await pending;
      if (decision === "confirm") {
        await endArchiveUndoWindow(harness);
      }
      expect(harness.patch).toHaveBeenCalledTimes(decision === "confirm" ? 1 : 0);
    },
  );

  it("keeps the no-dialog archive for conversations without automations", async () => {
    const harness = createHarness();
    const cronList = withCronList(harness, async () => cronPage());
    await archiveSessionWithUndo(harness.host, sessionRow(1), harness.scope);
    await endArchiveUndoWindow(harness);
    expect(cronList).not.toHaveBeenCalled();
    expect(harness.patch).toHaveBeenCalledOnce();
    expect(document.body.querySelector("openclaw-modal-dialog")).toBeNull();
  });

  it("still warns when automation names cannot be read", async () => {
    const { modal, harness } = automationFixture();
    withCronList(harness, async () => {
      throw new Error("cron unavailable");
    });
    const pending = modal.track(
      archiveSessionWithUndo(
        harness.host,
        { ...sessionRow(1), hasAutomation: true },
        harness.scope,
      ),
    );
    const actions = await waitForConfirmDialogActions();
    expect(document.body.textContent).toContain(t("sessionsView.automationPauseUnlisted"));
    answerConfirmDialog(actions, "cancel");
    await pending;
    expect(harness.patch).not.toHaveBeenCalled();
  });

  it("reviews the parent alone before pausing a temporary check created in its child", async () => {
    const { modal, harness } = automationFixture();
    const root = gatewayRow(0, { hasAutomation: true });
    const child = gatewayRow(1, { parentSessionKey: root.key, hasAutomation: true });
    prepareArchiveTree(harness, [root, child]);
    withCronList(harness, async ({ sessionKey }) => ({
      jobs: [
        {
          id: "check",
          name: "Child report",
          lifetime: "temporary",
          sessionRelation: sessionKey === child.key ? "source" : "target",
        },
      ],
      total: 1,
    }));
    const pending = modal.track(
      confirmSessionArchive(
        { ...sessionRow(0), hasArchiveDescendants: true, hasAutomation: true },
        harness.scope,
        () => true,
      ),
    );
    const tree = await waitForConfirmDialogActions();
    expect(document.body.textContent).toContain("Stops now · Temporary");
    answerConfirmDialog(tree, "alternative");
    await waitForFast(() =>
      expect(document.body.textContent).toContain("This session’s automations will pause."),
    );
    expect(document.body.textContent).not.toContain("Stops now · Temporary");
    answerConfirmDialog(await waitForConfirmDialogActions(), "cancel");
    await expect(pending).resolves.toBeNull();
  });

  it("adds bound automations to the nested archive choice", async () => {
    const { modal, harness } = automationFixture();
    const root = gatewayRow(0);
    const child = gatewayRow(1, { parentSessionKey: root.key, hasAutomation: true });
    prepareArchiveTree(harness, [root, child]);
    const cronList = withCronList(harness, async () =>
      cronPage(
        { id: "job-2", name: "child-report", displayName: "Child report" },
        { id: "job-3", name: "Weekly backup" },
      ),
    );
    const pending = modal.track(
      confirmSessionArchive(
        { ...sessionRow(0), hasArchiveDescendants: true },
        harness.scope,
        () => true,
      ),
    );
    const actions = await waitForConfirmDialogActions();
    expect(cronList).toHaveBeenCalledOnce();
    expect(cronList).toHaveBeenCalledWith(expect.objectContaining({ sessionKey: child.key }));
    expect(document.body.textContent).toContain(
      "Automations are bound to 1 of these conversations.",
    );
    expect(
      Array.from(
        document.body.querySelectorAll(".bound-automation-cards__row"),
        (row) => row.textContent,
      ),
    ).toEqual(["Child report", "Weekly backup"]);
    expect(actions.textContent).toContain("Archive all (2)");
    answerConfirmDialog(actions, "cancel");
    await expect(pending).resolves.toBeNull();
  });
});

function restoreFixture() {
  const { harness } = automationFixture();
  const row = sessionRow(1, { archived: true });
  const restored = { ...row, archived: false };
  harness.patch.mockImplementationOnce(async (key) => ({ ok: true, key, entry: restored }));
  const review = async () => {
    await patchSession(harness.host, row, { archived: false }, harness.scope);
    expect(harness.request).not.toHaveBeenCalled();
    lastToast().onAction?.();
  };
  const open = async () => {
    await review();
    const actions = await waitForConfirmDialogActions();
    const boxes = Array.from(document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'));
    expect(boxes.some((box) => box.checked)).toBe(false);
    return { actions, boxes };
  };
  return { row, restored, request: harness.request, review, open };
}

describe("confirmed automation outcomes", () => {
  it.each([
    {
      name: "off but not updated",
      enabled: false,
      failures: { enabled: 0, disabled: 1, unknown: 0 },
      messages: ["Some automations are off, but couldn’t be updated. Check them in Automations."],
    },
    {
      name: "still on",
      enabled: true,
      failures: { enabled: 1, disabled: 1, unknown: 0 },
      messages: ["Still on: “Nightly check”. Scheduled runs continue."],
    },
    { name: "settled", enabled: false, failures: undefined, messages: [] },
  ])("shows at most one archive notice when a job is $name", async (row) => {
    const { request, scope } = createHarness();
    const { key, sessionId } = sessionRow(0);
    const job = Object.assign(createCronJob("check", "Nightly check", { enabled: row.enabled }), {
      canManage: true,
      lifetime: "temporary",
    });
    request.mockImplementation(async (method) => {
      if (method === "sessions.describe") {
        return { session: { archived: true, sessionId } };
      }
      assert(method === "cron.list");
      return { jobs: [job], total: 1 };
    });
    vi.mocked(showToast).mockClear();
    await reportArchivedAutomations(
      scope,
      [{ key, sessionId, hasAutomation: true }],
      row.failures
        ? { status: "failed", reason: "update", paused: 0, skipped: 0, failures: row.failures }
        : { status: "completed", paused: 0, retired: 1 },
    );
    expect(vi.mocked(showToast).mock.calls.map(([toast]) => toast.message)).toEqual(row.messages);
  });

  function failedPause(...ids: string[]) {
    const { request, scope } = createHarness();
    const jobs = ids.map((id) =>
      Object.assign(createCronJob(id, "Nightly check"), {
        canManage: true,
        configRevision: "reviewed",
      }),
    );
    const silent = new Set<string>();
    const edited = new Set<string>();
    const unreadable = new Set<string>();
    request.mockImplementation(async (method, params) => {
      if (unreadable.has(method)) {
        throw new Error("connection closed");
      }
      if (method === "sessions.describe") {
        assert(params && typeof params === "object" && "key" in params);
        const row = [sessionRow(0), sessionRow(1)].find(({ key }) => key === params.key);
        return { session: { archived: true, sessionId: row?.sessionId } };
      }
      if (method === "cron.list") {
        assert(params && typeof params === "object" && "sessionId" in params);
        const listed = jobs.filter(
          ({ id }) => !id.startsWith("session-") || id === params.sessionId,
        );
        return { jobs: listed.map((job) => ({ ...job })), total: listed.length };
      }
      assert(params && typeof params === "object" && "id" in params);
      const job = jobs.find(({ id }) => id === params.id);
      if (!job || silent.has(job.id)) {
        throw new Error("no answer");
      }
      if (method === "cron.update") {
        expect(params).toMatchObject({ patch: { enabled: false } });
        if (edited.has(job.id)) {
          job.configRevision = "edited";
          throw new Error("changed");
        }
        job.enabled = false;
      }
      return { ...job };
    });
    const archive = (index: number) => {
      const { key, sessionId } = sessionRow(index);
      const label = `Chat ${index}`;
      return reportArchivedAutomations(scope, [{ key, sessionId, label, hasAutomation: true }], {
        status: "failed",
        reason: "update",
        paused: 0,
        skipped: 0,
        failures: { enabled: ids.length, disabled: 0, unknown: 0 },
      });
    };
    vi.mocked(showToast).mockClear();
    return { archive, silent, edited, unreadable, jobs };
  }

  it("doesn't claim an automation is on when nobody answered, and pauses it on Try again", async () => {
    const { archive, silent, edited, unreadable, jobs } = failedPause("lost", "changed");
    Object.assign(jobs[1]!, { name: "Weekly report" });
    await archive(0);
    expect(lastToast()).toMatchObject({ actionLabel: "Pause" });
    silent.add("lost");
    edited.add("changed");
    lastToast().onAction?.();
    await waitForFast(() => expect(showToast).toHaveBeenCalledTimes(3));
    const [, unknown, on] = vi.mocked(showToast).mock.calls.map(([toast]) => toast);
    expect(unknown).toMatchObject({
      message: "Couldn’t confirm whether these automations are paused: “Nightly check”.",
      actionLabel: "Try again",
      actionTargets: ["“Nightly check”", "Chat 0"],
    });
    expect(on).toMatchObject({
      message: "Still on: “Weekly report”. Scheduled runs continue.",
      actionLabel: "Pause",
      actionTargets: ["“Weekly report”", "Chat 0"],
    });
    silent.clear();
    unreadable.add("cron.list");
    unknown?.onAction?.();
    await waitForFast(() => expect(showToast).toHaveBeenCalledTimes(4));
    expect(lastToast()).toMatchObject({
      message: "Couldn’t load this chat’s automations.",
      actionLabel: "Try again",
      actionTargets: ["“Nightly check”", "Chat 0"],
    });
    unreadable.clear();
    lastToast().onAction?.();
    await waitForFast(() => expect(lastToast()).toMatchObject({ severity: "success" }));
    expect(jobs.map(({ enabled }) => enabled)).toEqual([false, true]);
  });

  it("keeps the notice of each archived chat when their automations share a name", async () => {
    const ids = [0, 1].map((index) => sessionRow(index).sessionId ?? "");
    const { archive, jobs } = failedPause(...ids);
    await archive(0);
    await archive(1);
    await archive(1);
    const [first, second, repeated] = vi.mocked(showToast).mock.calls.map(([toast]) => toast);
    expect(second?.message).toBe(first?.message);
    expect([first?.description, second?.description]).toEqual(["Chat 0", "Chat 1"]);
    expect([first?.actionTargets, second?.actionTargets]).toEqual([
      ["“Nightly check”", "Chat 0"],
      ["“Nightly check”", "Chat 1"],
    ]);
    expect(second?.dedupeKey).not.toBe(first?.dedupeKey);
    expect(repeated?.dedupeKey).toBe(second?.dedupeKey);
    second?.onAction?.();
    await waitForFast(() => expect(lastToast()).toMatchObject({ severity: "success" }));
    expect(jobs.map(({ enabled }) => enabled)).toEqual([true, false]);
  });

  it.each([
    { during: "cron.list", writes: [] },
    { during: "cron.get", writes: ["first"] },
  ])("stops pausing silently when someone else signs in during $during", async (row) => {
    const { request, scope } = createHarness();
    const jobs = ["first", "second"].map((id) =>
      Object.assign(createCronJob(id, id), { canManage: true, configRevision: "reviewed" }),
    );
    const target = sessionTarget(sessionRow(0));
    const writes: string[] = [];
    request.mockImplementation(async (method, params) => {
      if (method === row.during) {
        Object.assign(scope.gateway, { connectionRevision: 2 });
      }
      if (method === "sessions.describe") {
        return { session: { archived: true, sessionId: sessionRow(0).sessionId } };
      }
      if (method === "cron.list") {
        return { jobs, total: jobs.length };
      }
      assert(params && typeof params === "object" && "id" in params);
      if (method === "cron.update") {
        writes.push(String(params.id));
        throw new Error("unavailable");
      }
      return jobs.find((job) => job.id === params.id);
    });
    vi.mocked(showToast).mockClear();
    await reportArchivedAutomations(
      scope,
      [{ key: target.key, sessionId: sessionRow(0).sessionId, hasAutomation: true }],
      {
        status: "failed",
        reason: "update",
        paused: 0,
        skipped: 0,
        failures: { enabled: 2, disabled: 0, unknown: 0 },
      },
      undefined,
      new Set(["first", "second"]),
    );
    expect(writes).toEqual(row.writes);
    expect(showToast).not.toHaveBeenCalled();
  });

  it.each([1, 2])("retries the review after a restore when %i reads fail", async (failures) => {
    const { request, review } = restoreFixture();
    const job = Object.assign(createCronJob("report", "Weekly report", { enabled: false }), {
      sessionRelation: "source",
    });
    let reads = 0;
    request.mockImplementation(async (method) => {
      assert(method === "cron.list");
      reads++;
      if (reads <= failures) {
        throw new Error("connection closed");
      }
      return { jobs: [job], total: 1 };
    });
    await review();
    if (failures === 2) {
      await waitForFast(() =>
        expect(lastToast()).toMatchObject({
          severity: "warning",
          message: "Couldn’t load this chat’s automations.",
          actionLabel: "Try again",
        }),
      );
      expect(reads).toBe(2);
      lastToast().onAction?.();
    }
    const actions = await waitForConfirmDialogActions();
    expect(document.body.textContent).toContain("Weekly report");
    expect(reads).toBe(failures + 1);
    answerConfirmDialog(actions, "cancel");
    await nextFrame();
  });

  it("resumes only selected jobs and retries only a verified failure after a lost reply", async () => {
    const { request, restored, open } = restoreFixture();
    const jobs = ["Digest", "Calendar", "Report", "Leave paused"].map((name) =>
      Object.assign(createCronJob(name, name, { enabled: false }), { sessionRelation: "source" }),
    );
    const writes: string[] = [];
    request.mockImplementation(async (method, params) => {
      if (method === "sessions.list") {
        return { sessions: [restored] };
      }
      if (method === "cron.list") {
        return { jobs: structuredClone(jobs), total: jobs.length };
      }
      assert(method === "cron.update" && params && typeof params === "object" && "id" in params);
      const job = jobs.find((item) => item.id === params.id);
      assert(job);
      writes.push(job.id);
      if (job.id === "Report" && writes.length === 3) {
        throw new Error("busy");
      }
      job.enabled = true;
      if (job.id === "Calendar") {
        throw new Error("lost acknowledgement");
      }
      return job;
    });
    const { actions, boxes } = await open();
    expect(boxes).toHaveLength(4);
    for (const box of boxes.slice(0, 3)) {
      box.click();
    }
    await waitForFast(() => expect(boxes.filter((box) => box.checked)).toHaveLength(3));
    expect(writes).toEqual([]);
    answerConfirmDialog(actions, "confirm");
    await waitForFast(() => expect(document.body.textContent).toContain("Retry failed"));
    expect(document.body.textContent).toContain("Digest — Resumed");
    expect(document.body.textContent).toContain("Calendar — Already enabled");
    expect(document.body.textContent).toContain("Report — Still paused");
    answerConfirmDialog(await waitForConfirmDialogActions(), "confirm");
    await waitForFast(() => expect(writes).toHaveLength(4));
    expect(writes).toEqual(["Digest", "Calendar", "Report", "Report"]);
    await waitForFast(() => expect(lastToast().message).toContain("Report — Resumed"));
    expect(jobs.map((job) => job.enabled)).toEqual([true, true, true, false]);
  });

  it.each(["cancel", "changed", "reassigned", "transferred", "rearchived", "confirm"])(
    "requires explicit current consent to resume: %s",
    async (decision) => {
      const { request, row, restored, open } = restoreFixture();
      const job = {
        ...createCronJob("report", "Weekly report", { enabled: false }),
        sessionRelation: "source",
      };
      const changes = new Map<string, Partial<typeof job>>([
        ["changed", { configRevision: "changed" }],
        ["reassigned", { sessionRelation: "target" }],
        ["transferred", { ownerProfileId: "another-owner" }],
      ]);
      let reads = 0;
      request.mockImplementation(async (method, params) => {
        if (method === "cron.list") {
          if (
            decision === "confirm" &&
            typeof params === "object" &&
            params !== null &&
            "offset" in params &&
            params.offset === 0
          ) {
            return {
              jobs: [{ ...job, id: "first", sessionRelation: "target" }],
              total: 4,
              hasMore: true,
              nextOffset: 1,
              snapshotRevision: "same",
            };
          }
          reads++;
          return {
            total: decision === "confirm" ? 4 : 3,
            snapshotRevision: "same",
            jobs: [
              reads === 2 ? { ...job, ...changes.get(decision) } : job,
              { ...job, id: "other", sessionRelation: "target" },
              { ...job, id: "retired", state: { retiredAtMs: 123 } },
            ],
          };
        }
        if (method === "sessions.list") {
          return { sessions: [decision === "rearchived" ? row : restored] };
        }
        return { ...job, enabled: true };
      });
      const { actions, boxes } = await open();
      expect(boxes).toHaveLength(1);
      boxes[0]?.click();
      await waitForFast(() => expect(boxes[0]?.checked).toBe(true));
      const before = lastToast();
      answerConfirmDialog(actions, decision === "cancel" ? "cancel" : "confirm");
      if (decision === "cancel") {
        await nextFrame();
      } else {
        await waitForFast(() => expect(lastToast()).not.toBe(before));
      }
      expect(request.mock.calls.filter(([method]) => method === "cron.update")).toEqual(
        decision === "confirm"
          ? [
              [
                "cron.update",
                {
                  id: job.id,
                  expectedConfigRevision: job.configRevision,
                  patch: { enabled: true },
                },
              ],
            ]
          : [],
      );
    },
  );
});
