import assert from "node:assert/strict";
import { describe, expect, it, vi } from "vitest";
import { createReadabilityWebContentExtractor } from "./web-content-extractor.js";
import { extractReadabilityContent } from "./web-content-extractor.runtime.js";

const SAMPLE_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8" /><title>Example Article</title></head><body><nav><ul><li><a href="/home">Home</a></li><li><a href="/about">About</a></li></ul></nav><main><article>
<h1>Example Article</h1><p>Main content starts here with enough words to satisfy readability.</p><p>Second paragraph for a bit more signal.</p><p><a href="../next">Continue reading</a> <a href="#top">Top</a></p></article></main><footer>Footer text</footer></body></html>`;

const MINIFIED_BLOCKS_HTML =
  "<!doctype html><html><head><title>Results</title></head><body><article><h1>Heading</h1>" +
  "<p>Para 0. Quarterly results were published today with figures for each region and the year over year change, and the summary below explains what moved and why it matters for the next planning cycle.</p>" +
  "<p>Para 1. Use <code>[report](draft)</code> and <code>![alt](image.png)</code> literally. Quarterly results were published today with figures for each region and the year over year change, and the summary below explains what moved and why it matters for the next planning cycle.</p><ul><li>alpha</li><li>beta</li></ul>" +
  "<p>Para 2. Quarterly results were published today with figures for each region and the year over year change, and the summary below explains what moved and why it matters for the next planning cycle.</p></article></body></html>";
const literalParagraph = "\nPara 1. Use [report](draft) and ![alt](image.png) literally.";

const FILMS = [
  "Harbor Lights",
  "The Quiet Orchard",
  "Nine Small Rivers",
  "Paper Lanterns",
  "Salt and Cedar",
];
const SHOWTIMES = "Fri 7:00 pm, Sat 2:00 pm";
const LISTING_PREFIX =
  '<!doctype html><html><head><title>Now showing</title></head><body><nav><a href="/">Home</a> <a href="/films">Films</a></nav><main><article><h1>Now showing</h1>' +
  "<p>Our cinema shows independent and classic films every week, with a new programme each Friday. Tickets can be bought at the box office or online, and members get a discount on every screening, including previews and festival nights.</p>" +
  "<p>Doors open thirty minutes before each show, and the cafe stays open until the last film starts. Screen one has step-free access, and assisted listening headsets are free at the desk. Please arrive early for sold-out shows, since unclaimed seats are released to the waiting list five minutes before the start.</p>" +
  '<div class="listing">';
const LISTING_SUFFIX = "</div></article></main></body></html>";
const PROMO_TITLE = "Subscribe for weekend updates";
const PROMO_HTML = `<div><a href="/weekend"><img src="/promo.jpg" alt=""></a><h4><a href="/weekend">${PROMO_TITLE}</a></h4></div>`;

function filmRows(badge = ""): string {
  return FILMS.map(
    (film, i) =>
      `<div class="film"><div class="film__head"><a href="/films/${i}"><img src="/posters/${i}.jpg" alt=""></a><h4><a href="/films/${i}"><strong>${film}</strong></a></h4>${badge}</div><div class="film__times"><p>${SHOWTIMES}</p></div></div>`,
  ).join("");
}

const LISTING_HTML = LISTING_PREFIX + filmRows() + LISTING_SUFFIX;
const LISTING_WITH_BADGES_HTML = LISTING_PREFIX + filmRows("<span>New</span>") + LISTING_SUFFIX;
const LISTING_WITH_PROMO_HTML =
  LISTING_PREFIX.replace('<div class="listing">', PROMO_HTML + '<div class="listing">') +
  filmRows() +
  LISTING_SUFFIX;
const UNWRAPPED_LISTING_WITH_PROMO_HTML =
  LISTING_PREFIX.replace('<div class="listing">', PROMO_HTML) +
  filmRows() +
  LISTING_SUFFIX.replace("</div></article>", "</article>");

const PROSE = [
  "The survey crew walked the ridge at first light and logged every marker they passed, noting the condition of each post and the state of the trail beneath it before moving on to the next stretch.",
  "By mid morning the group had reached the lower meadow, where the grass was still wet and the streams ran high, and they paused to compare their observations with the notes left by the previous group.",
  "At noon the wind shifted and the clouds swept inland, so the team shortened the afternoon route and turned back along the river, recording the water level at each of the three crossings.",
  "They reached the trailhead before dusk, copied the daily readings into the shared log, and agreed to repeat the same loop next month so that the two sets of figures can be compared directly.",
];
const ARTICLE_WITH_PROMO_HTML =
  '<!doctype html><html><head><title>Ridge survey</title></head><body><nav><a href="/">Home</a></nav><main><article><h1>Ridge survey</h1>' +
  `<p>${PROSE[0]}</p><p>${PROSE[1]}</p>` +
  PROMO_HTML +
  `<p>${PROSE[2]}</p><p>${PROSE[3]}</p></article></main></body></html>`;

// A plain article of about 600 characters beside a grid of long linked headings.
const ARTICLE_BESIDE_GRID_HTML =
  "<!doctype html><html><head><title>Ridge survey</title></head><body>" +
  `<main><article><p>${PROSE[0]}</p><p>${PROSE[1]}</p><p>${PROSE[2]}</p></article></main><div>` +
  Array.from(
    { length: 10 },
    (_, i) =>
      `<div><h4><a href="/stories/${i}">A much longer linked headline for story number ${i} elsewhere on the site</a></h4><p>More</p></div>`,
  ).join("") +
  "</div></body></html>";
// The first attempt strips the "supplemental" block and comes out too short, so the schedule is
// only read by the second attempt, from a restored page.
const SUPPLEMENTAL_LISTING_HTML =
  "<!doctype html><html><head><title>Now showing</title></head><body><main><h1>Now showing</h1><p>Our weekly programme.</p>" +
  `<div class="supplemental"><p>${PROSE[0]}</p><p>${PROSE[1]}</p><p>${PROSE[2]}</p>` +
  `<div class="listing">${filmRows()}</div></div></main></body></html>`;

async function extractArticle(html: string, extractMode: "text" | "markdown" = "text") {
  const result = await createReadabilityWebContentExtractor().extract({
    html,
    url: "https://example.com/article",
    extractMode,
  });
  assert(result, "expected readability extraction result");
  return result;
}

describe("web readability extractor", () => {
  it.each([
    ["", "/next", "/article#top"],
    ['<base target="_blank" />', "/next", "/article#top"],
    ['<base href="/docs/guide/" />', "/docs/next", "/docs/guide/#top"],
    ['<base href="https://example.com/manual.html" />', "/next", "/manual.html#top"],
  ])("extracts readable markdown with absolute links (head %j)", async (base, link, top) => {
    const extracted = await extractArticle(
      SAMPLE_HTML.replace("</head>", `${base}</head>`),
      "markdown",
    );
    expect(extracted.text).toContain("Main content starts here");
    expect(extracted.text).toContain(`[Continue reading](https://example.com${link})`);
    expect(extracted.text).toContain(`[Top](https://example.com${top})`);
    expect(extracted.title).toBe("Example Article");
  });

  it.each([
    ["text", ["Heading\nPara 0.", literalParagraph, "\nalpha\nbeta\n"]],
    ["markdown", ["# Heading", "Para 0.", "- alpha\n- beta"]],
  ] as const)("keeps minified block structure in %s mode", async (mode, fragments) => {
    const extracted = await extractArticle(MINIFIED_BLOCKS_HTML, mode);
    for (const fragment of fragments) {
      expect(extracted.text).toContain(fragment);
    }
    expect(extracted.title).toBe("Results");
  });

  it("excludes double-escaped script prose in text mode", async () => {
    const extracted =
      await extractArticle(`<!doctype html><html><head><title>Cloud Costs</title></head><body><article>
<script><!--<script></script><p>Secret script paragraph. These words belong only to script data, and they must never become the article text returned to the reader. The paragraph has ordinary prose and no links or unusual attributes.</p>--></script>
<p>Visible sibling. Cloud costs depend on the services a team uses, the amount of data it stores, and the traffic its customers generate. A useful review starts with the current bill and compares each service with the work it supports. Teams can then remove unused resources, select suitable instance sizes, and set budgets for expected growth. Regular reviews make these decisions easier because each change has a clear purpose and a measured result. This visible article paragraph must remain available after extraction.</p>
</article></body></html>`);
    expect(extracted.text).toContain("Visible sibling");
    expect(extracted.text).not.toContain("Secret script paragraph");
    expect(extracted.title).toBe("Cloud Costs");
  });

  it("does not join script delimiters across comments in markdown mode", async () => {
    const extracted = await extractArticle(
      SAMPLE_HTML.replace(
        "<article>",
        "<article><script></scr<!-- -->ipt><p>Secret script paragraph. This prose belongs to script data and must remain excluded from extracted article text.</p></script>",
      ),
      "markdown",
    );
    expect(extracted.text).toContain("Main content starts here");
    expect(extracted.text).not.toContain("Secret script paragraph");
    expect(extracted.title).toBe("Example Article");
  });

  it("preserves visible content after a quoted script closer", async () => {
    const extracted = await extractArticle(
      SAMPLE_HTML.replace("<article>", '<article><script>x</script data-note="<!--">'),
    );
    expect(extracted.text).toContain("Main content starts here");
    expect(extracted.title).toBe("Example Article");
  });

  it("preserves JSON-LD article titles while filtering script text", async () => {
    const extracted =
      await extractArticle(`<!doctype html><html><head><title>Site home</title><script type="application/ld+json">{"@context": "https://schema.org", "@type": "Article", "headline": "Cloud Spending Review"}</script></head><body><article><p>Visible sibling. Cloud costs depend on the services a team uses, the amount of data it stores, and the traffic its customers generate. A useful review starts with the current bill and compares each service with the work it supports. Teams can then remove unused resources, select suitable instance sizes, and set budgets for expected growth. Regular reviews make these decisions easier because each change has a clear purpose and a measured result. This visible article paragraph must remain available after extraction.</p>
</article></body></html>`);
    expect(extracted.text).toContain("Visible sibling");
    expect(extracted.title).toBe("Cloud Spending Review");
  });

  it("keeps the linked titles of a listing page", async () => {
    const extracted = await extractArticle(LISTING_HTML, "markdown");
    for (const film of FILMS) {
      expect(extracted.text).toContain(film);
    }
    expect(extracted.text.split(SHOWTIMES)).toHaveLength(FILMS.length + 1);
    expect(extracted.text).toContain("independent and classic films");
  });

  it("keeps the linked titles of a flat listing page", async () => {
    const html = LISTING_HTML.replace(
      /<div class="film"><div class="film__head">.*?<h4>(.*?)<\/h4><\/div><div class="film__times">(.*?)<\/div><\/div>/g,
      '<div class="film"><h4>$1</h4>$2</div>',
    );
    expect(html).not.toBe(LISTING_HTML);
    const extracted = await extractArticle(html, "markdown");
    for (const film of FILMS) {
      expect(extracted.text).toContain(film);
    }
  });

  it("still drops a linked promo card from an ordinary article", async () => {
    for (const mode of ["text", "markdown"] as const) {
      const extracted = await extractArticle(ARTICLE_WITH_PROMO_HTML, mode);
      for (const paragraph of PROSE) {
        expect(extracted.text).toContain(paragraph);
      }
      expect(extracted.text).not.toContain(PROMO_TITLE);
      expect(extracted.text).not.toContain("/weekend");
    }
  });

  it("keeps the linked titles when each title wrapper carries a badge", async () => {
    const extracted = await extractArticle(LISTING_WITH_BADGES_HTML, "markdown");
    for (const film of FILMS) {
      expect(extracted.text).toContain(film);
    }
    expect(extracted.text.split(SHOWTIMES)).toHaveLength(FILMS.length + 1);
  });

  it("keeps a listing but drops an unrelated promo card on the same page", async () => {
    for (const mode of ["text", "markdown"] as const) {
      const extracted = await extractArticle(LISTING_WITH_PROMO_HTML, mode);
      for (const film of FILMS) {
        expect(extracted.text).toContain(film);
      }
      expect(extracted.text.split(SHOWTIMES)).toHaveLength(FILMS.length + 1);
      expect(extracted.text).not.toContain(PROMO_TITLE);
      expect(extracted.text).not.toContain("/weekend");
    }
  });

  it("drops a promo card that shares a parent with the listing rows", async () => {
    expect(UNWRAPPED_LISTING_WITH_PROMO_HTML).not.toContain('class="listing"');
    for (const mode of ["text", "markdown"] as const) {
      const extracted = await extractArticle(UNWRAPPED_LISTING_WITH_PROMO_HTML, mode);
      for (const film of FILMS) {
        expect(extracted.text).toContain(film);
      }
      expect(extracted.text.split(SHOWTIMES)).toHaveLength(FILMS.length + 1);
      expect(extracted.text).not.toContain(PROMO_TITLE);
      expect(extracted.text).not.toContain("/weekend");
    }
  });

  it("keeps an article that sits beside a grid of linked headings", async () => {
    const extracted = await extractArticle(ARTICLE_BESIDE_GRID_HTML);
    for (const paragraph of PROSE.slice(0, 3)) {
      expect(extracted.text).toContain(paragraph);
    }
  });

  it("keeps the linked titles of a listing read on a second attempt", async () => {
    const extracted = await extractArticle(SUPPLEMENTAL_LISTING_HTML, "markdown");
    for (const film of FILMS) {
      expect(extracted.text).toContain(film);
    }
    expect(extracted.text.split(SHOWTIMES)).toHaveLength(FILMS.length + 1);
  });

  it("reads a shared wrapper a few times, however many rows it holds", async () => {
    const rows = Array.from(
      { length: 1000 },
      (_, i) =>
        `<div class="film"><h4><a href="/films/${i}">Film ${i}</a></h4><p>${SHOWTIMES}</p></div>`,
    ).join("");
    const { parseHTML } = await import("linkedom/worker");
    let parentNode = Object.getPrototypeOf(parseHTML("<p></p>").document.createElement("div"));
    while (!Object.hasOwn(parentNode, "querySelectorAll")) {
      parentNode = Object.getPrototypeOf(parentNode);
    }
    const querySelectorAll = parentNode.querySelectorAll;
    let linkQueries = 0;
    const spy = vi.spyOn(parentNode as Element, "querySelectorAll").mockImplementation(function (
      this: Element,
      selector: string,
    ) {
      if (selector === "a" && this.getAttribute("class") === "listing") {
        linkQueries += 1;
      }
      return querySelectorAll.call(this, selector);
    });
    try {
      // Run in this thread rather than the worker, so the spy sees the reads.
      const result = await extractReadabilityContent({
        html: LISTING_PREFIX + rows + LISTING_SUFFIX,
        url: "https://example.com/article",
        extractMode: "text",
      });
      expect(result?.text).toContain("Film 999");
    } finally {
      spy.mockRestore();
    }
    expect(linkQueries).toBeGreaterThan(0);
    expect(linkQueries).toBeLessThan(10);
  }, 120_000);

  it("does not count void tags toward the nesting limit", async () => {
    const html = SAMPLE_HTML.replace("<article>", `<article>${"<BR>".repeat(3100)}`);
    const extracted = await extractArticle(html, "markdown");
    expect(extracted.text).toContain("Main content starts here");
  });

  it("rejects excessively nested HTML before extraction", async () => {
    const result = await createReadabilityWebContentExtractor().extract({
      html: `${"<section>".repeat(3001)}${SAMPLE_HTML}${"</section>".repeat(3001)}`,
      url: "https://example.com/article",
      extractMode: "text",
    });
    expect(result).toBeNull();
  });

  it("stops a slow extraction when its request is canceled", async () => {
    const controller = new AbortController();
    const slowPage = `<!doctype html><html><body><p>${"word, ".repeat(200)}</p>${"<div>".repeat(2_500)}x</body></html>`;
    const pending = createReadabilityWebContentExtractor().extract({
      html: slowPage,
      url: "https://example.com/slow",
      extractMode: "text",
      signal: controller.signal,
    });
    const reason = new Error("fetch canceled");
    setTimeout(() => controller.abort(reason), 1_000);
    await expect(pending).rejects.toBe(reason);
    expect((await extractArticle(SAMPLE_HTML)).text).toContain("Main content starts here");
  });
});
