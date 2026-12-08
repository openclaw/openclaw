import "./test/dom.setup.ts";
import { flush } from "solid-js";
import { expect, it, onTestFinished, vi } from "vitest";
import { createWorkboardCard } from "./lib/workboard/test/index-helpers.ts";
import type { WorkboardCardsBoardColumns, WorkboardStatus } from "./lib/workboard/types.ts";
import { workboardTestHost } from "./test/host.setup.ts";
import { createViewContext } from "./test/host.ts";
import { createWorkboardWidget } from "./widgets.tsx";

const card = (id: string, status: WorkboardStatus) =>
  createWorkboardCard({
    id,
    title: `${id} card`,
    status,
    metadata: { automation: { boardId: "overview" } },
  });

async function mountBoardWidget(
  cards: ReturnType<typeof card>[],
  columns: WorkboardCardsBoardColumns,
) {
  const fixture = workboardTestHost();
  fixture.connection.connected = true;
  fixture.host.request = vi.fn(async () => ({
    cards,
    boards: [
      {
        id: "overview",
        total: cards.length,
        active: cards.length,
        archived: 0,
        byStatus: {},
        columns,
      },
    ],
  })) as typeof fixture.host.request;
  const container = document.body.appendChild(document.createElement("div"));
  const widget = { name: "Board", props: { boardId: "overview" } };
  const context = createViewContext(
    fixture.host,
    { sessionKey: "main", widget, canMutate: true, canGrant: true },
    true,
  );
  const mounted = createWorkboardWidget(fixture.host, "board")(container, context);
  onTestFinished(() => container.remove());
  onTestFinished(() => mounted?.dispose?.());
  await vi.waitFor(() => expect(container.textContent).toContain(`${cards.at(-1)!.id} card`));
  flush();
  return container;
}

const columnTitles = (container: Element) =>
  Array.from(container.querySelectorAll(".workboard-column h2"), (heading) =>
    heading.textContent?.trim(),
  );

it("renders a board widget with that board's columns and its Other statuses lane", async () => {
  const container = await mountBoardWidget(
    [card("ask", "blocked"), card("check", "review"), card("ship", "done")],
    { visible: ["blocked", "done"], labels: { blocked: "Needs you", review: "Checking" } },
  );
  expect(columnTitles(container)).toEqual(["Needs you", "Done", "Other statuses"]);
  expect(container.querySelector(".workboard-column--other")?.textContent).toContain("Checking");
});

it("applies the board's hide-empty default and offers the widget board's columns as moves", async () => {
  const container = await mountBoardWidget([card("plan", "triage"), card("check", "review")], {
    visible: ["triage", "blocked"],
    labels: { triage: "Todo" },
    emptyColumnMode: "hide",
  });
  expect(columnTitles(container)).toEqual(["Todo", "Other statuses"]);
  const move = container.querySelector<HTMLSelectElement>(
    '.workboard-column--other [data-card-id="check"] select',
  );
  expect(Array.from(move?.options ?? [], (option) => [option.value, option.text])).toEqual([
    ["review", "Review"],
    ["triage", "Todo"],
    ["blocked", "Blocked"],
  ]);
});

it("collapses empty columns in a board widget when the board's default is collapse", async () => {
  const container = await mountBoardWidget([card("plan", "todo")], {
    visible: ["todo", "blocked"],
    emptyColumnMode: "collapse",
  });
  const blocked = container.querySelector(".workboard-column--blocked");
  expect(blocked?.classList.contains("workboard-column--collapsed")).toBe(true);
  expect(blocked?.querySelector(".workboard-column__rail-title")?.textContent).toBe("Blocked");
  expect(blocked?.querySelector("button")).toBeNull();
  expect(
    container
      .querySelector(".workboard-column--todo")
      ?.classList.contains("workboard-column--collapsed"),
  ).toBe(false);
  expect(
    container
      .querySelector<HTMLElement>(".workboard-widget-board__columns")
      ?.style.getPropertyValue("grid-template-columns"),
  ).toBe("var(--workboard-widget-column-track) var(--workboard-widget-rail-track)");
});
