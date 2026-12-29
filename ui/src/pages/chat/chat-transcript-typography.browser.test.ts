// @vitest-environment node

import { chromium, type Browser } from "playwright";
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
        expect(styles.heading.fontSize).toBe("19.5px");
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
});
