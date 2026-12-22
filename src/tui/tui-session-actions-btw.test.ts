import { describe, expect, it, vi } from "vitest";
import { createOverlayHandle } from "./tui-overlay-handle.test-support.js";
import { createBtwPresenter } from "./tui-btw-overlay.js";
import {
  createBaseState,
  createTestSessionActions,
  makeTuiBackend,
} from "./tui-session-actions-test-support.js";

describe("tui session actions btw", () => {
  it("preserves a side answer on a same-session refresh but clears it on explicit reload", async () => {
    const closeOverlay = vi.fn();
    const btw = createBtwPresenter({
      screenReader: true,
      chatLog: { showBtw: vi.fn(), dismissBtw: vi.fn(), addSystem: vi.fn() },
      tui: { requestRender: vi.fn() },
      openOverlay: vi.fn(createOverlayHandle),
      closeOverlay,
    });
    btw.showResult({ question: "q", text: "answer" });
    const { loadHistory } = createTestSessionActions({
      btw,
      client: makeTuiBackend({
        loadHistory: vi.fn().mockResolvedValue({ messages: [], sessionId: "session-main" }),
      }),
      state: createBaseState({ historyLoaded: true }),
    });

    await loadHistory({ preserveBtw: true });

    expect(closeOverlay).not.toHaveBeenCalled();
    await loadHistory();
    expect(closeOverlay).toHaveBeenCalledTimes(1);
  });
});
