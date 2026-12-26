import type { Component } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import { createBtwPresenter } from "./tui-btw-overlay.js";
import { createOverlayHandle } from "./tui-overlay-handle.test-support.js";
import {
  createBaseState,
  createTestSessionActions,
  makeTuiBackend,
} from "./tui-session-actions-test-support.js";

describe("tui session actions btw", () => {
  it("keeps side answers only on a refresh of the same incarnation", async () => {
    const openOverlay = vi.fn((_component: Component) => createOverlayHandle());
    const closeOverlay = vi.fn();
    const btw = createBtwPresenter({
      screenReader: true,
      chatLog: { showBtw: vi.fn(), dismissBtw: vi.fn(), addSystem: vi.fn() },
      tui: { requestRender: vi.fn() },
      openOverlay,
      closeOverlay,
    });
    btw.showResult({ question: "one", text: "first answer" });
    btw.showResult({ question: "two", text: "second answer" });
    expect(btw.openNext()).toBe(true);
    let sessionId = "session-main";
    const { loadHistory, setSession } = createTestSessionActions({
      btw,
      client: makeTuiBackend({
        loadHistory: vi.fn(async () => ({ messages: [], sessionInfo: { sessionId } })),
      }),
      state: createBaseState({ historyLoaded: true, currentSessionId: sessionId }),
    });

    await loadHistory({ preserveBtw: true });

    expect(closeOverlay).not.toHaveBeenCalled();
    openOverlay.mock.calls[0]?.[0].handleInput?.("\r");
    expect(btw.openNext()).toBe(true);
    await loadHistory();
    expect(closeOverlay).toHaveBeenCalledTimes(2);
    btw.showResult({ question: "three", text: "unread answer" });
    sessionId = "replacement";
    await loadHistory({ preserveBtw: true });
    expect(btw.openNext()).toBe(false);
    btw.showResult({ question: "four", text: "unread in replacement" });
    await setSession("agent:main:other");
    expect(btw.openNext()).toBe(false);
  });
});
