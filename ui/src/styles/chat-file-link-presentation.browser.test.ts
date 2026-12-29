import type { Locator, Page } from "playwright";
import { beforeAll, expect, it } from "vitest";
import { readStyles, styleDocument, styleFixture } from "./style-fixture.test-support.ts";

const fixture = styleFixture("chat-file-link-presentation-");

const CHIP_PROPERTIES = [
  "backgroundColor",
  "borderTopWidth",
  "borderTopStyle",
  "borderTopColor",
  "borderTopLeftRadius",
  "paddingTop",
  "paddingLeft",
  "fontFamily",
  "fontSize",
  "color",
] as const;

function chatDocument(body: string, theme: "dark" | "light") {
  return styleDocument(
    readStyles(
      "styles/base",
      "styles/chat/startup-layout",
      "styles/chat/text",
      "styles/sidebar-markdown",
      "styles/chat/sidebar",
    ),
    body,
    theme === "light" ? 'data-theme="light" data-theme-mode="light"' : 'data-theme="dark"',
  );
}

const links = (prefix: string) => `<p>
  <a id="${prefix}from-text" class="markdown-file-link" data-file-kind="code" data-file-path="src/app.ts">app.ts</a>
  <a id="${prefix}from-code" class="markdown-file-link" data-file-kind="code" data-file-path="ui/app.ts"><code>app.ts</code></a>
  <code id="${prefix}plain-code">npm run dev</code></p>`;
const LINK_FORMS = (
  [
    ["issue", "issue", "#123309", "then follow-up tracked in ", true],
    ["pull", "pull", "#3434", "then the fix is in ", true],
    ["repository-ref", "pull", "openclaw/openclaw#3434", "then see ", false],
    ["bare-url", "", "text.css", "then the owning rule lives at ", true],
    ["authored", "", "the sibling chip rule", "then see ", false],
  ] as const
).map(([id, kind, label, lead, bare]) => ({
  id,
  kind,
  label,
  lead,
  className: [bare && "markdown-bare-url", "markdown-github-link", kind && "markdown-github-item"]
    .filter(Boolean)
    .join(" "),
}));

const githubMarkup = LINK_FORMS.map(
  ({ className, kind, id, label, lead }) => `
    <div class="chat-thread"><div class="chat-text" id="column-${id}">Reproduce the failing run and read the notes
      first, ${lead}<a id="${id}" class="${className}" ${kind ? `data-github-kind="${kind}"` : ""} href="https://github.com/openclaw/openclaw"
      >${label}</a> before landing the fix.</div></div>`,
).join("");

const presentationMarkup = `
  <div class="chat-thread"><div class="chat-text">${links("")}</div></div>
  <section class="sidebar-file-view"><div class="sidebar-file-view__markdown-scroll">
    <article class="sidebar-markdown sidebar-file-view__markdown">${links("file-")}</article>
  </div></section>
  <article class="sidebar-markdown-reader sidebar-markdown">${links("panel-")}</article>
  <article class="sidebar-markdown">${links("shared-")}</article>`;

const LONG_CHIP_PATH = "packages/gateway-protocol/src/session-transport-envelope.ts";

function separationCase(id: string, filePath: string, line?: number, label = filePath) {
  return { id: `sep-${id}`, filePath, line, label };
}
const SEPARATION_CASES = [
  separationCase("short", "src/app.ts", undefined, "app.ts"),
  separationCase(
    "unbroken",
    "superlongfilenamewithoutanyslashesordashesorspacesatalljustonebigword.ts",
  ),
  separationCase("path-with-line", LONG_CHIP_PATH, 182),
  separationCase("enormous", `${"abcdefghij".repeat(24)}.ts`, 7),
  separationCase(
    "cjk",
    "~/repo/docs/spec.md",
    88,
    "文档/会话传输封装规范化适配器/协议架构第十七版/规范化器.ts",
  ),
];

const WRAP_CONTAINERS = [
  "chat-text",
  "file-preview",
  "detail-reader",
  "sidebar-markdown",
] as const;
type WrapContainer = (typeof WRAP_CONTAINERS)[number];

