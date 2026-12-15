import { expect, it } from "vitest";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { installEmptyBoard, makeWorkingDoneColumns } from "./workboard-page.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Workboard fallback column" });

suite.define(() => {
  it("discards a fallback column change when the phone editor is canceled", async () => {
    await suite.withPage(
      { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true },
      async ({ page }) => {
        const columns = makeWorkingDoneColumns();
        const board = { id: "ops", name: "Operations", kind: "sessions", sessions: { columns } };
        const gateway = await installEmptyBoard(page, suite.server.baseUrl, board, columns);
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
