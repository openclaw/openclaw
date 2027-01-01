/* @vitest-environment jsdom */
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ControlUiAction } from "../../../../src/plugin-sdk/control-ui.js";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { GatewaySessionRow, SessionsListResult } from "../../api/types.ts";
import { showConfirmChoiceDialog, showConfirmDialog } from "../../components/confirm-dialog.ts";
import { showInputDialog } from "../../components/input-dialog.tsx";
import * as sessionMenuWork from "../../components/session-menu-work.ts";
import { agentRoster } from "../../e2e/agent-roster.test-support.ts";
import { i18n } from "../../i18n/lib/translate.ts";
import { createAgentIdentityCapability } from "../../lib/agents/identity.ts";
import type { SessionCapability, SessionListOptions } from "../../lib/sessions/index.ts";
import { sessionsResult } from "../../lib/sessions/session-capability.test-support.ts";
import type {
  SessionDeleteOutcome,
  SessionDeleteTarget,
} from "../../lib/sessions/session-capability.ts";
import { showToast } from "../../lib/toast.ts";
import { registerSessionPluginAction } from "../../test-helpers/control-ui-plugin-action.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { gatewayRequestError } from "../../test-helpers/gateway-errors.test-support.ts";
import {
  gatewayHelloForMethods,
  sessionMutationGatewayHello,
} from "../../test-helpers/gateway-methods.ts";
import {
  answerConfirmDialog,
  createModalDialogTestFixture,
  getRenderedModalDialog,
  waitForConfirmDialogActions,
} from "../../test-helpers/modal-dialog.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { createRouteLoaderOptions } from "../../test-helpers/route-loader-options.ts";
import {
  openSubmenu,
  selectMenuValue,
  settleSessionMenu,
} from "../../test-helpers/session-menu.ts";
import { waitForFast } from "../../test-helpers/wait-for.ts";
import { page as sessionsRoute, type SessionsRouteData } from "./route.ts";
import {
  createContext,
  createGateway,
  createManagedSessions,
  createPage,
  createRenderedPage,
  createSessions,
  liveSessions,
  mountMutation,
  openRowMenu,
  selectRows,
  sessionRow,
  withNotifyingAgentSelection,
} from "./sessions-page.test-support.ts";

