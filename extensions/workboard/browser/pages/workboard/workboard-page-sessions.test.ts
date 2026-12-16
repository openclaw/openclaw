import "../../test/dom.setup.ts";
import { expectDefined } from "@openclaw/normalization-core";
import type {
  WorkboardSessionsBoardMoveResult,
  WorkboardSessionsBoardRead,
} from "@openclaw/workboard-contract";
import { createDeferred } from "openclaw/plugin-sdk/concurrency-runtime";
import type { ControlUiHost } from "openclaw/plugin-sdk/control-ui";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { pressVoiceGate } from "../../test/voice-gate.ts";
import { sessionsPage } from "./workboard-page-sessions.test-support.ts";
import { mountPage } from "./workboard-page.test-support.ts";

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
});
afterEach(() => vi.useRealTimers());

function peoplePicker(page: ReturnType<typeof mountPage>) {
  return expectDefined(
    page.container.querySelector<
      HTMLElement & Parameters<ControlUiHost["components"]["mountSelectPicker"]>[1]
    >(".workboard-people-filter [data-test-select-picker]"),
    "people filter",
  );
}

it("hides a tile immediately and restores it if the shared board rejects the change", async () => {
  const page = sessionsPage();
  const request = expectDefined(page.request.getMockImplementation(), "request");
  const pending = createDeferred<never>();
  page.request.mockImplementation((method, params) =>
    method === "workboard.sessionsBoard.update" ? pending.promise : request(method, params),
  );
  await page.connect();
  const toolbar = expectDefined(page.container.querySelector(".workboard-toolbar"), "toolbar");
  const initialToolbarButtons = Array.from(toolbar.querySelectorAll("button"));
  const tile = () => page.container.querySelector('[data-session-key="agent:main:working"]');
  expectDefined(tile()?.querySelector<HTMLButtonElement>("[popovertarget]"), "tile menu").click();
  await vi.advanceTimersByTimeAsync(0);
  expectDefined(
    page.container.querySelector<HTMLButtonElement>(".workboard-card__action-menu-panel button"),
    "hide action",
  ).click();
  await vi.advanceTimersByTimeAsync(0);
  expect(tile()).toBeNull();
  expect(page.request).toHaveBeenCalledWith("workboard.sessionsBoard.update", {
    boardId: "sessions",
    patch: { scopeChanges: { hideSessionKey: "agent:main:working" } },
  });
  expect(Array.from(toolbar.querySelectorAll("button"))).toEqual(initialToolbarButtons);
  pending.reject(new Error("Board update failed"));
  await vi.advanceTimersByTimeAsync(0);
  expect(tile()).not.toBeNull();
  expect(page.container.querySelector('[role="alert"]')?.textContent).toContain(
    "Board update failed",
  );
  page.dispose();
});

it("keeps board column order and snapshot order within each column", async () => {
  const page = sessionsPage();
  const done = expectDefined(page.result.sessions[1], "done session");
  page.result.sessions.unshift({ ...done, key: "agent:writer:reviewed", sessionId: "reviewed-id" });
  await page.connect();

  const columns = [...page.container.querySelectorAll<HTMLElement>("[data-session-column]")];
  expect(columns.map((column) => column.dataset.sessionColumn)).toEqual(["working", "done"]);
  expect(
    columns.map((column) =>
      [...column.querySelectorAll<HTMLElement>("[data-session-key]")].map(
        (tile) => tile.dataset.sessionKey,
      ),
    ),
  ).toEqual([["agent:main:working"], ["agent:writer:reviewed", "agent:writer:done"]]);
  page.dispose();
});

it("keeps unaccepted session results unknown and retains accepted empty results during refresh", async () => {
  const page = sessionsPage();
  const request = expectDefined(page.request.getMockImplementation(), "request");
  let pending = createDeferred<WorkboardSessionsBoardRead>();
  page.request.mockImplementation((method, params) =>
    method === "workboard.sessionsBoard.read" ? pending.promise : request(method, params),
  );
  const counts = () => page.container.querySelectorAll(".workboard-column__count");
  const empty = () => page.container.querySelectorAll(".workboard-sessions__empty");
  await page.connect();
  expect.soft(counts()).toHaveLength(0);
  expect.soft(empty()).toHaveLength(0);
  const workingColumn = page.container.querySelector('[data-session-column="working"]');
  expect.soft(workingColumn?.getAttribute("aria-label")).toBe("Working");
  pending.reject(new Error("Session inventory unavailable"));
  await vi.advanceTimersByTimeAsync(0);
  const alert = page.container.querySelector('[role="alert"]');
  expect(alert?.textContent).toContain("Session inventory unavailable");
  expect.soft(empty()).toHaveLength(0);
  pending = createDeferred<WorkboardSessionsBoardRead>();
  page.fixture.emit("plugin.workboard.changed", { epoch: "readiness", revision: 1 });
  await vi.advanceTimersByTimeAsync(0);
  pending.resolve({ ...page.result, sessions: [] });
  await vi.advanceTimersByTimeAsync(0);
  expect(empty()).toHaveLength(2);
  expect(counts()[0]?.textContent).toBe("0");
  pending = createDeferred<WorkboardSessionsBoardRead>();
  page.fixture.emit("plugin.workboard.changed", { epoch: "readiness", revision: 2 });
  await vi.advanceTimersByTimeAsync(0);
  expect(empty()).toHaveLength(2);
  pending.reject(new Error("Refresh unavailable"));
  await vi.advanceTimersByTimeAsync(0);
  expect(empty()).toHaveLength(2);
  pending = createDeferred<WorkboardSessionsBoardRead>();
  peoplePicker(page).onSelect("me");
  await vi.advanceTimersByTimeAsync(0);
  expect.soft(empty()).toHaveLength(0);
  expect.soft(counts()).toHaveLength(0);
  pending.reject(new Error("People view unavailable"));
  await vi.advanceTimersByTimeAsync(0);
  expect.soft(empty()).toHaveLength(0);
  pending = createDeferred<WorkboardSessionsBoardRead>();
  peoplePicker(page).onSelect("everyone");
  await vi.advanceTimersByTimeAsync(0);
  pending.resolve(page.result);
  await vi.advanceTimersByTimeAsync(0);
  expect(page.container.querySelectorAll(".workboard-session-tile")).toHaveLength(2);
  expect(counts()[0]?.textContent).toBe("1");
  page.dispose();
});

