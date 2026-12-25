import { describe, expect, it } from "vitest";
import { renderResponsesMessageText } from "../../../packages/ai/src/providers/openai-responses-message-text.ts";
import { formatComposerSessionLink } from "../lib/chat/composer-session-link.ts";
import { renderMarkdownMath } from "./markdown-math.runtime.ts";
import { markdownVisibleTexts } from "./markdown-visible-text.ts";
import { htmlFragment, toStreamingMarkdownParts } from "./markdown.test-support.ts";
import { toSanitizedMarkdownHtml } from "./markdown.ts";
describe("LaTeX", () => {
  it.each([
    ["\\(x^2\\)", false],
    ["$$x^2$$", true],
    ["$$\nx\n=\ny\n$$", true],
    ["\\[x^2\\]", true],
    ["$$\nx^2\n\n+ y^2\n$$", true],
    ["\\[\nx^2\n\n+ y^2\n\\]", true],
  ])("renders delimiter variant %j", (source, display) => {
    const fragment = renderMath(source);
    expect(fragment.querySelectorAll(".katex")).toHaveLength(1);
    expect(fragment.querySelector(".katex-display") !== null).toBe(display);
    expect(fragment.querySelector("math")).not.toBeNull();
  });

  it.each(["```tex\n\\[y\\]\n```", "    \\(y\\)", String.raw`\\(x^2\\)`])(
    "does not interpret code or escaped delimiters: %j",
    (source) => {
      expect(renderMath(source).querySelector(".katex")).toBeNull();
    },
  );

  it("keeps math source searchable as visible text", () => {
    const {
      texts: [text],
    } = markdownVisibleTexts({}, "Solve \\(x^2\\) today.\n\n$$\n\\frac{1}{2}\n$$\n\nDone.");

    expect(text).toContain("Solve x^2 today.");
    expect(text).toMatch(/\\frac\{1\}\{2\}\n+Done\./u);
  });

  it("keeps an outdented heading outside a list item's open equation", () => {
    const source = "- $$\n\n# Keep this heading\n\n$$";
    for (const html of [
      toSanitizedMarkdownHtml(source),
      toStreamingMarkdownParts(source).join(""),
    ]) {
      expect(htmlFragment(html).querySelector("h1")?.textContent).toBe("Keep this heading");
    }
  });

  it("keeps math-looking code literal", () => {
    const fragment = renderMath("`$x^2$` and `\\(y\\)`");

    expect(fragment.querySelectorAll(".katex")).toHaveLength(0);
    expect(fragment.textContent?.trim()).toBe("$x^2$ and \\(y\\)");
  });

  it("does not allow KaTeX trust commands to create links", () => {
    const html = mathFragment(
      toSanitizedMarkdownHtml("\\(\\href{javascript:alert(1)}{x}\\)"),
    ).innerHTML;

    expect(html).not.toContain("javascript:");
    expect(html).not.toContain("<a");
  });

  it("keeps explicit display delimiters literal inside bare URLs", () => {
    const fragment = renderMath("Docs: https://example.com/$$schema$$/query");
    expect(fragment.textContent).toContain("https://example.com/$$schema$$/query");
    expect(fragment.querySelector(".katex")).toBeNull();
  });

  it("keeps distant multiline display closers literal", () => {
    const source = "\\[\n" + "x\n".repeat(2050) + "\\]";
    const fragment = renderMath(source);
    expect(fragment.querySelector(".katex")).toBeNull();
    expect(fragment.textContent).toContain("x");
  });

  it("escapes text when the math rendering budget is exhausted", () => {
    const input = Array.from({ length: 201 }, (_, index) => `\\(x_${index}\\)`).join(" ");
    const html = toSanitizedMarkdownHtml(`${input} \\(<img src=x onerror=alert(1)>\\)`);
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img");
    expect(htmlFragment(html).querySelectorAll("openclaw-markdown-math")).toHaveLength(200);
    expect(
      htmlFragment(toSanitizedMarkdownHtml("\\(fresh\\)")).querySelectorAll(
        "openclaw-markdown-math",
      ),
    ).toHaveLength(1);
  });

  it("keeps single-dollar text and prices literal next to display math", () => {
    const fragment = renderMath(
      "Prices: $5 or $10. Keep $x^2$ as text. Result: $$x^2$$ and explanation.",
    );

    expect(fragment.textContent).toContain("Prices: $5 or $10. Keep $x^2$ as text.");
    expect(fragment.textContent).toContain("and explanation.");
    expect(fragment.querySelectorAll(".katex")).toHaveLength(1);
    expect(fragment.querySelector(".katex-display")).not.toBeNull();
  });

  it("retains accessible MathML and KaTeX geometry", () => {
    const fragment = renderMath("\\(\\frac{1}{2}\\)");

    expect(fragment.querySelector("math")).not.toBeNull();
    expect(fragment.querySelector(".katex-html[aria-hidden='true']")).not.toBeNull();
    expect(fragment.querySelector(".katex-strut[style]")).not.toBeNull();
  });

  it("preserves text conditions in the sanitized accessible MathML", () => {
    const fragment = renderMath(String.raw`\(x + \text{otherwise}\)`);
    expect(fragment.querySelector(".katex-mathml math mtext")?.textContent).toBe("otherwise");
    expect(fragment.querySelector(".katex-html[aria-hidden='true']")).not.toBeNull();
  });

  it.each([
    [String.raw`\(\mathbb{R}\)`, "double-struck"],
    [String.raw`\(\mathbf{x}\)`, "bold"],
  ])("preserves the accessible symbol variant for %s", (source, variant) => {
    const math = renderMath(source).querySelector(".katex-mathml math");
    expect(math?.querySelector("mi")?.getAttribute("mathvariant")).toBe(variant);
  });

  it("preserves a binomial's barless fraction and delimiter semantics", () => {
    const math = renderMath(String.raw`\(\binom{n}{k}\)`).querySelector(".katex-mathml math");
    expect(math?.querySelector("mfrac")?.getAttribute("linethickness")).toBe("0px");
    expect([...math!.querySelectorAll('mo[fence="true"]')].map((node) => node.textContent)).toEqual(
      ["(", ")"],
    );
  });

  it("keeps authored MathML and active content literal", () => {
    const fragment = mathFragment(
      toSanitizedMarkdownHtml(
        '<math><mtext onclick="alert(1)"><img src=x onerror="alert(1)"></mtext></math>',
      ),
    );
    expect(fragment.querySelector("math, mtext, img, [onclick], [onerror]")).toBeNull();
    expect(fragment.textContent).toContain("<math><mtext");
  });

  it("escapes authored HTML instead of granting KaTeX geometry styles", () => {
    const fragment = mathFragment(
      toSanitizedMarkdownHtml(
        '<a href="https://example.com" style="position:fixed;inset:0;z-index:9999">fake</a>',
      ),
    );
    expect(fragment.querySelector("a")).toBeNull();
    expect(fragment.querySelector("[style]")).toBeNull();
    expect(fragment.textContent).toContain("<a href=");
  });

  it("does not preserve authored progress styles", () => {
    const fragment = mathFragment(
      toSanitizedMarkdownHtml(
        '<progress value="1" max="2" style="position:fixed;inset:0"></progress>',
        {
          progressBars: true,
        },
      ),
    );
    expect(fragment.querySelector("progress")?.hasAttribute("style")).toBe(false);
  });

  it("keeps generated link titles literal beside inline and display math", () => {
    const title = "[Bug]: fix(ui): example";
    const { text } = renderResponsesMessageText([
      {
        type: "output_text",
        text: String.raw`Inline \(x\) and display \[y\]`,
        annotations: [{ type: "url_citation", title, url: "https://example.com/source" }],
      },
    ]);
    const source = `${text}\n\n${formatComposerSessionLink(title, "agent:main:example", "")}`;
    for (const html of [
      toSanitizedMarkdownHtml(source),
      toStreamingMarkdownParts(source).join(""),
    ]) {
      const fragment = htmlFragment(html);
      expect([...fragment.querySelectorAll("a")].map((link) => link.textContent)).toEqual([
        title,
        title,
      ]);
      expect(fragment.querySelectorAll("openclaw-markdown-math")).toHaveLength(2);
    }
  });

  it("reads escaped brackets in saved link labels as text but keeps inline equations", () => {
    const fragment = renderMath(
      String.raw`[\[Bug\]\: example](https://example.com/bug) and [\(x\)](https://example.com/math)`,
    );
    const [literal, formula] = fragment.querySelectorAll("a");
    expect(literal?.textContent).toBe("[Bug]: example");
    expect(formula?.querySelector(".katex")).toBeTruthy();
  });

  it("keeps link-like notation in a bracketed label inside its original link", () => {
    const source = String.raw`[See \[f[x](t)\] derivation](https://example.com/reference)`;
    for (const html of [
      toSanitizedMarkdownHtml(source),
      toStreamingMarkdownParts(source).join(""),
    ]) {
      const links = htmlFragment(html).querySelectorAll("a");
      expect([...links].map((link) => [link.pathname, link.textContent])).toEqual([
        ["/reference", "See [f[x](t)] derivation"],
      ]);
    }
  });

  it("keeps math inside its link label and preserves separate dollar-prefixed labels", () => {
    const fragment = renderMath(
      String.raw`[$HOME{](https://example.com/home) and [$PATH](https://example.com/path) and [\((-\infty, 0]\text{step ](done)}\)](https://example.com/math)`,
    );
    const [home, path, math] = fragment.querySelectorAll("a");
    expect([home?.textContent, home?.pathname]).toEqual(["$HOME{", "/home"]);
    expect([path?.textContent, path?.pathname]).toEqual(["$PATH", "/path"]);
    expect(math?.pathname).toBe("/math");
    expect(math?.querySelector(".katex")).not.toBeNull();
  });
});

function renderMath(source: string): HTMLElement {
  return mathFragment(toSanitizedMarkdownHtml(source));
}

function mathFragment(html: string): HTMLElement {
  const host = htmlFragment(html);
  for (const leaf of host.querySelectorAll<HTMLElement>("openclaw-markdown-math")) {
    const display = leaf.dataset.display === "true";
    leaf.replaceChildren(renderMarkdownMath((leaf.textContent ?? "").slice(2, -2), display));
  }
  return host;
}