const wrapContainerMarkup = (container: WrapContainer, content: string) => {
  switch (container) {
    case "chat-text":
      return `<div class="chat-thread"><div class="chat-text" id="column">${content}</div></div>`;
    case "file-preview":
      return `<section class="sidebar-file-view"><div class="sidebar-file-view__markdown-scroll"><article class="sidebar-markdown sidebar-file-view__markdown" id="column">${content}</article></div></section>`;
    case "detail-reader":
      return `<article class="sidebar-markdown-reader sidebar-markdown" id="column">${content}</article>`;
    case "sidebar-markdown":
      return `<div class="sidebar-markdown" id="column">${content}</div>`;
  }
};

const WRAP_CASES = (["light", "dark"] as const).flatMap((themeMode) =>
  WRAP_CONTAINERS.map((container) => ({ container, themeMode })),
);

function wrapFixtureDocument(themeMode: "dark" | "light", container: WrapContainer): string {
  const separationLinks = SEPARATION_CASES.map(({ filePath, id, label, line }) => {
    const lineAttribute = line === undefined ? "" : ` data-file-line="${line}"`;
    const linkLabel = line === undefined ? label : `${label}:${line}`;
    return `<p><a id="${id}" class="markdown-file-link" data-file-kind="code"
        data-file-path="${filePath}"${lineAttribute}>${linkLabel}</a></p>`;
  }).join("\n");
  const content = `
      <ol><li>Reproduce the failing run, then read the harness entry point
        (<a id="wrap-chip" class="markdown-file-link" data-file-kind="code"
          data-file-path="test/harness.ts" data-file-line="182">harness.ts:182</a>)
        before landing the fix.</li></ol>
      <p><a id="long-chip" class="markdown-file-link" data-file-kind="code"
        data-file-path="${LONG_CHIP_PATH}">${LONG_CHIP_PATH}</a></p>
      ${separationLinks}`;
  return chatDocument(
    `${presentationMarkup}${wrapContainerMarkup(container, content)}${githubMarkup}`,
    themeMode,
  );
}

async function probeWrap(themeMode: "dark" | "light", container: WrapContainer) {
  return fixture.withPage(
    `${themeMode}-${container}`,
    wrapFixtureDocument(themeMode, container),
    (page) =>
      page.evaluate(
        ({ caseIds, githubIds, properties }) => {
          const resolve = (selector: string) => {
            const element = document.querySelector(selector);
            if (!(element instanceof HTMLElement)) {
              throw new Error(`Missing link fixture: ${selector}`);
            }
            return element;
          };
          const read = (selector: string) => {
            const css = getComputedStyle(resolve(selector));
            return Object.fromEntries(properties.map((property) => [property, css[property]]));
          };
          const glyph = (selector: string) => {
            const css = getComputedStyle(resolve(selector), "::before");
            return {
              fontSize: css.fontSize,
              height: css.height,
              maskImage: css.maskImage,
              paddingInlineStart: css.paddingInlineStart,
              position: css.position,
              width: css.width,
            };
          };
          const measure = (id: string, columnId: string, min: number, max: number) => {
            const element = resolve("#" + id),
              column = resolve("#" + columnId);
            const columnStyle = getComputedStyle(column);
            const horizontalInset =
              columnStyle.boxSizing === "border-box"
                ? Number.parseFloat(columnStyle.paddingLeft) +
                  Number.parseFloat(columnStyle.paddingRight) +
                  Number.parseFloat(columnStyle.borderLeftWidth) +
                  Number.parseFloat(columnStyle.borderRightWidth)
                : 0;
            const text = element.firstChild;
            if (!text) {
              throw new Error(`Missing label: ${id}`);
            }
            const range = document.createRange(),
              samples = [];
            for (let width = min; width <= max; width += 4) {
              column.style.width = `${width + horizontalInset}px`;
              const rect = element.getBoundingClientRect(),
                first = element.getClientRects()[0]!;
              range.setStart(text, 0);
              range.setEnd(text, 1);
              const labelTop = range.getBoundingClientRect().top;
              range.selectNodeContents(element);
              const lineHeight = Number.parseFloat(getComputedStyle(element).lineHeight);
              samples.push({
                fragments: element.getClientRects().length,
                top: rect.top,
                width: rect.width,
                columnWidth: width,
                labelFragments: range.getClientRects().length,
                overflows: column.scrollWidth > column.clientWidth,
                labelStartsMarkLine: Math.abs(labelTop - first.top) < 2,
                markLineTop: Math.round(first.top),
                glyphToLabelGapPx: labelTop - rect.top,
                lineHeightPx: lineHeight,
                labelOverflowPx:
                  range.getBoundingClientRect().right - column.getBoundingClientRect().right,
                wrapped: rect.height > lineHeight * 1.3,
              });
            }
            return samples;
          };
          return {
            presentation: {
              chatGlyph: glyph("#from-text"),
              fromCode: read("#from-code > code"),
              fromText: read("#from-text"),
              fileFromCode: read("#file-from-code > code"),
              fileFromText: read("#file-from-text"),
              fileGlyph: glyph("#file-from-text"),
              panelFromCode: read("#panel-from-code > code"),
              panelFromText: read("#panel-from-text"),
              panelGlyph: glyph("#panel-from-text"),
              sharedFromText: read("#shared-from-text"),
              plainCode: read("#plain-code"),
            },
            samples: measure("wrap-chip", "column", 220, 900),
            long: measure("long-chip", "column", 220, 900),
            separation: Object.fromEntries(
              caseIds.map((id) => [id, measure(id, "column", 40, 320)] as const),
            ),
            github: Object.fromEntries(
              githubIds.map((id) => [id, measure(id, "column-" + id, 200, 900)] as const),
            ),
          };
        },
        {
          caseIds: SEPARATION_CASES.map((row) => row.id),
          githubIds: LINK_FORMS.map((row) => row.id),
          properties: CHIP_PROPERTIES,
        },
      ),
  );
}