it("renders the people facet, rereads the selected view and restores it only for its viewer, Gateway and board", async () => {
  const page = sessionsPage();
  await page.connect();
  expect(peoplePicker(page).options).toEqual([
    { value: "everyone", label: "Everyone" },
    { value: "me", label: "Involving me" },
    { value: "profile:ada", label: "Ada" },
    { value: "profile:grace", label: "grace" },
  ]);
  expect(page.request).toHaveBeenCalledWith("workboard.sessionsBoard.read", {
    boardId: "sessions",
    view: { includePeople: true },
  });
  peoplePicker(page).onSelect("me");
  await vi.advanceTimersByTimeAsync(0);
  expect(page.request).toHaveBeenLastCalledWith("workboard.sessionsBoard.read", {
    boardId: "sessions",
    view: { includePeople: true, involvingMe: true },
  });
  page.result.sessions.splice(0, 1);
  peoplePicker(page).onSelect("profile:ada");
  await vi.advanceTimersByTimeAsync(0);
  expect(page.request).toHaveBeenLastCalledWith("workboard.sessionsBoard.read", {
    boardId: "sessions",
    view: { includePeople: true, involvingProfileId: "ada" },
  });
  expect(
    page.container.querySelector('[data-session-column="working"]')?.getAttribute("aria-label"),
  ).toBe("Working, 0");
  expect(page.container.querySelectorAll(".workboard-session-tile")).toHaveLength(1);
  page.dispose();

  const restored = sessionsPage();
  await restored.connect();
  expect(peoplePicker(restored).value).toBe("profile:ada");
  expect(restored.request).toHaveBeenCalledWith("workboard.sessionsBoard.read", {
    boardId: "sessions",
    view: { includePeople: true, involvingProfileId: "ada" },
  });
  restored.dispose();
  for (const options of [
    { boardId: "another-board" },
    { gatewayId: "another-gateway" },
    { profileId: "another-viewer" },
  ]) {
    const other = sessionsPage(options);
    await other.connect();
    expect(peoplePicker(other).value).toBe("everyone");
    other.dispose();
  }
  // A reconnect within one mount may belong to another viewer: the scope is reloaded,
  // the stale selection is not carried over, and the previous scope keeps its own choice.
  const reconnecting = sessionsPage();
  await reconnecting.connect();
  expect(peoplePicker(reconnecting).value).toBe("profile:ada");
  reconnecting.fixture.connection.connected = false;
  reconnecting.fixture.notify();
  await vi.advanceTimersByTimeAsync(0);
  const previous = expectDefined(reconnecting.request.getMockImplementation(), "request");
  reconnecting.request.mockImplementation(async (method, params) => {
    if (method === "users.self") {
      return { profile: { id: "colleague" } };
    }
    return previous(method, params);
  });
  await reconnecting.connect();
  expect(peoplePicker(reconnecting).value).toBe("everyone");
  peoplePicker(reconnecting).onSelect("me");
  await vi.advanceTimersByTimeAsync(0);
  reconnecting.dispose();
  const original = sessionsPage();
  await original.connect();
  expect(peoplePicker(original).value).toBe("profile:ada");
  original.dispose();
  const colleague = sessionsPage({ profileId: "colleague" });
  await colleague.connect();
  expect(peoplePicker(colleague).value).toBe("me");
  colleague.dispose();

  const everyone = sessionsPage();
  await everyone.connect();
  peoplePicker(everyone).onSelect("everyone");
  await vi.advanceTimersByTimeAsync(0);
  expect(everyone.request).toHaveBeenLastCalledWith("workboard.sessionsBoard.read", {
    boardId: "sessions",
    view: { includePeople: true },
  });
});

it("restores the destination board's saved people filter when boards change while identity is still loading", async () => {
  localStorage.setItem(
    `openclaw.workboard.sessions.people:${JSON.stringify(["gateway-one", "viewer", "sessions-b"])}`,
    "me",
  );
  const page = sessionsPage();
  const boardB = { ...page.board, id: "sessions-b", name: "Sessions B" };
  const previous = expectDefined(page.request.getMockImplementation(), "request");
  const { promise: identityGate, resolve: releaseIdentity } = createDeferred();
  page.request.mockImplementation(async (method, params) => {
    if (method === "gateway.identity.get" || method === "users.self") {
      await identityGate;
    }
    if (method === "workboard.cards.list") {
      return {
        cards: [],
        boards: [page.board, boardB].map((board) =>
          Object.assign({ total: 0, active: 0, archived: 0, byStatus: {} }, board),
        ),
      };
    }
    if (method === "workboard.sessionsBoard.read") {
      const boardId = (params as { boardId: string }).boardId;
      return {
        ...structuredClone(page.result),
        board: boardId === "sessions-b" ? boardB : page.board,
      };
    }
    return previous(method, params);
  });
  await page.connect();
  page.navigate("sessions-b");
  await vi.advanceTimersByTimeAsync(0);
  releaseIdentity();
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(0);
  expect(peoplePicker(page).value).toBe("me");
  expect(page.request).toHaveBeenLastCalledWith("workboard.sessionsBoard.read", {
    boardId: "sessions-b",
    view: { includePeople: true, involvingMe: true },
  });
  page.dispose();
});

