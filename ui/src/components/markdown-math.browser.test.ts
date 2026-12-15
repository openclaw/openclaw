import { afterEach, describe, expect, it } from "vitest";
import { userEvent } from "vitest/browser";
import { compileTranscriptSearch } from "../pages/chat/chat-transcript-query.ts";
import "../styles/chat/text.css";
import { getLoadedMarkdownMath, loadMarkdownMath } from "./markdown-math-element.ts";
import { markdownTableCopyText } from "./markdown-tables.ts";
import { toStreamingMarkdownParts } from "./markdown.test-support.ts";
import { toSanitizedMarkdownHtml } from "./markdown.ts";
import { revealInlineInScrollRegion } from "./scroll-state.ts";

const leafTag = "openclaw-markdown-math";

function mount(markdown: string, options = {}) {
  const host = document.createElement("article");
  host.innerHTML = toSanitizedMarkdownHtml(markdown, options);
  document.body.append(host);
  return host;
}

function typeset(host: HTMLElement): Promise<void> {
  if (host.querySelector(".katex")) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const observer = new MutationObserver(() => {
      if (host.querySelector(".katex")) {
        observer.disconnect();
        resolve();
      }
    });
    observer.observe(host, { childList: true, subtree: true });
  });
}

function waitForPaint(): Promise<void> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  });
}

afterEach(() => {
  document.body.replaceChildren();
});

