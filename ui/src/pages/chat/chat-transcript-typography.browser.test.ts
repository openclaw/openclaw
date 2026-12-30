// @vitest-environment node

import { chromium, type Browser, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readStyleSheet } from "../../../../test/helpers/ui-style-fixtures.js";
import { withBrowserPage } from "../../test-helpers/browser-page.ts";
import {
  canRunPlaywrightChromium,
  resolvePlaywrightChromiumExecutablePath,
} from "../../test-helpers/playwright-chromium.ts";

const executablePath = resolvePlaywrightChromiumExecutablePath(chromium.executablePath());
const describeBrowser = canRunPlaywrightChromium(executablePath) ? describe : describe.skip;

const STYLESHEETS = [
  "base",
  "chat/startup-layout",
  "chat/text",
  "chat/grouped",
  "chat/message-layout",
  "sidebar-markdown",
  "chat/sidebar",
  "settings",
  "components",
  "chat/tool-cards",
];

let uiCss: string | undefined;

function readUiCss(): string {
  uiCss ??= STYLESHEETS.map((name) => readStyleSheet(`ui/src/styles/${name}.css`)).join("\n");
  return uiCss;
}

function transcriptHtml(): string {
  return `
    <div class="chat-thread">
      <div class="chat-thread-inner">
        <div class="chat-group assistant">
          <div class="chat-group-messages">
            <div class="chat-bubble">
              <div class="chat-text">
                <h2>Response layout review</h2>
                <p>The transcript is a reading surface with <strong>decisive phrases</strong>.</p>
                <p>Follow <a id="bold-link" href="https://example.com/guide"><strong>Read the guide</strong></a> for details.</p>
                <ul><li>Measure and rhythm.</li></ul>
                <blockquote><p>A quieter voice in the conversation.</p></blockquote>
                <div class="markdown-table">
                  <div class="markdown-table__viewport">
                    <table>
                      <thead><tr><th>Surface</th><th>Measure</th></tr></thead>
                      <tbody><tr><td>Desktop</td><td>768 px</td></tr></tbody>
                    </table>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
    <div class="preview-shell">
      <div class="chat-text" id="preview-text">
        <h2>Preview heading</h2>
        <p>Preview <strong>emphasis</strong>.</p>
      </div>
    </div>
    <article class="sidebar-markdown" id="shared-doc">
      <p>Plugin or skill document prose.</p>
    </article>
    <article class="sidebar-markdown-reader sidebar-markdown" id="detail-reader">
      <p>Chat detail reader prose.</p>
    </article>
    <article class="sidebar-markdown sidebar-file-view__markdown" id="file-preview">
      <p>Chat file preview prose.</p>
    </article>
    <div class="settings-typography-preview">
      <p class="settings-typography-preview__prose" id="appearance-prose">Appearance prose sample.</p>
    </div>
  `;
}

