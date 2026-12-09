import type { Page } from "playwright";
import { expect, it } from "vitest";
import { buildWorkboardMocks } from "../test-helpers/control-ui-workboard-fixtures.ts";
import { installWorkboardBoardMock } from "../test-helpers/control-ui-workboard-mocks.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { installWorkboardPage } from "./workboard-page.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Workboard card move focus" });

async function openBoard(page: Page) {
  const seed = buildWorkboardMocks(Date.UTC(2026, 11, 8, 12), { id: "ops", label: "Operations" });
  const harborCard = (index: number, id: string, label: string) => ({
    ...seed.cards[index],
    id,
    title: "Northern Harbor release handoff and verification checklist",
    labels: [label],
    sessionKey: undefined,
    position: 3 + index,
  });
  const west = harborCard(0, "harbor-west", "West pier");
  const east = harborCard(1, "harbor-east", "East pier");
  seed.cards = [...seed.cards.slice(0, 7), west, east];
  const gateway = await installWorkboardPage(
    page,
    suite.server.baseUrl,
    "peter-tasks",
    seed.methodResponses,
  );
  await page.addInitScript({
    content: `(function installWhenReady() {
      if (!window.openclawControlUiE2eGateway) {
        requestAnimationFrame(installWhenReady);
        return;
      }
      (${installWorkboardBoardMock.toString()})(${JSON.stringify(seed)});
    })();`,
  });
  await page.goto(suite.server.baseUrl + "workboard/peter-tasks");
  const tile = (label: string) => page.locator(".workboard-card").filter({ hasText: label });
  const menu = page.locator(".workboard-card__action-menu-panel:popover-open");
  const openMenu = (label: string) =>
    tile(label).getByRole("button", { name: "Card actions", exact: true }).press("Enter");
  return { gateway, west, east, tile, menu, openMenu };
}

suite.define(() => {
  it("retries a refused picker selection and keeps keyboard focus with the right card", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      const { gateway, west, east, tile, menu, openMenu } = await openBoard(page);
      const method = "workboard.cards.move";
      for (const [label, card, leave] of [
        ["West pier", west, false],
        ["East pier", east, true],
      ] as const) {
        await openMenu(label);
        const status = menu.getByRole("combobox");
        const after = await gateway.deferNext(method);
        await status.press(leave ? "ArrowRight" : "ArrowDown");
        const { params } = await gateway.waitForRequest(method, { after });
        expect(params).toMatchObject({ id: card.id, status: "ready" });
        await expect.poll(() => status.isDisabled()).toBe(true);
        if (!leave) {
          const priorReads = (await gateway.getRequests("workboard.cards.list")).length;
          await gateway.rejectDeferred(method, {
            code: "UNAVAILABLE",
            message: "Move unavailable",
          });
          await gateway.waitForRequest("workboard.cards.list", { after: priorReads });
          await tile(label).waitFor();
          if (!(await menu.isVisible())) {
            await openMenu(label);
          }
          await expect.poll(() => status.isEnabled()).toBe(true);
          await expect.poll(() => status.inputValue()).toBe("todo");
          const retry = await gateway.deferNext(method);
          await status.press("ArrowDown");
          expect((await gateway.waitForRequest(method, { after: retry })).params).toEqual(params);
          await expect.poll(() => status.isDisabled()).toBe(true);
          await page.keyboard.press("Tab");
          expect(
            await menu
              .getByRole("button", { name: "View details" })
              .evaluate((element) => element === document.activeElement),
          ).toBe(true);
        }
        if (leave) {
          await page.keyboard.press("Escape");
          await openMenu("West pier");
          await menu.getByRole("button", { name: "View details" }).waitFor();
        }
        await gateway.resolveDeferred(method, { card: { ...card, status: "ready" } });
        await tile(label)
          .locator("xpath=ancestor::*[contains(@class, 'workboard-column')]")
          .getByRole("heading", { name: "Ready", exact: true })
          .waitFor();
        if (leave) {
          expect(
            await menu
              .getByRole("button", { name: "View details" })
              .evaluate((element) => element === document.activeElement),
          ).toBe(true);
        } else {
          await expect
            .poll(() => tile(label).evaluate((element) => element === document.activeElement))
            .toBe(true);
          await tile("East pier")
            .locator("xpath=ancestor::*[contains(@class, 'workboard-column')]")
            .getByRole("heading", { name: "Todo", exact: true })
            .waitFor();
        }
      }
    });
  });
});