it.each(["people", "cards"] as const)(
  "discards a stale sessions read after switching %s",
  async (destination) => {
    const page = sessionsPage();
    const pending = createDeferred<WorkboardSessionsBoardRead>();
    const request = expectDefined(page.request.getMockImplementation(), "request");
    const unavailable =
      destination === "people"
        ? vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
            throw new Error("Storage unavailable");
          })
        : undefined;
    page.request.mockImplementation((method, params) =>
      method === "workboard.sessionsBoard.read" &&
      (destination === "cards" ||
        (params as { view?: { involvingMe?: boolean } }).view?.involvingMe)
        ? pending.promise
        : request(method, params),
    );
    await page.connect();
    unavailable?.mockRestore();
    const blockedWrite =
      destination === "people"
        ? vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
            throw new Error("Storage unavailable");
          })
        : undefined;
    if (destination === "people") {
      peoplePicker(page).onSelect("me");
      await vi.advanceTimersByTimeAsync(0);
      peoplePicker(page).onSelect("profile:ada");
    } else {
      page.navigate("default");
    }
    await vi.advanceTimersByTimeAsync(0);
    pending.resolve(destination === "people" ? { ...page.result, sessions: [] } : page.result);
    await vi.advanceTimersByTimeAsync(0);
    if (destination === "people") {
      expect(peoplePicker(page).value).toBe("profile:ada");
      expect(page.container.querySelectorAll(".workboard-session-tile")).toHaveLength(2);
    } else {
      expect(page.container.querySelector(".workboard-sessions")).toBeNull();
      expect(page.container.textContent).not.toContain("Fix retries");
      expect(page.container.querySelector(".workboard-create")).not.toBeNull();
    }
    blockedWrite?.mockRestore();
  },
);

function button(page: ReturnType<typeof mountPage>, label: string) {
  return expectDefined(
    [...page.container.querySelectorAll<HTMLButtonElement>("button")].find(
      (entry) => (entry.getAttribute("aria-label") ?? entry.textContent?.trim()) === label,
    ),
    label,
  );
}

it("recovers empty-board facts through one plugin refresh of the selected people view", async () => {
  const page = sessionsPage();
  const sessions = page.result.sessions.splice(0);
  await page.connect();
  const statuses = () =>
    [...page.container.querySelectorAll('[role="status"]')].map((entry) =>
      entry.textContent?.trim(),
    );
  expect(statuses()).toContain(page.result.warning);
  expect(page.container.querySelectorAll(".workboard-session-tile")).toHaveLength(0);

  peoplePicker(page).onSelect("me");
  await vi.advanceTimersByTimeAsync(0);
  page.request.mockClear();
  page.result.sessions.push(...sessions);
  page.result.sessions[0]!.observerDigest!.headline = "New canonical headline";
  delete page.result.warning;
  page.fixture.emit("session.observer", { sessionKey: "agent:main:working", revision: 1 });
  page.fixture.emit("plugin.workboard.changed", { epoch: "facts", revision: 1 });
  await vi.advanceTimersByTimeAsync(0);
  expect(page.container.querySelectorAll(".workboard-session-tile")).toHaveLength(2);
  expect(statuses()).toEqual([]);
  expect(page.reads()).toBe(1);
  expect(page.container.textContent).toContain("New canonical headline");
  await vi.advanceTimersByTimeAsync(1000);
  expect(page.reads()).toBe(1);
  expect(page.request).toHaveBeenLastCalledWith("workboard.sessionsBoard.read", {
    boardId: "sessions",
    view: { includePeople: true, involvingMe: true },
  });
});

it("skips unchanged board events, preserves tiles on conditional reads and rereads after reconnect", async () => {
  const page = sessionsPage();
  const revision = { epoch: "sessions", revision: 1, boardId: "sessions", scope: "everyone" };
  Object.assign(page.result, { revision });
  await page.connect();
  const tile = expectDefined(
    page.container.querySelector('[data-session-key="agent:main:working"]'),
    "session tile",
  );
  const title = expectDefined(tile.querySelector<HTMLButtonElement>("button"), "session title");
  title.focus();
  const request = expectDefined(page.request.getMockImplementation(), "request");
  page.request.mockImplementation(async (method, params) =>
    method === "workboard.sessionsBoard.read" &&
    (params as { sinceRevision?: unknown }).sinceRevision
      ? { unchanged: true, revision }
      : request(method, params),
  );
  page.request.mockClear();
  page.fixture.emit("plugin.workboard.changed", {
    epoch: "sessions",
    revision: 2,
    cardsRevision: 2,
    sessionsRevision: 1,
  });
  page.fixture.emit("sessions.changed", { reason: "category", sessionKey: "agent:main:working" });
  await vi.advanceTimersByTimeAsync(5_000);
  expect(page.reads()).toBe(0);
  page.fixture.emit("plugin.workboard.changed", { epoch: "sessions", revision: 3 });
  await vi.advanceTimersByTimeAsync(0);
  expect(page.request).toHaveBeenLastCalledWith("workboard.sessionsBoard.read", {
    boardId: "sessions",
    view: { includePeople: true },
    sinceRevision: revision,
  });
  expect(page.container.querySelectorAll(".workboard-session-tile")).toHaveLength(2);
  expect(page.container.querySelector('[data-session-key="agent:main:working"]')).toBe(tile);
  expect(document.activeElement).toBe(title);
  expect(page.container.textContent).toContain("Checking reconnects");

  page.fixture.connection.connected = false;
  page.fixture.notify();
  await page.connect();
  expect(page.request).toHaveBeenLastCalledWith("workboard.sessionsBoard.read", {
    boardId: "sessions",
    view: { includePeople: true },
  });
  peoplePicker(page).onSelect("me");
  await vi.advanceTimersByTimeAsync(0);
  expect(page.request).toHaveBeenLastCalledWith("workboard.sessionsBoard.read", {
    boardId: "sessions",
    view: { includePeople: true, involvingMe: true },
  });
});

