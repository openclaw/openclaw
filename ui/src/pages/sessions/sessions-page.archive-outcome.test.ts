/* @vitest-environment jsdom */
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type {
  SessionsPatchManyParams,
  SessionsPatchManyResult,
} from "../../../../packages/gateway-protocol/src/schema/sessions-patch.js";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { GatewaySessionRow } from "../../api/types.ts";
import { createGatewayDeferredIntents } from "../../app/gateway-store.deferred-intents.ts";
import * as confirmDialog from "../../components/confirm-dialog.ts";
import { sessionRequest as mockSessionRequests } from "../../lib/sessions/hydration-family.test-support.ts";
import type { SessionPatchResult } from "../../lib/sessions/patch.ts";
import { sessionsResult } from "../../lib/sessions/session-capability.test-support.ts";
import "../../lib/toast-host.tsx";
import { closeArchiveUndoToast } from "../../test-helpers/archive-undo-window.ts";
import {
  gatewayHelloForMethods,
  SESSION_MUTATION_TEST_METHODS,
} from "../../test-helpers/gateway-methods.ts";
import {
  answerConfirmDialog,
  createModalDialogTestFixture,
  waitForConfirmDialogActions,
} from "../../test-helpers/modal-dialog.ts";
import { openSubmenu, selectMenuValue, settleSessionMenu } from "../../test-helpers/session-menu.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { waitForFast } from "../../test-helpers/wait-for.ts";
import {
  createLiveSessionContext,
  createPage,
  createRenderedPage,
  liveSessions,
  openRowMenu,
  selectRows,
  sessionRow,
  type TestSessionsPage,
} from "./sessions-page.test-support.ts";

const target: GatewaySessionRow = {
  key: "agent:main:archive-target",
  sessionId: "original-session",
  kind: "direct",
  label: "Archive target",
  pinned: true,
};
const patched: SessionPatchResult = {
  ok: true,
  path: "",
  key: target.key,
  entry: { sessionId: target.sessionId!, archivedAt: 1 },
};

async function setup(initial = target, selection = false) {
  let rows = [initial];
  const started = createDeferred();
  const pending = createDeferred<SessionPatchResult>();
  const request = mockSessionRequests({
    "sessions.list": () => sessionsResult(rows, selection ? 2 : 1),
    "sessions.patch": () => {
      started.resolve();
      return pending.promise;
    },
  });
  const client = { request } as unknown as GatewayBrowserClient;
  const { connection: gateway, sessions, context } = createLiveSessionContext(client);
  const subscribe = vi.spyOn(sessions, "subscribeList");
  const patches = () => request.mock.calls.filter(([method]) => method === "sessions.patch");
  const page = selection
    ? await createRenderedPage(context, sessionsResult(rows, 1), "all")
    : await createPage(context);
  const toast = document.createElement("openclaw-toast-host");
  if (!selection) {
    document.body.append(toast);
    await sessions.refresh();
  }
  const undo = () => toast.querySelector<HTMLButtonElement>(".app-toast__action");
  return {
    client,
    gateway,
    pending,
    started,
    request,
    patches,
    page,
    toast,
    undo,
    replace: async (next: GatewaySessionRow) => {
      rows = [next];
      await sessions.refreshList({ ...subscribe.mock.calls[0]![0], force: true });
      await page.updateComplete;
    },
  };
}

