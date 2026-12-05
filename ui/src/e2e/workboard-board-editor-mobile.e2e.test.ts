import { writeFile } from "node:fs/promises";
import path from "node:path";
import { createDefaultWorkboardSessionsBoardSpec } from "@openclaw/workboard-contract";
import { expect, it } from "vitest";
import { createControlUiE2eArtifactDir } from "../test-helpers/control-ui-e2e-artifacts.ts";
import {
  takeControlUiScreenshotFrame,
  waitForControlUiProofSurface,
} from "../test-helpers/control-ui-e2e-screenshot.ts";
import { controlUiSessionUrl, installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { openChatDetails } from "./chat-details.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { installWorkboardPage } from "./workboard-page.test-support.ts";
const suite = createControlUiE2eSuite({
  name: "Mobile sessions board editor",
  startServerBeforeBrowser: true,
});
suite.define(() => {
  it("keeps Remove visible beside a long selected session title on a phone", async () => {
    const phone = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true };
    await suite.withPage(phone, async ({ page }) => {
      const key = "agent:main:dashboard:release";
      const displayName = "Review signed release packages before publishing the desktop update";
      const sessions = createDefaultWorkboardSessionsBoardSpec({ includeSessionKeys: [key] });
      const board = { id: "ops", name: "Operations", kind: "sessions", sessions };
      const snapshot = { board, columns: sessions.columns, sessions: [], people: [] };
      await installWorkboardPage(page, suite.server.baseUrl, "ops", {
        "sessions.list": { sessions: [{ key, displayName, kind: "direct", updatedAt: 1 }] },
        "workboard.boards.list": { boards: [board] },
        "workboard.cards.list": { boards: [board], cards: [] },
        "workboard.sessionsBoard.read": snapshot,
      });
      await page.goto(suite.server.baseUrl + "workboard/ops");
      await page.getByRole("button", { name: "Edit filters", exact: true }).tap();
      const remove = page.getByRole("button", { name: `Remove ${displayName}`, exact: true });
      const right = await remove.evaluate((el) => el.getBoundingClientRect().right);
      expect(right).toBeLessThanOrEqual(phone.viewport.width);
    });
  });
  it("keeps the columns and save action reachable on a phone", async () => {
    await suite.withPage(
      {
        viewport: { width: 390, height: 844 },
        isMobile: true,
        hasTouch: true,
        colorScheme: "dark",
        locale: "en-US",
      },
      async ({ page }) => {
        const reference = await page.context().newPage();
        const sessionKey = "agent:main:workboard-panel-reference";
        await installMockGateway(reference, {
          sessionKey,
          sessions: [{ key: sessionKey, label: "Release planning", kind: "direct", updatedAt: 1 }],
          historyMessages: [{ role: "assistant", content: "The release checklist is ready." }],
        });
        await reference.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
        const details = await openChatDetails(reference);
        const referenceClose = details
          .locator(".chat-mobile-host__header")
          .getByRole("button", { name: "Close", exact: true });
        const group = details.locator(".chat-details-mobile-root__group").first();
        await waitForControlUiProofSurface(details, [referenceClose, group]);
        const paint = (el: Element) => {
          const s = getComputedStyle(el);
          return [
            s.backgroundColor,
            s.borderTopWidth,
            s.borderTopColor,
            s.borderTopLeftRadius,
            s.width,
            s.height,
          ];
        };
        const circlePaint = await referenceClose.evaluate(paint);
        const groupPaint = await group.evaluate((el) => getComputedStyle(el).backgroundColor);
        const sheetPaint = await details.evaluate((el) => getComputedStyle(el).backgroundColor);
        if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
          const refDir = createControlUiE2eArtifactDir("details-reference");
          const frame = await takeControlUiScreenshotFrame(
            reference,
            details,
            [group, referenceClose],
            { animations: "disabled" },
          );
          await writeFile(path.join(refDir, "details.png"), frame.png);
        }
        await reference.close();
        const columns = [
          {
            id: "working",
            label: "Working",
            description: "Sessions with work in progress",
            match: { run: ["active"] },
          },
          {
            id: "done",
            label: "Done",
            description: "Completed sessions and unmatched work",
            fallback: true,
          },
        ];
        const board = {
          id: "ops",
          name: "Operations",
          kind: "sessions",
          createdAt: 1,
          updatedAt: 1,
          total: 0,
          active: 0,
          archived: 0,
          byStatus: {},
          sessions: { columns },
        };
        const gateway = await installWorkboardPage(page, suite.server.baseUrl, "ops", {
          "workboard.boards.list": { boards: [board] },
          "workboard.cards.list": { boards: [board], cards: [] },
          "workboard.sessionsBoard.read": { board, columns, sessions: [], people: [] },
          "workboard.boards.upsert": { board },
          "workboard.sessionsBoard.update": { board },
        });
        await page.goto(suite.server.baseUrl + "workboard/ops");
        await page.getByRole("button", { name: "Edit board", exact: true }).click();
        const form = page.locator(".workboard-board-draft");
        const dir =
          process.env.OPENCLAW_CAPTURE_UI_PROOF === "1"
            ? createControlUiE2eArtifactDir("mobile-board-editor")
            : null;
        const capture = async (name: string) => {
          if (dir) {
            const frame = await takeControlUiScreenshotFrame(page, form, [form], {
              animations: "disabled",
            });
            await writeFile(path.join(dir, name + ".png"), frame.png);
          }
        };
        const checkRowGuides = async () => {
          for (const selector of [
            ".workboard-board-draft__row-icon",
            ".settings-row__title, .settings-row__desc",
          ]) {
            const edges = await form
              .locator(selector)
              .evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().x));
            expect(edges.length).toBeGreaterThan(1);
            expect(Math.max(...edges) - Math.min(...edges)).toBeLessThanOrEqual(1);
          }
        };
        const save = form.getByRole("button", { name: "Save", exact: true });
        const done = form.locator('[data-column-id="done"]');
        await waitForControlUiProofSurface(form, [done, save]);
        await checkRowGuides();
        await capture("overview");
        expect(
          await form.getByRole("button", { name: "Close", exact: true }).evaluate(paint),
          "same mobile Details header button",
        ).toEqual(circlePaint);
        expect(
          await done.evaluate((el) => getComputedStyle(el.parentElement!).backgroundColor),
        ).toBe(groupPaint);
        expect(await form.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe(sheetPaint);
        expect(
          await save.evaluate((el) => {
            const r = el.getBoundingClientRect();
            return (
              document
                .elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
                ?.closest("button") === el
            );
          }),
        ).toBe(true);
        const checkSheet = async () => {
          const bounds = await form.boundingBox();
          const title = await page.locator(".workboard-page-title").boundingBox();
          const viewport = page.viewportSize();
          if (!bounds || !title || !viewport) {
            throw new Error("Missing editor or board bounds");
          }
          expect(bounds.y, "board title stays above the sheet").toBeGreaterThanOrEqual(
            title.y + title.height,
          );
          expect(bounds.x).toBe(0);
          expect(bounds.width).toBe(viewport.width);
          expect(bounds.y + bounds.height).toBeCloseTo(viewport.height, 0);
          expect(await page.locator("dialog[open]").count()).toBe(1);
          return bounds;
        };
        const initialBounds = await checkSheet();
        await done.tap();
        const back = form.getByRole("button", { name: "Back", exact: true });
        const label = form.getByRole("textbox", { name: "Column label" });
        await label.waitFor();
        expect(await back.evaluate(paint)).toEqual(circlePaint);
        expect(
          await form.getByRole("button", { name: "Close", exact: true }).evaluate(paint),
        ).toEqual(circlePaint);
        expect(await form.boundingBox()).toEqual(initialBounds);
        expect(await form.getByRole("button", { name: "Add column" }).isVisible()).toBe(false);
        await capture("column");
        await label.fill("Finished");
        await back.tap();
        expect(await done.textContent()).toContain("Finished");
        expect(await done.evaluate((el) => el === document.activeElement)).toBe(true);
        await page.setViewportSize({ width: 320, height: 568 });
        const narrowBounds = await checkSheet();
        await checkRowGuides();
        await capture("narrow");
        await form.getByRole("button", { name: "Board appearance" }).tap();
        const blue = form.getByRole("button", { name: "Blue", exact: true });
        expect(await checkSheet()).toEqual(narrowBounds);
        await capture("appearance");
        await blue.tap();
        expect(await blue.getAttribute("aria-pressed")).toBe("true");
        await back.tap();
        await form.getByRole("button", { name: "Add column" }).tap();
        await label.fill("Review");
        await back.tap();
        await save.tap();
        const description = form.getByRole("textbox", { name: "Description" });
        await description.waitFor();
        await form.getByRole("alert").waitFor();
        expect(await gateway.getRequests("workboard.boards.upsert")).toHaveLength(0);
        await capture("required-column-description");
        await description.fill("Waiting for review");
        await expect.poll(() => form.getByRole("alert").count()).toBe(0);
        await form.getByRole("combobox", { name: "Position" }).selectOption("2");
        await back.tap();
        await expect
          .poll(() => form.locator("[data-column-id] .settings-row__title").allTextContents())
          .toEqual(["Working", "Review", "Finished"]);
        await form.getByRole("button", { name: /Review Waiting/ }).tap();
        await form.getByRole("button", { name: "Remove column" }).tap();
        expect(await form.locator('[data-column-id^="column-"]').count()).toBe(0);
        await form.getByRole("combobox", { name: /Unmatched sessions/ }).selectOption("working");
        expect(await checkSheet()).toEqual(narrowBounds);
        expect(await form.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
        await save.tap();
        const update = await gateway.waitForRequest("workboard.sessionsBoard.update");
        await form.waitFor({ state: "detached" });
        expect(await gateway.getRequests("workboard.boards.upsert")).toHaveLength(1);
        expect(await gateway.getRequests("workboard.sessionsBoard.update")).toHaveLength(1);
        expect(update.params).toMatchObject({
          patch: {
            columns: [
              { ...columns[0], fallback: true },
              { ...columns[1], label: "Finished", fallback: false },
            ],
          },
        });
      },
    );
  });
});
