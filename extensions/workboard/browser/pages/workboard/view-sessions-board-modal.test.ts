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
    if (method === "workboard.boards.upsert") {
      return { board };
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
  return { board, form, page, sessions };
}

async function editColumn(form: HTMLFormElement, id: string) {
  expectDefined(
    form.querySelector<HTMLButtonElement>(`button[data-column-id="${id}"]`),
    "column row",
  ).click();
  await vi.advanceTimersByTimeAsync(0);
  return expectDefined(
    form.querySelector<HTMLElement>(
      ".workboard-sessions-editor:not(.workboard-sessions-scope__options)",
    ),
    "column editor",
  );
}
async function backToBoard(form: HTMLFormElement) {
  expectDefined(form.querySelector<HTMLButtonElement>('[aria-label="Back"]'), "Back").click();
  await vi.advanceTimersByTimeAsync(0);
}

it("saves thematic filters and the subagent choice without undoing concurrent scope edits", async () => {
  const { board, form, page } = await mountSessionsEditor();
  const option = expectDefined(
    form.querySelector<HTMLInputElement>(".workboard-sessions-scope__options input"),
    "subagent choice",
  );
  expect(option.checked).toBe(true);
  option.click();
  const title = expectDefined(
    form.querySelector<HTMLInputElement>(".workboard-sessions-scope__filters input"),
    "title filter",
  );
  title.value = " Planning ";
  title.dispatchEvent(new Event("input", { bubbles: true }));
  board.sessions.scope = {
    maxAgeHours: 24,
    hiddenSessionKeys: ["agent:main:planning"],
    projectId: "peer-project",
  };
  form.requestSubmit();
  await vi.advanceTimersByTimeAsync(0);
  expect(page.request).toHaveBeenCalledWith("workboard.sessionsBoard.update", {
    boardId: board.id,
    patch: { scopeChanges: { includeSubagents: false, titleContains: "Planning" } },
  });
  expect(board.sessions.scope).toEqual({
    maxAgeHours: 24,
    hiddenSessionKeys: ["agent:main:planning"],
    projectId: "peer-project",
    includeSubagents: false,
    titleContains: "Planning",
  });
});

it("accepts padded board and column text up to each trimmed limit", async () => {
  const { board, form, page, sessions } = await mountSessionsEditor();
  const label = "🌱 Sweet basil seedlings for the lower herb garden in bed 12";
  const description = "🌱 ".padEnd(394, "x") + "bed 34";
  const name = "🌱 ".padEnd(114, "x") + "bed 56";
  const column = await editColumn(form, "needs-input");

  function enter(field: HTMLInputElement | HTMLTextAreaElement | null, value: string) {
    const input = expectDefined(field, "text field");
    const raw = ` ${value}`;
    // Programmatic input skips the browser's raw length constraint on a paste.
    expect.soft(raw.length).toBeLessThanOrEqual(input.maxLength < 0 ? Infinity : input.maxLength);
    input.value = raw;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }

  const labelInput = column.querySelector<HTMLInputElement>("input");
  enter(labelInput, `${label}x`);
  await backToBoard(form);
  form.requestSubmit();
  await vi.advanceTimersByTimeAsync(0);
  expect(form.querySelector('[role="alert"]')?.textContent).toContain("column label");
  expect(page.request.mock.calls.map(([method]) => method)).not.toContain(
    "workboard.boards.upsert",
  );

  enter(form.querySelector<HTMLInputElement>(".workboard-board-draft__name input"), name);
  const reopened = await editColumn(form, "needs-input");
  enter(reopened.querySelector("input"), label);
  enter(reopened.querySelector("textarea"), description);
  await backToBoard(form);
  form.requestSubmit();
  await vi.advanceTimersByTimeAsync(0);

  expect(page.request).toHaveBeenCalledWith("workboard.boards.upsert", { id: board.id, name });
  const columns = structuredClone(sessions.columns);
  const edited = expectDefined(
    columns.find((entry) => entry.id === "needs-input"),
    "edited column",
  );
  edited.label = label;
  edited.description = description;
  expect(page.request).toHaveBeenCalledWith("workboard.sessionsBoard.update", {
    boardId: board.id,
    patch: { columns },
  });
});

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
      const column = await editColumn(form, "needs-input");
      const label = expectDefined(column.querySelector("input"), "column label");
      label.value = " A";
      label.dispatchEvent(new Event("input", { bubbles: true }));
      await backToBoard(form);
    } else {
      const fallback = expectDefined(
        form.querySelector<HTMLSelectElement>(".workboard-board-draft__section select"),
        "unmatched sessions",
      );
      expect(fallback.value).toBe("done");
      for (const id of ["working", "done"]) {
        fallback.value = id;
        fallback.dispatchEvent(new Event("change", { bubbles: true }));
        await vi.advanceTimersByTimeAsync(0);
        expect(fallback.value).toBe(id);
      }
    }

    peerColumn.label = "C";
    expect(form.querySelector('[data-column-id="working"] .settings-row__title')?.textContent).toBe(
      "B",
    );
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
