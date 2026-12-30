import type { ControlUiHost } from "openclaw/plugin-sdk/control-ui";
import { expect, it, onTestFinished } from "vitest";
import type { WorkboardUiState } from "../../lib/workboard/types.ts";
import { cardReadingPosition, settleWorkboardBookmark } from "./view-card-reading.ts";

function recoveryStorage() {
  const saved = new Map<string, string>();
  let connected = true;
  let generation = 1;
  const getStorage = (): ControlUiHost["recoveryStorage"] => {
    if (!connected) {
      return null;
    }
    const issued = generation;
    const assertCurrent = () => {
      if (!connected || generation !== issued) {
        throw new Error("The plugin recovery account has changed. Reopen this view.");
      }
    };
    return {
      version: 1,
      assertCurrent,
      getItem: (key) => {
        assertCurrent();
        return saved.get(key) ?? null;
      },
      setItem: (key, value) => {
        assertCurrent();
        saved.set(key, value);
      },
      removeItem: (key) => {
        assertCurrent();
        saved.delete(key);
      },
    };
  };
  const body = document.createElement("div");
  document.body.append(body);
  Object.defineProperty(body, "clientHeight", { value: 400 });
  onTestFinished(() => body.remove());
  return {
    saved,
    getStorage,
    body,
    disconnect() {
      connected = false;
      generation += 1;
    },
    connect() {
      connected = true;
    },
    reconnect() {
      generation += 1;
    },
    tab: () => JSON.parse(saved.get("card-reading-position") ?? "{}").tab,
    open: (owner: object) =>
      cardReadingPosition(
        getStorage,
        "card-1",
        { detailTab: "overview" } as WorkboardUiState,
        owner,
      ),
  };
}

it("saves a tab changed while offline when the connection returns, then clears it on close", () => {
  const storage = recoveryStorage();
  const workboard = {};
  const reading = storage.open(workboard);

  reading.update(storage.body, undefined, "overview", "todo");
  expect(storage.tab()).toBe("overview");

  storage.disconnect();
  reading.update(storage.body, undefined, "activity", "todo");
  expect(storage.tab()).toBe("overview");

  storage.connect();
  settleWorkboardBookmark(workboard, storage.getStorage());
  expect(storage.tab()).toBe("activity");

  storage.reconnect();
  reading.clear();
  expect(storage.saved.has("card-reading-position")).toBe(false);
});

it("saves the last tab chosen offline, including a return to the saved one", () => {
  const storage = recoveryStorage();
  const workboard = {};
  const reading = storage.open(workboard);
  reading.update(storage.body, undefined, "overview", "todo");
  storage.disconnect();
  reading.update(storage.body, undefined, "activity", "todo");
  reading.update(storage.body, undefined, "overview", "todo");
  storage.connect();
  settleWorkboardBookmark(workboard, storage.getStorage());
  expect(storage.tab()).toBe("overview");

  storage.disconnect();
  reading.update(storage.body, undefined, "activity", "todo");
  storage.connect();
  settleWorkboardBookmark(workboard, storage.getStorage());
  expect(storage.tab()).toBe("activity");
  reading.update(storage.body, undefined, "overview", "todo");
  expect(storage.tab()).toBe("overview");
});

it("keeps the saved tab when a card opened offline is only painted, then saves a real change", () => {
  const storage = recoveryStorage();
  const workboard = {};
  storage.open(workboard).update(storage.body, undefined, "activity", "todo");
  expect(storage.tab()).toBe("activity");

  storage.disconnect();
  const offline = storage.open(workboard);
  offline.update(storage.body, undefined, "overview", "todo");
  storage.connect();
  settleWorkboardBookmark(workboard, storage.getStorage());
  offline.update(storage.body, undefined, "overview", "todo");
  expect(storage.tab()).toBe("activity");

  offline.update(storage.body, undefined, "details", "todo");
  expect(storage.tab()).toBe("details");
});

it("ignores layout shifts of the board while a card opened offline is untouched", () => {
  const storage = recoveryStorage();
  const workboard = {};
  storage.open(workboard).update(storage.body, undefined, "activity", "todo");
  const board = document.body.appendChild(document.createElement("div"));
  board.className = "workboard-board";
  const column = board.appendChild(document.createElement("div"));
  column.className = "workboard-column__cards";
  const row = column.appendChild(document.createElement("div"));
  onTestFinished(() => board.remove());

  storage.disconnect();
  const offline = storage.open(workboard);
  offline.update(storage.body, row, "overview", "todo");
  board.scrollLeft = 40;
  offline.update(storage.body, row, "overview", "todo");
  storage.connect();
  settleWorkboardBookmark(workboard, storage.getStorage());
  column.scrollTop = 25;
  offline.update(storage.body, row, "overview", "todo");
  expect(storage.tab()).toBe("activity");

  storage.body.scrollTop = 120;
  offline.update(storage.body, row, "overview", "todo");
  expect(storage.tab()).toBe("overview");
});

it("clears a reading position dismissed while offline before the next card opens", () => {
  const storage = recoveryStorage();
  const workboard = {};
  const reading = storage.open(workboard);
  reading.update(storage.body, undefined, "activity", "todo");
  storage.disconnect();
  reading.clear();
  expect(storage.saved.has("card-reading-position")).toBe(true);

  storage.connect();
  const next = { detailTab: "overview" } as WorkboardUiState;
  cardReadingPosition(storage.getStorage, "card-1", next, workboard);
  expect(storage.saved.has("card-reading-position")).toBe(false);
  expect(next.detailTab).toBe("overview");
});

it("settles an offline dismissal on reconnect and lets a newer position win over it", () => {
  const storage = recoveryStorage();
  const workboard = {};
  const first = storage.open(workboard);
  first.update(storage.body, undefined, "activity", "todo");
  storage.disconnect();
  first.clear();
  storage.connect();
  settleWorkboardBookmark(workboard, storage.getStorage());
  expect(storage.saved.has("card-reading-position")).toBe(false);

  first.update(storage.body, undefined, "activity", "todo");
  storage.disconnect();
  const reopened = storage.open(workboard);
  reopened.update(storage.body, undefined, "overview", "todo");
  first.clear();
  storage.connect();
  reopened.update(storage.body, undefined, "details", "todo");
  storage.open(workboard);
  expect(storage.tab()).toBe("details");
});
