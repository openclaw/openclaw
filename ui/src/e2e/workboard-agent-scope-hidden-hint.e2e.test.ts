import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { createControlUiE2eArtifactDir } from "../test-helpers/control-ui-e2e-artifacts.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { installWorkboardPage } from "./workboard-page.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Workboard agent-scope hidden hint",
  startServerBeforeBrowser: true,
});

const board = {
  id: "ops",
  name: "Operations",
  total: 2,
  active: 2,
  archived: 0,
  byStatus: { todo: 2 },
};

const roster = {
  defaultId: "main",
  mainKey: "main",
  scope: "per-sender",
  agents: [
    { id: "main", name: "Main" },
    { id: "writer", name: "Writer" },
  ],
};

function mainCard(id: string, title: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    title,
    status: "todo",
    priority: "normal",
    labels: [],
    position: 1000,
    createdAt: 1,
    updatedAt: 1,
    agentId: "main",
    metadata: { automation: { boardId: "ops" }, ...extra },
  };
}

suite.define(() => {
  it("explains scope-hidden cards and reveals them with Show all agents", async () => {
    await suite.withPage({ viewport: { width: 1280, height: 900 } }, async ({ page }) => {
      const cards = [mainCard("main-a", "Alpha main card"), mainCard("main-b", "Beta main card")];
      await installWorkboardPage(page, suite.server.baseUrl, "ops", {
        "agents.list": roster,
        "workboard.boards.list": { boards: [board] },
        "workboard.cards.list": { cards, boards: [board], statuses: ["todo", "done"] },
      });
      await page.goto(suite.server.baseUrl + "workboard/ops");
      const scope = page.locator(".workboard-scope openclaw-agent-select");
      await scope.locator(".agent-select__trigger:visible").click();
      await page.locator('.agent-select__option[value="writer"]').click();

      const empty = page.locator(".workboard-empty-state").first();
      await empty.waitFor();
      const emptyText = await empty.textContent();
      expect
        .soft(emptyText, "scope-hidden empty state explains the filter")
        .toContain("No cards match this view");
      expect
        .soft(emptyText, "hidden-card count is surfaced")
        .toContain("2 cards hidden by the current agent scope.");
      const showAll = empty.getByRole("button", { name: "Show all agents" });
      await showAll.waitFor();

      const proofDir =
        process.env.OPENCLAW_CAPTURE_UI_PROOF === "1"
          ? createControlUiE2eArtifactDir("workboard-scope-hint")
          : null;
      if (proofDir) {
        const frame = await takeControlUiScreenshotFrame(page, empty, [], {
          animations: "disabled",
        });
        await writeFile(path.join(proofDir, "01-hidden-by-scope.png"), frame.png);
      }

      await showAll.focus();
      await page.keyboard.press("Enter");
      await page.locator(".workboard-card", { hasText: "Alpha main card" }).waitFor();
      await page.locator(".workboard-card", { hasText: "Beta main card" }).waitFor();
      await expect
        .poll(() => page.locator(".workboard-empty-state").count(), {
          message: "empty state clears once scope-hidden cards render",
        })
        .toBe(0);
      await expect
        .poll(
          () =>
            page.evaluate(() =>
              document.activeElement?.classList.contains("workboard-filter-trigger"),
            ),
          { message: "keyboard focus survives the removed Show all agents button" },
        )
        .toBe(true);

      if (proofDir) {
        const frame = await takeControlUiScreenshotFrame(
          page,
          page.locator(".workboard-main").first(),
          [],
          { animations: "disabled" },
        );
        await writeFile(path.join(proofDir, "02-after-show-all.png"), frame.png);
      }
    });
  });

  it("withholds the scope offer when another filter hides the cards", async () => {
    await suite.withPage({ viewport: { width: 1280, height: 900 } }, async ({ page }) => {
      await installWorkboardPage(page, suite.server.baseUrl, "ops", {
        "agents.list": roster,
        "workboard.boards.list": { boards: [board] },
        "workboard.cards.list": {
          cards: [mainCard("archived-main", "Archived main card", { archivedAt: 1 })],
          boards: [board],
          statuses: ["todo", "done"],
        },
      });
      await page.goto(suite.server.baseUrl + "workboard/ops");
      const scope = page.locator(".workboard-scope openclaw-agent-select");
      await scope.locator(".agent-select__trigger:visible").click();
      await page.locator('.agent-select__option[value="writer"]').click();

      const empty = page.locator(".workboard-empty-state").first();
      await empty.waitFor();
      const emptyText = await empty.textContent();
      expect
        .soft(emptyText, "filtered empty state still renders")
        .toContain("No cards match this view");
      expect
        .soft(emptyText, "clearing scope cannot reveal archived cards, so no hint")
        .not.toContain("hidden by the current agent scope");
      expect
        .soft(
          await empty.getByRole("button", { name: "Show all agents" }).count(),
          "no recovery action when it cannot help",
        )
        .toBe(0);

      if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
        const proofDir = createControlUiE2eArtifactDir("workboard-scope-hint");
        const frame = await takeControlUiScreenshotFrame(page, empty, [], {
          animations: "disabled",
        });
        await writeFile(path.join(proofDir, "03-mixed-filter-no-hint.png"), frame.png);
      }
    });
  });
});