vi.mock("../../components/confirm-dialog.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../components/confirm-dialog.ts")>()),
  showConfirmDialog: vi.fn(),
  showConfirmChoiceDialog: vi.fn(),
}));
vi.mock("../../lib/toast.ts", async (importOriginal) => {
  const toast = await importOriginal<typeof import("../../lib/toast.ts")>();
  return { ...toast, showToast: vi.fn(toast.showToast) };
});
vi.mock("../../components/input-dialog.tsx", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../components/input-dialog.tsx")>()),
  showInputDialog: vi.fn(),
}));
function capturedTarget(row: GatewaySessionRow) {
  return {
    key: row.key,
    agentId: undefined,
    expectedSessionId: row.sessionId,
    ...(row.archived === true ? { archivedOnly: true } : {}),
  };
}
function publishRows(managed: ReturnType<typeof createManagedSessions>, rows: GatewaySessionRow[]) {
  managed.publish(managed.subscribeList.mock.calls[0]![0], {
    result: sessionsResult(rows, 2),
    agentId: "main",
    loading: false,
    error: null,
  });
}
const emptyDeletion = () => ({ deleted: [], errors: [], preservedWorktrees: [] });
async function chooseAdvanced(
  page: Awaited<ReturnType<typeof createRenderedPage>>,
  row: GatewaySessionRow,
  action: string,
) {
  const menu = await openRowMenu(page, row);
  await openSubmenu(menu, "Advanced");
  await selectMenuValue(menu, action);
}
async function createDeletionPage(rows: GatewaySessionRow[], agentId = "main") {
  let serverRows = rows;
  const deleteRequest = vi.fn(
    async (target: SessionDeleteTarget): Promise<SessionDeleteOutcome> => {
      const deleted = serverRows.some((entry) => entry.key === target.key);
      serverRows = serverRows.filter((entry) => entry.key !== target.key);
      return { deleted };
    },
  );
  const { connection, sessions, context } = liveSessions(
    {
      "sessions.list": () => sessionsResult(serverRows, 1),
      "sessions.delete": (params) => deleteRequest(params as SessionDeleteTarget),
    },
    agentId,
  );
  const subscribe = vi.spyOn(sessions, "subscribeList");
  vi.spyOn(sessions, "deleteMany");
  context.agentSelection.state.selectedId = agentId;
  context.agentSelection.state.scopeId = agentId;
  const page = await createRenderedPage(context, sessionsResult(rows, 1), "all");
  await waitForFast(() => expect(page.loading).toBe(false));
  return {
    page,
    sessions,
    connection,
    deleteRequest,
    query: subscribe.mock.calls[0]![0],
    setRows: (next: GatewaySessionRow[]) => {
      serverRows = next;
    },
  };
}
afterEach(() => {
  document.body.replaceChildren();
  vi.mocked(showConfirmDialog).mockReset();
  vi.mocked(showConfirmChoiceDialog).mockReset();
  vi.mocked(showInputDialog).mockReset();
  vi.restoreAllMocks();
});
describe("sessions page lifecycle", () => {
  it.each(["pending", "completed"] as const)(
    "adopts the entering route's %s list without another request",
    async (completion) => {
      const response = createDeferred<SessionsListResult>();
      const linked = completion === "completed";
      const key = linked ? "agent:research:linked" : "agent:main:current";
      const row = sessionRow("current", { key });
      const result = sessionsResult([{ ...row, rowMode: "compact" }], 1);
      const { request, sessions, context } = liveSessions<SessionListOptions>({
        "sessions.subscribe": () => ({ subscribed: true }),
        "sessions.list": (params) =>
          params?.source === "sessions-page" ? response.promise : sessionsResult([], 1),
        "sessions.describe": () => ({ session: row }),
      });
      const refresh = vi.spyOn(sessions, "refreshList");
      const pageRequests = () =>
        request.mock.calls.filter(
          ([method, params]) => method === "sessions.list" && params?.source === "sessions-page",
        );
      let mountedPage: Awaited<ReturnType<typeof createPage>> | undefined;
      try {
        // SAFETY: The Sessions route loader returns these options, without a redirect or not-found.
        const routeData = (await sessionsRoute.loader!(
          context,
          createRouteLoaderOptions({
            pathname: "/sessions",
            search: linked ? `?session=${encodeURIComponent(key)}` : "",
            hash: "",
          }),
        )) as SessionsRouteData;
        expect(pageRequests()).toHaveLength(1);
        expect(pageRequests()[0]?.[1]).toMatchObject({
          agentId: linked ? "research" : "main",
          includeUnknown: linked,
          ...(linked ? { search: key } : {}),
        });
        if (completion === "completed") {
          response.resolve(result);
          await refresh.mock.results[0]!.value;
        }
        mountedPage = await createPage(context, routeData);
        expect(pageRequests()).toHaveLength(1);
        response.resolve(result);
        await waitForFast(() => expect(mountedPage?.result?.sessions[0]?.key).toBe(key));
        expect(pageRequests()).toHaveLength(1);
      } finally {
        response.resolve(result);
        mountedPage?.remove();
        sessions.dispose();
      }
    },
  );

  it("keeps the message query when reconnect replaces the client, not the viewer", async () => {
    const connection = createGateway();
    connection.emit({ selfUser: { id: "reader", name: "Reader" } });
    const row = sessionRow("harbor");
    const page = await createRenderedPage(
      createContext(connection.gateway, createSessions()),
      sessionsResult([row], 1),
    );
    page.updateTranscriptSearchQuery("west pier checklist");
    page.onToggleSelect(row.key);
    expect(page.selectedKeys.has(row.key)).toBe(true);

    connection.emit({
      phase: "reconnecting",
      client: createTestGatewayClient(async () => ({})),
      hello: null,
    });
    connection.emit({ phase: "connected", hello: sessionMutationGatewayHello() });
    expect(page.transcriptSearchQuery).toBe("west pier checklist");
    expect(page.selectedKeys.size).toBe(0);

    connection.emit({ selfUser: { id: "another-reader", name: "Another reader" } });
    expect(page.transcriptSearchQuery).toBe("");
  });

  it("retries a retained agent identity on roster publication after reconnect backoff", async () => {
    let now = 1_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const readIdentity = vi
      .fn()
      .mockResolvedValueOnce({ agentId: "main", name: "Before", avatar: "" })
      .mockRejectedValueOnce(new Error("Identity temporarily unavailable"))
      .mockResolvedValueOnce({ agentId: "main", name: "After", avatar: "" });
    const connection = createGateway(createTestGatewayClient(readIdentity));
    const agentIdentity = createAgentIdentityCapability(connection.gateway);
    const managed = createManagedSessions();
    const context = { ...createContext(connection.gateway, managed.sessions), agentIdentity };
    const row = sessionRow("webchat:identity");
    const page = await createRenderedPage(context, sessionsResult([row], 1), "all");
    const label = () => page.querySelector(".session-row__agent")?.getAttribute("aria-label");
    await waitForFast(() => expect(label()).toContain("Before"));

    connection.emit({ phase: "reconnecting" });
    connection.emit({ phase: "connected" });
    await agentIdentity.ensure(["main"]);
    expect(readIdentity).toHaveBeenCalledTimes(2);
    expect(label()).toContain("Before");

    publishRows(managed, [row]);
    await page.updateComplete;
    expect(readIdentity).toHaveBeenCalledTimes(2);
    now += 1_000;
    publishRows(managed, [row]);
    await waitForFast(() => expect(label()).toContain("After"));
    expect(readIdentity).toHaveBeenCalledTimes(3);
  });

  it.each([
    [new Error("Rename unavailable. Try again."), "Rename unavailable. Try again."],
    [
      gatewayRequestError("INVALID_REQUEST", "label already in use: Retryable rename", {
        details: { code: "ARCHIVED_SESSION_LABEL_IN_USE" },
      }),
      "An archived session uses this name. Look in Sessions → Archived.",
    ],
  ])("keeps a failed rename editable after %s", async (error, message) => {
    const actual = await vi.importActual<typeof import("../../components/input-dialog.tsx")>(
      "../../components/input-dialog.tsx",
    );
    vi.mocked(showInputDialog).mockImplementation(actual.showInputDialog);
    const fixture = createModalDialogTestFixture();
    const pending = createDeferred<Awaited<ReturnType<SessionCapability["patch"]>>>();
    const target = sessionRow("rename-command", { label: "Before rename" });
    const patch = vi
      .fn<SessionCapability["patch"]>()
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValue({
        ok: true,
        key: target.key,
        path: "",
        entry: { sessionId: target.sessionId! },
      });
    const { page } = await mountMutation({ patch });
    page.result = sessionsResult([target], 1);
    try {
      await selectMenuValue(await openRowMenu(page, target), "rename");
      const { modal } = await getRenderedModalDialog(document.body);
      const input = modal.querySelector<HTMLInputElement>('input[name="value"]')!;
      const form = modal.querySelector("form")!;
      input.value = "Retryable rename";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await waitForFast(() => expect(patch).toHaveBeenCalledOnce());
      await waitForFast(() => expect(input.disabled).toBe(true));
      pending.reject(error);
      await waitForFast(() =>
        expect(modal.querySelector('[role="alert"]')?.textContent).toContain(message),
      );
      expect(input.value).toBe("Retryable rename");
      expect(input.disabled).toBe(false);
      expect(document.activeElement).toBe(input);
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await waitForFast(() =>
        expect(document.body.querySelector("openclaw-modal-dialog")).toBeNull(),
      );
      expect(patch).toHaveBeenCalledTimes(2);
    } finally {
      pending.resolve(null);
      await fixture.cleanup();
    }
  });

  it("keeps command confirmation visible and reports a failed effect after the menu closes", async () => {
    const actual = await vi.importActual<typeof import("../../components/confirm-dialog.ts")>(
      "../../components/confirm-dialog.ts",
    );
    vi.mocked(showConfirmDialog).mockImplementation(actual.showConfirmDialog);
    const fixture = createModalDialogTestFixture();
    const pending = createDeferred<Awaited<ReturnType<SessionCapability["deleteMany"]>>>();
    const target = sessionRow("command", { label: "Command fixture" });
    const { page, sessions } = await mountMutation({ deleteMany: vi.fn(() => pending.promise) });
    page.result = sessionsResult([target], 1);
    try {
      await chooseAdvanced(page, target, "delete");
      const actions = await waitForConfirmDialogActions();
      expect((await getRenderedModalDialog(document.body)).dialog.open).toBe(true);
      expect(page.querySelector("openclaw-session-menu")).toBeNull();
      expect(sessions.deleteMany).not.toHaveBeenCalled();
      answerConfirmDialog(actions, "confirm");
      await waitForFast(() => expect(sessions.deleteMany).toHaveBeenCalledOnce());
      expect(page.textContent).toContain("Working");
      pending.reject(new Error("Deletion unavailable. Try again."));
      await waitForFast(() =>
        expect(page.querySelector('[role="alert"]')?.textContent).toContain(
          "Deletion unavailable. Try again.",
        ),
      );
      expect(page.textContent).not.toContain("Working");
      expect(page.textContent).toContain("Command fixture");
    } finally {
      pending.resolve(emptyDeletion());
      await fixture.cleanup();
    }
  });

  it("disables refresh during transport loss and restores it after reconnect", async () => {
    const { page, connection, sessions } = await mountMutation();
    const refreshList = vi.mocked(sessions.refreshList);
    const refresh = () => page.querySelector<HTMLButtonElement>(".sessions-toolbar__refresh")!;
    await waitForFast(() => expect(refresh().disabled).toBe(false));
    for (const phase of ["reconnecting", "offline"] as const) {
      connection.emit({ phase });
      await page.updateComplete;
      const requests = refreshList.mock.calls.length;
      expect(refresh().disabled).toBe(true);
      refresh().click();
      expect(refreshList).toHaveBeenCalledTimes(requests);
    }
    connection.emit({ phase: "connected", hello: sessionMutationGatewayHello() });
    await waitForFast(() => expect(refresh().disabled).toBe(false));
    const requests = refreshList.mock.calls.length;
    refresh().click();
    await waitForFast(() => expect(refreshList).toHaveBeenCalledTimes(requests + 1));
  });

  it("retires command status and isolates later commands after the agent scope changes", async () => {
    const pending = createDeferred<Awaited<ReturnType<SessionCapability["deleteMany"]>>>();
    const next = createDeferred<Awaited<ReturnType<SessionCapability["deleteMany"]>>>();
    const sessions = createSessions({
      deleteMany: vi.fn().mockReturnValueOnce(pending.promise).mockReturnValueOnce(next.promise),
    });
    const { context, changeScope } = withNotifyingAgentSelection(
      createContext(createGateway().gateway, sessions),
      "main",
    );
    const target = sessionRow("old-scope-command");
    const page = await createRenderedPage(context, sessionsResult([target], 1), "all");
    vi.mocked(showConfirmDialog).mockResolvedValue(true);
    try {
      await chooseAdvanced(page, target, "delete");
      await waitForFast(() => expect(sessions.deleteMany).toHaveBeenCalledOnce());
      expect(page.textContent).toContain("Working");
      changeScope("reviewer");
      await page.updateComplete;
      expect(page.textContent).not.toContain("Working");
      const nextTarget = sessionRow("new-scope-command", {
        key: "agent:reviewer:new-scope-command",
      });
      page.result = sessionsResult([nextTarget], 2);
      await chooseAdvanced(page, nextTarget, "delete");
      await waitForFast(() => expect(sessions.deleteMany).toHaveBeenCalledTimes(2));
      expect(page.textContent).toContain("Working");
      next.resolve(emptyDeletion());
      await waitForFast(() => expect(page.textContent).not.toContain("Working"));
      pending.reject(new Error("Old agent deletion failed"));
      await page.updateComplete;
      expect(page.textContent).not.toContain("Old agent deletion failed");
    } finally {
      pending.resolve(emptyDeletion());
      next.resolve(emptyDeletion());
    }
  });

  it("pins from the page menu without changing shared pin metadata", async () => {
    const row = sessionRow("personal-pin", { pinned: true, sharingRole: "viewer" });
    const sessions = createSessions();
    const context = createContext(createGateway().gateway, sessions);
    const page = await createRenderedPage(context, sessionsResult([row], 1));
    const menu = await openRowMenu(page, row);
    const entry = menu.querySelector('[value="toggle-pin"]');
    expect(entry).not.toBeNull();
    expect(entry?.hasAttribute("disabled")).toBe(false);
    await selectMenuValue(menu, "toggle-pin");
    expect(context.navigation.snapshot.sidebarEntries).toContain("session:" + row.key);
    expect(sessions.patch).not.toHaveBeenCalled();
    expect(row.pinned).toBe(true);
  });
  it.each([false, true])(
    "reports owner assignment failure only in its current page (retired: %s)",
    async (retired) => {
      const row = sessionRow("assignment", {
        sessionId: "assignment-session",
        label: "Assignment fixture",
      });
      const failure = new Error("Assignment unavailable. Try again.");
      const assignment = createDeferred<unknown>();
      const { request, connection, sessions, context } = liveSessions(
        {
          "sessions.assignOwner": () => assignment.promise,
          "sessions.list": () => sessionsResult([row], 1),
          "users.list": () => ({ profiles: [] }),
        },
        "main",
      );
      const assignOwner = vi.spyOn(sessions, "assignOwner");
      context.agents.state.agentsList = agentRoster(
        { main: "Main", reviewer: "Reviewer" },
        "main",
        "per-sender",
      );
      const page = await createRenderedPage(context, sessionsResult([row], 1));
      await waitForFast(() => expect(page.loading).toBe(false));
      const menu = await openRowMenu(page, row);
      await openSubmenu(menu, "Assign to…");
      await selectMenuValue(menu, "assign-owner:agent:reviewer");
      await waitForFast(() =>
        expect(request).toHaveBeenCalledWith("sessions.assignOwner", {
          key: row.key,
          owner: { type: "agent", id: "reviewer" },
        }),
      );
      if (retired) {
        connection.emit({ phase: "reconnecting", client: null });
      }
      assignment.reject(failure);
      if (retired) {
        await assignOwner.mock.results[0]!.value;
        await page.updateComplete;
        expect(page.textContent).not.toContain(failure.message);
      } else {
        await expect(assignOwner.mock.results[0]!.value).rejects.toBe(failure);
        await waitForFast(() => expect(page.textContent).toContain(failure.message));
        expect(page.textContent).toContain("Assignment fixture");
      }
    },
  );

  it.each(["startup", "same-client reconnect"])(
    "loads the current query and routes the configured main session without config on %s",
    async (ordering) => {
      const sidebar = createDeferred<SessionsListResult>();
      const result = (key: string) => sessionsResult([{ key, kind: "direct", updatedAt: 1 }], 1);
      let pageRequests = 0;
      const { connection, sessions, context } = liveSessions<{ includeUnknown?: boolean }>(
        {
          "sessions.subscribe": () => ({ subscribed: true }),
          "sessions.list": (params) =>
            params?.includeUnknown === false
              ? result(`agent:main:current-${++pageRequests}`)
              : sidebar.promise,
        },
        undefined,
        ordering === "startup" ? "connecting" : undefined,
      );
      context.agents.state.agentsList = {
        ...agentRoster({ main: "Main" }, "main", "per-sender"),
        mainKey: "workspace",
      };
      const routeData = (await sessionsRoute.loader!(
        context,
        createRouteLoaderOptions({ pathname: "/sessions", search: "", hash: "" }),
      )) as SessionsRouteData;
      connection.emit({ phase: "connected" });
      let mountedPage: Awaited<ReturnType<typeof createPage>> | undefined;
      try {
        expect(routeData).toEqual({ linkedSessionKey: null, statusFilter: "active" });
        const page = await createPage(context, routeData);
        mountedPage = page;
        await waitForFast(() => expect(page.result?.sessions[0]?.key).toBe("agent:main:current-1"));
        if (ordering === "same-client reconnect") {
          connection.emit({ phase: "reconnecting" });
          connection.emit({ phase: "connected", hello: sessionMutationGatewayHello() });
          sidebar.resolve(result("agent:main:sidebar"));
          await waitForFast(() =>
            expect(page.result?.sessions[0]?.key).toBe("agent:main:current-2"),
          );
        }
        const expectedRequests = ordering === "startup" ? 1 : 2;
        expect(pageRequests).toBe(expectedRequests);

        sidebar.resolve(result("agent:main:sidebar"));
        await waitForFast(() =>
          expect(sessions.state.result?.sessions[0]?.key).toBe("agent:main:sidebar"),
        );
        connection.emit({ sessionKey: "agent:main:other" });
        await page.updateComplete;
        expect(pageRequests).toBe(expectedRequests);
        expect(page.result?.sessions[0]?.key).toBe(`agent:main:current-${expectedRequests}`);
        expect(page.mainKey).toBe("workspace");
        page.onNavigateToChat("agent:main:workspace");
        expect(context.navigate).toHaveBeenCalledWith(
          "chat",
          expect.objectContaining({ pathname: "/chat/main" }),
        );
      } finally {
        sidebar.resolve(result("agent:main:sidebar"));
        mountedPage?.remove();
        sessions.dispose();
      }
    },
  );

  it("reports a connection error instead of silently dropping a patch", async () => {
    const { page, connection, sessions } = await mountMutation({ patch: vi.fn() });
    connection.emit({ phase: "reconnecting", client: null });
    expect(await page.patchSession("agent:main:main", { label: "renamed" })).toEqual({
      status: "failed",
      error: "Connect to the Gateway to change sessions.",
    });
    expect(sessions.patch).not.toHaveBeenCalled();
    expect(page.error).toBe("Connect to the Gateway to change sessions.");
  });

  it.each([false, true])(
    "retargets only the deleted incarnation (replaced: %s)",
    async (replaced) => {
      const target = sessionRow("work", { key: "agent:writer:work" });
      const { page, sessions, connection, deleteRequest, query, setRows } =
        await createDeletionPage([target], "writer");
      const requestStarted = createDeferred();
      const response = createDeferred<SessionDeleteOutcome>();
      deleteRequest.mockImplementationOnce(() => {
        requestStarted.resolve();
        return response.promise;
      });
      connection.emit({ sessionKey: target.key });
      vi.mocked(showConfirmDialog).mockResolvedValue(true);
      const selectRow = async () => {
        page.querySelector<HTMLButtonElement>(".sessions-select")?.click();
        await page.updateComplete;
        const checkbox = page.querySelector<HTMLInputElement>(
          '.session-row input[type="checkbox"]',
        );
        expect(checkbox).not.toBeNull();
        checkbox!.click();
      };
      try {
        await selectRow();
        await page.updateComplete;
        const button = page.querySelector<HTMLButtonElement>(".sessions-selection__delete");
        expect(button).toBeDefined();
        button!.click();
        await requestStarted.promise;
        expect(deleteRequest).toHaveBeenCalledExactlyOnceWith({
          key: target.key,
          deleteTranscript: true,
          expectedSessionId: target.sessionId,
        });
        const replacement = { ...target, sessionId: "replacement-work", label: "New work" };
        setRows(replaced ? [replacement] : []);
        if (replaced) {
          await sessions.refreshList({ ...query, force: true });
          await page.updateComplete;
          expect(page.result?.sessions).toEqual([replacement]);
          await selectRow();
          await page.updateComplete;
          expect(page.selectedSessions.get(target.key)?.sessionId).toBe(replacement.sessionId);
        }
        response.resolve({ deleted: true });
        await vi.mocked(sessions.deleteMany).mock.results[0]!.value;
        await page.updateComplete;
        if (replaced) {
          expect.soft(connection.setSessionKey).not.toHaveBeenCalled();
          expect.soft(page.selectedSessions.get(target.key)?.sessionId).toBe(replacement.sessionId);
          expect.soft(sessions.state.deletedSessions).toEqual([]);
          expect(page.result?.sessions).toEqual([replacement]);
        } else {
          expect(connection.setSessionKey).toHaveBeenCalledWith("agent:writer:main");
          expect(page.result?.sessions).toEqual([]);
          expect(page.selectedSessions.size).toBe(0);
        }
      } finally {
        response.resolve({ deleted: false });
        await vi.mocked(sessions.deleteMany).mock.results[0]?.value;
      }
    },
  );

  it("preserves confirmed archived identity when a replacement becomes active", async () => {
    const confirmation = createDeferred<boolean>();
    vi.mocked(showConfirmDialog).mockReturnValueOnce(confirmation.promise);
    const target = sessionRow("confirmed", { archived: true });
    const { page, sessions } = await mountMutation();
    page.result = sessionsResult([target], 1);
    selectRows(page, target);
    const deleting = page.deleteSelected();
    expect(showConfirmDialog).toHaveBeenCalledOnce();
    sessions.state.result = sessionsResult(
      [{ ...target, sessionId: "replacement", archived: false }],
      2,
    );
    confirmation.resolve(true);
    await deleting;
    expect(sessions.deleteMany).toHaveBeenCalledWith([capturedTarget(target)]);
  });

  it("stops when a newly linked automation cannot be inspected after selection", async () => {
    vi.mocked(showConfirmDialog).mockResolvedValue(true);
    const target = sessionRow("gained-automation");
    const { page, sessions } = await mountMutation();
    page.result = sessionsResult([target], 1);
    selectRows(page, target);
    page.result = sessionsResult([{ ...target, hasAutomation: true }], 2);
    await page.deleteSelected();
    expect(showConfirmDialog).toHaveBeenCalledOnce();
    expect(sessions.deleteMany).not.toHaveBeenCalled();
  });

  it.each(["manage", "partial", "archived", "changed", "period", "writer", "retained"] as const)(
    "reviews all source jobs before %s deletion",
    async (mode) => {
      const retained = sessionRow("first", { archived: true });
      const rows = [retained, sessionRow("second", { archived: true })];
      const { page, sessions, connection, context } = await mountMutation({
        list: vi.fn(async () => sessionsResult(rows)),
      });
      const updates: unknown[] = [];
      let reviewed = false;
      const client = createTestGatewayClient(async (method, params) => {
        if (method === "cron.list") {
          if (mode === "retained") {
            return { jobs: [], total: 0, hasMore: false };
          }
          const id = asOptionalRecord(params)?.sessionId;
          const jobs = [
            {
              id,
              name: id,
              enabled: mode !== "archived" && mode !== "writer",
              sessionRelation: "source",
              configRevision: reviewed && mode === "changed" ? "edited" : "reviewed",
            },
            {
              id: "temporary",
              name: "Reminder",
              enabled: true,
              sessionRelation: "source",
              lifetime: "temporary",
              retirementRetentionMs: reviewed && mode === "period" ? 3600000 : 604800000,
            },
            {
              id: "retired",
              name: "Previous check",
              enabled: false,
              lifetime: "temporary",
              sessionRelation: "source",
              state: { retiredAtMs: 1000 },
            },
            { id: "target", name: "Remote", enabled: true, sessionRelation: "target" },
            { id: "unknown", name: "Old", enabled: true, sessionRelation: "unresolved" },
          ];
          return { jobs, total: jobs.length, hasMore: false };
        }
        if (method === "cron.update") {
          updates.push(params);
          if (updates.length >= 2) {
            throw new Error("revision mismatch");
          }
          return { id: asOptionalRecord(params)?.id, enabled: false };
        }
        if (method === "cron.get") {
          return { id: asOptionalRecord(params)?.id, enabled: true, configRevision: "reviewed" };
        }
        return { profiles: [] };
      });
      connection.emit({
        client,
        hello: gatewayHelloForMethods(
          ["sessions.delete", "cron.list", "cron.update"],
          mode === "writer" ? ["operator.read", "operator.write"] : ["operator.admin"],
        ),
      });
      page.result = sessionsResult(rows);
      selectRows(page, ...rows);
      if (mode === "retained") {
        vi.mocked(showConfirmDialog).mockImplementationOnce(async () => {
          page.result = sessionsResult([retained], 2);
          return true;
        });
        await page.deleteSelected();
        expect(sessions.deleteMany).toHaveBeenCalledWith([capturedTarget(retained)]);
        return;
      }
      vi.mocked(showConfirmChoiceDialog).mockImplementation(async () => {
        reviewed = true;
        return mode === "manage" ? "alternative" : "confirm";
      });
      vi.mocked(showConfirmDialog).mockResolvedValue(false);
      if (mode === "archived") {
        await page.deleteAllArchived();
      } else {
        await page.deleteSelected();
      }
      if (mode !== "partial") {
        expect(updates).toEqual([]);
      }
      if (mode === "writer") {
        expect(showConfirmChoiceDialog).not.toHaveBeenCalled();
        expect(sessions.deleteMany).not.toHaveBeenCalled();
        return;
      }
      const prompt = vi.mocked(showConfirmChoiceDialog).mock.calls[0]?.[0];
      if (mode === "archived") {
        const details = prompt?.details;
        if (typeof details !== "function") {
          throw new Error("Expected the deletion review");
        }
        const review = mountSolid(details);
        try {
          const sections = review.container.querySelectorAll("section");
          expect(sections).toHaveLength(3);
          expect(sections[0]?.textContent).toContain("Reminder");
          expect(sections[0]?.textContent).toContain("7 days");
          expect(sections[2]?.textContent).toContain("Previous check");
          expect(sections[2]?.textContent).toContain("Remote");
          expect(sections[2]?.textContent).toContain("Old");
        } finally {
          review.unmount();
        }
        expect(sessions.deleteMany).toHaveBeenCalledOnce();
        return;
      }
      expect(sessions.deleteMany).not.toHaveBeenCalled();
      if (mode === "manage") {
        expect(context.navigate).toHaveBeenCalledWith("cron");
      } else if (mode === "partial") {
        expect(updates).toEqual(
          [rows[0]!, rows[1]!, rows[1]!].map((row) => ({
            id: row.sessionId,
            expectedConfigRevision: "reviewed",
            patch: { enabled: false },
          })),
        );
        expect(showConfirmDialog).toHaveBeenCalledOnce();
      }
    },
  );

  it.each([
    { landed: true, writes: 1 },
    { landed: false, writes: 2 },
  ])("settles a lost pause answer before deleting (landed=$landed)", async ({ landed, writes }) => {
    const target = sessionRow("lost-pause", { hasAutomation: true });
    const { page, sessions, connection } = await mountMutation();
    const job = {
      id: "backup",
      name: "Nightly backup",
      enabled: true,
      sessionRelation: "source",
      configRevision: "reviewed",
    };
    let updates = 0;
    const client = createTestGatewayClient(async (method) => {
      if (method === "cron.list") {
        return { jobs: [{ ...job }], total: 1, hasMore: false };
      }
      if (method === "cron.get") {
        return { ...job };
      }
      if (method === "cron.update") {
        updates++;
        job.enabled = updates === 1 && !landed;
        if (updates === 1) {
          throw new Error("connection closed");
        }
        return { ...job };
      }
      return { profiles: [] };
    });
    connection.emit({
      client,
      hello: gatewayHelloForMethods(
        ["sessions.delete", "cron.list", "cron.update"],
        ["operator.admin"],
      ),
    });
    page.result = sessionsResult([target]);
    selectRows(page, target);
    vi.mocked(showConfirmChoiceDialog).mockResolvedValue("confirm");
    vi.mocked(showConfirmDialog).mockClear().mockResolvedValue(false);
    vi.mocked(sessions.deleteMany).mockImplementationOnce(async () => {
      expect(job.enabled).toBe(false);
      return { deleted: [target.key], errors: [], preservedWorktrees: [] };
    });
    await page.deleteSelected();
    expect(sessions.deleteMany).toHaveBeenCalledOnce();
    expect(updates).toBe(writes);
    expect(showConfirmDialog).not.toHaveBeenCalled();
  });

  it.each(["access lost", "edited"] as const)(
    "deletes nothing when the reviewed job can no longer be paused: %s",
    async (change) => {
      const target = sessionRow("changed-pause", { hasAutomation: true });
      const { page, sessions, connection } = await mountMutation();
      const job = {
        id: "backup",
        name: "Nightly backup",
        enabled: true,
        sessionRelation: "source",
        configRevision: "reviewed",
      };
      const notFound = () =>
        new GatewayRequestError({
          code: "INVALID_REQUEST",
          message: "unknown cron job id",
          details: { code: "CRON_JOB_NOT_FOUND" },
        });
      let lists = 0;
      const writes: unknown[] = [];
      const client = createTestGatewayClient(async (method, params) => {
        if (method === "cron.list") {
          const jobs = [{ ...job }];
          if (++lists === 2 && change === "edited") {
            job.configRevision = "edited";
          }
          return { jobs, total: 1, hasMore: false };
        }
        if (method === "cron.get" || method === "cron.update") {
          if (change === "access lost") {
            throw notFound();
          }
          if (method === "cron.update") {
            const expected = asOptionalRecord(params)?.expectedConfigRevision;
            writes.push(expected);
            if (expected !== job.configRevision) {
              throw new GatewayRequestError({ code: "INVALID_REQUEST", message: "changed" });
            }
            job.enabled = false;
          }
          return { ...job };
        }
        return { profiles: [] };
      });
      connection.emit({
        client,
        hello: gatewayHelloForMethods(
          ["sessions.delete", "cron.list", "cron.update"],
          ["operator.admin"],
        ),
      });
      page.result = sessionsResult([target]);
      selectRows(page, target);
      vi.mocked(showConfirmChoiceDialog).mockResolvedValue("confirm");
      vi.mocked(showConfirmDialog)
        .mockClear()
        .mockImplementation(async () => {
          expect(sessions.deleteMany).not.toHaveBeenCalled();
          expect(job.enabled).toBe(true);
          return change === "edited";
        });
      await page.deleteSelected();
      expect(showConfirmDialog).toHaveBeenCalledOnce();
      expect(vi.mocked(showConfirmDialog).mock.calls[0]?.[0]).toMatchObject({
        message: "Couldn’t confirm that “Nightly backup” is paused. No chats were deleted.",
        confirmLabel: "Try again",
      });
      if (change === "edited") {
        expect(writes).toEqual(["reviewed", "edited"]);
        expect(sessions.deleteMany).toHaveBeenCalledOnce();
      } else {
        expect(sessions.deleteMany).not.toHaveBeenCalled();
      }
    },
  );

  it("names the automations that stay off when a later one can't be paused", async () => {
    const target = sessionRow("partly-paused", { hasAutomation: true });
    const { page, sessions, connection } = await mountMutation();
    const jobs = ["Nightly backup", "Weekly report", "Morning brief"].map((name) => ({
      id: name,
      name,
      enabled: true,
      sessionRelation: "source",
      configRevision: "reviewed",
    }));
    const client = createTestGatewayClient(async (method, params) => {
      if (method === "cron.list") {
        return { jobs: jobs.map((job) => ({ ...job })), total: jobs.length, hasMore: false };
      }
      const job = jobs.find(({ id }) => id === asOptionalRecord(params)?.id);
      if (!job) {
        return { profiles: [] };
      }
      if (job.name === "Morning brief") {
        throw new Error("unavailable");
      }
      const patch = asOptionalRecord(asOptionalRecord(params)?.patch);
      if (method === "cron.update" && patch?.enabled === false) {
        job.enabled = false;
      }
      return { ...job };
    });
    connection.emit({
      client,
      hello: gatewayHelloForMethods(
        ["sessions.delete", "cron.list", "cron.update"],
        ["operator.admin"],
      ),
    });
    page.result = sessionsResult([target]);
    selectRows(page, target);
    vi.mocked(showConfirmChoiceDialog).mockResolvedValue("confirm");
    vi.mocked(showConfirmDialog).mockClear().mockResolvedValue(false);
    await page.deleteSelected();
    expect(vi.mocked(showConfirmDialog).mock.calls[0]?.[0]).toMatchObject({
      message:
        "Couldn’t confirm that “Morning brief” is paused. No chats were deleted. Already paused, and staying off: “Nightly backup”, “Weekly report”.",
      confirmLabel: "Try again",
    });
    expect(jobs.map(({ enabled }) => enabled)).toEqual([false, false, true]);
    expect(sessions.deleteMany).not.toHaveBeenCalled();
  });

  async function pausingDelete(
    answer: (method: string, job: { enabled: boolean }) => Promise<unknown>,
    count = 1,
  ) {
    const targets = Array.from({ length: count }, (_, index) =>
      sessionRow(`pausing-${index}`, { hasAutomation: true }),
    );
    const { page, sessions, connection } = await mountMutation();
    const job = {
      id: "backup",
      name: "Nightly backup",
      enabled: true,
      sessionRelation: "source",
      configRevision: "reviewed",
    };
    const calls: string[] = [];
    const client = createTestGatewayClient(async (method, _params, options) => {
      if (method === "cron.list") {
        return { jobs: [{ ...job }], total: 1, hasMore: false };
      }
      if (method !== "cron.update" && method !== "cron.get") {
        return { profiles: [] };
      }
      calls.push(method);
      const limit = options?.timeoutMs;
      return Promise.race([
        answer(method, job),
        new Promise((_, reject) => {
          if (typeof limit === "number") {
            setTimeout(() => reject(new Error("request timed out")), limit);
          }
        }),
      ]);
    });
    connection.emit({
      client,
      hello: gatewayHelloForMethods(
        ["sessions.delete", "cron.list", "cron.update"],
        ["operator.admin"],
      ),
    });
    page.result = sessionsResult(targets);
    selectRows(page, ...targets);
    vi.mocked(showConfirmChoiceDialog).mockResolvedValue("confirm");
    vi.mocked(showConfirmDialog).mockResolvedValue(false);
    vi.mocked(showToast).mockClear();
    return { page, sessions, connection, client, job, calls };
  }
  const silence = () => createDeferred<never>().promise;

  it("deletes after a pause that timed out but was saved", async () => {
    const { page, sessions, job, calls } = await pausingDelete(async (method, current) => {
      if (method === "cron.get") {
        return { ...current };
      }
      current.enabled = false;
      return silence();
    });
    vi.useFakeTimers();
    try {
      void page.deleteSelected();
      await vi.advanceTimersByTimeAsync(9_900);
      expect(sessions.deleteMany).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(200);
      expect(sessions.deleteMany).toHaveBeenCalledOnce();
      expect(calls).toEqual(["cron.update", "cron.get"]);
      expect(job.enabled).toBe(false);
      expect(showConfirmDialog).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops after one timed-out pause and read, and Try again sees the late pause", async () => {
    const { page, sessions, job, calls } = await pausingDelete(silence);
    vi.mocked(showConfirmDialog).mockImplementationOnce(async () => {
      expect(sessions.deleteMany).not.toHaveBeenCalled();
      job.enabled = false;
      return true;
    });
    vi.useFakeTimers();
    try {
      void page.deleteSelected();
      await vi.advanceTimersByTimeAsync(14_900);
      expect(showConfirmDialog).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(200);
      expect(showConfirmDialog).toHaveBeenCalledOnce();
      expect(vi.mocked(showConfirmDialog).mock.calls[0]?.[0]).toMatchObject({
        title: "Deletion stopped",
        confirmLabel: "Try again",
      });
      expect(calls).toEqual(["cron.update", "cron.get"]);
      expect(sessions.deleteMany).toHaveBeenCalledOnce();
      expect(showToast).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    {
      count: 1,
      message:
        "The chat wasn’t deleted because the connection was lost. Some of its automations may already be paused.",
    },
    {
      count: 2,
      message:
        "The chats weren’t deleted because the connection was lost. Some of their automations may already be paused.",
    },
  ])("says once that a lost connection ended the delete (chats=$count)", async (row) => {
    const reply = createDeferred<never>();
    const { page, sessions, connection, calls } = await pausingDelete((method, job) => {
      job.enabled = false;
      return method === "cron.update" ? reply.promise : Promise.reject(new Error("not connected"));
    }, row.count);
    const deleting = page.deleteSelected();
    await waitForFast(() => expect(calls).toEqual(["cron.update"]));
    connection.emit({ phase: "reconnecting" });
    reply.reject(new Error("connection closed"));
    await deleting;
    connection.emit({ phase: "connected" });
    await page.updateComplete;
    expect(vi.mocked(showToast).mock.calls).toEqual([
      [{ severity: "warning", message: row.message, durationMs: null }],
    ]);
    expect(sessions.deleteMany).not.toHaveBeenCalled();
    expect(showConfirmDialog).not.toHaveBeenCalled();
    expect(calls.filter((method) => method === "cron.update")).toHaveLength(1);
  });

  it("says that a connection lost while the delete is stopped ended it", async () => {
    const { page, sessions, connection } = await pausingDelete(() =>
      Promise.reject(new Error("unavailable")),
    );
    vi.mocked(showConfirmDialog).mockImplementationOnce(async () => {
      connection.emit({ phase: "reconnecting" });
      return false;
    });
    await page.deleteSelected();
    expect(showToast).toHaveBeenCalledOnce();
    expect(sessions.deleteMany).not.toHaveBeenCalled();
  });

  it.each(["cancels", "leaves the page", "is replaced by another sign-in"] as const)(
    "shows no connection message when the person %s",
    async (ending) => {
      const reply = createDeferred<never>();
      const { page, sessions, connection, calls } = await pausingDelete((method) =>
        ending !== "cancels" && method === "cron.update"
          ? reply.promise
          : Promise.reject(new Error("unavailable")),
      );
      const deleting = page.deleteSelected();
      await waitForFast(() => expect(calls).toContain("cron.update"));
      if (ending === "leaves the page") {
        page.remove();
      } else if (ending === "is replaced by another sign-in") {
        connection.emit({
          client: createTestGatewayClient(async () => ({ profiles: [] })),
          phase: "connecting",
        });
      }
      reply.promise.catch(() => undefined);
      reply.reject(new Error("connection closed"));
      await deleting;
      connection.emit({ phase: "reconnecting" });
      expect(showConfirmDialog).toHaveBeenCalledTimes(ending === "cancels" ? 1 : 0);
      expect(showToast).not.toHaveBeenCalled();
      expect(sessions.deleteMany).not.toHaveBeenCalled();
    },
  );

  it.each(["deselects the chat", "leaves the page"] as const)(
    "sends no second pause once the person %s",
    async (ending) => {
      const read = createDeferred<unknown>();
      const { page, sessions, job, calls } = await pausingDelete((method) =>
        method === "cron.get" ? read.promise : Promise.reject(new Error("unavailable")),
      );
      const deleting = page.deleteSelected();
      await waitForFast(() => expect(calls).toEqual(["cron.update", "cron.get"]));
      if (ending === "deselects the chat") {
        selectRows(page);
      } else {
        page.remove();
      }
      read.resolve({ ...job });
      await deleting;
      expect(calls).toEqual(["cron.update", "cron.get"]);
      expect(showConfirmDialog).not.toHaveBeenCalled();
      expect(showToast).not.toHaveBeenCalled();
      expect(sessions.deleteMany).not.toHaveBeenCalled();
    },
  );

  it("publishes unrelated roster updates while an optimistic deletion is pending", async () => {
    const target = sessionRow("before");
    const arrived = sessionRow("arrived", { updatedAt: 2 });
    const { page, sessions, deleteRequest, query, setRows } = await createDeletionPage([target]);
    const deleted = createDeferred<SessionDeleteOutcome>();
    deleteRequest.mockReturnValueOnce(deleted.promise);
    selectRows(page, target);
    vi.mocked(showConfirmDialog).mockResolvedValue(true);
    const deleting = page.deleteSelected();
    await waitForFast(() => expect(deleteRequest).toHaveBeenCalledOnce());
    expect(page.result?.sessions).toEqual([]);
    setRows([target, arrived]);
    await sessions.refreshList({ ...query, force: true });
    expect(page.result?.sessions.map(({ key }) => key)).toEqual([arrived.key]);
    setRows([arrived]);
    deleted.resolve({ deleted: true });
    await deleting;
    expect(page.result?.sessions).toEqual([arrived]);
    expect(page.selectedSessions.size).toBe(0);
  });

  it("does not delete after the Gateway changes during confirmation", async () => {
    const confirmation = createDeferred<boolean>();
    vi.mocked(showConfirmDialog).mockReturnValueOnce(confirmation.promise);
    const { page, sessions, connection } = await mountMutation({ deleteMany: vi.fn() });
    const target = sessionRow("old");
    page.result = sessionsResult([target], 1);
    selectRows(page, target);
    const deleting = page.deleteSelected();
    connection.emit({ phase: "reconnecting", client: null });
    confirmation.resolve(true);
    await deleting;
    expect(sessions.deleteMany).not.toHaveBeenCalled();
  });

  it("derives per-row archive gates and retains failed selections", async () => {
    const active = sessionRow("active", { archived: false, label: "Garden" });
    const archived = sessionRow("archived", { archived: true });
    const retryError = "Workspace busy";
    const { page, sessions, deleteRequest } = await createDeletionPage([active, archived]);
    deleteRequest.mockRejectedValueOnce(new Error(retryError));
    selectRows(page, active, archived);
    vi.mocked(showConfirmDialog).mockResolvedValue(true);
    await page.deleteSelected();
    expect(sessions.deleteMany).toHaveBeenCalledWith([
      capturedTarget(active),
      capturedTarget(archived),
    ]);
    expect(page.result).toMatchObject({
      count: 1,
      sessions: [{ key: active.key, archived: false }],
    });
    expect([...page.selectedSessions.keys()]).toEqual([active.key]);
    expect(page.error).toBe("Garden: Workspace busy");
  });

  it("drops stale mutation state, errors, menus, and navigation after disconnect", async () => {
    const deleted = createDeferred<Awaited<ReturnType<SessionCapability["deleteMany"]>>>();
    const patched = createDeferred<Awaited<ReturnType<SessionCapability["patch"]>>>();
    const forked = createDeferred<Awaited<ReturnType<SessionCapability["createResult"]>>>();
    const groups = createDeferred<Awaited<ReturnType<SessionCapability["groupsCreate"]>>>();
    const { page, sessions, connection, context } = await mountMutation({
      deleteMany: vi.fn(() => deleted.promise),
      patch: vi.fn(() => patched.promise),
      createResult: vi.fn(() => forked.promise),
      groupsCreate: vi.fn(() => groups.promise),
    });
    const target = sessionRow("main", { key: "main" });
    page.result = sessionsResult([target], 1);
    selectRows(page, target);
    page.openSessionMenu(target, { x: 10, y: 20 }, document.createElement("button"));
    vi.mocked(showConfirmDialog).mockResolvedValue(true);
    const requests = [
      page.deleteSelected(),
      page.patchSession("main", { archived: true }, undefined, target.sessionId),
      page.forkSession("main"),
      page.rememberCustomGroup("Stale group"),
    ];
    await waitForFast(() => expect(sessions.deleteMany).toHaveBeenCalledOnce());
    connection.emit({ phase: "reconnecting" });
    deleted.resolve({
      deleted: ["main"],
      errors: [{ target: { key: "main" }, error: new Error("stale delete error") }],
      preservedWorktrees: [],
    });
    patched.resolve({ ok: true, key: "main", path: "", entry: { sessionId: target.sessionId! } });
    forked.resolve({
      key: "forked",
      entry: { sessionId: "forked-id" },
      initialRun: { status: "idle" },
    });
    groups.reject(new Error("stale group error"));
    expect(await Promise.all(requests)).toEqual(["stale", "stale", "stale", "stale"]);
    expect(page.result?.sessions.map(({ key }) => key)).toEqual(["main"]);
    expect([...page.selectedSessions.keys()]).toEqual(["main"]);
    expect([page.error, page.sessionMenu]).toEqual([null, null]);
    expect(connection.setSessionKey).not.toHaveBeenCalled();
    expect(context.navigate).not.toHaveBeenCalled();
  });

  it.each([
    ["global", "main"],
    ["global", "work"],
    ["agent:main:desk", "main"],
    ["agent:work:desk", "work"],
  ])("forks the visible %s row for %s", async (key, agentId) => {
    const sessions = createSessions({
      createResult: vi.fn<SessionCapability["createResult"]>(async () => ({
        key: `agent:${agentId}:dashboard:forked`,
        entry: { sessionId: "forked-id" },
        initialRun: { status: "idle" },
      })),
    });
    const connection = createGateway();
    const context = createContext(connection.gateway, sessions);
    context.agentSelection.state.scopeId = null;
    const row = sessionRow(key, {
      key,
      agentId,
      kind: key === "global" ? "global" : "direct",
      sharingRole: "owner",
    });
    const page = await createRenderedPage(context, sessionsResult([row], 1), "all");
    await chooseAdvanced(page, row, "fork");
    await waitForFast(() => expect(sessions.createResult).toHaveBeenCalledOnce());
    expect(sessions.createResult).toHaveBeenCalledWith(
      { parentSessionKey: key, fork: true, ...(key === "global" ? { agentId } : {}) },
      { signal: expect.any(AbortSignal) },
    );
  });

  it.each(["operator.write", "operator.sessions.write"])(
    "forks an active owned session with %s",
    async (scope) => {
      const { page, sessions, connection } = await mountMutation({
        createResult: vi.fn<SessionCapability["createResult"]>(async () => ({
          key: "active-fork",
          entry: { sessionId: "active-fork-id" },
          initialRun: { status: "idle" },
        })),
      });
      connection.emit({ hello: gatewayHelloForMethods(["sessions.create"], [scope]) });
      page.result = sessionsResult([sessionRow("main", { key: "main", sharingRole: "owner" })], 1);
      await page.forkSession("main", true);
      expect(sessions.createResult).toHaveBeenCalledWith(
        {
          parentSessionKey: "main",
          fork: true,
          forkFrom: "last-completed",
        },
        { signal: expect.any(AbortSignal) },
      );
    },
  );
});

describe("sessions page plugin actions", () => {
  async function createPluginSessionMenuPage() {
    const row = sessionRow("review", { label: "Ready" });
    const managed = createManagedSessions();
    managed.sessions.state.result = sessionsResult([{ ...row, label: "Primary roster" }], 1);
    const context = createContext(createGateway().gateway, managed.sessions);
    const run = vi.fn<ControlUiAction["run"]>();
    const { entry } = registerSessionPluginAction(context, {
      id: "review",
      label: "Review session",
      placement: "session",
      resolve: ({ session }) => ({
        label: `Review ${session?.label}`,
        hidden: session?.archived === true,
        disabled: session?.hasActiveRun === true,
      }),
      run,
    });
    const page = await createRenderedPage(context, sessionsResult([row], 1), "all");
    const publish = (rows: GatewaySessionRow[]) => publishRows(managed, rows);
    const openMenu = () => openRowMenu(page, row);
    const actionSelector = `[value="plugin:${entry.key}"]`;
    return { page, row, run, publish, openMenu, actionSelector };
  }

  it("keeps the menu mounted and masks stale destinations while a reopened lookup resolves", async () => {
    type Work = Awaited<ReturnType<typeof sessionMenuWork.fetchSessionMenuWork>>;
    const earlier = createDeferred<Work>();
    const current = createDeferred<Work>();
    const reopened = createDeferred<Work>();
    const load = vi
      .spyOn(sessionMenuWork, "fetchSessionMenuWork")
      .mockReturnValueOnce(earlier.promise)
      .mockReturnValueOnce(current.promise)
      .mockReturnValueOnce(reopened.promise);
    const rows = ["earlier", "current"].map((id) =>
      sessionRow(id, {
        worktree: { id, branch: `feature/${id}`, repoRoot: "/synthetic/repo" },
      }),
    );
    const managed = createManagedSessions();
    const context = createContext(createGateway().gateway, managed.sessions);
    const page = await createRenderedPage(context, sessionsResult(rows, 1), "all");
    const menu = await openRowMenu(page, rows[0]!);
    expect(menu.work).toBeNull();
    expect(await openRowMenu(page, rows[1]!)).toBe(menu);

    earlier.resolve({ worktreePath: "/work/trees/earlier" });
    await earlier.promise;
    await page.updateComplete;
    expect(menu.work).toBeNull();

    current.resolve({ worktreePath: "/work/trees/current" });
    await waitForFast(() => expect(menu.work?.worktreePath).toBe("/work/trees/current"));
    expect(page.querySelector("openclaw-session-menu")).toBe(menu);

    expect(await openRowMenu(page, rows[0]!)).toBe(menu);
    expect(menu.work).toBeNull();
    reopened.resolve({ worktreePath: "/work/trees/reopened" });
    await waitForFast(() => expect(menu.work?.worktreePath).toBe("/work/trees/reopened"));
    expect(page.querySelector("openclaw-session-menu")).toBe(menu);
    expect(load).toHaveBeenCalledTimes(3);
  });

  it("uses current scoped session state when invoking plugin menu actions", async () => {
    const { page, row, run, publish, openMenu, actionSelector } =
      await createPluginSessionMenuPage();
    let menu = await openMenu();
    publish([{ ...row, label: "Refreshed" }]);
    await page.updateComplete;
    await menu.updateComplete;
    expect(page.querySelector("openclaw-session-menu")).toBe(menu);
    expect(menu.pluginActions[0]?.label).toBe("Review Refreshed");

    const current = { ...row, label: "Latest" };
    publish([current]);
    menu.querySelector<HTMLElement>(actionSelector)!.click();
    await settleSessionMenu(menu);
    expect(run.mock.calls.length).toBe(1);
    const invocation = run.mock.calls[0]![0];
    expect([invocation.sessionKey, invocation.session]).toEqual([row.key, current]);
    await page.updateComplete;

    menu = await openMenu();
    publish([{ ...current, hasActiveRun: true }]);
    menu.querySelector<HTMLElement>(actionSelector)!.click();
    await settleSessionMenu(menu);
    expect(run.mock.calls.length).toBe(1);
    await waitForFast(() =>
      expect(page.textContent).toContain(i18n.t("pluginUi.actionUnavailableSession")),
    );

    publish([{ ...current, archived: true }]);
    await page.updateComplete;
    expect((await openMenu()).pluginActions).toEqual([]);
  });

  it("does not invoke a plugin for a removed or replaced menu session", async () => {
    const { page, row, run, publish, openMenu, actionSelector } =
      await createPluginSessionMenuPage();
    const replacement = { ...row, sessionId: "replacement-id", label: "Replacement" };
    for (const rows of [[], [replacement]]) {
      publish([row]);
      await page.updateComplete;
      const menu = await openMenu();
      publish(rows);
      menu.querySelector<HTMLElement>(actionSelector)!.click();
      await settleSessionMenu(menu);
      expect(run.mock.calls.length).toBe(0);
      await waitForFast(() =>
        expect(page.textContent).toContain(i18n.t("pluginUi.actionSessionUnavailable")),
      );
    }

    expect(page.querySelector(actionSelector)).toBeNull();
  });

  it("revokes plugin navigation after detaching", async () => {
    const pending = createDeferred();
    const context = createContext(createGateway().gateway, createSessions());
    const run = vi.fn(
      async ({ host, sessionKey, session }: Parameters<ControlUiAction["run"]>[0]) => {
        await pending.promise;
        host.sessions.open({ sessionKey, agentId: session?.agentId });
      },
    );
    const { entry, open } = registerSessionPluginAction(context, {
      id: "review",
      label: "Open review",
      placement: "session",
      run,
    });
    const row = sessionRow("review");
    const page = await createRenderedPage(context, sessionsResult([row], 1));
    const request = page.runPluginAction(entry.key, row);
    expect(run).toHaveBeenCalledOnce();
    page.remove();
    pending.resolve();
    await request;
    expect(open).not.toHaveBeenCalled();
    expect(page.error).toBeNull();
  });
});