const wrapping = new Map<string, Awaited<ReturnType<typeof probeWrap>>>();
const observation = (theme: string, container = "chat-text") =>
  wrapping.get(`${theme}/${container}`)!;
beforeAll(async () => {
  if (!fixture.available) {
    return;
  }
  for (const { themeMode, container } of WRAP_CASES) {
    wrapping.set(`${themeMode}/${container}`, await probeWrap(themeMode, container));
  }
});

fixture.describe("chat file link presentation", () => {
  it.each(["light", "dark"] as const)(
    "renders code-authored and text-authored file links identically in %s",
    (themeMode) => {
      const { fromCode, fromText } = observation(themeMode).presentation;
      expect(fromCode).toEqual({ ...fromText, paddingLeft: "0px" });
    },
  );

  it.each(["light", "dark"] as const)(
    "leaves the chip on code spans that are not file links in %s",
    (themeMode) => {
      const { fromText, plainCode } = observation(themeMode).presentation;
      expect(plainCode.backgroundColor).not.toBe(fromText.backgroundColor);
      expect(fromText).toMatchObject({
        borderTopWidth: "0px",
        backgroundColor: "rgba(0, 0, 0, 0)",
      });
    },
  );

  it.each(["light", "dark"] as const)(
    "gives the Chat Detail Panel and file preview the same file-link treatment in %s",
    (themeMode) => {
      const probed = observation(themeMode).presentation;
      expect([
        probed.panelFromText,
        probed.panelFromCode,
        probed.panelGlyph,
        probed.fileFromText,
        probed.fileFromCode,
        probed.fileGlyph,
      ]).toEqual([
        probed.fromText,
        probed.fromCode,
        probed.chatGlyph,
        probed.fromText,
        probed.fromCode,
        probed.chatGlyph,
      ]);
      expect(probed.panelGlyph.maskImage).toContain("svg");
      expect(probed.fileGlyph.maskImage).toContain("svg");
    },
  );

  it.each(["light", "dark"] as const)(
    "keeps generic sidebar Markdown documents at body size while chat readers use reading size in %s",
    (themeMode) => {
      const probed = observation(themeMode).presentation;
      expect(probed.fromText.fontSize).toBe("15px");
      expect(probed.panelFromText.fontSize).toBe("15px");
      expect(probed.fileFromText.fontSize).toBe("15px");
      expect(probed.sharedFromText.fontSize).toBe("14px");
    },
  );

  it.each(["light", "dark"] as const)(
    "gives every masked file glyph a concrete font-sized paint box in %s",
    (themeMode) => {
      const { chatGlyph, panelGlyph } = observation(themeMode).presentation;
      for (const glyph of [chatGlyph, panelGlyph]) {
        expect(glyph).toMatchObject({
          position: "absolute",
          width: glyph.fontSize,
          height: glyph.fontSize,
          paddingInlineStart: "0px",
        });
      }
    },
  );

  it.each(WRAP_CASES)(
    "wraps a file link as one unit at every column width in $container/$themeMode",
    ({ container, themeMode }) => {
      const { samples } = observation(themeMode, container);
      expect(new Set(samples.map((sample) => Math.round(sample.top))).size).toBeGreaterThan(1);
      const split = samples.filter((sample) => sample.fragments !== 1);
      expect(split).toEqual([]);
    },
  );

  it.each(WRAP_CASES)(
    "keeps an unshortened file label inside the column in $container/$themeMode",
    ({ container, themeMode }) => {
      const { long, separation } = observation(themeMode, container);
      const overflowing = long.filter((sample) => sample.width > sample.columnWidth + 0.5);
      expect(overflowing).toEqual([]);
      expect(long.every((sample) => sample.fragments === 1)).toBe(true);
      const spilling = Object.values(separation)
        .flat()
        .filter((sample) => sample.labelOverflowPx > 0.5);
      expect(spilling).toEqual([]);
    },
  );

  it.each(WRAP_CASES)(
    "keeps the glyph attached to the label's first character in $container/$themeMode",
    ({ container, themeMode }) => {
      const { separation } = observation(themeMode, container);
      for (const testCase of SEPARATION_CASES) {
        const caseSamples = separation[testCase.id]!;
        expect(caseSamples.length).toBeGreaterThan(0);
        expect(caseSamples.some((sample) => sample.wrapped)).toBe(true);
        const separated = caseSamples.filter(
          (sample) => sample.glyphToLabelGapPx > sample.lineHeightPx / 2,
        );
        expect(separated).toEqual([]);
      }
    },
  );
});