function attachDeferredOwner(fixture: Awaited<ReturnType<typeof setup>>) {
  const { page, client, gateway } = fixture;
  Object.assign(client, { recoveryScope: "page-archive", recoveryScopeReady: true });
  const owner = createGatewayDeferredIntents({
    snapshot: () => page.context.gateway.snapshot,
    connectionRevision: () => 0,
    isStopped: () => false,
    publish: (patch) => gateway.emit(patch),
  });
  Object.assign(page.context.gateway, { defer: owner.defer });
  onTestFinished(() => owner.discard());
  return owner;
}

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe("Sessions archive outcome lifetime", () => {
  it("holds a page archive behind Undo and restores its row without a write", async () => {
    const { page, patches, toast, undo } = await setup();
    await page.archive(target);
    await waitForFast(() => expect(undo()).not.toBeNull());
    expect(toast.querySelector(".app-toast__message")?.textContent).toBe("Session archived");
    expect(toast.querySelector(".app-toast")?.classList.contains("app-toast--error")).toBe(false);
    await waitForSolid(() => expect(page.result?.sessions).toEqual([]));
    undo()!.click();
    await waitForSolid(() =>
      expect(page.result?.sessions.map((row) => row.key)).toEqual([target.key]),
    );
    expect(patches()).toHaveLength(0);
  });

  it.each(["archive", "unarchive", "delete"] as const)(
    "queues offline page %s without issuing an RPC until reconnect",
    async (action) => {
      const initial = { ...target, pinned: false, archived: action === "unarchive" };
      const fixture = await setup(initial);
      const { page, gateway, request } = fixture;
      const owner = attachDeferredOwner(fixture);
      let serverRow: GatewaySessionRow | null = initial;
      request.mockImplementation(
        mockSessionRequests({
          "sessions.list": () => sessionsResult(serverRow ? [serverRow] : []),
          "sessions.patch": (params) => {
            serverRow = { ...initial, ...(params as Partial<GatewaySessionRow>) };
            return { ...patched, entry: serverRow };
          },
          "sessions.delete": () => {
            serverRow = null;
            return { ok: true, key: initial.key, deleted: true, archived: [] };
          },
        }),
      );
      const before = request.mock.calls.length;
      gateway.emit({ phase: "reconnecting" });
      if (action === "archive") {
        await page.archive(initial);
        await closeArchiveUndoToast();
        await vi.waitFor(() => expect(page.context.gateway.snapshot.deferredIntentCount).toBe(1));
      } else if (action === "unarchive") {
        await page.patchSession(initial.key, { archived: false }, undefined, initial.sessionId, {
          sessionScope: true,
        });
      } else {
        const modal = createModalDialogTestFixture();
        onTestFinished(() => modal.cleanup());
        const deletion = modal.track(page.deleteSessionFromMenu(initial));
        const dialog = await waitForConfirmDialogActions();
        answerConfirmDialog(dialog, "confirm");
        await deletion;
      }
      expect(page.context.gateway.snapshot.deferredIntentCount).toBe(1);
      expect(request.mock.calls).toHaveLength(before);
      if (action === "archive") {
        await page.forkSession(initial.key);
        await expect(
          page.patchSession(initial.key, { model: "unavailable-offline" }),
        ).resolves.toMatchObject({
          status: "failed",
        });
        expect(request.mock.calls).toHaveLength(before);
        expect(page.context.gateway.snapshot.deferredIntentCount).toBe(1);
      }
      gateway.emit({ phase: "connected" });
      await owner.flush();
      const writes = request.mock.calls.filter(
        ([method]) => method === "sessions.patch" || method === "sessions.delete",
      );
      expect(writes).toHaveLength(1);
      expect(writes[0]?.[1]).toMatchObject({
        key: initial.key,
        expectedSessionId: initial.sessionId,
      });
      expect(serverRow).toEqual(
        action === "delete" ? null : expect.objectContaining({ archived: action === "archive" }),
      );
    },
  );

  it.each([false, true])(
    "settles a patch selection only for its session (replaced=%s)",
    async (replaced) => {
      const successor = { ...target, sessionId: "successor-session", label: "Replacement work" };
      const fixture = await setup(target, true);
      const { page, pending, started, patches, gateway } = fixture;
      const checkbox = () =>
        page.querySelector<HTMLInputElement>('.session-data-row input[type="checkbox"]')!;
      checkbox().click();
      await page.updateComplete;
      const completion = page.patchSession(
        target.key,
        { archived: true },
        undefined,
        target.sessionId,
      );
      try {
        await started.promise;
        expect(patches()[0]?.[1]).toMatchObject({
          key: target.key,
          expectedSessionId: target.sessionId,
          archived: true,
        });
        if (replaced) {
          await fixture.replace(successor);
          expect(page.selectedSessions.size).toBe(0);
          checkbox().click();
          await page.updateComplete;
          expect(page.selectedSessions.get(target.key)?.sessionId).toBe(successor.sessionId);
        }
        pending.resolve(patched);
        expect(await completion).toBe("completed");
        await page.updateComplete;
        expect(checkbox().checked).toBe(replaced);
        expect(page.selectedSessions.get(target.key)?.sessionId).toBe(
          replaced ? successor.sessionId : undefined,
        );
        if (replaced) {
          expect(page.result?.sessions).toMatchObject([successor]);
        }
        expect(gateway.setSessionKey).not.toHaveBeenCalled();
      } finally {
        pending.resolve(patched);
        await completion;
      }
    },
  );

  it.each(["navigation", "reconnect", "failure"] as const)(
    "settles a held page archive across %s",
    async (event) => {
      const fixture = await setup();
      const { page, pending, patches, undo } = fixture;
      await page.archive(target);
      await waitForSolid(() => expect(undo()).not.toBeNull());
      expect(patches()).toHaveLength(0);
      if (event === "navigation") {
        page.remove();
      } else if (event === "reconnect") {
        fixture.gateway.emit({ phase: "reconnecting", client: null });
        fixture.gateway.emit({ phase: "connected", client: fixture.client });
      }
      await closeArchiveUndoToast();
      if (event === "reconnect") {
        // Accepted edge: a retired connection drops the held archive and the row returns.
        await waitForSolid(() =>
          expect(page.result?.sessions.map((row) => row.key)).toEqual([target.key]),
        );
        expect(patches()).toHaveLength(0);
        return;
      }
      await vi.waitFor(() => expect(patches()).toHaveLength(1));
      expect(patches()[0]![1]).toMatchObject({
        key: target.key,
        archived: true,
        expectedSessionId: target.sessionId,
      });
      if (event === "failure") {
        const failure = new Error("Archive unavailable");
        pending.reject(failure);
        await waitForFast(() => {
          const alerts = page.querySelectorAll('[role="alert"]');
          expect(alerts).toHaveLength(1);
          expect(alerts[0]?.textContent).toContain(failure.message);
        });
        await waitForSolid(() =>
          expect(page.result?.sessions.map((row) => row.key)).toEqual([target.key]),
        );
      } else {
        pending.resolve(patched);
        await vi.waitFor(() => expect(fixture.toast.querySelector(".app-toast")).toBeNull());
      }
      expect(patches()).toHaveLength(1);
      expect(fixture.gateway.setSessionKey).not.toHaveBeenCalled();
    },
  );
});

