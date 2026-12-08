/* @vitest-environment jsdom */
/* @vitest-environment-options {"url":"http://chat-pane-retained.test/"} */

import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { SessionWorkspaceGetResult } from "../../api/types.ts";
import { chatInputOwnerForContext } from "../../app/chat-input-owner.ts";
import { loadSettings, patchSettings } from "../../app/settings.ts";
import type { SessionCapability } from "../../lib/sessions/index.ts";
import { createApplicationContextProvider } from "../../test-helpers/application-context.ts";
import { createMockBoardProvider } from "../../test-helpers/board-provider.ts";
import { installDialogPolyfill } from "../../test-helpers/modal-dialog.ts";
import { flush } from "../../test-helpers/solid-settle.ts";
import { createStorageMock } from "../../test-helpers/storage.ts";
import { createGatewayBrowserClientFixture } from "./chat-application-context.test-support.ts";
import { renderComposerFixture } from "./chat-composer.test-support.ts";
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
import { getChatComposerState } from "./components/chat-composer-state.ts";
import { resetChatComposerState } from "./components/chat-composer.tsx";
import { openSessionWorkspaceFile } from "./components/chat-session-workspace.ts";
import {
  installTranscriptDomMocks,
  resetTranscriptTestDom,
} from "./components/chat-transcript.test-support.ts";
import {
  isSidebarSlotVisible,
  openSlot,
  promoteSidebarPanel,
  sidebarMainPanel,
} from "./sidebar-layout.ts";

