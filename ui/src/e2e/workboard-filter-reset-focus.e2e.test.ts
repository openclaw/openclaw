import { expect, it } from "vitest";
import {
  button,
  expectFocus,
  makeBoard,
  makeCard,
} from "../pages/workboard/workboard.e2e.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { installWorkboardPage } from "./workboard-page.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Workboard filter reset focus" });

suite.define(() => {
  it("keeps keyboard focus in the filters or results navigation when clearing filters", async () => {
    await suite.withPage(
      { viewport: { width: 1440, height: 900 }, locale: "en-US" },
      async ({ page }) => {
        const scoped = makeBoard("harbor", { name: "Harbor Review" });
        const other = makeBoard("other", { name: "Other Review" });
        const cards = [
          makeCard({
            id: "harbor-proof",
            title: "Pier survey",
            status: "done",
            agentId: "main",
            metadata: {
              automation: { boardId: scoped.id },
              proof: [{ id: "review", label: "Fixture check", status: "passed", createdAt: 1 }],
            },
          }),
          makeCard({
            id: "harbor-reviewer",
            title: "Channel survey",
            status: "done",
            agentId: "reviewer",
            metadata: { automation: { boardId: scoped.id } },
          }),
          makeCard({
            id: "other-main",
            title: "Another board survey",
            status: "done",
            agentId: "main",
            metadata: { automation: { boardId: other.id } },
          }),
        ];
        await installWorkboardPage(page, suite.server.baseUrl, scoped.id, {
          "agents.list": {
            agents: [
              { id: "main", name: "Primary reviewer" },
              { id: "reviewer", name: "Second reviewer" },
            ],
            defaultId: "main",
            mainKey: "main",
            scope: "global",
          },
          "workboard.boards.list": { boards: [scoped, other] },
          "workboard.cards.list": { boards: [scoped, other], cards, statuses: ["todo", "done"] },
        });
        await page.goto(suite.server.baseUrl + "workboard/harbor");
        const board = page.locator(".workboard");
        const filter = board.getByRole("button", { name: /^Filters(?:,|$)/ });
        const dialog = board.getByRole("dialog", { name: "Filters", exact: true });
        const close = button(dialog, "Close");
        const firstGroup = board.locator(".workboard-list-group__toggle").first();
        const empty = board.getByRole("status").filter({ hasText: "No cards match this view" });
        const rows = () =>
          board
            .locator(".workboard-column__item[data-card-id]")
            .evaluateAll((items) => items.map((item) => item.getAttribute("data-card-id")));
        const agent = board
          .locator(".workboard-agent-filter")
          .getByRole("button", { name: /^Filter by agent:/ });
        await agent.waitFor();
        if ((await agent.getAttribute("aria-label")) !== "Filter by agent: Primary reviewer") {
          await agent.click();
          await page
            .locator(".agent-select__option:visible")
            .filter({ hasText: "Primary reviewer" })
            .click();
        }
        await filter.click();
        await button(dialog, "List").click();
        await expect.poll(rows).toEqual(["harbor-proof"]);

        const applyAttention = async () => {
          await dialog.getByText("Done without evidence", { exact: true }).click();
          await empty.waitFor();
          expect(await rows()).toEqual([]);
        };
        await applyAttention();
        await button(dialog, "Clear filters").press("Enter");
        await expectFocus(close);
        await page.keyboard.press("Tab");
        await expectFocus(button(dialog, "Columns"));
        await expect.poll(rows).toEqual(["harbor-proof"]);

        await applyAttention();
        await page.keyboard.press("Escape");
        await dialog.waitFor({ state: "hidden" });
        await button(empty, "Clear filters").press("Enter");
        await expectFocus(filter);
        await page.keyboard.press("Tab");
        await expectFocus(firstGroup);
        await expect.poll(rows).toEqual(["harbor-proof"]);

        await filter.press("Enter");
        await applyAttention();
        await page.keyboard.press("Escape");
        await dialog.waitFor({ state: "hidden" });
        await button(board, "Remove filter: Needs attention: Done without evidence").press("Enter");
        await expectFocus(filter);
        await page.keyboard.press("Tab");
        await expectFocus(firstGroup);
        await expect.poll(rows).toEqual(["harbor-proof"]);
      },
    );
  });
});