async function setupTree(childCount: number, active = false) {
  const modal = createModalDialogTestFixture();
  const makeRow = (name: string, extra: Partial<GatewaySessionRow> = {}): GatewaySessionRow => ({
    key: `agent:main:${name}`,
    sessionId: `captured-${name}-session`,
    kind: "direct",
    sharingRole: "owner",
    ...extra,
  });
  const root = makeRow("tree-outcome", { hasActiveRun: active });
  const rows = [
    root,
    ...Array.from({ length: childCount }, (_, index) =>
      makeRow(`tree-child-${index}`, { parentSessionKey: root.key }),
    ),
  ];
  root.childSessions = rows.slice(1).map((row) => row.key);
  const serverRows = structuredClone(rows);
  const failed = rows[1]!;
  const failureMessage = "Child placement changed after confirmation";
  const error = { code: "INVALID_REQUEST" as const, message: failureMessage };
  const pending = createDeferred<SessionsPatchManyResult>();
  const dispatched = createDeferred<SessionsPatchManyParams>();
  const restored = createDeferred<SessionsPatchManyParams>();
  const batches: SessionsPatchManyParams[] = [];
  const batchResult = (params: SessionsPatchManyParams): SessionsPatchManyResult => ({
    outcomes: params.targets.map(({ key, agentId }) =>
      params.patch.archived === true && key === failed.key
        ? { ok: false, key, agentId, error }
        : { ok: true, key, agentId },
    ),
  });
  const request = mockSessionRequests({
    "sessions.subscribe": () => ({ subscribed: true }),
    "sessions.describe": () => ({ session: structuredClone(serverRows[0]) }),
    "sessions.list": (raw) => {
      const query = raw as { spawnedBy?: string } | undefined;
      const visible = query?.spawnedBy
        ? serverRows.filter((row) => row.parentSessionKey === query.spawnedBy)
        : serverRows;
      return { ...sessionsResult(structuredClone(visible), 1), hasMore: false, nextOffset: null };
    },
    "sessions.patchMany": async (raw) => {
      const params = raw as SessionsPatchManyParams;
      const archived = params.patch.archived;
      if (typeof archived !== "boolean") {
        throw new Error("Expected an archive or restore patch");
      }
      batches.push(params);
      if (batches.length === 1) {
        dispatched.resolve(params);
      }
      const result = batches.length === 1 ? await pending.promise : batchResult(params);
      const successful = new Set(
        result.outcomes.flatMap((outcome) => (outcome.ok ? [outcome.key] : [])),
      );
      for (const row of serverRows) {
        if (successful.has(row.key)) {
          row.archived = archived;
        }
      }
      if (!archived) {
        restored.resolve(params);
      }
      return result;
    },
    "sessions.patch": () => {
      serverRows[0]!.archived = true;
      return {
        ok: true,
        key: root.key,
        path: "",
        entry: { sessionId: root.sessionId, archivedAt: 1 },
      };
    },
  });
  const client = { request } as unknown as GatewayBrowserClient;
  const { connection: gateway, sessions, context } = createLiveSessionContext(client);
  const page = await createPage(context);
  const toast = document.createElement("openclaw-toast-host");
  document.body.append(toast);
  onTestFinished(async () => {
    pending.resolve({ outcomes: [] });
    page.remove();
    await modal.cleanup();
    sessions.dispose();
    toast.remove();
  });
  await sessions.refresh();
  const archive = () => modal.track(page.archive(root, true));
  const undo = () => toast.querySelector<HTMLButtonElement>(".app-toast__action");
  const confirmTree = async () => {
    const operation = archive();
    const actions = await waitForConfirmDialogActions();
    answerConfirmDialog(actions, "confirm");
    await operation;
    await waitForSolid(() => {
      expect(toast.textContent).toContain("Archived " + rows.length + " sessions");
      expect(undo()).not.toBeNull();
    });
    expect(batches).toHaveLength(0);
  };
  return {
    root,
    rows,
    failed,
    failureMessage,
    pending,
    dispatched,
    batchResult,
    restored,
    batches,
    client,
    gateway,
    page,
    toast,
    archive,
    confirmTree,
    patches: () => request.mock.calls.filter(([method]) => method === "sessions.patch"),
    undo,
  };
}

