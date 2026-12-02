import fs from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import {
  defaultControlUiFeatureMethods,
  installMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import { rasterizeProofAnnotations } from "../test-helpers/proof-annotations.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { themeConfigResponse } from "./theme-typography.test-support.ts";

const suite = createControlUiE2eSuite({ name: "plugin navigation icons" });
const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="currentColor" d="M4 4h16v4H4zM4 10h10v4H4zM4 16h16v4H4z"/></svg>`;
const icon = "data:image/svg+xml," + encodeURIComponent(svg);
const pluginId = "nav-icon-fixture";
const revision = "one";
const items = [
  { id: "artwork", label: "Artwork entry" },
  { id: "named", label: "Named entry", icon: "dashboards" },
  { id: "emoji", label: "Emoji entry", icon: "🚀" },
  { id: "unknown", label: "Unknown entry", icon: "not-an-icon" },
];

suite.define(() => {
  it.each(["light", "dark"] as const)(
    "draws manifest navigation artwork only in place of the %s fallback",
    async (mode) => {
      await suite.withPage(
        { colorScheme: mode, viewport: { width: 1440, height: 1000 } },
        async ({ page }) => {
          const gateway = await installMockGateway(page, {
            featureMethods: [
              ...defaultControlUiFeatureMethods,
              "plugins.controlUi.list",
              "plugins.controlUi.report",
            ],
            methodResponses: {
              "config.get": themeConfigResponse("claw", mode),
              "plugins.list": { plugins: [], diagnostics: [], mutationAllowed: true },
              "plugins.controlUi.list": {
                revision,
                diagnostics: [],
                plugins: [
                  {
                    pluginId,
                    name: "Navigation icon fixture",
                    revision,
                    entryUrl: `/__openclaw__/plugins/control-ui/${pluginId}/${revision}/index.js`,
                    styles: [],
                    navigationIcon: icon,
                  },
                ],
              },
              "plugins.controlUi.report": { ok: true },
            },
          });
          await page.route(`**/plugins/control-ui/${pluginId}/${revision}/index.js`, (route) =>
            route.fulfill({
              contentType: "text/javascript",
              body: `export default {id:${JSON.stringify(pluginId)},activate(host) {
                for (const item of ${JSON.stringify(items)}) {
                  host.ui.registerPage({id:item.id,label:item.label,mount(container) {
                    const h = document.createElement("h1"); h.textContent = item.label; container.append(h);
                  }});
                  host.ui.registerNavigation({...item,page:{id:item.id}});
                }
              }};`,
            }),
          );
          await page.goto(`${suite.server.baseUrl}plugin?plugin=${pluginId}&id=artwork`);
          await gateway.waitForRequest("plugins.controlUi.report");
          await page.getByRole("heading", { name: "Artwork entry", exact: true }).waitFor();
          const sidebar = page.locator("openclaw-app-sidebar");
          await sidebar
            .locator(".sidebar-rail")
            .getByRole("button", { name: "Pages", exact: true })
            .click();
          const pages = sidebar.locator(".sidebar-pages");
          const link = (name: string) => pages.getByRole("link", { name, exact: true });
          await Promise.all(items.map(({ label }) => link(label).waitFor()));

          // Capture before asserting so the same scenario records the host's prior fallback.
          if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
            const highlighted = [link("Artwork entry"), link("Unknown entry")];
            const frame = await takeControlUiScreenshotFrame(
              page,
              page.locator("openclaw-app"),
              [pages],
              { animations: "disabled", elements: [pages, ...highlighted] },
            );
            await fs.writeFile(path.join(suite.artifactDir, `navigation-${mode}.png`), frame.png);
            const annotated = await rasterizeProofAnnotations(suite.browser, {
              image: frame.png,
              viewport: page.viewportSize()!,
              scale: await page.evaluate(() => window.devicePixelRatio),
              annotations: highlighted.map((_, index) => ({
                kind: "outline" as const,
                rect: frame.elements[index + 1]!.bounds,
                color: "#d97706",
              })),
            });
            await fs.writeFile(
              path.join(suite.artifactDir, `navigation-annotated-${mode}.png`),
              annotated,
            );
          }

          const artwork = link("Artwork entry").locator(".nav-item__icon .session-css-icon");
          await expect.poll(() => artwork.count()).toBe(1);
          expect(await artwork.evaluate((node) => (node as HTMLElement).style.maskImage)).toContain(
            "data:image/svg+xml",
          );
          expect(await link("Artwork entry").getAttribute("aria-current")).toBe("page");
          // A registered built-in name or emoji keeps precedence over manifest artwork.
          expect(await link("Named entry").locator(".session-css-icon").count()).toBe(0);
          expect(await link("Named entry").locator(".nav-item__icon svg").count()).toBe(1);
          expect(await link("Emoji entry").locator(".session-glyph__emoji").textContent()).toBe(
            "🚀",
          );
          expect(await link("Emoji entry").locator(".session-css-icon").count()).toBe(0);
          // An unknown name is not a deliberate choice, so the artwork replaces its plug fallback.
          expect(await link("Unknown entry").locator(".session-css-icon").count()).toBe(1);
          const box = await artwork.boundingBox();
          expect(box?.width).toBeCloseTo(16, 0);
          expect(box?.height).toBeCloseTo(16, 0);
        },
      );
    },
  );
});
