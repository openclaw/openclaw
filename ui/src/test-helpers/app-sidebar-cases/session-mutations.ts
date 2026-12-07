import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ControlUiAction } from "../../../../src/plugin-sdk/control-ui.js";
import { createDeferred as deferred } from "../../../../test/helpers/promise.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { GatewaySessionRow } from "../../api/types.ts";
import { publishSidebarSessionList } from "../../components/session-data-events.ts";
import "../../lib/toast-host.tsx";
import { i18n } from "../../i18n/lib/translate.ts";
import {
  pauseSessionPlacementRecovery,
  readSessionPlacementRecovery,
} from "../../lib/sessions/session-placement-recovery.ts";
import { openRowSessionMenu as openSessionMenu } from "../app-sidebar-menu.ts";
import {
  createGatewayHarness,
  createSessionState,
  createSessionsHarness,
  mountSidebar,
  type SidebarLifecycleState,
  successfulSessionPatch,
} from "../app-sidebar.ts";
import { closeArchiveUndoToast } from "../archive-undo-window.ts";
import { registerSessionPluginAction } from "../control-ui-plugin-action.ts";
import { gatewayHelloForMethods } from "../gateway-methods.ts";
import { settleLitElement } from "../lit-settle.ts";
import {
  answerConfirmDialog,
  installDialogPolyfill,
  waitForConfirmDialogActions,
} from "../modal-dialog.ts";
import { menuItemLabels, openSubmenu, selectMenuValue } from "../session-menu.ts";
import { sessionOwnerProfiles } from "../session-owner-menu.ts";
import { waitForFast } from "../wait-for.ts";

