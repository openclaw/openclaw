import type { Locator, Page } from "playwright";
import { expect, it } from "vitest";
import { agentRoster } from "../../e2e/agent-roster.test-support.ts";
import { createControlUiE2eSuite } from "../../e2e/control-ui-e2e-suite.test-support.ts";
import { openSidebarPages } from "../../e2e/sidebar-customization.test-support.ts";
import { waitForControlUiRoute } from "../../test-helpers/control-ui-e2e.ts";
import { installNativePluginMockGateway } from "../../test-helpers/control-ui-plugin-e2e.ts";
import { workboardUi } from "../../test-helpers/control-ui-workboard-fixture.ts";
import {
  button,
  configSnapshot,
  expectFocus,
  makeBoard,
  makeCard,
} from "./workboard.e2e.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Control UI Workboard routing",
});

const withPage = (run: (page: Page) => Promise<void>) =>
  suite.withPage(
    { locale: "en-US", serviceWorkers: "block", viewport: { width: 1600, height: 1000 } },
    ({ page }) => run(page),
  );

const boards = [
  makeBoard("default"),
  makeBoard("ops", { name: "Operations", icon: "⚙", color: "#22c55e" }),
];

function installWorkboard(
  page: Page,
  extra: Parameters<typeof installNativePluginMockGateway>[1] = {},
) {
  return installNativePluginMockGateway(page, {
    ...workboardUi,
    sessions: [],
    ...extra,
    methodResponses: {
      "config.get": configSnapshot("workboard-routing-true"),
      "workboard.boards.list": { boards },
      "workboard.cards.list": { boards, cards: [], statuses: ["todo", "done"] },
      ...extra.methodResponses,
    },
  });
}

function boardEntry(page: Page) {
  return page.locator("openclaw-app-sidebar .sidebar-pages__entry").filter({
    has: page.locator('[data-sidebar-entry="plugin:workboard/board-ops"]'),
  });
}

function pinnedBoard(page: Page) {
  return page.locator(
    'openclaw-app-sidebar .sidebar-rail [data-sidebar-entry="plugin:workboard/board-ops"] a',
  );
}

function agentValue(picker: Locator) {
  return picker.evaluate((element) => (element as HTMLElement & { value: string }).value);
}

