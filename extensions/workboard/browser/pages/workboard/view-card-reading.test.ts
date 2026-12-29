import type { ControlUiHost } from "openclaw/plugin-sdk/control-ui";
import { expect, it } from "vitest";
import type { WorkboardUiState } from "../../lib/workboard/types.ts";
import { cardReadingPosition, settleWorkboardBookmark } from "./view-card-reading.ts";

it("saves a tab changed while offline when the connection returns, then clears it on close", () => {
  let connectionGeneration = 1;
  const saved = new Map<string, string>();
  const handle = (): NonNullable<ControlUiHost["recoveryStorage"]> => {
    const issued = connectionGeneration;
    const assertCurrent = () => {
      if (connectionGeneration !== issued) {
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
  let connected = true;
  const getStorage = () => (connected ? handle() : null);
  const state = { detailTab: "overview" } as WorkboardUiState;
  const workboard = {};
  const reading = cardReadingPosition(getStorage, "card-1", state, workboard);
  const body = document.createElement("div");
  document.body.append(body);
  Object.defineProperty(body, "clientHeight", { value: 400 });
  const savedTab = () => JSON.parse(saved.get("card-reading-position") ?? "{}").tab;

  reading.update(body, undefined, "overview", "todo");
  expect(savedTab()).toBe("overview");

  connected = false;
  connectionGeneration += 1;
  reading.update(body, undefined, "activity", "todo");
  expect(savedTab()).toBe("overview");

  connected = true;
  settleWorkboardBookmark(workboard, getStorage());
  expect(savedTab()).toBe("activity");

  connectionGeneration += 1;
  reading.clear();
  expect(saved.has("card-reading-position")).toBe(false);
  body.remove();
});

it("saves the last tab chosen offline, including a return to the saved one", () => {
  let connectionGeneration = 1;
  let connected = true;
  const saved = new Map<string, string>();
  const getStorage = (): ControlUiHost["recoveryStorage"] => {
    if (!connected) {
      return null;
    }
    const issued = connectionGeneration;
    const assertCurrent = () => {
      if (!connected || connectionGeneration !== issued) {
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
  const workboard = {};
  const reading = cardReadingPosition(
    getStorage,
    "card-1",
    { detailTab: "overview" } as WorkboardUiState,
    workboard,
  );
  const savedTab = () => JSON.parse(saved.get("card-reading-position") ?? "{}").tab;
  reading.update(body, undefined, "overview", "todo");
  connected = false;
  connectionGeneration += 1;
  reading.update(body, undefined, "activity", "todo");
  reading.update(body, undefined, "overview", "todo");
  connected = true;
  settleWorkboardBookmark(workboard, getStorage());
  expect(savedTab()).toBe("overview");

  connected = false;
  connectionGeneration += 1;
  reading.update(body, undefined, "activity", "todo");
  connected = true;
  settleWorkboardBookmark(workboard, getStorage());
  expect(savedTab()).toBe("activity");
  reading.update(body, undefined, "overview", "todo");
  expect(savedTab()).toBe("overview");
  body.remove();
});

it("clears a reading position dismissed while offline before the next card opens", () => {
  let connected = true;
  const saved = new Map<string, string>();
  const assertCurrent = () => {
    if (!connected) {
      throw new Error("The plugin recovery account has changed. Reopen this view.");
    }
  };
  const getStorage = (): ControlUiHost["recoveryStorage"] =>
    connected
      ? {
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
        }
      : null;
  const body = document.createElement("div");
  document.body.append(body);
  Object.defineProperty(body, "clientHeight", { value: 400 });
  const workboard = {};
  const first = { detailTab: "overview" } as WorkboardUiState;
  const reading = cardReadingPosition(getStorage, "card-1", first, workboard);
  reading.update(body, undefined, "activity", "todo");
  connected = false;
  reading.clear();
  expect(saved.has("card-reading-position")).toBe(true);

  connected = true;
  const next = { detailTab: "overview" } as WorkboardUiState;
  cardReadingPosition(getStorage, "card-1", next, workboard);
  expect(saved.has("card-reading-position")).toBe(false);
  expect(next.detailTab).toBe("overview");
  body.remove();
});

it("keeps an offline dismissal across Workboard page mounts of the same activation", () => {
  let connected = true;
  const saved = new Map<string, string>();
  const assertCurrent = () => {
    if (!connected) {
      throw new Error("The plugin recovery account has changed. Reopen this view.");
    }
  };
  const host = {
    get recoveryStorage(): ControlUiHost["recoveryStorage"] {
      return connected
        ? {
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
          }
        : null;
    },
  } as ControlUiHost;
  const body = document.createElement("div");
  document.body.append(body);
  Object.defineProperty(body, "clientHeight", { value: 400 });
  const workboard = {};
  const reading = cardReadingPosition(
    () => host.recoveryStorage,
    "card-1",
    { detailTab: "overview" } as WorkboardUiState,
    workboard,
  );
  reading.update(body, undefined, "activity", "todo");
  connected = false;
  reading.clear();

  connected = true;
  const remounted = { detailTab: "overview" } as WorkboardUiState;
  cardReadingPosition(() => host.recoveryStorage, "card-1", remounted, workboard);
  expect(saved.has("card-reading-position")).toBe(false);
  expect(remounted.detailTab).toBe("overview");
  body.remove();
});

it("settles an offline dismissal on reconnect and lets a newer position win over it", () => {
  let connected = true;
  const saved = new Map<string, string>();
  const assertCurrent = () => {
    if (!connected) {
      throw new Error("The plugin recovery account has changed. Reopen this view.");
    }
  };
  const getStorage = (): ControlUiHost["recoveryStorage"] =>
    connected
      ? {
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
        }
      : null;
  const body = document.createElement("div");
  document.body.append(body);
  Object.defineProperty(body, "clientHeight", { value: 400 });
  const workboard = {};
  const first = cardReadingPosition(
    getStorage,
    "card-1",
    { detailTab: "overview" } as WorkboardUiState,
    workboard,
  );
  first.update(body, undefined, "activity", "todo");
  connected = false;
  first.clear();
  connected = true;
  settleWorkboardBookmark(workboard, getStorage());
  expect(saved.has("card-reading-position")).toBe(false);

  first.update(body, undefined, "activity", "todo");
  connected = false;
  const reopened = cardReadingPosition(
    getStorage,
    "card-1",
    { detailTab: "overview" } as WorkboardUiState,
    workboard,
  );
  first.clear();
  connected = true;
  reopened.update(body, undefined, "details", "todo");
  cardReadingPosition(
    getStorage,
    "card-1",
    { detailTab: "overview" } as WorkboardUiState,
    workboard,
  );
  expect(JSON.parse(saved.get("card-reading-position") ?? "{}").tab).toBe("details");
  body.remove();
});