describe("AppSidebar session mutation feedback", () => {
  let restoreDialogPolyfill: () => void;

  beforeEach(() => {
    restoreDialogPolyfill = installDialogPolyfill();
  });

  afterEach(() => {
    restoreDialogPolyfill();
  });

  async function mountMutationHarness(
    client: GatewayBrowserClient = {} as GatewayBrowserClient,
    directory = sessionOwnerProfiles(),
  ) {
    const harness = createSessionsHarness("main", [
      "agent:main:main",
      "agent:main:a",
      "agent:main:b",
    ]);
    const originalRequest = client.request?.bind(client) as
      | GatewayBrowserClient["request"]
      | undefined;
    client.request = <T = unknown>(
      ...args: Parameters<GatewayBrowserClient["request"]>
    ): Promise<T> => {
      const [method, params] = args;
      if (method === "users.list") {
        return Promise.resolve(directory as T);
      }
      if (method === "sessions.describe") {
        const { key } = params as { key: string };
        return Promise.resolve({
          session: harness.sessions.state.result?.sessions.find((row) => row.key === key),
        } as T);
      }
      if (method === "sessions.patchMany") {
        const request = params as {
          targets: Array<{ key: string; agentId?: string }>;
          patch: Record<string, unknown>;
        };
        return harness.patchMany(request.targets, request.patch).then((result) => result as T);
      }
      return originalRequest
        ? originalRequest<T>(...args)
        : Promise.reject(new Error(`unexpected request: ${method}`));
    };
    const gateway = createGatewayHarness(client);
    const { sidebar, context } = await mountSidebar(gateway.gateway, harness.sessions);
    sidebar.connected = true;
    await sidebar.updateComplete;
    return { gateway, harness, sidebar, context };
  }

  function selectSession(sidebar: SidebarLifecycleState, key: string) {
    const link = sidebar.querySelector<HTMLAnchorElement>(
      `[data-session-key="${key}"] .sidebar-recent-session__link`,
    );
    if (!link) {
      throw new Error(`expected row link for ${key}`);
    }
    link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, altKey: true }));
  }

  async function mountToastHost() {
    const host = document.createElement("openclaw-toast-host");
    document.body.append(host);
    await host.updateComplete;
    return host;
  }

  async function mountSessionPluginHarness() {
    const { harness, sidebar, context } = await mountMutationHarness();
    const result = createSessionState("main", ["agent:main:a"]).result!;
    const row = { ...result.sessions[0]!, label: "Ready" };
    harness.list.mockResolvedValue({ ...result, sessions: [row] });
    Object.assign(sidebar, { sessionsStatusFilter: "all" });
    sidebar.sessionData.resetSessionList();
    await sidebar.sessionData.refreshSidebarSessions("main");
    const run = vi.fn<ControlUiAction["run"]>();
    const { entry } = registerSessionPluginAction(context, {
      id: "review",
      label: "Review session",
      placement: "session",
      resolve: ({ session }) => ({
        label: `Review ${session?.label}`,
        disabled: session?.hasActiveRun === true,
      }),
      run,
    });
    sidebar.invalidate();
    await sidebar.updateComplete;
    const publish = (rows: GatewaySessionRow[]) => {
      publishSidebarSessionList(sidebar.sessionData, {
        result: { ...result, count: rows.length, sessions: rows },
        agentId: "main",
        loading: false,
        error: null,
      });
      sidebar.sessionData.requestSessionDataUpdate();
    };
    return {
      sidebar,
      row,
      run,
      publish,
      openMenu: () => openSessionMenu(sidebar, row.key),
      actionSelector: `[value="plugin:${entry.key}"]`,
    };
  }

  it("uses current scoped session state when invoking plugin menu actions", async () => {
    const { sidebar, row, run, publish, openMenu, actionSelector } =
      await mountSessionPluginHarness();
    const toast = await mountToastHost();
    let menu = await openMenu();
    const current = { ...row, label: "Latest" };

    // The filtered roster changes before rendering; the primary roster keeps its old row.
    publish([current]);
    await selectMenuValue(menu, menu.querySelector<HTMLButtonElement>(actionSelector)!.value);
    expect(run.mock.calls.length).toBe(1);
    expect(run.mock.calls[0]![0].sessionKey).toBe(row.key);
    expect(run.mock.calls[0]![0].session).toEqual(current);
    await sidebar.updateComplete;

    menu = await openMenu();
    publish([{ ...current, hasActiveRun: true }]);
    await selectMenuValue(menu, menu.querySelector<HTMLButtonElement>(actionSelector)!.value);
    expect(run.mock.calls.length).toBe(1);
    await waitForFast(() =>
      expect(toast.textContent).toContain(i18n.t("pluginUi.actionUnavailableSession")),
    );
  });

  it("does not invoke a plugin for a removed or replaced menu session", async () => {
    const { sidebar, row, run, publish, openMenu, actionSelector } =
      await mountSessionPluginHarness();
    const replacement = { ...row, sessionId: "replacement-id", label: "Replacement" };
    for (const rows of [[], [replacement]]) {
      publish([row]);
      await sidebar.updateComplete;
      const toast = await mountToastHost();
      const menu = await openMenu();
      publish(rows);
      await selectMenuValue(menu, menu.querySelector<HTMLButtonElement>(actionSelector)!.value);
      expect(run.mock.calls.length).toBe(0);
      await waitForFast(() =>
        expect(toast.textContent).toContain(i18n.t("pluginUi.actionSessionUnavailable")),
      );
      toast.remove();
    }

    publish([row]);
    await sidebar.updateComplete;
    const menu = await openMenu();
    publish([replacement]);
    await settleLitElement(sidebar);
    await menu.updateComplete;
    expect(menu.querySelector(actionSelector)).toBeNull();
  });

  it("holds archive behind Undo without altering the active session's personal pin or navigation", async () => {
    const { gateway, harness, sidebar } = await mountMutationHarness();
    const setSessionKey = vi.fn();
    (gateway.gateway as { setSessionKey: (key: string) => void }).setSessionKey = setSessionKey;
    const archivedKey = "agent:main:dashboard:00000002-0000-4000-8000-000000000000";
    const state = createSessionState("main", ["agent:main:main", archivedKey, "agent:main:b"]);
    const archivedRow = state.result?.sessions.find((row) => row.key === archivedKey);
    if (!archivedRow) {
      throw new Error("expected archive row");
    }
    sidebar.sidebarEntries = [`session:${archivedKey}`];
    harness.publishList({ result: state.result, agentId: state.agentId });
    gateway.publish({ sessionKey: archivedRow.key });
    sidebar.sessionKey = archivedRow.key;
    (sidebar as unknown as { activeRouteId: string }).activeRouteId = "chat";
    const navigate = vi.fn();
    sidebar.onNavigate = navigate;
    const toast = await mountToastHost();
    gateway.publish({ hello: gatewayHelloForMethods(["sessions.patch"], ["operator.read"]) });
    await sidebar.updateComplete;

    const archive = sidebar.querySelector<HTMLButtonElement>(
      `[data-session-key="${archivedRow.key}"] [data-sidebar-session-archive]`,
    );
    expect(archive?.disabled).toBe(true);
    archive!.click();
    expect(harness.patch).not.toHaveBeenCalled();

    gateway.publish({ hello: gatewayHelloForMethods(["sessions.patch"]) });
    await sidebar.updateComplete;
    expect(archive?.disabled).toBe(false);
    const rowSelector = `[data-session-key="${archivedRow.key}"]`;
    archive!.click();
    archive!.click();
    await vi.waitFor(() =>
      expect(toast.querySelector(".app-toast__message")?.textContent).toBe("Session archived"),
    );
    await sidebar.updateComplete;
    expect(sidebar.querySelector(rowSelector)).toBeNull();

    // Undo cancels the held archive locally: the row returns with no Gateway write.
    toast.querySelector<HTMLButtonElement>(".app-toast__action")?.click();
    await vi.waitFor(() => expect(sidebar.querySelector(rowSelector)).not.toBeNull());
    expect(harness.patch).not.toHaveBeenCalled();
    expect(harness.refreshReplacement).not.toHaveBeenCalled();
    expect(sidebar.sidebarEntries).toEqual([`session:${archivedKey}`]);

    // Closing the toast ends the window and archives once.
    harness.patch.mockResolvedValueOnce(successfulSessionPatch(archivedRow.key));
    sidebar
      .querySelector<HTMLButtonElement>(`${rowSelector} [data-sidebar-session-archive]`)!
      .click();
    await closeArchiveUndoToast();
    await vi.waitFor(() => expect(harness.patch).toHaveBeenCalledOnce());
    expect(harness.patch).toHaveBeenCalledWith(
      archivedRow.key,
      { archived: true },
      { agentId: "main", expectedSessionId: `session:${archivedRow.key}` },
    );
    await harness.patch.mock.results[0]!.value;
    await sidebar.updateComplete;
    expect(sidebar.sidebarEntries).toEqual([`session:${archivedKey}`]);
    expect(harness.patchMany).not.toHaveBeenCalled();
    expect(setSessionKey).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });

  it("assigns owners from the row menu and updates the owner chip", async () => {
    const request = vi.fn(async (method: string, params: unknown) => {
      if (method !== "sessions.assignOwner") {
        throw new Error(`unexpected method: ${method}`);
      }
      const owner = (params as { owner: { type: "human"; id: string } }).owner;
      const label = owner.id === "profile-ada" ? "Ada" : "Bob";
      return {
        ok: true,
        key: "agent:main:a",
        owner: {
          actor: { ...owner, label },
          assignedBy: { type: "human", id: "profile-ada", label: "Ada" },
          assignedAt: 10,
        },
      };
    });
    const { gateway, harness, sidebar } = await mountMutationHarness(
      { request } as unknown as GatewayBrowserClient,
      sessionOwnerProfiles("Ada", "Bob"),
    );
    gateway.publish({
      selfUser: { id: "profile-ada", name: "Ada" },
      hello: gatewayHelloForMethods(["sessions.assignOwner"], ["operator.write"]),
    });
    sidebar.setSessionOwnerFilter(null);
    const result = harness.result;
    const row = harness.row("agent:main:a");
    row.createdActor = { type: "human", id: "profile-ada", label: "Ada" };
    row.owner = { actor: row.createdActor };
    result.owners = [
      { type: "human", id: "profile-ada", label: "Ada" },
      { type: "human", id: "profile-bob", label: "Bob" },
    ];
    harness.publishList({ result, agentId: "main" });
    await sidebar.updateComplete;

    const menu = await openSessionMenu(sidebar, row.key);
    await waitForFast(() => expect(menu.textContent).toContain("Bob"));
    expect(menuItemLabels(menu)).toContain("Assign to…");
    const assignmentMenu = await openSubmenu(menu, "Assign to…");
    await waitForFast(() =>
      expect(
        Array.from(assignmentMenu.querySelectorAll<HTMLElement>('[role="menuitemradio"]')).map(
          (item) => item.querySelector(".session-menu__text")?.textContent?.trim(),
        ),
      ).toEqual(["Me", "Bob"]),
    );
    await selectMenuValue(menu, "assign-owner:human:profile-bob");

    await waitForFast(() => expect(request).toHaveBeenCalledOnce());
    expect(request).toHaveBeenCalledWith("sessions.assignOwner", {
      key: row.key,
      agentId: "main",
      owner: { type: "human", id: "profile-bob" },
    });
    await waitForFast(() => {
      expect(
        sidebar
          .querySelector(`[data-session-key="${row.key}"] .session-owner-chip`)
          ?.getAttribute("title"),
      ).toBe("Owned by Bob");
    });

    const selfMenu = await openSessionMenu(sidebar, row.key);
    await waitForFast(() => expect(menuItemLabels(selfMenu)).toContain("Assign to…"));
    await openSubmenu(selfMenu, "Assign to…");
    await selectMenuValue(selfMenu, "assign-owner:human:profile-ada");

    await waitForFast(() => expect(request).toHaveBeenCalledTimes(2));
    expect(request).toHaveBeenNthCalledWith(2, "sessions.assignOwner", {
      key: row.key,
      agentId: "main",
      owner: { type: "human", id: "profile-ada" },
    });
    await waitForFast(() => {
      expect(
        sidebar
          .querySelector(`[data-session-key="${row.key}"] .session-owner-chip`)
          ?.getAttribute("title"),
      ).toBe("Owned by Ada");
    });
  });

  it("stops an idle active cloud worker and surfaces a failed refresh", async () => {
    const request = vi.fn(() => Promise.resolve({ ok: true }));
    const { gateway, harness, sidebar, context } = await mountMutationHarness({
      request,
    } as unknown as GatewayBrowserClient);
    harness.reconcileMutation.mockResolvedValueOnce({
      status: "failed",
      error: "Stopped session refresh unavailable",
    });
    gateway.publish({
      hello: gatewayHelloForMethods(["sessions.reclaim"]),
    });
    const state = createSessionState("main", ["agent:main:main", "agent:main:a"]);
    const row = state.result?.sessions.find((candidate) => candidate.key === "agent:main:a");
    if (!row) {
      throw new Error("expected cloud session row");
    }
    row.placement = {
      state: "active",
      generation: 1,
      createdAtMs: 1,
      updatedAtMs: 1,
      stateChangedAtMs: 1,
      environmentId: "environment-1",
      activeOwnerEpoch: 1,
      workerBundleHash: "0".repeat(64),
      workspaceBaseManifestRef: "base-ref",
      remoteWorkspaceDir: "/workspace",
    };
    harness.publishList({ result: state.result, agentId: state.agentId });
    await sidebar.updateComplete;

    const toast = await mountToastHost();
    const menu = await openSessionMenu(sidebar, row.key);
    menu.querySelector<HTMLElement>('[value="stop-cloud-worker"]')?.click();
    const actions = await waitForConfirmDialogActions();
    expect(document.body.querySelector("openclaw-modal-dialog")?.textContent).toContain(
      "Stop this cloud device?",
    );
    answerConfirmDialog(actions, "confirm");

    await waitForFast(() => expect(request).toHaveBeenCalledOnce());
    expect(context.placementStartup.pause).toHaveBeenCalledExactlyOnceWith(
      "agent:main:a",
      "Device stop requested. Review the initial message before retrying.",
      { readSessionPlacementRecovery, pauseSessionPlacementRecovery },
    );
    expect(context.placementStartup.pause).toHaveBeenCalledBefore(request);
    expect(request).toHaveBeenCalledWith(
      "sessions.reclaim",
      { key: "agent:main:a", agentId: "main" },
      { timeoutMs: null },
    );
    await waitForFast(() => expect(harness.reconcileMutation).toHaveBeenCalledWith("main"));
    await waitForFast(() =>
      expect(toast.textContent).toContain("Stopped session refresh unavailable"),
    );
    toast.remove();
  });

  it("reclaims a pending cloud worker through its session", async () => {
    const request = vi.fn(() => Promise.resolve({ ok: true }));
    const { gateway, harness, sidebar, context } = await mountMutationHarness({
      request,
    } as unknown as GatewayBrowserClient);
    gateway.publish({
      hello: gatewayHelloForMethods(["sessions.reclaim"]),
    });
    const state = createSessionState("main", ["agent:main:main", "agent:main:a"]);
    const row = state.result?.sessions.find((candidate) => candidate.key === "agent:main:a");
    if (!row) {
      throw new Error("expected cloud session row");
    }
    row.placement = {
      state: "provisioning",
      generation: 1,
      createdAtMs: 1,
      updatedAtMs: 1,
      stateChangedAtMs: 1,
      environmentId: "environment-1",
    };
    row.hasActiveRun = true;
    harness.publishList({ result: state.result, agentId: state.agentId });
    await sidebar.updateComplete;

    const menu = await openSessionMenu(sidebar, row.key);
    menu.querySelector<HTMLElement>('[value="stop-cloud-worker"]')?.click();
    answerConfirmDialog(await waitForConfirmDialogActions(), "confirm");

    await waitForFast(() => expect(request).toHaveBeenCalledOnce());
    expect(context.placementStartup.pause).toHaveBeenCalledExactlyOnceWith(
      "agent:main:a",
      "Device stop requested. Review the initial message before retrying.",
      { readSessionPlacementRecovery, pauseSessionPlacementRecovery },
    );
    expect(context.placementStartup.pause).toHaveBeenCalledBefore(request);
    expect(request).toHaveBeenCalledWith(
      "sessions.reclaim",
      { key: "agent:main:a", agentId: "main" },
      { timeoutMs: null },
    );
    await waitForFast(() => expect(harness.reconcileMutation).toHaveBeenCalledWith("main"));
  });

  it("toasts a rejected session patch instead of pinning a sidebar error", async () => {
    const { harness, sidebar } = await mountMutationHarness();
    const toast = await mountToastHost();
    harness.patch.mockRejectedValueOnce(new Error("rename rejected by Gateway"));
    const menu = await openSessionMenu(sidebar, "agent:main:a");
    menu.querySelector<HTMLButtonElement>('[data-shortcut="r"]')?.click();
    await waitForFast(() => {
      expect(document.body.querySelector('input[name="value"]')).toBeInstanceOf(HTMLInputElement);
    });
    document.body.querySelector<HTMLInputElement>('input[name="value"]')!.value = "Rejected rename";
    document.body.querySelector<HTMLButtonElement>('button[type="submit"]')?.click();

    await waitForFast(() =>
      expect(toast.querySelector(".app-toast-lane--top-right .app-toast")?.textContent).toContain(
        "rename rejected by Gateway",
      ),
    );
    expect(sidebar.querySelector("[data-sidebar-session-error]")).toBeNull();
    toast.remove();
  });

  it.each(["delete", "archive"] as const)("surfaces partial batch-%s errors", async (action) => {
    const { harness, sidebar } = await mountMutationHarness();
    sidebar.setSessionSortMode("created");
    const toast = await mountToastHost();
    if (action === "delete") {
      harness.deleteMany.mockResolvedValueOnce({
        deleted: ["agent:main:a"],
        errors: [{ target: { key: "agent:main:b" }, error: new Error("agent:main:b: rejected") }],
        preservedWorktrees: [],
      });
    } else {
      harness.patchMany.mockImplementationOnce(async (targets) => ({
        outcomes: [
          { ok: true, key: targets[0]!.key, agentId: targets[0]!.agentId },
          {
            ok: false,
            key: targets[1]!.key,
            agentId: targets[1]!.agentId,
            error: { code: "INVALID_REQUEST", message: "rejected" },
          },
        ],
      }));
    }
    selectSession(sidebar, "agent:main:a");
    selectSession(sidebar, "agent:main:b");
    await sidebar.updateComplete;
    const menu = await openSessionMenu(sidebar, "agent:main:b");
    menu
      .querySelector<HTMLButtonElement>(
        action === "delete" ? '[data-shortcut="d"]' : '[data-shortcut="a"]',
      )
      ?.click();
    if (action === "delete") {
      answerConfirmDialog(await waitForConfirmDialogActions(), "confirm");
    } else {
      await closeArchiveUndoToast();
    }
    const expectedError = action === "archive" ? "b: rejected" : "agent:main:b: rejected";
    await waitForFast(() => expect(toast.textContent).toContain(expectedError));
    expect(action === "delete" ? harness.deleteMany : harness.patchMany).toHaveBeenCalledOnce();
    expect(harness.patch).not.toHaveBeenCalled();
    expect(harness.reconcileMutation).toHaveBeenCalledTimes(action === "archive" ? 1 : 0);
    toast.remove();
  });

  it("suppresses a late rejection after a same-client reconnect", async () => {
    const { gateway, harness, sidebar } = await mountMutationHarness();
    const toast = await mountToastHost();
    const pending = deferred<ReturnType<typeof successfulSessionPatch>>();
    harness.patch.mockImplementationOnce(() => pending.promise);
    const menu = await openSessionMenu(sidebar, "agent:main:a");
    menu.querySelector<HTMLButtonElement>('[data-shortcut="u"]')?.click();
    await waitForFast(() => expect(harness.patch).toHaveBeenCalledOnce());

    gateway.publish({ phase: "reconnecting" });
    gateway.publish({ phase: "connected" });
    pending.reject(new Error("late old-connection rejection"));
    await pending.promise.catch(() => undefined);
    await Promise.resolve();
    await sidebar.updateComplete;

    expect(toast.textContent).not.toContain("late old-connection rejection");
    toast.remove();
  });

  it("suppresses a late batch archive result after a reconnect", async () => {
    const { gateway, harness, sidebar } = await mountMutationHarness();
    const pending = deferred<Awaited<ReturnType<typeof harness.patchMany>>>();
    harness.patchMany.mockImplementationOnce(() => pending.promise);
    selectSession(sidebar, "agent:main:a");
    selectSession(sidebar, "agent:main:b");
    await sidebar.updateComplete;
    const menu = await openSessionMenu(sidebar, "agent:main:b");
    menu?.querySelector<HTMLButtonElement>('[data-shortcut="a"]')?.click();
    await closeArchiveUndoToast();
    await waitForFast(() => expect(harness.patchMany).toHaveBeenCalledOnce());

    gateway.publish({ phase: "reconnecting" });
    gateway.publish({ phase: "connected" });
    expect(harness.sessions.archiveVisibility("agent:main:a")).toBe("pending");
    pending.resolve({
      outcomes: [
        { ok: true, key: "agent:main:a" },
        { ok: true, key: "agent:main:b" },
      ],
    });
    await pending.promise;
    await waitForFast(() =>
      expect(harness.sessions.archiveVisibility("agent:main:a")).toBeUndefined(),
    );

    expect(harness.patchMany).toHaveBeenCalledOnce();
    expect(harness.patch).not.toHaveBeenCalled();
    expect(harness.reconcileMutation).not.toHaveBeenCalled();
  });

  it("does not truncate a pending batch when another mutation starts", async () => {
    const { harness, sidebar } = await mountMutationHarness();
    sidebar.setSessionSortMode("created");
    const toast = await mountToastHost();
    toast.querySelector<HTMLButtonElement>(".app-toast__dismiss")?.click();
    await toast.updateComplete;
    harness.publishList({
      result: createSessionState("main", [
        "agent:main:main",
        "agent:main:a",
        "agent:main:b",
        "agent:main:c",
        "agent:main:d",
      ]).result,
    });
    await sidebar.updateComplete;
    const archive = deferred<Awaited<ReturnType<typeof harness.patchMany>>>();
    harness.patchMany.mockImplementationOnce(() => archive.promise);
    selectSession(sidebar, "agent:main:a");
    selectSession(sidebar, "agent:main:b");
    await sidebar.updateComplete;
    let menu = await openSessionMenu(sidebar, "agent:main:b");
    menu?.querySelector<HTMLButtonElement>('[data-shortcut="a"]')?.click();
    await waitForFast(() =>
      expect(toast.querySelector(".app-toast__message")?.textContent).toBe("Archived 2 sessions"),
    );
    await closeArchiveUndoToast();
    await waitForFast(() => expect(harness.patchMany).toHaveBeenCalledOnce());

    selectSession(sidebar, "agent:main:c");
    selectSession(sidebar, "agent:main:d");
    await sidebar.updateComplete;
    menu = await openSessionMenu(sidebar, "agent:main:d");
    menu?.querySelector<HTMLButtonElement>('[data-shortcut="u"]')?.click();
    await waitForFast(() => expect(harness.patchMany).toHaveBeenCalledTimes(2));

    archive.resolve({
      outcomes: [
        { ok: true, key: "agent:main:a" },
        { ok: true, key: "agent:main:b" },
      ],
    });
    await archive.promise;
    expect(harness.patchMany).toHaveBeenCalledTimes(2);
    expect(harness.patchMany.mock.calls[0]?.[1]).toEqual({ archived: true });
    expect(harness.patchMany.mock.calls[1]?.[0].map((target) => target.key)).toEqual([
      "agent:main:c",
      "agent:main:d",
    ]);
    expect(harness.patchMany.mock.calls[1]?.[1]).toEqual({ unread: true });
    expect(harness.patch).not.toHaveBeenCalled();
  });

  it("never force-removes a preserved worktree through a reconnected client", async () => {
    const request = vi.fn(() => Promise.resolve({}));
    const { gateway, harness, sidebar } = await mountMutationHarness({
      request,
    } as unknown as GatewayBrowserClient);
    harness.deleteSession.mockResolvedValueOnce({
      deleted: true,
      worktreePreserved: {
        id: "wt-1",
        branch: "feature",
        path: "/tmp/worktree",
        reason: "busy",
      },
    });
    const menu = await openSessionMenu(sidebar, "agent:main:a");
    await openSubmenu(menu, "Advanced");
    await selectMenuValue(menu, "delete");
    answerConfirmDialog(await waitForConfirmDialogActions(), "confirm");
    await waitForFast(() => expect(harness.deleteSession).toHaveBeenCalledOnce());

    // The worktree-removal confirm is open; a reconnect retires the captured
    // client, so accepting it must not force-remove through the new one.
    const worktreeActions = await waitForConfirmDialogActions();
    gateway.publish({ phase: "reconnecting" });
    gateway.publish({ phase: "connected" });
    answerConfirmDialog(worktreeActions, "confirm");

    await waitForFast(() =>
      expect(document.body.querySelector("openclaw-modal-dialog")).toBeNull(),
    );
    expect(request).not.toHaveBeenCalled();
  });

  describe("roster focus handoff", () => {
    function rowLink(sidebar: SidebarLifecycleState, key: string): HTMLElement {
      const link = sidebar.querySelector<HTMLElement>(
        `[data-session-key="${key}"] a.sidebar-recent-session__link`,
      );
      if (!link) {
        throw new Error(`expected row link for ${key}`);
      }
      return link;
    }

    function rosterKeys(sidebar: SidebarLifecycleState): string[] {
      return [
        ...sidebar.querySelectorAll<HTMLElement>(
          ".sidebar-recent-sessions [data-session-key]",
        ),
      ].map((row) => row.dataset.sessionKey!);
    }

    async function openFocusedRowMenu(sidebar: SidebarLifecycleState, key: string) {
      const trigger = rowLink(sidebar, key);
      trigger.focus();
      const menu = await openSessionMenu(sidebar, key);
      return { menu, trigger };
    }

    it.each(["next", "previous"] as const)(
      "hands focus to the %s surviving sidebar row after an archive",
      async (direction) => {
        const { sidebar } = await mountMutationHarness();
        await mountToastHost();
        const keys = rosterKeys(sidebar);
        const index = direction === "next" ? 0 : keys.length - 1;
        const targetKey = keys[index];
        const expectedKey = direction === "next" ? keys[index + 1] : keys[index - 1];
        if (!targetKey || !expectedKey) {
          throw new Error(`expected two sidebar rows: ${keys.join(",")}`);
        }
        const { menu } = await openFocusedRowMenu(sidebar, targetKey);

        await selectMenuValue(menu, "toggle-archived");

        await waitForFast(() => expect(document.activeElement).toBe(rowLink(sidebar, expectedKey)));
      },
    );

    it("hands focus to the next sidebar row after a confirmed delete", async () => {
      const { harness, sidebar } = await mountMutationHarness();
      const keys = rosterKeys(sidebar);
      const targetKey = keys[0]!;
      const expectedKey = keys[1];
      if (!expectedKey) {
        throw new Error("expected a row after the first sidebar row");
      }
      harness.deleteSession.mockImplementationOnce(async () => {
        const current = harness.result;
        const sessions = current.sessions.filter((row) => row.key !== targetKey);
        harness.publishList({
          result: { ...current, count: sessions.length, sessions },
        });
        await sidebar.updateComplete;
        return { deleted: true };
      });
      const { menu } = await openFocusedRowMenu(sidebar, targetKey);
      await openSubmenu(menu, "Advanced");
      const operation = selectMenuValue(menu, "delete");
      answerConfirmDialog(await waitForConfirmDialogActions(), "confirm");
      await operation;

      await waitForFast(() => expect(harness.deleteSession).toHaveBeenCalledOnce());
      await waitForFast(() => expect(document.activeElement).toBe(rowLink(sidebar, expectedKey)));
    });

    it("keeps focus on the row link when a delete is cancelled", async () => {
      const { sidebar } = await mountMutationHarness();
      const { menu, trigger } = await openFocusedRowMenu(sidebar, "agent:main:a");
      await openSubmenu(menu, "Advanced");
      const operation = selectMenuValue(menu, "delete");
      answerConfirmDialog(await waitForConfirmDialogActions(), "cancel");
      await operation;

      await waitForFast(() =>
        expect(sidebar.querySelector('[data-session-key="agent:main:a"]')).not.toBeNull(),
      );
      await waitForFast(() => expect(document.activeElement).toBe(trigger));
    });

    it("does not steal focus back when a sidebar archive is undone", async () => {
      const { sidebar } = await mountMutationHarness();
      const toast = await mountToastHost();
      const keys = rosterKeys(sidebar);
      const targetKey = keys[0]!;
      const expectedKey = keys[1];
      if (!expectedKey) {
        throw new Error("expected a row after the first sidebar row");
      }
      const { menu } = await openFocusedRowMenu(sidebar, targetKey);
      await selectMenuValue(menu, "toggle-archived");
      await waitForFast(() => expect(document.activeElement).toBe(rowLink(sidebar, expectedKey)));
      const expected = rowLink(sidebar, expectedKey);

      toast.querySelector<HTMLButtonElement>(".app-toast__action")?.click();
      await waitForFast(() =>
        expect(sidebar.querySelector(`[data-session-key="${targetKey}"]`)).not.toBeNull(),
      );
      expect(document.activeElement).toBe(expected);
    });
  });
});
