import type { MarkdownIt } from "markdown-it";

export function installMarkdownHeadings(parser: MarkdownIt): void {
  parser.core.ruler.after("inline", "document-headings", (state) => {
    if (state.env?.mode !== "document" || state.env.documentFileLinks !== true) {
      return;
    }
    const nextSuffix = new Map<string, number>();
    for (const [index, token] of state.tokens.entries()) {
      if (token.type !== "heading_open") {
        continue;
      }
      const text = (state.tokens[index + 1]?.children ?? [])
        .filter((child) => child.type === "text" || child.type === "code_inline")
        .map((child) => child.content)
        .join("");
      const slug = text
        .toLowerCase()
        .replace(/[^\p{L}\p{M}\p{N}_\s-]/gu, "")
        .replace(/\s/g, "-");
      let unique = slug;
      let suffix = nextSuffix.get(slug) ?? 1;
      while (nextSuffix.has(unique)) {
        unique = slug + "-" + suffix++;
      }
      nextSuffix.set(slug, suffix);
      nextSuffix.set(unique, 1);
      token.attrSet("data-markdown-heading", unique);
    }
  });
}

export function scrollMarkdownToFragment(article: HTMLElement, fragment: string): void {
  if (!fragment) {
    article.parentElement?.scrollTo({ top: 0 });
    return;
  }
  article
    .querySelector<HTMLElement>(`[data-markdown-heading="${CSS.escape(fragment)}"]`)
    ?.scrollIntoView({ block: "start" });
}
