import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { GatewaySessionRow, SessionsPatchResult } from "../../api/types.ts";
import { createGatewayDeferredIntents } from "../../app/gateway-store.deferred-intents.ts";
import { retryControlUiImport } from "../../app/stale-chunk-reload.ts";
import { showConfirmDialog } from "../../components/confirm-dialog.ts";
import { undoHeldArchive } from "../../components/session-archive-hold.ts";
/* @vitest-environment jsdom */
import { sessionRequest as mockSessionRequests } from "../../lib/sessions/hydration-family.test-support.ts";
import type { SessionCapability } from "../../lib/sessions/index.ts";
import { sessionsResult } from "../../lib/sessions/session-capability.test-support.ts";
import "../../lib/toast-host.tsx";
import { closeArchiveUndoToast } from "../../test-helpers/archive-undo-window.ts";
import {
  gatewayHelloForMethods,
  sessionMutationGatewayHello,
} from "../../test-helpers/gateway-methods.ts";
import { selectMenuValue } from "../../test-helpers/session-menu.ts";
import { waitForFast } from "../../test-helpers/wait-for.ts";
import {
  createContext,
  createLiveSessionContext,
  createGateway,
  createRenderedPage,
  createSessions,
  openRowMenu,
  selectRows,
} from "./sessions-page.test-support.ts";

vi.mock("../../components/confirm-dialog.ts", () => ({ showConfirmDialog: vi.fn() }));
vi.mock("../../app/stale-chunk-reload.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../app/stale-chunk-reload.ts")>();
  return { ...original, retryControlUiImport: vi.fn(original.retryControlUiImport) };
});
const archived = (key: string): GatewaySessionRow => ({ key, kind: "direct", archived: true });
function writeContext(sessions: SessionCapability) {
  const connection = createGateway({} as GatewayBrowserClient);
  connection.emit({
    hello: gatewayHelloForMethods(["sessions.delete"], ["operator.read", "operator.write"]),
  });
  return createContext(connection.gateway, sessions);
}
async function mount(
  sessions: SessionCapability,
  rows: GatewaySessionRow[],
  deepLink: string | null = null,
) {
  const context = writeContext(sessions);
  context.agentSelection.state.scopeId = null;
  return createRenderedPage(context, sessionsResult(rows, 1), "archived", deepLink);
}
beforeEach(() => {
  document.body.append(document.createElement("openclaw-toast-host"));
  vi.mocked(showConfirmDialog).mockReset().mockResolvedValue(true);
});
afterEach(() => {
  document.body.replaceChildren();
  vi.mocked(showConfirmDialog).mockReset();
  vi.restoreAllMocks();
});
function toolbarButtons(page: HTMLElement) {
  return [...page.querySelectorAll<HTMLButtonElement>(".sessions-controls--selecting button")];
}

function toolbarNames(page: HTMLElement) {
  return toolbarButtons(page).map(
    (button) => button.getAttribute("aria-label") ?? button.textContent,
  );
}

function selectionToolbarButton(page: HTMLElement, name: string) {
  const names = toolbarNames(page);
  expect(names, "selection toolbar actions").toContain(name);
  return toolbarButtons(page)[names.indexOf(name)]!;
}

async function mountArchivedSelection(
  patchMany: () => Promise<{ outcomes: unknown[] }>,
  rows: () => GatewaySessionRow[],
  scopes?: readonly string[],
  handlers: Record<string, (params?: { key: string }) => unknown> = {},
) {
  const request = mockSessionRequests<{ key: string }>({
    "sessions.list": () => sessionsResult(rows()),
    "sessions.subscribe": () => ({ subscribed: true }),
    "sessions.patchMany": patchMany,
    ...handlers,
  });
  const client = { request } as unknown as GatewayBrowserClient;
  const { connection, sessions, context } = createLiveSessionContext(client);
  onTestFinished(() => sessions.dispose());
  if (scopes) {
    connection.emit({ hello: sessionMutationGatewayHello(scopes) });
  }
  const page = await createRenderedPage(context, sessionsResult(rows()), "archived");
  page.querySelector<HTMLButtonElement>(".sessions-select")!.click();
  await page.updateComplete;
  const writes = () =>
    request.mock.calls.filter(
      ([method]) =>
        method === "sessions.patch" ||
        method === "sessions.patchMany" ||
        method === "sessions.delete",
    );
  return { page, writes, client, connection, context };
}