it("fences an older conditional read when a session moves", async () => {
  const page = sessionsPage();
  const revision = { epoch: "sessions", revision: 1, boardId: "sessions", scope: "everyone" };
  Object.assign(page.result, { revision });
  await page.connect();
  const pending = createDeferred<unknown>();
  const request = expectDefined(page.request.getMockImplementation(), "request");
  page.request.mockImplementation(async (method, params) => {
    if (
      method === "workboard.sessionsBoard.read" &&
      (params as { sinceRevision?: unknown }).sinceRevision
    ) {
      return pending.promise;
    }
    if (method === "workboard.sessionsBoard.move") {
      page.result.sessions[0]!.columnId = "done";
    }
    return request(method, params);
  });
  page.fixture.emit("plugin.workboard.changed", {
    epoch: "sessions",
    revision: 2,
    sessionsRevision: 2,
  });
  await vi.advanceTimersByTimeAsync(0);
  const tile = expectDefined(page.container.querySelector("[data-session-key]"), "session tile");
  tile.dispatchEvent(new Event("dragstart", { bubbles: true }));
  await vi.advanceTimersByTimeAsync(0);
  expectDefined(
    page.container.querySelector('[data-session-column="done"]'),
    "destination",
  ).dispatchEvent(new Event("drop", { bubbles: true, cancelable: true }));
  await vi.advanceTimersByTimeAsync(0);
  expect(
    page.container.querySelector('[data-session-column="done"]')?.getAttribute("aria-label"),
  ).toBe("Done, 2");
  pending.resolve({ unchanged: true, revision });
  await vi.advanceTimersByTimeAsync(0);
  expect(
    page.container.querySelector('[data-session-column="done"]')?.getAttribute("aria-label"),
  ).toBe("Done, 2");
  expect(page.request).toHaveBeenCalledWith("workboard.sessionsBoard.read", {
    boardId: "sessions",
    view: { includePeople: true },
  });
});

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

it("pins a dragged session and rereads the selected people view", async () => {
  const page = sessionsPage();
  await page.connect();
  peoplePicker(page).onSelect("me");
  await vi.advanceTimersByTimeAsync(0);
  const tile = expectDefined(page.container.querySelector("[data-session-key]"), "session tile");
  tile.dispatchEvent(new Event("dragstart", { bubbles: true }));
  await vi.advanceTimersByTimeAsync(0);
  expectDefined(
    page.container.querySelector('[data-session-column="done"]'),
    "destination",
  ).dispatchEvent(new Event("drop", { bubbles: true, cancelable: true }));
  await vi.advanceTimersByTimeAsync(0);
  expect(page.request).toHaveBeenCalledWith("workboard.sessionsBoard.move", {
    boardId: "sessions",
    sessionKey: "agent:main:working",
    columnId: "done",
  });
  expect(page.request).toHaveBeenLastCalledWith("workboard.sessionsBoard.read", {
    boardId: "sessions",
    view: { includePeople: true, involvingMe: true },
  });
  expect(page.request.mock.calls.some(([method]) => method === "workboard.cards.move")).toBe(false);
});

it("links up to four pull requests by state without opening or dragging the session", async () => {
  const page = sessionsPage();
  page.result.sessions[0]!.pullRequests = [
    { number: 10, state: "closed" },
    { number: 11, state: "merged" },
    { number: 12, state: "draft" },
    {
      number: 13,
      state: "open",
      url: "https://github.com/example/project/pull/13",
      title: "Fix session retries",
    },
    { number: 14, state: "closed" },
    { number: 15, state: "closed" },
  ];
  await page.connect();
  const tile = expectDefined(
    page.container.querySelector<HTMLElement>('[data-session-key="agent:main:working"]'),
    "session tile",
  );
  const pullRequests = [...tile.querySelectorAll<HTMLElement>(".workboard-session-pr")];
  expect(pullRequests.map((entry) => entry.textContent?.trim())).toEqual([
    "#13 · Open",
    "#12 · Draft",
    "#11 · Merged",
    "#10 · Closed",
  ]);
  expect(tile.querySelector(".workboard-session-tile__prs")?.textContent).toContain("+2");
  const link = expectDefined(tile.querySelector<HTMLAnchorElement>("a"), "pull-request link");
  expect(link.href).toBe("https://github.com/example/project/pull/13");
  expect(link.target).toBe("_blank");
  expect(link.rel).toBe("noreferrer");
  expect(link.getAttribute("aria-description")).toBe("Fix session retries");
  expect(tile.hasAttribute("title")).toBe(false);
  expect(tile.querySelector("[title]")).toBeNull();
  expect(link.closest("button")).toBeNull();
  expect(pullRequests.slice(1).every((entry) => entry.tagName === "SPAN")).toBe(true);

  const icon = expectDefined(link.querySelector("svg"), "pull-request state icon");
  const click = new MouseEvent("click", { bubbles: true, cancelable: true });
  icon.dispatchEvent(click);
  expect(click.defaultPrevented).toBe(false);
  expect(page.fixture.host.sessions.open).not.toHaveBeenCalled();
  link.dispatchEvent(new Event("dragstart", { bubbles: true, cancelable: true }));
  expectDefined(
    page.container.querySelector('[data-session-column="done"]'),
    "destination",
  ).dispatchEvent(new Event("drop", { bubbles: true, cancelable: true }));
  await vi.advanceTimersByTimeAsync(0);
  expect(
    page.request.mock.calls.some(([method]) => method === "workboard.sessionsBoard.move"),
  ).toBe(false);
  expectDefined(tile.querySelector<HTMLButtonElement>("button"), "session title").click();
  expect(page.fixture.host.sessions.open).toHaveBeenCalledExactlyOnceWith({
    sessionKey: "agent:main:working",
    agentId: "main",
  });
});

