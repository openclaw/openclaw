import "../../test/dom.setup.ts";
import { expectDefined } from "@openclaw/normalization-core";
import {
  createDefaultWorkboardSessionsBoardSpec,
  patchWorkboardSessionsBoardSpec,
} from "@openclaw/workboard-contract";
import { expect, it, onTestFinished, vi } from "vitest";
import { mountPage, openBoardEditor } from "./workboard-page.test-support.ts";

async function mountSessionsEditor(sessions = createDefaultWorkboardSessionsBoardSpec()) {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const board = { id: "garden", kind: "sessions", name: "Garden", sessions };
  const page = mountPage({ boardId: board.id });
  const request = expectDefined(page.request.getMockImplementation(), "request");
  page.request.mockImplementation(async (method, params) => {
    if (method === "workboard.cards.list") {
      return { cards: [], boards: [{ ...board, total: 0, active: 0, archived: 0, byStatus: {} }] };
    }
    if (method === "workboard.sessionsBoard.read") {
      return { board, columns: board.sessions.columns, sessions: [], people: [] };
    }
    if (method === "workboard.sessionsBoard.update") {
      if (!params || typeof params !== "object" || !("patch" in params)) {
        throw new Error("Missing Sessions board patch");
      }
      board.sessions = patchWorkboardSessionsBoardSpec(board.sessions, params.patch);
      return { board };
    }
    return request(method, params);
  });
  page.fixture.connection.connected = true;
  page.fixture.notify();
  const form = await openBoardEditor(page);
  return { board, form, page };
}

it.each(["padded label", "fallback round trip"])(
  "preserves a peer column edit when a renamed Sessions board has no effective column changes (%s)",
  async (gesture) => {
    const sessions = createDefaultWorkboardSessionsBoardSpec();
    const localColumn = expectDefined(
      sessions.columns.find((column) => column.id === "needs-input"),
      "local column",
    );
    const peerColumn = expectDefined(
      sessions.columns.find((column) => column.id === "working"),
      "peer column",
    );
    localColumn.label = "A";
    peerColumn.label = "B";
    const { board, form, page } = await mountSessionsEditor(sessions);
    const input = (selector: string) =>
      expectDefined(form.querySelector<HTMLInputElement>(selector), selector);
    const name = input(".workboard-board-draft__name input");
    name.value = "Desk review";
    name.dispatchEvent(new Event("input", { bubbles: true }));
    if (gesture === "padded label") {
      const label = input('[data-column-id="needs-input"] input[aria-label="Column label"]');
      label.value = " A";
      label.dispatchEvent(new Event("input", { bubbles: true }));
    } else {
      const fallback = (id: string) => input(`[data-column-id="${id}"] input[type="radio"]`);
      expect(fallback("done").checked).toBe(true);
      fallback("working").click();
      expect(fallback("working").checked).toBe(true);
      fallback("done").click();
      expect(fallback("done").checked).toBe(true);
    }

    peerColumn.label = "C";
    expect(input('[data-column-id="working"] input[aria-label="Column label"]').value).toBe("B");
    form.requestSubmit();
    await vi.advanceTimersByTimeAsync(0);

    expect(page.request).toHaveBeenCalledWith("workboard.boards.upsert", {
      id: board.id,
      name: "Desk review",
    });
    expect(board.sessions.columns.find((column) => column.id === "working")?.label).toBe("C");
    expect(page.request.mock.calls.map(([method]) => method)).not.toContain(
      "workboard.sessionsBoard.update",
    );
  },
);
