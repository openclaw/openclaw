/* @vitest-environment jsdom */
/* @vitest-environment-options {"url":"http://chat-pane-retained.test/"} */

import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { SessionWorkspaceGetResult } from "../../api/types.ts";
import { chatInputOwnerForContext } from "../../app/chat-input-owner.ts";
import { loadSettings, patchSettings } from "../../app/settings.ts";
import { buildCatalogSessionKey } from "../../lib/sessions/catalog-key.ts";
import type { SessionCapability } from "../../lib/sessions/index.ts";
import { sessionsResult } from "../../lib/sessions/session-capability.test-support.ts";
import { createApplicationContextProvider } from "../../test-helpers/application-context.ts";
import { createMockBoardProvider } from "../../test-helpers/board-provider.ts";
import { installDialogPolyfill } from "../../test-helpers/modal-dialog.ts";
import { flush } from "../../test-helpers/solid-settle.ts";
import { createStorageMock } from "../../test-helpers/storage.ts";
import { createGatewayBrowserClientFixture } from "./chat-application-context.test-support.ts";
import { renderComposerFixture } from "./chat-composer.test-support.ts";
import {
  displayedChatSessionBranches,
  getChatBranchesQueryState,
} from "./chat-history-branches.ts";
import type { ChatHistoryResult } from "./chat-history-snapshot.ts";
import { getChatHistoryLoadState } from "./chat-history-state.ts";
import { loadChatHistory } from "./chat-history.ts";
import {
  preparePaneStagedAttachments,
  restorePaneStagedAttachments,
} from "./chat-pane-attachment-handoff.ts";
import { createMountedPanes } from "./chat-pane-mounted.test-support.ts";
import { ChatPaneRuntime } from "./chat-pane-render.ts";
import {
  consumePaneSessionHandoff,
  focusChatComposerFromKeydown,
  preparePaneSessionHandoff,
} from "./chat-pane-shared.ts";
import {
  createTestChatPane,
  createPaneTestHost,
  connectPaneTestView,
  type TestChatPane,
} from "./chat-pane.test-support.ts";
import { createSessionCapabilityFixture } from "./chat-session-capability.test-support.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import { createPageState } from "./chat-state-page.ts";
import { getChatComposerState } from "./components/chat-composer-state.ts";
import { resetChatComposerState } from "./components/chat-composer.tsx";
import "./components/chat-session-workspace-content.runtime.ts";
import {
  openSessionWorkspaceFile,
  prepareSessionWorkspace,
} from "./components/chat-session-workspace.ts";
import {
  installTranscriptDomMocks,
  resetTranscriptTestDom,
} from "./components/chat-transcript.test-support.ts";
import { updateSidebarSessionLayout } from "./sidebar-layout-persistence.ts";
import {
  isSidebarSlotVisible,
  openSlot,
  presentNarrowSidebarLayout,
  promoteSidebarPanel,
  restoreSidebarSessionLayout,
  setSidebarExpanded,
  sidebarMainPanel,
  toggleSidebarPanelExpanded,
  type SidebarLayout,
} from "./sidebar-layout.ts";