function withFixture<T>(theme: "dark" | "light", run: (page: Page) => Promise<T>) {
  return fixture.withPage(theme, wrapFixtureDocument(theme, "chat-text"), run);
}

const interactionPaint = (chip: Locator) =>
  chip.evaluate((element) => ({
    background: getComputedStyle(element).backgroundColor,
    decoration: getComputedStyle(element).textDecorationLine,
  }));

fixture.describe("chat GitHub link presentation", () => {
  it.each(["light", "dark"] as const)(
    "keeps GitHub icons with their labels and reference chips contained at every column width in %s",
    async (themeMode) => {
      const samples = observation(themeMode).github;
      for (const { id, kind } of LINK_FORMS) {
        const collected = samples[id] ?? [];
        expect(new Set(collected.map((sample) => sample.markLineTop)).size).toBeGreaterThan(1);
        const stranded = collected.filter((sample) => !sample.labelStartsMarkLine);
        expect({ id, stranded }).toEqual({ id, stranded: [] });
        if (kind) {
          expect(
            collected.filter(
              (sample) =>
                sample.fragments !== 1 ||
                sample.overflows ||
                (id !== "repository-ref" && sample.labelFragments !== 1),
            ),
          ).toEqual([]);
        } else {
          expect({ id, splits: collected.some((sample) => sample.fragments > 1) }).toEqual({
            id,
            splits: true,
          });
        }
      }
    },
  );

  it.each(["ltr", "rtl"])(
    "wraps oversized qualified chips without clipping in %s",
    async (direction) => {
      await withFixture("dark", async (page) => {
        const geometry = await page.evaluate((dir) => {
          const column = document.querySelector<HTMLElement>("#column-repository-ref")!;
          const chip = document.querySelector<HTMLElement>("#repository-ref")!;
          column.style.width = "280px";
          column.style.fontSize = "28px";
          column.dir = dir;
          chip.textContent = "organization-with-a-long-name/repository-with-a-long-name#987654";
          const label = document.createRange();
          label.selectNodeContents(chip);
          return {
            width: column.clientWidth,
            scrollWidth: column.scrollWidth,
            chipWidth: chip.getBoundingClientRect().width,
            fragments: label.getClientRects().length,
          };
        }, direction);
        expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.width);
        expect(geometry.chipWidth).toBeLessThanOrEqual(geometry.width);
        expect(geometry.fragments).toBeGreaterThan(1);
      });
    },
  );

  it.each(["light", "dark"] as const)(
    "paints distinct kind icons and visible hover and keyboard focus states in %s",
    async (themeMode) => {
      await withFixture(themeMode, async (page) => {
        const masks: string[] = [];
        for (const id of ["issue", "pull"]) {
          const chip = page.locator(`#${id}`);
          const idle = await chip.evaluate((element) => {
            const style = getComputedStyle(element);
            const icon = getComputedStyle(element, "::before");
            return {
              background: style.backgroundColor,
              decoration: style.textDecorationLine,
              iconColor: icon.backgroundColor,
              color: style.color,
              mask: icon.maskImage,
            };
          });
          expect(idle).toMatchObject({
            decoration: "none",
            iconColor: idle.color,
            mask: expect.stringContaining("data:image/svg+xml"),
          });
          masks.push(idle.mask);
          await chip.hover();
          const hover = await interactionPaint(chip);
          expect(hover.background).not.toBe(idle.background);
          expect(hover.decoration).toBe("underline");
          await page.mouse.move(0, 0);
          await page.keyboard.press("Tab");
          await chip.focus();
          expect(await chip.evaluate((element) => element.matches(":focus-visible"))).toBe(true);
          expect(await interactionPaint(chip)).toEqual(hover);
          await chip.evaluate((element) => element.blur());
        }
        const genericMask = await page
          .locator("#authored")
          .evaluate((element) => getComputedStyle(element, "::before").maskImage);
        expect(new Set([...masks, genericMask]).size).toBe(3);
      });
    },
  );
});

