import type { WorkboardBoardSummary, WorkboardCard } from "@openclaw/workboard-contract";
import type { Locator, Page } from "playwright";
import { expect, it } from "vitest";
import {
  createDefaultWorkboardSessionsBoardSpec,
  WORKBOARD_CHANGED_EVENT,
  WORKBOARD_STATUSES,
} from "../../../../packages/workboard-contract/src/index.js";
import { createControlUiE2eSuite } from "../../e2e/control-ui-e2e-suite.test-support.ts";
import { waitForControlUiProofSurface } from "../../test-helpers/control-ui-e2e-screenshot.ts";
import {
  controlUiSessionUrl,
  type MockGatewayControls,
} from "../../test-helpers/control-ui-e2e.ts";
import { installNativePluginMockGateway } from "../../test-helpers/control-ui-plugin-e2e.ts";
import { workboardUi } from "../../test-helpers/control-ui-workboard-fixture.ts";
import { openPicker } from "../../test-helpers/select-picker-e2e.ts";
import {
  button,
  configSnapshot,
  makeBoard,
  makeCard as card,
} from "./workboard.e2e.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Control UI Workboard mocked Gateway E2E" });

const viewport = { height: 1000, width: 2400 };
const withPage = (run: (page: Page) => Promise<void>) =>
  suite.withPage({ viewport, locale: "en-US", serviceWorkers: "block" }, ({ page }) => run(page));
async function openWorkboardFilters(page: Page): Promise<void> {
  const trigger = page.locator(".workboard-filter-trigger");
  const panel = page.locator(".workboard-filter-popover__panel");
  if (!(await panel.isVisible())) {
    await trigger.click();
    await expect.poll(() => trigger.getAttribute("aria-expanded")).toBe("true");
  }
  await panel.waitFor();
}

async function chooseWorkboardDisplayOption(page: Page, option: string) {
  await openWorkboardFilters(page);
  await page
    .getByRole("group", { name: "Empty columns", exact: true })
    .getByRole("button", { name: option, exact: true })
    .click();
}

async function openWorkboardBoardPicker(page: Page) {
  await openWorkboardFilters(page);
  const picker = page.locator("openclaw-select-picker").filter({
    has: page.getByRole("button", { name: /^Filter by board:/u }),
  });
  await openPicker(picker);
  return picker;
}

async function chooseWorkboardBoard(page: Page, boardId: string) {
  const picker = await openWorkboardBoardPicker(page);
  await picker.locator(`[role="option"][data-value="${boardId}"]`).click();
}

async function closeWorkboardFilters(page: Page) {
  const popover = page.locator(".workboard-filter-popover");
  if (await page.locator(".workboard-filter-popover__panel").isVisible()) {
    await popover.evaluate((element) => {
      (element as HTMLElement).hidePopover();
    });
    await expect.poll(() => page.locator(".workboard-filter-popover__panel").isHidden()).toBe(true);
  }
}

async function requestCount(gateway: MockGatewayControls, method: string): Promise<number> {
  return (await gateway.getRequests(method)).length;
}

function cardsListResponse(
  cards: WorkboardCard[],
  boards: WorkboardBoardSummary[] = [
    makeBoard("default", { total: cards.length, active: cards.length }),
  ],
) {
  return { boards, cards, statuses: WORKBOARD_STATUSES };
}

function installWorkboard(
  page: Page,
  cards: WorkboardCard[],
  extra: Parameters<typeof installNativePluginMockGateway>[1] = {},
) {
  return installNativePluginMockGateway(page, {
    ...workboardUi,
    ...extra,
    methodResponses: {
      "config.get": configSnapshot("workboard-e2e-config", true, 2),
      "workboard.cards.list": cardsListResponse(cards),
      ...extra.methodResponses,
    },
  });
}

function statusColumn(page: Page, status: string) {
  const statusClass = status.trim().toLowerCase().replaceAll(/\s+/gu, "-");
  return page.locator(`.workboard-column--${statusClass}`).first();
}

function cardInColumn(page: Page, status: string, title: string) {
  return statusColumn(page, status).locator(".workboard-card", { hasText: title }).first();
}

const style = (locator: Locator, property: string) =>
  locator.evaluate((element, key) => getComputedStyle(element).getPropertyValue(key), property);
