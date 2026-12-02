import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import postcss from "postcss";
import { expect, it } from "vitest";
import { controlUiHoverGuardPlugin } from "../../config/control-ui-hover-guard.ts";
import { readStyles, styleDocument, styleFixture } from "./style-fixture.test-support.ts";

const fixture = styleFixture("sidebar-rail-active-");

fixture.describe("sidebar rail active controls without hover", () => {
  it.each(["light", "dark"] as const)(
    "keeps selected background and strong ink on touch devices (%s)",
    async (themeMode) => {
      const processedCss = (
        await postcss([controlUiHoverGuardPlugin()]).process(
          readStyles("styles/base", "styles/layout", "styles/sidebar-rail"),
          { from: undefined },
        )
      ).css;
      const html = styleDocument(
        processedCss,
        `
        <div class="shell shell--navigation-rail shell--mobile-nav">
          <div class="sidebar sidebar--rail">
            <nav class="sidebar-rail">
              <button type="button" class="sidebar-rail__button" data-state="rest">Rest</button>
              <button type="button" class="sidebar-rail__button" aria-pressed="true" data-state="pressed">Sessions</button>
              <a href="#plugins" class="nav-item nav-item--active" aria-current="page" data-state="current">Customize</a>
            </nav>
          </div>
        </div>
        <span id="expected-ink" style="color: var(--text-strong)"></span>
        `,
        `data-theme-mode="${themeMode}"`,
      );
      const tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rail-active-")));
      const htmlPath = path.join(tempDir, `${themeMode}.html`);
      fs.writeFileSync(htmlPath, html, "utf8");
      const page = await fixture.page({
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
      });
      try {
        await page.goto(`file://${htmlPath}`);
        const result = await page.evaluate(() => {
          const read = (selector: string) => {
            const el = document.querySelector<HTMLElement>(selector)!;
            const style = getComputedStyle(el);
            return { bg: style.backgroundColor, color: style.color };
          };
          return {
            hoverMatches: matchMedia("(hover: hover)").matches,
            expectedInk: getComputedStyle(document.querySelector("#expected-ink")!).color,
            rest: read('[data-state="rest"]'),
            pressed: read('[data-state="pressed"]'),
            current: read('[data-state="current"]'),
          };
        });
        expect(result.hoverMatches).toBe(false);
        expect(result.rest.bg).toBe("rgba(0, 0, 0, 0)");
        expect(result.pressed.bg).not.toBe("rgba(0, 0, 0, 0)");
        expect(result.current.bg).toBe(result.pressed.bg);
        expect(result.pressed.color).toBe(result.expectedInk);
        expect(result.current.color).toBe(result.expectedInk);
        expect(result.pressed.color).not.toBe(result.rest.color);
      } finally {
        await page.close();
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    },
  );
});