const HEADING_LINKS = `
  <a class="markdown-file-link" data-file-kind="code" data-file-path="src/app.ts">app.ts:366</a>
  <a class="markdown-github-link markdown-github-item" data-github-kind="pull" href="https://github.com/openclaw/openclaw/pull/1">openclaw/openclaw#1</a>
  <a class="markdown-github-link" href="https://github.com/openclaw">github.com/openclaw</a>
  <a href="https://example.com"><img class="markdown-link-favicon is-loaded" width="16" height="16" alt="">example</a>
`;

const headingContent = `<h2 class="in-heading">${HEADING_LINKS}</h2><h3 class="in-body">${HEADING_LINKS}</h3><p class="in-body">${HEADING_LINKS}</p>`;
const headingMarkup = `<div class="chat-thread"><div class="chat-text">${headingContent}</div></div><div class="sidebar-markdown">${headingContent}</div>`;

fixture.describe("chat heading link presentation", () => {
  it.each(["light", "dark"] as const)(
    "paints link marks in body text and small headings but not in h1/h2 in %s",
    async (themeMode) => {
      await fixture.withPage(
        `heading-${themeMode}`,
        chatDocument(headingMarkup, themeMode),
        async (page) => {
          const paint = (selector: string) =>
            page.locator(selector).evaluateAll((elements) =>
              elements.map((element) => {
                const style = getComputedStyle(element);
                const before = getComputedStyle(element, "::before");
                const favicon = element.querySelector(".markdown-link-favicon");
                return {
                  markPainted: before.display !== "none" && before.content !== "none",
                  faviconShown: favicon ? getComputedStyle(favicon).display !== "none" : null,
                  paddingLeft: style.paddingLeft,
                  paddingRight: style.paddingRight,
                };
              }),
            );
          const inHeading = await paint(".in-heading > a");
          const inBody = await paint(".in-body > a");
          expect(inHeading).toHaveLength(8);
          for (const link of inHeading) {
            expect(link.markPainted).toBe(false);
            expect(link.faviconShown).not.toBe(true);
            expect(link.paddingLeft).toBe(link.paddingRight);
          }
          expect(inBody).toHaveLength(16);
          expect(inBody.filter((link) => link.markPainted)).toHaveLength(8);
          expect(inBody.filter((link) => link.faviconShown)).toHaveLength(4);
        },
      );
    },
  );

  it.each(["light", "dark"] as const)(
    "centers the GitHub chip icon on the chip's first line in body text and h3 in %s",
    async (themeMode) => {
      await fixture.withPage(
        `chip-icon-${themeMode}`,
        chatDocument(headingMarkup, themeMode),
        async (page) => {
          const offsets = await page
            .locator(".chat-text .in-body > a.markdown-github-item")
            .evaluateAll((chips) =>
              chips.map((chip) => {
                const style = getComputedStyle(chip);
                const icon = getComputedStyle(chip, "::before");
                const iconCenter = Number.parseFloat(icon.top) + Number.parseFloat(icon.height) / 2;
                const lineCenter =
                  Number.parseFloat(style.paddingTop) + Number.parseFloat(style.lineHeight) / 2;
                return iconCenter - lineCenter;
              }),
            );
          expect(offsets).toHaveLength(2);
          for (const offset of offsets) {
            expect(Math.abs(offset)).toBeLessThan(0.25);
          }
        },
      );
    },
  );
});