const opacity = (locator: Locator) => style(locator, "opacity");
const width = (locator: Locator) =>
  locator.evaluate((element) => element.getBoundingClientRect().width);

async function clickCardAction(cardLocator: Locator, name: string) {
  await cardLocator.hover();
  await cardLocator.locator(".workboard-card__menu-trigger").click();
  await cardLocator
    .page()
    .getByRole("dialog", { name: "Card actions", exact: true })
    .getByRole("button", { name, exact: true })
    .click();
}

suite.define(() => {
  it("skips Workboard reads in session-only chat and loads the board after access changes", async () => {
    await withPage(async (page) => {
      await page.clock.install();
      const sessionKey = "agent:main:scope-reader";
      const board = makeBoard("release", { name: "Release planning" });
      const denial = {
        __mockError: { code: "FORBIDDEN", message: "missing scope: operator.read" },
      };
      const gateway = await installWorkboard(page, [], {
        sessionKey,
        operatorScopes: ["operator.sessions.read"],
        historyMessages: [
          { role: "assistant", content: [{ type: "text", text: "Shared discussion" }] },
        ],
        methodResponses: {
          "workboard.boards.list": denial,
          "workboard.cards.list": denial,
        },
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
      await page.getByText("Shared discussion", { exact: true }).waitFor();
      await gateway.waitForRequest("plugins.controlUi.report");
      await page.clock.runFor(60_000);
      expect(await requestCount(gateway, "workboard.boards.list")).toBe(0);
      expect(await requestCount(gateway, "workboard.cards.list")).toBe(0);

      await page.goto(suite.server.baseUrl + "workboard/release");
      await page.locator(".workboard-empty-state [role=status]").waitFor();
      expect(await requestCount(gateway, "workboard.boards.list")).toBe(0);
      expect(await requestCount(gateway, "workboard.cards.list")).toBe(0);
      await gateway.setMethodResponse("workboard.boards.list", { boards: [board] });
      await gateway.setMethodResponse("workboard.cards.list", cardsListResponse([], [board]));
      await gateway.setOperatorScopes(["operator.read", "operator.sessions.read"]);
      await gateway.closeLatest();
      await page.clock.runFor(5_000);
      await page.getByText("Release planning", { exact: true }).first().waitFor();
      expect(await requestCount(gateway, "workboard.boards.list")).toBeGreaterThan(0);
      expect(await requestCount(gateway, "workboard.cards.list")).toBeGreaterThan(0);
    });
  });

  it.each(["success", "failure"] as const)(
    "keeps a new card draft through dispatch %s",
    async (outcome) => {
      const dispatch = "workboard.cards.dispatch";
      const create = "workboard.cards.create";
      const title = "Write the rollout checklist";
      const status = outcome === "success" ? "todo" : "backlog";
      const boards = [makeBoard("release", { name: "Release planning", total: 1, active: 1 })];
      const metadata = { automation: { boardId: "release" } };
      const cards = [card({ id: "copy", title: "Review release notes", metadata })];
      await withPage(async (page) => {
        const gateway = await installWorkboard(page, cards, {
          methodResponses: {
            "workboard.boards.list": { boards },
            "workboard.cards.list": cardsListResponse(cards, boards),
            [create]: { card: card({ id: "checklist", title, metadata, status }) },
          },
        });
        await page.goto(suite.server.baseUrl + "workboard/release");
        await cardInColumn(page, "Todo", "Review release notes").waitFor();
        await gateway.deferNext(dispatch);
        const start = button(page, "Start agents");
        await start.click();
        await gateway.waitForRequest(dispatch);
        expect(await start.isDisabled()).toBe(true);
        await start.click({ force: true });
        const header = button(page, "New card");
        const column = page
          .getByRole("button", { name: "New card in Backlog", exact: true })
          .first();
        expect(await header.isEnabled()).toBe(true);
        expect(await column.isEnabled()).toBe(true);
        await (outcome === "success" ? header : column).click();
        const form = page.locator(".workboard-draft");
        const input = form.getByRole("textbox", { name: "Title" });
        const save = button(form, "Create");
        await input.fill(title);
        await input.press("Enter");
        expect(await save.isDisabled()).toBe(true);
        expect(await gateway.getRequests(create)).toHaveLength(0);
        expect(await gateway.getRequests(dispatch)).toHaveLength(1);
        if (outcome === "success") {
          await gateway.resolveDeferred(dispatch, { started: [] });
        } else {
          await gateway.rejectDeferred(dispatch, { message: "Dispatch unavailable" });
        }
        await expect.poll(() => save.isEnabled()).toBe(true);
        expect(await input.inputValue()).toBe(title);
        expect(await gateway.getRequests(create)).toHaveLength(0);
        await save.click();
        await cardInColumn(page, status, title).waitFor();
        expect(await gateway.getRequests(create)).toMatchObject([
          { params: { boardId: "release", title, status } },
        ]);
      });
    },
  );

  it("defers card refresh during edits while keeping catalog metadata live", async () => {
    const runningCard = card({
      id: "card-1",
      title: "Running task",
      status: "running",
    });
    const refreshed = {
      ...runningCard,
      title: "Refreshed task",
      updatedAt: runningCard.updatedAt + 1,
    };
    await withPage(async (page) => {
      await page.clock.install();
      const gateway = await installWorkboard(page, [runningCard]);
      await page.goto(suite.server.baseUrl + "workboard");
      const tile = cardInColumn(page, "Running", runningCard.title);
      await tile.waitFor();
      await clickCardAction(tile, "Edit card");
      const form = page.locator(".workboard-draft");
      await form.getByLabel("Notes").fill("Keep unfinished notes");
      const reads = await requestCount(gateway, "workboard.cards.list");
      const boardReads = await requestCount(gateway, "workboard.boards.list");
      const response = cardsListResponse([refreshed]);
      response.boards.push(makeBoard("live", { name: "Live metadata" }));
      await gateway.setMethodResponse("workboard.cards.list", response);
      await gateway.setMethodResponse("workboard.boards.list", { boards: response.boards });
      await gateway.deferNext("workboard.boards.list");
      await gateway.emitGatewayEvent(WORKBOARD_CHANGED_EVENT, {
        epoch: "refresh-proof",
        revision: 1,
      });
      await gateway.waitForRequest("workboard.boards.list", { after: boardReads });
      await gateway.resolveDeferred("workboard.boards.list");
      expect(await gateway.getRequests("workboard.cards.list")).toHaveLength(reads);
      expect(await form.getByLabel("Notes").inputValue()).toBe("Keep unfinished notes");
      expect(await tile.getByRole("heading", { includeHidden: true }).textContent()).toBe(
        runningCard.title,
      );
      expect(
        await page
          .getByRole("heading", { name: refreshed.title, exact: true, includeHidden: true })
          .count(),
      ).toBe(0);
      await gateway.deferNext("workboard.cards.list");
      await button(form.locator(":scope > .workboard-modal__actions"), "Cancel").click();
      await button(page.locator(".workboard-discard"), "Discard").click();
      await gateway.waitForRequest("workboard.cards.list", { after: reads });
      const picker = await openWorkboardBoardPicker(page);
      await expect
        .poll(() => picker.getByRole("option", { name: /Live metadata/u }).count())
        .toBe(1);
      await picker.locator(".picker-select__trigger").click();
      await picker.locator(".picker-select__menu").waitFor({ state: "hidden" });
      await closeWorkboardFilters(page);
      await gateway.resolveDeferred("workboard.cards.list");
      await cardInColumn(page, "Running", refreshed.title).waitFor();
      const finalReads = await requestCount(gateway, "workboard.cards.list");
      await page.clock.fastForward(1_250);
      expect(await gateway.getRequests("workboard.cards.list")).toHaveLength(finalReads);
    });
  });

  it("keeps read-only cards inspectable without mutation controls", async () => {
    const runningCard = card({ id: "read-only", title: "Inspect only", status: "running" });
    await withPage(async (page) => {
      await installWorkboard(page, [runningCard], {
        operatorScopes: ["operator.read"],
      });
      const boardUrl = `${suite.server.baseUrl}workboard?agent=main&p.filter=mine`;
      await page.goto(boardUrl);
      const tile = cardInColumn(page, "Running", runningCard.title);
      await tile.click();
      await page.waitForURL(`${boardUrl}&p.cardId=${runningCard.id}`);
      await page.reload();
      await page.locator(".workboard-detail").getByText(runningCard.title).waitFor();
      const readOnlyDetail = page.locator(".workboard-detail");
      for (const name of [/^Status:/u, "Edit card", "Archive card", "Delete card"]) {
        expect(await readOnlyDetail.getByRole("button", { name }).count()).toBe(0);
      }
      expect(await page.locator(".workboard-detail__note").count()).toBe(0);
      expect(await page.getByRole("button", { name: /Add note/u }).count()).toBe(0);
      await button(readOnlyDetail, "Close").click();
      await page.waitForURL(boardUrl);
      await page.reload();
      await tile.waitFor();
      expect(await readOnlyDetail.count()).toBe(0);
    });
  });

  it("keeps the linked session name and status readable with mobile card actions", async () => {
    const sessionKey = "agent:main:pilot-review";
    const sessionName = "Atlas pilot review";
    const linked = card({
      id: "pilot",
      title: "Review pilot release notes",
      agentId: "main",
      sessionKey,
    });
    await suite.withPage(
      { hasTouch: true, viewport: { width: 390, height: 844 } },
      async ({ page }) => {
        await installWorkboard(page, [linked], {
          methodResponses: {
            "sessions.list": {
              ts: 1,
              count: 1,
              defaults: {},
              sessions: [
                { key: sessionKey, displayName: sessionName, kind: "direct", status: "running" },
              ],
            },
            "workboard.cards.get": { card: linked, events: [], notes: [] },
          },
        });
        await page.goto(suite.server.baseUrl + "workboard");
        await cardInColumn(page, "Todo", linked.title).click();
        const overview = page.getByRole("tabpanel", { name: "Overview" });
        await button(overview, "Stop session").click({ trial: true });
        await button(overview, "Open session").click({ trial: true });
        for (const text of [sessionName, "Active run in progress"]) {
          const lines = await overview.getByText(text, { exact: true }).evaluate((element) => {
            const range = document.createRange();
            range.selectNodeContents(element);
            return new Set(Array.from(range.getClientRects(), (rect) => rect.top)).size;
          });
          expect(lines, text).toBe(1);
        }
      },
    );
  });

  it("keeps card titles visible when a column overflows its height", async () => {
    const overflowTitle = (index: number) =>
      `Overflowing backlog card ${index + 1} with a long title that wraps onto two lines`;
    const crowdedCards = Array.from({ length: 8 }, (_, index) =>
      card({ id: `overflow-${index}`, title: overflowTitle(index), position: 1000 + index }),
    );
    await withPage(async (page) => {
      await installWorkboard(page, crowdedCards);
      await page.setViewportSize({ height: 720, width: 1400 });
      await page.goto(`${suite.server.baseUrl}workboard`);
      const column = statusColumn(page, "Todo");
      await column.waitFor();
      await cardInColumn(page, "Todo", overflowTitle(0)).waitFor();

      const titleHeights = await column
        .locator(".workboard-card h3")
        .evaluateAll((titles) => titles.map((title) => title.getBoundingClientRect().height));
      expect(titleHeights).toHaveLength(crowdedCards.length);
      for (const height of titleHeights) {
        // Squeezed implicit grid rows previously collapsed the line-clamped title to 0px.
        expect(height).toBeGreaterThan(0);
      }

      const columnScrolls = await column
        .locator(".workboard-column__cards")
        .evaluate((cards) => cards.scrollHeight > cards.clientHeight + 1);
      expect(columnScrolls).toBe(true);
    });
  });

  it("collapses empty stages into rails without squeezing active columns", async () => {
    const reviewCard = card({ id: "review", status: "review", title: "Review work" });
    const doneCard = card({ id: "done", status: "done", title: "Completed work" });
    await withPage(async (page) => {
      const gateway = await installWorkboard(page, [reviewCard, doneCard], {
        methodResponses: {
          "workboard.cards.move": { card: { ...reviewCard, status: "ready" } },
        },
      });
      await page.setViewportSize({ height: 760, width: 1200 });
      await page.goto(`${suite.server.baseUrl}workboard`);
      await page.locator(".workboard-column--review .workboard-card").waitFor();

      const reviewColumn = statusColumn(page, "Review");
      const reviewHeader = reviewColumn.locator(".workboard-column__header");
      const collapseButton = reviewHeader.getByRole("button", { name: "Collapse Review column" });
      expect(await opacity(collapseButton)).toBe("0");
      for (const [action, expected] of [
        [() => collapseButton.focus(), "1"],
        [() => collapseButton.blur(), "0"],
        [() => reviewHeader.hover(), "1"],
      ] as const) {
        await action();
        await expect.poll(() => opacity(collapseButton)).toBe(expected);
      }

      await chooseWorkboardDisplayOption(page, "Collapse empty");
      const readyColumn = statusColumn(page, "ready");
      await readyColumn.getByRole("button", { name: "Expand Ready column" }).waitFor();
      const collapsedWidth = await width(readyColumn);
      const reviewWidth = await width(reviewColumn);
      expect(collapsedWidth).toBeGreaterThanOrEqual(44);
      expect(collapsedWidth).toBeLessThanOrEqual(52);
      expect(reviewWidth).toBeGreaterThanOrEqual(262);

      const readyRail = readyColumn.locator(".workboard-column__rail");
      expect(await style(readyRail, "box-shadow")).toBe("none");

      await page.emulateMedia({ reducedMotion: "reduce" });
      expect(
        await Promise.all(
          ["collapse", "rail-icon"].map((part) =>
            style(page.locator(`.workboard-column__${part}`).first(), "transition-duration"),
          ),
        ),
      ).toEqual(["0s", "0s"]);
      await page.emulateMedia({ reducedMotion: "no-preference" });

      await page.getByRole("button", { name: "Expand Ready column" }).click();
      await expect
        .poll(() => statusColumn(page, "ready").getAttribute("class"))
        .not.toContain("workboard-column--collapsed");
      const expandedWidth = await width(readyColumn);
      expect(expandedWidth).toBeGreaterThanOrEqual(262);
      await page.getByRole("button", { name: "Collapse Ready column" }).click();

      await closeWorkboardFilters(page);
      await page
        .locator(".workboard-status-tabs")
        .getByRole("button", { name: "Review", exact: true })
        .click();
      const singleColumnBoard = page.locator(
        ".workboard-board--page.workboard-board--single-column",
      );
      const singleColumnGeometry = await singleColumnBoard.evaluate((board) => {
        const column = board.querySelector(".workboard-column") as HTMLElement;
        return {
          leftOffset: column.getBoundingClientRect().left - board.getBoundingClientRect().left,
          columnWidth: column.getBoundingClientRect().width,
        };
      });
      expect(singleColumnGeometry.columnWidth).toBeCloseTo(reviewWidth, 0);
      expect(singleColumnGeometry.leftOffset).toBeCloseTo(0, 0);
      await page
        .locator(".workboard-status-tabs")
        .getByRole("button", { name: "All", exact: true })
        .click();
      await closeWorkboardFilters(page);
      // Clear the single-column view's retained scroll offset so both drag endpoints are visible.
      const board = page.locator(".workboard-board--page");
      await board.evaluate((element) => element.scrollTo({ left: 0, behavior: "instant" }));
      await expect.poll(() => board.evaluate((element) => element.scrollLeft)).toBe(0);

      const moveCount = await requestCount(gateway, "workboard.cards.move");
      const dragged = reviewColumn.locator(".workboard-card");
      await dragged.dispatchEvent("dragstart");
      await expect.poll(() => opacity(dragged)).toBe("0.45");
      await dragged.dispatchEvent("dragend");
      await dragged.dragTo(readyRail);
      const moveRequest = await gateway.waitForRequest("workboard.cards.move", {
        after: moveCount,
      });
      expect(moveRequest.params).toMatchObject({ id: reviewCard.id, status: "ready" });

      await page.setViewportSize({ height: 760, width: 700 });
      const backlogColumn = statusColumn(page, "backlog");
      const backlogRail = backlogColumn.getByRole("button", { name: "Expand Backlog column" });
      await backlogRail.scrollIntoViewIfNeeded();
      await backlogRail.focus();
      await page.keyboard.press("Enter");
      const collapseBacklog = backlogColumn.getByRole("button", {
        name: "Collapse Backlog column",
      });
      await expect.poll(() => collapseBacklog.isVisible()).toBe(true);
      await expect
        .poll(() =>
          backlogColumn.getByRole("button", { name: "New card in Backlog" }).last().isVisible(),
        )
        .toBe(true);
      await collapseBacklog.click();
      await expect.poll(() => backlogRail.isVisible()).toBe(true);
    });
  });

  it("keeps touch collapse controls visible and at least 44px", async () => {
    await suite.withPage({ hasTouch: true }, async ({ page }) => {
      await installWorkboard(page, [
        card({ id: "touch-review-card", status: "review", title: "Review on touch" }),
      ]);
      await page.setViewportSize({ height: 844, width: 390 });
      await page.goto(`${suite.server.baseUrl}workboard`);

      const collapseButton = page.getByRole("button", { name: "Collapse Review column" });
      await collapseButton.waitFor();
      await waitForControlUiProofSurface(collapseButton, []);
      const touchGeometry = await collapseButton.evaluate((element) => {
        const bounds = element.getBoundingClientRect();
        return {
          height: bounds.height,
          opacity: getComputedStyle(element).opacity,
          width: bounds.width,
        };
      });
      expect(touchGeometry.opacity).toBe("1");
      expect(touchGeometry.width).toBeGreaterThanOrEqual(44);
      expect(touchGeometry.height).toBeGreaterThanOrEqual(44);
    });
  });

  it("places a dropped session immediately and distinguishes rejection from a failed refresh", async () => {
    await withPage(async (page) => {
      const board = makeBoard("sessions", {
        kind: "sessions",
        name: "Team sessions",
        sessions: {
          columns: [
            {
              id: "working",
              label: "Working",
              description: "Active sessions",
              match: { run: ["active"] },
            },
            { id: "review", label: "Review", description: "Ready for review", fallback: true },
          ],
        },
      });
      const row = {
        key: "agent:main:review",
        sessionId: "review",
        agentId: "main",
        label: "Review navigation",
        run: "active",
        archived: false,
        pullRequests: [],
        lastActivityAt: Date.now(),
        columnId: "working",
        source: "state",
        reason: "Active run",
      };
      const boardRead = { board, columns: board.sessions!.columns, sessions: [row], people: [] };
      const read = "workboard.sessionsBoard.read";
      const move = "workboard.sessionsBoard.move";
      const gateway = await installWorkboard(page, [], {
        methodResponses: {
          "workboard.boards.list": { boards: [board] },
          "workboard.cards.list": cardsListResponse([], [board]),
          [read]: boardRead,
        },
      });
      await page.goto(suite.server.baseUrl + "workboard/sessions");
      const working = page.locator('[data-session-column="working"]');
      const review = page.locator('[data-session-column="review"]');
      const tile = ".workboard-session-tile";
      await gateway.deferNext(move);
      await working.locator(tile).dragTo(review.getByRole("heading"));
      expect((await gateway.waitForRequest(move)).params).toEqual({
        boardId: board.id,
        sessionKey: row.key,
        columnId: "review",
      });
      await expect.poll(() => review.locator(tile).getAttribute("aria-busy")).toBe("true");
      await gateway.rejectDeferred(move, { message: "Placement was not saved" });
      await working.locator(tile).waitFor();
      await page.getByRole("alert").filter({ hasText: "Placement was not saved" }).waitFor();
      await gateway.deferNext(read);
      const reads = await requestCount(gateway, read);
      const placement = {
        key: row.key,
        sessionId: row.sessionId,
        columnId: "review",
        source: "operator",
        reason: "Moved by operator",
      };
      await gateway.setMethodResponse(move, {
        ...boardRead,
        sessions: [{ ...row, ...placement }],
        placement,
      });
      await working.locator(tile).dragTo(review.getByRole("heading"));
      await gateway.waitForRequest(read, { after: reads });
      await gateway.rejectDeferred(read, { message: "Refresh unavailable" });
      await page.getByRole("alert").filter({ hasText: "Refresh unavailable" }).waitFor();
      await review.getByRole("button", { name: row.label }).click();
      await expect.poll(() => new URL(page.url()).pathname).toContain("/chat");
    });
  });

  it("keeps a saved session outside the move response page in its new column", async () => {
    await withPage(async (page) => {
      const spec = createDefaultWorkboardSessionsBoardSpec();
      const board = makeBoard("sessions", { kind: "sessions", sessions: spec });
      const row = {
        key: "agent:main:older",
        sessionId: "older",
        agentId: "main",
        label: "Review older changes",
        run: "active" as const,
        archived: false,
        pullRequests: [],
        lastActivityAt: Date.now() - 1000,
        columnId: "working",
        source: "state" as const,
        reason: "Active run",
      };
      const boardRead = { board, columns: spec.columns, sessions: [row], people: [] };
      const firstPage = Array.from({ length: 100 }, (_, index) => ({
        ...row,
        key: `agent:main:newer-${index}`,
        sessionId: `newer-${index}`,
      }));
      const read = "workboard.sessionsBoard.read";
      const move = "workboard.sessionsBoard.move";
      const gateway = await installWorkboard(page, [], {
        methodResponses: {
          "workboard.boards.list": { boards: [board] },
          "workboard.cards.list": cardsListResponse([], [board]),
          [read]: boardRead,
        },
      });
      await page.goto(suite.server.baseUrl + "workboard/sessions");
      const filter = page.locator(".workboard-people-filter");
      await openPicker(filter);
      const reads = await requestCount(gateway, read);
      await filter.locator('[role="option"][data-value="me"]').click();
      await gateway.waitForRequest(read, { after: reads });
      const tile = page.locator('[data-session-key="agent:main:older"]');

      for (const columnId of ["done", "working"]) {
        const { key, sessionId } = row;
        await gateway.setMethodResponse(move, {
          ...boardRead,
          sessions: firstPage,
          total: 101,
          nextCursor: firstPage.at(-1)!.key,
          placement: { key, sessionId, columnId, source: "operator", reason: "Moved by operator" },
        });
        const column = page.locator(`[data-session-column="${columnId}"]`);
        await gateway.deferNext(read);
        const beforeRead = await requestCount(gateway, read);
        const beforeMove = await requestCount(gateway, move);
        await tile.dragTo(column.getByRole("heading"));
        expect((await gateway.waitForRequest(move, { after: beforeMove })).params).toEqual({
          boardId: board.id,
          sessionKey: key,
          columnId,
        });
        expect((await gateway.waitForRequest(read, { after: beforeRead })).params).toEqual({
          boardId: board.id,
          view: { includePeople: true, agentId: "main", involvingMe: true },
        });
        await gateway.rejectDeferred(read, { message: "Refresh unavailable" });
        await page.getByRole("alert").filter({ hasText: "Refresh unavailable" }).waitFor();
        await expect.poll(() => tile.getAttribute("aria-busy")).toBeNull();
        expect(await column.getByRole("button", { name: row.label }).count()).toBe(1);
        expect(await tile.getAttribute("title")).toBeNull();
        expect(
          await tile.getByRole("button", { name: row.label }).getAttribute("aria-description"),
        ).toContain("Moved by operator");
        expect(await page.locator(".workboard-session-tile").count()).toBe(1);
      }

      await gateway.setMethodResponse(read, {
        ...boardRead,
        sessions: [
          { ...row, columnId: "done", label: "Review complete", reason: "New session facts" },
        ],
      });
      await gateway.emitGatewayEvent(WORKBOARD_CHANGED_EVENT, {
        epoch: "refresh-proof",
        revision: 1,
        sessionsRevision: 1,
      });
      await page
        .locator('[data-session-column="done"]')
        .getByRole("button", { name: "Review complete" })
        .waitFor();
      expect(
        await tile
          .getByRole("button", { name: "Review complete" })
          .getAttribute("aria-description"),
      ).toContain("New session facts");
    });
  });

  it("replaces the URL when selecting boards without adding history", async () => {
    const boards = [makeBoard("default"), makeBoard("ops", { name: "Operations" })];
    await withPage(async (page) => {
      await installWorkboard(page, [], {
        methodResponses: {
          "workboard.boards.list": { boards },
          "workboard.cards.list": cardsListResponse([], boards),
        },
      });
      await page.goto(suite.server.baseUrl + "workboard?board=ops&agent=main");
      await page.locator(".workboard-page-title", { hasText: "Operations" }).waitFor();
      await expect.poll(() => new URL(page.url()).pathname).toBe("/workboard/ops");
      expect(new URL(page.url()).searchParams.has("board")).toBe(false);
      const historyLength = await page.evaluate(() => history.length);
      for (const [id, pathname] of [
        ["__all__", "/workboard"],
        ["ops", "/workboard/ops"],
      ] as const) {
        await chooseWorkboardBoard(page, id);
        await expect.poll(() => new URL(page.url()).pathname).toBe(pathname);
        expect(new URL(page.url()).search).toBe("?agent=main");
      }
      expect(await page.evaluate(() => history.length)).toBe(historyLength);
    });
  });
});