it.each(
  (["cards", "sessions"] as const).flatMap((kind) =>
    (["current", "another board", "hidden"] as const).map((destination) => ({ kind, destination })),
  ),
)(
  "registers and pins a created $kind board while preserving $destination navigation",
  async ({ kind, destination }) => {
    const page = sessionsPage();
    await page.connect();
    const savedBoard = {
      id: `created-${kind}`,
      name: "My board",
      kind,
      createdAt: 1,
      updatedAt: 1,
    };
    const refreshed = createDeferred<unknown>();
    const request = expectDefined(page.request.getMockImplementation(), "request");
    let created = false;
    page.request.mockImplementation(async (method, params) => {
      if (method === "workboard.boards.upsert") {
        created = true;
        return { board: savedBoard };
      }
      if (method === "workboard.cards.list" && created) {
        return refreshed.promise;
      }
      return request(method, params);
    });
    button(page, "New board").click();
    await vi.advanceTimersByTimeAsync(0);
    const form = expectDefined(
      page.container.querySelector<HTMLFormElement>(".workboard-board-draft"),
      "new board",
    );
    expect(form.querySelector<HTMLInputElement>('input[value="cards"]')?.checked).toBe(true);
    const name = expectDefined(
      form.querySelector<HTMLInputElement>(".workboard-board-draft__name input"),
      "board name",
    );
    name.value = "My board";
    name.dispatchEvent(new Event("input", { bubbles: true }));
    expectDefined(
      form.querySelector<HTMLInputElement>(`input[value="${kind}"]`),
      "board kind",
    ).click();
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await vi.advanceTimersByTimeAsync(0);
    expect(page.request).toHaveBeenCalledWith("workboard.boards.upsert", {
      id: expect.stringMatching(/^board-/),
      name: "My board",
      ...(kind === "sessions" ? { kind } : {}),
    });
    expect(
      page.request.mock.calls.some(([method]) => method === "workboard.sessionsBoard.update"),
    ).toBe(false);
    expect(page.registerBoardNavigation).toHaveBeenCalledExactlyOnceWith(savedBoard);
    expect(page.fixture.host.ui.pinNavigation).toHaveBeenCalledExactlyOnceWith(
      `board-created-${kind}`,
    );
    expect(page.registerBoardNavigation.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(page.fixture.host.ui.pinNavigation).mock.invocationCallOrder[0]!,
    );
    expect(page.fixture.host.navigation.openPage).not.toHaveBeenCalled();
    if (destination === "another board") {
      page.navigate("another-board");
    }
    if (destination === "hidden") {
      page.present(false);
    }
    await vi.advanceTimersByTimeAsync(0);
    refreshed.resolve({ cards: [], boards: [page.board] });
    await vi.advanceTimersByTimeAsync(0);
    if (destination === "current") {
      expect(page.fixture.host.navigation.openPage).toHaveBeenCalledWith(
        { id: "workboard", path: [savedBoard.id] },
        { replace: true, preserveSearch: true },
      );
    } else {
      expect(page.fixture.host.navigation.openPage).not.toHaveBeenCalled();
    }
  },
);

it("keeps a picked session's board title when its roster row has no name", async () => {
  const page = sessionsPage();
  const [working, done] = page.result.sessions;
  page.board.sessions.scope = { includeSessionKeys: [working!.key, done!.key] };
  Object.assign(page.fixture.host.sessions, {
    rows: [
      { key: working!.key, displayName: "Review retries", kind: "direct", updatedAt: 1 },
      { key: done!.key, kind: "direct", updatedAt: 1 },
    ],
  });
  await page.connect();
  button(page, "Edit board").click();
  await vi.advanceTimersByTimeAsync(0);
  const chips = page.container.querySelectorAll(".workboard-sessions-scope__chip > span");
  expect(Array.from(chips, (chip) => chip.textContent)).toEqual([
    "Review retries",
    "Write release guide",
  ]);
  page.dispose();
});

it("does not overwrite concurrent column edits when only renaming a sessions board", async () => {
  const page = sessionsPage();
  await page.connect();
  button(page, "Edit board").click();
  await vi.advanceTimersByTimeAsync(0);
  const form = expectDefined(
    page.container.querySelector<HTMLFormElement>(".workboard-board-draft"),
    "board editor",
  );
  expectDefined(page.board.sessions.columns[0], "working column").label = "Newer column label";
  const name = expectDefined(
    form.querySelector<HTMLInputElement>(".workboard-board-draft__name input"),
    "board name",
  );
  name.value = "Renamed board";
  name.dispatchEvent(new Event("input", { bubbles: true }));
  form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  await vi.advanceTimersByTimeAsync(0);

  expect(page.request).toHaveBeenCalledWith("workboard.boards.upsert", {
    id: "sessions",
    name: "Renamed board",
  });
  expect(
    page.request.mock.calls.some(([method]) => method === "workboard.sessionsBoard.update"),
  ).toBe(false);
  expect(page.container.textContent).toContain("Newer column label");
});

