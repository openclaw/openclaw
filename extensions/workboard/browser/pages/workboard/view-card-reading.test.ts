import type { ControlUiHost } from "openclaw/plugin-sdk/control-ui";
import { expect, it } from "vitest";
import type { WorkboardUiState } from "../../lib/workboard/types.ts";
import { cardReadingPosition } from "./view-card-reading.ts";

it("keeps saving the reading position after a reconnect retires the recovery handle", () => {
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
  const state = { detailTab: "overview" } as WorkboardUiState;
  const reading = cardReadingPosition(handle, "card-1", state);
  const body = document.createElement("div");
  document.body.append(body);
  Object.defineProperty(body, "clientHeight", { value: 400 });
  const savedTab = () => JSON.parse(saved.get("card-reading-position") ?? "{}").tab;

  reading.update(body, undefined, "overview", "todo");
  expect(savedTab()).toBe("overview");

  connectionGeneration += 1;
  reading.update(body, undefined, "activity", "todo");
  expect(savedTab()).toBe("activity");
  body.remove();
});