describe("Sessions page confirmed tree archive outcomes", () => {
  it("archives only the running parent without a second confirmation", async () => {
    const { archive, patches, batches, root } = await setupTree(1, true);
    const operation = archive();
    const actions = await waitForConfirmDialogActions();
    expect(document.body.textContent).toContain("This selection contains active work.");
    answerConfirmDialog(actions, "alternative");
    await operation;
    expect(patches()).toHaveLength(0);
    await closeArchiveUndoToast();
    await waitForSolid(() => expect(patches()).toHaveLength(1));
    expect(document.body.querySelector("openclaw-modal-dialog")).toBeNull();
    expect(batches).toEqual([]);
    expect(patches()[0]?.[1]).toMatchObject({
      key: root.key,
      expectedSessionId: root.sessionId,
      archived: true,
    });
  });

  it("finishes a held tree's chunks after navigation and exposes its partial failure", async () => {
    const fixture = await setupTree(100);
    await fixture.confirmTree();
    fixture.page.remove();
    await closeArchiveUndoToast();
    const first = await fixture.dispatched.promise;
    expect(first.targets).toHaveLength(100);
    fixture.pending.resolve(fixture.batchResult(first));
    await waitForSolid(() => expect(fixture.toast.textContent).toContain(fixture.failureMessage));
    expect(fixture.batches.map((batch) => batch.targets.length)).toEqual([100, 1]);
    expect(fixture.batches[1]?.targets[0]?.key).toBe(fixture.root.key);
    expect(fixture.gateway.setSessionKey).not.toHaveBeenCalled();
  });

  it("cancels a held tree through Undo without any write", async () => {
    const fixture = await setupTree(2);
    await fixture.confirmTree();
    fixture.undo()!.click();
    await waitForSolid(() =>
      expect(fixture.page.result?.sessions.map((row) => row.key)).toEqual(
        fixture.rows.map((row) => row.key),
      ),
    );
    expect(fixture.batches).toHaveLength(0);
    expect(fixture.gateway.setSessionKey).not.toHaveBeenCalled();
  });
});

