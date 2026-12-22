import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { Locator, Page } from "playwright";
import { expect, it } from "vitest";
import { makeBoard, makeCard } from "../pages/workboard/workboard.e2e.test-support.ts";
import { createControlUiE2eArtifactDir } from "../test-helpers/control-ui-e2e-artifacts.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { rasterizeProofAnnotations } from "../test-helpers/proof-annotations.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import {
  installEmptyBoard,
  installWorkboardPage,
  makeWorkingDoneColumns,
} from "./workboard-page.test-support.ts";
const suite = createControlUiE2eSuite({
  name: "Workboard board-editor error recovery",
  startServerBeforeBrowser: true,
});
async function capture(
  page: Page,
  surface: Locator,
  target: Locator,
  scope: string,
  text: string,
  scrollTo?: Locator,
) {
  if (process.env.OPENCLAW_CAPTURE_UI_PROOF !== "1") {
    return;
  }
  const dir = createControlUiE2eArtifactDir(scope);
  const frame = await takeControlUiScreenshotFrame(page, surface, [target], {
    elements: [target],
    animations: "disabled",
    scrollTo,
  });
  const viewport = page.viewportSize()!;
  const rect = frame.elements[0]!.bounds;
  const annotation = {
    viewport,
    scale: await page.evaluate(() => window.devicePixelRatio),
    annotations: [
      {
        kind: "outline" as const,
        rect,
        text,
        labelAt: {
          x: Math.max(8, Math.min(rect.x, viewport.width - 360)),
          y: rect.y + (rect.y + 120 < viewport.height ? 64 : -72),
        },
        color: "#fcd34d",
      },
    ],
  };
  await writeFile(path.join(dir, "after-clean.png"), frame.png);
  await writeFile(path.join(dir, "after-annotations.json"), JSON.stringify(annotation, null, 2));
  await writeFile(
    path.join(dir, "after-annotated.png"),
    await rasterizeProofAnnotations(suite.browser, { ...annotation, image: frame.png }),
  );
}

