import "../../test/dom.setup.ts";
import { expectDefined } from "@openclaw/normalization-core";
import { createDeferred } from "openclaw/plugin-sdk/concurrency-runtime";
import { expect, it, vi } from "vitest";
import { setWorkboardCards } from "../../lib/workboard/card-state.ts";
import * as derived from "../../lib/workboard/derived.ts";
import { createWorkboardCard as makeCard } from "../../lib/workboard/test/index-helpers.ts";
import { type SelectPicker, openTestPopover, requireButton } from "./view.test-support.ts";
import { mountPage } from "./workboard-page.test-support.ts";

it.each([5, 50, 100])(
  "selects and clears a card without counting hidden filters on a %i-card board",
  async (size) => {
    const page = mountPage({ boardId: "one" });
    const cards = Array.from({ length: size }, (_, i) =>
      makeCard({
        id: "task-" + i,
        title: "Task " + i,
        agentId: "writer",
        priority: i % 3 ? "normal" : "high",
        status: i % 3 ? "todo" : "done",
        position: i * 1000,
        metadata: { automation: { boardId: "one" } },
      }),
    );
    page.cards(cards);
    page.fixture.connection.connected = true;
    page.fixture.notify();
    const tile = await vi.waitFor(() =>
      expectDefined(
        page.container.querySelector<HTMLElement>('[data-card-id="task-1"] article'),
        "task tile",
      ),
    );
    const health = vi.spyOn(derived, "workboardCardMatchesHealthKey").mockClear();
    tile.focus();
    tile.dispatchEvent(
      new KeyboardEvent("keydown", { bubbles: true, shiftKey: true, key: "Enter" }),
    );
    const clear = await vi.waitFor(() => requireButton(page.container, "Clear selection"));
    expect(tile.getAttribute("aria-pressed")).toBe("true");
    expect(page.workboard.state.selectedCardIds).toEqual(new Set(["task-1"]));
    expect(health).not.toHaveBeenCalled();
    clear.focus();
    clear.click();
    await vi.waitFor(() => expect(page.container.querySelector(".workboard-selection")).toBeNull());
    expect(document.activeElement).toBe(tile);
    expect(health).not.toHaveBeenCalled();

    const panel = openTestPopover(requireButton(page.container, "Filters"));
    const highCount = () =>
      panel.querySelector('[aria-label="Priority"] [title="High"] .workboard-filter-option__count')
        ?.textContent;
    expect(highCount()).toBe(String(Math.ceil(size / 3)));
    expect(health).toHaveBeenCalled();
    const changed = cards.with(1, { ...cards[1]!, priority: "high" });
    setWorkboardCards(page.workboard.state, changed);
    page.workboard.notify();
    await vi.waitFor(() => expect(highCount()).toBe(String(Math.ceil(size / 3) + 1)));
    page.dispose();
    health.mockClear();
    page.workboard.notify();
    await Promise.resolve();
    expect(health).not.toHaveBeenCalled();
    health.mockRestore();
  },
);

async function mountSelection(action: "update" | "archive", scoped = false) {
  const method = `workboard.cards.${action}`;
  const page = mountPage({ boardId: "one" });
  const state = page.workboard.state;
  const first = makeCard({ agentId: "writer", metadata: { automation: { boardId: "one" } } });
  const second = makeCard({ ...first, id: "second", position: 2000 });
  const pending = createDeferred<{ card: typeof first }>();
  const request = expectDefined(page.request.getMockImplementation(), "request implementation");
  page.request.mockImplementation((name, params) =>
    name === method ? pending.promise : request(name, params),
  );
  page.cards([first, second]);
  if (scoped) {
    page.fixture.host.agents.setScope("writer");
  }
  page.fixture.connection.connected = true;
  page.fixture.notify();
  await vi.waitFor(() => expect(state.loaded).toBe(true));
  state.selectedCardIds = new Set([first.id, second.id]);
  state.query = "unmatched";
  state.statusFilter = new Set(["done"]);
  const writes = () => page.request.mock.calls.filter(([name]) => name === method);
  return { page, state, first, second, pending, writes };
}

it("stops a bulk assignment after board scope changes while the first write is pending", async () => {
  const { page, state, first, second, pending, writes } = await mountSelection("update");
  page.workboard.notify();
  const picker = await vi.waitFor(() =>
    expectDefined(
      [
        ...page.container.querySelectorAll<SelectPicker>(
          ".workboard-selection [data-test-select-picker]",
        ),
      ].find((item) => item.accessibleLabel === "Assign agent…"),
      "bulk assignment",
    ),
  );
  expect(state.selectedCardIds).toEqual(new Set([first.id, second.id]));
  picker.onSelect("main");
  await vi.waitFor(() => expect(writes()).toHaveLength(1));
  expect(state.bulkSaving).toBe(true);
  page.navigate("two");
  await vi.waitFor(() => expect(state.selectedCardIds.size).toBe(0));
  page.navigate("one");
  await vi.waitFor(() => expect(state.boardFilter).toBe("one"));
  const patch = { agentId: "main" };
  pending.resolve({ card: { ...first, ...patch, updatedAt: first.updatedAt + 1 } });
  await vi.waitFor(() => expect(state.bulkSaving).toBe(false));
  const update = { id: first.id, expectedUpdatedAt: first.updatedAt, patch };
  expect(writes()).toEqual([["workboard.cards.update", update]]);
  expect(state.cards.find((card) => card.id === first.id)?.agentId).toBe("main");
  expect(state.cards.find((card) => card.id === second.id)?.agentId).toBe("writer");
  expect(state.selectedCardIds.size).toBe(0);
});

it("drops a selected card made ineligible by agent scope while bulk work is pending", async () => {
  const { page, state, first, second, pending, writes } = await mountSelection("archive", true);
  const outside = { ...second, agentId: "main", updatedAt: second.updatedAt + 1 };
  setWorkboardCards(state, [first, outside]);
  page.workboard.notify();
  await vi.waitFor(() => expect(state.selectedCardIds).toEqual(new Set([first.id])));
  setWorkboardCards(state, [first, second]);
  state.selectedCardIds.add(second.id);
  page.workboard.notify();
  const archive = await vi.waitFor(() =>
    requireButton(
      expectDefined(page.container.querySelector(".workboard-selection"), "selection"),
      "Archive",
    ),
  );
  archive.click();
  await vi.waitFor(() => expect(writes()).toHaveLength(1));
  setWorkboardCards(state, [first, outside]);
  page.workboard.notify();
  await vi.waitFor(() => expect(state.selectedCardIds).toEqual(new Set([first.id])));
  pending.resolve({
    card: { ...first, metadata: { ...first.metadata, archivedAt: first.updatedAt + 1 } },
  });
  await vi.waitFor(() => expect(state.bulkSaving).toBe(false));
  expect(writes()).toHaveLength(1);
  expect(state.cards.find((card) => card.id === second.id)).toEqual(outside);
  expect(state.selectedCardIds.size).toBe(0);
});
