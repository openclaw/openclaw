import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { GatewaySessionRow, SessionsPatchResult } from "../../api/types.ts";
import { createGatewayDeferredIntents } from "../../app/gateway-store.deferred-intents.ts";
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
) {
  const request = mockSessionRequests({
    "sessions.list": () => sessionsResult(rows()),
    "sessions.subscribe": () => ({ subscribed: true }),
    "sessions.patch": () => ({ ok: true, key: "", path: "", entry: {} }),
    "sessions.patchMany": patchMany,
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
      ([method]) => method === "sessions.patch" || method === "sessions.patchMany",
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

    it("queues Restore while the Gateway is reconnecting", async () => {
      const { page, writes, client, connection, context } = await mountArchivedSelection(
        async () => ({ outcomes: [] }),
        () => [owned(first), sibling],
        sessionsWrite,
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
      selectRows(page, first);
      await page.updateComplete;

      expect(selectionToolbarButton(page, "Restore").disabled).toBe(false);
      selectionToolbarButton(page, "Restore").click();

      await waitForFast(() => expect(context.gateway.snapshot.deferredIntentCount).toBe(1));
      expect(writes()).toHaveLength(0);
      await waitForFast(() =>
        expect(page.result?.sessions.map(({ key }) => key)).toEqual([sibling.key]),
      );
      await waitForFast(() =>
        expect(page.querySelector(".sessions-controls--selecting")).toBeNull(),
      );
      expect(page.selectedSessions.size).toBe(0);
      expect(page.querySelector('[role="alert"]')).toBeNull();
      connection.emit({ phase: "connected" });
      await deferred.flush();
      expect(writes()).toMatchObject([
        ["sessions.patch", { key: first.key, expectedSessionId: first.sessionId, archived: false }],
      ]);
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
