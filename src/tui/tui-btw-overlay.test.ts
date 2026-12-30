import { CURSOR_MARKER, type Component } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { copyToClipboard } from "../infra/clipboard.js";
import { BtwOverlay } from "./components/btw-overlay.js";
import { createBtwPresenter } from "./tui-btw-overlay.js";
import { createTuiCommandHandlersHarness } from "./tui-command-handlers-test-support.js";
import { createTuiEventHandlersHarness } from "./tui-event-handlers-test-support.js";
import { createOverlayHandle } from "./tui-overlay-handle.test-support.js";

vi.mock("../infra/clipboard.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/clipboard.js")>()),
  copyToClipboard: vi.fn(async () => true),
}));

function setup(screenReader = true) {
  const openOverlay = vi.fn((_component: Component) => createOverlayHandle());
  const closeOverlay = vi.fn();
  const chatLog = { showBtw: vi.fn(), dismissBtw: vi.fn(), addSystem: vi.fn() };
  const presenter = createBtwPresenter({
    screenReader,
    chatLog,
    tui: { requestRender: vi.fn() },
    openOverlay,
    closeOverlay,
  });
  return { presenter, openOverlay, closeOverlay, chatLog };
}

function deliverSideEvents(presenter: ReturnType<typeof createBtwPresenter>, text: string) {
  const h = createTuiEventHandlersHarness();
  h.btw.showResult.mockImplementation((result) => presenter.showResult(result));
  const event = { kind: "btw", question: " q ", runId: "r", sessionKey: h.state.currentSessionKey };
  h.handleBtwEvent({ ...event, text: " \n\t" });
  expect(h.btw.showResult).not.toHaveBeenCalled();
  h.handleBtwEvent({ ...event, text });
}

const answer = { question: "q", text: "answer" };
const ready = "Side answer ready. From the editor, press Ctrl+X then Ctrl+O.";