describe("sessions command outcomes", () => {
  it("recovers personal visibility after showing its failure once and refreshing", async () => {
    const pending = createDeferred<{ ok: boolean }>();
    const failure = new Error("Personal visibility unavailable. Try again.");
    let fail = true;
    const row = sessionRow("personal-retry", { hiddenFromInvolvingMe: true });
    const { request, connection, context } = liveSessions({
      "sessions.list": () => sessionsResult([{ ...row, hiddenFromInvolvingMe: fail }], 1),
      "sessions.describe": () => ({ session: { ...row, hiddenFromInvolvingMe: fail } }),
      "sessions.setInvolvement": () => (fail ? pending.promise : { ok: true }),
      "sessions.subscribe": () => ({ subscribed: true }),
      "users.list": () => ({ profiles: [] }),
    });
    connection.emit({
      hello: {
        ...gatewayHelloForMethods(
          [...SESSION_MUTATION_TEST_METHODS, "sessions.setInvolvement"],
          ["operator.read"],
        ),
        policy: { hasMultipleSessionSharingIdentities: true },
      },
    });
    const refreshList = vi.spyOn(context.sessions, "refreshList");
    const page = await createRenderedPage(context, sessionsResult([row], 1));
    const menu = await openRowMenu(page, row);
    await openSubmenu(menu, "Advanced");
    const item = menu.querySelector('[value="toggle-involving-me"]')!;
    expect(item.textContent).toContain("Show in Involving me");
    expect(item.hasAttribute("disabled")).toBe(false);
    await selectMenuValue(menu, "toggle-involving-me");
    await waitForFast(() => expect(page.textContent).toContain("Working"));
    await vi.waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        "sessions.setInvolvement",
        expect.objectContaining({
          key: row.key,
          expectedSessionId: row.sessionId,
          hidden: false,
        }),
      ),
    );
    const projected = await openRowMenu(page, row);
    await openSubmenu(projected, "Advanced");
    expect(projected.querySelector('[value="toggle-involving-me"]')?.textContent).toContain(
      "Hide from Involving me",
    );
    pending.reject(failure);
    await waitForFast(() => {
      const alerts = page.querySelectorAll('[role="alert"]');
      expect([...alerts].map((alert) => alert.textContent)).toEqual([failure.message]);
      expect(page.textContent).not.toContain("Working");
    });

    expect(page.result?.sessions[0]?.hiddenFromInvolvingMe).toBe(true);
    const refreshCalls = refreshList.mock.calls.length;
    page.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!.click();
    await waitForFast(() => {
      expect(refreshList).toHaveBeenCalledTimes(refreshCalls + 1);
      expect(page.querySelector('[role="alert"]')).toBeNull();
    });
    page.onSortChange("key", "asc");
    await page.updateComplete;
    expect(page.querySelector('[role="alert"]')).toBeNull();
    fail = false;
    expect(projected.querySelector('[value="toggle-involving-me"]')?.textContent).toContain(
      "Show in Involving me",
    );
    await selectMenuValue(projected, "toggle-involving-me");
    await waitForFast(() => expect(refreshList).toHaveBeenCalledTimes(refreshCalls + 2));
    expect(page.result?.sessions[0]?.hiddenFromInvolvingMe).toBe(false);
    expect(request.mock.calls.some(([method]) => method === "sessions.patch")).toBe(false);
  });

  it("keeps a failed roster refresh visible after a successful deletion", async () => {
    const row = sessionRow("delete-refresh");
    const failure = new Error("Roster refresh unavailable. Try again.");
    let deleted = false;
    let refreshFails = false;
    const { context } = liveSessions({
      "sessions.list": () => {
        if (refreshFails) {
          throw failure;
        }
        return sessionsResult(deleted ? [] : [row], 1);
      },
      "sessions.delete": () => {
        deleted = true;
        refreshFails = true;
        return { deleted: true };
      },
    });
    const page = await createRenderedPage(context, sessionsResult([row], 1), "all");
    await waitForFast(() => expect(page.loading).toBe(false));
    selectRows(page, row);
    vi.spyOn(confirmDialog, "showConfirmDialog").mockResolvedValue(true);
    expect(await page.deleteSelected()).toBe("completed");
    await waitForFast(() =>
      expect(page.querySelector('[role="alert"]')?.textContent ?? "").toContain(failure.message),
    );

    refreshFails = false;
    page.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!.click();
    await waitForFast(() => expect(page.querySelector('[role="alert"]')).toBeNull());
  });

  // Keyboard focus must survive a confirmed roster removal: the menu's trigger row
  // unmounts, so focus hands off to the next/previous surviving row or a stable
  // roster control instead of falling to the body (issue #127326).
  describe("roster focus handoff", () => {
    async function mountRoster(
      rows: GatewaySessionRow[],
      statusFilter: "active" | "archived",
      deleteImpl?: (key: string) => unknown,
    ) {
      let current = [...rows];
      const { context } = liveSessions({
        "sessions.list": () => sessionsResult(current, current.length),
        "sessions.subscribe": () => ({ subscribed: true }),
        "sessions.delete": (params) => {
          const key = (params as { key: string }).key;
          if (deleteImpl) {
            return deleteImpl(key);
          }
          current = current.filter((row) => row.key !== key);
          return { deleted: true };
        },
      });
      const modal = createModalDialogTestFixture();
      onTestFinished(() => modal.cleanup());
      const page = await createRenderedPage(
        context,
        sessionsResult(current, current.length),
        statusFilter,
      );
      const toast = document.createElement("openclaw-toast-host");
      document.body.append(toast);
      await waitForSolid(() =>
        expect(page.querySelectorAll("tr.session-data-row").length).toBe(rows.length),
      );
      return { page, toast, modal };
    }

    function rowElement(page: TestSessionsPage, row: GatewaySessionRow): HTMLElement {
      const label = row.label ?? row.key;
      const element = [...page.querySelectorAll<HTMLElement>("tr.session-data-row")].find((el) =>
        el.textContent?.includes(label),
      );
      if (!element) {
        throw new Error(`expected rendered roster row ${row.key}`);
      }
      return element;
    }

    async function openRosterMenu(page: TestSessionsPage, row: GatewaySessionRow) {
      const trigger = rowElement(page, row).querySelector<HTMLButtonElement>(
        ".session-row-menu-trigger",
      )!;
      trigger.focus();
      page.openSessionMenu(row, { x: 10, y: 20 }, trigger);
      await page.updateComplete;
      const menu =
        page.querySelector<HTMLElementTagNameMap["openclaw-session-menu"]>("openclaw-session-menu")!;
      await settleSessionMenu(menu);
      return { menu, trigger };
    }

    function rosterRows(...names: string[]): GatewaySessionRow[] {
      return names.map((name) => sessionRow(name, { label: name }));
    }

    it.each(["next", "previous"] as const)(
      "hands focus to the %s surviving row after a confirmed archive",
      async (direction) => {
        const rows = rosterRows("Alpha", "Bravo", "Charlie");
        const { page } = await mountRoster(rows, "active");
        const targetRow = direction === "next" ? rows[0]! : rows[2]!;
        const before = [...page.querySelectorAll<HTMLElement>("tr.session-data-row")];
        const index = before.indexOf(rowElement(page, targetRow));
        const expected = direction === "next" ? before[index + 1] : before[index - 1];
        const { menu } = await openRosterMenu(page, targetRow);
        await selectMenuValue(menu, "toggle-archived");
        await waitForFast(() => expect(document.activeElement).toBe(expected));
      },
    );

    it("hands focus to the roster filter when the only row is archived", async () => {
      const rows = rosterRows("Solo");
      const { page } = await mountRoster(rows, "active");
      const { menu } = await openRosterMenu(page, rows[0]!);
      await selectMenuValue(menu, "toggle-archived");
      await waitForFast(() =>
        expect(document.activeElement).toBe(
          document.getElementById("sessions-filter-popover-trigger"),
        ),
      );
    });

    it("keeps focus on the trigger when an archive confirmation is cancelled", async () => {
      const rows = [sessionRow("Busy", { label: "Busy", hasActiveRun: true }), ...rosterRows("Calm")];
      const { page } = await mountRoster(rows, "active");
      const { menu, trigger } = await openRosterMenu(page, rows[0]!);
      const operation = selectMenuValue(menu, "toggle-archived");
      answerConfirmDialog(await waitForConfirmDialogActions(), "cancel");
      await operation;
      await waitForSolid(() => expect(rowElement(page, rows[0]!)).toBeTruthy());
      expect(document.activeElement).toBe(trigger);
    });

    it("does not steal focus back when an archive is undone", async () => {
      const rows = rosterRows("Alpha", "Bravo");
      const { page, toast } = await mountRoster(rows, "active");
      const before = [...page.querySelectorAll<HTMLElement>("tr.session-data-row")];
      const expected = before[1]!;
      const { menu } = await openRosterMenu(page, rows[0]!);
      await selectMenuValue(menu, "toggle-archived");
      await waitForFast(() => expect(document.activeElement).toBe(expected));
      const undo = [...toast.querySelectorAll("button")].find(
        (button) => button.textContent?.trim() === "Undo",
      )!;
      undo.click();
      await waitForFast(() => expect(rowElement(page, rows[0]!)).toBeTruthy());
      expect(document.activeElement).toBe(expected);
    });

    it("hands focus to the next row after a confirmed delete", async () => {
      const rows = rosterRows("Alpha", "Bravo").map((row) =>
        Object.assign(row, { archived: true }),
      );
      const { page } = await mountRoster(rows, "archived");
      const before = [...page.querySelectorAll<HTMLElement>("tr.session-data-row")];
      const expected = before[1]!;
      const { menu } = await openRosterMenu(page, rows[0]!);
      await openSubmenu(menu, "Advanced");
      const operation = selectMenuValue(menu, "delete");
      answerConfirmDialog(await waitForConfirmDialogActions(), "confirm");
      await operation;
      await waitForFast(() => expect(document.activeElement).toBe(expected));
    });

    it("keeps focus on the trigger when a delete is cancelled", async () => {
      const rows = rosterRows("Alpha", "Bravo").map((row) =>
        Object.assign(row, { archived: true }),
      );
      const { page } = await mountRoster(rows, "archived");
      const { menu, trigger } = await openRosterMenu(page, rows[0]!);
      await openSubmenu(menu, "Advanced");
      const operation = selectMenuValue(menu, "delete");
      answerConfirmDialog(await waitForConfirmDialogActions(), "cancel");
      await operation;
      await waitForSolid(() => expect(rowElement(page, rows[0]!)).toBeTruthy());
      expect(document.activeElement).toBe(trigger);
    });

    it("keeps focus on the trigger when a delete fails and the row returns", async () => {
      const rows = rosterRows("Alpha", "Bravo").map((row) =>
        Object.assign(row, { archived: true }),
      );
      const { page } = await mountRoster(rows, "archived", () => {
        throw new Error("delete failed");
      });
      const { menu, trigger } = await openRosterMenu(page, rows[0]!);
      await openSubmenu(menu, "Advanced");
      const operation = selectMenuValue(menu, "delete");
      answerConfirmDialog(await waitForConfirmDialogActions(), "confirm");
      await operation;
      await waitForFast(() => expect(rowElement(page, rows[0]!)).toBeTruthy());
      expect(document.activeElement).toBe(trigger);
    });
  });
});