it("saves a fallback-only edit without changing other session column fields", async () => {
  const page = sessionsPage();
  await page.connect();
  button(page, "Edit board").click();
  await vi.advanceTimersByTimeAsync(0);
  const form = expectDefined(
    page.container.querySelector<HTMLFormElement>(".workboard-board-draft"),
    "board editor",
  );
  const fallback = expectDefined(
    form.querySelector<HTMLSelectElement>(".workboard-board-draft__section select"),
    "unmatched sessions",
  );
  fallback.value = "working";
  fallback.dispatchEvent(new Event("change", { bubbles: true }));
  form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  await vi.advanceTimersByTimeAsync(0);

  expect(page.request).toHaveBeenCalledWith("workboard.sessionsBoard.update", {
    boardId: "sessions",
    patch: {
      columns: [
        { ...page.board.sessions.columns[0], fallback: true },
        { ...page.board.sessions.columns[1], fallback: false },
      ],
    },
  });
});

it("validates session columns inline and preserves their ids and rules when labels change", async () => {
  const page = sessionsPage();
  expectDefined(page.board.sessions.columns[0], "working column").match = [
    { run: ["active"] },
    { health: ["on-track"] },
  ];
  await page.connect();
  button(page, "Edit board").click();
  await vi.advanceTimersByTimeAsync(0);
  const form = expectDefined(
    page.container.querySelector<HTMLFormElement>(".workboard-board-draft"),
    "board editor",
  );
  expectDefined(
    form.querySelector<HTMLButtonElement>('[data-column-id="working"]'),
    "working row",
  ).click();
  await vi.advanceTimersByTimeAsync(0);
  const label = () =>
    expectDefined(
      form.querySelector<HTMLInputElement>(".workboard-sessions-editor input.settings-input"),
      "column label",
    );
  const backAndSave = async () => {
    button(page, "Back").click();
    await vi.advanceTimersByTimeAsync(0);
    button(page, "Save").click();
    await vi.advanceTimersByTimeAsync(0);
  };
  label().value = "";
  label().dispatchEvent(new Event("input", { bubbles: true }));
  await backAndSave();
  expect(form.querySelector('[role="alert"]')?.textContent).toContain("label");
  expect(page.request.mock.calls.some(([method]) => method === "workboard.boards.upsert")).toBe(
    false,
  );
  label().value = "Building";
  label().dispatchEvent(new Event("input", { bubbles: true }));
  await backAndSave();
  expect(page.request).toHaveBeenCalledWith("workboard.sessionsBoard.update", {
    boardId: "sessions",
    patch: {
      columns: [
        { ...page.board.sessions.columns[0], label: "Building" },
        page.board.sessions.columns[1],
      ],
    },
  });
});

it.each([
  {
    scenario: "create returns no key",
    previousSessionKey: undefined,
    createAttempts: 1,
    message: "Couldn’t confirm that a session was created for this board.",
  },
  {
    scenario: "the agent for an old board link can’t be identified",
    previousSessionKey: "agent:unlisted:legacy-board-conversation",
    createAttempts: 0,
    message: "The board session didn’t open because OpenClaw couldn’t identify which agent to use.",
  },
])("reports when $scenario without saving a link or opening the dock", async (testCase) => {
  const page = sessionsPage();
  page.board.sessions.agentSessionKey = testCase.previousSessionKey;
  const openSession = vi.fn();
  const { host } = page.fixture;
  Object.assign(host, { dock: { openSession, close: vi.fn(), openSessionKey: null } });
  const request = expectDefined(page.request.getMockImplementation(), "request");
  page.request.mockImplementation(async (method, params) =>
    method === "sessions.describe" ? { session: null } : request(method, params),
  );
  await page.connect();
  button(page, "Board agent").click();
  await vi.advanceTimersByTimeAsync(0);

  expect(host.sessions.create).toHaveBeenCalledTimes(testCase.createAttempts);
  expect(
    page.request.mock.calls.filter(([method]) => method === "workboard.sessionsBoard.update"),
  ).toHaveLength(0);
  expect(openSession).not.toHaveBeenCalled();
  expect(page.container.querySelector('[role="alert"]')?.textContent).toBe(testCase.message);
});

