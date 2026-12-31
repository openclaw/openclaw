import { normalizeLowercaseStringOrEmpty } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  wikiFoldedFilenames,
  wikiLiteralAliases,
  wikiPathKeys,
  normalizeWikiAlias,
  slugifyWikiSegment,
  wikiLinkLookupKeys,
  type WikiPageSummary,
} from "./markdown.js";

const MAX_RELATED_PAGES_PER_SECTION = 12;
const MAX_SHARED_SOURCE_FANOUT = 24;

export type RelatedPageIndex = {
  candidatePages: WikiPageSummary[];
  exactStems: Set<string>;
  pagesById: Map<string, WikiPageSummary>;
  positionsBySourceId: Map<string, number[]>;
  sourceIdOccurrences: Map<string, number>;
  positionsByLinkTarget: Map<string, number[]>;
  positionsByAlias: Map<string, number[]>;
  positionsByAmbiguousSlug: Map<string, number[]>;
  positionsByTitleSlug: Map<string, number[]>;
};

function uniquePages(pages: WikiPageSummary[]): WikiPageSummary[] {
  const seen = new Set<string>();
  const unique: WikiPageSummary[] = [];
  for (const page of pages) {
    const key = page.id ?? page.relativePath;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    unique.push(page);
  }
  return unique;
}

function pushPosition(map: Map<string, number[]>, key: string, position: number): void {
  const positions = map.get(key);
  if (!positions) {
    map.set(key, [position]);
  } else if (positions.at(-1) !== position) {
    positions.push(position);
  }
}

export function buildRelatedPageIndex(allPages: WikiPageSummary[]): RelatedPageIndex {
  const candidatePages = allPages.filter((candidate) => candidate.kind !== "report");
  const pagesById = new Map<string, WikiPageSummary>();
  const positionsBySourceId = new Map<string, number[]>();
  const sourceIdOccurrences = new Map<string, number>();
  const positionsByLinkTarget = new Map<string, number[]>();
  const positionsByAmbiguousSlug = new Map<string, number[]>();
  const positionsByTitleSlug = new Map<string, number[]>();
  const positionsByAlias = new Map<string, number[]>();
  const filenames = new Set(candidatePages.flatMap((page) => wikiPathKeys(page.relativePath)));
  const exactStems = new Set<string>();
  for (const filename of filenames) {
    if (/\.md$/i.test(filename)) {
      exactStems.add(filename.slice(0, -3));
    }
  }
  const foldedFilenames = wikiFoldedFilenames(candidatePages);
  const literalAliases = new Set(candidatePages.flatMap(wikiLiteralAliases));
  candidatePages.forEach((candidate, position) => {
    if (candidate.id) {
      pagesById.set(candidate.id, candidate);
    }
    for (const sourceId of candidate.sourceIds) {
      pushPosition(positionsBySourceId, sourceId, position);
      sourceIdOccurrences.set(sourceId, (sourceIdOccurrences.get(sourceId) ?? 0) + 1);
    }
    for (const [i, target] of candidate.linkTargets.entries()) {
      const keys = wikiLinkLookupKeys(
        target,
        candidate.markdownLinkStart !== undefined && i >= candidate.markdownLinkStart,
        filenames,
        foldedFilenames,
        literalAliases,
      );
      if (keys.path) {
        pushPosition(positionsByLinkTarget, keys.path, position);
      }
      if (keys.alias && !filenames.has(keys.path)) {
        const alias = normalizeLowercaseStringOrEmpty(keys.alias);
        if (literalAliases.has(alias)) {
          pushPosition(positionsByAlias, alias, position);
        } else if (keys.slug) {
          const name = normalizeLowercaseStringOrEmpty(keys.path);
          const ambiguous = name === keys.slug + ".md" && foldedFilenames.ambiguous.has(name);
          pushPosition(
            ambiguous ? positionsByAmbiguousSlug : positionsByTitleSlug,
            keys.slug,
            position,
          );
        }
      }
    }
  });
  return {
    candidatePages,
    exactStems,
    pagesById,
    positionsBySourceId,
    sourceIdOccurrences,
    positionsByLinkTarget,
    positionsByAlias,
    positionsByTitleSlug,
    positionsByAmbiguousSlug,
  };
}

function collectCandidatePositions(lists: ReadonlyArray<readonly number[] | undefined>): number[] {
  const positions = new Set<number>();
  for (const list of lists) {
    for (const position of list ?? []) {
      positions.add(position);
    }
  }
  return [...positions].toSorted((left, right) => left - right);
}

export function selectRelatedPages(
  page: WikiPageSummary,
  index: RelatedPageIndex,
): {
  sourcePages: WikiPageSummary[];
  backlinkPages: WikiPageSummary[];
  relatedPages: WikiPageSummary[];
} {
  const { candidatePages, pagesById, positionsBySourceId, sourceIdOccurrences } = index;
  const sourcePages = uniquePages(
    page.sourceIds.flatMap((sourceId) => {
      const sourcePage = pagesById.get(sourceId);
      return sourcePage ? [sourcePage] : [];
    }),
  );
  const { positionsByLinkTarget, positionsByAlias, positionsByTitleSlug } = index;
  const title = normalizeWikiAlias(page.title);
  const slug = title ? slugifyWikiSegment(title) : "";
  const pathKeys = wikiPathKeys(page.relativePath, index.exactStems);
  const sharesFilename = pathKeys.some(
    (key) => normalizeLowercaseStringOrEmpty(key) === slug + ".md",
  );
  const backlinks = uniquePages(
    collectCandidatePositions([
      positionsBySourceId.get(page.id ?? ""),
      ...pathKeys.map((key) => positionsByLinkTarget.get(key)),
      ...wikiLiteralAliases(page).map((alias) => positionsByAlias.get(alias)),
      positionsByTitleSlug.get(slug),
      sharesFilename ? undefined : index.positionsByAmbiguousSlug.get(slug),
    ]).flatMap((position) => {
      const candidate = candidatePages[position]!;
      return candidate.relativePath === page.relativePath ? [] : [candidate];
    }),
  );
  const backlinkPages =
    backlinks.length <= MAX_SHARED_SOURCE_FANOUT
      ? backlinks.slice(0, MAX_RELATED_PAGES_PER_SECTION)
      : [];
  const ownSourceIds = new Set(page.sourceIds);
  const ownOccurrences = new Map<string, number>();
  for (const sourceId of page.sourceIds) {
    ownOccurrences.set(sourceId, (ownOccurrences.get(sourceId) ?? 0) + 1);
  }
  const narrowSourceIds = [...ownSourceIds].filter(
    (sourceId) =>
      (sourceIdOccurrences.get(sourceId) ?? 0) - (ownOccurrences.get(sourceId) ?? 0) <=
      MAX_SHARED_SOURCE_FANOUT,
  );
  const excludedPaths = new Set([
    page.relativePath,
    ...sourcePages.map((sourcePage) => sourcePage.relativePath),
    ...backlinkPages.map((backlink) => backlink.relativePath),
  ]);
  const relatedPages = uniquePages(
    collectCandidatePositions(narrowSourceIds.map((sourceId) => positionsBySourceId.get(sourceId)))
      .map((position) => candidatePages[position]!)
      .filter((candidate) => !excludedPaths.has(candidate.relativePath)),
  ).slice(0, MAX_RELATED_PAGES_PER_SECTION);
  return { sourcePages, backlinkPages, relatedPages };
}