suite.define(() => {
  it("preserves pinned board destinations while showing the cached sidebar", async () => {
    await withPage(async (page) => {
      const sessionKey = "agent:main:board-review";
      const scenario = {
        sessions: [{ key: sessionKey, label: "Board review", kind: "direct", updatedAt: 1 }],
        sessionKey,
        authMode: "token" as const,
        presenceUsers: [{ id: "board-reviewer", self: true }],
      };
      await installWorkboard(page, scenario);
      const url = suite.server.baseUrl + "plugin?plugin=workboard&id=workboard#token=test-token";
      await page.goto(url);
      for (const key of ["workboard", "board-default", "board-ops"]) {
        const entry = page.locator(".sidebar-plugin-section .sidebar-pages__entry").filter({
          has: page.locator(`[data-sidebar-entry="plugin:workboard/${key}"]`),
        });
        await entry.hover();
        await button(entry, "Pin").click();
      }
      const selector = '.sidebar-rail [data-sidebar-entry^="plugin:workboard/"] a';
      const links = (tab: Page) =>
        tab.locator(selector).evaluateAll((items) =>
          items.map((item) => ({
            href: item.getAttribute("href"),
            current: item.getAttribute("aria-current"),
          })),
        );
      const live = await links(page);
      expect(live).toEqual(
        ["/workboard", "/workboard/default", "/workboard/ops"].map((href) => ({
          href,
          current: null,
        })),
      );
      await page.locator('.sidebar-rail [data-navigation-view="sessions"]').click();
      await page.waitForURL((location) => /^\/(?:chat|new)(?:\/|$)/u.test(location.pathname));
      const hasSavedOperationsPin = async () => {
        const result = <T>(request: IDBRequest<T>) =>
          new Promise<T>((resolve, reject) => {
            request.addEventListener("success", () => resolve(request.result));
            request.addEventListener("error", () =>
              reject(request.error ?? new Error("Sidebar snapshot read failed")),
            );
          });
        const db = await result(indexedDB.open("openclaw-chat-snapshots"));
        try {
          const rows: { model: { entries: string[] } }[] = await result(
            db.transaction("sidebarSnapshots").objectStore("sidebarSnapshots").getAll(),
          );
          return rows.some(({ model }) => model.entries.includes("plugin:workboard/board-ops"));
        } finally {
          db.close();
        }
      };
      await expect.poll(() => page.evaluate(hasSavedOperationsPin)).toBe(true);
      await page.waitForFunction(() =>
        Object.keys(localStorage).some((key) => key.startsWith("openclaw.control.bootRecord.v1:")),
      );
      const next = await page.context().newPage();
      const gateway = await installWorkboard(next, { ...scenario, heldMethods: ["connect"] });
      await next.goto(url);
      await gateway.waitForRequest("connect");
      await next
        .locator(
          'aside.sidebar[data-snapshot-state="cached"] .sidebar-rail [data-sidebar-entry="plugin:workboard/board-ops"] a',
        )
        .waitFor();
      expect(await links(next)).toEqual(live);
      if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
        await next.screenshot({
          path: suite.artifactDir + "/cached-boards.png",
          clip: { x: 0, y: 0, width: 580, height: 500 },
          animations: "disabled",
        });
      }
      await next
        .locator('.sidebar-rail [data-sidebar-entry="plugin:workboard/board-ops"] a')
        .click();
      await next.waitForURL((location) => location.pathname === "/workboard/ops");
      await expect
        .poll(async () =>
          (await links(next)).filter((item) => item.current === "page").map((item) => item.href),
        )
        .toEqual(["/workboard/ops"]);
      const pages = await openSidebarPages(next);
      const boardLinks = pages.locator('[data-sidebar-entry^="plugin:workboard/"] a');
      expect(
        await boardLinks.evaluateAll((items) =>
          Object.fromEntries(
            items.map((item) => [item.getAttribute("href"), item.getAttribute("aria-current")]),
          ),
        ),
      ).toEqual({ "/workboard": null, "/workboard/ops": "page" });
      await gateway.resolveDeferred("connect");
      await next.locator(".workboard-page-title", { hasText: "Operations" }).waitFor();
    });
  }, 120_000);

  it("follows a stale pinned board link", async () => {
    await withPage(async (page) => {
      const gateway = await installWorkboard(page);
      await page.goto(suite.server.baseUrl + "workboard");
      await boardEntry(page).hover();
      await button(boardEntry(page), "Pin").click();
      await pinnedBoard(page).waitFor();
      await page.goto(suite.server.baseUrl + "apps");
      const pinned = pinnedBoard(page);
      await pinned.waitFor();
      expect(new URL((await pinned.getAttribute("href")) ?? "", page.url()).pathname).toBe(
        "/workboard/ops",
      );
      const remaining = boards.filter((board) => board.id !== "ops");
      await gateway.setMethodResponse("workboard.boards.list", { boards: remaining });
      await gateway.setMethodResponse("workboard.cards.list", {
        boards: remaining,
        cards: [],
        statuses: ["todo", "done"],
      });
      await pinned.click();
      await gateway.waitForRequest("workboard.cards.list");
      await gateway.emitGatewayEvent("plugin.workboard.changed", {
        epoch: "board-removal",
        revision: 1,
      });
      await pinned.waitFor({ state: "detached" });
      await page.getByText("Board unavailable", { exact: true }).waitFor();
      const unavailableUrl = page.url();
      expect(new URL(unavailableUrl).pathname).toBe("/workboard/ops");
      expect(await page.getByRole("button", { name: "New card" }).count()).toBe(0);
      await page.getByRole("link", { name: "View all boards" }).click();
      await page.locator(".workboard-page-title", { hasText: "All boards" }).waitFor();
      expect(new URL(page.url()).pathname).toBe("/workboard");
      await page.goBack();
      await page.getByText("Board unavailable", { exact: true }).waitFor();
      expect(page.url()).toBe(unavailableUrl);
    });
  });

  it("keeps the board editable when a linked card is missing", async () => {
    await withPage(async (page) => {
      await installWorkboard(page);
      await page.goto(suite.server.baseUrl + "workboard/ops?p.cardId=missing");
      await page.getByText("Card unavailable", { exact: true }).waitFor();
      await page.locator(".workboard-page-title").hover();
      await button(page, "Edit board").click();
      await page.getByRole("dialog", { name: "Edit board", exact: true }).waitFor();
    });
  });

  it("renders board appearance and preserves scope on an unavailable board alias", async () => {
    await withPage(async (page) => {
      await installWorkboard(page);
      await page.goto(suite.server.baseUrl + "workboard/ops?agent=main");
      await page.locator(".workboard-page-title", { hasText: "Operations" }).waitFor();
      const glyph = page.locator(".workboard-board-glyph--header openclaw-appearance-glyph");
      await expect.poll(() => glyph.textContent()).toContain("⚙");
      await expect
        .poll(() => glyph.evaluate((element) => getComputedStyle(element).color))
        .toBe("rgb(34, 197, 94)");
      await page.goto(suite.server.baseUrl + "workboard?board=deleted&agent=main");
      await page.getByText("Board unavailable", { exact: true }).waitFor();
      expect(new URL(page.url()).pathname).toBe("/workboard/deleted");
      await page.getByRole("link", { name: "View all boards" }).click();
      await waitForControlUiRoute(page, {
        pathname: "/workboard",
        routeId: "workboard",
        search: "?agent=main",
      });
      await page.locator(".workboard-page-title", { hasText: "All boards" }).waitFor();
    });
  });

  it("creates cards for the selected named agent without hiding them", async () => {
    await withPage(async (page) => {
      const createdCard = makeCard({
        id: "writer-card",
        title: "Keep the writer task visible",
        agentId: "writer",
      });

      const gateway = await installWorkboard(page, {
        methodResponses: {
          "agents.list": agentRoster({ main: "Main", writer: "Writer" }, "main", "agent"),
        },
      });
      await page.goto(`${suite.server.baseUrl}workboard`);
      await gateway.waitForRequest("agents.list");

      const agentScope = page.locator(".workboard-agent-filter openclaw-agent-select");
      await agentScope.locator(".agent-select__trigger").click();
      const agentOptions = agentScope.locator(".agent-select__option[data-agent-option]");
      await expectFocus(agentScope.getByRole("listbox"));
      await expect
        .poll(() =>
          agentOptions
            .filter({ hasText: "Main" })
            .evaluate(
              (option) =>
                document.activeElement?.getAttribute("aria-activedescendant") === option.id,
            ),
        )
        .toBe(true);
      await agentOptions.filter({ hasText: "Writer" }).click();
      await expect.poll(() => agentValue(agentScope)).toBe("writer");
      await expect
        .poll(() => agentScope.locator(".agent-select__menu:popover-open").count())
        .toBe(0);

      await gateway.deferNext("workboard.cards.create");
      await page.getByRole("button", { name: /New card/u }).click();

      const createForm = page.locator(".workboard-draft");
      const draftAgent = createForm.locator(".workboard-agent-select openclaw-agent-select");
      await expect.poll(() => agentValue(draftAgent)).toBe("writer");
      await createForm.getByLabel("Title").fill(createdCard.title);
      await createForm.getByRole("button", { name: /^Create$/u }).click();

      const createRequest = await gateway.waitForRequest("workboard.cards.create");
      expect(createRequest.params).toMatchObject({
        agentId: "writer",
        title: createdCard.title,
      });
      expect(
        await createForm
          .locator("input:enabled, textarea:enabled, select:enabled, button:enabled")
          .count(),
      ).toBe(0);
      const dialog = page.getByRole("dialog", { name: "New card", exact: true });
      await page.keyboard.press("Escape");
      expect(await dialog.isVisible()).toBe(true);
      await dialog.click({ position: { x: 4, y: 4 } });
      expect(await dialog.isVisible()).toBe(true);
      await gateway.resolveDeferred("workboard.cards.create", { card: createdCard });

      await page.locator(".workboard-card", { hasText: createdCard.title }).waitFor();
    });
  });

  it("grows the scope trigger to contain a wrapped long agent ID", async () => {
    const prefix = "w".repeat(30);
    const longIdA = `${prefix}x${"w".repeat(32)}a`;
    const longIdB = `${prefix}y${"w".repeat(32)}a`;
    const longNameAgentId = "long-name-agent";
    const longDisplayName = "w".repeat(500);
    const longNameCard = makeCard({
      id: "long-name-card",
      title: "Long display name card",
      agentId: longNameAgentId,
    });
    expect(longIdA).toHaveLength(64);
    expect(longIdB).toHaveLength(64);
    await suite.withPage(
      {
        colorScheme: "light",
        locale: "en-US",
        serviceWorkers: "block",
        viewport: { width: 1600, height: 1000 },
      },
      async ({ page }) => {
        const gateway = await installWorkboard(page, {
          methodResponses: {
            "agents.list": agentRoster(
              {
                main: "Morgan",
                [longIdA]: "Operations reconciliation",
                [longIdB]: "Operations reconciliation",
                [longNameAgentId]: longDisplayName,
              },
              "main",
              "agent",
            ),
            "workboard.cards.list": { boards, cards: [longNameCard], statuses: ["todo", "done"] },
          },
        });
        await page.goto(`${suite.server.baseUrl}workboard`);
        await gateway.waitForRequest("agents.list");

        const agentScope = page.locator(".workboard-agent-filter openclaw-agent-select");
        const trigger = agentScope.locator(".agent-select__trigger");
        const options = agentScope.locator(".agent-select__option[data-agent-option]");
        const selectAgent = async (id: string, label: string) => {
          await trigger.click();
          await options.filter({ hasText: label }).click();
          await expect.poll(() => agentValue(agentScope)).toBe(id);
        };
        const measure = () =>
          agentScope.locator(".agent-select__label").evaluate((label) => {
            const triggerEl = label.closest("button");
            if (!triggerEl) {
              throw new Error("Missing trigger");
            }
            const labelRect = label.getBoundingClientRect();
            const triggerRect = triggerEl.getBoundingClientRect();
            const text = label.textContent ?? "";
            const node = label.firstChild;
            if (!node) {
              throw new Error("Missing label text");
            }
            const range = document.createRange();
            let glyphsOutsideLabel = 0;
            for (let index = 0; index < text.length; index += 1) {
              range.setStart(node, index);
              range.setEnd(node, index + 1);
              const rect = range.getBoundingClientRect();
              if (!rect.width && !rect.height) {
                continue;
              }
              if (rect.left < labelRect.left - 0.5 || rect.right > labelRect.right + 0.5) {
                glyphsOutsideLabel += 1;
              }
            }
            return {
              triggerHeight: triggerRect.height,
              labelHeight: labelRect.height,
              clientWidth: label.clientWidth,
              scrollWidth: label.scrollWidth,
              glyphsOutsideLabel,
              text,
            };
          });

        await selectAgent("main", "Morgan");
        const short = await measure();
        expect(short.triggerHeight).toBeGreaterThanOrEqual(25.5);
        expect(short.triggerHeight).toBeLessThan(27);
        expect(short.scrollWidth).toBeLessThanOrEqual(short.clientWidth);

        for (const [id, difference] of [
          [longIdA, "x"],
          [longIdB, "y"],
        ] as const) {
          await selectAgent(id, id);
          const wrapped = await measure();
          expect(wrapped.text).toContain(`(${id})`);
          expect(id[30]).toBe(difference);
          expect(wrapped.triggerHeight).toBeGreaterThan(short.triggerHeight + 20);
          expect(wrapped.labelHeight).toBeGreaterThan(short.labelHeight + 20);
          expect(wrapped.scrollWidth).toBeLessThanOrEqual(wrapped.clientWidth);
          expect(wrapped.glyphsOutsideLabel).toBe(0);
        }

        await page.setViewportSize({ width: 1280, height: 600 });
        await selectAgent(longNameAgentId, longDisplayName);
        const long = await measure();
        expect(long.triggerHeight).toBeGreaterThan(short.triggerHeight + 20);
        expect(long.triggerHeight).toBeLessThan(short.triggerHeight + 8 * short.labelHeight);
        expect(long.scrollWidth).toBeLessThanOrEqual(long.clientWidth);
        expect(long.glyphsOutsideLabel).toBe(0);
        const viewport = await page.locator(".workboard-board-viewport").boundingBox();
        expect(viewport?.height ?? 0).toBeGreaterThan(100);
        const card = page.locator(".workboard-card", { hasText: longNameCard.title });
        await card.waitFor();
        const cardBox = await card.boundingBox();
        expect(cardBox).not.toBeNull();
        expect(cardBox!.y + cardBox!.height).toBeLessThanOrEqual(
          viewport!.y + viewport!.height + 1,
        );

        await trigger.click();
        const longOption = options.filter({ hasText: longDisplayName });
        await longOption.waitFor();
        expect((await longOption.locator(".agent-select__option-label").textContent()) ?? "").toBe(
          longDisplayName,
        );
      },
    );
  });

  it("refreshes board navigation after browser Back retains an unfinished card draft", async () => {
    await withPage(async (page) => {
      const gateway = await installWorkboard(page);
      await page.goto(`${suite.server.baseUrl}workboard`);
      await boardEntry(page).hover();
      await button(boardEntry(page), "Pin").click();
      const pinned = pinnedBoard(page);
      await pinned.waitFor();
      await page.goto(`${suite.server.baseUrl}apps`);
      await pinned.click();
      await page.locator(".workboard-page-title", { hasText: "Operations" }).waitFor();
      await page.getByRole("button", { name: /New card/u }).click();
      await page.locator(".workboard-draft__title").fill("Keep this unfinished card");

      await page.goBack();
      await waitForControlUiRoute(page, { pathname: "/apps", routeId: "apps", search: "" });
      await page.locator(".workboard-draft").waitFor({ state: "detached" });
      const renamedBoards = boards.map((board) =>
        board.id === "ops" ? { ...board, name: "Renamed operations" } : board,
      );
      await gateway.setMethodResponse("workboard.cards.list", {
        boards: renamedBoards,
        cards: [],
        statuses: ["todo", "done"],
      });
      await gateway.setMethodResponse("workboard.boards.list", { boards: renamedBoards });
      await gateway.emitGatewayEvent("plugin.workboard.changed", {
        epoch: "workboard-draft-navigation",
        revision: 1,
      });
      await expect.poll(() => pinned.textContent()).toContain("Renamed operations");

      await page.goForward();
      await expect
        .poll(() => page.locator(".workboard-draft__title").inputValue())
        .toBe("Keep this unfinished card");
    });
  });

  it("hides Workboard navigation while the plugin is inactive", async () => {
    await suite.withPage({ serviceWorkers: "block" }, async ({ page }) => {
      const gateway = await installNativePluginMockGateway(page, {
        nativePlugins: [],
        sessions: [],
        methodResponses: {
          "config.get": configSnapshot("workboard-routing-false", false),
          "workboard.boards.list": { boards },
        },
      });
      await page.goto(`${suite.server.baseUrl}chat`);
      const sidebar = page.locator("openclaw-app-sidebar");
      await gateway.waitForRequest("config.get");
      await button(sidebar, "Pages").click();
      const pages = sidebar.locator(".sidebar-pages");
      await pages.waitFor();
      expect(await pages.getByRole("link", { name: "Workboard", exact: true }).count()).toBe(0);
      expect(await pages.locator('[data-sidebar-entry^="plugin:workboard/"]').count()).toBe(0);
      expect(
        await sidebar.locator('.sidebar-rail [data-sidebar-entry^="plugin:workboard/"]').count(),
      ).toBe(0);
      expect(await gateway.getRequests("workboard.boards.list")).toHaveLength(0);
    });
  });
});