it.each([undefined, "agent:main:legacy-board-conversation"])(
  "creates one dock conversation for %s and reuses it after a failed save",
  async (previousSessionKey) => {
    const page = sessionsPage();
    page.board.sessions.agentSessionKey = previousSessionKey;
    const openSession = vi.fn();
    Object.assign(page.fixture.host, {
      dock: { openSession, close: vi.fn(), openSessionKey: null },
    });
    vi.mocked(page.fixture.host.sessions.create).mockResolvedValue("agent:main:board-conversation");
    const request = expectDefined(page.request.getMockImplementation(), "request");
    let rejectSave = true;
    page.request.mockImplementation(async (method, params) => {
      if (method === "sessions.describe") {
        return { session: { key: previousSessionKey, agentId: "main", isDock: false } };
      }
      if (method === "workboard.sessionsBoard.update") {
        if (rejectSave) {
          throw new Error("Save unavailable");
        }
        page.board.sessions.agentSessionKey = "agent:main:board-conversation";
        return { board: page.board };
      }
      return request(method, params);
    });
    await page.connect();
    peoplePicker(page).onSelect("me");
    await vi.advanceTimersByTimeAsync(0);
    button(page, "Board agent").click();
    await vi.advanceTimersByTimeAsync(0);
    expect(page.container.textContent).toContain("Save unavailable");
    expect(openSession).not.toHaveBeenCalled();
    expect(page.board.sessions.agentSessionKey).toBe(previousSessionKey);
    rejectSave = false;
    button(page, "Board agent").click();
    await vi.advanceTimersByTimeAsync(0);
    expect(page.fixture.host.sessions.create).toHaveBeenCalledExactlyOnceWith({
      agentId: "main",
      displayName: "Sessions board · Team sessions",
      surface: "plugin-dock",
    });
    if (previousSessionKey) {
      expect(page.request).toHaveBeenCalledWith("sessions.describe", { key: previousSessionKey });
    }
    expect(page.fixture.host.sessions.patch).not.toHaveBeenCalled();
    expect(page.request).toHaveBeenCalledWith("workboard.sessionsBoard.update", {
      boardId: "sessions",
      patch: { agentSessionKey: "agent:main:board-conversation" },
    });
    expect(openSession).toHaveBeenCalledExactlyOnceWith({
      sessionKey: "agent:main:board-conversation",
      agentId: "main",
      label: "Sessions board · Team sessions",
      context: { page: "workboard", detail: { boardId: "sessions" } },
    });
  },
);

it("reopens the saved dock conversation by exact read when it is absent from the session roster", async () => {
  const page = sessionsPage();
  const sessionKey = "agent:writer:board-conversation";
  page.board.sessions.agentSessionKey = sessionKey;
  const openSession = vi.fn();
  Object.assign(page.fixture.host, { dock: { openSession, close: vi.fn(), openSessionKey: null } });
  const request = expectDefined(page.request.getMockImplementation(), "request");
  page.request.mockImplementation(async (method, params) =>
    method === "sessions.describe"
      ? { session: { key: sessionKey, agentId: "writer", isDock: true } }
      : request(method, params),
  );
  await page.connect();
  expect(page.fixture.host.sessions.rows).toEqual([]);
  button(page, "Board agent").click();
  await vi.advanceTimersByTimeAsync(0);
  expect(page.request).toHaveBeenCalledWith("sessions.describe", { key: sessionKey });
  expect(page.fixture.host.sessions.create).not.toHaveBeenCalled();
  expect(
    page.request.mock.calls.some(([method]) => method === "workboard.sessionsBoard.update"),
  ).toBe(false);
  expect(openSession).toHaveBeenCalledExactlyOnceWith({
    sessionKey,
    agentId: "writer",
    label: "Sessions board · Team sessions",
    context: { page: "workboard", detail: { boardId: "sessions" } },
  });
});

