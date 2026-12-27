import type { Locator, Page } from "playwright";
import { expect, it } from "vitest";
import { makeBoard, makeCard } from "../pages/workboard/workboard.e2e.test-support.ts";
import { agentRoster } from "./agent-roster.test-support.ts";
import { configResponse } from "./appearance-prefs.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import {
  installEmptyBoard,
  installWorkboardPage,
  makeWorkingDoneColumns,
} from "./workboard-page.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Workboard plugin locale catalog",
  startServerBeforeBrowser: true,
});
const named = (host: Page | Locator, role: Parameters<Page["getByRole"]>[0], name: string) =>
  host.getByRole(role, { name, exact: true });

suite.define(() => {
  it("distinguishes queued, running and completed cards on a Polish board", async () => {
    await suite.withPage(
      { locale: "pl-PL", viewport: { width: 1280, height: 800 } },
      async ({ page }) => {
        const board = makeBoard("default", { name: "Zespół" });
        const cards = [
          makeCard({ id: "a", status: "ready", title: "Sprawdzić notatki" }),
          makeCard({ id: "b", status: "running", title: "Przetłumaczyć opis" }),
          makeCard({ id: "c", status: "done", title: "Opublikować plan" }, Date.now()),
        ];
        await installWorkboardPage(page, suite.server.baseUrl, board.id, {
          "config.get": configResponse({ locale: "pl" }, "workboard-pl"),
          "workboard.boards.list": { boards: [board] },
          "workboard.cards.list": {
            boards: [board],
            cards,
            statuses: cards.map((card) => card.status),
          },
        });
        await page.goto(suite.server.baseUrl + "workboard/default");
        const headings = page.locator(".workboard-column__heading h2");
        await expect
          .poll(() => headings.allTextContents())
          .toEqual(["Do podjęcia", "W toku", "Ukończone"]);
      },
    );
  });

  it("shows the all-boards view in German", async () => {
    await suite.withPage(
      { locale: "de-DE", viewport: { width: 1280, height: 800 } },
      async ({ page }) => {
        const boards = [makeBoard("default"), makeBoard("ops", { name: "Betrieb" })];
        const gateway = await installWorkboardPage(page, suite.server.baseUrl, "ops", {
          "agents.list": agentRoster({ main: "Main", writer: "Writer" }, "main", "agent"),
          "config.get": configResponse({ locale: "de" }, "workboard-de"),
          "workboard.boards.list": { boards },
          "workboard.cards.list": { boards, cards: [], statuses: ["todo", "done"] },
        });
        await page.goto(suite.server.baseUrl + "workboard");
        await gateway.waitForRequest("agents.list");
        await expect
          .poll(() => page.locator(".workboard-page-title").textContent())
          .toBe("Alle Boards");
        await named(page, "button", "Nach Agent filtern: Main").first().waitFor();
        await named(page, "link", "Standard-Board").waitFor();
      },
    );
  });

  it.each(["en", "fr"])(
    "loads plugin copy in %s and preserves drafts across a live locale switch",
    async (locale) => {
      await suite.withPage(
        { viewport: { width: 1280, height: 1000 }, serviceWorkers: "block" },
        async ({ page }) => {
          const columns = makeWorkingDoneColumns();
          const board = {
            id: "sessions",
            name: "Team sessions",
            kind: "sessions",
            sessions: { columns },
            total: 0,
            active: 0,
            archived: 0,
            byStatus: {},
          };
          const gateway = await installEmptyBoard(page, suite.server.baseUrl, board, columns);
          await page.addInitScript((initialLocale) => {
            localStorage.setItem("openclaw.i18n.locale", initialLocale);
          }, locale);
          await page.goto(`${suite.server.baseUrl}new`);
          await page
            .locator('[data-sidebar-entry="plugin:workboard/board-sessions"]')
            .getByRole("link", { name: "Team sessions", exact: true })
            .click();
          await gateway.waitForRequest("workboard.sessionsBoard.read");
          await page.locator(".workboard-page-title").hover();
          await named(
            page,
            "button",
            locale === "fr" ? "Modifier le tableau" : "Edit board",
          ).click();
          const form = page.locator(".workboard-board-draft");
          const row = form.locator('[data-column-id="working"]');
          const name = form.locator(".workboard-board-draft__name input");
          await named(form, "button", locale === "fr" ? "Annuler" : "Cancel").waitFor();
          if (locale === "fr") {
            await name.fill("Unsaved locale draft");
          }
          await row.click();
          await named(form, "combobox", locale === "fr" ? "Couleur" : "Color").waitFor();
          expect(await form.textContent()).not.toContain("workboard.boardColor");
          if (locale === "fr") {
            await gateway.setMethodResponse(
              "config.get",
              configResponse({ locale: "en" }, "workboard-locale-en"),
            );
            await gateway.emitGatewayEvent("config.changed", { hash: "workboard-locale-en" });
            await named(form, "combobox", "Color").waitFor();
            await named(form, "button", "Back").click();
            await named(form, "button", "Cancel").waitFor();
            expect(await name.inputValue()).toBe("Unsaved locale draft");
          }
        },
      );
    },
  );
});
