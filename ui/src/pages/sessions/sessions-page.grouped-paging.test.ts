/* @vitest-environment jsdom */
import { createComponent, createSignal } from "solid-js";
import { expect, it, onTestFinished } from "vitest";
import { createChangeListeners } from "../../../../src/shared/listeners.ts";
import type { GatewaySessionRow } from "../../api/types.ts";
import { ApplicationProvider } from "../../lib/reactive/context.ts";
import { sessionsResult } from "../../lib/sessions/session-capability.test-support.ts";
import { createSessionState } from "../../lib/sessions/session-capability.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { flush } from "../../test-helpers/solid-settle.ts";
import type { SessionsRouteData } from "./route.ts";
import {
  createContext,
  createGateway,
  createManagedSessions,
  createPage,
  sessionRow,
} from "./sessions-page.test-support.ts";
import { SessionsPage } from "./sessions-page.tsx";

it("scopes the first list to the linked device before route data arrives", () => {
  const { gateway } = createGateway();
  const { sessions, subscribeList, refreshList } = createManagedSessions();
  const [routeData, setRouteData] = createSignal<SessionsRouteData | undefined>(undefined);
  const mounted = mountSolid(() =>
    createComponent(ApplicationProvider, {
      value: createContext(gateway, sessions, "?device=node%3Astudio"),
      get children() {
        return createComponent(SessionsPage, {
          get routeData() {
            return routeData();
          },
        });
      },
    }),
  );
  onTestFinished(mounted.unmount);
  flush();
  expect(refreshList.mock.calls[0]?.[0]?.environmentId).toBe("node:studio");
  setRouteData({ linkedSessionKey: null, statusFilter: "active", deviceFilter: "node:studio" });
  flush();
  expect(subscribeList).toHaveBeenCalledTimes(1);
  expect(refreshList).toHaveBeenCalledTimes(1);
});

it.each([50, 1_000])(
  "reveals %i held sessions in steps without reading the Gateway or unrelated rows",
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
      deviceFilter: null,
      groupFilter: null,
      ownerFilter: null,
    });
    await page.updateComplete;
    page.onGroupByChange("category");
    const read = new Set<number>();
    const rows = Array.from({ length: size }, (_, index) => {
      const row = sessionRow(String(index), { label: "Session " + index, updatedAt: size - index });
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
    const titles = () =>
      [...page.querySelectorAll(".session-row__title")].map((title) => title.textContent);
    const headings = () =>
      [...page.querySelectorAll(".session-list__heading")].map((heading) => heading.textContent);
    expect(titles()[0]).toBe("Session 0");
    expect(titles()).toHaveLength(50);
    expect(headings()).toEqual(["Empty", "A", "B"]);

    refreshList.mockClear();
    const more = page.querySelector<HTMLButtonElement>(".sessions-load-more button");
    if (size === 50) {
      expect(more).toBeNull();
    } else {
      read.clear();
      more!.click();
      flush();
      expect(titles()).toHaveLength(100);
      expect(refreshList).not.toHaveBeenCalled();
      expect([...read].every((index) => index < 100)).toBe(true);
    }

    const changed = [{ ...rows[0]!, category: "C" }, ...rows.slice(1)];
    receive(changed);
    expect(titles()[0]).toBe("Session 1");
    if (size === 50) {
      expect(headings()).toContain("C");
    }
    sessions.state.groups = ["New empty", "A"];
    catalog.publish();
    flush();
    expect(headings()).toContain("New empty");
    expect(headings()).not.toContain("Empty");
  },
);

it("drops a selection when a live roster update identifies a subagent", async () => {
  const { gateway } = createGateway();
  const { sessions, subscribeList, publish } = createManagedSessions();
  const page = await createPage(createContext(gateway, sessions));
  const worker = sessionRow("worker", { spawnedBy: "agent:main:missing" });
  const receive = (row: GatewaySessionRow) => {
    publish(subscribeList.mock.lastCall![0], {
      result: sessionsResult([row]),
      loading: false,
      error: null,
      agentId: "main",
    });
    flush();
  };
  receive({ ...worker, category: "Research" });
  page.onToggleSelect(worker.key);
  expect(page.selectedKeys.has(worker.key)).toBe(true);
  receive(worker);
  expect(page.selectedKeys.size).toBe(0);
  expect(page.querySelector(".session-row")).toBeNull();
  page.onSelectPage([worker.key]);
  expect(page.selectedKeys.size).toBe(0);
});
