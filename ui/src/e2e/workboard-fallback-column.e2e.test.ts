import { expect, it } from "vitest";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { installWorkboardPage } from "./workboard-page.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Workboard fallback column" });

suite.define(() => {
  it("discards a fallback column change when the phone editor is canceled", async () => {
    await suite.withPage(
      { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true },
      async ({ page }) => {
        const columns = [
          {
            id: "working",
            label: "Working",
            description: "Active work",
            match: { run: ["active"] },
          },
          { id: "done", label: "Done", description: "Completed work", fallback: true },
        ];
        const board = { id: "ops", name: "Operations", kind: "sessions", sessions: { columns } };
        const gateway = await installWorkboardPage(page, suite.server.baseUrl, "ops", {
          "workboard.boards.list": { boards: [board] },
          "workboard.cards.list": { boards: [board], cards: [] },
          "workboard.sessionsBoard.read": { board, columns, sessions: [], people: [] },
        });
        await page.goto(suite.server.baseUrl + "workboard/ops");
        const editBoard = page.getByRole("button", { name: "Edit board", exact: true });
        await editBoard.tap();
        const editor = page.getByRole("dialog", { name: "Edit board" });
        const fallback = editor.getByRole("combobox", { name: /Unmatched sessions/ });
        expect(await fallback.inputValue()).toBe("done");
        await fallback.selectOption({ label: "Working" });
        expect(await fallback.inputValue()).toBe("working");
        await editor.getByRole("button", { name: "Cancel", exact: true }).tap();
        await editBoard.tap();
        expect(await fallback.inputValue()).toBe("done");
        expect(await gateway.getRequests("workboard.sessionsBoard.update")).toHaveLength(0);
      },
    );
  });
});
