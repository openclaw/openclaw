export function scrollMarkdownToFragment(article: HTMLElement, fragment: string): void {
  if (!fragment) {
    article.parentElement?.scrollTo({ top: 0 });
    return;
  }
  const nextSuffix = new Map<string, number>();
  const walker = document.createTreeWalker(article, NodeFilter.SHOW_ELEMENT);
  while (walker.nextNode()) {
    const heading = walker.currentNode;
    if (!(heading instanceof HTMLHeadingElement)) {
      continue;
    }
    const slug = heading.textContent
      .toLowerCase()
      .replace(/[^\p{L}\p{M}\p{N}_\s-]/gu, "")
      .replace(/\s/g, "-");
    let unique = slug;
    let suffix = nextSuffix.get(slug) ?? 1;
    while (nextSuffix.has(unique)) {
      unique = slug + "-" + suffix++;
    }
    if (unique === fragment) {
      heading.scrollIntoView({ block: "start" });
      return;
    }
    nextSuffix.set(slug, suffix);
    nextSuffix.set(unique, 1);
  }
}
