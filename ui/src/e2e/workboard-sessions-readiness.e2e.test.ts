import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { WorkboardSessionsBoardRead } from "@openclaw/workboard-contract";
import { expect, it } from "vitest";
import { createControlUiE2eArtifactDir } from "../test-helpers/control-ui-e2e-artifacts.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { installNativePluginMockGateway } from "../test-helpers/control-ui-plugin-e2e.ts";
import { workboardUi } from "../test-helpers/control-ui-workboard-fixture.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { installWorkboardPage } from "./workboard-page.test-support.ts";
const suite = createControlUiE2eSuite({
  name: "Sessions board result readiness",
  startServerBeforeBrowser: true,
});
suite.define(() => {
  it("wraps long people and board filters without hiding either selected name", async () => {
    await suite.withPage(
      {
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
        locale: "en-US",
        serviceWorkers: "block",
      },
      async ({ page }) => {
        const columns: WorkboardSessionsBoardRead["columns"] = [
          {
            id: "working",
            label: "Working",
            description: "Active print reviews",
            match: { run: ["active"] },
          },
          { id: "done", label: "Done", description: "Completed print reviews", fallback: true },
        ];
        const board = {
          id: "sessions",
          name: "Gallery print reviews",
          kind: "sessions",
          sessions: { columns },
          createdAt: 1,
          updatedAt: 1,
        };
        const boards = [{ ...board, total: 0, active: 0, archived: 0, byStatus: {} }];
        const person = {
          identity: { type: "profile", id: "print-reviewer" },
          label: "Morgan · Exhibition accessibility and bilingual print review",
          sessionCount: 1,
        };
        await installNativePluginMockGateway(page, {
          ...workboardUi,
          methodResponses: {
            "workboard.boards.list": { boards },
            "workboard.cards.list": { boards, cards: [] },
            "workboard.cards.diagnostics.refresh": { diagnostics: [], count: 0 },
            "workboard.sessionsBoard.read": {
              board,
              columns,
              sessions: [],
              total: 0,
              people: [person],
              revision: {
                epoch: "gallery",
                revision: 1,
                boardId: "sessions",
                scope: "print-reviews",
              },
            },
          },
        });
        await page.goto(suite.server.baseUrl + "workboard/sessions");
        const toolbar = page.locator(".workboard-sessions .workboard-toolbar");
        const boardPicker = toolbar.getByRole("button", {
          name: "Filter by board: Gallery print reviews",
        });
        const peoplePicker = toolbar.getByRole("button", { name: /^People filter:/ });
        await expect.poll(() => peoplePicker.isEnabled()).toBe(true);
        const top = (el: Element) => el.getBoundingClientRect().top;
        expect(await peoplePicker.evaluate(top)).toBeCloseTo(await boardPicker.evaluate(top), 0);
        await peoplePicker.tap();
        await page.getByRole("option", { name: person.label, exact: true }).tap();
        // oxlint-disable-next-line unicorn/prefer-dom-node-text-content -- innerText proves the rendered visible text.
        await expect.poll(() => peoplePicker.innerText()).toBe(person.label);
        expect(await peoplePicker.evaluate(top)).toBeGreaterThan(
          await boardPicker.evaluate((el) => el.getBoundingClientRect().bottom),
        );
        for (const picker of [boardPicker, peoplePicker]) {
          expect(
            await picker
              .locator(".picker-select__label")
              .evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
          ).toBe(true);
        }
      },
    );
  });
  it("does not count unread sessions as empty before the first result or a changed people view", async () => {
    await suite.withPage(
      { viewport: { width: 1280, height: 900 }, locale: "en-US", serviceWorkers: "block" },
      async ({ page }) => {
        const dir =
          process.env.OPENCLAW_CAPTURE_UI_PROOF === "1"
            ? createControlUiE2eArtifactDir("sessions-board-readiness")
            : null;
        const result: WorkboardSessionsBoardRead = {
          board: {
            id: "sessions",
            name: "Team sessions",
            kind: "sessions",
            createdAt: 1,
            updatedAt: 1,
            sessions: {
              columns: [
                {
                  id: "working",
                  label: "Working",
                  description: "Active work",
                  match: { run: ["active"] },
                },
                { id: "done", label: "Done", description: "Completed work", fallback: true },
              ],
            },
          },
          columns: [],
          sessions: [
            {
              key: "agent:main:review",
              sessionId: "review",
              agentId: "main",
              label: "Review release",
              run: "active",
              pullRequests: [],
              archived: false,
              lastActivityAt: 1,
              columnId: "working",
              source: "state",
              reason: "Active run",
            },
          ],
          total: 1,
          people: [],
        };
        result.columns = result.board.sessions.columns;
        const board = { ...result.board, total: 0, active: 0, archived: 0, byStatus: {} };
        const gateway = await installWorkboardPage(page, suite.server.baseUrl, "sessions", {
          "workboard.boards.list": { boards: [board] },
          "workboard.cards.list": { boards: [board], cards: [] },
          "workboard.sessionsBoard.read": {
            ...result,
            revision: { epoch: "audit", revision: 1, boardId: "sessions", scope: "everyone" },
          },
        });
        await page.goto(suite.server.baseUrl + "new");
        const boardLink = page
          .locator('[data-sidebar-entry="plugin:workboard/board-sessions"]')
          .getByRole("link", { name: "Team sessions", exact: true });
        await boardLink.waitFor();
        let after = await gateway.deferNext("workboard.sessionsBoard.read");
        await boardLink.click();
        await gateway.waitForRequest("workboard.sessionsBoard.read", { after });
        const surface = page.locator(".workboard-sessions");
        const empty = surface.locator(".workboard-sessions__empty");
        const counts = surface.locator(".workboard-column__count");
        await surface.getByText("Loading sessions…", { exact: true }).waitFor();
        expect.soft(await empty.count(), "initial pending must not imply empty").toBe(0);
        expect.soft(await counts.count(), "initial pending counts").toBe(0);
        await gateway.rejectDeferred("workboard.sessionsBoard.read", {
          code: "UNAVAILABLE",
          message: "Session board unavailable",
        });
        await surface.getByRole("alert").waitFor();
        if (dir) {
          const frame = await takeControlUiScreenshotFrame(
            page,
            surface,
            [surface.getByRole("alert")],
            { animations: "disabled" },
          );
          await writeFile(path.join(dir, "first-failure.png"), frame.png);
        }
        expect.soft(await empty.count(), "first failure must not imply empty").toBe(0);
        after = (await gateway.getRequests("workboard.sessionsBoard.read")).length;
        await page.locator('[data-sidebar-entry="route:sessions"] a').click();
        await surface.waitFor({ state: "hidden" });
        await boardLink.click();
        await gateway.waitForRequest("workboard.sessionsBoard.read", { after });
        await surface.getByRole("button", { name: "Review release", exact: true }).waitFor();
        after = await gateway.deferNext("workboard.sessionsBoard.read");
        await surface.locator(".workboard-people-filter .picker-select__trigger").click();
        await surface.getByRole("option", { name: "Involving me", exact: true }).click();
        const changed = await gateway.waitForRequest("workboard.sessionsBoard.read", { after });
        expect(changed.params).toMatchObject({ view: { involvingMe: true } });
        expect
          .soft(await empty.count(), "changed people view pending must not imply empty")
          .toBe(0);
        await gateway.rejectDeferred("workboard.sessionsBoard.read", {
          code: "UNAVAILABLE",
          message: "People view unavailable",
        });
        await surface.getByRole("alert").filter({ hasText: "People view unavailable" }).waitFor();
        if (dir) {
          const frame = await takeControlUiScreenshotFrame(
            page,
            surface,
            [surface.getByRole("alert")],
            {
              animations: "disabled",
            },
          );
          await writeFile(path.join(dir, "people-failure.png"), frame.png);
        }
        expect.soft(await empty.count(), "failed people view must not imply empty").toBe(0);
        await gateway.setMethodResponse("workboard.sessionsBoard.read", {
          ...result,
          sessions: [],
          total: 0,
          revision: { epoch: "audit", revision: 2, boardId: "sessions", scope: "everyone" },
        });
        await surface.locator(".workboard-people-filter .picker-select__trigger").click();
        await surface.getByRole("option", { name: "Everyone", exact: true }).click();
        await expect.poll(() => empty.count()).toBe(2);
        await expect.poll(() => surface.getByRole("alert").count()).toBe(0);
        for (const method of [
          "workboard.sessionsBoard.move",
          "workboard.sessionsBoard.update",
          "sessions.create",
        ]) {
          expect(await gateway.getRequests(method)).toHaveLength(0);
        }
      },
    );
  });
  it("shows which same-name person is selected and reads that profile on the current board", async () => {
    await suite.withPage({}, async ({ page }) => {
      const columns = [
        { id: "working", label: "Working", description: "Active work", match: { run: ["active"] } },
        { id: "done", label: "Done", description: "Other sessions", fallback: true },
      ];
      const board = {
        id: "reviews",
        name: "Design reviews",
        kind: "sessions",
        sessions: { columns },
      };
      const boards = [{ ...board, total: 0, active: 0, archived: 0, byStatus: {} }];
      const method = "workboard.sessionsBoard.read";
      const gateway = await installWorkboardPage(page, suite.server.baseUrl, board.id, {
        "workboard.boards.list": { boards },
        "workboard.cards.list": { boards, cards: [] },
        [method]: {
          board,
          columns,
          sessions: [],
          total: 0,
          people: ["p-east", "p-west"].map((id) => ({
            identity: { type: "profile", id },
            label: "Taylor Reed",
            sessionCount: 1,
          })),
          revision: { epoch: "design", revision: 1, boardId: board.id, scope: "all" },
        },
      });
      await page.goto(suite.server.baseUrl + "workboard/reviews");
      const picker = page.getByRole("button", { name: /^People filter:/ });
      for (const id of ["p-east", "p-west"]) {
        await picker.click();
        const label = `Taylor Reed (${id})`;
        const after = (await gateway.getRequests(method)).length;
        await page.getByRole("option", { name: label, exact: true }).click();
        const request = await gateway.waitForRequest(method, { after });
        expect(request.params).toEqual({
          boardId: board.id,
          view: { includePeople: true, agentId: "main", involvingProfileId: id },
        });
        await page.getByRole("button", { name: `People filter: ${label}`, exact: true }).waitFor();
      }
    });
  });
});