describeBrowser("chat transcript typography", () => {
  let browser: Browser;

  beforeAll(async () => {
    browser = await chromium.launch({ executablePath, headless: true });
  });

  afterAll(async () => {
    await browser?.close();
  });

  it("steps headings and emphasis up to the strong ink above the body", async () => {
    await withBrowserPage(
      browser.newPage({ viewport: { width: 1440, height: 900 } }),
      async (page) => {
        await page.setContent(
          `<!doctype html><html data-theme="dark"><head><style>${readUiCss()}</style></head><body>${transcriptHtml()}</body></html>`,
        );

        const styles = await page.evaluate(() => {
          const resolve = (name: string) => {
            const probe = document.createElement("span");
            probe.style.color = `var(${name})`;
            document.body.append(probe);
            const color = getComputedStyle(probe).color;
            probe.remove();
            return color;
          };
          const read = (selector: string) => {
            const node = document.querySelector(selector);
            if (!node) {
              throw new Error(`Missing typography element: ${selector}`);
            }
            const style = getComputedStyle(node);
            return {
              color: style.color,
              fontSize: style.fontSize,
              fontWeight: style.fontWeight,
              lineHeight: style.lineHeight,
              textWrap: style.textWrap,
            };
          };
          return {
            bodyInk: resolve("--text"),
            chatInk: resolve("--chat-text"),
            strongInk: resolve("--text-strong"),
            transcript: read(".chat-text"),
            heading: read(".chat-text h2"),
            emphasis: read(".chat-text strong"),
            paragraph: read(".chat-text p"),
            item: read(".chat-text li"),
            quote: read(".chat-text blockquote"),
            header: read(".markdown-table th"),
            preview: read("#preview-text"),
            previewHeading: read("#preview-text h2"),
            previewStrong: read("#preview-text strong"),
            sharedDoc: read("#shared-doc"),
            detailReader: read("#detail-reader"),
            filePreview: read("#file-preview"),
            appearanceProse: read("#appearance-prose"),
          };
        });

        expect(styles.transcript.fontSize).toBe("15px");
        expect(Number.parseFloat(styles.transcript.lineHeight)).toBeCloseTo(24, 1);
        expect(styles.transcript.color).toBe(styles.bodyInk);
        expect(styles.transcript.color).toBe(styles.chatInk);
        expect(styles.transcript.color).not.toBe(styles.strongInk);
        expect(styles.heading.color).toBe(styles.strongInk);
        expect(styles.heading.fontSize).toBe("21.75px");
        expect(styles.emphasis.color).toBe(styles.strongInk);
        expect(styles.emphasis.fontWeight).toBe("600");
        expect(styles.header.color).toBe(styles.strongInk);
        expect(styles.header.fontWeight).toBe("600");
        for (const element of [styles.paragraph, styles.item, styles.quote]) {
          expect(element.textWrap).toBe("pretty");
        }
        expect(styles.preview.fontSize).toBe("14px");
        expect(styles.previewHeading.color).toBe(styles.preview.color);
        expect(styles.previewStrong.color).toBe(styles.preview.color);
        expect(styles.previewStrong.fontWeight).toBe("700");
        expect(styles.sharedDoc.fontSize).toBe("14px");
        expect(styles.detailReader.fontSize).toBe("15px");
        expect(styles.filePreview.fontSize).toBe("15px");
        expect(styles.appearanceProse.fontSize).toBe("15px");
      },
    );
  });

  it("keeps bold link labels in the link's normal and hover colors", async () => {
    await withBrowserPage(
      browser.newPage({ viewport: { width: 1440, height: 900 } }),
      async (page) => {
        await page.setContent(
          `<!doctype html><html data-theme="dark"><head><style>${readUiCss()}</style></head><body>${transcriptHtml()}</body></html>`,
        );
        const readColors = () =>
          page.evaluate(() => {
            const link = document.querySelector<HTMLElement>("#bold-link")!;
            const label = link.querySelector<HTMLElement>("strong")!;
            return {
              link: getComputedStyle(link).color,
              label: getComputedStyle(label).color,
            };
          });

        const normal = await readColors();
        expect(normal.label).toBe(normal.link);

        await page.hover("#bold-link");
        const hovered = await readColors();
        expect(hovered.label).toBe(hovered.link);
        expect(hovered.link).not.toBe(normal.link);
      },
    );
  });

  it("carries the transcript size and rhythm through the text scale", async () => {
    await withBrowserPage(
      browser.newPage({ viewport: { width: 390, height: 844 } }),
      async (page) => {
        await page.setContent(
          `<!doctype html><html data-theme="dark" style="--control-ui-text-scale: 1.25"><head><style>${readUiCss()}</style></head><body>${transcriptHtml()}</body></html>`,
        );

        const metrics = await page.evaluate(() => {
          const text = document.querySelector<HTMLElement>(".chat-text")!;
          const paragraph = document.querySelector<HTMLElement>(".chat-text p")!;
          const style = getComputedStyle(text);
          const fontSize = (selector: string) =>
            getComputedStyle(document.querySelector<HTMLElement>(selector)!).fontSize;
          return {
            fontSize: style.fontSize,
            lineHeight: style.lineHeight,
            paragraphMargin: getComputedStyle(paragraph).marginBottom,
            sharedDoc: fontSize("#shared-doc"),
            detailReader: fontSize("#detail-reader"),
            filePreview: fontSize("#file-preview"),
            appearanceProse: fontSize("#appearance-prose"),
          };
        });

        expect(metrics.fontSize).toBe("18.75px");
        expect(Number.parseFloat(metrics.lineHeight)).toBeCloseTo(30, 1);
        expect(metrics.paragraphMargin).toBe("18.75px");
        expect(metrics.sharedDoc).toBe("17.5px");
        expect(metrics.detailReader).toBe("18.75px");
        expect(metrics.filePreview).toBe("18.75px");
        expect(metrics.appearanceProse).toBe("18.75px");
      },
    );
  });

  const readingHtml = `
    <div class="chat-thread">
      <div class="chat-group assistant">
        <div class="chat-group-messages">
          <div class="chat-bubble">
            <div class="chat-text">
              <h2>Migration plan</h2>
              <p id="prose">${"A long line of reading prose that has to wrap somewhere sensible. ".repeat(6)}
                <a href="https://example.com/notes">compatibility note</a></p>
              <h3>Rollout checkpoints</h3>
              <ul id="code-list"><li><pre><code>nested</code></pre></li></ul>
              <div class="markdown-table"><div class="markdown-table__viewport">
                <table><tbody><tr><td>Canary</td></tr></tbody></table>
              </div></div>
              <div class="code-block-wrapper">
                <div class="code-block-header"><span class="code-block-lang">ts</span></div>
                <div class="code-block-viewport"><pre><code>const version = 3;</code></pre></div>
              </div>
              <div class="chat-diff" id="diff">+ changed</div>
              <p><span class="markdown-diagram-viewport"><button class="markdown-inline-image-button markdown-inline-image-button--diagram">
                <img class="markdown-inline-image markdown-inline-image--diagram" alt="chart"
                  src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='640' height='220'/%3E">
              </button></span></p>
            </div>
          </div>
        </div>
      </div>
    </div>`;

  async function withReadingPage(
    options: { width: number; theme?: "light" | "dark"; scale?: number },
    run: (page: Page) => Promise<void>,
  ) {
    await withBrowserPage(
      browser.newPage({ viewport: { width: options.width, height: 900 } }),
      async (page) => {
        const theme = options.theme ?? "dark";
        await page.setContent(
          `<!doctype html><html data-theme="${theme}" data-theme-mode="${theme}" style="--control-ui-text-scale: ${options.scale ?? 1}"><head><style>${readUiCss()}</style></head><body>${readingHtml}</body></html>`,
        );
        await run(page);
      },
    );
  }

  it.each([0.9, 1, 1.4])("scales table, code and diff type with text size %s", async (scale) => {
    await withReadingPage({ width: 1440, scale }, async (page) => {
      const size = (selector: string) =>
        page
          .locator(selector)
          .first()
          .evaluate((node) => Number.parseFloat(getComputedStyle(node).fontSize));

      expect(await size("table")).toBeCloseTo(13 * scale, 1);
      expect(await size(".code-block-wrapper pre code")).toBeCloseTo(12 * scale, 1);
      expect(await size(".code-block-lang")).toBeCloseTo(11 * scale, 1);
      expect(await size("#diff")).toBeCloseTo(12 * scale, 1);
      const lineHeight = await page
        .locator(".code-block-viewport code")
        .evaluate((node) => Number.parseFloat(getComputedStyle(node).lineHeight));
      expect(lineHeight).toBeCloseTo(18 * scale, 1);
    });
  });

  it.each([
    [1440, 642],
    [320, 640],
  ])("keeps SVG diagram labels legible at %i px", async (width, expected) => {
    await withReadingPage({ width }, async (page) => {
      const { image, column } = await page.evaluate(() => ({
        image: document.querySelector("img")!.getBoundingClientRect().width,
        column: document.querySelector(".chat-text")!.getBoundingClientRect().width,
      }));

      expect(image).toBeCloseTo(expected, 0);
      expect(column).toBeLessThanOrEqual(Math.max(width, 320));
    });
  });

  it.each(["light", "dark"] as const)(
    "draws %s link underlines at non-text contrast",
    async (theme) => {
      await withReadingPage({ width: 1440, theme }, async (page) => {
        const contrast = await page.locator("#prose a").evaluate((link) => {
          const context = document.createElement("canvas").getContext("2d")!;
          const paint = (...colors: string[]) => {
            for (const color of colors) {
              context.fillStyle = color;
              context.fillRect(0, 0, 1, 1);
            }
            const [r, g, b] = context.getImageData(0, 0, 1, 1).data;
            const [x, y, z] = [r!, g!, b!].map((value) => {
              const channel = value / 255;
              return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
            });
            return 0.2126 * x! + 0.7152 * y! + 0.0722 * z!;
          };
          const background = getComputedStyle(document.documentElement).getPropertyValue("--bg");
          const surface = paint(background);
          const underline = paint(background, getComputedStyle(link).textDecorationColor);
          return (Math.max(surface, underline) + 0.05) / (Math.min(surface, underline) + 0.05);
        });

        expect(contrast).toBeGreaterThanOrEqual(3);
      });
    },
  );

  it("holds prose to a reading measure while tables and code keep the column", async () => {
    await withReadingPage({ width: 1440 }, async (page) => {
      const widths = await page.evaluate(() => {
        const width = (selector: string) =>
          document.querySelector(selector)!.getBoundingClientRect().width;
        return {
          column: width(".chat-text"),
          prose: width("#prose"),
          table: width(".markdown-table"),
          code: width(".code-block-wrapper"),
          codeList: width("#code-list"),
        };
      });

      expect(widths.column).toBeGreaterThan(640);
      expect(widths.prose).toBe(38 * 15);
      expect(widths.table).toBeGreaterThanOrEqual(widths.column);
      expect(widths.code).toBe(widths.column);
      expect(widths.codeList).toBeGreaterThan(38 * 15);
    });
  });

  it("separates section headings from body text by size", async () => {
    await withReadingPage({ width: 390 }, async (page) => {
      const size = (selector: string) =>
        page.locator(selector).evaluate((node) => getComputedStyle(node).fontSize);

      expect(await size(".chat-text h2")).toBe("21.75px");
      expect(await size(".chat-text h3")).toBe("18px");
    });
  });
});