describe("Control UI lazy LaTeX rendering", () => {
  it("loads equation search text only after source and visible prose miss", async () => {
    const message = {
      role: "assistant",
      content: String.raw`The **latency** is \(25\text{ ms}\).`,
    };
    expect(compileTranscriptSearch("The latency is").matches!(message)).toBe(true);
    expect(getLoadedMarkdownMath()).toBeUndefined();
    const search = compileTranscriptSearch("25 ms");
    const ready = Promise.withResolvers<void>();
    const stop = search.subscribe!(ready.resolve);
    expect(search.matches!(message)).toBe(false);
    await ready.promise;
    stop();
    expect(search.matches!(message)).toBe(true);
    const hidden = { role: "assistant", content: String.raw`\(\phantom{25\text{ ms}}\)` };
    expect(search.matches!(hidden)).toBe(false);
    expect(compileTranscriptSearch(String.raw`\phantom`).matches!(hidden)).toBe(true);
    const linked = {
      role: "assistant",
      content: String.raw`agent:main:design-notes took \(25\text{ ms}\).`,
    };
    let title = "Design notes";
    const combined = compileTranscriptSearch("Design notes took 25 ms", () => title);
    expect(combined.matches!(linked)).toBe(true);
    title = "Updated notes";
    expect(compileTranscriptSearch("Updated notes took", () => title).matches!(linked)).toBe(true);
    expect(combined.matches!(linked)).toBe(false);
    const fraction = { role: "assistant", content: String.raw`\(\frac{1}{2}\)` };
    for (const [query, content] of [
      ["12", fraction.content],
      ["31", String.raw`\(3\frac{1}{2}\)`],
      ["23", String.raw`\(\frac{1}{2}3\)`],
    ] as const) {
      expect(compileTranscriptSearch(query).matches!({ role: "assistant", content })).toBe(false);
    }
    expect(compileTranscriptSearch("1 2").matches!(fraction)).toBe(false);
    expect(compileTranscriptSearch("2").matches!(fraction)).toBe(true);
  });

  it("automatically typesets completed cached snapshots on every Markdown surface", async () => {
    const source = "Euler: \\(e^{i\\pi}+1=0\\)\n\n$$\n\\int_0^1 x^2 dx = \\frac{1}{3}\n$$";
    const cached = toSanitizedMarkdownHtml(source);
    expect(cached).not.toContain('class="katex"');
    for (const options of [{}, { mode: "document" as const }, { progressBars: true }]) {
      const host = mount(source, options);
      await typeset(host);
      expect(host.querySelectorAll(".katex")).toHaveLength(2);
      const inline = host.querySelector<HTMLElement>(".katex")!;
      expect(inline.getBoundingClientRect().width).toBeGreaterThan(0);
      expect(getComputedStyle(inline).fontFamily).toContain("KaTeX_Main");
      expect(host.querySelector(".katex-display math")).not.toBeNull();
      expect(host.querySelector("a")).toBeNull();
    }
    expect(toSanitizedMarkdownHtml(source)).toBe(cached);
    const fonts = await document.fonts.load("16px KaTeX_Main", "=");
    expect(fonts.map((font) => font.status)).toEqual(["loaded"]);
    expect(
      performance.getEntriesByType("resource").some((entry) => {
        const url = new URL(entry.name);
        return (
          /\/KaTeX_[^/]+\.(?:woff2?|ttf)$/u.test(url.pathname) && !url.searchParams.has("inline")
        );
      }),
    ).toBe(false);
  });

  it("styles math in shadow-root document previews before committing output", async () => {
    const shell = document.createElement("section");
    const root = shell.attachShadow({ mode: "open" });
    const host = document.createElement("article");
    host.innerHTML = toSanitizedMarkdownHtml("\\(x^2\\)", { mode: "document" });
    root.append(host);
    document.body.append(shell);
    await typeset(host);
    expect(getComputedStyle(host.querySelector(".katex")!).fontFamily).toContain("KaTeX_Main");
    expect(root.adoptedStyleSheets).toHaveLength(1);
  });

  it("copies table fractions as TeX after typesetting without removing MathML", async () => {
    const host = mount(
      "| Formula | Note |\n| --- | --- |\n| \\(\\frac{1}{2}\\) | Keep \\[y\\] and `code` |",
    );
    const table = host.querySelector("table")!;
    const expected = "Formula\tNote\n\\(\\frac{1}{2}\\)\tKeep \\[y\\] and code";
    expect(markdownTableCopyText(table)).toBe(expected);
    await typeset(host);
    expect(markdownTableCopyText(table)).toBe(expected);
    expect(table.querySelectorAll("math")).toHaveLength(2);
  });

  it("does not enqueue code, currency, URLs, or unfinished streamed math", () => {
    const source = "Prices $5 or $10. `\\(x\\)` https://example.com/$$schema$$ \\(unfinished";
    expect(mount(source).querySelector(leafTag)).toBeNull();
    const host = document.createElement("article");
    host.innerHTML = toStreamingMarkdownParts("before\n\n$$\nx^2", {}, "lazy-incomplete").join("");
    document.body.append(host);
    expect(host.querySelector(leafTag)).toBeNull();
  });

  it("does not commit to disposed leaves and resumes retained DOM on connection", async () => {
    const retired = mount("\\(retired\\)");
    retired.remove();
    const current = mount("\\(current\\)");
    await typeset(current);
    expect(retired.querySelector(".katex")).toBeNull();
    document.body.append(retired);
    await typeset(retired);
    const rendered = retired.querySelector(".katex");
    retired.remove();
    document.body.append(retired);
    expect(retired.querySelector(".katex")).toBe(rendered);
  });
  it("keeps wide display math keyboard-focusable and both ends reachable", async () => {
    const source =
      "$$" + Array.from({ length: 35 }, (_, index) => "x_{" + index + "}").join("+") + "$$";
    const host = mount(source);
    host.style.width = "180px";
    await typeset(host);
    const leaf = host.querySelector<HTMLElement>(leafTag)!;
    const scroller = [leaf, ...leaf.querySelectorAll<HTMLElement>("*")].find(
      (element) =>
        /^(auto|scroll)$/.test(getComputedStyle(element).overflowX) &&
        element.clientWidth > 0 &&
        element.scrollWidth > element.clientWidth,
    );
    expect(scroller, "wide math needs a local horizontal reading surface").toBeDefined();
    const readingSurface = scroller!;
    readingSurface.focus();
    expect(document.activeElement).toBe(readingSurface);
    await userEvent.keyboard("{ArrowRight>}");
    try {
      await expect.poll(() => readingSurface.scrollLeft).toBeGreaterThan(0);
    } finally {
      await userEvent.keyboard("{/ArrowRight}");
    }
    expect(readingSurface.getBoundingClientRect().width).toBeLessThanOrEqual(180);
    const groups = leaf.querySelectorAll<HTMLElement>(".katex-html > .katex-base");
    expect(groups.length).toBeGreaterThan(0);
    readingSurface.scrollTo({ left: 0, behavior: "instant" });
    expect(groups[0]!.getBoundingClientRect().left).toBeGreaterThanOrEqual(
      readingSurface.getBoundingClientRect().left - 1,
    );
    readingSurface.scrollLeft = readingSurface.scrollWidth;
    expect(readingSurface.scrollLeft).toBeGreaterThan(0);
    expect(groups[groups.length - 1]!.getBoundingClientRect().right).toBeLessThanOrEqual(
      readingSurface.getBoundingClientRect().right + 1,
    );
  });
  it("lets readers scroll to the end of a wide inline fraction", async () => {
    const host = mount(String.raw`Result: \(1 + \frac{${"x+".repeat(35)}z}{2}\).`);
    host.style.width = "180px";
    await typeset(host);
    const fraction = host.querySelector<HTMLElement>(".mfrac")!;
    const paneRight = host.getBoundingClientRect().right;
    expect(fraction.getBoundingClientRect().right).toBeGreaterThan(paneRight);
    const viewport = fraction.closest<HTMLElement>(".markdown-math-inline-group")!;
    viewport.scrollLeft = viewport.scrollWidth;
    expect(fraction.getBoundingClientRect().right).toBeLessThanOrEqual(paneRight + 1);
  });
  it("reveals the matching label in a wide inline fraction", async () => {
    const host = mount(String.raw`Result: \(\frac{${"x+".repeat(35)}\text{Closing balance}}{2}\).`);
    host.style.width = "180px";
    await typeset(host);
    const { range, clip } =
      compileTranscriptSearch("Closing balance").highlightMatcher!.firstMatch(host)!;
    expect(range.toString().replaceAll("\u00a0", " ")).toBe("Closing balance");
    expect(range.getBoundingClientRect().left).toBeGreaterThan(host.getBoundingClientRect().right);
    revealInlineInScrollRegion(clip!, range);
    expect(range.getBoundingClientRect().left).toBeGreaterThanOrEqual(
      host.getBoundingClientRect().left - 1,
    );
    expect(range.getBoundingClientRect().right).toBeLessThanOrEqual(
      host.getBoundingClientRect().right + 1,
    );
  });

  it("fades only the clipped edges of overflowing display math", async () => {
    const wide = mount("$$" + Array.from({ length: 35 }, (_, i) => `x_{${i}}`).join("+") + "$$");
    const short = mount("$$x^2$$");
    wide.style.width = short.style.width = "180px";
    await Promise.all([typeset(wide), typeset(short)]);
    const leaf = wide.querySelector<HTMLElement>(leafTag)!;
    const fade = () => getComputedStyle(leaf).maskImage;
    expect(getComputedStyle(short.querySelector(leafTag)!).maskImage).toBe("none");
    if (!CSS.supports("animation-timeline: scroll()")) {
      return;
    }
    await waitForPaint();
    const start = fade();
    expect(start).toContain("gradient");
    leaf.scrollLeft = leaf.scrollWidth;
    await waitForPaint();
    expect(fade()).toContain("gradient");
    expect(fade()).not.toBe(start);
    await userEvent.tab();
    expect(document.activeElement).toBe(leaf);
    expect(fade()).toBe("none");
  });

  it.each([
    ["⟹", String.raw`P \implies Q`],
    ["≠", String.raw`a \neq b`],
    ["≠", String.raw`a \ne b`],
    ["x ≤ y", String.raw`x \leq y`],
    ["x ≤ y", String.raw`x\leq y`],
    ["A ∣ B", String.raw`P(A\mid B)`],
    ["A ∥ B", String.raw`A\parallel B`],
  ])("finds %s rendered by %s", async (symbol, equation) => {
    const markdown = `\\(${equation}\\)`;
    await loadMarkdownMath();
    const search = compileTranscriptSearch(symbol);
    expect(search.matches!({ role: "assistant", content: markdown })).toBe(true);
    const host = mount(markdown);
    await typeset(host);
    expect(host.querySelector("math")!.textContent).toContain(symbol.replaceAll(" ", ""));
    const match = search.highlightMatcher!.firstMatch(host)!;
    expect(match.range.getBoundingClientRect().width).toBeGreaterThan(0);
  });

  it("keeps radicals and function arguments distinct in Find", async () => {
    const label = "Long reference label ".repeat(12);
    const content = String.raw`\(\text{${label}}3\sqrt{2}x+\sqrt{2}3+\sin{30}\)`;
    const host = mount(content);
    host.className = "chat-text";
    host.style.width = "180px";
    await typeset(host);
    await document.fonts.ready;
    const message = { role: "assistant", content };
    for (const digits of ["32", "23"]) {
      const search = compileTranscriptSearch(digits);
      expect(search.matches!(message)).toBe(false);
      expect(search.highlightMatcher!.firstMatch(host)).toBeNull();
    }
    const radical = compileTranscriptSearch("3√2x");
    expect(radical.matches!(message)).toBe(true);
    const { range, clip } = radical.highlightMatcher!.firstMatch(host)!;
    const viewport = host.querySelector(".markdown-math-inline-group")!;
    expect(clip).toBe(viewport);
    expect(range.getBoundingClientRect().left).toBeGreaterThan(
      viewport.getBoundingClientRect().right,
    );
    revealInlineInScrollRegion(viewport, range);
    expect(range.getBoundingClientRect().right).toBeLessThanOrEqual(
      viewport.getBoundingClientRect().right + 1,
    );
    const search = compileTranscriptSearch("sin 30");
    expect(search.matches!(message)).toBe(true);
    expect(search.highlightMatcher!.firstMatch(host)?.range.toString()).toBe("sin30");
  });

  it("keeps or brings a wide equation’s standalone radical sign into view", async () => {
    const label = "Calibrated reference signal for a narrow panel ".repeat(8).trim();
    const prefix = "Earlier reference measurements for this experiment ".repeat(7);
    const search = compileTranscriptSearch("√");
    const signInView: boolean[] = [];
    for (const leadingText of ["", prefix]) {
      const content = String.raw`\(\text{${leadingText}}\sqrt{\text{${label}}}\)`;
      const host = mount(content);
      host.className = "chat-text";
      host.style.width = "180px";
      await typeset(host);
      await document.fonts.ready;
      const viewport = host.querySelector(".markdown-math-inline-group")!;
      const sign = host.querySelector(".katex-html .mord.sqrt svg")!;
      const bounds = viewport.getBoundingClientRect();
      const leadingEdgeIsVisible = () => {
        const { left } = sign.getBoundingClientRect();
        return left >= bounds.left - 1 && left < bounds.right;
      };
      expect(leadingEdgeIsVisible()).toBe(!leadingText);
      expect(search.matches!({ role: "assistant", content })).toBe(true);
      const match = search.highlightMatcher!.firstMatch(host)!;
      expect(match.clip).toBe(viewport);
      revealInlineInScrollRegion(viewport, match.inlineTarget ?? match.range);
      signInView.push(leadingEdgeIsVisible());
    }
    expect(signInView).toEqual([true, true]);
  });

  it("reveals a phrase across a single script without selecting the whole equation", async () => {
    for (const content of [String.raw`\(x^2y+z\)`, String.raw`\(x_2y+z\)`]) {
      const host = mount(content);
      await typeset(host);
      const search = compileTranscriptSearch("x 2 y");
      expect(search.matches!({ role: "assistant", content })).toBe(true);
      const matcher = search.highlightMatcher!;
      expect(matcher.firstMatch(host)?.range.toString().replaceAll("\u200b", "")).toBe("x2y");
      expect(matcher.matchBlock(host).nodes.map(({ node }) => node.textContent)).toEqual([
        "x",
        "2",
        "y",
      ]);
    }
  });

  it("finds displayed unary signs without joining binary operators", async () => {
    await loadMarkdownMath();
    for (const [source, query] of [
      ["-1", "−1"],
      ["(-1)", "−1"],
      ["x=-1", "−1"],
      ["x=+ 1", "+1"],
      [String.raw`x=\textcolor{red}{+ 1}`, "+1"],
      [String.raw`x=\textcolor{red}{}+ 1`, "+1"],
      [String.raw`\pm 1`, "±1"],
      [String.raw`\mp 1`, "∓1"],
      [String.raw`x\approx-1`, "−1"],
      [String.raw`x\textcolor{red}{\approx}-1`, "−1"],
      [String.raw`x=\quad-1`, "−1"],
      [String.raw`x\xrightarrow{t}-1`, "−1"],
      [String.raw`\left|-1\right|`, "−1"],
      ["(-1,-2)", "−2"],
    ] as const) {
      const content = String.raw`\(${source}\)`;
      const search = compileTranscriptSearch(query);
      expect(search.matches!({ role: "assistant", content })).toBe(true);
      const host = mount(content);
      await typeset(host);
      expect(search.highlightMatcher!.firstMatch(host)?.range.toString()).toBe(query);
    }
    for (const [source, query] of [
      ["x+ 1", "+1"],
      [String.raw`x\textcolor{red}{+ 1}`, "+1"],
      [String.raw`x\textcolor{red}{}+ 1`, "+1"],
      [String.raw`x\pm 1`, "±1"],
      [String.raw`x\mp 1`, "∓1"],
      ["x-1", "−1"],
      ["(x)-1", "−1"],
      [String.raw`\left|x\right|-1`, "−1"],
    ] as const) {
      const content = String.raw`\(${source}\)`;
      const search = compileTranscriptSearch(query);
      expect(search.matches!({ role: "assistant", content }), source).toBe(false);
    }
  });

  it("does not join an indexed root’s radicand and index into a phrase", async () => {
    const label = "Long reference label ".repeat(12);
    const equation = String.raw`\(\text{${label}}\sqrt[3]{8}\)`;
    const host = mount(`${equation} elapsed. Literal: 8 3.`);
    host.className = "chat-text";
    host.style.width = "180px";
    await typeset(host);
    await document.fonts.ready;
    const search = compileTranscriptSearch("8 3");
    expect(search.matches!({ role: "assistant", content: equation })).toBe(false);
    expect(search.highlightMatcher!.firstMatch(host)?.range.toString()).toBe("8 3");
    const punctuated = compileTranscriptSearch("√8, then");
    expect(punctuated.matches!({ role: "assistant", content: `${equation}, then` })).toBe(true);
    const adjacent = compileTranscriptSearch("83");
    for (const content of [
      `${equation}3`,
      String.raw`\(\sqrt[3]{8}\)\(\text{3}\)`,
      String.raw`\(\sqrt[3]{8}\phantom{x}3\)`,
      String.raw`\(\sqrt8\)3`,
      String.raw`\(\sqrt{8}\textcolor{transparent}{\textcolor{red}{3}}\)`,
    ]) {
      expect(adjacent.matches!({ role: "assistant", content })).toBe(false);
      const pair = mount(content);
      await typeset(pair);
      expect(adjacent.highlightMatcher!.firstMatch(pair)).toBeNull();
    }
    const radical = compileTranscriptSearch("√8 elapsed");
    expect(radical.matches!({ role: "assistant", content: `${equation} elapsed` })).toBe(true);
    const { range, clip } = radical.highlightMatcher!.firstMatch(host)!;
    const viewport = host.querySelector(".markdown-math-inline-group")!;
    expect(clip).toBe(viewport);
    expect(range.getBoundingClientRect().left).toBeGreaterThan(
      viewport.getBoundingClientRect().right,
    );
    revealInlineInScrollRegion(viewport, range);
    expect(range.getBoundingClientRect().right).toBeLessThanOrEqual(
      viewport.getBoundingClientRect().right + 1,
    );
  });

  it("keeps punctuation next to the preceding equation label or radical", async () => {
    const content = String.raw`\((25\text{ ms}, 40\text{ ms})\)`;
    const host = mount(content);
    await typeset(host);
    const search = compileTranscriptSearch("25 ms,");
    expect(search.matches!({ role: "assistant", content })).toBe(true);
    expect(
      search.highlightMatcher!.firstMatch(host)?.range.toString().replaceAll("\u00a0", " "),
    ).toBe("25 ms,");
    const factorial = String.raw`\(\textcolor{red}{x}!\)`;
    const postfix = compileTranscriptSearch("x!");
    expect(postfix.matches!({ role: "assistant", content: factorial })).toBe(true);
    const factorialHost = mount(factorial);
    await typeset(factorialHost);
    expect(postfix.highlightMatcher!.firstMatch(factorialHost)?.range.toString()).toBe("x!");
    expect(postfix.matches!({ role: "assistant", content: String.raw`\(x\mathbin{!}y\)` })).toBe(
      false,
    );
    const binary = String.raw`\((A\mathbin{,}B)\)`;
    expect(compileTranscriptSearch("A , B").matches!({ role: "assistant", content: binary })).toBe(
      true,
    );
    for (const mark of [",", ";"]) {
      const mixed = String.raw`\(\sqrt[3]{8}${mark}\text{then}\)`;
      const mixedSearch = compileTranscriptSearch(`√8${mark} then`);
      expect(mixedSearch.matches!({ role: "assistant", content: mixed })).toBe(true);
      const mixedHost = mount(mixed);
      await typeset(mixedHost);
      const match = mixedSearch.highlightMatcher!.firstMatch(mixedHost);
      expect(match?.range.toString().replace(/[\s\u200b]/gu, "")).toBe(`8${mark}then`);
    }
  });

  it.each([String.raw`\[\sum_{25}^{\text{ms}}\]`, String.raw`\(\sum\limits_{25}^{\text{ms}}\)`])(
    "does not match across vertically stacked limits: %s",
    async (equation) => {
      const source = { role: "assistant", content: equation };
      const content = equation + "\n\n" + String.raw`\(25\text{ ms}\)`;
      const host = mount(content);
      await typeset(host);
      const search = compileTranscriptSearch("25 ms");
      expect(search.matches!(source)).toBe(false);
      for (const label of ["25", "ms", String.raw`\sum`]) {
        expect(compileTranscriptSearch(label).matches!(source)).toBe(true);
      }
      expect(search.matches!({ ...source, content })).toBe(true);
      const range = search.highlightMatcher!.firstMatch(host)!.range;
      expect(host.querySelectorAll(leafTag)[1]!.contains(range.startContainer)).toBe(true);
    },
  );

  it("highlights a TeX command and the prose that follows it", async () => {
    const content = String.raw`\(\alpha\) elapsed`;
    const search = compileTranscriptSearch(String.raw`\alpha elapsed`);
    expect(search.matches!({ role: "assistant", content })).toBe(true);
    const host = mount(content);
    await typeset(host);
    const { range } = search.highlightMatcher!.firstMatch(host)!;
    expect(range.startContainer).toBe(host.querySelector(leafTag));
    expect(range.toString()).toMatch(/ elapsed$/u);
  });

  it("finds and highlights a visible phrase across equation markup", async () => {
    await loadMarkdownMath();
    for (const [source, command] of [
      [String.raw`\(25\text{ ms}\)`, String.raw`\text{ ms}`],
      [String.raw`\(25\quad\text{ms}\)`, String.raw`\quad`],
      [String.raw`\(\frac{\text{ms}}{25\quad}+25\text{ ms}\)`, String.raw`\quad`],
      [
        String.raw`\[\frac{25}{\text{ms}}\]` + "\n\n" + String.raw`\[25\text{ ms}\]`,
        String.raw`\frac`,
      ],
    ] as const) {
      const message = { role: "assistant", content: source };
      expect(compileTranscriptSearch("25 ms").matches!(message)).toBe(true);
      const host = mount(source);
      await typeset(host);
      host.insertAdjacentHTML("afterbegin", "<p hidden>25 ms</p>");
      for (const query of ["25 ms", "25", command]) {
        const search = compileTranscriptSearch(query);
        expect(search.matches!(message), query).toBe(true);
        expect(search.matches!({ role: "assistant", content: "25 ms" })).toBe(query !== command);
        const matcher = search.highlightMatcher!;
        const range = matcher.firstMatch(host)!.range;
        expect(range.getBoundingClientRect().width).toBeGreaterThan(0);
        expect(range.getBoundingClientRect().height).toBeGreaterThan(0);
        if (query === "25 ms") {
          expect(range.toString().replace(/\s/gu, "")).toBe("25ms");
          expect(range.startContainer.parentElement?.closest(".mfrac")).toBeNull();
          expect(range.endContainer.parentElement?.closest(".mfrac")).toBeNull();
          expect(matcher.matchBlock(host).nodes).not.toHaveLength(0);
        }
      }
      host.remove();
    }
  });

  it.each([
    ["transparent", false],
    ["#ff000000", false],
    ["#f000", false],
    ["#ff0000", true],
    ["#ff000080", true],
    ["#f008", true],
  ] as const)("keeps visible text and literal TeX for color %s", async (color, visible) => {
    await loadMarkdownMath();
    const content = String.raw`\(\textcolor{${color}}{25\text{ ms}}\)`;
    const message = { role: "assistant", content };
    const search = compileTranscriptSearch("25 ms");
    expect(search.matches!(message)).toBe(visible);
    const host = mount(content);
    await typeset(host);
    expect(search.matches!({ ...message })).toBe(visible);
    expect(Boolean(search.highlightMatcher!.firstMatch(host))).toBe(visible);
    const source = compileTranscriptSearch(String.raw`\textcolor`);
    expect(source.matches!(message)).toBe(true);
    expect(
      source.highlightMatcher!.firstMatch(host)!.range.getBoundingClientRect().width,
    ).toBeGreaterThan(0);
    host.innerHTML = toSanitizedMarkdownHtml(content + "\n\n" + String.raw`\(25\text{ ms}\)`);
    await typeset(host);
    const range = search.highlightMatcher!.firstMatch(host)!.range;
    expect(range.startContainer.parentElement?.closest(leafTag)).toBe(
      host.querySelectorAll(leafTag)[visible ? 0 : 1],
    );
    host.innerHTML = toSanitizedMarkdownHtml(
      String.raw`\(\textcolor{${color}}{25\text{ ms}}+25\text{ ms}\)`,
    );
    await typeset(host);
    const mixed = search.highlightMatcher!.firstMatch(host)!.range;
    expect(mixed.startContainer.parentElement?.closest('[style*="color"]') !== null).toBe(visible);
  });

  it.each([
    [String.raw`\textcolor{#f000}{{\textcolor{red}{25\text{ ms}}}}`, true],
    [String.raw`\textcolor{transparent}{\textcolor{red}{25\text{ ms}}}`, true],
    [String.raw`\textcolor{red}{\textcolor{#f000}{25\text{ ms}}}`, false],
    [String.raw`\phantom{\textcolor{red}{25\text{ ms}}}`, false],
  ] as const)("respects nested color visibility in %s", async (equation, visible) => {
    await loadMarkdownMath();
    const content = String.raw`\(${equation}\)`;
    const message = { role: "assistant", content };
    const search = compileTranscriptSearch("25 ms");
    expect(search.matches!(message)).toBe(visible);
    const host = mount(content);
    await typeset(host);
    expect(search.matches!({ ...message })).toBe(visible);
    const range = search.highlightMatcher!.firstMatch(host)?.range;
    expect(range?.toString().replace(/\s/gu, "") ?? null).toBe(visible ? "25ms" : null);
  });

  it("separates digits only when hidden math takes up horizontal space", async () => {
    await loadMarkdownMath();
    for (const [content, joined] of [
      [String.raw`\(8\phantom{0000}3\)`, false],
      [String.raw`\(8\vphantom{0000}3\)`, true],
    ] as const) {
      const host = mount(content);
      await typeset(host);
      for (const query of ["83", "8 3"]) {
        const search = compileTranscriptSearch(query);
        const expected = query === "83" ? joined : !joined;
        expect(search.matches!({ role: "assistant", content }), content).toBe(expected);
        const { nodes } = search.highlightMatcher!.matchBlock(host);
        expect(nodes.map(({ node }) => node.textContent).join("")).toBe(expected ? "83" : "");
      }
    }
  });

  it("keeps matrix rows separate while preserving cells and literal TeX", async () => {
    await loadMarkdownMath();
    const content = String.raw`\(\begin{matrix}25\\\text{ms}\end{matrix}\)`;
    const message = { role: "assistant", content };
    const search = compileTranscriptSearch("25 ms");
    expect(search.matches!(message)).toBe(false);
    const host = mount(content);
    await typeset(host);
    expect(search.matches!({ ...message })).toBe(false);
    expect(search.highlightMatcher!.firstMatch(host)).toBeNull();
    for (const query of ["25", "ms", String.raw`\begin{matrix`]) {
      const control = compileTranscriptSearch(query);
      expect(control.matches!(message)).toBe(true);
      expect(
        control.highlightMatcher!.firstMatch(host)!.range.getBoundingClientRect().width,
      ).toBeGreaterThan(0);
    }
    expect(
      search.matches!({
        role: "assistant",
        content: String.raw`\(\begin{matrix}25&\text{ms}\end{matrix}\)`,
      }),
    ).toBe(true);
    host.innerHTML = toSanitizedMarkdownHtml(content + "\n\n" + String.raw`\(25\text{ ms}\)`);
    await typeset(host);
    const range = search.highlightMatcher!.firstMatch(host)!.range;
    expect(range.startContainer.parentElement?.closest(leafTag)).toBe(
      host.querySelectorAll(leafTag)[1],
    );

    const pads = [
      "Reference value",
      "Rated load",
      "Read voltage",
      "Air reading",
      "Period value",
      "Channel value",
      "Predicted change",
      "Logged drift",
      "Control level",
    ].map((label) => String.raw`\text{${label}}`);
    const fillers = "a&b&c&d&e&f&g&h&i&j&k";
    const middle = [...pads, "25", String.raw`\text{ms}`].join("&");
    const wide = String.raw`\(\begin{matrix}${fillers}\\${fillers}\\${middle}\\${fillers}\\${fillers}\end{matrix}\)`;
    host.className = "chat-text";
    host.style.width = "396px";
    host.innerHTML = toSanitizedMarkdownHtml(wide);
    await typeset(host);
    await document.fonts.ready;
    const matcher = search.highlightMatcher!;
    const viewport = host.querySelector<HTMLElement>(".markdown-math-inline-group")!;
    expect(search.matches!({ ...message, content: wide })).toBe(true);
    expect(viewport.scrollWidth).toBeGreaterThan(viewport.clientWidth);
    expect(viewport.scrollLeft).toBe(0);
    const match = matcher.firstMatch(host)!;
    expect(match.clip).toBe(viewport);
    expect(match.range.toString()).toBe("25");
    const glyphs = matcher.matchBlock(host).nodes.flatMap(({ node, matches }) =>
      matches.map(({ from, to }) => {
        const glyphRange = document.createRange();
        glyphRange.setStart(node, from);
        glyphRange.setEnd(node, to);
        return glyphRange;
      }),
    );
    expect(glyphs.map((glyphRange) => glyphRange.toString()).join("")).toBe("25ms");
    const before = viewport.getBoundingClientRect();
    for (const glyph of glyphs) {
      expect(glyph.getBoundingClientRect().left).toBeGreaterThan(before.right);
    }
    revealInlineInScrollRegion(viewport, match.inlineTarget ?? match.range);
    expect(viewport.scrollLeft).toBeGreaterThan(0);
    const after = viewport.getBoundingClientRect();
    const row = match.range.getBoundingClientRect();
    for (const glyph of glyphs) {
      const rect = glyph.getBoundingClientRect();
      expect(rect.left).toBeGreaterThanOrEqual(after.left - 1);
      expect(rect.right).toBeLessThanOrEqual(after.right + 1);
      expect(rect.bottom).toBeGreaterThan(row.top);
      expect(rect.top).toBeLessThan(row.bottom);
    }

    const nested = String.raw`\(\begin{matrix}b&\begin{matrix}a\\25&\text{ms}\end{matrix}\\c\end{matrix}\)`;
    host.innerHTML = toSanitizedMarkdownHtml(nested);
    await typeset(host);
    expect(search.matches!({ ...message, content: nested })).toBe(true);
    expect(matcher.firstMatch(host)?.range.toString()).toBe("25");
    const crossRow = compileTranscriptSearch("a ms");
    expect(crossRow.matches!({ ...message, content: nested })).toBe(false);
    expect(crossRow.highlightMatcher!.firstMatch(host)).toBeNull();
  });

  const wideLabel = " measured against the calibrated reference interval".repeat(8);
  it.each([
    [
      "25 ms elapsed",
      "25 ms",
      String.raw`\(\text{${"Opening balance ".repeat(18)}25 ms}\) elapsed.`,
    ],
    ["tail elapsed", "tail", String.raw`\(\text{${wideLabel.trimStart()}}tail\) elapsed.`],
  ])("reveals the equation segment of %s", async (query, label, content) => {
    const host = mount(content);
    host.className = "chat-text";
    host.style.width = "180px";
    await typeset(host);
    await document.fonts.ready;
    const viewport = host.querySelector<HTMLElement>(".markdown-math-inline-group")!;
    const search = compileTranscriptSearch(query);
    expect(search.matches!({ role: "assistant", content })).toBe(true);
    const matcher = search.highlightMatcher!;
    const match = matcher.firstMatch(host)!;
    expect(match.clip).toBe(viewport);
    expect(match.range.toString().replaceAll("\u00a0", " ")).toBe(label);
    expect(match.range.getBoundingClientRect().left).toBeGreaterThan(
      viewport.getBoundingClientRect().right,
    );
    revealInlineInScrollRegion(viewport, match.range);
    expect(match.range.getBoundingClientRect().right).toBeLessThanOrEqual(
      viewport.getBoundingClientRect().right + 1,
    );
    expect(
      matcher
        .matchBlock(host)
        .nodes.flatMap(({ node, matches }) =>
          node instanceof Text ? matches.map(({ from, to }) => node.data.slice(from, to)) : [],
        )
        .join("")
        .replaceAll("\u00a0", " "),
    ).toBe(query);
  });

  it.each([
    ["Rate x = 25 ms", "25 ms", String.raw`Rate \(x = \text{25 ms${wideLabel}}\)`, 2],
    ["Rate 25 ms", "25 ms", String.raw`Rate \(\text{ 25 ms${wideLabel}}\)`, 1],
    [
      "25 ms then 40 ms",
      "40 ms",
      String.raw`\(\text{${wideLabel.trimStart()} 25 ms}\) then \(\text{40 ms${wideLabel}}\)`,
      2,
    ],
    [
      "25 ms then 40 ms",
      "40 ms",
      String.raw`\[\text{${wideLabel.trimStart()} 25 ms}\]

then \(\text{40 ms${wideLabel}}\)`,
      2,
    ],
  ])(
    "reveals each equation scroll group for %s (case %#)",
    async (query, label, content, clipCount) => {
      const host = mount(content);
      host.className = "chat-text";
      host.style.width = "180px";
      await typeset(host);
      await document.fonts.ready;
      const groups = host.querySelectorAll<HTMLElement>(
        `.markdown-math-inline-group, ${leafTag}[data-display="true"]`,
      );
      expect(groups).toHaveLength(clipCount);
      const viewport = groups[groups.length - 1]!;
      const target = compileTranscriptSearch(label).highlightMatcher!.firstMatch(host)!;
      viewport.scrollLeft = viewport.scrollWidth;
      expect(target.range.getBoundingClientRect().right).toBeLessThan(
        viewport.getBoundingClientRect().left,
      );
      const match = compileTranscriptSearch(query).highlightMatcher!.firstMatch(host)!;
      for (const { range, clip } of match.mathClips ?? [match]) {
        if (clip) {
          revealInlineInScrollRegion(clip, range);
        }
      }
      expect(target.range.getBoundingClientRect().left).toBeGreaterThanOrEqual(
        viewport.getBoundingClientRect().left - 1,
      );
      expect(target.range.getBoundingClientRect().right).toBeLessThanOrEqual(
        viewport.getBoundingClientRect().right + 1,
      );
    },
  );

  it("finds rendered labels and symbols while keeping source-only commands searchable", async () => {
    const equation = String.raw`\[\text{Opening balance${wideLabel}} = x   \leq \text{Closing balance}\]`;
    const host = mount(`| Ledger | Equation |\n| --- | --- |\n| Balance | ${equation} |`, {
      tableInteractions: "enabled",
    });
    host.className = "chat-text";
    host.querySelector("th")!.style.minWidth = "600px";
    host.style.width = "360px";
    await typeset(host);
    await document.fonts.ready;
    const math = host.querySelector<HTMLElement>(leafTag)!;
    const table = host.querySelector<HTMLElement>(".markdown-table__viewport")!;
    const message = { role: "assistant", content: equation };
    const find = (query: string) => {
      const search = compileTranscriptSearch(query);
      expect(search.matches!(message), query).toBe(true);
      return search.highlightMatcher!.firstMatch(host)!;
    };
    expect(find("Opening balance").range.getBoundingClientRect().left).toBeGreaterThan(
      host.getBoundingClientRect().right,
    );
    expect(find("Closing balance").range.getBoundingClientRect().left).toBeGreaterThan(
      math.getBoundingClientRect().right,
    );
    for (const label of ["Opening balance", "Closing balance", "≤"]) {
      const { range, clip } = find(label);
      expect(range.toString().replaceAll("\u00a0", " ")).toBe(label);
      for (
        let viewport = clip;
        viewport;
        viewport = viewport.parentElement?.closest(".markdown-table__viewport") ?? null
      ) {
        revealInlineInScrollRegion(viewport, range);
      }
      const { left, right } = range.getBoundingClientRect();
      const inner = math.getBoundingClientRect();
      const outer = table.getBoundingClientRect();
      expect(left, label).toBeGreaterThanOrEqual(Math.max(inner.left, outer.left) - 1);
      expect(right, label).toBeLessThanOrEqual(Math.min(inner.right, outer.right) + 1);
    }
    for (const source of [String.raw`\text`, String.raw`x \leq`]) {
      expect(find(source).range.startContainer).toBe(host.querySelector(leafTag));
    }
    const symbol = compileTranscriptSearch("≤").matches!;
    expect(symbol({ role: "assistant", content: String.raw`\(a \le b\)` })).toBe(true);
    expect(symbol({ role: "assistant", content: String.raw`\(a \leqslant b\)` })).toBe(false);
    const arrow = compileTranscriptSearch("→").matches!;
    expect(arrow({ role: "assistant", content: String.raw`\(a \rightarrow b\)` })).toBe(true);
    expect(arrow({ role: "assistant", content: String.raw`\(a \Rightarrow b\)` })).toBe(false);
    const norm = compileTranscriptSearch("∥x∥").matches!;
    expect(norm({ role: "assistant", content: String.raw`\(\|x\|\)` }), "norm").toBe(true);
  });
});
