import path from "node:path";
import type { QueryableWikiPage } from "./query-scoring.js";
import { normalizeLookupKey } from "./query-shared-memory.js";
import { WIKI_PAGE_GROUPS } from "./wiki-page-kinds.js";

type LookupPage = { relativePath: string; id?: string | undefined };

function createPathLookupMatchers(key: string): Array<(relativePath: string) => boolean> {
  const withExtension = key.endsWith(".md") ? key : `${key}.md`;
  return [
    (file) => file === key,
    (file) => file === withExtension,
    (file) => file.replace(/\.md$/i, "") === key,
    (file) => path.basename(file, ".md") === key,
  ];
}

export function resolveQueryableWikiPageByLookup<Page extends LookupPage>(
  pages: Page[],
  lookup: string,
): Page | null {
  const key = normalizeLookupKey(lookup);
  for (const matches of createPathLookupMatchers(key)) {
    const page = pages.find((candidate) => matches(candidate.relativePath));
    if (page) {
      return page;
    }
  }
  return pages.find((page) => page.id === key) ?? null;
}

function isExactWikiPagePath(lookup: string): boolean {
  const [directory, ...pageSegments] = lookup.split("/");
  return (
    WIKI_PAGE_GROUPS.some(({ dir }) => dir === directory) &&
    pageSegments.length > 0 &&
    pageSegments.every((segment) => segment && segment !== "." && segment !== "..") &&
    lookup.endsWith(".md") &&
    path.posix.basename(lookup) !== "index.md"
  );
}

export async function resolveQueryableWikiPageForLookup(params: {
  lookup: string;
  listFiles: () => Promise<string[]>;
  readPages: (relativePaths: string[]) => Promise<QueryableWikiPage[]>;
  canReadPage: (page: QueryableWikiPage) => boolean;
}): Promise<QueryableWikiPage | null> {
  const key = normalizeLookupKey(params.lookup);
  if (isExactWikiPagePath(key)) {
    const [page] = await params.readPages([key]);
    if (page && params.canReadPage(page)) {
      return page;
    }
  }
  const files = await params.listFiles();
  const candidatePaths = new Set(
    createPathLookupMatchers(key).flatMap((matches) => files.filter(matches)),
  );
  for (const candidatePath of candidatePaths) {
    const [page] = await params.readPages([candidatePath]);
    if (page && params.canReadPage(page)) {
      return page;
    }
  }
  return resolveQueryableWikiPageByLookup(
    (await params.readPages(files)).filter(params.canReadPage),
    key,
  );
}