describe("chat pane retained presentation lifecycle", () => {
  afterEach(() => {
    resetChatComposerState();
    vi.unstubAllGlobals();
  });

  function versionsClient(
    recoveryScope = "test-recovery-scope",
    agentsList?: Promise<NonNullable<ChatPageHost["agentsList"]>>,
  ) {
    return createGatewayBrowserClientFixture({
      recoveryScope,
      request: async (method) => {
        switch (method) {
          case "agents.list":
            return (
              agentsList ?? {
                defaultId: "main",
                mainKey: "main",
                scope: "per-sender",
                agents: [{ id: "main" }],
              }
            );
          case "sessions.describe":
            return { session: null };
          case "sessions.list":
            return sessionsResult([]);
          case "models.list":
            return { models: [] };
          case "chat.history":
          case "chat.startup":
            return { messages: [] };
          case "users.list":
            return { profiles: [] };
          default:
            return {};
        }
      },
    });
  }

  function versionsPane(
    listBranches: SessionCapability["listBranches"],
    client = versionsClient(),
  ) {
    const fixture = createTestChatPane({ client });
    vi.spyOn(fixture.state.sessions, "listBranches").mockImplementation(listBranches);
    return fixture;
  }

  function versionsSnapshot(pane: TestChatPane, defaultAgentId: string) {
    const snapshot = pane.context.gateway.snapshot;
    return {
      ...snapshot,
      phase: "connected" as const,
      hello: {
        ...snapshot.hello!,
        snapshot: {
          ...snapshot.hello?.snapshot,
          sessionDefaults: {
            defaultAgentId,
            mainKey: "main",
            mainSessionKey: `agent:${defaultAgentId}:main`,
          },
        },
      },
    };
  }

  it.each(["initial connection", "reconnect"])(
    "publishes the shared roster for catalog Files after %s",
    async (transition) => {
      const fixture = createMountedPanes([]);
      const roster: NonNullable<ChatPageHost["agentsList"]> = {
        defaultId: "main",
        mainKey: "main",
        scope: "per-sender",
        agents: [{ id: "main" }],
      };
      fixture.context.agents.state.agentsList = roster;
      const key = buildCatalogSessionKey(
        { catalogId: "claude", hostId: "gateway:local", threadId: "files" },
        "main",
      );
      const pane = fixture.mount(key);
      await pane.updateComplete;
      await vi.dynamicImportSettled();
      if (transition === "reconnect") {
        pane.state.agentsList = roster;
        const snapshot = fixture.context.gateway.snapshot;
        pane.applyGatewaySnapshot({ ...snapshot, phase: "reconnecting" });
        pane.applyGatewaySnapshot(snapshot);
      }
      await vi.waitFor(() => {
        expect(pane.state.agentsList).not.toBeNull();
        expect(pane.state.agentsList).toBe(fixture.context.agents.state.agentsList);
      });
      const request = vi.spyOn(pane.state.client!, "request");
      prepareSessionWorkspace(pane.state, { expanded: true, presented: true });
      await vi.waitFor(() =>
        expect(request.mock.calls.some(([method]) => method === "sessions.files.list")).toBe(true),
      );
    },
  );

  it("rejects a retired catalog startup roster", async () => {
    const fixture = createMountedPanes([]);
    const previous: NonNullable<ChatPageHost["agentsList"]> = {
      defaultId: "main",
      mainKey: "main",
      scope: "per-sender",
      agents: [{ id: "main" }],
    };
    const current = { ...previous, defaultId: "research", agents: [{ id: "research" }] };
    const pending = createDeferred<NonNullable<ChatPageHost["agentsList"]>>();
    fixture.context.agents.state.agentsList = previous;
    const ensure = vi
      .spyOn(fixture.context.agents, "ensureList")
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValue(current);
    const pane = fixture.mount(
      buildCatalogSessionKey(
        { catalogId: "claude", hostId: "gateway:local", threadId: "files" },
        "main",
      ),
    );
    await vi.waitFor(() => expect(ensure).toHaveBeenCalledOnce());
    pane.applyGatewaySnapshot({ ...fixture.context.gateway.snapshot, phase: "reconnecting" });
    fixture.context.agents.state.agentsList = current;
    pane.applyGatewaySnapshot(versionsSnapshot(pane, "research"));
    await vi.waitFor(() => expect(pane.state.agentsList).toBe(current));
    pending.resolve(previous);
    await vi.dynamicImportSettled();
    expect(pane.state.agentsList).toBe(current);
  });

  it.each(["input", "initial admission"])(
    "retires opaque Matrix thread Versions through %s",
    async (entry) => {
      const from = "agent:main:matrix:direct:peer:thread:$Ab";
      const to = "agent:main:matrix:direct:peer:thread:$ab";
      const fixture = createMountedPanes([
        { key: from, agentId: "main", kind: "direct", updatedAt: 1 },
        { key: to, agentId: "main", kind: "direct", updatedAt: 1 },
      ]);
      const pane = fixture.mount(from);
      await pane.updateComplete;
      await vi.dynamicImportSettled();
      const rows = [
        { leafEntryId: "first-thread", headline: "First", active: true, messageCount: 1 },
      ];
      const list = vi.spyOn(pane.state.sessions, "listBranches").mockResolvedValue(rows);
      const close = vi.fn();
      pane.onHeaderVersionsOpenChange(true, close);
      await vi.waitFor(() => expect(getChatBranchesQueryState(pane.state).status).toBe("ready"));
      const receipt = getChatBranchesQueryState(pane.state);
      const navigate = (key: string) => {
        if (entry === "input") {
          pane.sessionKey = key;
          pane.synchronizeInputs({ sessionKey: true });
        } else {
          pane.setPaneSessionKey(key);
        }
      };

      navigate("AGENT:MAIN:MATRIX:DIRECT:PEER:THREAD:$Ab");
      await vi.dynamicImportSettled();
      expect(close).not.toHaveBeenCalled();
      expect(getChatBranchesQueryState(pane.state)).toBe(receipt);
      expect(displayedChatSessionBranches(pane.state)).toEqual(rows);
      expect(list).toHaveBeenCalledOnce();

      navigate(to);
      expect(pane.state.sessionKey).toBe(to);
      expect(close).toHaveBeenCalledOnce();
      expect(displayedChatSessionBranches(pane.state)).toEqual([]);
      expect(getChatBranchesQueryState(pane.state).status).toBe("idle");
      await vi.dynamicImportSettled();
      expect(list).toHaveBeenCalledOnce();
      pane.onHeaderVersionsOpenChange(true, vi.fn());
      await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2));
      expect(list.mock.calls).toEqual([
        [from, {}],
        [to, {}],
      ]);
    },
  );

  it.each(["input", "initial admission"])(
    "keeps open Versions through hello alias normalization and %s",
    async (entry) => {
      const fixture = createMountedPanes([
        { key: "agent:main:main", kind: "direct", updatedAt: 1 },
      ]);
      const pane = fixture.mount("main");
      await pane.updateComplete;
      await vi.dynamicImportSettled();
      expect(pane.state.sessionKey).toBe("main");
      const list = vi.spyOn(pane.state.sessions, "listBranches").mockResolvedValue([]);
      const close = vi.fn();
      pane.onHeaderVersionsOpenChange(true, close);
      await vi.waitFor(() => expect(list).toHaveBeenCalledOnce());
      const snapshot = pane.context.gateway.snapshot;
      const requestRoute = vi.fn();
      pane.onPaneSessionChange = requestRoute;
      pane.applyGatewaySnapshot({
        ...snapshot,
        hello: {
          ...snapshot.hello!,
          snapshot: {
            sessionDefaults: {
              defaultAgentId: "main",
              mainKey: "main",
              mainSessionKey: "agent:main:main",
            },
          },
        },
      });
      expect(pane.state.sessionKey).toBe("main");
      expect(requestRoute).toHaveBeenCalledWith(pane.paneId, "agent:main:main", { replace: true });
      expect(close).not.toHaveBeenCalled();
      if (entry === "input") {
        pane.sessionKey = "agent:main:main";
        pane.synchronizeInputs({ sessionKey: true });
      } else {
        pane.setPaneSessionKey("main");
      }
      expect(pane.state.sessionKey).toBe("agent:main:main");
      expect(close).not.toHaveBeenCalled();
      expect(list).toHaveBeenCalledOnce();
      if (entry === "input") {
        pane.sessionKey = "global";
        pane.synchronizeInputs({ sessionKey: true });
      } else {
        pane.setPaneSessionKey("global");
      }
      expect(close).toHaveBeenCalledOnce();
    },
  );

  it.each([false, true])(
    "renews presented Versions after reconnect, opened offline=%s",
    async (offline) => {
      const listBranches = vi.fn(async () => []);
      const { pane } = versionsPane(listBranches);
      const snapshot = pane.context.gateway.snapshot;
      if (offline) {
        pane.applyGatewaySnapshot({ ...snapshot, phase: "reconnecting" });
      }
      pane.onHeaderVersionsOpenChange(true);
      await vi.waitFor(() => expect(listBranches).toHaveBeenCalledTimes(offline ? 0 : 1));
      pane.applyGatewaySnapshot({ ...snapshot, phase: "reconnecting" });
      pane.applyGatewaySnapshot(snapshot);
      await vi.waitFor(() => expect(listBranches).toHaveBeenCalledTimes(offline ? 1 : 2));
      pane.onHeaderVersionsOpenChange(false);
      pane.applyGatewaySnapshot({ ...snapshot, phase: "reconnecting" });
      pane.applyGatewaySnapshot(snapshot);
      await vi.dynamicImportSettled();
      expect(listBranches).toHaveBeenCalledTimes(offline ? 1 : 2);
    },
  );

  it.each([
    ["input", "agent:research:main", "global"],
    ["input", "global", "agent:research:main"],
    ["initial admission", "agent:research:main", "global"],
    ["initial admission", "global", "agent:research:main"],
  ] as const)("keeps selected-agent Versions through %s from %s to %s", async (entry, from, to) => {
    const fixture = createMountedPanes(
      [{ key: from, agentId: "research", kind: "direct", updatedAt: 1 }],
      "research",
    );
    const pane = fixture.mount(from);
    await pane.updateComplete;
    await vi.dynamicImportSettled();
    const agentsList = {
      defaultId: "main",
      mainKey: "main",
      scope: "global" as const,
      agents: [{ id: "main" }, { id: "research" }],
    };
    fixture.context.agents.state.agentsList = agentsList;
    pane.state.agentsList = agentsList;
    expect(pane.state.assistantAgentId).toBe("research");
    const rows = [{ leafEntryId: "selected", headline: "Selected", active: true, messageCount: 1 }];
    const list = vi.spyOn(pane.state.sessions, "listBranches").mockResolvedValue(rows);
    const close = vi.fn();
    pane.onHeaderVersionsOpenChange(true, close);
    await vi.waitFor(() => expect(getChatBranchesQueryState(pane.state).status).toBe("ready"));
    const receipt = getChatBranchesQueryState(pane.state);

    const navigate = (key: string) => {
      if (entry === "input") {
        pane.sessionKey = key;
        pane.synchronizeInputs({ sessionKey: true });
      } else {
        pane.setPaneSessionKey(key);
      }
    };
    navigate(to);
    await vi.dynamicImportSettled();
    expect(pane.state.sessionKey).toBe(to);
    expect(close).not.toHaveBeenCalled();
    expect(getChatBranchesQueryState(pane.state)).toBe(receipt);
    expect(displayedChatSessionBranches(pane.state)).toEqual(rows);
    expect(list).toHaveBeenCalledOnce();

    navigate("agent:other:main");
    expect(close).toHaveBeenCalledOnce();
  });

  it.each(["recovery", "client"] as const)(
    "renews visible Versions after %s changes and rejects the old reply",
    async (change) => {
      const recovery = {
        scope: (change === "client" ? "test-recovery-scope" : undefined) as string | undefined,
      };
      const client = versionsClient();
      Object.defineProperty(client, "recoveryScope", { get: () => recovery.scope });
      const old = createDeferred<[]>();
      const current = [
        { leafEntryId: "current", headline: "Current", active: true, messageCount: 1 },
      ];
      const listBranches = vi.fn().mockReturnValueOnce(old.promise).mockResolvedValue(current);
      const { pane, state } = versionsPane(listBranches, client);
      pane.onHeaderVersionsOpenChange(true);
      expect(listBranches).toHaveBeenCalledOnce();
      if (change === "recovery") {
        recovery.scope = "resolved-account";
      }
      pane.applyGatewaySnapshot({
        ...pane.context.gateway.snapshot,
        client: change === "client" ? versionsClient() : client,
      });
      await vi.waitFor(() => expect(displayedChatSessionBranches(state)).toEqual(current));
      if (change === "client") {
        await vi.waitFor(() => expect(Reflect.get(pane, "deferredSessionHydration")).toBeNull());
      }
      expect(listBranches).toHaveBeenCalledTimes(2);
      old.resolve([]);
      await vi.dynamicImportSettled();
      expect(displayedChatSessionBranches(state)).toEqual(current);
    },
  );

  it.each(["account", "revision"] as const)(
    "retires Versions demand on %s replacement, hide, and disposal",
    async (change) => {
      const listBranches = vi.fn(async () => []);
      const { pane, state } = versionsPane(listBranches);
      pane.onHeaderVersionsOpenChange(true);
      await vi.waitFor(() => expect(listBranches).toHaveBeenCalledOnce());
      const client = versionsClient();
      pane.applyGatewaySnapshot({ ...pane.context.gateway.snapshot, client });
      await vi.waitFor(() => expect(listBranches).toHaveBeenCalledTimes(2));
      const replacement = versionsClient(
        change === "account" ? "other-account" : "test-recovery-scope",
      );
      if (change === "revision") {
        Reflect.set(pane.context.gateway, "connectionRevision", 1);
      }
      pane.applyGatewaySnapshot({ ...pane.context.gateway.snapshot, client: replacement });
      await vi.dynamicImportSettled();
      expect(listBranches).toHaveBeenCalledTimes(2);
      pane.onHeaderVersionsOpenChange(true);
      await vi.waitFor(() => expect(listBranches).toHaveBeenCalledTimes(3));
      pane.presented = false;
      pane.applyGatewaySnapshot({ ...pane.context.gateway.snapshot, phase: "reconnecting" });
      pane.applyGatewaySnapshot({ ...pane.context.gateway.snapshot, phase: "connected" });
      pane.presented = true;
      await vi.dynamicImportSettled();
      expect(listBranches).toHaveBeenCalledTimes(3);
      pane.onHeaderVersionsOpenChange(true);
      await vi.waitFor(() => expect(listBranches).toHaveBeenCalledTimes(4));
      pane.sessionKey = "agent:main:replacement";
      pane.synchronizeInputs({ sessionKey: true });
      await vi.dynamicImportSettled();
      expect(state.sessionKey).toBe("agent:main:replacement");
      expect(listBranches).toHaveBeenCalledTimes(4);
      pane.disconnectedCallback();
      pane.applyGatewaySnapshot({ ...pane.context.gateway.snapshot, phase: "connected" });
      expect(listBranches).toHaveBeenCalledTimes(4);
    },
  );

  it.each(["main", "foo"])(
    "retires Versions intent when delayed startup changes the %s owner",
    async (sessionKey) => {
      const listBranches = vi.fn(async () => []);
      const agents = createDeferred<NonNullable<ChatPageHost["agentsList"]>>();
      const { pane, state } = versionsPane(
        listBranches,
        versionsClient("test-recovery-scope", agents.promise),
      );
      state.sessionKey = sessionKey;
      state.agentsList = {
        defaultId: "first",
        mainKey: "main",
        scope: "per-sender",
        agents: [{ id: "first" }],
      };
      pane.context.agents.state.agentsList = state.agentsList;
      vi.spyOn(pane.context.agents, "ensureList").mockReturnValue(agents.promise);
      const snapshot = versionsSnapshot(pane, "first");
      pane.applyGatewaySnapshot(snapshot);
      const close = vi.fn();
      pane.onHeaderVersionsOpenChange(true, close);
      await vi.waitFor(() => expect(listBranches).toHaveBeenCalledOnce());
      pane.applyGatewaySnapshot({ ...snapshot, phase: "reconnecting" });
      pane.applyGatewaySnapshot(snapshot);
      await vi.waitFor(() => expect(listBranches).toHaveBeenCalledTimes(2));
      const epoch = state.connectionEpoch;
      agents.resolve({
        defaultId: "second",
        mainKey: "main",
        scope: "per-sender",
        agents: [{ id: "second" }],
      });
      await vi.waitFor(() => expect(state.agentsList?.defaultId).toBe("second"));
      expect(state.connectionEpoch).toBe(epoch);
      expect(close).toHaveBeenCalledOnce();
      expect(getChatBranchesQueryState(state).status).toBe("idle");
      expect(listBranches).toHaveBeenCalledTimes(2);
      pane.onHeaderVersionsOpenChange(true);
      await vi.waitFor(() => expect(listBranches).toHaveBeenCalledTimes(3));
    },
  );

  it.each([false, true])(
    "retires old default-owner Versions before reconnect renewal, pending=%s",
    async (pending) => {
      const oldRows = [
        { leafEntryId: "old", headline: "Old owner", active: true, messageCount: 1 },
      ];
      const newRows = [
        { leafEntryId: "new", headline: "New owner", active: true, messageCount: 1 },
      ];
      const oldRead = createDeferred<typeof oldRows>();
      const agents = createDeferred<NonNullable<ChatPageHost["agentsList"]>>();
      const listBranches = vi.fn().mockReturnValueOnce(oldRead.promise).mockResolvedValue(newRows);
      const { pane, state } = versionsPane(
        listBranches,
        versionsClient("test-recovery-scope", agents.promise),
      );
      pane.sessionKey = state.sessionKey = "foo";
      state.agentsList = {
        defaultId: "first",
        mainKey: "main",
        scope: "per-sender",
        agents: [{ id: "first" }],
      };
      pane.context.agents.state.agentsList = state.agentsList;
      const initial = versionsSnapshot(pane, "first");
      pane.applyGatewaySnapshot(initial);
      const close = vi.fn();
      pane.onHeaderVersionsOpenChange(true, close);
      if (!pending) {
        oldRead.resolve(oldRows);
        await vi.waitFor(() => expect(displayedChatSessionBranches(state)).toEqual(oldRows));
      }
      pane.applyGatewaySnapshot({ ...initial, phase: "reconnecting" });
      expect(close).not.toHaveBeenCalled();
      pane.applyGatewaySnapshot(versionsSnapshot(pane, "second"));
      expect(close).toHaveBeenCalledOnce();
      expect(listBranches).toHaveBeenCalledOnce();
      expect(displayedChatSessionBranches(state)).toEqual([]);
      expect(getChatBranchesQueryState(state).status).toBe("idle");
      oldRead.resolve(oldRows);
      agents.resolve({
        defaultId: "second",
        mainKey: "main",
        scope: "per-sender",
        agents: [{ id: "second" }],
      });
      await vi.waitFor(() => expect(state.agentsList?.defaultId).toBe("second"));
      expect(listBranches).toHaveBeenCalledOnce();
      expect(displayedChatSessionBranches(state)).toEqual([]);
      expect(getChatBranchesQueryState(state).status).toBe("idle");
      pane.onHeaderVersionsOpenChange(true);
      await vi.waitFor(() => expect(displayedChatSessionBranches(state)).toEqual(newRows));
      expect(listBranches).toHaveBeenCalledTimes(2);
      expect(listBranches).toHaveBeenLastCalledWith("foo", {});
    },
  );

  it("retains same-default Versions rows while reconnect renewal is pending", async () => {
    const oldRows = [{ leafEntryId: "old", headline: "Old result", active: true, messageCount: 1 }];
    const newRows = [
      { leafEntryId: "new", headline: "Refreshed result", active: true, messageCount: 1 },
    ];
    const renewed = createDeferred<typeof newRows>();
    const agents = createDeferred<NonNullable<ChatPageHost["agentsList"]>>();
    const listBranches = vi
      .fn()
      .mockResolvedValueOnce(oldRows)
      .mockReturnValueOnce(renewed.promise);
    const { pane, state } = versionsPane(
      listBranches,
      versionsClient("test-recovery-scope", agents.promise),
    );
    pane.sessionKey = state.sessionKey = "foo";
    state.agentsList = {
      defaultId: "first",
      mainKey: "main",
      scope: "per-sender",
      agents: [{ id: "first" }],
    };
    const roster = state.agentsList;
    pane.context.agents.state.agentsList = state.agentsList;
    const snapshot = versionsSnapshot(pane, "first");
    pane.applyGatewaySnapshot(snapshot);
    const close = vi.fn();
    pane.onHeaderVersionsOpenChange(true, close);
    await vi.waitFor(() => expect(displayedChatSessionBranches(state)).toEqual(oldRows));
    pane.applyGatewaySnapshot({ ...snapshot, phase: "reconnecting" });
    pane.applyGatewaySnapshot(snapshot);
    expect(close).not.toHaveBeenCalled();
    expect(listBranches).toHaveBeenCalledTimes(2);
    expect(displayedChatSessionBranches(state)).toEqual(oldRows);
    expect(getChatBranchesQueryState(state).status).toBe("loading");
    agents.resolve(roster);
    await vi.waitFor(() => expect(state.agentsList?.defaultId).toBe("first"));
    renewed.resolve(newRows);
    await vi.waitFor(() => expect(displayedChatSessionBranches(state)).toEqual(newRows));
    expect(close).not.toHaveBeenCalled();
    expect(listBranches).toHaveBeenCalledTimes(2);
  });

  it("retires visible global Versions when the actual agent-selection owner changes", async () => {
    const fixture = createMountedPanes([{ key: "global", kind: "direct", updatedAt: 1 }]);
    const pane = fixture.mount("global");
    pane.agentId = undefined;
    await pane.updateComplete;
    await vi.dynamicImportSettled();
    const listBranches = vi.spyOn(pane.state.sessions, "listBranches").mockResolvedValue([]);
    pane.onHeaderVersionsOpenChange(true);
    await vi.waitFor(() => expect(listBranches).toHaveBeenCalledOnce());
    fixture.context.agentSelection.set("research");
    await vi.dynamicImportSettled();
    expect(pane.state.assistantAgentId).toBe("research");
    expect(getChatBranchesQueryState(pane.state).status).toBe("idle");
    expect(listBranches).toHaveBeenCalledOnce();
    pane.onHeaderVersionsOpenChange(true);
    await vi.waitFor(() => expect(listBranches).toHaveBeenCalledTimes(2));
  });

  function restoreSavedLayout(layout: SidebarLayout, compact = false) {
    vi.stubGlobal("localStorage", createStorageMock());
    const fixture = createTestChatPane({
      client: createGatewayBrowserClientFixture(),
      sessions: createSessionCapabilityFixture(),
    });
    const { pane, state } = fixture;
    const stored = updateSidebarSessionLayout(undefined, state.sessionKey, layout);
    patchSettings({ sidebarSessionLayouts: stored });
    state.updateSidebarLayout = (next) => {
      state.sidebarLayout = next;
      patchSettings({
        sidebarSessionLayouts: updateSidebarSessionLayout(
          loadSettings().sidebarSessionLayouts,
          state.sessionKey,
          next,
        ),
      });
    };
    const presentation = pane as TestChatPane & {
      compact: boolean;
    };
    presentation.compact = compact;
    pane.connectedClient = null;
    pane.applyGatewaySnapshot({ ...pane.context.gateway.snapshot, phase: "reconnecting" });
    return { ...fixture, stored: stored[state.sessionKey] };
  }

  it.each([false, true])(
    "restores dormant sidebar tabs for compact=%s without replacing saved task preferences",
    (compact) => {
      const layout = promoteSidebarPanel(
        openSlot(openSlot({ columns: [] }, "workspace"), "terminal"),
        "terminal",
      );
      const { state, stored } = restoreSavedLayout(layout, compact);

      expect(state.sidebarLayout.columns[0]?.panels).toEqual(layout.columns[0]?.panels);
      expect(sidebarMainPanel(state.sidebarLayout)?.slot).toBe(
        compact ? "conversation" : "terminal",
      );
      expect(state.sidebarLayout.open).toBe(!compact);
      expect(isSidebarSlotVisible(state.sidebarLayout, "terminal")).toBe(!compact);
      expect(isSidebarSlotVisible(state.sidebarLayout, "conversation")).toBe(true);
      expect(loadSettings().sidebarSessionLayouts?.[state.sessionKey]).toEqual(stored);
      expect(isSidebarSlotVisible(openSlot(state.sidebarLayout, "workspace"), "workspace")).toBe(
        true,
      );
    },
  );

  it("restores a saved link reader only into a pane that still shows it", () => {
    const saved = setSidebarExpanded(
      promoteSidebarPanel(
        openSlot(openSlot({ columns: [] }, "workspace"), "link-reader"),
        "link-reader",
      ),
      true,
    );
    const reader = openSlot({ columns: [] }, "link-reader");
    const savedSlots = saved.columns[0]?.panels.map((panel) => panel.slot);
    const expectSplitWithFiles = (layout: SidebarLayout) => {
      expect(isSidebarSlotVisible(layout, "link-reader")).toBe(false);
      expect(sidebarMainPanel(layout)?.slot).toBe("conversation");
      expect(isSidebarSlotVisible(layout, "workspace")).toBe(true);
      expect(layout.expanded).toBe(false);
    };
    const { pane, state, stored } = restoreSavedLayout(saved);
    expectSplitWithFiles(state.sidebarLayout);

    expect(loadSettings().sidebarSessionLayouts?.[state.sessionKey]).toEqual(stored);
    expectSplitWithFiles(
      createPageState(
        pane.context,
        { afterCommit: () => () => {} },
        { sessionKey: state.sessionKey, dispatchEvent: () => true },
      ).sidebarLayout,
    );

    state.sidebarLayout = reader;
    pane.applyGatewaySnapshot({
      ...pane.context.gateway.snapshot,
      client: createGatewayBrowserClientFixture(),
      phase: "reconnecting",
    });
    expect(isSidebarSlotVisible(state.sidebarLayout, "link-reader")).toBe(true);
    expect(state.sidebarLayout.columns[0]?.panels.map((panel) => panel.slot)).toEqual(savedSlots);
    expect(sidebarMainPanel(state.sidebarLayout)?.slot).toBe("link-reader");
    expect(state.sidebarLayout.expanded).toBe(true);

    state.sessionKey = "main";
    patchSettings({ sidebarSessionLayouts: { "agent:ops:main": saved } });
    state.sidebarLayout = reader;
    pane.applyGatewaySnapshot({
      ...versionsSnapshot(pane, "ops"),
      client: state.client,
      phase: "reconnecting",
    });
    expect(isSidebarSlotVisible(state.sidebarLayout, "link-reader")).toBe(true);
    expect(state.sidebarLayout.columns[0]?.panels.map((panel) => panel.slot)).toEqual(savedSlots);
    expect(sidebarMainPanel(state.sidebarLayout)?.slot).toBe("link-reader");
    expect(state.sidebarLayout.expanded).toBe(true);

    const promoted = promoteSidebarPanel(reader, "link-reader");
    const chatPanel = promoted.columns[0]?.panels.find((panel) => panel.slot === "conversation");
    const chatExpanded = restoreSidebarSessionLayout(
      toggleSidebarPanelExpanded(promoted, chatPanel?.id),
    );
    expect(isSidebarSlotVisible(chatExpanded, "conversation")).toBe(true);
    expect(chatExpanded.expanded).toBe(false);

    const withFiles = promoteSidebarPanel(
      openSlot(openSlot({ columns: [] }, "workspace"), "link-reader"),
      "link-reader",
    );
    const chatId = withFiles.columns[0]?.panels.find((panel) => panel.slot === "conversation")?.id;
    for (const [before, shown, expanded] of [
      [withFiles, "conversation", false],
      [toggleSidebarPanelExpanded(withFiles, chatId), "conversation", false],
      [toggleSidebarPanelExpanded(withFiles, "workspace"), "workspace", true],
    ] as const) {
      const restored = restoreSidebarSessionLayout(before);
      expect(isSidebarSlotVisible(restored, "link-reader")).toBe(false);
      expect(isSidebarSlotVisible(restored, shown)).toBe(true);
      expect(
        isSidebarSlotVisible(presentNarrowSidebarLayout(restored, { allPanels: true }), shown),
      ).toBe(true);
      expect(restored.columns[0]?.panels.some((panel) => panel.slot === "workspace")).toBe(true);
      expect(restored.expanded).toBe(expanded);
    }
  });

  it("shows fallback recovery only in full chat, not in the Home dock", async () => {
    const key = "agent:main:main";
    const fixture = createMountedPanes([{ key, agentId: "main", kind: "direct", updatedAt: 1 }]);
    const page = fixture.mount(key);
    const dock = fixture.mount(key);
    dock.inputRegion = "dock";
    await Promise.all([page.updateComplete, dock.updateComplete]);
    for (const pane of [page, dock]) {
      pane.state.fallbackStatus = {
        phase: "cleared",
        selected: "example/primary",
        active: "example/primary",
        previous: "example/backup",
        attempts: [],
        occurredAt: Date.now(),
      };
    }
    await Promise.all([page.updateComplete, dock.updateComplete]);
    expect(page.element.querySelector(".compaction-indicator--fallback-cleared")).not.toBeNull();
    expect(dock.element.querySelector(".agent-chat__composer-shell")).not.toBeNull();
    expect(dock.element.querySelector(".compaction-indicator--fallback-cleared")).toBeNull();
  });

  it("hands native drafts and typing to the focused region without changing the work session", async ({
    onTestFinished,
  }) => {
    vi.stubGlobal("localStorage", createStorageMock());
    const work = "agent:work:task";
    const home = "agent:main:main";
    patchSettings({ sessionKey: work, lastActiveSessionKey: work });
    const { context, mount } = createMountedPanes([
      { key: work, agentId: "work", kind: "direct", updatedAt: 1 },
      { key: home, agentId: "main", kind: "direct", updatedAt: 1 },
    ]);
    const listeners = new Set<(draft: string) => void>();
    context.nativeChatDrafts.subscribe = (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    };
    const page = mount(work, "work");
    const dock = mount(home);
    dock.inputRegion = "dock";
    page.active = true;
    dock.active = true;
    await Promise.all([page.updateComplete, dock.updateComplete]);
    const panes = [page, dock];
    onTestFinished(() => {
      vi.restoreAllMocks();
    });
    const focuses = panes.map((pane) => {
      vi.spyOn(pane.state, "handleChatDraftChange");
      return vi.spyOn(getChatComposerState(pane.presentationId).composerTextarea!, "focus");
    });
    const owner = chatInputOwnerForContext(context);
    for (const region of ["dock", "page"] as const) {
      owner.claim(region);
      expect(listeners.size).toBe(1);
      for (const listener of listeners) {
        listener(region);
      }
      const key = new KeyboardEvent("keydown", { key: "x", cancelable: true });
      for (const pane of panes) {
        pane.handleDocumentKeydown(key);
      }
    }
    expect(page.state.handleChatDraftChange).toHaveBeenCalledExactlyOnceWith("page", []);
    expect(dock.state.handleChatDraftChange).toHaveBeenCalledExactlyOnceWith("dock", []);
    for (const focus of focuses) {
      expect(focus).toHaveBeenCalledOnce();
    }
    expect(context.gateway.setSessionKey).not.toHaveBeenCalled();
    expect(context.agentSelection.state.selectedId).toBe("main");
  });

  it("restores the draft and fallback after eviction during prompt recall", async () => {
    vi.stubGlobal("sessionStorage", undefined);
    const client = createGatewayBrowserClientFixture();
    const source = createTestChatPane({
      client,
      sessions: {} as SessionCapability,
    });
    source.pane.paneId = "p1";
    source.pane.presentationId = "p1:first";
    source.pane.sessionKey = "agent:main:first";
    source.state.sessionKey = "agent:main:first";
    const draft = "Ask @Sam tomorrow";
    const mentions = [{ profileId: "sam", start: 4, end: 8 }];
    source.state.handleChatDraftChange(draft, mentions);
    source.state.chatMessages = [{ role: "user", content: "Earlier prompt" }];
    await source.state.handleChatInputHistoryKey({
      key: "ArrowUp",
      selectionStart: 0,
      selectionEnd: 0,
    });
    expect(source.state.chatMessage).toBe("Earlier prompt");
    source.state.chatAttachments = [
      { id: "attachment", mimeType: "image/png", dataUrl: "data:image/png;base64,AAA" },
    ];
    source.state.chatComposerFallbackByScope = {
      fallback: {
        attachments: [{ id: "fallback-attachment", mimeType: "text/plain" }],
        message: "memory-only fallback",
        sequence: 1,
        storageFailed: true,
      },
    };

    source.pane.prepareForEviction();
    const owner = source.pane.context.gateway.snapshot.client;
    preparePaneStagedAttachments(source.pane.context, source.pane.paneId, source.state, owner, 0);

    const destination = createTestChatPane({
      client,
      sessions: {} as SessionCapability,
    });
    destination.pane.context = source.pane.context;
    destination.pane.paneId = "p1";
    destination.pane.presentationId = "p1:first-remount";
    destination.pane.sessionKey = "agent:main:first";
    destination.state.sessionKey = "agent:main:first";
    restorePaneStagedAttachments(
      destination.pane.context,
      destination.pane.paneId,
      destination.state,
      owner,
    );
    destination.pane.presented = false;
    destination.pane.presented = true;

    expect(destination.state.chatMessage).toBe(draft);
    expect(destination.state.chatMentions).toEqual(mentions);
    expect(Object.values(destination.state.chatComposerFallbackByScope)).toContainEqual(
      expect.objectContaining({ message: draft, mentions }),
    );
    expect(destination.state.chatAttachments).toEqual(source.state.chatAttachments);
    expect(destination.state.chatComposerFallbackByScope).toEqual(
      source.state.chatComposerFallbackByScope,
    );
  });

  it("delivers a one-shot continuation to the mounted destination and sends it", async () => {
    const { pane, state } = createTestChatPane({
      client: {} as GatewayBrowserClient,
      sessions: {} as SessionCapability,
    });
    pane.paneId = "p1";
    pane.sessionKey = "agent:main:continued";
    state.sessionKey = pane.sessionKey;
    state.handleChatDraftChange = vi.fn((draft) => {
      state.chatMessage = draft;
    });
    state.handleSendChat = vi.fn().mockResolvedValue(undefined);
    preparePaneSessionHandoff(pane.context, pane.paneId, pane.sessionKey, {
      attachments: [],
      draft: "continue from the catalog",
      send: true,
    });

    pane.presented = false;
    pane.presented = true;
    Object.defineProperty(pane, "active", { configurable: true, value: true });
    await vi.waitFor(() => expect(state.handleSendChat).toHaveBeenCalledOnce());

    expect(state.handleChatDraftChange).toHaveBeenCalledWith("continue from the catalog", []);
    expect(state.handleSendChat).toHaveBeenCalledOnce();
  });

  it.each([
    "ready",
    "draft edit",
    "composition",
    "canceled composition",
    "session change",
    "reconnect",
    "hide and return",
    "history failure",
  ] as const)(
    "retains catalog continuation intent through initial history: %s",
    async (outcome) => {
      vi.stubGlobal("localStorage", createStorageMock());
      const history = createDeferred<ChatHistoryResult>();
      const request = vi.fn((method: string) => (method === "chat.startup" ? history.promise : {}));
      const client = createGatewayBrowserClientFixture({ request });
      const { pane, state } = createTestChatPane({ client });
      pane.paneId = "catalog-continuation";
      pane.sessionKey = "agent:main:continued";
      state.sessionKey = pane.sessionKey;
      state.client = client;
      state.connected = true;
      state.connectionEpoch = 4;
      state.handleChatDraftChange = vi.fn((draft) => {
        state.chatMessage = draft;
      });
      state.handleSendChat = vi.fn().mockResolvedValue(undefined);
      const loaded = loadChatHistory(state, { startup: true, deferBranches: true });
      expect(getChatHistoryLoadState(state).phase).toBe("in-flight");
      preparePaneSessionHandoff(pane.context, pane.paneId, pane.sessionKey, {
        attachments: [],
        draft: "continue from the catalog",
        send: true,
      });
      pane.presented = false;
      pane.presented = true;
      Object.defineProperty(pane, "active", { configurable: true, value: true });
      await Promise.resolve();
      expect(state.handleSendChat).not.toHaveBeenCalled();
      expect(state.chatMessage).toBe("continue from the catalog");

      let composingInput: HTMLTextAreaElement | null = null;
      if (outcome === "composition" || outcome === "canceled composition") {
        const { container } = renderComposerFixture({
          paneId: pane.presentationId,
          sessionKey: state.sessionKey,
          draft: state.chatMessage,
          getDraft: () => state.chatMessage,
          onDraftChange: state.handleChatDraftChange,
        });
        composingInput = container.querySelector("textarea");
        expect(composingInput).not.toBeNull();
        composingInput!.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
        composingInput!.value = "編集";
        composingInput!.dispatchEvent(
          new InputEvent("input", { bubbles: true, isComposing: true }),
        );
        if (outcome === "canceled composition") {
          composingInput!.value = state.chatMessage;
          composingInput!.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
        }
        expect(state.chatMessage).toBe("continue from the catalog");
      }
      if (outcome === "draft edit") {
        state.handleChatDraftChange("keep my revised draft");
      } else if (outcome === "session change") {
        state.sessionKey = "agent:main:different";
      } else if (outcome === "reconnect") {
        state.connectionEpoch += 1;
      } else if (outcome === "hide and return") {
        pane.presented = false;
        pane.presented = true;
      }
      const resumed = getChatHistoryLoadState(state);
      if (outcome === "history failure") {
        history.reject(new Error("Catalog transcript unavailable"));
      } else {
        history.resolve({
          sessionId: "continued-session",
          sessionInfo: {
            key: pane.sessionKey,
            sessionId: "continued-session",
            kind: "direct",
            updatedAt: 1,
          },
          messages: [{ role: "assistant", content: "Adopted catalog transcript" }],
        });
      }
      await loaded;
      if (resumed.phase === "in-flight") {
        await resumed.promise;
      }
      await Promise.resolve();

      if (outcome === "ready") {
        expect(getChatHistoryLoadState(state).phase).toBe("committed");
        expect(state.currentSessionId).toBe("continued-session");
        expect(state.handleSendChat).toHaveBeenCalledOnce();
        pane.presented = false;
        pane.presented = true;
        await Promise.resolve();
        expect(state.handleSendChat).toHaveBeenCalledOnce();
      } else {
        expect(state.handleSendChat).not.toHaveBeenCalled();
        if (outcome === "composition") {
          expect(composingInput?.value).toBe("編集");
        }
        expect(state.chatMessage).toBe(
          outcome === "draft edit" ? "keep my revised draft" : "continue from the catalog",
        );
        if (outcome === "history failure") {
          expect(getChatHistoryLoadState(state)).toMatchObject({
            phase: "failed",
            message: "Catalog transcript unavailable",
          });
        }
      }
      expect(request.mock.calls.filter(([method]) => method === "chat.startup")).toHaveLength(
        outcome === "hide and return" ? 3 : 2,
      );
    },
  );

  it("parks presentation updates while hidden and renders the current active state on reveal", async () => {
    const { pane } = createTestChatPane({
      client: createGatewayBrowserClientFixture(),
    });
    const rendered: Array<[boolean, boolean]> = [];
    const render = vi.fn(() => {
      rendered.push([pane.presented, pane.active]);
      return { layout: null, capabilityDialogs: undefined, providerReviewSource: undefined };
    });
    pane.render = render;
    pane.active = true;
    connectPaneTestView(pane);
    await pane.updateComplete;
    expect(rendered.at(-1)).toEqual([true, true]);

    render.mockClear();
    pane.presented = false;
    pane.active = false;
    await Promise.resolve();
    flush();
    expect(render).not.toHaveBeenCalled();

    pane.presented = true;
    await pane.updateComplete;
    expect(rendered.at(-1)).toEqual([true, false]);

    render.mockClear();
    pane.active = true;
    await pane.updateComplete;
    expect(render).toHaveBeenCalledOnce();
    expect(rendered.at(-1)).toEqual([true, true]);
  });

  it("ignores an open shortcut menu in an inactive retained pane", () => {
    const app = document.body.appendChild(document.createElement("openclaw-app"));
    const activePane = app.appendChild(document.createElement("section"));
    const composer = document.createElement("div");
    composer.className = "agent-chat__composer-combobox";
    const textarea = composer.appendChild(document.createElement("textarea"));
    activePane.append(composer);
    const focus = vi.spyOn(textarea, "focus");
    const target = activePane.appendChild(document.createElement("main"));
    target.addEventListener("keydown", (event) =>
      focusChatComposerFromKeydown(activePane, event, textarea),
    );
    const retainedPane = app.appendChild(document.createElement("div"));
    retainedPane.setAttribute("inert", "");
    const retainedMenu = retainedPane.appendChild(document.createElement("div"));
    retainedMenu.setAttribute("role", "menu");
    retainedMenu.setAttribute("popover", "manual");
    const shortcut = retainedMenu.appendChild(document.createElement("button"));
    shortcut.dataset.shortcut = "4";
    retainedMenu.showPopover();

    try {
      target.dispatchEvent(
        new KeyboardEvent("keydown", { key: "4", bubbles: true, composed: true }),
      );

      expect(focus).toHaveBeenCalledWith({ preventScroll: true });
    } finally {
      app.remove();
    }
  });

  it.each(["image", "reset"] as const)(
    "retires foreground state and the %s modal while its pane is parked",
    async (overlay) => {
      vi.useFakeTimers();
      installTranscriptDomMocks();
      const restoreDialog = installDialogPolyfill();
      const key = "agent:main:retained-modal";
      const fixture = createMountedPanes([{ key, kind: "direct", updatedAt: 1 }]);
      // SAFETY: The test host forwards the runtime properties consumed by this fixture.
      const pane = createPaneTestHost(
        "openclaw-chat-runtime-test",
        ChatPaneRuntime,
      ) as unknown as TestChatPane & {
        boardProvider: ReturnType<typeof createMockBoardProvider>;
        confirmConversationReset: () => Promise<boolean>;
      };
      pane.context = fixture.context;
      pane.sessionKey = key;
      const provider = createApplicationContextProvider(fixture.context);
      provider.append(pane.element);
      document.body.append(provider);
      try {
        await pane.updateComplete;
        await vi.dynamicImportSettled();
        for (let frame = 0; frame < 2; frame += 1) {
          vi.advanceTimersToNextFrame();
          flush();
        }
        const state = pane.state;
        const stop = vi.fn().mockResolvedValue(undefined);
        const release = vi.fn();
        state.realtimeTalk.update({
          realtimeTalkSession: {
            stop,
          } as unknown as ChatPageHost["realtimeTalk"]["snapshot"]["realtimeTalkSession"],
        });
        state.realtimeTalk.update({ realtimeTalkActive: true });
        state.sidebarContent = { kind: "markdown", content: "Review selection" };
        let pending: Promise<boolean> | undefined;
        if (overlay === "image") {
          state.imageLightbox = { release, src: "blob:test", title: "preview" };
        } else {
          pane.boardProvider = createMockBoardProvider(key);
          pending = pane.confirmConversationReset();
        }
        await pane.updateComplete;
        const lightbox = pane.querySelector("openclaw-image-lightbox");
        await vi.dynamicImportSettled();
        await lightbox?.updateComplete;
        const modal =
          lightbox?.shadowRoot?.querySelector("openclaw-modal-dialog") ??
          pane.querySelector("openclaw-modal-dialog");
        expect(modal).not.toBeNull();
        await modal!.updateComplete;
        expect(document.openClawModalLayers?.has(modal!)).toBe(true);
        const updates = vi.spyOn(pane, "render");
        const announcement = pane.querySelector(".chat-transcript-announcement");
        expect(announcement).not.toBeNull();
        announcement!.setAttribute("aria-live", "polite");
        pane.presented = false;
        let completed = false;
        const completion = new Promise<void>((resolve) => {
          state.renderLifecycle.afterCommit(() => {
            completed = true;
            resolve();
          });
        });
        await Promise.resolve();

        expect(stop).toHaveBeenCalledOnce();
        expect(release).toHaveBeenCalledTimes(overlay === "image" ? 1 : 0);
        expect(state.sidebarContent).toBeNull();
        expect(announcement!.getAttribute("aria-live")).toBe("off");
        expect(modal!.isConnected).toBe(false);
        expect(document.openClawModalLayers?.has(modal!)).toBe(false);
        expect(updates).not.toHaveBeenCalled();
        expect(completed).toBe(false);
        if (pending) {
          await expect(pending).resolves.toBe(false);
        }
        pane.presented = true;
        await completion;
        expect(pane.querySelector("openclaw-image-lightbox, openclaw-modal-dialog")).toBeNull();
      } finally {
        provider.remove();
        await vi.dynamicImportSettled();
        restoreDialog();
        resetTranscriptTestDom();
        vi.useRealTimers();
      }
    },
  );

  it.each(["hidden", "disconnected"] as const)(
    "does not restore a pending file preview after its retained pane is %s",
    async (retirement) => {
      vi.stubGlobal("localStorage", createStorageMock());
      const file = createDeferred<SessionWorkspaceGetResult>();
      const getFile = vi.fn(() => file.promise);
      const client = createGatewayBrowserClientFixture();
      const { pane, state } = createTestChatPane({
        client,
        sessions: createSessionCapabilityFixture({ getFile }),
      });
      state.client = client;
      state.connected = true;
      state.connectionEpoch = pane.connectionGeneration;
      state.sessionKey = "agent:main:current";
      pane.sessionKey = state.sessionKey;
      pane.chatState.attach(state);
      pane.active = true;

      const opening = openSessionWorkspaceFile(state, { path: "README.md" });
      expect(isSidebarSlotVisible(state.sidebarLayout, "workspace")).toBe(true);
      await vi.waitFor(() =>
        expect(getFile).toHaveBeenCalledExactlyOnceWith(state.sessionKey, "README.md", {
          agentId: "main",
        }),
      );

      if (retirement === "hidden") {
        pane.presented = false;
      } else {
        pane.disconnectedCallback();
      }
      expect(state.sidebarContent).toBeNull();
      expect(state.sessionWorkspaceState?.previews).toEqual([]);
      expect(state.sessionWorkspaceState?.activePreviewId).toBeNull();
      file.resolve({
        sessionKey: state.sessionKey,
        file: {
          kind: "read",
          path: "README.md",
          name: "README.md",
          missing: false,
          previewKind: "text",
          contentEncoding: "utf8",
          content: "This retired preview must not return.",
        },
      });
      await opening;

      expect(state.sidebarContent).toBeNull();
      expect(state.sessionWorkspaceState?.previews).toEqual([]);
      expect(state.sessionWorkspaceState?.activePreviewId).toBeNull();
    },
  );

  it("cancels an unadmitted new session when navigation hides its pane", async () => {
    const issued = createDeferred<AbortSignal>();
    const create = vi.fn((_params: unknown, options?: { signal?: AbortSignal }) => {
      const signal = options?.signal;
      if (!signal) {
        throw new Error("creation needs its pane cancellation signal");
      }
      issued.resolve(signal);
      return new Promise<null>((resolve) => {
        signal.addEventListener("abort", () => resolve(null), { once: true });
      });
    });
    const { pane, state } = createTestChatPane({
      client: {} as GatewayBrowserClient,
      sessions: createSessionCapabilityFixture({ create }),
    });
    advertiseSessionCreate(pane);
    const navigate = vi.fn();
    pane.onPaneSessionChange = navigate;
    const creation = pane.createSession();
    const signal = await issued.promise;
    pane.presented = false;
    expect(signal.aborted).toBe(true);
    await expect(creation).resolves.toBe(false);
    expect(navigate).not.toHaveBeenCalled();
    expect(state.chatError).toBeNull();
  });

  it.each([false, true])(
    "stages a created-session draft only when its pane accepts navigation (%s)",
    async (accepted) => {
      const nextSessionKey = "agent:main:created-session";
      const sessions = {
        create: vi.fn().mockResolvedValue(nextSessionKey),
      } as unknown as SessionCapability;
      const { pane, state } = createTestChatPane({ client: {} as GatewayBrowserClient, sessions });
      advertiseSessionCreate(pane);
      pane.onPaneSessionChange = vi.fn(() => accepted);
      state.chatMessage = "@Alex continue";
      const mention = { profileId: "original-profile", start: 0, end: 5 };
      state.chatMentions = [mention];

      await expect(pane.createSession()).resolves.toBe(accepted);
      mention.profileId = "replacement-profile";

      expect(consumePaneSessionHandoff(pane.context, pane.paneId, nextSessionKey)).toEqual(
        accepted
          ? {
              attachments: [],
              draft: "@Alex continue",
              mentions: [{ profileId: "original-profile", start: 0, end: 5 }],
            }
          : null,
      );
    },
  );
});

function advertiseSessionCreate(pane: TestChatPane) {
  pane.context.gateway.snapshot.hello = {
    auth: { role: "operator", scopes: ["operator.write"] },
    features: { methods: ["sessions.create"] },
  } as typeof pane.context.gateway.snapshot.hello;
}