describe("sessions page bulk lifecycle actions", () => {
  const first = { ...archived("agent:main:notes"), sessionId: "notes-id", label: "Notes" };
  const second = { ...archived("agent:main:plan"), sessionId: "plan-id", label: "Plan" };
  const sibling = { ...archived("agent:main:review"), sessionId: "review-id", label: "Review" };
  const legacy = archived("agent:main:legacy");
  const drain = () =>
    new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
  const restoredNotice = (session: string) => `Restored \u201c${session}\u201d.`;
  const toasts = () =>
    [...document.querySelectorAll(".app-toast__message")].map((item) => item.textContent);

  it.each([
    { outcome: "accepted", selectAnother: false },
    { outcome: "accepted", selectAnother: true },
    { outcome: "refused", selectAnother: false },
    { outcome: "refused", selectAnother: true },
  ] as const)(
    "restores only the selected Archived sessions from the selection toolbar ($outcome, newer selection: $selectAnother)",
    async ({ outcome, selectAnother }) => {
      let rows: GatewaySessionRow[] = [first, second, sibling, legacy];
      const response = createDeferred();
      onTestFinished(() => response.resolve());
      const { page, writes } = await mountArchivedSelection(
        async () => {
          await response.promise;
          rows = outcome === "accepted" ? [sibling, legacy] : [second, sibling, legacy];
          return {
            outcomes: [
              { key: first.key, ok: true },
              outcome === "accepted"
                ? { key: second.key, ok: true }
                : {
                    key: second.key,
                    ok: false,
                    error: { code: "INVALID_REQUEST", message: "Restore not permitted" },
                  },
            ],
          };
        },
        () => rows,
      );
      selectRows(page, first, second);
      await page.updateComplete;

      expect(toolbarNames(page)).not.toContain("Archive");
      selectionToolbarButton(page, "Restore").click();

      await waitForFast(() => expect(writes()).toHaveLength(1));
      expect(writes()[0]?.[0]).toBe("sessions.patchMany");
      expect(writes()[0]?.[1]).toEqual(
        expect.objectContaining({
          targets: [
            expect.objectContaining({ key: first.key, expectedSessionId: first.sessionId }),
            expect.objectContaining({ key: second.key, expectedSessionId: second.sessionId }),
          ],
          patch: { archived: false },
        }),
      );
      if (selectAnother) {
        page.onToggleSelect(sibling.key);
        await page.updateComplete;
        expect(page.selectedSessions.size).toBe(3);
      }
      response.resolve();

      const visibleKeys = () => page.result?.sessions.map(({ key }) => key);
      const expectedSelection = [
        ...(outcome === "refused" ? [second.key] : []),
        ...(selectAnother ? [sibling.key] : []),
      ];
      if (outcome === "accepted") {
        await waitForFast(() => expect(visibleKeys()).toEqual([sibling.key, legacy.key]));
      } else {
        await waitForFast(() =>
          expect(page.querySelector('[role="alert"]')?.textContent).toContain(
            "Restore not permitted",
          ),
        );
        await waitForFast(() =>
          expect(visibleKeys()).toEqual([second.key, sibling.key, legacy.key]),
        );
      }
      await waitForFast(() =>
        expect([...page.selectedSessions.keys()].toSorted()).toEqual(expectedSelection.toSorted()),
      );
      if (expectedSelection.length === 0) {
        await waitForFast(() =>
          expect(page.querySelector(".sessions-controls--selecting")).toBeNull(),
        );
      } else {
        await waitForFast(() =>
          expect(page.querySelector(".sessions-selection__count")?.textContent).toBe(
            `${expectedSelection.length} selected`,
          ),
        );
      }
      expect(writes()).toHaveLength(1);
    },
  );

  it.each([true, false])(
    "restores the valid selection when a selected row has no session ID (valid rows: %s)",
    async (withValidRows) => {
      const draft = { ...archived("agent:main:draft"), label: "Draft" };
      let rows: GatewaySessionRow[] = [first, second, draft, sibling];
      const { page, writes } = await mountArchivedSelection(
        async () => {
          rows = [draft, sibling];
          return {
            outcomes: [
              { key: first.key, ok: true },
              { key: second.key, ok: true },
            ],
          };
        },
        () => rows,
      );
      selectRows(page, ...(withValidRows ? [first, second, draft] : [draft]));
      await page.updateComplete;

      selectionToolbarButton(page, "Restore").click();

      const visibleKeys = () => page.result?.sessions.map(({ key }) => key);
      if (withValidRows) {
        await waitForFast(() => expect(writes()).toHaveLength(1));
        expect(writes()[0]?.[0]).toBe("sessions.patchMany");
        expect(writes()[0]?.[1]).toEqual(
          expect.objectContaining({
            targets: [
              expect.objectContaining({ key: first.key, expectedSessionId: first.sessionId }),
              expect.objectContaining({ key: second.key, expectedSessionId: second.sessionId }),
            ],
            patch: { archived: false },
          }),
        );
        await waitForFast(() => expect(visibleKeys()).toEqual([draft.key, sibling.key]));
      }
      await waitForFast(() =>
        expect(page.querySelector('[role="alert"]')?.textContent).toContain(
          "This action needs a saved session.",
        ),
      );
      expect(visibleKeys()).toContain(draft.key);
      expect(page.selectedSessions.has(draft.key)).toBe(!withValidRows);
      expect(page.selectedSessions.has(first.key)).toBe(false);
      expect(page.selectedSessions.has(second.key)).toBe(false);
      expect(page.querySelector(".sessions-controls--selecting")).not.toBeNull();
      expect(writes()).toHaveLength(withValidRows ? 1 : 0);
    },
  );

  it("shows a Gateway refusal and the missing session ID message together", async () => {
    const draft = { ...archived("agent:main:draft"), label: "Draft" };
    let rows: GatewaySessionRow[] = [first, second, draft, sibling];
    const { page, writes } = await mountArchivedSelection(
      async () => {
        rows = [second, draft, sibling];
        return {
          outcomes: [
            { key: first.key, ok: true },
            {
              key: second.key,
              ok: false,
              error: { code: "INVALID_REQUEST", message: "Restore not permitted" },
            },
          ],
        };
      },
      () => rows,
    );
    selectRows(page, first, second, draft);
    await page.updateComplete;

    selectionToolbarButton(page, "Restore").click();

    const alert = () => page.querySelector('[role="alert"]')?.textContent ?? "";
    await waitForFast(() => expect(alert()).toContain("This action needs a saved session."));
    expect(alert()).toContain("Plan: Restore not permitted");
    expect(page.selectedSessions.get(second.key)?.sessionId).toBe(second.sessionId);
    expect(page.selectedSessions.has(first.key)).toBe(false);
    expect(page.result?.sessions.map(({ key }) => key)).toEqual([
      second.key,
      draft.key,
      sibling.key,
    ]);
    expect(writes()).toHaveLength(1);
  });

  describe("access", () => {
    const sessionsWrite = ["operator.sessions.read", "operator.sessions.write"];
    const owned = (row: GatewaySessionRow) => ({ ...row, sharingRole: "owner" as const });
    const draft = { ...archived("agent:main:draft"), label: "Draft" };

    it("lets a non-admin owner restore their selected sessions", async () => {
      let rows: GatewaySessionRow[] = [owned(first), owned(second), sibling];
      const { page, writes } = await mountArchivedSelection(
        async () => {
          rows = [sibling];
          return {
            outcomes: [
              { key: first.key, ok: true },
              { key: second.key, ok: true },
            ],
          };
        },
        () => rows,
        sessionsWrite,
      );
      selectRows(page, first, second);
      await page.updateComplete;

      expect(selectionToolbarButton(page, "Restore").disabled).toBe(false);
      selectionToolbarButton(page, "Restore").click();

      await waitForFast(() => expect(writes()).toHaveLength(1));
      expect(writes()[0]).toMatchObject([
        "sessions.patchMany",
        { targets: [{ key: first.key }, { key: second.key }], patch: { archived: false } },
      ]);
      await waitForFast(() =>
        expect(page.result?.sessions.map(({ key }) => key)).toEqual([sibling.key]),
      );
      expect(page.querySelector('[role="alert"]')).toBeNull();
    });

    it("tells a non-admin owner when their only selected session has no session ID", async () => {
      const { page, writes } = await mountArchivedSelection(
        async () => ({ outcomes: [] }),
        () => [owned(draft)],
        sessionsWrite,
      );
      selectRows(page, draft);
      await page.updateComplete;

      selectionToolbarButton(page, "Restore").click();

      await waitForFast(() =>
        expect(page.querySelector('[role="alert"]')?.textContent).toContain(
          "This action needs a saved session.",
        ),
      );
      expect(writes()).toHaveLength(0);
    });

    it.each([
      {
        name: "a session owned by someone else",
        scopes: sessionsWrite,
        rows: [owned(first), { ...second, sharingRole: "viewer" as const }],
        reason: "Only the session creator or an admin can make this change.",
      },
      {
        name: "read-only access and no session ID",
        scopes: ["operator.sessions.read"],
        rows: [owned(draft)],
        reason: "You don\u2019t have permission to do this.",
      },
    ])("disables Restore with the reason for $name", async ({ scopes, rows, reason }) => {
      const { page } = await mountArchivedSelection(
        async () => ({ outcomes: [] }),
        () => rows,
        scopes,
      );
      selectRows(page, ...rows);
      await page.updateComplete;

      expect(selectionToolbarButton(page, "Restore").disabled).toBe(true);
      expect(selectionToolbarButton(page, "Restore").title).toBe(reason);
    });
  });

  describe("while the Gateway is reconnecting", () => {
    async function restoreOffline(
      selected: GatewaySessionRow[],
      scopes = ["operator.sessions.read", "operator.sessions.write"],
    ) {
      const owner = { sharingRole: "owner" } as const;
      let rows: GatewaySessionRow[] = [
        { ...first, ...owner },
        { ...second, ...owner },
        { ...sibling, ...owner },
      ];
      const refused = new Set<string>();
      const accept = (keys: string[]) => {
        rows = rows.map((row) => (keys.includes(row.key) ? { ...row, archived: false } : row));
      };
      const remove = (key: string) => {
        rows = rows.filter((row) => row.key !== key);
      };
      const refuse = (key: string) => {
        if (refused.has(key)) {
          throw new GatewayRequestError({
            code: "UNAVAILABLE",
            message: "Session worktree source repository is missing",
            retryable: true,
          });
        }
      };
      let response: Promise<void> | undefined;
      const { page, writes, client, connection, context } = await mountArchivedSelection(
        async () => {
          accept([second.key]);
          return { outcomes: [{ key: second.key, ok: true }] };
        },
        () => rows,
        scopes,
        {
          "sessions.patch": async (params) => {
            const { key } = params!;
            await response;
            refuse(key);
            const { sessionId } = rows.find((row) => row.key === key)!;
            accept([key]);
            return { ok: true, key, path: "", entry: { sessionId } };
          },
          "sessions.delete": async (params) => {
            const { key } = params!;
            await response;
            refuse(key);
            remove(key);
            return { ok: true, key, deleted: true, archived: [] };
          },
          "cron.list": () => ({ jobs: [], total: 0 }),
        },
      );
      Object.assign(client, { recoveryScope: "bulk-restore", recoveryScopeReady: true });
      const deferred = createGatewayDeferredIntents({
        snapshot: () => context.gateway.snapshot,
        connectionRevision: () => 0,
        isStopped: () => false,
        publish: (patch) => connection.emit(patch),
      });
      Object.assign(context.gateway, { defer: deferred.defer });
      onTestFinished(() => deferred.discard());
      connection.emit({ phase: "reconnecting" });
      const queued = (count: number) =>
        waitForFast(() => expect(context.gateway.snapshot.deferredIntentCount).toBe(count));
      const settled = async () => {
        await waitForFast(() =>
          expect(context.gateway.snapshot).toMatchObject({
            deferredIntentCount: 0,
            deferredIntentDraining: false,
          }),
        );
        await drain();
        await page.updateComplete;
      };
      selectRows(page, ...selected);
      await page.updateComplete;
      return {
        page,
        writes,
        connection,
        deferred,
        accept,
        remove,
        refused,
        queued,
        settled,
        hold: (promise: Promise<void>) => {
          response = promise;
        },
        restore: async (count: number) => {
          expect(selectionToolbarButton(page, "Restore").disabled).toBe(false);
          selectionToolbarButton(page, "Restore").click();
          await queued(count);
          await drain();
          await page.updateComplete;
        },
        replay: async () => {
          connection.emit({ phase: "connected" });
          await deferred.flush();
          await settled();
        },
      };
    }
    const visibleKeys = (page: Awaited<ReturnType<typeof createRenderedPage>>) =>
      page.result?.sessions.map(({ key }) => key);
    const selectedCount = (page: HTMLElement) =>
      page.querySelector(".sessions-selection__count")?.textContent;
    const checkedTitles = (page: HTMLElement) =>
      [...page.querySelectorAll(".session-row")]
        .filter((row) => row.querySelector<HTMLInputElement>('input[type="checkbox"]')?.checked)
        .map((row) => row.querySelector(".session-row__title")?.textContent);

    it("keeps a session refused on replay selected for a retry", async () => {
      const { page, writes, refused, restore, replay } = await restoreOffline([first, second]);
      refused.add(second.key);

      await restore(2);

      expect(writes()).toHaveLength(0);
      expect(visibleKeys(page)).toEqual([sibling.key]);
      expect(selectedCount(page)).toBe("2 selected");
      expect(selectionToolbarButton(page, "Restore").disabled).toBe(true);
      expect(selectionToolbarButton(page, "Restore").title).toBe("2 queued");

      await replay();

      expect(writes()).toMatchObject([
        ["sessions.patch", { key: first.key, expectedSessionId: "notes-id", archived: false }],
        ["sessions.patch", { key: second.key, expectedSessionId: "plan-id", archived: false }],
      ]);
      expect(visibleKeys(page)).toEqual([second.key, sibling.key]);
      expect(checkedTitles(page)).toEqual(["Plan"]);
      expect(selectedCount(page)).toBe("1 selected");
      await waitForFast(() =>
        expect(toasts().toSorted((left, right) => left!.localeCompare(right!))).toEqual(
          ["Session worktree source repository is missing", restoredNotice("Notes")].toSorted(
            (left, right) => left.localeCompare(right),
          ),
        ),
      );

      selectionToolbarButton(page, "Restore").click();

      await waitForFast(() => expect(writes()).toHaveLength(3));
      expect(writes()[2]).toMatchObject(["sessions.patchMany", { targets: [{ key: second.key }] }]);
      await waitForFast(() =>
        expect(page.querySelector(".sessions-controls--selecting")).toBeNull(),
      );
    });

    it("queues the first Restore at once and sends it once before its code loads", async () => {
      const chunk = createDeferred();
      onTestFinished(() => {
        chunk.resolve();
        vi.mocked(retryControlUiImport).mockReset();
      });
      const { page, writes, connection, deferred, settled } = await restoreOffline([first]);
      vi.mocked(retryControlUiImport).mockImplementation(async (run) => {
        await chunk.promise;
        return run();
      });

      selectionToolbarButton(page, "Restore").click();

      expect(page.context.gateway.snapshot.deferredIntentCount).toBe(1);
      await page.updateComplete;
      expect(visibleKeys(page)).toEqual([second.key, sibling.key]);
      expect(selectionToolbarButton(page, "Restore").title).toBe("1 queued");

      connection.emit({ phase: "connected" });
      await deferred.flush();
      await settled();
      chunk.resolve();
      await drain();

      expect(writes()).toMatchObject([
        ["sessions.patch", { key: first.key, expectedSessionId: "notes-id", archived: false }],
      ]);
      expect(page.querySelector(".sessions-controls--selecting")).toBeNull();
    });

    it("closes the toolbar only after every queued Restore is confirmed", async () => {
      const response = createDeferred();
      onTestFinished(() => response.resolve());
      const { page, writes, connection, deferred, hold, restore, settled } = await restoreOffline([
        first,
      ]);
      hold(response.promise);
      await restore(1);
      page.onToggleSelect(second.key);
      await page.updateComplete;
      await restore(2);
      expect(selectionToolbarButton(page, "Restore").title).toBe("2 queued");

      connection.emit({ phase: "connected" });
      const replayed = deferred.flush();
      await waitForFast(() => expect(writes()).toHaveLength(1));
      await drain();
      await page.updateComplete;
      expect(visibleKeys(page)).toEqual([sibling.key]);
      expect(selectedCount(page)).toBe("2 selected");

      response.resolve();
      await replayed;
      await settled();

      expect(writes()).toHaveLength(2);
      expect(toasts()).toHaveLength(2);
      expect(toasts()).toEqual(
        expect.arrayContaining([restoredNotice("Notes"), restoredNotice("Plan")]),
      );
      expect(page.selectedSessions.size).toBe(0);
      expect(page.querySelector(".sessions-controls--selecting")).toBeNull();
    });

    it("reports a queued rename as confirmed to a caller without its own receipt", async () => {
      const { page, queued, replay } = await restoreOffline([]);
      const settled = vi.fn();
      await page.patchSession(first.key, { label: "Renamed" }, undefined, first.sessionId, {
        sessionScope: true,
        onSettled: settled,
      });
      await queued(1);
      expect(settled).not.toHaveBeenCalled();

      await replay();

      expect(settled.mock.calls).toEqual([[true]]);
    });

    it.each(["skipped", "failed"] as const)(
      "keeps the selection when Restore cannot be queued (%s)",
      async (outcome) => {
        const { page, connection, accept } = await restoreOffline([first]);
        vi.spyOn(page.context.sessions, "patch").mockImplementation(async () => {
          connection.emit({ phase: "connected" });
          if (outcome === "failed") {
            throw new Error("Restore failed");
          }
          return null;
        });

        selectionToolbarButton(page, "Restore").click();
        await drain();
        await page.updateComplete;
        expect(checkedTitles(page)).toEqual(["Notes"]);
        expect(selectionToolbarButton(page, "Restore").disabled).toBe(false);

        accept([first.key]);
        page.onRefresh();
        await waitForFast(() => expect(visibleKeys(page)).toEqual([second.key, sibling.key]));
        await page.updateComplete;
        expect(selectedCount(page)).toBe("0 selected");
      },
    );

    it("keeps the selection when the queued Restore is discarded", async () => {
      const { page, writes, deferred, restore, settled } = await restoreOffline([first, second]);
      await restore(2);

      deferred.discard();
      await settled();

      expect(writes()).toHaveLength(0);
      expect(checkedTitles(page)).toEqual(["Notes", "Plan"]);
      expect(selectedCount(page)).toBe("2 selected");
      expect(selectionToolbarButton(page, "Restore").disabled).toBe(false);
    });

    it.each(["refused", "accepted"] as const)(
      "leaves a selection made before replay alone (%s)",
      async (outcome) => {
        const { page, refused, restore, replay } = await restoreOffline([first]);
        if (outcome === "refused") {
          refused.add(first.key);
        }
        await restore(1);
        page.querySelector<HTMLButtonElement>(".sessions-selection__exit")!.click();
        await page.updateComplete;
        page.querySelector<HTMLButtonElement>(".sessions-select")!.click();
        await page.updateComplete;

        await replay();

        expect(visibleKeys(page)?.includes(first.key)).toBe(outcome === "refused");
        expect(checkedTitles(page)).toEqual([]);
        expect(selectedCount(page)).toBe("0 selected");
      },
    );

    it("keeps the same session selected in All when its queued Restore is confirmed", async () => {
      const response = createDeferred();
      onTestFinished(() => response.resolve());
      const { page, writes, connection, deferred, hold, restore, settled } = await restoreOffline([
        first,
      ]);
      hold(response.promise);
      await restore(1);
      page.onStatusFilterChange("all");
      connection.emit({ phase: "connected" });
      const replayed = deferred.flush();
      await waitForFast(() => expect(writes()).toHaveLength(1));
      await waitForFast(() => expect(visibleKeys(page)).toContain(first.key));
      selectRows(page, first);
      await page.updateComplete;

      response.resolve();
      await replayed;
      await settled();

      expect(checkedTitles(page)).toEqual(["Notes"]);
      expect(selectedCount(page)).toBe("1 selected");
    });

    it("drops a newly selected session that leaves the list after its queued Restore", async () => {
      const { page, remove, restore, replay } = await restoreOffline([first]);
      await restore(1);
      page.onStatusFilterChange("all");
      await replay();
      await waitForFast(() => expect(visibleKeys(page)).toContain(first.key));
      selectRows(page, first);
      await page.updateComplete;
      expect(selectedCount(page)).toBe("1 selected");

      remove(first.key);
      page.onRefresh();

      await waitForFast(() => expect(visibleKeys(page)).not.toContain(first.key));
      await page.updateComplete;
      expect(selectedCount(page)).toBe("0 selected");
    });

    it.each(["accepted", "refused"] as const)(
      "disables Restore while a queued Delete hides the only selected session (%s)",
      async (outcome) => {
        const { page, writes, connection, refused, restore, replay } = await restoreOffline(
          [first],
          ["operator.admin"],
        );
        if (outcome === "refused") {
          refused.add(first.key);
        }
        await restore(1);

        selectionToolbarButton(page, "Delete\u2026").click();
        await drain();
        connection.emit({});
        await page.updateComplete;

        expect(showConfirmDialog).toHaveBeenCalledOnce();
        expect(visibleKeys(page)).toEqual([second.key, sibling.key]);
        expect(selectedCount(page)).toBe("1 selected");
        expect(selectionToolbarButton(page, "Restore").disabled).toBe(true);
        expect(selectionToolbarButton(page, "Restore").title).toBe("1 queued");

        await replay();

        expect(writes().map(([method, params]) => [method, params?.key])).toEqual([
          ["sessions.delete", first.key],
        ]);
        expect(visibleKeys(page)).toEqual([
          ...(outcome === "refused" ? [first.key] : []),
          second.key,
          sibling.key,
        ]);
        expect(checkedTitles(page)).toEqual(outcome === "refused" ? ["Notes"] : []);
        expect(selectionToolbarButton(page, "Restore").disabled).toBe(outcome === "accepted");
      },
    );

    it("restores only the visible session while another selected one is being deleted", async () => {
      const response = createDeferred();
      onTestFinished(() => response.resolve());
      const { page, writes, connection, hold } = await restoreOffline([first], ["operator.admin"]);
      hold(response.promise);
      connection.emit({ phase: "connected" });
      await page.updateComplete;

      selectionToolbarButton(page, "Delete\u2026").click();
      await waitForFast(() => expect(writes()).toHaveLength(1));
      await page.updateComplete;
      expect(visibleKeys(page)).toEqual([second.key, sibling.key]);
      expect(selectionToolbarButton(page, "Restore").disabled).toBe(true);

      page.onToggleSelect(second.key);
      await page.updateComplete;
      expect(selectedCount(page)).toBe("2 selected");
      expect(selectionToolbarButton(page, "Restore").disabled).toBe(false);
      selectionToolbarButton(page, "Restore").click();

      await waitForFast(() => expect(writes()).toHaveLength(2));
      expect(writes()[1]).toMatchObject(["sessions.patchMany", { targets: [{ key: second.key }] }]);
    });

    it.each([
      { applied: false, selection: ["Notes"], count: "1 selected" },
      { applied: true, selection: [], count: undefined },
    ])(
      "follows the list when the connection drops before the reply (restored: $applied)",
      async ({ applied, selection, count }) => {
        const response = createDeferred();
        onTestFinished(() => response.resolve());
        const { page, writes, connection, deferred, refused, hold, restore, settled } =
          await restoreOffline([first]);
        if (!applied) {
          refused.add(first.key);
        }
        hold(response.promise);
        await restore(1);
        connection.emit({ phase: "connected" });
        const replayed = deferred.flush();
        await waitForFast(() => expect(writes()).toHaveLength(1));

        connection.emit({ phase: "reconnecting" });
        await page.updateComplete;
        expect(selectedCount(page)).toBe("1 selected");
        connection.emit({ phase: "connected" });
        response.resolve();
        await replayed;
        await settled();

        await waitForFast(() => expect(checkedTitles(page)).toEqual(selection));
        await waitForFast(() => expect(selectedCount(page)).toBe(count));
      },
    );

    it("keeps the selection when access is lost before Restore is submitted", async () => {
      const { page, writes, connection } = await restoreOffline([first]);
      connection.emit({ hello: sessionMutationGatewayHello(["operator.sessions.read"]) });

      const outcome = await Promise.race([page.onRestoreSelected(), drain().then(() => "hung")]);

      expect(outcome).toBeUndefined();
      await page.updateComplete;
      expect(page.querySelector('[role="alert"]')?.textContent).toBe(
        "You don\u2019t have permission to do this.",
      );
      expect(checkedTitles(page)).toEqual(["Notes"]);
      expect(writes()).toHaveLength(0);

      connection.emit({ hello: sessionMutationGatewayHello(["operator.admin"]) });
      await page.updateComplete;
      expect(selectionToolbarButton(page, "Restore").disabled).toBe(false);
      selectionToolbarButton(page, "Restore").click();
      expect(page.context.gateway.snapshot.deferredIntentCount).toBe(1);
    });

    it.each(["offline", "missing session ID", "access denied"])(
      "settles a patch that is not sent (%s)",
      async (reason) => {
        const { page, connection } = await restoreOffline([]);
        if (reason === "access denied") {
          connection.emit({ hello: sessionMutationGatewayHello(["operator.sessions.read"]) });
        }
        const onSettled = vi.fn();

        await page.patchSession(
          first.key,
          reason === "offline" ? { model: "test" } : { archived: false },
          undefined,
          reason === "missing session ID" ? undefined : first.sessionId,
          { onSettled },
        );

        expect(onSettled.mock.calls).toEqual([[false]]);
      },
    );

    it("settles after the page closes and the queue is discarded", async () => {
      const { page, deferred, queued } = await restoreOffline([first]);
      const restored = page.onRestoreSelected();
      await queued(1);

      page.remove();
      deferred.discard();

      await expect(restored).resolves.toBe("stale");
    });
  });

  describe("after the user leaves the selection that started Restore", () => {
    async function startRestore(
      outcome: "accepted" | "refused",
      skipped: GatewaySessionRow[] = [],
    ) {
      let rows: GatewaySessionRow[] = [first, sibling, ...skipped];
      const response = createDeferred();
      const later = createDeferred();
      onTestFinished(() => {
        response.resolve();
        later.resolve();
      });
      const responses = [response, later];
      const { page, writes } = await mountArchivedSelection(
        async () => {
          await responses.shift()?.promise;
          if (outcome === "refused") {
            return {
              outcomes: [
                {
                  key: first.key,
                  ok: false,
                  error: { code: "INVALID_REQUEST", message: "Restore not permitted" },
                },
              ],
            };
          }
          rows = [{ ...first, archived: false }, sibling];
          return { outcomes: [{ key: first.key, ok: true }] };
        },
        () => rows,
      );
      selectRows(page, first, ...skipped);
      await page.updateComplete;
      const exit = () => page.querySelector<HTMLButtonElement>(".sessions-selection__exit")!;
      const select = () => page.querySelector<HTMLButtonElement>(".sessions-select")!;
      selectionToolbarButton(page, "Restore").click();
      await waitForFast(() => expect(writes()).toHaveLength(1));
      exit().click();
      await page.updateComplete;
      return {
        page,
        writes,
        showAll: async () => {
          [...page.querySelectorAll<HTMLButtonElement>(".sessions-state__option")]
            .find((button) => button.textContent === "All")!
            .click();
          await waitForFast(() => expect(page.result?.sessions).toHaveLength(rows.length));
        },
        enterSelectMode: async () => {
          select().click();
          await page.updateComplete;
        },
        settle: async () => {
          const lists = vi.spyOn(page.context.sessions, "reconcileMutation");
          response.resolve();
          await waitForFast(() => expect(lists).toHaveBeenCalled());
          await Promise.all(lists.mock.results.map(({ value }) => value));
          await drain();
          await page.updateComplete;
        },
      };
    }
    const selectedCount = (page: HTMLElement) =>
      page.querySelector(".sessions-selection__count")?.textContent;

    it("keeps the same session selected in All", async () => {
      const { page, showAll, enterSelectMode, settle } = await startRestore("accepted");
      await showAll();
      await enterSelectMode();
      selectRows(page, first);
      await page.updateComplete;

      await settle();

      expect(page.result?.sessions.find(({ key }) => key === first.key)?.archived).toBe(false);
      expect(toasts()).toEqual([restoredNotice("Notes")]);
      expect([...page.selectedSessions.keys()]).toEqual([first.key]);
      expect(selectedCount(page)).toBe("1 selected");
    });

    it.each(["accepted", "refused"] as const)(
      "keeps a newly opened empty toolbar open (%s)",
      async (outcome) => {
        const { page, enterSelectMode, settle } = await startRestore(outcome);
        await enterSelectMode();

        await settle();

        expect(selectedCount(page)).toBe("0 selected");
      },
    );

    it("restores a new selection once while the first Restore is pending", async () => {
      const { page, writes, enterSelectMode, settle } = await startRestore("accepted");
      await enterSelectMode();
      selectRows(page, sibling);
      await page.updateComplete;

      selectionToolbarButton(page, "Restore").click();

      await waitForFast(() => expect(writes()).toHaveLength(2));
      expect(writes()[1]?.[1]).toMatchObject({ targets: [{ key: sibling.key }] });

      await settle();
      expect(selectionToolbarButton(page, "Restore").disabled).toBe(false);
      selectionToolbarButton(page, "Restore").click();
      await drain();

      expect(selectedCount(page)).toBe("1 selected");
      expect(writes()).toHaveLength(2);
    });

    it.each(["archived", "all"] as const)(
      "still shows the refused and skipped sessions (now in %s)",
      async (view) => {
        const draft = { ...archived("agent:main:draft"), label: "Draft" };
        const { page, showAll, settle } = await startRestore("refused", [draft]);
        if (view === "all") {
          await showAll();
        }

        await settle();

        const alert = page.querySelector('[role="alert"]')?.textContent;
        expect(alert).toContain("Notes: Restore not permitted");
        expect(alert).toContain("This action needs a saved session.");
      },
    );
  });

  it("drops the skipped-session notice when the Gateway reconnects during Restore", async () => {
    const draft = { ...archived("agent:main:draft"), label: "Draft" };
    const response = createDeferred();
    onTestFinished(() => response.resolve());
    const { page, writes, connection } = await mountArchivedSelection(
      async () => {
        await response.promise;
        return { outcomes: [{ key: first.key, ok: true }] };
      },
      () => [first, draft],
    );
    selectRows(page, first, draft);
    await page.updateComplete;
    selectionToolbarButton(page, "Restore").click();
    await waitForFast(() => expect(writes()).toHaveLength(1));

    connection.emit({ phase: "reconnecting" });
    connection.emit({ phase: "connected" });
    response.resolve();

    await drain();
    await page.updateComplete;
    expect(page.querySelector('[role="alert"]')).toBeNull();
  });

  it.each([
    {
      restored: ["Notes"],
      refused: [],
      notices: [restoredNotice("Notes")],
    },
    {
      restored: ["Notes", "Plan"],
      refused: [],
      notices: ["Restored conversations."],
    },
    {
      restored: ["Notes"],
      refused: ["Plan"],
      notices: [restoredNotice("Notes")],
    },
  ])(
    "shows one notice for $restored restored and $refused refused",
    async ({ restored, refused, notices }) => {
      const targets = [first, second].filter(({ label }) =>
        [...restored, ...refused].includes(label),
      );
      let rows: GatewaySessionRow[] = [first, second, sibling];
      const { page } = await mountArchivedSelection(
        async () => {
          rows = rows.filter(({ label }) => !restored.includes(label!));
          return {
            outcomes: targets.map(({ key, label }) =>
              restored.includes(label)
                ? { key, ok: true }
                : { key, ok: false, error: { code: "INVALID_REQUEST", message: "Not permitted" } },
            ),
          };
        },
        () => rows,
      );
      selectRows(page, ...targets);
      await page.updateComplete;

      selectionToolbarButton(page, "Restore").click();

      await waitForFast(() => expect(toasts()).toEqual(notices));
      await drain();
      expect(toasts()).toEqual(notices);
      expect(page.querySelector('[role="alert"]')?.textContent).toBe(
        refused.length > 0 ? "Plan: Not permitted" : undefined,
      );
    },
  );

  it.each([
    { result: "written", settled: true },
    { result: "abandoned", settled: false },
  ])("settles a direct patch once when it is $result", async ({ result, settled }) => {
    const { page } = await mountArchivedSelection(
      async () => ({ outcomes: [] }),
      () => [first],
    );
    const written: SessionsPatchResult = {
      ok: true,
      key: first.key,
      path: "",
      entry: { sessionId: first.sessionId },
    };
    vi.spyOn(page.context.sessions, "patch").mockResolvedValue(
      (result === "written" ? written : undefined) as never,
    );
    vi.spyOn(page.context.sessions, "refreshList").mockRejectedValue(new Error("List unavailable"));
    const onSettled = vi.fn();

    await page.patchSession(first.key, { archived: false }, undefined, first.sessionId, {
      sessionScope: true,
      onSettled,
    });

    expect(onSettled.mock.calls).toEqual([[settled]]);
  });

  it("drops a selected session without an ID when it leaves the list", async () => {
    const draft = { ...archived("agent:main:draft"), label: "Draft" };
    let rows: GatewaySessionRow[] = [draft, sibling];
    const { page } = await mountArchivedSelection(
      async () => ({ outcomes: [] }),
      () => rows,
    );
    selectRows(page, draft);
    await page.updateComplete;
    expect(page.selectedKeys.size).toBe(1);

    rows = [sibling];
    page.onRefresh();

    await waitForFast(() => expect(page.result?.sessions).toHaveLength(1));
    await page.updateComplete;
    expect(page.querySelector(".sessions-selection__count")?.textContent).toBe("0 selected");
  });

  it("names each session Restore skipped next to the refused one", async () => {
    const draft = { ...archived("agent:main:draft"), label: "Draft" };
    const outline = { ...archived("agent:main:outline"), sessionId: " ", label: "Outline" };
    let rows: GatewaySessionRow[] = [first, second, draft, outline];
    const { page } = await mountArchivedSelection(
      async () => {
        rows = [second, draft, outline];
        return {
          outcomes: [
            { key: first.key, ok: true },
            {
              key: second.key,
              ok: false,
              error: { code: "INVALID_REQUEST", message: "Restore not permitted" },
            },
          ],
        };
      },
      () => rows,
    );
    selectRows(page, first, second, draft, outline);
    await page.updateComplete;

    selectionToolbarButton(page, "Restore").click();

    await waitForFast(() =>
      expect(page.querySelector('[role="alert"]')?.textContent).toBe(
        "Plan: Restore not permitted; Draft, Outline: This action needs a saved session.",
      ),
    );
  });

  it("sends one Restore for a double click while the first is pending", async () => {
    let rows: GatewaySessionRow[] = [first, second, sibling];
    const response = createDeferred();
    onTestFinished(() => response.resolve());
    const { page, writes } = await mountArchivedSelection(
      async () => {
        await response.promise;
        rows = [sibling];
        return {
          outcomes: [
            { key: first.key, ok: true },
            { key: second.key, ok: true },
          ],
        };
      },
      () => rows,
    );
    selectRows(page, first, second);
    await page.updateComplete;

    selectionToolbarButton(page, "Restore").click();
    await waitForFast(() => expect(writes()).toHaveLength(1));
    await page.updateComplete;
    selectionToolbarButton(page, "Restore").click();
    await page.updateComplete;
    response.resolve();
    await waitForFast(() => expect(page.querySelector(".sessions-controls--selecting")).toBeNull());
    expect(page.selectedSessions.size).toBe(0);
    expect(writes()).toHaveLength(1);
  });

  it.each(["active", "all"] as const)(
    "keeps Archive with Undo for a selection in the %s view",
    async (statusFilter) => {
      const notes = { key: "agent:main:notes", kind: "direct" as const, sessionId: "notes-id" };
      const plan = { key: "agent:main:plan", kind: "direct" as const, sessionId: "plan-id" };
      const rows: GatewaySessionRow[] = [notes, plan];
      const request = mockSessionRequests({
        "sessions.list": () => sessionsResult(rows),
        "sessions.subscribe": () => ({ subscribed: true }),
        "sessions.patchMany": () => ({
          outcomes: rows.map(({ key }) => ({ key, ok: true })),
        }),
      });
      const { sessions, context } = createLiveSessionContext({
        request,
      } as unknown as GatewayBrowserClient);
      onTestFinished(() => sessions.dispose());
      const page = await createRenderedPage(context, sessionsResult(rows), statusFilter);
      page.querySelector<HTMLButtonElement>(".sessions-select")!.click();
      await page.updateComplete;
      selectRows(page, notes, plan);
      await page.updateComplete;

      expect(toolbarNames(page)).not.toContain("Restore");
      selectionToolbarButton(page, "Archive").click();
      const patchMany = () =>
        request.mock.calls.filter(([method]) => method === "sessions.patchMany");
      await closeArchiveUndoToast();
      await waitForFast(() => expect(patchMany()).toHaveLength(1));
      expect(patchMany()[0]?.[1]).toMatchObject({
        targets: [{ key: notes.key }, { key: plan.key }],
        patch: { archived: true },
      });
    },
  );
});

