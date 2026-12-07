import { expect as browserExpect } from "playwright/test";
import { expect, it } from "vitest";
import {
  defaultControlUiFeatureMethods,
  installMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import { sessionRow } from "./chat-flow-fixtures.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Control UI session kinds" });

suite.define(() => {
  it("keeps the sessions header and one quiet control row usable on desktop", async () => {
    const width = 1440;
    await suite.withPage(
      { viewport: { width, height: 900 }, colorScheme: "dark" },
      async ({ page }) => {
        await installMockGateway(page);
        await page.goto(suite.server.baseUrl + "sessions");
        const header = page.locator(".sessions-hub-header");
        const title = header.getByRole("heading", { name: "Sessions", level: 1 });
        await title.waitFor({ state: "visible" });
        await expect
          .poll(() =>
            header.evaluate((element) => {
              const heading = element.querySelector(".page-title")?.getBoundingClientRect();
              const tabRow = element
                .querySelector(".hub-page-header__tabs")
                ?.getBoundingClientRect();
              return heading && tabRow
                ? {
                    visibleTitle: heading.width > 1 && heading.height > 1,
                    leftAligned: Math.abs(heading.left - tabRow.left) <= 1,
                    tabsBelowTitle: tabRow.top >= heading.bottom,
                  }
                : null;
            }),
          )
          .toEqual({ visibleTitle: true, leftAligned: true, tabsBelowTitle: true });

        const controls = page.locator(".sessions-controls");
        const searchBox = controls.getByRole("searchbox", { name: "Search sessions…" });
        const searchChats = controls.getByRole("button", { name: "Search chats" });
        const state = controls.getByRole("group", { name: "Session state" });
        const filter = controls.getByRole("button", { name: "Filters", exact: true });
        const select = controls.getByRole("button", { name: "Select", exact: true });
        const create = controls.getByRole("link", { name: "New session" });
        const ordered = [searchBox, state, filter, select, create];
        for (const control of [...ordered, searchChats]) {
          await control.waitFor({ state: "visible" });
        }
        expect(await controls.getByRole("button", { name: "Refresh" }).count()).toBe(0);
        expect(await create.getAttribute("href")).toContain("/new");
        const boxes = await Promise.all(
          ordered.map((control) =>
            control.evaluate((element) => ({
              left: element.getBoundingClientRect().left,
              top: element.getBoundingClientRect().top,
              background: getComputedStyle(element).backgroundColor,
            })),
          ),
        );
        for (let index = 1; index < boxes.length; index++) {
          expect(boxes[index - 1]!.left).toBeLessThan(boxes[index]!.left);
        }
        // One line; only the search well and the primary action carry a surface.
        expect(new Set(boxes.map((box) => Math.round(box.top / 20))).size).toBe(1);
        expect(boxes[0]!.background).not.toBe("rgba(0, 0, 0, 0)");
        expect(
          [boxes[1], boxes[2], boxes[3]].every((box) => box!.background === "rgba(0, 0, 0, 0)"),
        ).toBe(true);
        expect(boxes[4]!.background).not.toBe("rgba(0, 0, 0, 0)");
        // The search-in-chats trigger sits inside the search well.
        const [well, trigger] = await Promise.all([
          searchBox.boundingBox(),
          searchChats.boundingBox(),
        ]);
        expect(trigger!.x + trigger!.width).toBeLessThanOrEqual(well!.x + well!.width);
        expect(await page.locator("table, .data-table-pagination").count()).toBe(0);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
          width,
        );

        await searchChats.click();
        const transcriptInput = page.getByRole("searchbox", { name: "Search chats" });
        await transcriptInput.waitFor();
        await transcriptInput.press("Escape");
        await filter.click();
        const popover = page.locator(".sessions-filter-popover:popover-open");
        await popover.waitFor();
        await expect.poll(() => popover.getAttribute("data-phase")).toBe("open");
        await browserExpect(
          popover.getByRole("checkbox", { name: "Unknown sender" }),
        ).not.toBeChecked();
        await browserExpect(
          popover.getByRole("checkbox", { name: "Global session" }),
        ).toBeChecked();
        // Window settings stay folded under More until changed.
        await browserExpect(popover.getByLabel("Limit", { exact: true })).toBeHidden();
        await popover.getByRole("button", { name: "Refresh" }).waitFor();
        await page.keyboard.press("Escape");
        await create.click();
        await expect.poll(() => new URL(page.url()).pathname).toBe("/new");
      },
    );
  });

  // Narrow phones drop the big title but keep the heading for assistive tech.
  it.each([390, 620])("keeps the phone list controls usable at %i px", async (width) => {
    await suite.withPage(
      { viewport: { width, height: 900 }, colorScheme: "dark" },
      async ({ page }) => {
        await installMockGateway(page, {
          featureMethods: [...defaultControlUiFeatureMethods, "agents.list"],
          methodResponses: {
            "agents.list": {
              defaultId: "main",
              mainKey: "main",
              scope: "per-sender",
              agents: ["Main", "Reviewer"].map((name) => ({
                id: name.toLowerCase(),
                identity: { name },
                name,
              })),
            },
          },
        });
        await page.goto(suite.server.baseUrl + "sessions");
        const title = page
          .locator(".sessions-hub-header")
          .getByRole("heading", { name: "Sessions", level: 1 });
        await title.waitFor({ state: "attached" });
        expect(await title.evaluate((heading) => heading.getBoundingClientRect().width > 1)).toBe(
          false,
        );

        const controls = page.locator(".sessions-controls");
        const searchBox = controls.getByRole("searchbox", { name: "Search sessions…" });
        const searchChats = controls.getByRole("button", { name: "Search chats" });
        const filter = controls.getByRole("button", { name: "Filters", exact: true });
        const select = controls.getByRole("button", { name: "Select", exact: true });
        for (const control of [searchBox, searchChats, filter, select]) {
          await control.waitFor({ state: "visible" });
        }
        // The search takes the row; chat search, Filters and Select sit inside the field
        // as 40px targets, after the placeholder.
        const [well, chatsBox, filterBox, selectBox, row] = await Promise.all([
          searchBox.boundingBox(),
          searchChats.boundingBox(),
          filter.boundingBox(),
          select.boundingBox(),
          controls.boundingBox(),
        ]);
        expect(well!.width).toBeGreaterThan(row!.width - 2);
        for (const tool of [chatsBox!, filterBox!, selectBox!]) {
          expect(tool.width).toBeGreaterThanOrEqual(40);
          expect(tool.height).toBeGreaterThanOrEqual(40);
          expect(tool.y).toBeGreaterThanOrEqual(well!.y);
          expect(tool.y + tool.height).toBeLessThanOrEqual(well!.y + well!.height);
        }
        expect(chatsBox!.x + chatsBox!.width).toBeLessThanOrEqual(filterBox!.x);
        expect(filterBox!.x + filterBox!.width).toBeLessThanOrEqual(selectBox!.x);
        expect(selectBox!.x + selectBox!.width).toBeLessThanOrEqual(well!.x + well!.width);
        const placeholderEnd = await searchBox.evaluate((input) => {
          const field = input as HTMLInputElement;
          const style = getComputedStyle(field);
          const context = document.createElement("canvas").getContext("2d")!;
          context.font = style.font;
          return (
            field.getBoundingClientRect().left +
            Number.parseFloat(style.paddingLeft) +
            context.measureText(field.placeholder).width
          );
        });
        expect(placeholderEnd).toBeLessThan(chatsBox!.x);
        // The tab row carries only the tabs; the agent picker lives in Filters.
        const headerPicker = page.locator(".sessions-hub-header openclaw-agent-select");
        await headerPicker.waitFor({ state: "attached" });
        expect(await headerPicker.isVisible()).toBe(false);
        // The header's new-session action covers this one on phones.
        expect(await controls.getByRole("link", { name: "New session" }).isVisible()).toBe(false);
        await page.locator(".session-row").first().waitFor();
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
          width,
        );

        await searchChats.click();
        const transcriptInput = page.getByRole("searchbox", { name: "Search chats" });
        await transcriptInput.waitFor();
        await transcriptInput.press("Escape");
        await filter.click();
        const sheet = page.locator(".sessions-filter-popover:popover-open");
        // Same selection owner as the header picker, not a copy.
        await sheet.getByRole("combobox", { name: "Agent", exact: true }).selectOption({
          label: "Reviewer",
        });
        await expect
          .poll(() =>
            headerPicker.evaluate((element) => (element as HTMLElement & { value: string }).value),
          )
          .toBe("reviewer");
        await sheet.getByRole("combobox", { name: "Agent", exact: true }).selectOption({
          label: "All agents",
        });
        await expect
          .poll(() =>
            headerPicker.evaluate((element) => (element as HTMLElement & { value: string }).value),
          )
          .toBe("");
        for (const [label, value] of [
          ["Group by", "Agent"],
          ["Sort", "Session"],
        ]) {
          const choice = sheet.getByRole("combobox", { name: label, exact: true });
          await choice.selectOption({ label: value });
          await expect.poll(() => choice.locator("option:checked").textContent()).toBe(value);
        }
        await sheet.getByRole("button", { name: "Descending", exact: true }).click();
        await sheet.getByRole("button", { name: "Ascending", exact: true }).waitFor();
        await sheet.getByRole("button", { name: "Close" }).last().click();
        await sheet.waitFor({ state: "hidden" });

        await controls.getByRole("button", { name: "Select", exact: true }).click();
        const first = page.locator(".session-row").first();
        await first.getByRole("checkbox").check();
        await page.locator(".sessions-selection__count").getByText("1 selected").waitFor();
        // The checkbox takes the avatar's place, so the title does not move.
        const checkbox = await first.getByRole("checkbox").boundingBox();
        const titleBox = await first.locator(".session-row__title").boundingBox();
        expect(checkbox!.x + checkbox!.width).toBeLessThan(titleBox!.x);
      },
    );
  });

  it("groups by displayed kind and keeps pinned sessions first", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      const sessions = [
        sessionRow("agent:main:alpha", "Alpha conversation", 6),
        sessionRow("agent:main:cron:daily", "Daily check", 5),
        sessionRow("agent:main:beta", "Beta conversation", 4),
        sessionRow("agent:main:room", "Project room", 3, { kind: "group" }),
        sessionRow("cron:weekly", "Weekly check", 2),
        sessionRow("agent:main:pinned", "Pinned conversation", 1),
      ];
      await installMockGateway(page, {
        sessionKey: "unknown",
        sessions,
        presenceUsers: [{ id: "reader", self: true }],
        bootstrapPreferences: {
          profileId: "reader",
          entries: { "ui.railShortcuts": ["session:agent:main:pinned"] },
        },
      });
      await page.goto(suite.server.baseUrl + "sessions");
      const list = page.locator(".session-list");
      await expect.poll(() => list.locator(".session-row").count()).toBe(6);
      expect(await list.locator(".session-row .session-kind, .session-row code").count()).toBe(0);

      const filters = page.getByRole("button", { name: "Filters", exact: true });
      const popover = page.locator(".sessions-filter-popover");
      const groupBy = async (label: string) => {
        await filters.click();
        await page.locator(".sessions-filter-popover:popover-open").waitFor();
        await popover.getByRole("combobox", { name: "Group by", exact: true }).selectOption({
          label,
        });
        await page.keyboard.press("Escape");
        await popover.waitFor({ state: "hidden" });
      };
      await groupBy("Kind");
      await expect
        .poll(() => list.locator(".session-list__heading").allTextContents())
        .toEqual(["Pinned", "cron", "direct", "group"]);
      await groupBy("None");
      await expect
        .poll(() => list.locator(".session-list__heading").allTextContents())
        .toEqual(["Pinned"]);
      expect(await list.locator(".session-row").first().textContent()).toContain(
        "Pinned conversation",
      );

      const search = page.locator(".sessions-search__input");
      await search.fill("Pinned");
      expect(await search.inputValue()).toBe("Pinned");
    });
  });
});
