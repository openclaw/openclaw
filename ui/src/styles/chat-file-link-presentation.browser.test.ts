import type { Locator, Page } from "playwright";
import { beforeAll, expect, it } from "vitest";
import { readStyles, styleDocument, styleFixture } from "./style-fixture.test-support.ts";

const fixture = styleFixture("chat-file-link-presentation-");

// Match styles/chat.ts: sidebar-markdown must load after chat/text.
function chatDocument(body: string, theme: "dark" | "light") {
  return styleDocument(
    readStyles(
      "styles/base",
      "styles/chat/startup-layout",
      "styles/chat/text",
      "styles/sidebar-markdown",
    ),
    body,
    theme === "light" ? 'data-theme="light" data-theme-mode="light"' : 'data-theme="dark"',
  );
}

// Short references stay atomic; qualified labels may wrap within their chip.
const LINK_FORMS = (
  [
    ["issue", "issue", "#123309", "then follow-up tracked in ", true],
    ["pull", "pull", "#3434", "then the fix is in ", true],
    ["repository-ref", "pull", "openclaw/openclaw#3434", "then see ", false],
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
    <div class="chat-text" id="column-${id}">Reproduce the failing run and read the notes
      first, ${lead}<a id="${id}" class="${className}" ${kind ? `data-github-kind="${kind}"` : ""} href="https://github.com/openclaw/openclaw"
      >${label}</a> before landing the fix.</div>`,
).join("");

// The reported list-edge reference includes a path the parser cannot shorten.
const LONG_CHIP_PATH = "packages/gateway-protocol/src/session-transport-envelope.ts";

// Unbroken labels need overflow-wrap.
function separationCase(id: string, filePath: string, line?: number, label = filePath) {
  return { id: `sep-${id}`, filePath, line, label };
}
const SEPARATION_CASES = [separationCase("enormous", `${"abcdefghij".repeat(24)}.ts`, 7)];

// The panel does not inherit chat-text's wrapping and clips horizontal overflow.
const WRAP_CONTAINERS = ["chat-text", "sidebar-markdown"] as const;
type WrapContainer = (typeof WRAP_CONTAINERS)[number];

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
  return chatDocument(
    `
    <div class="${container}" id="column">
      <p><a id="long-chip" class="markdown-file-link" data-file-kind="code"
        data-file-path="${LONG_CHIP_PATH}">${LONG_CHIP_PATH}</a></p>
      ${separationLinks}
    </div>${githubMarkup}`,
    themeMode,
  );
}

// One range probe owns the shared width sweep; each assertion keeps its own contract.
async function probeWrap(themeMode: "dark" | "light", container: WrapContainer) {
  return fixture.withPage(
    `${themeMode}-${container}`,
    wrapFixtureDocument(themeMode, container),
    (page) =>
      page.evaluate(
        ({ caseIds }) => {
          const resolve = (selector: string) => {
            const element = document.querySelector(selector);
            if (!(element instanceof HTMLElement)) {
              throw new Error(`Missing link fixture: ${selector}`);
            }
            return element;
          };
          const measure = (id: string, columnId: string, min: number, max: number) => {
            const element = resolve("#" + id),
              column = resolve("#" + columnId);
            const text = element.firstChild;
            if (!text) {
              throw new Error(`Missing label: ${id}`);
            }
            const range = document.createRange(),
              samples = [];
            for (let width = min; width <= max; width += 4) {
              column.style.width = `${width}px`;
              const rect = element.getBoundingClientRect();
              range.selectNodeContents(element);
              samples.push({
                fragments: element.getClientRects().length,
                width: rect.width,
                columnWidth: width,
                labelOverflowPx:
                  range.getBoundingClientRect().right - column.getBoundingClientRect().right,
              });
            }
            return samples;
          };
          return {
            long: measure("long-chip", "column", 220, 900),
            separation: Object.fromEntries(
              caseIds.map((id) => [id, measure(id, "column", 40, 320)] as const),
            ),
          };
        },
        {
          caseIds: SEPARATION_CASES.map((row) => row.id),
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