describe("side question presentation", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("opens unread answers in order without interrupting the current reader", () => {
    const { presenter, openOverlay, closeOverlay, chatLog } = setup();
    presenter.showResult(answer);
    expect(openOverlay).not.toHaveBeenCalled();
    expect(presenter.openNext()).toBe(true);
    presenter.noteRunId("second");
    presenter.showResult({ ...answer, text: "second", runId: "second" });
    presenter.forgetRunId("second", "empty");
    presenter.showResult({ ...answer, text: "second", runId: "second" });
    presenter.showResult({ ...answer, text: "third" });
    expect(presenter.openNext()).toBe(false);
    expect(closeOverlay).not.toHaveBeenCalled();
    const first = openOverlay.mock.calls[0]?.[0];
    expect(first?.render(80)[0]).toBe("Your btw answer: answer");
    first?.handleInput?.("\x1b");
    expect(presenter.openNext()).toBe(true);
    const second = openOverlay.mock.calls[1]?.[0];
    expect(second?.render(80)[0]).toBe("Your btw answer: second");
    second?.handleInput?.("\r");
    expect(presenter.openNext()).toBe(true);
    expect(openOverlay.mock.calls[2]?.[0].render(80)[0]).toBe("Your btw answer: third");
    presenter.clear();
    presenter.clear();
    expect(presenter.openNext()).toBe(false);
    expect(closeOverlay.mock.calls).toEqual(openOverlay.mock.results.map(({ value }) => [value]));
    expect(chatLog.addSystem.mock.calls).toEqual([
      [ready],
      ["Asking side question"],
      [ready],
      [ready],
    ]);
  });

  it("announces overflow and keeps the newest 200 unread answers in order", () => {
    const { presenter, openOverlay, chatLog } = setup();
    for (let n = 1; n <= 201; n++) {
      presenter.showResult({ question: "q", text: String(n) });
    }
    expect(chatLog.addSystem).toHaveBeenCalledWith(
      "The oldest unread side answer was discarded (limit: 200).",
    );
    expect(presenter.openNext()).toBe(true);
    expect(openOverlay.mock.lastCall?.[0].render(80)[0]).toBe("Your btw answer: 2");
  });

  it.each([
    ["TERM", "xterm-256color", true],
    ["SSH_TTY", "/dev/pts/0", false],
    ["TMUX", "socket,123,0", false],
    ["TMUX_PANE", "%0", false],
    ["STY", "123.tty", false],
    ["ZELLIJ", "0", false],
    ["ZELLIJ_SESSION_NAME", "work", false],
    ["TERM", "screen-256color", false],
    ["TERM", "tmux-256color", false],
    ["TERM", "dvtm-256color", false],
    ["DVTM_WINDOW_ID", "2", false],
    ["TERM_PROGRAM", "tmux", false],
  ] as const)("offers host copy only in a direct terminal (%s=%s)", async (key, value, local) => {
    for (const name of [
      "SSH_CONNECTION",
      "SSH_CLIENT",
      "SSH_TTY",
      "TMUX",
      "TMUX_PANE",
      "STY",
      "DVTM_WINDOW_ID",
      "ZELLIJ",
      "ZELLIJ_SESSION_NAME",
      "TERM_PROGRAM",
    ]) {
      vi.stubEnv(name, undefined);
    }
    vi.stubEnv("TERM", "xterm-256color");
    vi.stubEnv(key, value);
    vi.mocked(copyToClipboard).mockClear();
    try {
      const { presenter, openOverlay } = setup();
      if (local) {
        deliverSideEvents(presenter, "  \x1b[31mשלום\x1b[0m\n  x\t\n");
      } else {
        presenter.showResult(answer);
      }
      presenter.openNext();
      const overlay = openOverlay.mock.calls[0]?.[0];
      if (!(overlay instanceof BtwOverlay)) {
        throw new Error("expected side-answer overlay");
      }
      overlay.focused = true;
      const hint = "Select the answer text in your terminal to copy it.";
      const help = overlay.render(100).join("\n");
      expect(help.includes("c: copy answer.")).toBe(local);
      expect(help.includes(hint)).toBe(!local);
      overlay.handleInput("c");
      if (local) {
        await vi.waitFor(() =>
          expect(overlay.render(100)).toContain(`${CURSOR_MARKER}Copied to clipboard.`),
        );
        expect(copyToClipboard).toHaveBeenCalledExactlyOnceWith("  שלום\n  x\t\n");
      } else {
        expect(overlay.render(100)).toContain(`${CURSOR_MARKER}${hint}`);
        expect(copyToClipboard).not.toHaveBeenCalled();
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("keeps the inline card and silent sends outside screen reader mode", () => {
    const { presenter, openOverlay, chatLog } = setup(false);
    presenter.noteRunId("r");
    deliverSideEvents(presenter, "  answer\t\n");
    presenter.forgetRunId("r", "empty");
    expect(presenter.openNext()).toBe(false);
    presenter.clear();
    expect(chatLog.showBtw).toHaveBeenCalledExactlyOnceWith(answer);
    expect(chatLog.dismissBtw).toHaveBeenCalledOnce();
    expect(chatLog.addSystem).not.toHaveBeenCalled();
    expect(openOverlay).not.toHaveBeenCalled();
  });

  it("keeps the wait and empty-final notices for the unanswered side question", () => {
    vi.useFakeTimers();
    const { presenter, chatLog } = setup();
    presenter.noteRunId("answered");
    vi.advanceTimersByTime(55_000);
    presenter.noteRunId("empty");
    expect(vi.getTimerCount()).toBe(1);
    presenter.showResult({ ...answer, runId: "answered" });
    presenter.forgetRunId("answered", "empty");
    vi.advanceTimersByTime(5_000);
    expect(chatLog.addSystem.mock.calls).toEqual([
      ["Asking side question"],
      ["Asking side question"],
      [ready],
    ]);
    vi.advanceTimersByTime(55_000);
    expect(vi.getTimerCount()).toBe(0);
    presenter.forgetRunId("empty", "empty");
    presenter.forgetRunId("empty", "empty");
    expect(chatLog.addSystem.mock.calls).toEqual([
      ["Asking side question"],
      ["Asking side question"],
      [ready],
      ["Still waiting for a side answer."],
      ["btw ended without an answer."],
    ]);
  });

  it("keeps one wait announcement across a gateway-assigned ID", async () => {
    vi.useFakeTimers();
    const { presenter, chatLog } = setup();
    const h = createTuiCommandHandlersHarness({
      sendChat: vi.fn(async () => {
        vi.advanceTimersByTime(55_000);
        return { runId: "accepted", status: "in_flight" as const };
      }),
    });
    h.noteLocalBtwRunId.mockImplementation(presenter.noteRunId);
    h.forgetLocalBtwRunId.mockImplementation(presenter.forgetRunId);
    await h.handleCommand("/btw status?");
    vi.advanceTimersByTime(5_000);
    expect(chatLog.addSystem.mock.calls).toEqual([
      ["Asking side question"],
      ["Still waiting for a side answer."],
    ]);
  });

  it.each(["answer", "error", "session switch"] as const)(
    "cancels the wait after %s",
    async (outcome) => {
      vi.useFakeTimers();
      const { presenter, chatLog } = setup();
      presenter.noteRunId("earlier");
      presenter.showResult({ ...answer, runId: "earlier" });
      chatLog.addSystem.mockClear();
      presenter.noteRunId("r");
      if (outcome === "answer") {
        presenter.showResult({ ...answer, runId: "r" });
      } else if (outcome === "error") {
        presenter.forgetRunId("r");
      } else {
        presenter.clearRunIds();
        expect(presenter.isRunId("r")).toBe(false);
      }
      await Promise.resolve();
      vi.advanceTimersByTime(120_000);
      expect(chatLog.addSystem.mock.calls).toEqual(
        outcome === "answer" ? [["Asking side question"], [ready]] : [["Asking side question"]],
      );
    },
  );
});
