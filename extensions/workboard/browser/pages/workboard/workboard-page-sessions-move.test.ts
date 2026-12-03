import "../../test/dom.setup.ts";
import { expectDefined } from "@openclaw/normalization-core";
import type {
  WorkboardSessionsBoardMoveResult,
  WorkboardSessionsBoardRead,
} from "@openclaw/workboard-contract";
import { createDeferred } from "openclaw/plugin-sdk/concurrency-runtime";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { button, sessionsPage } from "./workboard-page-sessions.test-support.ts";

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
});
afterEach(() => vi.useRealTimers());

it.each([
  {
    order: "read-first",
    targetPage: "single",
    readRevision: 3,
    moveRevision: 2,
    column: "working",
  },
  { order: "move-first", targetPage: "single", readRevision: 2, moveRevision: 3, column: "done" },
  {
    order: "move-first",
    targetPage: "second",
    readRevision: 2,
    moveRevision: 3,
    column: "working",
  },
  { order: "move-first", targetPage: "first", readRevision: 2, moveRevision: 3, column: "done" },
] as const)(
  "reconciles a board save and an off-page move ($order, target: $targetPage)",
  async (scenario) => {
    const page = sessionsPage();
    const initial = { epoch: "sessions", revision: 1, boardId: page.board.id, scope: "initial" };
    const savedRevision = { ...initial, revision: scenario.readRevision, scope: "board-save" };
    const movedRevision = { ...initial, revision: scenario.moveRevision, scope: "move" };
    Object.assign(page.result, { revision: initial });
    const row = expectDefined(page.result.sessions[0], "moved session");
    const other = expectDefined(page.result.sessions[1], "other session");
    const moved = createDeferred<WorkboardSessionsBoardMoveResult>();
    const savedRead = createDeferred<WorkboardSessionsBoardRead>();
    const continuation = createDeferred<WorkboardSessionsBoardRead>();
    const request = expectDefined(page.request.getMockImplementation(), "request");
    let saved = false;
    let readsAfterSave = 0;
    page.request.mockImplementation(async (method, params) => {
      if (method === "workboard.sessionsBoard.move") {
        return moved.promise;
      }
      if (method === "workboard.boards.upsert") {
        saved = true;
        return { board: { ...page.board, name: "Renamed board" } };
      }
      if (method === "workboard.sessionsBoard.read" && saved) {
        if (++readsAfterSave === 1) {
          return savedRead.promise;
        }
        if ((params as { after?: string }).after) {
          return continuation.promise;
        }
        if (scenario.order === "move-first") {
          throw new Error("Scoped refresh failed");
        }
        return { unchanged: true, revision: savedRevision };
      }
      return request(method, params);
    });
    await page.connect();
    const tile = () => page.container.querySelector('[data-session-key="agent:main:working"]');
    const column = () =>
      tile()?.closest("[data-session-column]")?.getAttribute("data-session-column");
    expectDefined(tile(), "session tile").dispatchEvent(new Event("dragstart", { bubbles: true }));
    await vi.advanceTimersByTimeAsync(0);
    expectDefined(
      page.container.querySelector('[data-session-column="done"]'),
      "destination",
    ).dispatchEvent(new Event("drop", { bubbles: true, cancelable: true }));
    await vi.advanceTimersByTimeAsync(0);
    expect(column()).toBe("done");

    button(page, "Edit board").click();
    await vi.advanceTimersByTimeAsync(0);
    const form = expectDefined(
      page.container.querySelector<HTMLFormElement>(".workboard-board-draft"),
      "board editor",
    );
    const name = expectDefined(
      form.querySelector<HTMLInputElement>(".workboard-board-draft__name input"),
      "board name",
    );
    name.value = "Renamed board";
    name.dispatchEvent(new Event("input", { bubbles: true }));
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await vi.advanceTimersByTimeAsync(0);
    expect(page.request).toHaveBeenCalledWith("workboard.boards.upsert", {
      id: page.board.id,
      name: "Renamed board",
    });
    expect(readsAfterSave).toBe(1);

    const acknowledgeMove = () =>
      moved.resolve({
        ...page.result,
        sessions: [],
        revision: movedRevision,
        placement: {
          key: row.key,
          sessionId: row.sessionId,
          columnId: "done",
          source: "operator",
          reason: "Moved by operator",
        },
      });
    const acceptScopedRead = () => savedRead.resolve({ ...page.result, revision: savedRevision });
    if (scenario.targetPage === "single") {
      (scenario.order === "read-first" ? acceptScopedRead : acknowledgeMove)();
      await vi.advanceTimersByTimeAsync(0);
      (scenario.order === "read-first" ? acknowledgeMove : acceptScopedRead)();
    } else {
      const [first, second] = scenario.targetPage === "first" ? [row, other] : [other, row];
      savedRead.resolve({
        ...page.result,
        sessions: [first],
        nextCursor: first.key,
        revision: savedRevision,
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(page.request).toHaveBeenLastCalledWith("workboard.sessionsBoard.read", {
        boardId: page.board.id,
        view: { includePeople: true },
        after: first.key,
      });
      acknowledgeMove();
      await vi.advanceTimersByTimeAsync(0);
      continuation.resolve({
        ...page.result,
        sessions: [second],
        revision: { ...savedRevision, revision: 4 },
      });
    }
    await vi.advanceTimersByTimeAsync(0);

    expect(page.request).toHaveBeenLastCalledWith("workboard.sessionsBoard.read", {
      boardId: page.board.id,
      view: { includePeople: true },
      sinceRevision: savedRevision,
    });
    expect(column()).toBe(scenario.column);
  },
);

it("keeps the tile visible until a scoped read supplies a new fallback column", async () => {
  const page = sessionsPage();
  await page.connect();
  const row = expectDefined(page.result.sessions[0], "moved session");
  const fallback = {
    ...expectDefined(page.result.columns[1], "fallback"),
    id: "recovered",
    label: "Recovered",
  };
  const columns = [expectDefined(page.result.columns[0], "working column"), fallback];
  const accepted = {
    ...page.result,
    board: { ...page.board, sessions: { ...page.board.sessions, columns } },
    columns,
    sessions: page.result.sessions.map((entry) => ({ ...entry, columnId: fallback.id })),
  };
  const moved = createDeferred<WorkboardSessionsBoardMoveResult>();
  const request = expectDefined(page.request.getMockImplementation(), "request");
  let failRefresh = true;
  page.request.mockImplementation(async (method, params) => {
    if (method === "workboard.sessionsBoard.move") {
      return moved.promise;
    }
    if (method === "workboard.sessionsBoard.read") {
      if (failRefresh) {
        throw new Error("Scoped refresh failed");
      }
      return accepted;
    }
    return request(method, params);
  });
  const tile = () => page.container.querySelector('[data-session-key="agent:main:working"]');
  const column = () =>
    tile()?.closest("[data-session-column]")?.getAttribute("data-session-column");
  expectDefined(tile(), "session tile").dispatchEvent(new Event("dragstart", { bubbles: true }));
  await vi.advanceTimersByTimeAsync(0);
  expectDefined(
    page.container.querySelector('[data-session-column="done"]'),
    "destination",
  ).dispatchEvent(new Event("drop", { bubbles: true, cancelable: true }));
  await vi.advanceTimersByTimeAsync(0);
  expect(column()).toBe("done");
  // The saved destination was replaced before the Gateway projected this acknowledgment.
  moved.resolve({
    ...accepted,
    sessions: [],
    placement: {
      key: row.key,
      sessionId: row.sessionId,
      columnId: fallback.id,
      source: "state",
      reason: "Fallback",
    },
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(page.container.querySelector('[role="alert"]')?.textContent).toContain(
    "Scoped refresh failed",
  );
  expect(column()).toBe("working");
  failRefresh = false;
  page.fixture.emit("plugin.workboard.changed", { epoch: "refresh", revision: 3 });
  await vi.advanceTimersByTimeAsync(0);
  expect(column()).toBe("recovered");
  expect(page.container.textContent).not.toContain("Scoped refresh failed");
});
