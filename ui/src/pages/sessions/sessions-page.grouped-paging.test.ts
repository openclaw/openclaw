/* @vitest-environment jsdom */
import { expect, it, onTestFinished } from "vitest";
import { createChangeListeners } from "../../../../src/shared/listeners.ts";
import type { GatewaySessionRow } from "../../api/types.ts";
import { sessionsResult } from "../../lib/sessions/session-capability.test-support.ts";
import { createSessionState } from "../../lib/sessions/session-capability.ts";
import { flush } from "../../test-helpers/solid-settle.ts";
import {
  createContext,
  createGateway,
  createManagedSessions,
  createPage,
  sessionRow,
} from "./sessions-page.test-support.ts";

it.each([50, 1_000])(
  "pages through %i held sessions without reading off-page rows",
  async (size) => {
    const { gateway, emit } = createGateway();
    emit({ selfUser: { id: "reader" } });
    const catalog = createChangeListeners();
    const state = createSessionState();
    const { sessions, refreshList, subscribeList, publish } = createManagedSessions({
      state,
      subscribe: (listener) => catalog.subscribe(() => listener(state)),
    });
    sessions.state.groups = ["Empty", "A"];
    const context = createContext(gateway, sessions);
    const page = await createPage(context);
    onTestFinished(() => localStorage.removeItem("openclaw:sessions:group-by"));
    page.onFiltersChange({
      activeMinutes: "",
      limit: String(size),
      includeGlobal: true,
      includeUnknown: false,
    });
    await page.updateComplete;
    page.onGroupByChange("category");
    const read = new Set<number>();
    const rows = Array.from({ length: size }, (_, index) => {
      const row = sessionRow(String(index), { label: `Session ${index}`, updatedAt: size - index });
      return {
        ...row,
        get key() {
          read.add(index);
          return row.key;
        },
        get category() {
          read.add(index);
          return index < 27 ? "A" : "B";
        },
      };
    });
    const table = page.querySelector(".data-table-container")!.parentElement!;
    const receive = (received: GatewaySessionRow[]) => {
      const query = subscribeList.mock.lastCall![0];
      expect(query.limit).toBe(size);
      publish(query, {
        result: sessionsResult(received),
        loading: false,
        error: null,
        agentId: "main",
      });
      flush();
    };
    receive(rows);
    const buttons = table.querySelectorAll<HTMLButtonElement>(
      ".data-table-pagination__controls button",
    );
    const next = buttons[buttons.length - 1]!;
    const back = buttons[buttons.length - 2]!;
    const first = () => table.querySelector(".session-key-cell__primary")?.textContent;
    const headers = () =>
      [...table.querySelectorAll(".session-group-row__header")].map((header) => header.textContent);
    expect(first()).toBe("Session 0");

    refreshList.mockClear();
    for (const [button, expected] of [
      [next, "Session 25"],
      [back, "Session 0"],
    ] as const) {
      read.clear();
      button.focus();
      button.click();
      flush();

      expect(first()).toBe(expected);
      expect(document.activeElement).toBe(button);
      expect(headers()).toContain("Empty0 sessions");
      expect(headers()).toContain("A27 sessions");
      if (button === next) {
        expect(headers()).toContain(`B${size - 27} sessions`);
      }
      expect(refreshList).not.toHaveBeenCalled();
      const start = button === next ? 25 : 0;
      expect([...read].every((index) => index >= start && index < start + 25)).toBe(true);
    }
    const changed = [{ ...rows[0]!, category: "C" }, ...rows.slice(1)];
    receive(changed);

    expect(first()).toBe("Session 1");
    expect(headers()).toContain("A26 sessions");
    expect(
      [...table.querySelectorAll(".session-group-select option")].some(
        (option) => option.textContent === "C",
      ),
    ).toBe(true);
    sessions.state.groups = ["New empty", "A"];
    catalog.publish();
    flush();
    expect(headers()).toContain("New empty0 sessions");
    expect(headers()).not.toContain("Empty0 sessions");

    // Agent labels depend on the roster and identities, not on the page number.
    page.onGroupByChange("agent");
    flush();
    read.clear();
    next.click();
    flush();
    expect(first()).toBe("Session 25");
    expect(headers()).toContain(`main${size} sessions`);
    expect([...read].every((index) => index >= 25 && index < 50)).toBe(true);
  },
);
