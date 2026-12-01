import type { Page } from "playwright";
import { expect, it } from "vitest";
import { withBrowserPage } from "../test-helpers/browser-page.ts";
import { readStyles, styleDocument, styleFixture } from "./style-fixture.test-support.ts";

const fixture = styleFixture("settings-rhythm-", { ignoreCloseErrors: true });

const css = readStyles(
  "styles/base",
  "styles/layout",
  "components/solid/icon-button",
  "styles/components",
  "styles/settings-controls",
  "styles/settings",
  "styles/agents",
  "styles/agent-emoji-picker",
);

const svg = '<svg viewBox="0 0 24 24"></svg>';
// Mirrors settings-sidebar.tsx, agents/view.tsx and panels-overview.tsx markup.
const markup = `<div class="shell shell--settings">
  <aside class="settings-sidebar" style="width: 309px">
    <header class="settings-sidebar__header">
      <button type="button" class="oc-icon-button oc-icon-button--32 settings-sidebar__back" aria-label="Back to app">${svg}</button>
      <h1 class="settings-sidebar__title">Settings</h1>
      <div class="settings-sidebar__agent settings-sidebar__agent--header"><openclaw-agent-select class="agent-select">
        <button type="button" class="agent-select__trigger"><span class="agent-select__avatar"></span><span class="agent-select__label">Molty</span><span class="agent-select__chevron">${svg}</span></button>
      </openclaw-agent-select></div>
    </header>
    <div class="settings-sidebar__search" role="search">
      <span class="settings-sidebar__search-icon">${svg}</span>
      <input class="settings-sidebar__search-input" type="search" placeholder="Search settings" />
    </div>
    <nav class="settings-sidebar__nav"><div class="settings-sidebar__group">
      <div class="settings-sidebar__group-label">Connections</div>
      <a class="settings-sidebar__item" href="#/settings/channels"><span class="settings-sidebar__item-icon">${svg}</span><span class="settings-sidebar__item-label">Channels</span></a>
    </div></nav>
  </aside>
  <main class="content">
    <section class="content-header content-header--settings"><h1 class="page-title">Agents</h1>
      <div class="agents-toolbar-actions">
        <button type="button" class="oc-icon-button oc-icon-button--32 refresh-button" aria-label="Refresh">${svg}</button>
        <button type="button" class="btn btn--sm agents-create-btn">New agent</button>
        <button type="button" class="oc-menu-trigger btn btn--sm agents-page-menu__trigger" aria-label="More actions">${svg}</button>
      </div>
    </section>
    <div class="agent-identity-editor__fields"><label class="field"><span>Emoji</span>
      <div class="agent-identity-editor__emoji-control"><input type="text" value="🦞" />
        <openclaw-agent-emoji-picker><button type="button" class="agent-emoji-picker__trigger" aria-label="Pick emoji">${svg}</button></openclaw-agent-emoji-picker>
      </div>
    </label></div>
  </main>
</div>`;

const SELECTORS = {
  back: ".settings-sidebar__back",
  title: ".settings-sidebar__title",
  agentTrigger: ".settings-sidebar__agent .agent-select__trigger",
  avatar: ".settings-sidebar__agent .agent-select__avatar",
  searchInput: ".settings-sidebar__search-input",
  searchIcon: ".settings-sidebar__search-icon",
  groupLabel: ".settings-sidebar__group-label",
  item: ".settings-sidebar__item",
  itemIcon: ".settings-sidebar__item-icon",
  itemLabel: ".settings-sidebar__item-label",
  refresh: ".agents-toolbar-actions .refresh-button",
  create: ".agents-create-btn",
  menu: ".agents-page-menu__trigger",
  emojiInput: ".agent-identity-editor__emoji-control > input",
  emojiTrigger: ".agent-emoji-picker__trigger",
};
type Box = {
  x: number;
  y: number;
  width: number;
  height: number;
  radius: string;
  textStart: number;
};

function readGeometry(page: Page) {
  return page.evaluate((selectors) => {
    const box = (selector: string): Box => {
      const element = document.querySelector<HTMLElement>(selector)!;
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return {
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
        radius: style.borderTopLeftRadius,
        textStart:
          rect.x + Number.parseFloat(style.borderLeftWidth) + Number.parseFloat(style.paddingLeft),
      };
    };
    return Object.fromEntries(
      Object.entries(selectors).map(([name, selector]) => [name, box(selector)]),
    ) as Record<keyof typeof selectors, Box>;
  }, SELECTORS);
}

const fixtureHtml = styleDocument(css, markup, 'data-theme-mode="dark"');