it.each(["resolved", "rejected"] as const)(
  "allows dismissing the board editor after a disconnected save is %s",
  async (outcome) => {
    const page = sessionsPage();
    await page.connect();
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
    name.value = "Pending rename";
    name.dispatchEvent(new Event("input", { bubbles: true }));
    const fallback = expectDefined(
      form.querySelector<HTMLSelectElement>(".workboard-board-draft__section select"),
      "unmatched sessions",
    );
    fallback.value = "working";
    fallback.dispatchEvent(new Event("change", { bubbles: true }));
    const pending = createDeferred<unknown>();
    const request = expectDefined(page.request.getMockImplementation(), "request");
    page.request.mockImplementation((method, params) =>
      method === "workboard.boards.upsert" ? pending.promise : request(method, params),
    );
    const listsBeforeSave = page.request.mock.calls.filter(
      ([method]) => method === "workboard.cards.list",
    ).length;
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await vi.advanceTimersByTimeAsync(0);
    expect(page.request).toHaveBeenCalledWith("workboard.boards.upsert", {
      id: "sessions",
      name: "Pending rename",
    });
    expect(button(page, "Close").disabled).toBe(true);
    expect(button(page, "Cancel").disabled).toBe(true);
    page.fixture.connection.connected = false;
    page.fixture.notify();
    await vi.advanceTimersByTimeAsync(0);
    if (outcome === "resolved") {
      pending.resolve({ board: { ...page.board, name: "Pending rename" } });
    } else {
      pending.reject(new Error("Save unavailable"));
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(page.container.querySelector(".workboard-board-draft")).toBe(form);
    expect(button(page, "Close").disabled).toBe(false);
    expect(button(page, "Cancel").disabled).toBe(false);
    expect(
      page.request.mock.calls.filter(([method]) => method === "workboard.cards.list"),
    ).toHaveLength(listsBeforeSave);
    expect(
      page.request.mock.calls.some(([method]) => method === "workboard.sessionsBoard.update"),
    ).toBe(false);
    expect(page.fixture.host.navigation.openPage).not.toHaveBeenCalled();
    button(page, outcome === "resolved" ? "Close" : "Cancel").click();
    await vi.advanceTimersByTimeAsync(0);
    expect(page.container.querySelector(".workboard-board-draft")).toBeNull();
  },
);

it("sends a voice turn to the saved Board agent conversation with the Sessions board binding", async () => {
  const page = sessionsPage();
  const sessionKey = "agent:writer:board-conversation";
  page.board.sessions.agentSessionKey = sessionKey;
  const openSession = vi.fn();
  Object.assign(page.fixture.host, { dock: { openSession, close: vi.fn(), openSessionKey: null } });
  const request = expectDefined(page.request.getMockImplementation(), "request");
  page.request.mockImplementation(async (method, params) =>
    method === "sessions.describe"
      ? { session: { key: sessionKey, agentId: "writer", isDock: true } }
      : request(method, params),
  );
  await page.connect();
  const microphone = expectDefined(
    page.container.querySelector<
      HTMLElement & { props: Parameters<ControlUiHost["components"]["mountDictationControl"]>[1] }
    >(".workboard-page-title [data-test-dictation]"),
    "voice microphone",
  );

  microphone.props.onStart?.();
  microphone.props.onTranscript("pin the retries session to done");
  await pressVoiceGate("Send");

  const context = { page: "workboard", detail: { boardId: "sessions", boardKind: "sessions" } };
  expect(page.request).toHaveBeenCalledWith("chat.send", {
    sessionKey,
    message: "pin the retries session to done",
    idempotencyKey: expect.any(String),
    workContext: context,
  });
  expect(page.fixture.host.sessions.create).not.toHaveBeenCalled();
  expect(openSession).toHaveBeenCalledExactlyOnceWith({
    sessionKey,
    agentId: "writer",
    label: "Sessions board · Team sessions",
    context,
  });
});

function voiceMicrophone(page: ReturnType<typeof mountPage>) {
  return expectDefined(
    page.container.querySelector<
      HTMLElement & { props: Parameters<ControlUiHost["components"]["mountDictationControl"]>[1] }
    >(".workboard-page-title [data-test-dictation]"),
    "voice microphone",
  );
}

function voiceError(page: ReturnType<typeof mountPage>) {
  return page.container.querySelector(".workboard-voice__error")?.textContent;
}

it("refuses a voice turn when another Sessions board replaced the one dictation started on", async () => {
  const page = sessionsPage({ boardId: "board-a" });
  const other = { ...page.board, id: "board-b", name: "Other sessions" };
  page.board.sessions.agentSessionKey = "agent:writer:board-a";
  other.sessions = { ...other.sessions, agentSessionKey: "agent:writer:board-b" };
  const openSession = vi.fn();
  Object.assign(page.fixture.host, { dock: { openSession, close: vi.fn(), openSessionKey: null } });
  const request = expectDefined(page.request.getMockImplementation(), "request");
  page.request.mockImplementation(async (method, params) => {
    if (method === "workboard.cards.list") {
      return {
        cards: [],
        boards: [
          { ...page.board, total: 0, active: 0, archived: 0, byStatus: {} },
          { ...other, total: 0, active: 0, archived: 0, byStatus: {} },
        ],
      };
    }
    if (method === "workboard.sessionsBoard.read") {
      const board = (params as { boardId: string }).boardId === "board-b" ? other : page.board;
      return { ...structuredClone(page.result), board };
    }
    if (method === "sessions.describe") {
      const key = (params as { key: string }).key;
      return { session: { key, agentId: "writer", isDock: true } };
    }
    return request(method, params);
  });
  await page.connect();
  const microphone = voiceMicrophone(page);

  microphone.props.onStart?.();
  page.navigate("board-b");
  await vi.advanceTimersByTimeAsync(0);
  expect(page.request).toHaveBeenCalledWith(
    "workboard.sessionsBoard.read",
    expect.objectContaining({ boardId: "board-b" }),
  );
  microphone.props.onTranscript("pin the retries session to done");
  await pressVoiceGate("Send");

  expect(voiceError(page)).toBe("The board changed while you were speaking. Nothing was sent.");
  expect(page.request.mock.calls.some(([method]) => method === "chat.send")).toBe(false);
  expect(page.request.mock.calls.some(([method]) => method === "sessions.describe")).toBe(false);
  expect(page.fixture.host.sessions.create).not.toHaveBeenCalled();
  expect(openSession).not.toHaveBeenCalled();
  expect(page.container.querySelector('.workboard-sessions__warning[role="alert"]')).toBeNull();
});

it("reports Board agent failures and a busy board next to the microphone", async () => {
  const page = sessionsPage();
  const openSession = vi.fn();
  Object.assign(page.fixture.host, { dock: { openSession, close: vi.fn(), openSessionKey: null } });
  vi.mocked(page.fixture.host.sessions.create).mockResolvedValue(null);
  await page.connect();
  const microphone = voiceMicrophone(page);

  microphone.props.onStart?.();
  microphone.props.onTranscript("pin the retries session to done");
  await pressVoiceGate("Send");
  expect(voiceError(page)).toBe("Couldn’t open a session for this board.");
  expect(page.request.mock.calls.some(([method]) => method === "chat.send")).toBe(false);
  // The failure belongs to the speaker's microphone, not the board's banner.
  expect(page.container.querySelector('.workboard-sessions__warning[role="alert"]')).toBeNull();
  await pressVoiceGate("Discard");

  const create = createDeferred<string | null>();
  vi.mocked(page.fixture.host.sessions.create).mockReturnValue(create.promise);
  button(page, "Board agent").click();
  await vi.advanceTimersByTimeAsync(0);
  microphone.props.onStart?.();
  microphone.props.onTranscript("pin the retries session to done");
  await pressVoiceGate("Send");
  expect(voiceError(page)).toBe("The board is saving another change. Try again when it finishes.");
  expect(page.request.mock.calls.some(([method]) => method === "chat.send")).toBe(false);
  create.resolve(null);
  await vi.advanceTimersByTimeAsync(0);
  expect(openSession).not.toHaveBeenCalled();
});