it.each(["success", "rejection", "replacement"] as const)(
  "hides only the held Archived row before Restore settles (%s)",
  async (outcome) => {
    const target = { ...archived("agent:main:notes"), sessionId: "notes-id", label: "Notes" };
    const sibling = { ...archived("agent:main:review"), sessionId: "review-id", label: "Review" };
    const response = createDeferred<SessionsPatchResult>();
    const restored: SessionsPatchResult = {
      ok: true,
      key: target.key,
      path: "",
      entry: { sessionId: target.sessionId, label: target.label },
    };
    let rows = [target, sibling];
    const request = mockSessionRequests({
      "sessions.patch": () => response.promise,
      "sessions.list": () => sessionsResult(rows),
      "sessions.subscribe": () => ({ subscribed: true }),
    });
    const { sessions, context } = createLiveSessionContext({
      request,
    } as unknown as GatewayBrowserClient);
    onTestFinished(() => sessions.dispose());
    onTestFinished(() => response.resolve(restored));
    const lists = vi.spyOn(sessions, "subscribeList");
    const page = await createRenderedPage(context, sessionsResult(rows), "archived");
    selectRows(page, target);
    await selectMenuValue(await openRowMenu(page, target), "toggle-archived");

    const visibleKeys = () => page.result?.sessions.map(({ key }) => key);
    await waitForFast(() => expect(visibleKeys()).toEqual([sibling.key]));
    const patches = () => request.mock.calls.filter(([method]) => method === "sessions.patch");
    await waitForFast(() => expect(patches()).toHaveLength(1));
    expect(patches()[0]?.[1]).toMatchObject({
      key: target.key,
      expectedSessionId: target.sessionId,
      archived: false,
    });
    expect(page.selectedSessions.has(target.key)).toBe(true);

    if (outcome === "success") {
      rows = [sibling];
      response.resolve(restored);
      await waitForFast(() => expect(page.selectedSessions.has(target.key)).toBe(false));
      expect(visibleKeys()).toEqual([sibling.key]);
    } else if (outcome === "rejection") {
      response.reject(new Error("Restore not permitted"));
      await waitForFast(() => expect(visibleKeys()).toEqual([target.key, sibling.key]));
      await waitForFast(() =>
        expect(page.querySelector('[role="alert"]')?.textContent).toContain(
          "Restore not permitted",
        ),
      );
      expect(page.selectedSessions.get(target.key)?.sessionId).toBe(target.sessionId);
    } else {
      const replacement = { ...target, sessionId: "new-notes-id", label: "New notes" };
      rows = [replacement, sibling];
      await sessions.refreshList({ ...lists.mock.calls[0]![0], force: true });
      await waitForFast(() => expect(page.result?.sessions).toMatchObject([replacement, sibling]));
      expect(page.selectedSessions.has(target.key)).toBe(false);
      selectRows(page, replacement);
      response.reject(new Error("Restore not permitted"));
      await waitForFast(() =>
        expect(page.querySelector('[role="alert"]')?.textContent).toContain(
          "Restore not permitted",
        ),
      );
      expect(page.result?.sessions).toMatchObject([replacement, sibling]);
      expect(page.selectedSessions.get(target.key)?.sessionId).toBe(replacement.sessionId);
    }
    expect(request.mock.calls.some(([method]) => method === "sessions.patchMany")).toBe(false);
  },
);