describe("chat pane retained presentation lifecycle", () => {
  it("confirms reset Undo without a Board and keeps failed or stale actions honest", async () => {
    const undoReset = vi.fn().mockRejectedValue(new Error("This reset is no longer current."));
    const { pane: runtime } = createTestChatPane({
      sessions: createSessionCapabilityFixture({ undoReset }),
    });
    const pane = runtime as typeof runtime & {
      handleUndoReset: (boundaryId: string, ownsAction: () => boolean) => Promise<void>;
      history: { undoResetPending: boolean };
      renderResetConfirmation: () => {
        undoReset?: boolean;
        onResolve: (confirmed: boolean) => void;
      } | null;
      settleResetConfirmation: (confirmed: boolean) => void;
    };
    pane.state.chatMessages = [
      {
        role: "system",
        content: [],
        __openclaw: { kind: "reset", id: "reset", boundaryId: "reset-entry" },
      },
    ];
    pane.state.chatMessage = "Keep my unsent draft";
    const ownsAction = vi.fn(() => true);
    const first = pane.handleUndoReset("reset-entry", ownsAction);
    expect(pane.history.undoResetPending).toBe(true);
    expect(pane.renderResetConfirmation()?.undoReset).toBe(true);
    expect(undoReset).not.toHaveBeenCalled();
    pane.settleResetConfirmation(true);
    await first;
    expect(undoReset).toHaveBeenCalledExactlyOnceWith("agent:main:current", "reset-entry", {});
    expect(pane.state.chatError).toContain("This reset is no longer current.");
    expect(pane.state.chatMessage).toBe("Keep my unsent draft");
    expect(pane.history.undoResetPending).toBe(false);

    const retry = pane.handleUndoReset("reset-entry", ownsAction);
    const cancelledDialog = pane.renderResetConfirmation();
    expect(cancelledDialog?.undoReset).toBe(true);
    cancelledDialog?.onResolve(false);
    await retry;
    expect(undoReset).toHaveBeenCalledTimes(1);

    const revoked = pane.handleUndoReset("reset-entry", ownsAction);
    cancelledDialog?.onResolve(true);
    expect(pane.renderResetConfirmation()).not.toBeNull();
    expect(undoReset).toHaveBeenCalledTimes(1);
    ownsAction.mockReturnValue(false);
    pane.settleResetConfirmation(true);
    await revoked;
    expect(undoReset).toHaveBeenCalledTimes(1);
    ownsAction.mockReturnValue(true);

    const parked = pane.handleUndoReset("reset-entry", ownsAction);
    expect(pane.renderResetConfirmation()).not.toBeNull();
    pane.presented = false;
    pane.presented = true;
    pane.settleResetConfirmation(true);
    await parked;
    expect(undoReset).toHaveBeenCalledTimes(1);

    const sessionId = pane.state.currentSessionId;
    const successor = pane.handleUndoReset("reset-entry", ownsAction);
    expect(pane.renderResetConfirmation()).not.toBeNull();
    pane.state.currentSessionId = "successor-session";
    pane.settleResetConfirmation(true);
    await successor;
    expect(undoReset).toHaveBeenCalledTimes(1);
    pane.state.currentSessionId = sessionId;

    const stale = pane.handleUndoReset("reset-entry", ownsAction);
    pane.state.sessionKey = "agent:main:different";
    pane.settleResetConfirmation(true);
    await stale;
    expect(undoReset).toHaveBeenCalledTimes(1);
    expect(pane.history.undoResetPending).toBe(false);
  });

  afterEach(() => {
    resetChatComposerState();
    vi.unstubAllGlobals();
  });

  it.each([false, true])(
    "restores dormant sidebar tabs for compact=%s without replacing saved task preferences",
    (compact) => {
      vi.stubGlobal("localStorage", createStorageMock());
      const client = { request: vi.fn(async () => ({})) } as unknown as GatewayBrowserClient;
      const { pane, state } = createTestChatPane({
        client,
        sessions: createSessionCapabilityFixture(),
      });
      const layout = promoteSidebarPanel(
        openSlot(openSlot({ columns: [] }, "workspace"), "companion"),
        "companion",
      );
      patchSettings({ sidebarSessionLayouts: { [state.sessionKey]: layout } });
      const presentation = pane as TestChatPane & {
        compact: boolean;
      };
      presentation.compact = compact;
      pane.connectedClient = null;

      pane.applyGatewaySnapshot({ ...pane.context.gateway.snapshot, phase: "reconnecting" });

      expect(state.sidebarLayout.columns[0]?.panels).toEqual(layout.columns[0]?.panels);
      expect(sidebarMainPanel(state.sidebarLayout)?.slot).toBe(
        compact ? "conversation" : "companion",
      );
      expect(state.sidebarLayout.open).toBe(!compact);
      expect(isSidebarSlotVisible(state.sidebarLayout, "companion")).toBe(!compact);
      expect(isSidebarSlotVisible(state.sidebarLayout, "conversation")).toBe(true);
      expect(loadSettings().sidebarSessionLayouts?.[state.sessionKey]).toMatchObject(layout);
      expect(isSidebarSlotVisible(openSlot(state.sidebarLayout, "workspace"), "workspace")).toBe(
        true,
      );
    },
  );

  it("hands native drafts and typing to the focused region without changing the work session", async () => {
    vi.stubGlobal("localStorage", createStorageMock());
    const client = { request: vi.fn(async () => ({})) } as unknown as GatewayBrowserClient;
    const page = createTestChatPane({
      client,
      sessions: createSessionCapabilityFixture(),
    });
    const dock = createTestChatPane({
      client,
      sessions: createSessionCapabilityFixture(),
    });
    const listeners = new Set<(draft: string) => void>();
    page.pane.context.nativeChatDrafts.subscribe = (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    };
    dock.pane.context = page.pane.context;
    const panes = [page, dock].map(({ pane, state }, index) => {
      const mounted = pane as TestChatPane & {
        inputRegion: "page" | "dock";
      };
      mounted.inputRegion = index === 0 ? "page" : "dock";
      mounted.presentationId = `native-drafts-${mounted.inputRegion}`;
      mounted.sessionKey = index === 0 ? "agent:work:task" : "agent:main:main";
      state.sessionKey = mounted.sessionKey;
      state.settings = {
        sessionKey: "agent:work:task",
        lastActiveSessionKey: "agent:work:task",
      } as ChatPageHost["settings"];
      state.handleChatDraftChange = vi.fn();
      state.loadAssistantIdentity = vi.fn(async () => undefined);
      mounted.render = () => ({
        layout: null,
        capabilityDialogs: undefined,
        providerReviewSource: undefined,
      });
      mounted.active = true;
      const composer = document.createElement("div");
      composer.className = "agent-chat__composer-combobox";
      const textarea = composer.appendChild(document.createElement("textarea"));
      getChatComposerState(mounted.presentationId).composerTextarea = textarea;
      mounted.append(composer);
      const focus = vi.spyOn(textarea, "focus");
      connectPaneTestView(mounted);
      return { mounted, focus, state };
    });
    try {
      await Promise.all(panes.map(({ mounted }) => mounted.updateComplete));
      const owner = chatInputOwnerForContext(page.pane.context);
      for (const region of ["dock", "page"] as const) {
        owner.claim(region);
        expect(listeners.size).toBe(1);
        for (const listener of listeners) {
          listener(region);
        }
        const key = new KeyboardEvent("keydown", { key: "x", cancelable: true });
        for (const { mounted } of panes) {
          mounted.handleDocumentKeydown(key);
        }
      }
      expect(page.state.handleChatDraftChange).toHaveBeenCalledExactlyOnceWith("page", []);
      expect(dock.state.handleChatDraftChange).toHaveBeenCalledExactlyOnceWith("dock", []);
      for (const { focus } of panes) {
        expect(focus).toHaveBeenCalledOnce();
      }
      expect(page.pane.context.gateway.setSessionKey).not.toHaveBeenCalled();
      expect(page.pane.context.agentSelection.state.selectedId).toBe("main");
    } finally {
      for (const { mounted } of panes) {
        mounted.active = false;
        Object.defineProperty(mounted, "isConnected", { configurable: true, value: false });
        mounted.disconnectedCallback();
      }
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });

  it("restores draft attachments and memory fallbacks after LRU eviction", () => {
    const source = createTestChatPane({
      client: {} as GatewayBrowserClient,
      sessions: {} as SessionCapability,
    });
    source.pane.paneId = "p1";
    source.pane.presentationId = "p1:first";
    source.pane.sessionKey = "agent:main:first";
    source.state.sessionKey = "agent:main:first";
    source.state.chatMessage = "draft kept across eviction";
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
      client: {} as GatewayBrowserClient,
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

    expect(destination.state.chatMessage).toBe("draft kept across eviction");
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
      // Committed hide releases the old presentation reader. The adopted send
      // joins its successor, so wait for that admission rather than the retired load.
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
        const stop = vi.fn();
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