suite.define(() => {
  it.each([
    { kind: "cards", width: 1280, height: 1100 },
    { kind: "sessions", width: 1280, height: 1100 },
    { kind: "sessions", width: 390, height: 844 },
  ] as const)(
    "shows one actionable save rejection for a $kind board at $width pixels",
    async ({ kind, width, height }) => {
      await suite.withPage(
        { viewport: { width, height }, locale: "en-US", serviceWorkers: "block" },
        async ({ page }) => {
          const columns = makeWorkingDoneColumns();
          const board = {
            id: "ops",
            name: "Operations",
            kind,
            createdAt: 1,
            updatedAt: 1,
            total: 0,
            active: 0,
            archived: 0,
            byStatus: {},
            ...(kind === "sessions" ? { sessions: { columns } } : {}),
          };
          const gateway = await installEmptyBoard(page, suite.server.baseUrl, board, columns);
          await page.goto(suite.server.baseUrl + "workboard/ops");
          await page.locator(".workboard-page-title", { hasText: "Operations" }).waitFor();
          await page.locator(".workboard-page-title").hover();
          await page.getByRole("button", { name: "Edit board", exact: true }).click();
          const form = page.locator(".workboard-board-draft");
          await form.waitFor();
          const name = form.locator(".workboard-board-draft__name input");
          await name.fill("Reserved name");
          const after = await gateway.deferNext("workboard.boards.upsert");
          await form.getByRole("button", { name: "Save", exact: true }).click();
          const request = await gateway.waitForRequest("workboard.boards.upsert", { after });
          expect(request.params).toMatchObject({ id: "ops", name: "Reserved name" });
          await gateway.rejectDeferred("workboard.boards.upsert", {
            code: "workboard_error",
            message: "Board name is reserved",
          });
          const errors = page.getByRole("alert").filter({ hasText: "Board name is reserved" });
          await errors.first().waitFor();
          const dialog = page.getByRole("dialog", { name: "Edit board", exact: true });
          const actionToast = dialog.locator(
            "openclaw-toast-host .app-toast-lane--top-center [role=alert][data-active=true]",
          );
          expect(await actionToast.textContent()).toContain("Board name is reserved");
          expect(await errors.count()).toBe(1);
          expect(await page.locator("openclaw-toast-host").count()).toBe(1);
          expect(await name.inputValue()).toBe("Reserved name");
          expect(await form.getByRole("button", { name: "Save", exact: true }).isEnabled()).toBe(
            true,
          );
          if (kind === "cards") {
            expect(await page.locator(".workboard-main").getAttribute("aria-hidden")).toBe("true");
          }
          const saved = { ...board, name: "Release planning", updatedAt: 2 };
          await gateway.setMethodResponse("workboard.boards.upsert", { board: saved });
          await gateway.setMethodResponse("workboard.boards.list", { boards: [saved] });
          await gateway.setMethodResponse("workboard.cards.list", { boards: [saved], cards: [] });
          await name.fill(saved.name);
          const save = form.getByRole("button", { name: "Save", exact: true });
          await capture(
            page,
            dialog,
            actionToast,
            "board-editor-feedback-" + kind + "-" + width,
            "Shared action toast",
            save,
          );
          await save.click({ timeout: 1500 });
          await form.waitFor({ state: "detached" });
          await page.locator(".workboard-page-title", { hasText: saved.name }).waitFor();
          await errors.waitFor({ state: "hidden" });
          expect(await gateway.getRequests("workboard.boards.upsert")).toHaveLength(2);
        },
      );
    },
  );
  it("keeps retry visible with no card data, then announces a failed live refresh in arrivals", async () => {
    await suite.withPage(
      { viewport: { width: 1280, height: 1100 }, locale: "en-US", serviceWorkers: "block" },
      async ({ page }) => {
        const board = makeBoard("ops", { name: "Operations" });
        const card = makeCard({
          id: "review",
          title: "Review release checklist",
          metadata: { automation: { boardId: board.id } },
        });
        const method = "workboard.cards.list";
        const gateway = await installWorkboardPage(page, suite.server.baseUrl, board.id, {
          "workboard.boards.list": { boards: [board] },
          [method]: { __mockError: { code: "UNAVAILABLE", message: "Card inventory unavailable" } },
        });
        await page.goto(suite.server.baseUrl + "workboard/ops");
        const surface = page.locator(".workboard");
        const persistent = surface
          .getByRole("alert")
          .filter({ hasText: "Card inventory unavailable" });
        await persistent.waitFor();
        const retry = surface.getByRole("button", { name: "Retry", exact: true });
        expect(await retry.isVisible()).toBe(true);
        expect(await page.locator("openclaw-toast-host [role=alert]").count()).toBe(0);
        await capture(
          page,
          surface,
          persistent.locator(".."),
          "board-load-recovery",
          "Persistent error and retry",
        );
        await gateway.setMethodResponse(method, {
          boards: [board],
          cards: [card],
          statuses: ["todo"],
        });
        await retry.click();
        await page.getByText(card.title, { exact: true }).waitFor();
        await persistent.waitFor({ state: "detached" });

        const live = await gateway.deferNext(method);
        await gateway.emitGatewayEvent("plugin.workboard.changed", {
          epoch: "fixture",
          revision: 1,
        });
        await gateway.waitForRequest(method, { after: live });
        await gateway.rejectDeferred(method, {
          code: "UNAVAILABLE",
          message: "Board refresh unavailable",
        });
        const arrival = page
          .locator("openclaw-toast-host .app-toast-lane--top-right")
          .getByRole("alert")
          .filter({ hasText: "Board refresh unavailable" });
        await arrival.waitFor();
        expect(await page.getByText(card.title, { exact: true }).isVisible()).toBe(true);
        expect(
          await page.getByRole("alert").filter({ hasText: "Board refresh unavailable" }).count(),
        ).toBe(1);
        await capture(page, surface, arrival, "board-live-refresh", "Shared arrivals toast");
      },
    );
  });
});