fixture.describe("Settings rhythm", () => {
  it("keeps one control height, radius and left inset through the sidebar stack", async () => {
    const g = await fixture.withPage("sidebar", fixtureHtml, readGeometry);
    const stack = [g.searchInput, g.item];
    expect(stack.map((control) => control.height)).toEqual([32, 32]);
    expect(new Set(stack.map((control) => control.radius)).size).toBe(1);
    // Glyphs and text start on the nav rows' edge: 12px panel inset + 1px border + 9px padding.
    const edge = g.itemIcon.x;
    expect(edge).toBe(22);
    expect([g.searchIcon.x, g.groupLabel.textStart]).toEqual(Array(2).fill(edge));
    // Typed search text lines up with the nav labels.
    expect(g.searchInput.textStart).toBe(g.itemLabel.x);
  });

  it("puts back, title and the agent avatar on one header row within the panel insets", async () => {
    const g = await fixture.withPage("header", fixtureHtml, readGeometry);
    expect([g.back.width, g.back.height, g.agentTrigger.height, g.avatar.width]).toEqual([
      32, 32, 32, 24,
    ]);
    const center = (box: Box) => box.y + box.height / 2;
    expect(center(g.title)).toBeCloseTo(center(g.back), 0);
    expect(center(g.agentTrigger)).toBeCloseTo(center(g.back), 0);
    // The row's controls share the search field's 12px panel insets.
    expect(g.back.x).toBe(g.searchInput.x);
    expect(g.agentTrigger.x + g.agentTrigger.width).toBe(g.searchInput.x + g.searchInput.width);
    expect(g.title.x).toBeGreaterThan(g.back.x + g.back.width);
  });

  it("gives the Agents toolbar one control height and radius, and nests the emoji trigger concentrically", async () => {
    const g = await fixture.withPage("toolbar", fixtureHtml, readGeometry);
    const row = [g.refresh, g.create, g.menu];
    expect(row.map((control) => control.height)).toEqual([32, 32, 32]);
    expect(row.map((control) => control.width)).toEqual([32, g.create.width, 32]);
    expect(new Set(row.map((control) => control.radius)).size).toBe(1);
    expect(g.refresh.radius).toBe(g.searchInput.radius);
    // The trigger sits 3px inside the 32px field, so its box and radius are the field's minus that inset.
    const inset = 3;
    expect(g.emojiTrigger.height).toBe(g.emojiInput.height - inset * 2);
    expect(g.emojiTrigger.y).toBeCloseTo(g.emojiInput.y + inset, 1);
    expect(
      g.emojiInput.x + g.emojiInput.width - (g.emojiTrigger.x + g.emojiTrigger.width),
    ).toBeCloseTo(inset, 1);
    expect(Number.parseFloat(g.emojiTrigger.radius)).toBe(
      Number.parseFloat(g.emojiInput.radius) - inset,
    );
  });

  it("keeps the Agents menu trigger on the shared 38px phone control height", async () => {
    const page = await fixture.page({ viewport: { width: 390, height: 844 } });
    try {
      await page.setContent(fixtureHtml);
      const g = await readGeometry(page);
      expect([g.menu.width, g.menu.height, g.create.height]).toEqual([38, 38, 38]);
    } finally {
      await page.close();
    }
  });

  it("keeps action-free Carapace section copy on the card gutter across phone widths", async () => {
    const seed = 203291;
    let state = seed;
    const sample = (min: number, max: number) => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return min + Math.floor((state / 2 ** 32) * (max - min + 1));
    };
    const widths = [320, sample(321, 399), sample(400, 519), sample(520, 639), 640] as const;
    // Match SettingsSection without actions, with and without descriptive copy.
    const sections = [
      { title: "Display", description: "" },
      {
        title: "Language and text",
        description:
          "Choose how text appears in the workspace and how dates are shown on this device.",
      },
    ];
    const body = sections.map(
      ({ title, description }) => `
      <section class="settings-section oc-settings-section">
        <div class="settings-section__header oc-settings-section-header">
          <div class="settings-section__copy oc-settings-section-heading">
            <h2 class="settings-section__heading oc-settings-section-title">${title}</h2>
            ${description ? `<p class="settings-section__desc">${description}</p>` : ""}
          </div>
        </div>
        <div class="settings-group oc-settings-group">Sample setting</div>
      </section>`,
    );
    const html = styleDocument(
      css + readStyles("styles/carapace-control-ui"),
      `<main class="settings-page oc-app-surface">${body.join("")}</main>`,
    );
    await withBrowserPage(
      fixture.page({ viewport: { width: widths[0], height: 844 } }),
      async (page) => {
        await page.setContent(html);
        for (const width of widths) {
          await page.setViewportSize({ width, height: 844 });
          for (const { title, description } of sections) {
            const heading = page.getByRole("heading", { name: title, exact: true });
            const section = page.locator("section").filter({ has: heading });
            const group = (await section.locator(":scope > .settings-group").boundingBox())!;
            for (const copy of description
              ? [heading, section.getByText(description, { exact: true })]
              : [heading]) {
              const start = await copy.evaluate((element) => {
                const text = document.createRange();
                text.selectNodeContents(element);
                return text.getClientRects()[0]!.left;
              });
              expect
                .soft(start, `seed ${seed}, ${width}px, ${await copy.textContent()}`)
                .toBeCloseTo(group.x, 0);
            }
          }
        }
      },
    );
  });
});