describe("sessions page archived deletion", () => {
  it("optimistically removes a selection and restores the row and checkbox on rejection", async () => {
    const target = {
      ...archived("agent:main:cloud"),
      sessionId: "cloud-id",
    };
    const response = createDeferred<{ deleted: boolean }>();
    const request = mockSessionRequests({
      "sessions.delete": () => response.promise,
      "sessions.list": () => sessionsResult([target]),
      "sessions.subscribe": () => ({ subscribed: true }),
    });
    const { sessions, context } = createLiveSessionContext({
      request,
    } as unknown as GatewayBrowserClient);
    onTestFinished(() => sessions.dispose());
    const page = await createRenderedPage(context, sessionsResult([target]), "archived");
    await sessions.refreshList({ agentId: "main", archivedFilter: "archived" });
    page.querySelector<HTMLButtonElement>(".sessions-select")!.click();
    await page.updateComplete;
    const checkbox = () =>
      page.querySelector<HTMLInputElement>('.session-row input[type="checkbox"]');
    expect(checkbox()).not.toBeNull();
    checkbox()!.click();
    await page.updateComplete;
    const operation = page.deleteSessionFromMenu(target);
    await vi.waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        "sessions.delete",
        expect.objectContaining({ key: target.key }),
        { timeoutMs: 10 * 60_000 },
      ),
    );
    expect(page.result?.sessions).toEqual([]);
    const failure = new Error("cloud cleanup failed");
    response.reject(failure);
    await operation;
    expect(page.result?.sessions.map(({ key }) => key)).toContain(target.key);
    expect(page.error).toBe(failure);
    await page.updateComplete;
    expect(checkbox()?.checked).toBe(true);
    expect(request.mock.calls.map(([method]) => method)).not.toContain("sessions.patch");
    expect(request.mock.calls.map(([method]) => method)).not.toContain("sessions.patchMany");
  });

  it("does not let a write-scoped operator delete an active session", async () => {
    const target = { ...archived("agent:main:active"), archived: false };
    const sessions = createSessions();
    const page = await createRenderedPage(writeContext(sessions), sessionsResult([target], 1));
    await page.deleteSessionFromMenu(target);
    expect(sessions.deleteMany).not.toHaveBeenCalled();
    expect(page.error).toBe("You don’t have permission to do this.");
  });

  it("enumerates beyond a deep link and recovers moved rows without double deletion", async () => {
    const keys = ["agent:main:first", "agent:writer:repeated", "agent:writer:moved"];
    const listed = (indices: number[], more = false) => ({
      ...sessionsResult(indices.map((index) => archived(keys[index]!))),
      totalCount: 3,
      hasMore: more,
      nextOffset: more ? 2 : null,
    });
    const list = vi
      .fn<SessionCapability["list"]>()
      .mockResolvedValueOnce(listed([0, 1], true))
      .mockResolvedValueOnce(listed([1]))
      .mockResolvedValueOnce(listed([0, 1, 2]));
    const sessions = createSessions({
      list,
      deleteMany: vi.fn(async () => ({ deleted: keys, errors: [], preservedWorktrees: [] })),
    });
    const page = await mount(sessions, [archived(keys[0]!)], keys[0]!);
    page.querySelector<HTMLButtonElement>("#sessions-filter-popover button.danger")!.click();
    await vi.waitFor(() => expect(sessions.deleteMany).toHaveBeenCalledOnce());
    expect(list).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ offset: 2, limit: 1000, archivedFilter: "archived" }),
    );
    expect(list.mock.calls[0]![0]).not.toHaveProperty("search");
    expect(list.mock.calls[0]![0]).not.toHaveProperty("agentId");
    expect(showConfirmDialog).toHaveBeenCalledOnce();
    expect(sessions.deleteMany).toHaveBeenCalledWith(
      keys.map((key) => ({
        key,
        agentId: undefined,
        deleteTranscript: true,
        archivedOnly: true,
      })),
    );
  });

  it("admits one pending archive enumeration and allows a later attempt after Cancel", async () => {
    const target = archived("agent:main:only-visible");
    const older = archived("agent:main:older");
    const response = createDeferred<ReturnType<typeof sessionsResult>>();
    const list = vi
      .fn<SessionCapability["list"]>()
      .mockReturnValueOnce(response.promise)
      .mockResolvedValueOnce(sessionsResult([older], 1))
      .mockResolvedValue(sessionsResult([target], 1));
    const sessions = createSessions({ list });
    const page = await mount(sessions, [target]);
    vi.mocked(showConfirmDialog).mockResolvedValue(false);

    const first = page.deleteAllArchived();
    const repeat = page.deleteAllArchived();
    expect(list).toHaveBeenCalledOnce();
    response.resolve({
      ...sessionsResult([target], 1),
      totalCount: 2,
      hasMore: true,
      nextOffset: 1,
    });
    await Promise.all([first, repeat]);

    expect(list).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ offset: 1, limit: 1000, excludeSubagents: true }),
    );
    expect(showConfirmDialog).toHaveBeenCalledOnce();
    expect(showConfirmDialog).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: "Delete 2 archived sessions?" }),
    );
    await page.deleteAllArchived();
    expect(list).toHaveBeenCalledTimes(3);
    expect(showConfirmDialog).toHaveBeenCalledTimes(2);
    expect(sessions.deleteMany).not.toHaveBeenCalled();
    expect(page.result?.sessions).toEqual([target]);
  });

  it.each([
    [
      "missing page",
      "OpenClaw couldn’t load the list of archived sessions, so it didn’t delete any.",
    ],
    [
      "stalled page",
      "OpenClaw couldn’t load the next page of archived sessions, so it didn’t delete any.",
    ],
    ["incomplete list", "OpenClaw couldn’t list every archived session, so it didn’t delete any."],
    ["request error", "List unavailable"],
  ] as const)(
    "explains %s before confirming or deleting archived sessions",
    async (cause, message) => {
      const target = archived("agent:main:only-visible");
      const failure = new Error(message);
      const list = vi.fn<SessionCapability["list"]>(async (options) => {
        if (cause === "request error") {
          throw failure;
        }
        if (cause === "missing page") {
          return null;
        }
        return {
          ...sessionsResult([target], 1),
          ...(options?.offset ? {} : { totalCount: 2 }),
          hasMore: !options?.offset,
          nextOffset: cause === "stalled page" ? 0 : options?.offset ? null : 1,
        };
      });
      const sessions = createSessions({ list });
      const page = await mount(sessions, [target]);
      await page.deleteAllArchived();
      await page.updateComplete;
      expect(page.querySelector('[role="alert"]')?.textContent?.trim()).toBe(
        cause === "request error"
          ? message
          : `${message} To try again, choose Delete all archived in Filters.`,
      );
      if (cause === "request error") {
        expect(page.error).toBe(failure);
      }
      expect(showConfirmDialog).not.toHaveBeenCalled();
      expect(sessions.deleteMany).not.toHaveBeenCalled();
    },
  );
});

it("keeps a different selection made while bulk archive is waiting for confirmation", async () => {
  const garden = {
    key: "agent:main:garden",
    kind: "direct",
    sessionId: "garden",
    hasActiveRun: true,
  } as const;
  const library = { key: "agent:main:library", kind: "direct", sessionId: "library" } as const;
  const result = sessionsResult([garden, library]);
  const request = mockSessionRequests({
    "sessions.list": () => result,
    "sessions.subscribe": () => ({ subscribed: true }),
  });
  const { sessions, context } = createLiveSessionContext({
    request,
  } as unknown as GatewayBrowserClient);
  onTestFinished(() => sessions.dispose());
  const page = await createRenderedPage(context, result);
  onTestFinished(() => undoHeldArchive(garden.key));
  selectRows(page, garden);
  const archive = page.onArchiveSelected();
  selectRows(page, library);
  const outcome = await archive;
  expect([...page.selectedSessions.keys()]).toEqual([library.key]);
  expect(outcome).toBe("stale");
  expect(sessions.archiveVisibility(garden.key)).toBe("pending");
});
