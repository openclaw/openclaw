import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { OPENCLAW_DOCS_URL, resolveOpenClawReferencePaths } from "../agents/docs-path.js";
import { root, type Root } from "../infra/fs-safe.js";

const PAGE_MAX_CHARS = 6_000;
const SEARCH_MAX_RESULTS = 8;
const DOCS_MAX_FILE_BYTES = 1_048_576;

export type SystemAgentDocsLookup =
  | { page: string; query?: never }
  | { query: string; page?: never };

function isDocsRoute(value: string): boolean {
  return (
    value.length <= 256 &&
    /^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_.-]+)*$/.test(value) &&
    !value.split("/").some((part) => part === "." || part === "..") &&
    !/^(?:internal|private)\//i.test(value)
  );
}

function collectPages(value: unknown, pages: Set<string>): void {
  if (Array.isArray(value)) {
    for (const entry of value) {
      if (typeof entry === "string" && isDocsRoute(entry)) {
        pages.add(entry);
      } else {
        collectPages(entry, pages);
      }
    }
  } else if (isRecord(value)) {
    for (const key of ["tabs", "groups", "pages"]) {
      collectPages(value[key], pages);
    }
  }
}

async function readPage(docs: Root, route: string): Promise<string | null> {
  for (const extension of [".md", ".mdx"]) {
    try {
      return await docs.readText(`${route}${extension}`);
    } catch {
      continue;
    }
  }
  return null;
}

export async function lookupSystemAgentDocs(lookup: SystemAgentDocsLookup): Promise<string> {
  const page = lookup.page?.trim();
  const query = lookup.query?.trim();
  if (page !== undefined && !isDocsRoute(page)) {
    return "Invalid docs route. Use a published route such as cli/doctor, not a file path.";
  }
  if (query !== undefined && (!query || query.length > 256)) {
    return "Use a docs search query between 1 and 256 characters.";
  }
  const { docsPath } = await resolveOpenClawReferencePaths({ moduleUrl: import.meta.url });
  if (!docsPath) {
    return `Bundled docs are not available. See ${OPENCLAW_DOCS_URL}.`;
  }
  let docs: Root;
  const pages = new Set<string>();
  try {
    docs = await root(docsPath, {
      maxBytes: DOCS_MAX_FILE_BYTES,
      symlinks: "reject",
      hardlinks: "allow",
    });
    const manifest: unknown = JSON.parse(await docs.readText("docs.json"));
    const navigation = isRecord(manifest) ? manifest.navigation : undefined;
    const languages = isRecord(navigation) ? navigation.languages : undefined;
    if (Array.isArray(languages)) {
      collectPages(
        languages.find((language) => isRecord(language) && language.language === "en"),
        pages,
      );
    }
  } catch {
    return `Bundled docs are not available. See ${OPENCLAW_DOCS_URL}.`;
  }
  if (page !== undefined) {
    const content = pages.has(page) ? await readPage(docs, page) : null;
    if (content === null) {
      return "This page is not available in the public English bundled docs. Search docs for a published route.";
    }
    return [
      `Docs: ${page}\n${OPENCLAW_DOCS_URL}/${page}`,
      truncateUtf16Safe(content, PAGE_MAX_CHARS),
      ...(content.length > PAGE_MAX_CHARS
        ? ["… (truncated; the linked public page has the full text)"]
        : []),
    ].join("\n\n");
  }
  const terms = (query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  const matches: Array<{ route: string; score: number; excerpt: string }> = [];
  for (const route of [...pages].toSorted()) {
    const content = await readPage(docs, route);
    if (content === null) {
      continue;
    }
    const text = content.toLowerCase();
    const routeText = route.toLowerCase();
    if (!terms.every((term) => routeText.includes(term) || text.includes(term))) {
      continue;
    }
    const score = terms.reduce((sum, term) => sum + (routeText.includes(term) ? 4 : 1), 0);
    const firstMatch = Math.max(0, text.indexOf(terms[0] ?? ""));
    const excerpt = truncateUtf16Safe(content.slice(firstMatch).replace(/\s+/g, " ").trim(), 180);
    matches.push({ route, score, excerpt });
  }
  if (!matches.length) {
    return "No matching public English bundled docs. Try a shorter or different query.";
  }
  return [
    "Bundled docs matches (CLI/TUI: read docs <route>; tool: docs with path):",
    ...matches
      .toSorted((a, b) => b.score - a.score || a.route.localeCompare(b.route))
      .slice(0, SEARCH_MAX_RESULTS)
      .map(
        (match) => `- ${match.route}\n  ${OPENCLAW_DOCS_URL}/${match.route}\n  ${match.excerpt}`,
      ),
  ].join("\n");
}
